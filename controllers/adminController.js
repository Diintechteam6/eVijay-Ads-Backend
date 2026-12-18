const crypto = require('node:crypto');
const { withTransaction } = require('../config/db');
const { hashPassword, encryptText, decryptText, maskPayoutValue, maskVehicleRegistration } = require('../utils/crypto');
const { nextCode, getSetting, isValidObjectId } = require('../utils/codes');
const {
  computeGpsFreshness,
  detectRouteGaps,
  toIsoTimestamp,
  computeRouteDistanceKm,
  getTodayRangeIST,
  computeDailyDistanceBreakdown,
  computeTodayDistanceByVehicle
} = require('../utils/gps');
const { saveBase64Asset } = require('../utils/uploads');
const { writeAuditLog, createNotification } = require('../utils/audit');
const { emitRealtimeEvent } = require('../utils/realtime');
const {
  resolvePricingForVehicle,
  expireOverdueAssignments,
  createAssignmentsBatch,
  addSpacesToActiveAssignment,
  updateAssignmentStatus
} = require('../services/assignmentService');
const { computeAssignmentDayStats } = require('../services/earningsService');
const { issueTokensForUser, buildUserResponse } = require('./authController');
const { assertGlobalUniqueContact } = require('../utils/uniqueUser');
const { AppError } = require('../middleware/error');
const {
  getAdminStateScope,
  getStateCities,
  getAdminCityScope,
  buildScopeCityFilter,
  getAdminZoneScope,
  buildExactCityRegex,
  assertRecordInAdminScope
} = require('../utils/adminScope');

function buildZoneTokens(zoneStr) {
  return String(zoneStr || '')
    .split(/[,&/|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesZoneValue(value, zoneScope) {
  if (!zoneScope) return true;
  const target = String(value || '').toLowerCase();
  if (!target) return false;
  return buildZoneTokens(zoneScope).some((tok) => target.includes(tok.toLowerCase()));
}

function buildZoneRegex(zoneScope) {
  const tokens = buildZoneTokens(zoneScope);
  if (tokens.length === 0) return null;
  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(escaped.join('|'), 'i');
}

function assertCityAccess(req, targetCity, entityLabel = 'record', targetZone = undefined) {
  return assertRecordInAdminScope(req, targetCity, entityLabel, targetZone);
}
const {
  User,
  RolePermission,
  SystemSetting,
  Client,
  ClientUser,
  Campaign,
  AdCreative,
  Partner,
  Vehicle,
  VehicleAdAssignment,
  AdStatusHistory,
  GpsLocationLog,
  InstallationVerification,
  PartnerEarning,
  PartnerPayout,
  ClientInvoice,
  ClientPayment,
  SupportTicket,
  ClientCreditTransaction,
  AdSpaceCatalog,
  CityAdPricing,
  serialize
} = require('../model');

async function getOverview(req, res) {
  const cityScope = getAdminCityScope(req);
  const stateScope = getAdminStateScope(req);
  const zoneScope = getAdminZoneScope(req);
  const zoneRegex = zoneScope ? buildZoneRegex(zoneScope) : null;
  const cityFilter = buildScopeCityFilter(req);
  const vehicleFilter = zoneRegex ? { ...cityFilter, operating_zone: zoneRegex } : cityFilter;

  const [
    clients,
    rawPartners,
    vehicles,
    rawActiveAssignments,
    rawLatestStoppedAssignments,
    rawCampaigns,
    invoices,
    earnings,
    staleMins,
    unavailMins,
    staffUsers
  ] = await Promise.all([
    Client.find().select('status company_name').lean(),
    Partner.find(cityFilter).select('_id approval_status').lean(),
    Vehicle.find(vehicleFilter).lean(),
    VehicleAdAssignment.find({ status: { $in: ['ACTIVE', 'PAUSED'] }, ...cityFilter }).lean(),
    VehicleAdAssignment.find({ status: { $in: ['STOPPED', 'PAUSED'] }, ...cityFilter })
      .sort({ updated_at: -1 })
      .limit(20)
      .populate('vehicle_id', 'vehicle_code registration_number operating_zone')
      .populate('campaign_id', 'name')
      .lean(),
    Campaign.find(cityFilter).populate('client_id', 'company_name').lean(),
    (cityScope || stateScope) ? Promise.resolve([]) : ClientInvoice.find({ status: { $ne: 'VOID' } }).lean(),
    (cityScope || stateScope) ? Promise.resolve([]) : PartnerEarning.find().lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60),
    User.find({ portal: 'ADMIN', role_code: { $in: ['STATE_ADMIN', 'CITY_ADMIN', 'AREA_MANAGER'] } })
      .select('role_code assigned_state assigned_city status')
      .lean()
  ]);

  const scopedVehicleIdSet = new Set(vehicles.map((v) => String(v._id)));
  const scopedPartnerIdSet = new Set(vehicles.map((v) => String(v.partner_id)));
  const partners = zoneScope
    ? rawPartners.filter((p) => scopedPartnerIdSet.has(String(p._id)))
    : rawPartners;
  const activeAssignments = zoneScope
    ? rawActiveAssignments.filter((a) => scopedVehicleIdSet.has(String(a.vehicle_id)))
    : rawActiveAssignments;
  const latestStoppedAssignments = (zoneScope
    ? rawLatestStoppedAssignments.filter((a) => scopedVehicleIdSet.has(String(a.vehicle_id?._id || a.vehicle_id)))
    : rawLatestStoppedAssignments
  ).slice(0, 8);
  const activeCampaignIdSet = new Set(activeAssignments.map((a) => String(a.campaign_id)));
  const campaigns = zoneScope
    ? rawCampaigns.filter((c) => matchesZoneValue(c.target_areas, zoneScope) || activeCampaignIdSet.has(String(c._id)))
    : rawCampaigns;

  let ticketScopeFilter = {};
  if (cityScope) {
    const scopedPartnerIds = partners.map((p) => p._id);
    const scopedVehicleIds = vehicles.map((v) => v._id);
    ticketScopeFilter = {
      $or: [
        { partner_id: { $in: scopedPartnerIds } },
        { vehicle_id: { $in: scopedVehicleIds } }
      ]
    };
  }
  const [unresolvedTickets, pendingAdRequests] = await Promise.all([
    SupportTicket.countDocuments({ status: { $in: ['OPEN', 'IN_PROGRESS', 'SCHEDULED'] }, ...ticketScopeFilter }),
    SupportTicket.countDocuments({ ticket_type: 'AD_REQUEST', status: { $in: ['OPEN', 'IN_PROGRESS', 'SCHEDULED'] }, ...ticketScopeFilter })
  ]);

  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };

  const activeClients = clients.filter((c) => c.status === 'ACTIVE').length;
  const pendingPartnerApprovals = partners.filter((p) => p.approval_status === 'PENDING').length;
  const approvedPartners = partners.filter((p) => p.approval_status === 'APPROVED').length;

  const activeByVehicle = new Map(activeAssignments.map((a) => [String(a.vehicle_id), a]));
  const stoppedVehicleRows = await VehicleAdAssignment.aggregate([
    { $sort: { _id: -1 } },
    { $group: { _id: '$vehicle_id', latestStatus: { $first: '$status' } } }
  ]);
  const latestByVehicle = new Map(stoppedVehicleRows.map((r) => [String(r._id), r.latestStatus]));

  let approvedVehicles = 0;
  let pendingVehicles = 0;
  let vehiclesWithActiveAd = 0;
  let vehiclesWithStoppedAd = 0;
  let vehiclesWithNoAd = 0;
  let gpsOnline = 0;
  let gpsStale = 0;
  let gpsUnavailable = 0;
  const missingGpsVehicles = [];

  for (const v of vehicles) {
    if (v.approval_status === 'APPROVED') approvedVehicles++;
    if (v.approval_status === 'PENDING') pendingVehicles++;

    const activeAsn = activeByVehicle.get(String(v._id));
    const latestStatus = latestByVehicle.get(String(v._id));

    if (activeAsn?.status === 'ACTIVE') {
      vehiclesWithActiveAd++;
    } else if (activeAsn?.status === 'PAUSED' || latestStatus === 'STOPPED') {
      vehiclesWithStoppedAd++;
    } else {
      vehiclesWithNoAd++;
    }

    const freshness = await computeGpsFreshness(v.last_gps_at, gpsSettings);
    if (freshness.status === 'ONLINE') gpsOnline++;
    else if (freshness.status === 'STALE') {
      gpsStale++;
      if (activeAsn?.status === 'ACTIVE') {
        missingGpsVehicles.push({
          vehicle_id: String(v._id),
          vehicle_code: v.vehicle_code,
          registration_number: v.registration_number,
          gps_status: freshness.status,
          last_gps_at: freshness.last_gps_at
        });
      }
    } else {
      gpsUnavailable++;
      if (activeAsn?.status === 'ACTIVE') {
        missingGpsVehicles.push({
          vehicle_id: String(v._id),
          vehicle_code: v.vehicle_code,
          registration_number: v.registration_number,
          gps_status: freshness.status,
          last_gps_at: freshness.last_gps_at
        });
      }
    }
  }

  const now = new Date();
  const in14Days = new Date(now.getTime() + 14 * 86400000);
  const endingSoonCampaigns = campaigns
    .filter((c) => {
      if (c.status !== 'ACTIVE') return false;
      const end = new Date(c.end_date);
      return end >= new Date(now.toISOString().slice(0, 10)) && end <= in14Days;
    })
    .sort((a, b) => a.end_date.localeCompare(b.end_date))
    .slice(0, 10)
    .map((c) => ({
      id: String(c._id),
      campaign_code: c.campaign_code,
      name: c.name,
      end_date: c.end_date,
      city: c.city,
      client_name: c.client_id?.company_name || ''
    }));

  const campaignRevenue = invoices.reduce((s, inv) => s + Number(inv.total_amount || 0), 0);
  const clientCollected = invoices.reduce((s, inv) => s + Number(inv.paid_amount || 0), 0);
  const clientOutstanding = campaignRevenue - clientCollected;

  let partnerPayable = 0;
  let payoutsMade = 0;
  for (const e of earnings) {
    const signed = e.entry_type === 'DEDUCTION' ? -Number(e.amount) : Number(e.amount);
    if (e.payout_status === 'PENDING') partnerPayable += signed;
    if (e.payout_status === 'PAID') payoutsMade += signed;
  }

  const stoppedAdsList = latestStoppedAssignments.map((s) => ({
    id: String(s._id),
    assignment_code: s.assignment_code,
    stop_reason: s.stop_reason,
    updated_at: s.updated_at,
    vehicle_code: s.vehicle_id?.vehicle_code,
    registration_number: s.vehicle_id?.registration_number,
    campaign_name: s.campaign_id?.name
  }));

  const scopedStaff = staffUsers.filter((u) => {
    if (stateScope) {
      const st = String(u.assigned_state || '').trim().toLowerCase();
      if (st === stateScope.toLowerCase()) return true;
      const stateCities = getStateCities(stateScope).map((c) => c.toLowerCase());
      return Boolean(u.assigned_city && stateCities.includes(String(u.assigned_city).trim().toLowerCase()));
    }
    if (cityScope) {
      return String(u.assigned_city || '').trim().toLowerCase() === cityScope.toLowerCase();
    }
    return true;
  });

  res.json({
    staff: {
      state_admins: scopedStaff.filter((u) => u.role_code === 'STATE_ADMIN').length,
      city_admins: scopedStaff.filter((u) => u.role_code === 'CITY_ADMIN').length,
      area_managers: scopedStaff.filter((u) => u.role_code === 'AREA_MANAGER').length
    },
    clients: {
      total: clients.length,
      active: activeClients,
      inactive: clients.length - activeClients
    },
    partners: {
      total: partners.length,
      pending_approvals: pendingPartnerApprovals,
      approved: approvedPartners
    },
    vehicles: {
      total: vehicles.length,
      approved: approvedVehicles,
      pending: pendingVehicles,
      active_ads: vehiclesWithActiveAd,
      stopped_ads: vehiclesWithStoppedAd,
      no_current_ad: vehiclesWithNoAd,
      gps_online: gpsOnline,
      gps_stale: gpsStale,
      gps_unavailable: gpsUnavailable
    },
    campaigns: {
      total: campaigns.length,
      active: campaigns.filter((c) => c.status === 'ACTIVE').length,
      completed: campaigns.filter((c) => c.status === 'COMPLETED').length,
      draft: campaigns.filter((c) => c.status === 'DRAFT').length,
      ending_soon: endingSoonCampaigns
    },
    financials: {
      campaign_revenue: Number(campaignRevenue.toFixed(2)),
      client_collected: Number(clientCollected.toFixed(2)),
      client_outstanding_balance: Number(clientOutstanding.toFixed(2)),
      partner_payable: Number(partnerPayable.toFixed(2)),
      payouts_made: Number(payoutsMade.toFixed(2))
    },
    alerts: {
      campaigns_ending_soon: endingSoonCampaigns,
      stopped_ads: stoppedAdsList,
      missing_gps_updates: missingGpsVehicles,
      unresolved_tickets: unresolvedTickets,
      pending_ad_requests: pendingAdRequests
    }
  });
}

async function listStaff(req, res) {
  const isSuper = req.user?.role_code === 'SUPER_ADMIN';
  const isStateAdmin = req.user?.role_code === 'STATE_ADMIN';
  const isCityAdmin = req.user?.role_code === 'CITY_ADMIN';
  if (!isSuper && !isStateAdmin && !isCityAdmin) {
    throw new AppError(403, 'Insufficient permissions to view staff');
  }

  const query = { portal: 'ADMIN' };
  if (isStateAdmin) {
    query.role_code = { $in: ['CITY_ADMIN', 'AREA_MANAGER'] };
    const st = String(req.user?.assigned_state || '').trim();
    if (st) {
      const escapedState = st.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const stateCities = getStateCities(st);
      const orClause = [{ assigned_state: new RegExp(`^\\s*${escapedState}\\s*$`, 'i') }];
      if (stateCities.length > 0) {
        orClause.push({ assigned_city: { $in: stateCities.map((c) => buildExactCityRegex(c)) } });
      }
      query.$or = orClause;
    }
  } else if (isCityAdmin) {
    if (!req.user?.assigned_city) {
      return res.json({ staff: [] });
    }
    const escapedCity = String(req.user.assigned_city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    query.role_code = 'AREA_MANAGER';
    query.assigned_city = new RegExp(`^\\s*${escapedCity}\\s*$`, 'i');
  }

  const [users, roles] = await Promise.all([
    User.find(query).sort({ _id: 1 }).lean(),
    RolePermission.find({ portal: 'ADMIN' }).lean()
  ]);
  const roleMap = new Map(roles.map((r) => [r.role_code, r.display_name]));
  const staff = users.map((u) => ({
    id: String(u._id),
    user_uid: u.user_uid,
    role_code: u.role_code,
    role_display_name: roleMap.get(u.role_code) || u.role_code,
    assigned_state: u.assigned_state || null,
    assigned_city: u.assigned_city || null,
    assigned_zone: u.assigned_zone || null,
    avatar_url: u.avatar_url || null,
    name: u.name,
    email: u.email,
    mobile: u.mobile,
    two_factor_enabled: Boolean(u.two_factor_enabled),
    status: u.status,
    last_login_at: u.last_login_at,
    created_at: u.created_at
  }));
  res.json({ staff });
}

async function createStaff(req, res) {
  const isSuper = req.user?.role_code === 'SUPER_ADMIN';
  const isStateAdmin = req.user?.role_code === 'STATE_ADMIN';
  const isCityAdmin = req.user?.role_code === 'CITY_ADMIN';
  if (!isSuper && !isStateAdmin && !isCityAdmin) {
    throw new AppError(403, 'Insufficient permissions to create staff');
  }

  const { name, email, mobile, password, role_code, assigned_state = null, assigned_city = null, assigned_zone = null, avatar_url = null, two_factor_enabled = false } = req.body || {};
  const effectiveRole = isCityAdmin ? 'AREA_MANAGER' : role_code;
  if (isStateAdmin && !['CITY_ADMIN', 'AREA_MANAGER'].includes(effectiveRole)) {
    throw new AppError(403, 'State Admin can only create City Admin or Area Manager accounts');
  }
  const effectiveState = isStateAdmin ? req.user.assigned_state : assigned_state;
  const effectiveCity = isCityAdmin ? req.user.assigned_city : assigned_city;
  const allowedRoles = ['SUPER_ADMIN', 'STATE_ADMIN', 'CITY_ADMIN', 'AREA_MANAGER', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_STAFF'];
  if (!name || (!email && !mobile) || !password || !allowedRoles.includes(effectiveRole)) {
    throw new AppError(400, 'name, email or mobile, password, and valid admin role_code are required');
  }
  const cleanState = effectiveState ? String(effectiveState).trim() : null;
  const cleanCity = effectiveCity ? String(effectiveCity).trim() : null;
  const cleanZone = assigned_zone ? String(assigned_zone).trim() : null;
  if (effectiveRole === 'STATE_ADMIN' && !cleanState) {
    throw new AppError(400, 'assigned_state is required for STATE_ADMIN role');
  }
  if ((effectiveRole === 'CITY_ADMIN' || effectiveRole === 'AREA_MANAGER') && !cleanCity) {
    throw new AppError(400, `assigned_city is required for ${effectiveRole} role`);
  }

  const userUid = await nextCode('users', 'USR', 4);
  await assertGlobalUniqueContact({ email, mobile });
  const hash = hashPassword(password);
  const savedAvatarUrl = avatar_url ? await saveBase64Asset(avatar_url, 'avatars', userUid) : null;

  let createdDoc;
  try {
    createdDoc = await User.create({
      user_uid: userUid,
      portal: 'ADMIN',
      role_code: effectiveRole,
      assigned_state: effectiveRole === 'SUPER_ADMIN' ? null : cleanState,
      assigned_city: (effectiveRole === 'SUPER_ADMIN' || effectiveRole === 'STATE_ADMIN') ? null : cleanCity,
      assigned_zone: effectiveRole === 'AREA_MANAGER' ? cleanZone : null,
      avatar_url: savedAvatarUrl,
      name: name.trim(),
      email: email || null,
      mobile: mobile || null,
      password_hash: hash,
      two_factor_enabled: Boolean(two_factor_enabled),
      status: 'ACTIVE'
    });
  } catch (err) {
    if (err?.code === 11000) {
      throw new AppError(409, 'Admin user with this email or mobile already exists');
    }
    throw err;
  }

  const created = {
    id: String(createdDoc._id),
    user_uid: createdDoc.user_uid,
    portal: createdDoc.portal,
    role_code: createdDoc.role_code,
    assigned_state: createdDoc.assigned_state || null,
    assigned_city: createdDoc.assigned_city || null,
    name: createdDoc.name,
    email: createdDoc.email,
    mobile: createdDoc.mobile,
    two_factor_enabled: createdDoc.two_factor_enabled,
    status: createdDoc.status,
    created_at: createdDoc.created_at
  };

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_STAFF_CREATED',
    entityType: 'users',
    entityId: created.id,
    after: created
  });

  res.status(201).json({ staff: created });
}

async function updateStaff(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Staff user not found');
  const isSuper = req.user?.role_code === 'SUPER_ADMIN';
  const isStateAdmin = req.user?.role_code === 'STATE_ADMIN';
  const isCityAdmin = req.user?.role_code === 'CITY_ADMIN';
  if (!isSuper && !isStateAdmin && !isCityAdmin) {
    throw new AppError(403, 'Insufficient permissions to update staff');
  }

  const { role_code, assigned_state, assigned_city, assigned_zone, avatar_url, status, two_factor_enabled, password, name, email, mobile } = req.body || {};
  const existing = await User.findOne({ _id: id, portal: 'ADMIN' });
  if (!existing) throw new AppError(404, 'Staff user not found');

  if (isStateAdmin && !['CITY_ADMIN', 'AREA_MANAGER'].includes(existing.role_code)) {
    throw new AppError(403, 'State Admin can only manage City Admins and Area Managers');
  }
  if (isCityAdmin) {
    if (existing.role_code !== 'AREA_MANAGER') {
      throw new AppError(403, 'City Admin can only manage Area Managers');
    }
    assertCityAccess(req, existing.assigned_city, 'area manager');
  }

  const before = { role_code: existing.role_code, assigned_state: existing.assigned_state || null, assigned_city: existing.assigned_city || null, assigned_zone: existing.assigned_zone || null, status: existing.status, two_factor_enabled: existing.two_factor_enabled };
  if (role_code && !isCityAdmin && !isStateAdmin) {
    if (!['SUPER_ADMIN', 'STATE_ADMIN', 'CITY_ADMIN', 'AREA_MANAGER', 'OPERATIONS_ADMIN', 'FINANCE_ADMIN', 'SUPPORT_STAFF'].includes(role_code)) {
      throw new AppError(400, 'Invalid admin role_code');
    }
    existing.role_code = role_code;
  }
  if (name !== undefined && String(name).trim()) existing.name = String(name).trim();
  if (email !== undefined) existing.email = email ? String(email).trim() : null;
  if (mobile !== undefined) existing.mobile = mobile ? String(mobile).trim() : null;
  await assertGlobalUniqueContact({ email: existing.email, mobile: existing.mobile, excludeUserId: existing._id });
  if (assigned_state !== undefined && !isCityAdmin && !isStateAdmin) {
    existing.assigned_state = existing.role_code === 'SUPER_ADMIN' ? null : (assigned_state ? String(assigned_state).trim() : null);
  }
  if (assigned_city !== undefined && !isCityAdmin) {
    existing.assigned_city = (existing.role_code === 'SUPER_ADMIN' || existing.role_code === 'STATE_ADMIN') ? null : (assigned_city ? String(assigned_city).trim() : null);
  }
  if (assigned_zone !== undefined) {
    existing.assigned_zone = existing.role_code === 'AREA_MANAGER' ? (assigned_zone ? String(assigned_zone).trim() : null) : null;
  }
  if ((existing.role_code === 'CITY_ADMIN' || existing.role_code === 'AREA_MANAGER') && !existing.assigned_city) {
    throw new AppError(400, `assigned_city is required for ${existing.role_code} role`);
  }
  if (status) existing.status = status;
  if (avatar_url !== undefined) {
    existing.avatar_url = avatar_url ? await saveBase64Asset(avatar_url, 'avatars', existing.user_uid) : null;
  }
  if (two_factor_enabled !== undefined) existing.two_factor_enabled = Boolean(two_factor_enabled);
  if (password) existing.password_hash = hashPassword(password);
  await existing.save();

  const updated = {
    id: String(existing._id),
    user_uid: existing.user_uid,
    role_code: existing.role_code,
    assigned_city: existing.assigned_city || null,
    assigned_zone: existing.assigned_zone || null,
    name: existing.name,
    email: existing.email,
    mobile: existing.mobile,
    two_factor_enabled: existing.two_factor_enabled,
    status: existing.status
  };

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_STAFF_UPDATED',
    entityType: 'users',
    entityId: id,
    before,
    after: updated
  });

  res.json({ staff: updated });
}

