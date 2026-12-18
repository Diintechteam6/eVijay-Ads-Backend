const mongoose = require('mongoose');
const { hashPassword, encryptText, maskPayoutValue } = require('../utils/crypto');
const { nextCode, getSetting } = require('../utils/codes');
const { computeGpsFreshness } = require('../utils/gps');
const { saveBase64Asset } = require('../utils/uploads');
const { writeAuditLog, createNotification, notifyScopedAdmins } = require('../utils/audit');
const { emitVehicleLocation, emitRealtimeEvent } = require('../utils/realtime');
const {
  getPartnerEarningsSummary,
  syncAssignmentEarnings,
  requestPartnerWithdrawal
} = require('../services/earningsService');
const { expireOverdueAssignments } = require('../services/assignmentService');
const { AppError } = require('../middleware/error');
const {
  Partner,
  Vehicle,
  VehicleAdAssignment,
  PartnerEarning,
  PartnerPayout,
  WithdrawalRequest,
  SupportTicket,
  GpsLocationLog,
  MarketplaceListing,
  User,
  serialize
} = require('../model');

async function getPartnerAds(req, res) {
  const partnerId = req.partnerId;
  await expireOverdueAssignments().catch(() => { });

  const [partner, vehicle, activeOrPaused, previousAdsDocs, openAdRequest, allEarnings] = await Promise.all([
    Partner.findById(partnerId).select('partner_code approval_status approval_reason').lean(),
    Vehicle.findOne({ partner_id: partnerId }).lean(),
    VehicleAdAssignment.findOne({ partner_id: partnerId, status: { $in: ['ACTIVE', 'PAUSED'] } })
      .populate('campaign_id', 'name city')
      .populate('client_id', 'brand_name company_name')
      .populate('creative_id', 'title artwork_url cover_size material')
      .sort({ _id: -1 })
      .lean(),
    VehicleAdAssignment.find({ partner_id: partnerId, status: { $in: ['STOPPED', 'COMPLETED', 'REPLACED', 'EXPIRED'] } })
      .populate('campaign_id', 'name')
      .populate('client_id', 'brand_name company_name')
      .populate('creative_id', 'title artwork_url')
      .sort({ _id: -1 })
      .lean(),
    SupportTicket.findOne({
      partner_id: partnerId,
      ticket_type: 'AD_REQUEST',
      status: { $in: ['OPEN', 'IN_PROGRESS', 'SCHEDULED'] }
    }).sort({ _id: -1 }).lean(),
    PartnerEarning.find({ partner_id: partnerId }).select('assignment_id entry_type eligible_days amount').lean()
  ]);

  const computeStatsForAssignment = (asnId) => {
    const rows = allEarnings.filter((e) => String(e.assignment_id) === String(asnId));
    const activeDays = rows.filter((r) => r.entry_type === 'DAILY_ACCRUAL').reduce((s, r) => s + Number(r.eligible_days || 0), 0);
    const earned = rows.reduce((s, r) => s + (r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount)), 0);
    return { active_days: Number(activeDays.toFixed(2)), earned_amount: Number(earned.toFixed(2)) };
  };

  let currentAd = null;
  if (activeOrPaused) {
    const st = computeStatsForAssignment(activeOrPaused._id);
    currentAd = {
      ...serialize(activeOrPaused),
      campaign_name: activeOrPaused.campaign_id?.name,
      campaign_city: activeOrPaused.campaign_id?.city,
      brand_name: activeOrPaused.client_id?.brand_name,
      client_name: activeOrPaused.client_id?.company_name,
      creative_title: activeOrPaused.creative_id?.title,
      artwork_url: activeOrPaused.creative_id?.artwork_url,
      cover_size: activeOrPaused.creative_id?.cover_size,
      material: activeOrPaused.creative_id?.material,
      ...st
    };
  }

  const previousAds = previousAdsDocs.map((pa) => {
    const st = computeStatsForAssignment(pa._id);
    return {
      ...serialize(pa),
      campaign_name: pa.campaign_id?.name,
      brand_name: pa.client_id?.brand_name,
      client_name: pa.client_id?.company_name,
      creative_title: pa.creative_id?.title,
      artwork_url: pa.creative_id?.artwork_url,
      ...st
    };
  });

  const isRunning = activeOrPaused && activeOrPaused.status === 'ACTIVE';
  const uiState = isRunning
    ? {
      status_badge: 'RUNNING',
      color: 'GREEN',
      request_button_enabled: false,
      message: 'Advertisement is currently running on your E-Rickshaw.'
    }
    : {
      status_badge: activeOrPaused && activeOrPaused.status === 'PAUSED' ? 'PAUSED' : 'NO_ACTIVE_AD',
      color: 'RED',
      request_button_enabled: partner.approval_status === 'APPROVED',
      button_label: 'I WANT AN AD',
      open_request: openAdRequest ? serialize(openAdRequest) : null,
      message: partner.approval_status !== 'APPROVED'
        ? `Your account status is ${partner.approval_status}. Admin approval is required before requesting an ad.`
        : (openAdRequest
          ? `Ad request ${openAdRequest.ticket_code} received (${openAdRequest.status}). Our team will contact you.`
          : 'Tap I WANT AN AD to notify the eVijay Ads team for your next Stepney Cover.')
    };

  res.json({
    partner_approval_status: partner.approval_status,
    vehicle: vehicle ? {
      id: String(vehicle._id),
      vehicle_code: vehicle.vehicle_code,
      registration_number: vehicle.registration_number,
      approval_status: vehicle.approval_status,
      physical_cover_status: vehicle.physical_cover_status,
      gps_freshness: await computeGpsFreshness(vehicle.last_gps_at)
    } : null,
    current_ad: currentAd,
    previous_ads: previousAds,
    ui_state: uiState
  });
}

async function createAdRequest(req, res) {
  const partnerId = req.partnerId;
  const { notes } = req.body || {};

  const partner = await Partner.findById(partnerId).lean();
  if (partner.approval_status !== 'APPROVED') {
    throw new AppError(403, 'Your partner account must be approved by admin before requesting an ad');
  }

  const active = await VehicleAdAssignment.findOne({ partner_id: partnerId, status: 'ACTIVE' }).lean();
  if (active) {
    throw new AppError(400, 'You already have an active running advertisement. Request button is disabled.');
  }

  const existingOpen = await SupportTicket.findOne({
    partner_id: partnerId,
    ticket_type: 'AD_REQUEST',
    status: { $in: ['OPEN', 'IN_PROGRESS', 'SCHEDULED'] }
  }).sort({ _id: -1 }).lean();

  if (existingOpen) {
    return res.json({
      already_requested: true,
      message: `Request ${existingOpen.ticket_code} is already active. Admin team will contact you shortly.`,
      request: serialize(existingOpen)
    });
  }

  const vehicle = await Vehicle.findOne({ partner_id: partnerId }).select('vehicle_code').lean();
  const ticketCode = await nextCode('support_tickets', 'TKT', 4);

  const ticketDoc = await SupportTicket.create({
    ticket_code: ticketCode,
    ticket_type: 'AD_REQUEST',
    category: 'NEW_AD',
    source: 'PARTNER_RED_BUTTON',
    partner_id: partnerId,
    vehicle_id: vehicle ? vehicle._id : null,
    priority: 'HIGH',
    status: 'OPEN',
    subject: `Partner Ad Request — ${partner.full_name} (${vehicle ? vehicle.vehicle_code : partner.partner_code})`,
    description: notes || 'Partner tapped the red I WANT AN AD button in Partner App.',
    created_by: req.user._id
  });

  const ticket = serialize(ticketDoc);
  await notifyScopedAdmins({
    city: partner.city,
    zone: partner.operating_zone || '',
    extraRoles: ['OPERATIONS_ADMIN'],
    title: 'New Partner Ad Request',
    message: `${partner.full_name} (${partner.city}${partner.operating_zone ? ` · ${partner.operating_zone}` : ''}) tapped I WANT AN AD (${ticketCode}).`,
    entityType: 'support_tickets',
    entityId: ticket.id
  });

  await writeAuditLog({
    actor: req.user,
    action: 'PARTNER_AD_REQUESTED',
    entityType: 'support_tickets',
    entityId: ticket.id,
    after: ticket
  });

  res.status(201).json({
    already_requested: false,
    message: 'Ad request received! eVijay Ads team will contact you and arrange Stepney Cover installation.',
    request: ticket
  });
}