async function impersonateStaff(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Staff user not found');
  const isSuper = req.user?.role_code === 'SUPER_ADMIN';
  const isStateAdmin = req.user?.role_code === 'STATE_ADMIN';
  const isCityAdmin = req.user?.role_code === 'CITY_ADMIN';
  if (!isSuper && !isStateAdmin && !isCityAdmin) {
    throw new AppError(403, 'Insufficient permissions to impersonate staff');
  }

  const target = await User.findOne({ _id: id, portal: 'ADMIN' });
  if (!target) throw new AppError(404, 'Staff user not found');
  if (isStateAdmin && !['CITY_ADMIN', 'AREA_MANAGER'].includes(target.role_code)) {
    throw new AppError(403, 'State Admin can only log in as City Admins or Area Managers in their state');
  }
  if (isCityAdmin) {
    if (target.role_code !== 'AREA_MANAGER') {
      throw new AppError(403, 'City Admin can only log in as Area Managers in their city');
    }
    assertCityAccess(req, target.assigned_city, 'area manager');
  }
  if (target.role_code === 'SUPER_ADMIN') {
    throw new AppError(403, 'Cannot impersonate a Super Admin account');
  }
  if (target.status !== 'ACTIVE') {
    throw new AppError(403, `Admin account is ${target.status.toLowerCase()}. Activate it before logging in.`);
  }

  const tokens = await issueTokensForUser(target, req);
  await writeAuditLog({
    actor: req.user,
    action: 'SUPER_ADMIN_STAFF_LOGIN',
    entityType: 'users',
    entityId: target._id,
    after: { impersonated_user_id: String(target._id), role_code: target.role_code, assigned_city: target.assigned_city || null }
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(target._id)
  });
}

async function getSettings(req, res) {
  const rows = await SystemSetting.find().lean();
  const settings = {};
  for (const r of rows) settings[r.key] = r.value;
  res.json({ settings });
}

async function updateSettings(req, res) {
  const entries = Object.entries(req.body || {});
  for (const [k, v] of entries) {
    await SystemSetting.findOneAndUpdate(
      { key: String(k) },
      { $set: { value: String(v), updated_by: req.user._id } },
      { upsert: true, returnDocument: 'after' }
    );
  }
  await writeAuditLog({
    actor: req.user,
    action: 'SYSTEM_SETTINGS_UPDATED',
    entityType: 'system_settings',
    after: req.body
  });
  return getSettings(req, res);
}

// --- CLIENT MANAGEMENT (3.2) ---
const KNOWN_CLIENT_CITIES = ['Muzaffarpur', 'Lucknow', 'Kanpur', 'Delhi', 'Varanasi', 'Gurugram', 'Noida', 'Jaipur', 'Patna', 'Samastipur', 'Muzaffarnagar', 'Agra', 'Ghaziabad', 'Prayagraj'];

function inferClientCity(c, cCamps) {
  if (c.city) return c.city;
  const campCity = cCamps.find((cm) => cm.city)?.city;
  if (campCity) return campCity;
  const hay = `${c.billing_address || ''} ${c.company_name || ''}`.toLowerCase();
  const matched = KNOWN_CLIENT_CITIES.find((cityName) => hay.includes(cityName.toLowerCase()));
  return matched || null;
}

async function listClients(req, res) {
  const { search = '', status = '' } = req.query;
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const query = {};
  if (status) query.status = status;
  if (search) {
    const regex = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query.$or = [{ company_name: regex }, { client_code: regex }, { contact_person: regex }];
  }

  const [clients, campaigns, activeAsn, clientUsers, invoices] = await Promise.all([
    Client.find(query).sort({ _id: -1 }).lean(),
    Campaign.find().select('client_id status city target_areas').lean(),
    VehicleAdAssignment.find({ status: 'ACTIVE' }).populate('vehicle_id', 'operating_zone city').select('client_id vehicle_id city').lean(),
    ClientUser.find().select('client_id').lean(),
    ClientInvoice.find({ status: { $ne: 'VOID' } }).select('client_id total_amount paid_amount').lean()
  ]);

  const scopedClients = (cityScope || zoneScope)
    ? clients.filter((c) => {
        const cid = String(c._id);
        const cCamps = campaigns.filter((cm) => String(cm.client_id) === cid);
        const cAsns = activeAsn.filter((a) => String(a.client_id) === cid);
        const clientCity = inferClientCity(c, cCamps);
        if (cityScope) {
          const cityLower = cityScope.toLowerCase();
          const hasCityMatch =
            (clientCity && clientCity.toLowerCase() === cityLower) ||
            cCamps.some((cm) => String(cm.city || '').trim().toLowerCase() === cityLower) ||
            cAsns.some((a) => String(a.city || a.vehicle_id?.city || '').trim().toLowerCase() === cityLower);
          if (!hasCityMatch) return false;
        }
        if (zoneScope) {
          const hasZoneCamp = cCamps.some((cm) =>
            Array.isArray(cm.target_areas)
              ? cm.target_areas.some((area) => matchesZoneValue(area, zoneScope))
              : matchesZoneValue(cm.target_areas, zoneScope)
          );
          const hasZoneAsn = cAsns.some((a) => matchesZoneValue(a.vehicle_id?.operating_zone, zoneScope));
          return hasZoneCamp || hasZoneAsn;
        }
        return true;
      })
    : clients;

  const enriched = scopedClients.map((c) => {
    const cid = String(c._id);
    const cCamps = campaigns.filter((cm) => String(cm.client_id) === cid);
    const cActiveAsn = zoneScope
      ? activeAsn.filter((a) => String(a.client_id) === cid && matchesZoneValue(a.vehicle_id?.operating_zone, zoneScope))
      : activeAsn.filter((a) => String(a.client_id) === cid);
    const outstanding = invoices
      .filter((inv) => String(inv.client_id) === cid)
      .reduce((s, inv) => s + (Number(inv.total_amount) - Number(inv.paid_amount)), 0);

    const clientArea = zoneScope
      ? (cCamps.map((cm) => cm.target_areas).find((ta) => ta && matchesZoneValue(ta, zoneScope))
        || cActiveAsn.map((a) => a.vehicle_id?.operating_zone).find((z) => z && matchesZoneValue(z, zoneScope))
        || zoneScope)
      : (cCamps.map((cm) => (Array.isArray(cm.target_areas) ? cm.target_areas.join(', ') : cm.target_areas)).find(Boolean)
        || cActiveAsn.map((a) => a.vehicle_id?.operating_zone).find(Boolean)
        || null);

    return {
      ...serialize(c),
      city: inferClientCity(c, cCamps),
      area: clientArea || null,
      campaign_count: cCamps.length,
      active_campaign_count: cCamps.filter((cm) => cm.status === 'ACTIVE').length,
      active_vehicle_count: cActiveAsn.length,
      user_count: clientUsers.filter((cu) => String(cu.client_id) === cid).length,
      outstanding_balance: Number(outstanding.toFixed(2))
    };
  });

  res.json({ clients: enriched });
}

async function createClient(req, res) {
  const {
    company_name,
    brand_name,
    contact_person,
    mobile,
    email,
    city,
    billing_address,
    gstin,
    logo,
    business_category = 'All Others',
    gps_detail_level = 'PRECISE',
    allow_campaign_creation = false,
    allow_assignment_requests = true,
    allow_support_requests = true,
    notes,
    initial_user
  } = req.body || {};

  if (!company_name || !contact_person || !mobile || !email) {
    throw new AppError(400, 'company_name, contact_person, mobile, and email are required');
  }

  if (initial_user && (initial_user.email || initial_user.mobile)) {
    await assertGlobalUniqueContact({ email: initial_user.email, mobile: initial_user.mobile });
  }

  const result = await withTransaction(async (session) => {
    const clientCode = await nextCode('clients', 'CL', 4, session);
    const logoUrl = await saveBase64Asset(logo, 'logos', clientCode);

    const [clientDoc] = await Client.create([{
      client_code: clientCode,
      company_name: company_name.trim(),
      brand_name: brand_name || company_name.trim(),
      contact_person: contact_person.trim(),
      mobile: mobile.trim(),
      email: email.trim(),
      city: city ? String(city).trim() : (req.user?.assigned_city || null),
      billing_address: billing_address || null,
      gstin: gstin || null,
      logo_url: logoUrl,
      business_category: String(business_category || 'All Others').trim() || 'All Others',
      status: 'ACTIVE',
      gps_detail_level,
      allow_campaign_creation: Boolean(allow_campaign_creation),
      allow_assignment_requests: Boolean(allow_assignment_requests),
      allow_support_requests: Boolean(allow_support_requests),
      notes: notes || null,
      created_by: req.user._id
    }], session ? { session } : {});

    let createdUser = null;
    if (initial_user && (initial_user.email || initial_user.mobile)) {
      const userUid = await nextCode('users', 'USR', 4, session);
      const clientRole = initial_user.client_role || 'CLIENT_OWNER';
      const inviteToken = initial_user.password ? null : crypto.randomBytes(24).toString('hex');
      const passwordHash = initial_user.password ? hashPassword(initial_user.password) : null;
      const userStatus = initial_user.password ? 'ACTIVE' : 'INVITED';

      const [uDoc] = await User.create([{
        user_uid: userUid,
        portal: 'CLIENT',
        role_code: clientRole,
        name: initial_user.name || contact_person.trim(),
        email: initial_user.email || null,
        mobile: initial_user.mobile || null,
        password_hash: passwordHash,
        status: userStatus,
        invite_token: inviteToken,
        invite_expires_at: inviteToken ? new Date(Date.now() + 7 * 86400 * 1000) : null
      }], session ? { session } : {});

      await ClientUser.create([{
        client_id: clientDoc._id,
        user_id: uDoc._id,
        client_role: clientRole,
        status: userStatus
      }], session ? { session } : {});

      createdUser = {
        id: String(uDoc._id),
        user_uid: uDoc.user_uid,
        name: uDoc.name,
        email: uDoc.email,
        mobile: uDoc.mobile,
        role_code: uDoc.role_code,
        status: uDoc.status,
        invite_token: uDoc.invite_token
      };
    }

    const client = serialize(clientDoc);
    await writeAuditLog({
      actor: req.user,
      action: 'CLIENT_CREATED',
      entityType: 'clients',
      entityId: client.id,
      clientId: clientDoc._id,
      after: client,
      session
    });

    return { client, initial_user: createdUser };
  });

  res.status(201).json(result);
}

async function getClientDetail(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const client = await Client.findById(id).lean();
  if (!client) throw new AppError(404, 'Client not found');

  const [cuRows, campaigns, assignments, invoices, payments] = await Promise.all([
    ClientUser.find({ client_id: client._id }).populate('user_id').sort({ _id: 1 }).lean(),
    Campaign.find({ client_id: client._id }).sort({ _id: -1 }).lean(),
    VehicleAdAssignment.find({ client_id: client._id }).select('campaign_id status').lean(),
    ClientInvoice.find({ client_id: client._id }).populate('campaign_id', 'name').sort({ _id: -1 }).lean(),
    ClientPayment.find({ client_id: client._id }).populate('invoice_id', 'invoice_number').sort({ _id: -1 }).lean()
  ]);

  const users = cuRows.filter((cu) => cu.user_id).map((cu) => ({
    id: String(cu.user_id._id),
    user_uid: cu.user_id.user_uid,
    name: cu.user_id.name,
    email: cu.user_id.email,
    mobile: cu.user_id.mobile,
    status: cu.user_id.status,
    last_login_at: cu.user_id.last_login_at,
    invite_token: cu.user_id.invite_token,
    client_role: cu.client_role,
    custom_permissions: cu.custom_permissions,
    membership_status: cu.status
  }));

  const enrichedCampaigns = campaigns.map((cm) => {
    const cmId = String(cm._id);
    const cmAsn = assignments.filter((a) => String(a.campaign_id) === cmId);
    return {
      ...serialize(cm),
      total_assignments: cmAsn.length,
      active_assignments: cmAsn.filter((a) => a.status === 'ACTIVE').length
    };
  });

  res.json({
    client: serialize(client),
    users,
    campaigns: enrichedCampaigns,
    invoices: invoices.map((inv) => ({ ...serialize(inv), campaign_name: inv.campaign_id?.name })),
    payments: payments.map((p) => ({ ...serialize(p), invoice_number: p.invoice_id?.invoice_number }))
  });
}

async function updateClient(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const existing = await Client.findById(id);
  if (!existing) throw new AppError(404, 'Client not found');

  const before = serialize(existing);
  const body = req.body || {};
  if (body.logo) existing.logo_url = await saveBase64Asset(body.logo, 'logos', existing.client_code);
  if (body.company_name !== undefined) existing.company_name = body.company_name;
  if (body.brand_name !== undefined) existing.brand_name = body.brand_name;
  if (body.contact_person !== undefined) existing.contact_person = body.contact_person;
  if (body.mobile !== undefined) existing.mobile = body.mobile;
  if (body.email !== undefined) existing.email = body.email;
  if (body.billing_address !== undefined) existing.billing_address = body.billing_address;
  if (body.gstin !== undefined) existing.gstin = body.gstin;
  if (body.status !== undefined) existing.status = body.status;
  if (body.business_category !== undefined) existing.business_category = String(body.business_category || 'All Others').trim() || 'All Others';
  if (body.gps_detail_level !== undefined) existing.gps_detail_level = body.gps_detail_level;
  if (body.allow_campaign_creation !== undefined) existing.allow_campaign_creation = Boolean(body.allow_campaign_creation);
  if (body.allow_assignment_requests !== undefined) existing.allow_assignment_requests = Boolean(body.allow_assignment_requests);
  if (body.allow_support_requests !== undefined) existing.allow_support_requests = Boolean(body.allow_support_requests);
  if (body.notes !== undefined) existing.notes = body.notes;
  await existing.save();

  const updated = serialize(existing);
  await writeAuditLog({
    actor: req.user,
    action: 'CLIENT_UPDATED',
    entityType: 'clients',
    entityId: updated.id,
    clientId: existing._id,
    before,
    after: updated
  });

  res.json({ client: updated });
}

async function impersonateClient(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const client = await Client.findById(id).lean();
  if (!client) throw new AppError(404, 'Client not found');
  if (client.status !== 'ACTIVE') {
    throw new AppError(403, `Client account is ${client.status.toLowerCase()}. Activate it before logging in.`);
  }

  const clientUsers = await ClientUser.find({ client_id: client._id, status: 'ACTIVE' }).lean();
  const preferredCu =
    clientUsers.find((cu) => cu.client_role === 'CLIENT_OWNER') ||
    clientUsers[0];
  if (!preferredCu) {
    throw new AppError(404, 'No active portal user found for this client');
  }

  const user = await User.findOne({ _id: preferredCu.user_id, portal: 'CLIENT' });
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(403, 'Client portal user is not active');
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_CLIENT_LOGIN',
    entityType: 'clients',
    entityId: client._id,
    clientId: client._id,
    after: { impersonated_user_id: String(user._id), client_code: client.client_code }
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id),
    client: serialize(client)
  });
}

async function impersonatePartner(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Partner not found');
  const partner = await Partner.findById(id).lean();
  if (!partner) throw new AppError(404, 'Partner not found');
  assertCityAccess(req, partner.city, 'partner');

  if (partner.approval_status === 'SUSPENDED' || partner.approval_status === 'REJECTED') {
    throw new AppError(403, `Partner account is ${partner.approval_status.toLowerCase()}. Approve or reactivate before logging in.`);
  }

  const user = await User.findOne({ _id: partner.user_id, portal: 'PARTNER' });
  if (!user) throw new AppError(404, 'No portal user found for this partner');
  if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
    throw new AppError(403, `Partner user account is ${user.status.toLowerCase()}.`);
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_PARTNER_LOGIN',
    entityType: 'partners',
    entityId: partner._id,
    partnerId: partner._id,
    after: { impersonated_user_id: String(user._id), partner_code: partner.partner_code }
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id),
    partner: serialize(partner)
  });
}

async function addClientCreditsByAdmin(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const { credits, note = '' } = req.body || {};
  const creditAmount = Math.round(Number(credits));
  if (!Number.isFinite(creditAmount) || creditAmount <= 0) {
    throw new AppError(400, 'Please enter a valid number of credits greater than 0');
  }

  const client = await Client.findById(id);
  if (!client) throw new AppError(404, 'Client not found');

  client.credit_balance = Number(client.credit_balance || 0) + creditAmount;
  await client.save();

  const txCode = await nextCode('client_credit_transactions', 'CRD', 4);
  const txDoc = await ClientCreditTransaction.create({
    tx_code: txCode,
    client_id: client._id,
    tx_type: 'ADMIN_CREDIT',
    amount_inr: creditAmount,
    credits: creditAmount,
    conversion_rate: 1,
    payment_method: 'SUPER_ADMIN',
    reference: txCode,
    note: note ? String(note).trim() : `Credits added by ${req.user.name || 'Super Admin'}`,
    created_by: req.user._id
  });

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_CLIENT_CREDITS_ADDED',
    entityType: 'clients',
    entityId: String(client._id),
    clientId: client._id,
    after: { credits_added: creditAmount, credit_balance: client.credit_balance }
  });

  res.status(201).json({
    client: serialize(client),
    credit_balance: client.credit_balance,
    transaction: serialize(txDoc)
  });
}