async function getPartnerEarnings(req, res) {
  const partnerId = req.partnerId;
  await expireOverdueAssignments().catch(() => { });

  const activeForSync = await VehicleAdAssignment.find({ partner_id: partnerId, status: 'ACTIVE' })
    .select('_id')
    .lean();
  const todayStr = new Date().toISOString().slice(0, 10);
  for (const a of activeForSync) {
    await syncAssignmentEarnings(a._id, todayStr, req.user).catch(() => { });
  }

  const [summary, currentAsn, ledgerDocs, payouts, withdrawalDocs] = await Promise.all([
    getPartnerEarningsSummary(partnerId),
    VehicleAdAssignment.findOne({ partner_id: partnerId, status: { $in: ['ACTIVE', 'PAUSED'] } })
      .populate('campaign_id', 'name')
      .populate('client_id', 'company_name brand_name')
      .lean(),
    PartnerEarning.find({ partner_id: partnerId })
      .populate({
        path: 'assignment_id',
        select: 'assignment_code campaign_id ad_spaces',
        populate: { path: 'campaign_id', select: 'name' }
      })
      .populate('payout_id', 'payout_code transaction_reference')
      .sort({ earning_date: -1, _id: -1 })
      .limit(120)
      .lean(),
    PartnerPayout.find({ partner_id: partnerId }).sort({ _id: -1 }).lean(),
    WithdrawalRequest.find({ partner_id: partnerId }).sort({ _id: -1 }).lean()
  ]);

  let currentAdEarning = null;
  if (currentAsn) {
    const adMatch = (summary.ad_wise_earnings || []).find((a) => String(a.assignment_id) === String(currentAsn._id));
    const rows = await PartnerEarning.find({ assignment_id: currentAsn._id }).lean();
    const eligibleDays = rows.filter((r) => r.entry_type === 'DAILY_ACCRUAL').reduce((s, r) => s + Number(r.eligible_days || 0), 0);
    const earned = rows.reduce((s, r) => s + (r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount)), 0);
    currentAdEarning = {
      id: String(currentAsn._id),
      assignment_code: currentAsn.assignment_code,
      partner_daily_rate: currentAsn.partner_daily_rate,
      campaign_name: currentAsn.campaign_id?.name,
      shop_name: currentAsn.client_id?.company_name || currentAsn.client_id?.brand_name,
      ad_spaces: currentAsn.ad_spaces || [],
      total_valid_days: adMatch?.total_valid_days || currentAsn.total_valid_days || 0,
      completed_days: adMatch?.completed_days || 0,
      remaining_days: adMatch?.remaining_days || 0,
      future_earning: adMatch?.future_earning || 0,
      eligible_days: Number(eligibleDays.toFixed(2)),
      earned_amount: Number(earned.toFixed(2))
    };
  }

  const ledger = ledgerDocs.map((e) => ({
    ...serialize(e),
    assignment_code: e.assignment_id?.assignment_code,
    campaign_name: e.assignment_id?.campaign_id?.name,
    ad_spaces: e.assignment_id?.ad_spaces || [],
    payout_code: e.payout_id?.payout_code,
    payout_ref: e.payout_id?.transaction_reference
  }));

  res.json({
    summary,
    current_ad_earning: currentAdEarning,
    ledger,
    payouts: payouts.map(serialize),
    withdrawals: withdrawalDocs.map(serialize)
  });
}

async function getPartnerWithdrawals(req, res) {
  const [summary, docs] = await Promise.all([
    getPartnerEarningsSummary(req.partnerId),
    WithdrawalRequest.find({ partner_id: req.partnerId }).sort({ _id: -1 }).lean()
  ]);
  res.json({
    summary,
    withdrawals: docs.map(serialize)
  });
}