async function createClientUser(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const { name, email, mobile, password, client_role = 'VIEWER', custom_permissions } = req.body || {};
  if (!name || (!email && !mobile)) {
    throw new AppError(400, 'name and email or mobile are required');
  }
  if (!['CLIENT_OWNER', 'CAMPAIGN_MANAGER', 'VIEWER'].includes(client_role)) {
    throw new AppError(400, 'client_role must be CLIENT_OWNER, CAMPAIGN_MANAGER, or VIEWER');
  }

  const client = await Client.findById(id).lean();
  if (!client) throw new AppError(404, 'Client not found');

  const result = await withTransaction(async (session) => {
    await assertGlobalUniqueContact({ email, mobile, session });
    const userUid = await nextCode('users', 'USR', 4, session);
    const inviteToken = password ? null : crypto.randomBytes(24).toString('hex');
    const passwordHash = password ? hashPassword(password) : null;
    const status = password ? 'ACTIVE' : 'INVITED';

    let uDoc;
    try {
      [uDoc] = await User.create([{
        user_uid: userUid,
        portal: 'CLIENT',
        role_code: client_role,
        name: name.trim(),
        email: email || null,
        mobile: mobile || null,
        password_hash: passwordHash,
        status,
        invite_token: inviteToken,
        invite_expires_at: inviteToken ? new Date(Date.now() + 7 * 86400 * 1000) : null
      }], session ? { session } : {});
    } catch (err) {
      if (err?.code === 11000) {
        throw new AppError(409, 'A client portal user with this email or mobile already exists');
      }
      throw err;
    }

    await ClientUser.create([{
      client_id: client._id,
      user_id: uDoc._id,
      client_role,
      custom_permissions: Array.isArray(custom_permissions) ? custom_permissions : [],
      status
    }], session ? { session } : {});

    const created = {
      id: String(uDoc._id),
      user_uid: uDoc.user_uid,
      name: uDoc.name,
      email: uDoc.email,
      mobile: uDoc.mobile,
      role_code: uDoc.role_code,
      status: uDoc.status,
      invite_token: uDoc.invite_token,
      client_id: String(client._id),
      client_role
    };

    await writeAuditLog({
      actor: req.user,
      action: 'CLIENT_USER_CREATED',
      entityType: 'client_users',
      entityId: created.id,
      clientId: client._id,
      after: created,
      session
    });

    return created;
  });

  res.status(201).json({ user: result });
}

async function updateClientUser(req, res) {
  const { clientId, userId } = req.params;
  if (!isValidObjectId(clientId) || !isValidObjectId(userId)) throw new AppError(404, 'Client user not found');
  const { client_role, status, password, regenerate_invite } = req.body || {};

  const cu = await ClientUser.findOne({ client_id: clientId, user_id: userId });
  const user = await User.findById(userId);
  if (!cu || !user) throw new AppError(404, 'Client user not found');

  if (client_role) {
    if (!['CLIENT_OWNER', 'CAMPAIGN_MANAGER', 'VIEWER'].includes(client_role)) {
      throw new AppError(400, 'Invalid client_role');
    }
    user.role_code = client_role;
    cu.client_role = client_role;
  }
  if (status) {
    user.status = status;
    cu.status = status;
  }
  if (password) {
    user.password_hash = hashPassword(password);
    user.status = 'ACTIVE';
    cu.status = 'ACTIVE';
  }
  if (regenerate_invite) {
    user.invite_token = crypto.randomBytes(24).toString('hex');
    user.invite_expires_at = new Date(Date.now() + 7 * 86400 * 1000);
  }
  await user.save();
  await cu.save();

  res.json({
    user: {
      id: String(user._id),
      user_uid: user.user_uid,
      name: user.name,
      email: user.email,
      mobile: user.mobile,
      role_code: user.role_code,
      status: user.status,
      invite_token: user.invite_token,
      client_role: cu.client_role
    }
  });
}

// --- CAMPAIGN & CREATIVE MANAGEMENT (3.3) ---
async function listCampaigns(req, res) {
  const { client_id, city, status, search } = req.query;
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const query = {};
  if (client_id && isValidObjectId(client_id)) query.client_id = client_id;
  const scopedCityFilter = buildScopeCityFilter(req);
  if (scopedCityFilter.city) query.city = scopedCityFilter.city;
  else if (city) query.city = buildExactCityRegex(city);
  if (status) query.status = status;

  const [campaigns, assignments, creatives] = await Promise.all([
    Campaign.find(query).populate('client_id', 'company_name client_code').sort({ _id: -1 }).lean(),
    VehicleAdAssignment.find().populate('vehicle_id', 'operating_zone').select('campaign_id vehicle_id status').lean(),
    AdCreative.find().select('campaign_id').lean()
  ]);

  const zoneCampaignIds = zoneScope
    ? new Set(
      assignments
        .filter((a) => matchesZoneValue(a.vehicle_id?.operating_zone, zoneScope))
        .map((a) => String(a.campaign_id))
    )
    : null;
  const scopedCampaigns = zoneScope
    ? campaigns.filter((c) => matchesZoneValue(c.target_areas, zoneScope) || zoneCampaignIds.has(String(c._id)))
    : campaigns;

  let result = scopedCampaigns.map((c) => {
    const cid = String(c._id);
    const cAsn = assignments.filter((a) => String(a.campaign_id) === cid);
    const running = cAsn.filter((a) => a.status === 'ACTIVE').length;
    const stopped = cAsn.filter((a) => ['STOPPED', 'PAUSED'].includes(a.status)).length;
    return {
      ...serialize(c),
      client_id: c.client_id ? String(c.client_id._id) : String(c.client_id),
      client_name: c.client_id?.company_name || '',
      client_code: c.client_id?.client_code || '',
      assigned_count: cAsn.length,
      running_count: running,
      stopped_count: stopped,
      creative_count: creatives.filter((cr) => String(cr.campaign_id) === cid).length,
      remaining_inventory: Math.max(0, (c.target_vehicle_capacity || 0) - running)
    };
  });

  if (search) {
    const q = String(search).toLowerCase();
    result = result.filter((c) =>
      c.name.toLowerCase().includes(q) ||
      c.campaign_code.toLowerCase().includes(q) ||
      c.client_name.toLowerCase().includes(q)
    );
  }

  res.json({ campaigns: result });
}

async function createCampaign(req, res) {
  const {
    client_id,
    name,
    objective,
    city,
    target_areas,
    start_date,
    end_date,
    status = 'DRAFT',
    target_vehicle_capacity = 10,
    billing_model = 'PER_VEHICLE_PER_DAY',
    client_billing_rate = 0,
    campaign_budget = 0,
    default_partner_daily_rate = 50,
    initial_creative
  } = req.body || {};

  if (!client_id || !name || !city || !start_date || !end_date) {
    throw new AppError(400, 'client_id, name, city, start_date, and end_date are required');
  }
  assertCityAccess(req, city, 'campaign');
  if (!isValidObjectId(client_id)) throw new AppError(404, 'Client not found');

  const client = await Client.findById(client_id).lean();
  if (!client) throw new AppError(404, 'Client not found');

  const result = await withTransaction(async (session) => {
    const campaignCode = await nextCode('campaigns', 'CMP', 4, session);
    const [campDoc] = await Campaign.create([{
      campaign_code: campaignCode,
      client_id: client._id,
      name: name.trim(),
      objective: objective || null,
      city: city.trim(),
      target_areas: target_areas || null,
      start_date,
      end_date,
      status,
      target_vehicle_capacity: Number(target_vehicle_capacity),
      billing_model,
      client_billing_rate: Number(client_billing_rate),
      campaign_budget: Number(campaign_budget),
      default_partner_daily_rate: Number(default_partner_daily_rate),
      created_by: req.user._id
    }], session ? { session } : {});

    let creative = null;
    if (initial_creative && initial_creative.title) {
      const crCode = await nextCode('ad_creatives', 'CR', 4, session);
      const artUrl = await saveBase64Asset(initial_creative.artwork, 'creatives', crCode);
      const [crDoc] = await AdCreative.create([{
        creative_code: crCode,
        campaign_id: campDoc._id,
        client_id: client._id,
        title: initial_creative.title,
        version: initial_creative.version || 'v1',
        artwork_url: artUrl,
        cover_size: initial_creative.cover_size || 'Standard Rear Stepney (12 inch)',
        material: initial_creative.material || 'Weatherproof Vinyl Flex',
        print_vendor: initial_creative.print_vendor || null,
        production_batch: initial_creative.production_batch || null,
        production_status: initial_creative.production_status || 'READY',
        installation_notes: initial_creative.installation_notes || null,
        created_by: req.user._id
      }], session ? { session } : {});
      creative = serialize(crDoc);
    }

    const campaign = serialize(campDoc);
    await writeAuditLog({
      actor: req.user,
      action: 'CAMPAIGN_CREATED',
      entityType: 'campaigns',
      entityId: campaign.id,
      clientId: client._id,
      after: campaign,
      session
    });

    return { campaign, creative };
  });

  res.status(201).json(result);
}

async function getCampaignDetail(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign not found');
  const campaign = await Campaign.findById(id).populate('client_id', 'company_name client_code').lean();
  if (!campaign) throw new AppError(404, 'Campaign not found');
  assertCityAccess(req, campaign.city, 'campaign');

  const [creatives, asnDocs, staleMins, unavailMins] = await Promise.all([
    AdCreative.find({ campaign_id: id }).sort({ _id: -1 }).lean(),
    VehicleAdAssignment.find({ campaign_id: id })
      .populate('vehicle_id')
      .populate('partner_id')
      .populate('creative_id')
      .sort({ _id: -1 })
      .lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60)
  ]);

  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };
  const assignments = await Promise.all(asnDocs.map(async (row) => ({
    ...serialize(row),
    vehicle_code: row.vehicle_id?.vehicle_code,
    registration_number: row.vehicle_id?.registration_number,
    masked_identifier: row.vehicle_id?.masked_identifier,
    vehicle_city: row.vehicle_id?.city,
    last_gps_at: row.vehicle_id?.last_gps_at,
    last_gps_lat: row.vehicle_id?.last_gps_lat,
    last_gps_lng: row.vehicle_id?.last_gps_lng,
    physical_cover_status: row.vehicle_id?.physical_cover_status,
    partner_code: row.partner_id?.partner_code,
    partner_name: row.partner_id?.full_name,
    partner_mobile: row.partner_id?.mobile,
    creative_title: row.creative_id?.title,
    artwork_url: row.creative_id?.artwork_url,
    gps_freshness: await computeGpsFreshness(row.vehicle_id?.last_gps_at, gpsSettings)
  })));

  res.json({
    campaign: {
      ...serialize(campaign),
      client_id: String(campaign.client_id?._id || campaign.client_id),
      client_name: campaign.client_id?.company_name,
      client_code: campaign.client_id?.client_code
    },
    creatives: creatives.map(serialize),
    assignments
  });
}

async function updateCampaign(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign not found');
  const existing = await Campaign.findById(id);
  if (!existing) throw new AppError(404, 'Campaign not found');
  assertCityAccess(req, existing.city, 'campaign');

  const before = serialize(existing);
  const b = req.body || {};
  if (b.city !== undefined) assertCityAccess(req, b.city, 'campaign');
  const fields = ['name', 'objective', 'city', 'target_areas', 'start_date', 'end_date', 'status', 'target_vehicle_capacity', 'billing_model', 'client_billing_rate', 'campaign_budget', 'default_partner_daily_rate'];
  for (const f of fields) {
    if (b[f] !== undefined) existing[f] = b[f];
  }
  await existing.save();

  const updated = serialize(existing);
  await writeAuditLog({
    actor: req.user,
    action: 'CAMPAIGN_UPDATED',
    entityType: 'campaigns',
    entityId: id,
    clientId: existing.client_id,
    before,
    after: updated
  });

  res.json({ campaign: updated });
}

async function addCampaignCreative(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign not found');
  const {
    title,
    version = 'v1',
    artwork,
    cover_size,
    material,
    print_vendor,
    production_batch,
    production_status = 'READY',
    installation_notes
  } = req.body || {};

  if (!title) throw new AppError(400, 'Creative title is required');
  const campaign = await Campaign.findById(id).lean();
  if (!campaign) throw new AppError(404, 'Campaign not found');
  assertCityAccess(req, campaign.city, 'campaign');

  const crCode = await nextCode('ad_creatives', 'CR', 4);
  const artUrl = await saveBase64Asset(artwork, 'creatives', crCode);

  const crDoc = await AdCreative.create({
    creative_code: crCode,
    campaign_id: campaign._id,
    client_id: campaign.client_id,
    title: title.trim(),
    version,
    artwork_url: artUrl,
    cover_size: cover_size || 'Standard Rear Stepney (12 inch)',
    material: material || 'Weatherproof Vinyl Flex',
    print_vendor: print_vendor || null,
    production_batch: production_batch || null,
    production_status,
    installation_notes: installation_notes || null,
    created_by: req.user._id
  });

  const creative = serialize(crDoc);
  await writeAuditLog({
    actor: req.user,
    action: 'CREATIVE_UPLOADED',
    entityType: 'ad_creatives',
    entityId: creative.id,
    clientId: campaign.client_id,
    after: creative
  });

  res.status(201).json({ creative });
}

// --- PARTNER & VEHICLE MANAGEMENT (3.4) ---
function sanitizePartnerForAdmin(p, includeSensitive, extra = {}) {
  const base = {
    id: String(p._id),
    partner_code: p.partner_code,
    user_id: String(p.user_id),
    full_name: p.full_name,
    mobile: p.mobile,
    alternate_mobile: p.alternate_mobile,
    city: p.city,
    operating_zone: p.operating_zone,
    driver_photo_url: p.driver_photo_url,
    identity_doc_type: p.identity_doc_type,
    identity_doc_number: p.identity_doc_number_encrypted ? decryptText(p.identity_doc_number_encrypted) : null,
    identity_doc_url: p.identity_doc_url || null,
    kyc_status: p.kyc_status || 'PENDING',
    kyc_notes: p.kyc_notes || null,
    kyc_verified_at: p.kyc_verified_at || null,
    payout_method: p.payout_method,
    payout_masked: p.payout_masked,
    approval_status: p.approval_status,
    approval_reason: p.approval_reason,
    approved_at: p.approved_at,
    gps_consent_given: Boolean(p.gps_consent_given),
    gps_consent_at: p.gps_consent_at,
    created_at: p.created_at,
    ...extra
  };

  if (includeSensitive) {
    base.payout_details = {
      method: p.payout_method,
      upi_id: decryptText(p.upi_id_encrypted),
      bank_account_name: decryptText(p.bank_account_name_encrypted),
      bank_account_number: decryptText(p.bank_account_number_encrypted),
      bank_ifsc: decryptText(p.bank_ifsc_encrypted),
      identity_doc_number: decryptText(p.identity_doc_number_encrypted),
      identity_doc_url: p.identity_doc_url
    };
  }
  return base;
}

async function listPartners(req, res) {
  const { approval_status, city, search } = req.query;
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const canViewPayoutDetails = req.user.role_code === 'SUPER_ADMIN' || req.user.permissions.includes('partners:payout_details');

  const query = {};
  if (approval_status) query.approval_status = approval_status;
  const scopedCityFilter = buildScopeCityFilter(req);
  if (scopedCityFilter.city) query.city = scopedCityFilter.city;
  else if (city) query.city = buildExactCityRegex(city);
  if (search) {
    const regex = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query.$or = [{ full_name: regex }, { partner_code: regex }, { mobile: regex }];
  }

  const [partners, vehicles, allTickets] = await Promise.all([
    Partner.find(query).sort({ _id: -1 }).lean(),
    Vehicle.find().select('partner_id vehicle_code registration_number operating_zone').lean(),
    SupportTicket.find({ partner_id: { $ne: null } }).select('partner_id ticket_type status').lean()
  ]);

  const zonePartnerIds = zoneScope
    ? new Set(vehicles.filter((v) => matchesZoneValue(v.operating_zone, zoneScope)).map((v) => String(v.partner_id)))
    : null;
  const scopedPartners = zoneScope
    ? partners.filter((p) => matchesZoneValue(p.operating_zone, zoneScope) || zonePartnerIds.has(String(p._id)))
    : partners;

  const result = scopedPartners.map((p) => {
    const pId = String(p._id);
    const pVehs = vehicles.filter((v) => String(v.partner_id) === pId);
    const pTickets = allTickets.filter((t) => String(t.partner_id) === pId);
    const openTickets = pTickets.filter((t) => ['OPEN', 'IN_PROGRESS', 'SCHEDULED'].includes(t.status));
    const openAdRequests = openTickets.filter((t) => t.ticket_type === 'AD_REQUEST');
    return sanitizePartnerForAdmin(p, canViewPayoutDetails, {
      vehicle_count: pVehs.length,
      primary_vehicle_code: pVehs[0]?.vehicle_code || null,
      primary_registration: pVehs[0]?.registration_number || null,
      total_tickets_count: pTickets.length,
      open_tickets_count: openTickets.length,
      open_ad_requests_count: openAdRequests.length
    });
  });

  res.json({ partners: result });
}

async function createPartnerByAdmin(req, res) {
  const {
    full_name,
    mobile,
    alternate_mobile,
    city,
    operating_zone,
    registration_number,
    vehicle_category = 'E_RICKSHAW',
    vehicle_model,
    driver_photo,
    vehicle_photo,
    vehicle_photo_2,
    payout_method = 'UPI',
    upi_id,
    bank_account_name,
    bank_account_number,
    bank_ifsc,
    auto_approve = true
  } = req.body || {};

  if (!full_name || !mobile || !city || !registration_number) {
    throw new AppError(400, 'full_name, mobile, city, and registration_number are required');
  }
  assertCityAccess(req, city, 'partner');

  const cleanReg = String(registration_number).toUpperCase().replace(/\s+/g, '');

  const created = await withTransaction(async (session) => {
    await assertGlobalUniqueContact({ mobile: mobile.trim(), session });
    const dupVeh = await Vehicle.findOne({ registration_number: cleanReg }).session(session || null);
    if (dupVeh) throw new AppError(409, 'Vehicle registration already exists');

    const userUid = await nextCode('users', 'USR', 4, session);
    const status = auto_approve ? 'ACTIVE' : 'PENDING';
    const approvalStatus = auto_approve ? 'APPROVED' : 'PENDING';

    const [uDoc] = await User.create([{
      user_uid: userUid,
      portal: 'PARTNER',
      role_code: 'PARTNER',
      name: full_name.trim(),
      mobile: mobile.trim(),
      status
    }], session ? { session } : {});

    const partnerCode = await nextCode('partners', 'PT', 4, session);
    const driverPhotoUrl = await saveBase64Asset(driver_photo, 'partners', partnerCode);
    const maskedPayout = maskPayoutValue(payout_method, upi_id, bank_account_number);

    const [pDoc] = await Partner.create([{
      partner_code: partnerCode,
      user_id: uDoc._id,
      full_name: full_name.trim(),
      mobile: mobile.trim(),
      alternate_mobile: alternate_mobile || null,
      city: city.trim(),
      operating_zone: operating_zone || null,
      driver_photo_url: driverPhotoUrl,
      payout_method: payout_method === 'BANK' ? 'BANK' : 'UPI',
      upi_id_encrypted: encryptText(upi_id),
      bank_account_name_encrypted: encryptText(bank_account_name),
      bank_account_number_encrypted: encryptText(bank_account_number),
      bank_ifsc_encrypted: encryptText(bank_ifsc),
      payout_masked: maskedPayout,
      approval_status: approvalStatus,
      approved_by: auto_approve ? req.user._id : null,
      approved_at: auto_approve ? new Date() : null,
      gps_consent_given: true
    }], session ? { session } : {});

    const vehicleCode = await nextCode('vehicles', 'VH', 4, session);
    const vehiclePhotoUrl = await saveBase64Asset(vehicle_photo, 'vehicles', vehicleCode);
    const vehiclePhoto2Url = await saveBase64Asset(vehicle_photo_2, 'vehicles', `${vehicleCode}-2`);
    const validCategory = ['E_RICKSHAW', 'TAXI_CAB', 'BIKE'].includes(vehicle_category) ? vehicle_category : 'E_RICKSHAW';
    const [vDoc] = await Vehicle.create([{
      vehicle_code: vehicleCode,
      partner_id: pDoc._id,
      registration_number: cleanReg,
      masked_identifier: `${vehicleCode} (${maskVehicleRegistration(cleanReg)})`,
      vehicle_category: validCategory,
      vehicle_model: vehicle_model || (validCategory === 'TAXI_CAB' ? 'Taxi / Cab' : (validCategory === 'BIKE' ? 'Bike' : 'E-Rickshaw')),
      city: city.trim(),
      operating_zone: operating_zone || null,
      vehicle_photo_url: vehiclePhotoUrl,
      vehicle_photo_2_url: vehiclePhoto2Url,
      approval_status: approvalStatus
    }], session ? { session } : {});

    const partner = serialize(pDoc);
    const vehicle = serialize(vDoc);

    await writeAuditLog({
      actor: req.user,
      action: 'PARTNER_ADMIN_CREATED',
      entityType: 'partners',
      entityId: partner.id,
      after: { partner_code: partnerCode, vehicle_code: vehicleCode },
      session
    });

    return { partner, vehicle };
  });

  res.status(201).json(created);
}

async function getPartnerDetail(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Partner not found');
  const canViewPayoutDetails = req.user.role_code === 'SUPER_ADMIN' || req.user.permissions.includes('partners:payout_details');

  const p = await Partner.findById(id).lean();
  if (!p) throw new AppError(404, 'Partner not found');
  assertCityAccess(req, p.city, 'partner', p.operating_zone || '');

  const [vehs, asns, earnings, payouts, tickets, staleMins, unavailMins] = await Promise.all([
    Vehicle.find({ partner_id: id }).lean(),
    VehicleAdAssignment.find({ partner_id: id })
      .populate('campaign_id', 'name')
      .populate('client_id', 'company_name')
      .populate('vehicle_id', 'vehicle_code')
      .sort({ _id: -1 })
      .lean(),
    PartnerEarning.find({ partner_id: id }).sort({ _id: -1 }).limit(100).lean(),
    PartnerPayout.find({ partner_id: id }).sort({ _id: -1 }).lean(),
    SupportTicket.find({ partner_id: id })
      .populate('vehicle_id', 'vehicle_code registration_number')
      .populate('assigned_to', 'name')
      .sort({ _id: -1 })
      .lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60)
  ]);

  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };
  const vehicles = await Promise.all(vehs.map(async (v) => ({
    ...serialize(v),
    gps_freshness: await computeGpsFreshness(v.last_gps_at, gpsSettings)
  })));

  const assignments = asns.map((a) => ({
    ...serialize(a),
    campaign_name: a.campaign_id?.name,
    client_name: a.client_id?.company_name,
    vehicle_code: a.vehicle_id?.vehicle_code
  }));

  const enrichedTickets = tickets.map((t) => ({
    ...serialize(t),
    vehicle_id: t.vehicle_id ? String(t.vehicle_id._id || t.vehicle_id) : null,
    vehicle_code: t.vehicle_id?.vehicle_code || null,
    registration_number: t.vehicle_id?.registration_number || null,
    assigned_to: t.assigned_to ? String(t.assigned_to._id || t.assigned_to) : null,
    assigned_to_name: t.assigned_to?.name || null
  }));

  res.json({
    partner: sanitizePartnerForAdmin(p, canViewPayoutDetails),
    vehicles,
    assignments,
    earnings: earnings.map(serialize),
    payouts: payouts.map(serialize),
    tickets: enrichedTickets
  });
}

async function approveOrRejectPartner(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Partner not found');
  const { approval_status, reason } = req.body || {};
  if (!['APPROVED', 'REJECTED', 'SUSPENDED', 'PENDING'].includes(approval_status)) {
    throw new AppError(400, 'Invalid approval_status');
  }
  if (['REJECTED', 'SUSPENDED'].includes(approval_status) && (!reason || !String(reason).trim())) {
    throw new AppError(400, 'Reason is required when rejecting or suspending a partner');
  }

  const existing = await Partner.findById(id);
  if (!existing) throw new AppError(404, 'Partner not found');
  assertCityAccess(req, existing.city, 'partner', existing.operating_zone || '');
  const oldStatus = existing.approval_status;

  await withTransaction(async (session) => {
    existing.approval_status = approval_status;
    existing.approval_reason = reason || null;
    existing.approved_by = req.user._id;
    existing.approved_at = new Date();
    await existing.save(session ? { session } : {});

    const userStatus = approval_status === 'APPROVED' ? 'ACTIVE' : (approval_status === 'SUSPENDED' ? 'SUSPENDED' : 'PENDING');
    await User.updateOne({ _id: existing.user_id }, { $set: { status: userStatus } }, session ? { session } : {});

    if (approval_status === 'APPROVED') {
      await Vehicle.updateMany(
        { partner_id: existing._id, approval_status: 'PENDING' },
        { $set: { approval_status: 'APPROVED' } },
        session ? { session } : {}
      );
    } else if (approval_status === 'SUSPENDED' || approval_status === 'REJECTED') {
      await Vehicle.updateMany(
        { partner_id: existing._id },
        { $set: { approval_status, status_reason: reason || null } },
        session ? { session } : {}
      );
    }

    await createNotification({
      userId: existing.user_id,
      portal: 'PARTNER',
      title: `Partner Account ${approval_status}`,
      message: approval_status === 'APPROVED'
        ? 'Your partner account and vehicle have been approved. You are eligible for ad assignments.'
        : `Account status updated to ${approval_status}${reason ? `: ${reason}` : ''}`,
      entityType: 'partners',
      entityId: String(existing._id),
      session
    });

    await writeAuditLog({
      actor: req.user,
      action: `PARTNER_${approval_status}`,
      entityType: 'partners',
      entityId: String(existing._id),
      before: { approval_status: oldStatus },
      after: { approval_status, reason },
      session
    });
  });

  emitRealtimeEvent({
    portal: 'PARTNER',
    event: 'partner:approval',
    payload: {
      partner_id: String(existing._id),
      user_id: String(existing.user_id),
      approval_status
    }
  });

  res.json({ partner: sanitizePartnerForAdmin(existing.toObject(), false) });
}