async function createPartnerWithdrawal(req, res) {
  const { amount, payout_method, notes, idempotency_key } = req.body || {};
  const result = await requestPartnerWithdrawal({
    partnerId: req.partnerId,
    amount,
    payoutMethod: payout_method,
    notes,
    idempotencyKey: idempotency_key || req.headers['idempotency-key'] || null,
    actor: req.user
  });
  res.status(result.duplicate_prevented ? 200 : 201).json(result);
}

async function getPartnerProfile(req, res) {
  const partnerId = req.partnerId;

  const [partner, vehicle, supportPhone, privacyNotice, defaultIntervalStr] = await Promise.all([
    Partner.findById(partnerId).select(
      'partner_code full_name mobile alternate_mobile city operating_zone driver_photo_url identity_doc_type kyc_status payout_method payout_masked upi_id_encrypted bank_account_number_encrypted bank_ifsc_encrypted approval_status approval_reason gps_consent_given gps_consent_at privacy_notice_version created_at'
    ).lean(),
    Vehicle.findOne({ partner_id: partnerId }).lean(),
    getSetting('support_phone', '+91-9876543210'),
    getSetting('privacy_notice_text', ''),
    getSetting('gps_default_interval_seconds', '30')
  ]);

  let assignedAreaManager = null;
  let assignedCityAdmin = null;
  const partnerCity = String(vehicle?.city || partner?.city || '').trim();
  const partnerZone = String(vehicle?.operating_zone || partner?.operating_zone || '').trim();
  if (partnerCity) {
    const escapedCity = partnerCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cityAdmins = await User.find({
      portal: 'ADMIN',
      status: 'ACTIVE',
      role_code: { $in: ['AREA_MANAGER', 'CITY_ADMIN'] },
      assigned_city: new RegExp(`^\\s*${escapedCity}\\s*$`, 'i')
    })
      .select('name mobile role_code assigned_city assigned_zone')
      .lean();

    const cityAdminDoc = cityAdmins.find((u) => u.role_code === 'CITY_ADMIN');
    if (cityAdminDoc) {
      assignedCityAdmin = {
        name: cityAdminDoc.name,
        mobile: cityAdminDoc.mobile || null,
        assigned_city: cityAdminDoc.assigned_city || partnerCity
      };
    }

    const zoneTokens = partnerZone
      ? partnerZone.split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
      : [];
    const areaManagers = cityAdmins.filter((u) => u.role_code === 'AREA_MANAGER');
    const matchedAreaMgr = zoneTokens.length > 0
      ? areaManagers.find((u) => {
          const az = String(u.assigned_zone || '').toLowerCase();
          return az && zoneTokens.some((tok) => az.includes(tok) || tok.includes(az));
        })
      : null;
    if (matchedAreaMgr) {
      assignedAreaManager = {
        name: matchedAreaMgr.name,
        mobile: matchedAreaMgr.mobile || null,
        assigned_city: matchedAreaMgr.assigned_city || partnerCity,
        assigned_zone: matchedAreaMgr.assigned_zone || ''
      };
    }
  }

  const serializedPartner = serialize(partner);
  const hasUpi = Boolean(partner?.upi_id_encrypted);
  const hasBank = Boolean(partner?.bank_account_number_encrypted && partner?.bank_ifsc_encrypted);
  delete serializedPartner.upi_id_encrypted;
  delete serializedPartner.bank_account_number_encrypted;
  delete serializedPartner.bank_ifsc_encrypted;
  serializedPartner.has_upi = hasUpi;
  serializedPartner.has_bank = hasBank;
  serializedPartner.available_payout_methods = [
    ...(hasUpi ? ['UPI'] : []),
    ...(hasBank ? ['BANK'] : [])
  ];

  res.json({
    partner: serializedPartner,
    vehicle: vehicle ? {
      ...serialize(vehicle),
      gps_freshness: await computeGpsFreshness(vehicle.last_gps_at)
    } : null,
    assigned_area_manager: assignedAreaManager,
    assigned_city_admin: assignedCityAdmin,
    support_phone: supportPhone,
    privacy_notice: privacyNotice,
    gps_config: {
      interval_seconds: vehicle ? vehicle.gps_interval_seconds : Number(defaultIntervalStr),
      battery_guidance: 'Disable aggressive battery optimization (Allow background location "All the time") for uninterrupted campaign tracking.'
    }
  });
}

async function updatePartnerProfile(req, res) {
  const partnerId = req.partnerId;
  const {
    alternate_mobile,
    city,
    operating_zone,
    payout_method,
    upi_id,
    bank_account_name,
    bank_account_number,
    bank_ifsc,
    driver_photo,
    pin
  } = req.body || {};

  const existing = await Partner.findById(partnerId);
  if (!existing) throw new AppError(404, 'Partner profile not found');

  if (driver_photo) existing.driver_photo_url = await saveBase64Asset(driver_photo, 'partners', existing.partner_code);
  if (alternate_mobile !== undefined) existing.alternate_mobile = alternate_mobile;
  if (city !== undefined && String(city).trim()) existing.city = String(city).trim();
  if (operating_zone !== undefined) existing.operating_zone = operating_zone ? String(operating_zone).trim() : '';

  const method = payout_method || existing.payout_method;
  existing.payout_method = method;
  if (upi_id) existing.upi_id_encrypted = encryptText(upi_id);
  if (bank_account_name) existing.bank_account_name_encrypted = encryptText(bank_account_name);
  if (bank_account_number) existing.bank_account_number_encrypted = encryptText(bank_account_number);
  if (bank_ifsc) existing.bank_ifsc_encrypted = encryptText(bank_ifsc);
  if (upi_id || bank_account_number) {
    existing.payout_masked = maskPayoutValue(method, upi_id, bank_account_number);
  }
  await existing.save();

  if (city !== undefined || operating_zone !== undefined) {
    const vPatch = {};
    if (city !== undefined && String(city).trim()) vPatch.city = String(city).trim();
    if (operating_zone !== undefined) vPatch.operating_zone = operating_zone ? String(operating_zone).trim() : '';
    if (Object.keys(vPatch).length > 0) {
      await Vehicle.updateMany({ partner_id: partnerId }, { $set: vPatch });
    }
    if (existing.approval_status === 'PENDING') {
      await notifyScopedAdmins({
        city: existing.city,
        zone: existing.operating_zone || '',
        title: `Partner Approval Pending · ${existing.partner_code}`,
        message: `${existing.full_name} (${existing.city}${existing.operating_zone ? ` · ${existing.operating_zone}` : ''}) is waiting for approval.`,
        entityType: 'partners',
        entityId: String(existing._id)
      });
    }
  }

  if (pin) {
    await User.updateOne({ _id: req.user._id }, { $set: { pin_hash: hashPassword(String(pin)) } });
  }

  return getPartnerProfile(req, res);
}

async function updateGpsConsent(req, res) {
  const { consent_given, gps_interval_seconds } = req.body || {};
  const partnerId = req.partnerId;

  const update = { gps_consent_given: Boolean(consent_given) };
  if (consent_given) update.gps_consent_at = new Date();
  await Partner.updateOne({ _id: partnerId }, { $set: update });

  if (gps_interval_seconds !== undefined) {
    await Vehicle.updateMany(
      { partner_id: partnerId },
      { $set: { gps_interval_seconds: Math.max(1, Number(gps_interval_seconds)) } }
    );
  }

  return getPartnerProfile(req, res);
}