async function updatePartnerKyc(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Partner not found');
  const {
    identity_doc_type,
    identity_doc_number,
    identity_doc_url,
    kyc_status,
    kyc_notes
  } = req.body || {};

  const existing = await Partner.findById(id);
  if (!existing) throw new AppError(404, 'Partner not found');
  assertCityAccess(req, existing.city, 'partner', existing.operating_zone || '');

  if (kyc_status && !['PENDING', 'VERIFIED', 'REJECTED'].includes(kyc_status)) {
    throw new AppError(400, 'Invalid kyc_status');
  }

  if (identity_doc_type) existing.identity_doc_type = String(identity_doc_type).trim().toUpperCase();
  if (identity_doc_number !== undefined) {
    const cleanNum = String(identity_doc_number || '').trim();
    existing.identity_doc_number_encrypted = cleanNum ? encryptText(cleanNum) : null;
  }
  if (identity_doc_url !== undefined) {
    existing.identity_doc_url = identity_doc_url
      ? await saveBase64Asset(identity_doc_url, 'documents', existing.partner_code || String(existing._id))
      : null;
  }
  const hasAllDocs = Boolean(existing.identity_doc_type && existing.identity_doc_number_encrypted && existing.identity_doc_url);
  if (kyc_status === 'VERIFIED' && !hasAllDocs) {
    throw new AppError(400, 'Document Number and KYC Document Photo are required to complete KYC');
  }

  if (kyc_status === 'REJECTED') {
    existing.kyc_status = 'REJECTED';
  } else if (hasAllDocs) {
    existing.kyc_status = 'VERIFIED';
    existing.kyc_verified_at = new Date();
    existing.kyc_verified_by = req.user._id;
  } else {
    existing.kyc_status = 'PENDING';
    existing.kyc_verified_at = null;
    existing.kyc_verified_by = null;
  }
  if (kyc_notes !== undefined) {
    existing.kyc_notes = String(kyc_notes || '').trim() || null;
  }

  await existing.save();

  await writeAuditLog({
    actor: req.user,
    action: `PARTNER_KYC_${existing.kyc_status}`,
    entityType: 'partners',
    entityId: existing._id,
    after: { kyc_status: existing.kyc_status, identity_doc_type: existing.identity_doc_type }
  });

  if (['VERIFIED', 'REJECTED'].includes(existing.kyc_status)) {
    await createNotification({
      userId: existing.user_id,
      portal: 'PARTNER',
      title: existing.kyc_status === 'VERIFIED' ? 'KYC Completed & Verified' : 'KYC Rejected',
      message: existing.kyc_status === 'VERIFIED'
        ? `Your ${existing.identity_doc_type} KYC is complete and verified.`
        : `Your KYC was rejected${existing.kyc_notes ? `: ${existing.kyc_notes}` : '.'}`,
      entityType: 'partners',
      entityId: existing._id
    });
    emitRealtimeEvent({
      portal: 'PARTNER',
      event: 'partner:kyc_updated',
      payload: { partner_id: String(existing._id), kyc_status: existing.kyc_status }
    });
  }

  res.json({ partner: sanitizePartnerForAdmin(existing.toObject(), true) });
}

async function listVehicles(req, res) {
  await expireOverdueAssignments().catch(() => {});
  const { city, approval_status, ad_state, gps_state, vehicle_category, search, eligible_only } = req.query;
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const query = {};
  const scopedCityFilter = buildScopeCityFilter(req);
  if (scopedCityFilter.city) query.city = scopedCityFilter.city;
  else if (city) query.city = buildExactCityRegex(city);
  if (zoneScope) {
    const zoneRegex = buildZoneRegex(zoneScope);
    if (zoneRegex) query.operating_zone = zoneRegex;
  }
  if (approval_status) query.approval_status = approval_status;
  if (vehicle_category) query.vehicle_category = vehicle_category;
  if (eligible_only === 'true') query.approval_status = 'APPROVED';

  const [vehs, activeAsn, staleMins, unavailMins] = await Promise.all([
    Vehicle.find(query).populate('partner_id').sort({ _id: -1 }).lean(),
    VehicleAdAssignment.find({ status: { $in: ['ACTIVE', 'PAUSED'] } })
      .populate('campaign_id', 'name')
      .populate('client_id', 'company_name')
      .lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60)
  ]);

  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };
  const asnByVeh = new Map(activeAsn.map((a) => [String(a.vehicle_id), a]));
  const todayStatsByVeh = await computeTodayDistanceByVehicle(
    GpsLocationLog,
    vehs.map((v) => v._id)
  );

  let vehicles = [];
  for (const v of vehs) {
    const p = v.partner_id;
    const a = asnByVeh.get(String(v._id));
    const dayStat = todayStatsByVeh.get(String(v._id)) || { today_distance_km: 0, today_gps_points: 0 };

    if (eligible_only === 'true' && (p?.approval_status !== 'APPROVED' || a)) {
      continue;
    }

    const gpsFreshness = await computeGpsFreshness(v.last_gps_at, gpsSettings);
    const isMoving = gpsFreshness.is_live && Number(v.last_gps_speed || 0) > 1;
    const adState = a?.status === 'ACTIVE' ? 'RUNNING' : (a?.status === 'PAUSED' ? 'PAUSED' : 'NO_AD');

    const row = {
      ...serialize(v),
      partner_id: p ? String(p._id) : String(v.partner_id),
      partner_code: p?.partner_code,
      partner_name: p?.full_name,
      partner_mobile: p?.mobile,
      partner_approval_status: p?.approval_status,
      gps_consent_given: Boolean(p?.gps_consent_given),
      active_assignment_id: a ? String(a._id) : null,
      active_assignment_code: a?.assignment_code || null,
      active_assignment_status: a?.status || null,
      active_start_at: a?.start_at || null,
      active_planned_end_at: a?.planned_end_at || null,
      active_partner_rate: a?.partner_daily_rate || null,
      active_advertiser_price_per_day: a?.advertiser_price_per_day || null,
      active_ad_spaces: a?.ad_spaces || [],
      active_total_valid_days: a?.total_valid_days || 0,
      active_physical_verified: Boolean(a?.physical_verified),
      active_campaign_id: a?.campaign_id ? String(a.campaign_id._id) : null,
      active_campaign_name: a?.campaign_id?.name || null,
      active_client_id: a?.client_id ? String(a.client_id._id) : null,
      active_client_name: a?.client_id?.company_name || null,
      gps_freshness: gpsFreshness,
      today_distance_km: dayStat.today_distance_km,
      today_gps_points: dayStat.today_gps_points,
      facts: {
        gps_status: gpsFreshness.status,
        vehicle_moving: gpsFreshness.is_live ? (isMoving ? 'MOVING' : 'STATIONARY') : 'UNKNOWN',
        ad_assignment_status: a?.status || 'NONE',
        physical_cover_status: v.physical_cover_status
      },
      ad_state: adState
    };

    if (search) {
      const q = String(search).toLowerCase();
      const hit = row.vehicle_code.toLowerCase().includes(q) ||
        row.registration_number.toLowerCase().includes(q) ||
        String(row.partner_name || '').toLowerCase().includes(q) ||
        String(row.operating_zone || '').toLowerCase().includes(q);
      if (!hit) continue;
    }
    if (ad_state && row.ad_state !== ad_state) continue;
    if (gps_state && row.gps_freshness.status !== gps_state) continue;

    vehicles.push(row);
  }

  res.json({ vehicles });
}

async function updateVehicleApproval(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Vehicle not found');
  const { approval_status, status_reason, gps_interval_seconds, operating_zone } = req.body || {};
  const existing = await Vehicle.findById(id);
  if (!existing) throw new AppError(404, 'Vehicle not found');
  assertCityAccess(req, existing.city, 'vehicle');

  if (approval_status && ['REJECTED', 'SUSPENDED'].includes(approval_status) && (!status_reason || !String(status_reason).trim())) {
    throw new AppError(400, 'Reason is required when rejecting or suspending a vehicle');
  }

  const before = serialize(existing);
  if (approval_status) existing.approval_status = approval_status;
  if (status_reason) existing.status_reason = status_reason;
  if (gps_interval_seconds) existing.gps_interval_seconds = Number(gps_interval_seconds);
  if (operating_zone) existing.operating_zone = operating_zone;
  await existing.save();

  const updated = serialize(existing);
  await writeAuditLog({
    actor: req.user,
    action: 'VEHICLE_UPDATED',
    entityType: 'vehicles',
    entityId: id,
    before,
    after: updated
  });

  res.json({ vehicle: updated });
}

async function getVehicleGpsHistory(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Vehicle not found');
  const { start_date, end_date, date, limit = 500 } = req.query;

  const vehicle = await Vehicle.findById(id).populate('partner_id', 'full_name partner_code').lean();
  if (!vehicle) throw new AppError(404, 'Vehicle not found');
  assertCityAccess(req, vehicle.city, 'vehicle');

  const query = { vehicle_id: id };
  if (date) {
    query.recorded_at = {
      $gte: new Date(`${date}T00:00:00.000+05:30`),
      $lte: new Date(`${date}T23:59:59.999+05:30`)
    };
  } else if (start_date || end_date) {
    query.recorded_at = {};
    if (start_date) query.recorded_at.$gte = new Date(`${start_date}T00:00:00.000+05:30`);
    if (end_date) query.recorded_at.$lte = new Date(`${end_date}T23:59:59.999+05:30`);
  }

  const [rawPoints, todayMap, gapThreshold] = await Promise.all([
    GpsLocationLog.find(query).sort({ recorded_at: 1 }).limit(Number(limit)).lean(),
    computeTodayDistanceByVehicle(GpsLocationLog, [id]),
    getSetting('gps_gap_minutes', 15)
  ]);

  const points = rawPoints.map((pt) => ({
    ...serialize(pt),
    recorded_at: toIsoTimestamp(pt.recorded_at)
  }));
  const gaps = detectRouteGaps(points, Number(gapThreshold));
  const routeDistanceKm = computeRouteDistanceKm(points);
  const dailyBreakdown = computeDailyDistanceBreakdown(points);
  const todayStats = todayMap.get(String(id)) || { today_distance_km: 0, today_gps_points: 0 };
  const todayInfo = getTodayRangeIST();

  res.json({
    vehicle: {
      id: String(vehicle._id),
      vehicle_code: vehicle.vehicle_code,
      registration_number: vehicle.registration_number,
      partner_name: vehicle.partner_id?.full_name,
      city: vehicle.city,
      last_gps_lat: vehicle.last_gps_lat,
      last_gps_lng: vehicle.last_gps_lng,
      last_gps_at: vehicle.last_gps_at,
      today_distance_km: todayStats.today_distance_km,
      today_gps_points: todayStats.today_gps_points,
      gps_freshness: await computeGpsFreshness(vehicle.last_gps_at)
    },
    points,
    gaps,
    route_distance_km: routeDistanceKm,
    today_distance_km: todayStats.today_distance_km,
    today_gps_points: todayStats.today_gps_points,
    today_date: todayInfo.dateKey,
    daily_breakdown: dailyBreakdown
  });
}

// --- ASSIGNMENTS & INSTALLATIONS (3.5) ---
async function listAdSpaces(req, res) {
  const { vehicle_category, active_only } = req.query;
  const query = {};
  if (vehicle_category) query.vehicle_category = vehicle_category;
  if (active_only === 'true') query.is_active = true;
  const spaces = await AdSpaceCatalog.find(query).sort({ vehicle_category: 1, space_code: 1 }).lean();
  res.json({ spaces: spaces.map(serialize) });
}