async function uploadGpsPoints(req, res) {
  const partnerId = req.partnerId;
  const partner = await Partner.findById(partnerId).lean();
  if (!partner.gps_consent_given) {
    throw new AppError(403, 'GPS tracking consent must be granted before uploading location coordinates');
  }

  const vehicle = await Vehicle.findOne({ partner_id: partnerId });
  if (!vehicle) throw new AppError(404, 'No vehicle registered for this partner');

  const body = req.body || {};
  const points = Array.isArray(body.points) ? body.points : [body];
  if (points.length === 0) {
    throw new AppError(400, 'At least one GPS coordinate payload is required');
  }

  const activeAssignment = await VehicleAdAssignment.findOne({ vehicle_id: vehicle._id, status: { $in: ['ACTIVE', 'PAUSED'] } })
    .populate('client_id', 'company_name brand_name gps_detail_level')
    .populate('campaign_id', 'name')
    .lean();
  const docsToInsert = [];
  let latestPoint = null;

  for (const pt of points) {
    const lat = Number(pt.latitude);
    const lng = Number(pt.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new AppError(400, 'Valid numeric latitude and longitude are required');
    }
    const speed = pt.speed !== undefined && pt.speed !== null ? Number(pt.speed) : 0;
    const recordedAt = pt.recorded_at ? new Date(pt.recorded_at) : new Date();

    docsToInsert.push({
      vehicle_id: vehicle._id,
      assignment_id: activeAssignment ? activeAssignment._id : null,
      latitude: lat,
      longitude: lng,
      location: { type: 'Point', coordinates: [lng, lat] },
      accuracy: pt.accuracy !== undefined ? Number(pt.accuracy) : 10,
      speed,
      heading: pt.heading !== undefined ? Number(pt.heading) : null,
      is_moving: speed > 1,
      area_label: pt.area_label || vehicle.operating_zone || vehicle.city,
      device_id: pt.device_id || vehicle.device_id || 'android-partner-app',
      recorded_at: recordedAt
    });

    if (!latestPoint || recordedAt >= latestPoint.recorded_at) {
      latestPoint = {
        latitude: lat,
        longitude: lng,
        accuracy: pt.accuracy !== undefined ? Number(pt.accuracy) : 10,
        speed,
        recorded_at: recordedAt
      };
    }
  }

  await GpsLocationLog.insertMany(docsToInsert);

  if (latestPoint) {
    vehicle.last_gps_lat = latestPoint.latitude;
    vehicle.last_gps_lng = latestPoint.longitude;
    vehicle.last_gps_accuracy = latestPoint.accuracy;
    vehicle.last_gps_speed = latestPoint.speed;
    vehicle.last_gps_at = latestPoint.recorded_at;
    if (body.device_id) vehicle.device_id = body.device_id;
    await vehicle.save();
  }

  const freshness = await computeGpsFreshness(vehicle.last_gps_at);

  emitVehicleLocation({
    vehicle,
    partner,
    activeAssignment,
    gpsFreshness: freshness,
    clientDetailLevel: activeAssignment?.client_id?.gps_detail_level || 'PRECISE'
  });

  res.status(201).json({
    uploaded_count: docsToInsert.length,
    gps_freshness: freshness,
    last_location: {
      last_gps_at: vehicle.last_gps_at,
      last_gps_lat: vehicle.last_gps_lat,
      last_gps_lng: vehicle.last_gps_lng
    }
  });
}

async function listPartnerTickets(req, res) {
  const docs = await SupportTicket.find({ partner_id: req.partnerId })
    .select('ticket_code ticket_type category priority status subject description call_notes visit_scheduled_at resolution_notes created_at updated_at')
    .sort({ _id: -1 })
    .lean();

  const tickets = docs.map(serialize);
  res.json({
    tickets,
    ad_requests: tickets.filter((t) => t.ticket_type === 'AD_REQUEST'),
    support_tickets: tickets.filter((t) => t.ticket_type !== 'AD_REQUEST')
  });
}

async function createPartnerTicket(req, res) {
  const { category = 'OTHER', subject, description, priority = 'MEDIUM' } = req.body || {};
  const allowed = ['DAMAGED_COVER', 'REMOVED_COVER', 'GPS_ISSUE', 'VEHICLE_MAINTENANCE', 'PAYMENT_QUERY', 'OTHER'];
  if (!allowed.includes(category)) {
    throw new AppError(400, `category must be one of: ${allowed.join(', ')}`);
  }
  if (!subject) throw new AppError(400, 'Subject / summary is required');

  const partnerId = req.partnerId;
  const [partner, vehicle] = await Promise.all([
    Partner.findById(partnerId).select('full_name mobile city operating_zone').lean(),
    Vehicle.findOne({ partner_id: partnerId }).select('_id vehicle_code registration_number city operating_zone').lean()
  ]);
  const activeAssignment = vehicle
    ? await VehicleAdAssignment.findOne({ vehicle_id: vehicle._id, status: { $in: ['ACTIVE', 'PAUSED'] } }).select('_id').lean()
    : null;

  const ticketCode = await nextCode('support_tickets', 'TKT', 4);
  const doc = await SupportTicket.create({
    ticket_code: ticketCode,
    ticket_type: 'SUPPORT',
    category,
    source: 'PARTNER_APP',
    partner_id: partnerId,
    vehicle_id: vehicle ? vehicle._id : null,
    assignment_id: activeAssignment ? activeAssignment._id : null,
    priority,
    status: 'OPEN',
    subject: subject.trim(),
    description: description || null,
    created_by: req.user._id
  });

  const ticket = serialize(doc);
  let providersNotified = 0;
  const reqCity = String(vehicle?.city || partner?.city || '').trim();
  const reqZone = String(vehicle?.operating_zone || partner?.operating_zone || '').trim();

  if (category === 'VEHICLE_MAINTENANCE') {
    const PartsAccountModel = mongoose.models.PartsAccount;
    if (PartsAccountModel && reqCity) {
      const escapedCity = reqCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const citySellers = await PartsAccountModel.find({
        role: 'SELLER',
        city: new RegExp(`^\\s*${escapedCity}\\s*$`, 'i')
      }).select('_id name shop_name city area').lean();

      const zoneTokens = reqZone
        ? reqZone.split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
        : [];
      const areaSellers = zoneTokens.length > 0
        ? citySellers.filter((s) => {
            const sa = String(s.area || '').trim().toLowerCase();
            return sa && zoneTokens.some((tok) => sa.includes(tok) || tok.includes(sa));
          })
        : citySellers;
      const targetSellers = areaSellers.length > 0 ? areaSellers : citySellers;
      providersNotified = targetSellers.length;

      const partnerLabel = `${partner?.full_name || 'Partner'}${vehicle?.registration_number ? ` (${vehicle.registration_number})` : ''}`;
      const locationLabel = `${reqCity}${reqZone ? ` · ${reqZone}` : ''}`;

      await Promise.all(
        targetSellers.map((seller) =>
          createNotification({
            userId: seller._id,
            portal: 'PARTS',
            title: `Service Needed · ${locationLabel}`,
            message: `${partnerLabel} needs service: ${subject.trim()}. Contact: ${partner?.mobile || 'N/A'}`,
            entityType: 'support_tickets',
            entityId: ticket.id
          })
        )
      );

      emitRealtimeEvent({
        portal: 'PARTS',
        event: 'parts:service_request',
        payload: {
          ticket_id: ticket.id,
          ticket_code: ticket.ticket_code,
          city: reqCity,
          area: reqZone,
          partner_name: partner?.full_name || 'Partner',
          partner_mobile: partner?.mobile || '',
          vehicle_number: vehicle?.registration_number || '',
          subject: subject.trim()
        }
      });
    }
  }

  await notifyScopedAdmins({
    city: reqCity,
    zone: reqZone,
    extraRoles: ['SUPPORT_STAFF'],
    title: category === 'VEHICLE_MAINTENANCE' ? `Service Request ${ticket.ticket_code}` : `Partner Ticket ${ticket.ticket_code}`,
    message: `${partner?.full_name || 'Partner'} (${reqCity}${reqZone ? `, ${reqZone}` : ''}): ${subject.trim()}`,
    entityType: 'support_tickets',
    entityId: ticket.id
  });

  await writeAuditLog({
    actor: req.user,
    action: 'PARTNER_TICKET_CREATED',
    entityType: 'support_tickets',
    entityId: ticket.id,
    after: { ...ticket, providers_notified: providersNotified }
  });

  res.status(201).json({ ticket, providers_notified: providersNotified });
}