async function createAdSpace(req, res) {
  const {
    vehicle_category = 'TAXI_CAB',
    name,
    default_advertiser_price_per_day = 150,
    default_driver_payment_per_day = 90,
    description = null
  } = req.body || {};

  if (!['E_RICKSHAW', 'TAXI_CAB'].includes(vehicle_category)) {
    throw new AppError(400, 'vehicle_category must be E_RICKSHAW or TAXI_CAB');
  }
  if (!name || !String(name).trim()) {
    throw new AppError(400, 'Advertisement space name is required');
  }

  const cleanName = String(name).trim();
  const existing = await AdSpaceCatalog.findOne({
    vehicle_category,
    name: new RegExp(`^${cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
  }).lean();
  if (existing) {
    throw new AppError(409, `Advertisement space "${cleanName}" already exists for ${vehicle_category}`);
  }

  const spaceCode = await nextCode('ad_space_catalog', 'SPC', 3);
  const doc = await AdSpaceCatalog.create({
    space_code: spaceCode,
    vehicle_category,
    name: cleanName,
    default_advertiser_price_per_day: Number(default_advertiser_price_per_day),
    default_driver_payment_per_day: Number(default_driver_payment_per_day),
    description: description || null,
    is_active: true
  });

  const space = serialize(doc);
  await writeAuditLog({
    actor: req.user,
    action: 'AD_SPACE_CREATED',
    entityType: 'ad_space_catalog',
    entityId: space.id,
    after: space
  });
  res.status(201).json({ space });
}

async function updateAdSpace(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Advertisement space not found');
  const existing = await AdSpaceCatalog.findById(id);
  if (!existing) throw new AppError(404, 'Advertisement space not found');

  const { name, default_advertiser_price_per_day, default_driver_payment_per_day, description, is_active } = req.body || {};
  if (name !== undefined && String(name).trim()) existing.name = String(name).trim();
  if (default_advertiser_price_per_day !== undefined) existing.default_advertiser_price_per_day = Number(default_advertiser_price_per_day);
  if (default_driver_payment_per_day !== undefined) existing.default_driver_payment_per_day = Number(default_driver_payment_per_day);
  if (description !== undefined) existing.description = description;
  if (is_active !== undefined) existing.is_active = Boolean(is_active);
  await existing.save();

  res.json({ space: serialize(existing) });
}

async function listCityPricing(req, res) {
  const { city, vehicle_category, status } = req.query;
  const cityScope = getAdminCityScope(req);
  const query = {};
  if (cityScope) query.city_lower = cityScope.toLowerCase();
  else if (city) query.city_lower = String(city).trim().toLowerCase();
  if (vehicle_category) query.vehicle_category = vehicle_category;
  if (status) query.status = status;

  const docs = await CityAdPricing.find(query)
    .sort({ city: 1, vehicle_category: 1, ad_space: 1 })
    .lean();

  res.json({ pricing: docs.map(serialize) });
}

async function upsertCityPricing(req, res) {
  const {
    city,
    vehicle_category,
    ad_space,
    advertiser_price_per_day,
    driver_payment_per_day = 0,
    status = 'ACTIVE'
  } = req.body || {};

  if (!city || !vehicle_category || !ad_space) {
    throw new AppError(400, 'city, vehicle_category, and ad_space are required');
  }
  assertCityAccess(req, city, 'pricing');
  if (!['E_RICKSHAW', 'TAXI_CAB'].includes(vehicle_category)) {
    throw new AppError(400, 'vehicle_category must be E_RICKSHAW or TAXI_CAB');
  }

  const advPrice = Number(advertiser_price_per_day);
  const drvPrice = Number(driver_payment_per_day || 0);
  if (!Number.isFinite(advPrice) || advPrice < 0 || !Number.isFinite(drvPrice) || drvPrice < 0) {
    throw new AppError(400, 'advertiser_price_per_day must be a valid non-negative number');
  }

  const cleanCity = String(city).trim();
  const cleanSpace = String(ad_space).trim();
  const cityLower = cleanCity.toLowerCase();

  let doc = await CityAdPricing.findOne({
    city_lower: cityLower,
    vehicle_category,
    ad_space: cleanSpace
  });

  const before = doc ? serialize(doc) : null;
  if (doc) {
    doc.city = cleanCity;
    doc.advertiser_price_per_day = advPrice;
    doc.driver_payment_per_day = drvPrice;
    doc.monthly_discount_pct = 0;
    doc.quarterly_discount_pct = 0;
    doc.half_yearly_discount_pct = 0;
    doc.status = status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    doc.updated_by = req.user._id;
    await doc.save();
  } else {
    const pricingCode = await nextCode('city_ad_pricing', 'PRC', 4);
    doc = await CityAdPricing.create({
      pricing_code: pricingCode,
      city: cleanCity,
      city_lower: cityLower,
      vehicle_category,
      ad_space: cleanSpace,
      advertiser_price_per_day: advPrice,
      driver_payment_per_day: drvPrice,
      monthly_discount_pct: 0,
      quarterly_discount_pct: 0,
      half_yearly_discount_pct: 0,
      status: status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE',
      updated_by: req.user._id
    });
  }

  const saved = serialize(doc);
  await writeAuditLog({
    actor: req.user,
    action: before ? 'CITY_PRICING_UPDATED' : 'CITY_PRICING_CREATED',
    entityType: 'city_ad_pricing',
    entityId: saved.id,
    before,
    after: saved
  });

  res.status(before ? 200 : 201).json({ pricing: saved });
}

async function updateCityPricing(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Pricing record not found');
  const doc = await CityAdPricing.findById(id);
  if (!doc) throw new AppError(404, 'Pricing record not found');
  assertCityAccess(req, doc.city, 'pricing');

  const before = serialize(doc);
  const {
    advertiser_price_per_day,
    driver_payment_per_day,
    monthly_discount_pct,
    quarterly_discount_pct,
    half_yearly_discount_pct,
    status
  } = req.body || {};

  if (advertiser_price_per_day !== undefined) doc.advertiser_price_per_day = Number(advertiser_price_per_day);
  if (driver_payment_per_day !== undefined) doc.driver_payment_per_day = Number(driver_payment_per_day);
  if (monthly_discount_pct !== undefined) doc.monthly_discount_pct = Number(monthly_discount_pct);
  if (quarterly_discount_pct !== undefined) doc.quarterly_discount_pct = Number(quarterly_discount_pct);
  if (half_yearly_discount_pct !== undefined) doc.half_yearly_discount_pct = Number(half_yearly_discount_pct);
  if (status !== undefined) doc.status = status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
  doc.updated_by = req.user._id;
  await doc.save();

  const updated = serialize(doc);
  await writeAuditLog({
    actor: req.user,
    action: 'CITY_PRICING_UPDATED',
    entityType: 'city_ad_pricing',
    entityId: updated.id,
    before,
    after: updated
  });

  res.json({ pricing: updated });
}

async function calculateAssignmentPricing(req, res) {
  const { city, vehicle_category = 'E_RICKSHAW', spaces, start_date, end_date, package_type = 'DAILY', discount_percent } = req.query;
  const cityScope = getAdminCityScope(req);
  if (cityScope && city) assertCityAccess(req, city, 'pricing');
  const adSpaces = spaces
    ? String(spaces).split(',').map((s) => s.trim()).filter(Boolean)
    : [];

  const resolved = await resolvePricingForVehicle({
    city: cityScope || city || 'Lucknow',
    vehicleCategory: vehicle_category,
    adSpaces,
    packageType: package_type,
    discountOverride: discount_percent !== undefined ? Number(discount_percent) : null
  });

  let totalDays = 1;
  if (start_date && end_date) {
    const startMs = new Date(`${start_date}T00:00:00Z`).getTime();
    const endMs = new Date(`${end_date}T00:00:00Z`).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      totalDays = Math.floor((endMs - startMs) / 86400000) + 1;
    }
  }

  res.json({
    ...resolved,
    total_valid_days: totalDays,
    total_advertiser_price: Number((resolved.advertiser_price_per_day * totalDays).toFixed(2)),
    total_driver_earning: Number((resolved.driver_payment_per_day * totalDays).toFixed(2))
  });
}

async function listAssignments(req, res) {
  await expireOverdueAssignments().catch(() => {});
  const { campaign_id, client_id, vehicle_id, status, city, vehicle_category } = req.query;
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const query = {};
  if (campaign_id && isValidObjectId(campaign_id)) query.campaign_id = campaign_id;
  if (client_id && isValidObjectId(client_id)) query.client_id = client_id;
  if (vehicle_id && isValidObjectId(vehicle_id)) query.vehicle_id = vehicle_id;
  if (status) query.status = status;
  const scopedCityFilter = buildScopeCityFilter(req);
  if (scopedCityFilter.city) query.city = scopedCityFilter.city;
  else if (city) query.city = buildExactCityRegex(city);
  if (vehicle_category) query.vehicle_category = vehicle_category;

  const [rawAsns, allEarnings, staleMins, unavailMins] = await Promise.all([
    VehicleAdAssignment.find(query)
      .populate('client_id', 'company_name client_code')
      .populate('campaign_id', 'name campaign_code')
      .populate('creative_id', 'title artwork_url')
      .populate('vehicle_id', 'vehicle_code registration_number masked_identifier vehicle_category city operating_zone last_gps_at physical_cover_status')
      .populate('partner_id', 'partner_code full_name mobile')
      .sort({ _id: -1 })
      .lean(),
    PartnerEarning.find().select('assignment_id entry_type amount eligible_days').lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60)
  ]);

  const asns = zoneScope
    ? rawAsns.filter((a) => matchesZoneValue(a.vehicle_id?.operating_zone, zoneScope))
    : rawAsns;

  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };

  const assignments = await Promise.all(asns.map(async (a) => {
    const aId = String(a._id);
    const rows = allEarnings.filter((e) => String(e.assignment_id) === aId);
    const totalEarned = rows.reduce((s, r) => s + (r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount)), 0);
    const eligibleDays = rows.filter((r) => r.entry_type === 'DAILY_ACCRUAL').reduce((s, r) => s + Number(r.eligible_days || 0), 0);
    const dayStats = computeAssignmentDayStats(a, eligibleDays, totalEarned);

    return {
      ...serialize(a),
      client_id: String(a.client_id?._id || a.client_id),
      client_name: a.client_id?.company_name,
      client_code: a.client_id?.client_code,
      campaign_id: String(a.campaign_id?._id || a.campaign_id),
      campaign_name: a.campaign_id?.name,
      campaign_code: a.campaign_id?.campaign_code,
      creative_id: String(a.creative_id?._id || a.creative_id),
      creative_title: a.creative_id?.title,
      artwork_url: a.creative_id?.artwork_url,
      vehicle_id: String(a.vehicle_id?._id || a.vehicle_id),
      vehicle_code: a.vehicle_id?.vehicle_code,
      vehicle_category: a.vehicle_category || a.vehicle_id?.vehicle_category || 'E_RICKSHAW',
      city: a.city || a.vehicle_id?.city || null,
      registration_number: a.vehicle_id?.registration_number,
      masked_identifier: a.vehicle_id?.masked_identifier,
      last_gps_at: a.vehicle_id?.last_gps_at,
      physical_cover_status: a.vehicle_id?.physical_cover_status,
      partner_id: String(a.partner_id?._id || a.partner_id),
      partner_code: a.partner_id?.partner_code,
      partner_name: a.partner_id?.full_name,
      partner_mobile: a.partner_id?.mobile,
      total_earned: Number(totalEarned.toFixed(2)),
      eligible_days: Number(eligibleDays.toFixed(2)),
      ...dayStats,
      gps_freshness: await computeGpsFreshness(a.vehicle_id?.last_gps_at, gpsSettings)
    };
  }));

  res.json({ assignments });
}

async function createAssignments(req, res) {
  const {
    client_id,
    campaign_id,
    creative_id,
    vehicle_ids,
    vehicle_category,
    city,
    ad_spaces,
    start_at,
    planned_end_at,
    partner_daily_rate,
    advertiser_price_per_day,
    package_type,
    discount_percent,
    earning_policy,
    special_terms
  } = req.body || {};

  const assignments = await createAssignmentsBatch({
    clientId: client_id,
    campaignId: campaign_id,
    creativeId: creative_id,
    vehicleIds: vehicle_ids,
    vehicleCategory: vehicle_category || null,
    city: city || null,
    adSpaces: ad_spaces || null,
    startAt: start_at,
    plannedEndAt: planned_end_at,
    partnerDailyRate: partner_daily_rate,
    advertiserPricePerDay: advertiser_price_per_day,
    packageType: package_type || 'DAILY',
    discountPercent: discount_percent !== undefined ? discount_percent : null,
    earningPolicy: earning_policy || 'ACTIVE_DAYS_ONLY',
    specialTerms: special_terms,
    actor: req.user
  });

  res.status(201).json({
    message: `${assignments.length} vehicle assignment(s) created`,
    assignments
  });
}

async function updateAssignmentSpaces(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Assignment not found');
  const existing = await VehicleAdAssignment.findById(id).select('city').lean();
  if (!existing) throw new AppError(404, 'Assignment not found');
  assertCityAccess(req, existing.city, 'assignment');
  const { ad_spaces } = req.body || {};
  const assignment = await addSpacesToActiveAssignment({
    assignmentId: id,
    adSpaces: ad_spaces,
    actor: req.user
  });
  res.json({ assignment });
}

async function expireOverdueAssignmentsHandler(req, res) {
  const expired_count = await expireOverdueAssignments({ actor: req.user });
  res.json({ expired_count, message: `${expired_count} overdue assignment(s) expired` });
}

async function changeAssignmentState(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Assignment not found');
  const existing = await VehicleAdAssignment.findById(id).select('city').lean();
  if (!existing) throw new AppError(404, 'Assignment not found');
  assertCityAccess(req, existing.city, 'assignment');
  const { action, reason, effective_at, replacement } = req.body || {};
  const result = await updateAssignmentStatus({
    assignmentId: id,
    action,
    reason,
    actor: req.user,
    effectiveAt: effective_at,
    replacement
  });
  res.json(result);
}

async function recordInstallationVerification(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Assignment not found');
  const {
    verification_type = 'INSTALLATION',
    installer_name,
    photo,
    geo_lat,
    geo_lng,
    notes,
    verified_at
  } = req.body || {};

  if (!installer_name) {
    throw new AppError(400, 'installer_name is required');
  }

  const assignment = await VehicleAdAssignment.findById(id);
  if (!assignment) throw new AppError(404, 'Assignment not found');
  assertCityAccess(req, assignment.city, 'assignment');

  const photoUrl = await saveBase64Asset(photo, 'installations', `ASN-${assignment.assignment_code}`);
  const verDoc = await InstallationVerification.create({
    assignment_id: assignment._id,
    vehicle_id: assignment.vehicle_id,
    verification_type,
    installer_name: installer_name.trim(),
    photo_url: photoUrl,
    geo_lat: geo_lat !== undefined ? Number(geo_lat) : null,
    geo_lng: geo_lng !== undefined ? Number(geo_lng) : null,
    notes: notes || null,
    verified_at: verified_at ? new Date(verified_at) : new Date(),
    recorded_by: req.user._id
  });

  assignment.physical_verified = true;
  await assignment.save();
  await Vehicle.updateOne({ _id: assignment.vehicle_id }, { $set: { physical_cover_status: 'VERIFIED' } });

  const verification = serialize(verDoc);
  await writeAuditLog({
    actor: req.user,
    action: 'INSTALLATION_VERIFIED',
    entityType: 'installation_verifications',
    entityId: verification.id,
    clientId: assignment.client_id,
    after: verification
  });

  res.status(201).json({ verification });
}

async function getAssignmentHistory(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Assignment not found');
  const assignment = await VehicleAdAssignment.findById(id).lean();
  if (!assignment) throw new AppError(404, 'Assignment not found');
  assertCityAccess(req, assignment.city, 'assignment');

  const [statusHistory, verifications] = await Promise.all([
    AdStatusHistory.find({ assignment_id: id }).sort({ _id: 1 }).lean(),
    InstallationVerification.find({ assignment_id: id }).sort({ _id: -1 }).lean()
  ]);

  res.json({
    assignment: serialize(assignment),
    status_history: statusHistory.map(serialize),
    verifications: verifications.map(serialize)
  });
}

async function deleteStaff(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Staff user not found');
  const isSuper = req.user?.role_code === 'SUPER_ADMIN';
  const isStateAdmin = req.user?.role_code === 'STATE_ADMIN';
  const isCityAdmin = req.user?.role_code === 'CITY_ADMIN';
  if (!isSuper && !isStateAdmin && !isCityAdmin) {
    throw new AppError(403, 'Insufficient permissions to delete staff');
  }
  if (String(req.user._id) === String(id)) {
    throw new AppError(400, 'You cannot delete your own logged-in admin account');
  }
  const user = await User.findOne({ _id: id, portal: 'ADMIN' });
  if (!user) throw new AppError(404, 'Staff user not found');
  if (isStateAdmin && !['CITY_ADMIN', 'AREA_MANAGER'].includes(user.role_code)) {
    throw new AppError(403, 'State Admin can only delete City Admins or Area Managers');
  }
  if (isCityAdmin) {
    if (user.role_code !== 'AREA_MANAGER') {
      throw new AppError(403, 'City Admin can only delete Area Managers in their city');
    }
    assertCityAccess(req, user.assigned_city, 'area manager');
  }
  if (user.role_code === 'SUPER_ADMIN') {
    const superCount = await User.countDocuments({ portal: 'ADMIN', role_code: 'SUPER_ADMIN' });
    if (superCount <= 1) throw new AppError(400, 'Cannot delete the last Super Admin account');
  }
  await User.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_STAFF_DELETED',
    entityType: 'user',
    entityId: id,
    before: serialize(user)
  });
  res.json({ deleted: true, id });
}

async function deleteClient(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Client not found');
  const client = await Client.findById(id);
  if (!client) throw new AppError(404, 'Client not found');

  const activeAds = await VehicleAdAssignment.countDocuments({
    client_id: id,
    status: { $in: ['ACTIVE', 'PAUSED'] }
  });
  if (activeAds > 0) {
    throw new AppError(409, 'Stop or complete active vehicle ad assignments for this client before deleting');
  }

  const clientUsers = await ClientUser.find({ client_id: id }).lean();
  const userIds = clientUsers.map((cu) => cu.user_id).filter(Boolean);
  await Promise.all([
    ClientUser.deleteMany({ client_id: id }),
    userIds.length > 0 ? User.deleteMany({ _id: { $in: userIds }, portal: 'CLIENT' }) : Promise.resolve(),
    AdCreative.deleteMany({ client_id: id }),
    Campaign.deleteMany({ client_id: id }),
    SupportTicket.deleteMany({ client_id: id }),
    Client.deleteOne({ _id: id })
  ]);

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_CLIENT_DELETED',
    entityType: 'client',
    entityId: id,
    clientId: id,
    before: serialize(client)
  });
  res.json({ deleted: true, id });
}

async function deleteCampaign(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign not found');
  const campaign = await Campaign.findById(id);
  if (!campaign) throw new AppError(404, 'Campaign not found');
  assertCityAccess(req, campaign.city, 'campaign');

  const activeAds = await VehicleAdAssignment.countDocuments({
    campaign_id: id,
    status: { $in: ['ACTIVE', 'PAUSED'] }
  });
  if (activeAds > 0) {
    throw new AppError(409, 'Stop active vehicle assignments in this campaign before deleting');
  }

  await Promise.all([
    AdCreative.deleteMany({ campaign_id: id }),
    VehicleAdAssignment.deleteMany({ campaign_id: id }),
    Campaign.deleteOne({ _id: id })
  ]);

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_CAMPAIGN_DELETED',
    entityType: 'campaign',
    entityId: id,
    clientId: campaign.client_id,
    before: serialize(campaign)
  });
  res.json({ deleted: true, id });
}

async function deleteAdSpace(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Ad space not found');
  const space = await AdSpaceCatalog.findById(id);
  if (!space) throw new AppError(404, 'Ad space not found');
  await AdSpaceCatalog.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_AD_SPACE_DELETED',
    entityType: 'ad_space',
    entityId: id,
    before: serialize(space)
  });
  res.json({ deleted: true, id });
}

async function deleteCityPricing(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'City pricing rule not found');
  const row = await CityAdPricing.findById(id);
  if (!row) throw new AppError(404, 'City pricing rule not found');
  assertCityAccess(req, row.city, 'pricing rule');
  await CityAdPricing.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_PRICING_DELETED',
    entityType: 'city_ad_pricing',
    entityId: id,
    before: serialize(row)
  });
  res.json({ deleted: true, id });
}

async function deletePartner(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Partner not found');
  const partner = await Partner.findById(id);
  if (!partner) throw new AppError(404, 'Partner not found');
  assertCityAccess(req, partner.city, 'partner', partner.operating_zone || '');

  const activeAds = await VehicleAdAssignment.countDocuments({
    partner_id: id,
    status: { $in: ['ACTIVE', 'PAUSED'] }
  });
  if (activeAds > 0) {
    throw new AppError(409, 'Stop active vehicle ads for this partner before deleting');
  }

  await Promise.all([
    Vehicle.deleteMany({ partner_id: id }),
    SupportTicket.deleteMany({ partner_id: id }),
    partner.user_id ? User.deleteOne({ _id: partner.user_id, portal: 'PARTNER' }) : Promise.resolve(),
    Partner.deleteOne({ _id: id })
  ]);

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_PARTNER_DELETED',
    entityType: 'partner',
    entityId: id,
    before: serialize(partner)
  });
  res.json({ deleted: true, id });
}

async function deleteVehicle(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Vehicle not found');
  const vehicle = await Vehicle.findById(id);
  if (!vehicle) throw new AppError(404, 'Vehicle not found');
  assertCityAccess(req, vehicle.city, 'vehicle');

  const activeAds = await VehicleAdAssignment.countDocuments({
    vehicle_id: id,
    status: { $in: ['ACTIVE', 'PAUSED'] }
  });
  if (activeAds > 0) {
    throw new AppError(409, 'Stop active advertisement on this vehicle before deleting');
  }

  await Vehicle.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_VEHICLE_DELETED',
    entityType: 'vehicle',
    entityId: id,
    before: serialize(vehicle)
  });
  res.json({ deleted: true, id });
}

async function deleteAssignment(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Assignment not found');
  const assignment = await VehicleAdAssignment.findById(id);
  if (!assignment) throw new AppError(404, 'Assignment not found');
  assertCityAccess(req, assignment.city, 'assignment');

  if (['ACTIVE', 'PAUSED'].includes(assignment.status)) {
    throw new AppError(409, 'Stop or complete active/paused assignment before deleting');
  }

  await Promise.all([
    AdStatusHistory.deleteMany({ assignment_id: id }),
    InstallationVerification.deleteMany({ assignment_id: id }),
    Vehicle.updateMany({ active_assignment_id: id }, { $set: { active_assignment_id: null } }),
    VehicleAdAssignment.deleteOne({ _id: id })
  ]);

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_ASSIGNMENT_DELETED',
    entityType: 'assignment',
    entityId: id,
    clientId: assignment.client_id,
    before: serialize(assignment)
  });
  res.json({ deleted: true, id });
}

async function updateOwnProfile(req, res) {
  const existing = await User.findOne({ _id: req.user._id, portal: 'ADMIN' });
  if (!existing) throw new AppError(404, 'Admin profile not found');

  const { name, email, mobile, password, avatar_url } = req.body || {};
  if (name !== undefined) {
    const cleanName = String(name).trim();
    if (!cleanName) throw new AppError(400, 'Name cannot be empty');
    existing.name = cleanName;
  }
  if (email !== undefined) {
    existing.email = email ? String(email).trim() : null;
  }
  if (mobile !== undefined) {
    existing.mobile = mobile ? String(mobile).trim() : null;
  }
  await assertGlobalUniqueContact({
    email: existing.email,
    mobile: existing.mobile,
    excludeUserId: existing._id
  });
  if (avatar_url !== undefined) {
    existing.avatar_url = avatar_url ? await saveBase64Asset(avatar_url, 'avatars', existing.user_uid) : null;
  }
  if (password && String(password).trim()) {
    if (String(password).trim().length < 6) {
      throw new AppError(400, 'Password must be at least 6 characters');
    }
    existing.password_hash = hashPassword(String(password).trim());
  }
  await existing.save();

  res.json({ user: await buildUserResponse(existing._id) });
}

async function sendScopedPartnerNotification(req, res) {
  const { title, message, target_city = '', target_area = '', partner_id = '' } = req.body || {};
  const cleanTitle = String(title || '').trim();
  const cleanMessage = String(message || '').trim();
  if (!cleanTitle || !cleanMessage) {
    throw new AppError(400, 'Notification title and message are required');
  }

  const scopeFilter = buildScopeCityFilter(req);
  const query = { approval_status: 'APPROVED', ...scopeFilter };

  if (partner_id) {
    if (!isValidObjectId(partner_id)) throw new AppError(404, 'Partner not found');
    query._id = partner_id;
  } else if (String(target_city || '').trim()) {
    assertCityAccess(req, target_city, 'notification target');
    query.city = buildExactCityRegex(target_city);
  }

  const candidates = await Partner.find(query)
    .select('user_id full_name city operating_zone')
    .lean();

  const zoneScope = getAdminZoneScope(req);
  const requestedArea = String(target_area || '').trim();
  const scopedPartners = candidates.filter((p) => {
    if (zoneScope && !matchesZoneValue(p.operating_zone, zoneScope)) return false;
    if (requestedArea && !matchesZoneValue(p.operating_zone, requestedArea)) return false;
    return Boolean(p.user_id);
  });

  if (partner_id && scopedPartners.length === 0) {
    throw new AppError(403, 'Partner is outside your assigned area/city/state or not approved');
  }

  await Promise.all(
    scopedPartners.map((p) =>
      createNotification({
        userId: p.user_id,
        portal: 'PARTNER',
        title: cleanTitle,
        message: cleanMessage,
        entityType: 'admin_notice',
        entityId: String(req.user._id)
      })
    )
  );

  emitRealtimeEvent({
    portal: 'PARTNER',
    event: 'partner:notification',
    payload: { title: cleanTitle, message: cleanMessage, sent_count: scopedPartners.length }
  });

  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_PARTNER_NOTIFICATION_SENT',
    entityType: 'notifications',
    after: { title: cleanTitle, target_city: target_city || null, target_area: requestedArea || zoneScope || null, sent_count: scopedPartners.length }
  });

  res.json({ sent_count: scopedPartners.length });
}

module.exports = {
  getOverview,
  listStaff,
  createStaff,
  updateStaff,
  impersonateStaff,
  getSettings,
  updateSettings,
  listClients,
  createClient,
  getClientDetail,
  updateClient,
  impersonateClient,
  impersonatePartner,
  addClientCreditsByAdmin,
  createClientUser,
  updateClientUser,
  listCampaigns,
  createCampaign,
  getCampaignDetail,
  updateCampaign,
  addCampaignCreative,
  listAdSpaces,
  createAdSpace,
  updateAdSpace,
  listCityPricing,
  upsertCityPricing,
  updateCityPricing,
  calculateAssignmentPricing,
  listPartners,
  createPartnerByAdmin,
  getPartnerDetail,
  approveOrRejectPartner,
  updatePartnerKyc,
  listVehicles,
  updateVehicleApproval,
  getVehicleGpsHistory,
  listAssignments,
  createAssignments,
  updateAssignmentSpaces,
  expireOverdueAssignmentsHandler,
  changeAssignmentState,
  recordInstallationVerification,
  getAssignmentHistory,
  deleteStaff,
  deleteClient,
  deleteCampaign,
  deleteAdSpace,
  deleteCityPricing,
  deletePartner,
  deleteVehicle,
  deleteAssignment,
  updateOwnProfile,
  sendScopedPartnerNotification
};