async function listMarketplaceListings(req, res) {
  const docs = await MarketplaceListing.find({ status: 'ACTIVE' })
    .sort({ _id: -1 })
    .limit(100)
    .lean();

  const listings = docs.map((d) => ({
    ...serialize(d),
    is_mine: String(d.partner_id) === String(req.partnerId)
  }));

  res.json({ listings });
}

async function createMarketplaceListing(req, res) {
  const {
    vehicle_category = 'E_RICKSHAW',
    brand_model,
    condition = 'USED',
    year,
    km_driven = 0,
    price,
    battery_info,
    range_km,
    ownership,
    city,
    operating_area,
    description,
    photos = [],
    seller_mobile
  } = req.body || {};

  const priceNum = Number(price);
  if (!Number.isFinite(priceNum) || priceNum <= 0) {
    throw new AppError(400, 'Valid vehicle price greater than 0 is required');
  }
  const safeCond = condition === 'NEW' ? 'NEW' : 'USED';
  const safeCat = vehicle_category === 'TAXI_CAB' ? 'TAXI_CAB' : 'E_RICKSHAW';
  const partner = await Partner.findById(req.partnerId).select('full_name mobile city operating_zone').lean();
  if (!partner) throw new AppError(404, 'Partner profile not found');

  const listingCode = await nextCode('marketplace_listings', 'MKT', 4);
  const savedPhotos = Array.isArray(photos)
    ? (await Promise.all(photos.slice(0, 5).map((p, idx) => saveBase64Asset(p, 'vehicles', `${listingCode}-${idx + 1}`)))).filter(Boolean)
    : [];

  const doc = await MarketplaceListing.create({
    listing_code: listingCode,
    partner_id: req.partnerId,
    seller_name: partner.full_name,
    seller_mobile: String(seller_mobile || partner.mobile || '').trim(),
    vehicle_category: safeCat,
    brand_model: String(brand_model || (safeCat === 'TAXI_CAB' ? 'Taxi / Cab' : 'e-Rickshaw')).trim(),
    condition: safeCond,
    year: String(year || new Date().getFullYear()),
    km_driven: Math.max(0, Number(km_driven || 0)),
    price: priceNum,
    battery_info: battery_info ? String(battery_info).trim() : null,
    range_km: range_km ? String(range_km).trim() : null,
    ownership: ownership ? String(ownership).trim() : null,
    city: String(city || partner.city || 'Lucknow').trim(),
    operating_area: operating_area ? String(operating_area).trim() : partner.operating_zone || null,
    description: description ? String(description).trim() : null,
    photos: savedPhotos,
    status: 'ACTIVE'
  });

  const listing = { ...serialize(doc), is_mine: true };
  await writeAuditLog({
    actor: req.user,
    action: 'MARKETPLACE_LISTING_CREATED',
    entityType: 'marketplace_listings',
    entityId: listing.id,
    after: { listing_code: listing.listing_code, brand_model: listing.brand_model, price: listing.price }
  });

  res.status(201).json({ listing });
}

async function updateMarketplaceListingStatus(req, res) {
  const { id } = req.params;
  const { status } = req.body || {};
  if (!['SOLD', 'REMOVED', 'ACTIVE'].includes(status)) {
    throw new AppError(400, 'status must be SOLD, REMOVED, or ACTIVE');
  }
  const existing = await MarketplaceListing.findById(id);
  if (!existing) throw new AppError(404, 'Listing not found');
  if (String(existing.partner_id) !== String(req.partnerId)) {
    throw new AppError(403, 'You can only update your own vehicle listing');
  }
  existing.status = status;
  await existing.save();
  res.json({ listing: { ...serialize(existing), is_mine: true } });
}

module.exports = {
  getPartnerAds,
  createAdRequest,
  getPartnerEarnings,
  getPartnerWithdrawals,
  createPartnerWithdrawal,
  getPartnerProfile,
  updatePartnerProfile,
  updateGpsConsent,
  uploadGpsPoints,
  listPartnerTickets,
  createPartnerTicket,
  listMarketplaceListings,
  createMarketplaceListing,
  updateMarketplaceListingStatus
};
