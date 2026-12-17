const { withTransaction } = require('../config/db');
const env = require('../config/env');
const { nextCode, isValidObjectId } = require('../utils/codes');
const { writeAuditLog, createNotification, notifyScopedAdmins } = require('../utils/audit');
const { emitRealtimeEvent } = require('../utils/realtime');
const { AppError } = require('../middleware/error');
const {
  getAdminStateScope,
  getAdminCityScope,
  textMatchesState,
  textMatchesCity,
  buildScopeCityFilter,
  assertRecordInAdminScope
} = require('../utils/adminScope');
const {
  User,
  Client,
  ClientCreditTransaction,
  SupportTicket,
  Partner,
  Vehicle,
  CampaignBroadcast,
  serialize
} = require('../model');

function serializeBroadcastForAdmin(doc) {
  const obj = serialize(doc);
  const acceptances = Array.isArray(doc.acceptances) ? doc.acceptances : [];
  return {
    ...obj,
    client_id: doc.client_id?._id ? String(doc.client_id._id) : String(doc.client_id),
    client_name: doc.client_id?.company_name || '',
    client_code: doc.client_id?.client_code || '',
    client_details: doc.client_id && typeof doc.client_id === 'object' ? {
      company_name: doc.client_id.company_name || '',
      brand_name: doc.client_id.brand_name || '',
      client_code: doc.client_id.client_code || '',
      contact_name: doc.client_id.contact_person || '',
      contact_mobile: doc.client_id.mobile || '',
      contact_email: doc.client_id.email || '',
      city: doc.client_id.city || '',
      address: doc.client_id.billing_address || '',
      business_category: doc.client_id.business_category || '',
      gstin: doc.client_id.gstin || ''
    } : null,
    accepted_count: acceptances.length,
    rejected_count: Array.isArray(doc.rejected_partner_ids) ? doc.rejected_partner_ids.length : 0,
    slots_remaining: Math.max(0, Number(doc.vehicles_needed || 0) - acceptances.length),
    acceptances: acceptances.map((a) => ({
      id: String(a._id),
      partner_id: String(a.partner_id),
      user_id: String(a.user_id),
      partner_code: a.partner_code,
      partner_name: a.partner_name,
      partner_mobile: a.partner_mobile,
      vehicle_id: a.vehicle_id ? String(a.vehicle_id) : null,
      vehicle_code: a.vehicle_code,
      registration_number: a.registration_number,
      accepted_at: a.accepted_at,
      schedule_sent_at: a.schedule_sent_at,
      install_date_time: a.install_date_time,
      install_location: a.install_location,
      install_notes: a.install_notes
    }))
  };
}

async function bookClientCampaignAndPay(req, res) {
  const {
    city,
    campaign_title = '',
    vehicles_needed,
    duration_days,
    ad_locations = [],
    total_cost,
    subject = '',
    description = ''
  } = req.body || {};

  const needed = Math.round(Number(vehicles_needed));
  const days = Math.round(Number(duration_days));
  const cost = Math.round(Number(total_cost));

  if (!city || !Number.isFinite(needed) || needed < 1 || !Number.isFinite(days) || days < 1 || !Number.isFinite(cost) || cost < 1) {
    throw new AppError(400, 'city, vehicles_needed, duration_days, and total_cost are required');
  }

  const result = await withTransaction(async (session) => {
    const client = await Client.findById(req.clientId).session(session || null);
    if (!client) throw new AppError(404, 'Client not found');

    const availableCredits = Number(client.credit_balance || 0);
    if (availableCredits < cost) {
      throw new AppError(400, `Insufficient Ad Credits (Available: ${availableCredits}, Required: ${cost}). Please add money first.`);
    }

    client.credit_balance = availableCredits - cost;
    await client.save(session ? { session } : {});

    const txCode = await nextCode('client_credit_transactions', 'CRD', 4, session);
    await ClientCreditTransaction.create([{
      tx_code: txCode,
      client_id: client._id,
      tx_type: 'CAMPAIGN_DEBIT',
      amount_inr: cost,
      credits: cost,
      conversion_rate: 1,
      payment_method: 'CREDITS',
      reference: txCode,
      note: `Paid ${cost} Credits for ${needed} E-Rickshaws × ${days} Days in ${city}`,
      created_by: req.user._id
    }], session ? { session } : {});

    const ticketCode = await nextCode('support_tickets', 'TKT', 4, session);
    const titleFinal = String(campaign_title || '').trim() || `${client.company_name} (${city} · ${needed} E-Rickshaws)`;
    const ticketSubject = subject || `[Paid Campaign · ${city}] ${titleFinal}`;
    const [ticketDoc] = await SupportTicket.create([{
      ticket_code: ticketCode,
      ticket_type: 'CLIENT_REQUEST',
      category: 'ASSIGNMENT_REQUEST',
      source: 'CLIENT_PORTAL',
      client_id: client._id,
      priority: 'HIGH',
      status: 'OPEN',
      subject: ticketSubject,
      description: description || `${needed} E-Rickshaws × ${days} Days in ${city} | Paid: ${cost} Credits`,
      created_by: req.user._id
    }], session ? { session } : {});

    const broadcastCode = await nextCode('campaign_broadcasts', 'BRD', 4, session);
    const [broadcastDoc] = await CampaignBroadcast.create([{
      broadcast_code: broadcastCode,
      ticket_code: ticketCode,
      client_id: client._id,
      campaign_title: titleFinal,
      city: String(city).trim(),
      ad_locations: Array.isArray(ad_locations) ? ad_locations.map(String) : [],
      vehicles_needed: needed,
      duration_days: days,
      total_paid_credits: cost,
      status: 'PENDING_BROADCAST',
      created_by: req.user._id
    }], session ? { session } : {});

    return { client, ticketDoc, broadcastDoc };
  });

  await notifyScopedAdmins({
    city: result.broadcastDoc.city,
    zone: (result.broadcastDoc.ad_locations || []).join(', '),
    title: 'New Paid Campaign Request',
    message: `${result.client.company_name} paid ${cost} Credits for ${needed} E-Rickshaws in ${city} (${days} days). Ready to send to partners.`,
    entityType: 'campaign_broadcasts',
    entityId: result.broadcastDoc._id
  });

  emitRealtimeEvent({
    portal: 'ADMIN',
    event: 'broadcast:new',
    payload: {
      broadcast_code: result.broadcastDoc.broadcast_code,
      city: result.broadcastDoc.city,
      vehicles_needed: result.broadcastDoc.vehicles_needed
    }
  });

  res.status(201).json({
    ticket: serialize(result.ticketDoc),
    broadcast: serialize(result.broadcastDoc),
    credit_balance: result.client.credit_balance
  });
}

async function listAdminBroadcasts(req, res) {
  const stateScope = getAdminStateScope(req);
  const cityScope = getAdminCityScope(req);
  const rows = await CampaignBroadcast.find({})
    .populate('client_id', 'company_name brand_name client_code contact_person mobile email city billing_address business_category gstin')
    .sort({ _id: -1 })
    .lean();

  const zoneScope = req.user?.role_code === 'AREA_MANAGER' && req.user?.assigned_zone
    ? String(req.user.assigned_zone).trim()
    : '';
  const zoneTokens = zoneScope
    ? zoneScope.split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const stateFilteredRows = stateScope
    ? rows.filter((b) => textMatchesState(b.city, stateScope))
    : (cityScope ? rows.filter((b) => textMatchesCity(b.city, cityScope)) : rows);
  const filteredRows = zoneScope
    ? stateFilteredRows.filter((b) => {
        const locs = Array.isArray(b.ad_locations) ? b.ad_locations : [];
        if (locs.length === 0) return true;
        return locs.some((loc) => {
          const l = String(loc || '').toLowerCase();
          return zoneTokens.some((tok) => l.includes(tok) || tok.includes(l));
        });
      })
    : stateFilteredRows;

  res.json({ broadcasts: filteredRows.map(serializeBroadcastForAdmin) });
}

async function sendBroadcastToPartners(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign request not found');
  const {
    partner_daily_rate = 75,
    install_date_time = '',
    install_location = '',
    install_notes = ''
  } = req.body || {};

  const doc = await CampaignBroadcast.findById(id).populate('client_id', 'company_name brand_name');
  if (!doc) throw new AppError(404, 'Campaign request not found');
  const broadcastZones = Array.isArray(doc.ad_locations) && doc.ad_locations.length > 0 ? doc.ad_locations.join(', ') : undefined;
  assertRecordInAdminScope(req, doc.city, 'campaign request', broadcastZones);
  if (doc.status !== 'PENDING_BROADCAST') {
    throw new AppError(400, `Request is already in ${doc.status} state`);
  }

  doc.partner_daily_rate = Math.max(1, Number(partner_daily_rate) || 75);
  if (String(install_date_time || '').trim()) doc.install_date_time = String(install_date_time).trim();
  if (String(install_location || '').trim()) doc.install_location = String(install_location).trim();
  if (String(install_notes || '').trim()) doc.install_notes = String(install_notes).trim();
  doc.status = 'BROADCASTED';
  doc.broadcasted_at = new Date();
  doc.broadcasted_by = req.user._id;
  await doc.save();

  const partnerQuery = { approval_status: 'APPROVED', ...buildScopeCityFilter(req) };
  const allApprovedPartners = await Partner.find(partnerQuery)
    .select('user_id full_name city operating_zone')
    .lean();
  const areaTokens = req.user?.role_code === 'AREA_MANAGER' && req.user?.assigned_zone
    ? String(req.user.assigned_zone).split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const partners = areaTokens.length > 0
    ? allApprovedPartners.filter((p) => {
        const pz = String(p.operating_zone || '').trim().toLowerCase();
        return pz && areaTokens.some((tok) => pz.includes(tok) || tok.includes(pz));
      })
    : allApprovedPartners;

  const shopName = doc.client_id?.brand_name || doc.client_id?.company_name || 'eVijay Advertiser';
  const scheduleLine = (doc.install_date_time || doc.install_location)
    ? ` Install: ${doc.install_date_time || 'TBD'} @ ${doc.install_location || 'Hub'}.`
    : '';

  await Promise.all(
    partners.map((p) =>
      createNotification({
        userId: p.user_id,
        portal: 'PARTNER',
        title: `New Poster Ad · ${shopName}`,
        message: `Shop: ${shopName} | Area: ${doc.city} | ${doc.duration_days} days (₹${doc.partner_daily_rate}/day).${scheduleLine} Interested? Call ${env.SUPPORT_PHONE} to get poster installed.`,
        entityType: 'campaign_broadcasts',
        entityId: doc._id
      })
    )
  );

  emitRealtimeEvent({
    portal: 'PARTNER',
    event: 'broadcast:offer',
    payload: {
      broadcast_id: String(doc._id),
      broadcast_code: doc.broadcast_code,
      city: doc.city,
      vehicles_needed: doc.vehicles_needed
    }
  });

  emitRealtimeEvent({
    portal: 'CLIENT',
    clientId: doc.client_id?._id || doc.client_id,
    event: 'client:broadcast_update',
    payload: {
      broadcast_id: String(doc._id),
      broadcast_code: doc.broadcast_code,
      status: doc.status
    }
  });

  await writeAuditLog({
    actor: req.user,
    action: 'CAMPAIGN_BROADCAST_SENT',
    entityType: 'campaign_broadcasts',
    entityId: doc._id,
    after: { broadcast_code: doc.broadcast_code, partners_notified: partners.length }
  });

  res.json({
    broadcast: serializeBroadcastForAdmin(doc.toObject()),
    partners_notified: partners.length
  });
}

async function scheduleBroadcastInstallation(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign request not found');
  const { install_date_time, install_location, install_notes = '' } = req.body || {};

  if (!install_date_time || !install_location) {
    throw new AppError(400, 'Installation date/time and location are required');
  }

  const doc = await CampaignBroadcast.findById(id).populate('client_id', 'company_name brand_name');
  if (!doc) throw new AppError(404, 'Campaign request not found');
  const broadcastZones = Array.isArray(doc.ad_locations) && doc.ad_locations.length > 0 ? doc.ad_locations.join(', ') : undefined;
  assertRecordInAdminScope(req, doc.city, 'campaign request', broadcastZones);
  if (!Array.isArray(doc.acceptances) || doc.acceptances.length === 0) {
    throw new AppError(400, 'No partners have accepted this request yet');
  }

  const now = new Date();
  doc.install_date_time = String(install_date_time).trim();
  doc.install_location = String(install_location).trim();
  doc.install_notes = String(install_notes || '').trim() || null;
  doc.scheduled_at = now;
  doc.status = 'SCHEDULED';

  doc.acceptances.forEach((acc) => {
    acc.schedule_sent_at = now;
    acc.install_date_time = doc.install_date_time;
    acc.install_location = doc.install_location;
    acc.install_notes = doc.install_notes;
  });
  await doc.save();

  await Promise.all(
    doc.acceptances.map((acc) =>
      createNotification({
        userId: acc.user_id,
        portal: 'PARTNER',
        title: `Banner Installation Schedule · ${doc.broadcast_code}`,
        message: `Please come on ${doc.install_date_time} at ${doc.install_location} for Ad Banner installation (${doc.campaign_title}).${doc.install_notes ? ` Note: ${doc.install_notes}` : ''}`,
        entityType: 'campaign_broadcasts',
        entityId: doc._id
      })
    )
  );

  emitRealtimeEvent({
    portal: 'PARTNER',
    event: 'broadcast:scheduled',
    payload: {
      broadcast_id: String(doc._id),
      install_date_time: doc.install_date_time,
      install_location: doc.install_location
    }
  });

  emitRealtimeEvent({
    portal: 'CLIENT',
    clientId: doc.client_id?._id || doc.client_id,
    event: 'client:broadcast_update',
    payload: {
      broadcast_id: String(doc._id),
      broadcast_code: doc.broadcast_code,
      status: doc.status,
      install_date_time: doc.install_date_time,
      install_location: doc.install_location
    }
  });

  emitRealtimeEvent({
    portal: 'CLIENT',
    clientId: doc.client_id?._id || doc.client_id,
    event: 'client:broadcast_update',
    payload: {
      broadcast_id: String(doc._id),
      broadcast_code: doc.broadcast_code,
      status: doc.status
    }
  });

  await writeAuditLog({
    actor: req.user,
    action: 'CAMPAIGN_INSTALLATION_SCHEDULED',
    entityType: 'campaign_broadcasts',
    entityId: doc._id,
    after: {
      broadcast_code: doc.broadcast_code,
      accepted_partners: doc.acceptances.length,
      install_date_time: doc.install_date_time,
      install_location: doc.install_location
    }
  });

  res.json({ broadcast: serializeBroadcastForAdmin(doc.toObject()) });
}

async function listPartnerBroadcasts(req, res) {
  const partner = await Partner.findById(req.partnerId).select('_id approval_status').lean();
  if (!partner || partner.approval_status !== 'APPROVED') {
    return res.json({ broadcasts: [] });
  }
  const rows = await CampaignBroadcast.find({
    status: { $in: ['BROADCASTED', 'FILLED', 'SCHEDULED'] }
  })
    .populate('client_id', 'company_name brand_name')
    .sort({ _id: -1 })
    .limit(20)
    .lean();

  const partnerIdStr = String(partner._id);
  const broadcasts = rows.map((b) => {
    const acceptances = Array.isArray(b.acceptances) ? b.acceptances : [];
    const mine = acceptances.find((a) => String(a.partner_id) === partnerIdStr) || null;
    const slotsRemaining = Math.max(0, Number(b.vehicles_needed || 0) - acceptances.length);
    return {
      id: String(b._id),
      broadcast_code: b.broadcast_code,
      campaign_title: b.campaign_title,
      client_name: b.client_id?.brand_name || b.client_id?.company_name || 'eVijay Advertiser',
      city: b.city,
      ad_locations: b.ad_locations || [],
      vehicles_needed: b.vehicles_needed,
      duration_days: b.duration_days,
      partner_daily_rate: b.partner_daily_rate || 75,
      status: b.status,
      accepted_count: acceptances.length,
      slots_remaining: slotsRemaining,
      broadcasted_at: b.broadcasted_at,
      install_date_time: b.install_date_time || null,
      install_location: b.install_location || null,
      install_notes: b.install_notes || null,
      already_accepted: Boolean(mine),
      already_rejected: Array.isArray(b.rejected_partner_ids) && b.rejected_partner_ids.some((pid) => String(pid) === partnerIdStr),
      my_acceptance: mine
        ? {
          accepted_at: mine.accepted_at,
          schedule_sent_at: mine.schedule_sent_at,
          install_date_time: mine.install_date_time,
          install_location: mine.install_location,
          install_notes: mine.install_notes
        }
        : null
    };
  });

  res.json({ broadcasts });
}

async function acceptPartnerBroadcast(req, res) {
  const partner = await Partner.findById(req.partnerId).lean();
  if (!partner || partner.approval_status !== 'APPROVED') {
    throw new AppError(403, 'Only verified/approved partners can accept ad offers');
  }
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign offer not found');

  const primaryVehicle = await Vehicle.findOne({ partner_id: partner._id }).sort({ _id: 1 }).lean();

  const existingOffer = await CampaignBroadcast.findById(id).select('install_date_time install_location install_notes').lean();

  const updated = await CampaignBroadcast.findOneAndUpdate(
    {
      _id: id,
      status: 'BROADCASTED',
      'acceptances.partner_id': { $ne: partner._id },
      $expr: { $lt: [{ $size: '$acceptances' }, '$vehicles_needed'] }
    },
    {
      $push: {
        acceptances: {
          partner_id: partner._id,
          user_id: req.user._id,
          partner_code: partner.partner_code,
          partner_name: partner.full_name,
          partner_mobile: partner.mobile || null,
          vehicle_id: primaryVehicle?._id || null,
          vehicle_code: primaryVehicle?.vehicle_code || null,
          registration_number: primaryVehicle?.registration_number || null,
          accepted_at: new Date(),
          schedule_sent_at: (existingOffer?.install_date_time || existingOffer?.install_location) ? new Date() : null,
          install_date_time: existingOffer?.install_date_time || null,
          install_location: existingOffer?.install_location || null,
          install_notes: existingOffer?.install_notes || null
        }
      }
    },
    { new: true }
  );

  if (!updated) {
    const existing = await CampaignBroadcast.findById(id).lean();
    if (!existing) throw new AppError(404, 'Campaign offer not found');
    const already = (existing.acceptances || []).some((a) => String(a.partner_id) === String(partner._id));
    if (already) {
      throw new AppError(409, 'You have already accepted this campaign offer');
    }
    throw new AppError(409, 'All E-Rickshaw slots for this campaign are already filled');
  }

  if (updated.acceptances.length >= updated.vehicles_needed && updated.status === 'BROADCASTED') {
    updated.status = 'FILLED';
    await updated.save();
  }

  await notifyScopedAdmins({
    city: partner.city,
    zone: partner.operating_zone || '',
    title: `Partner Accepted (${updated.acceptances.length}/${updated.vehicles_needed})`,
    message: `${partner.full_name} (${primaryVehicle?.registration_number || partner.partner_code}) accepted ${updated.campaign_title}.`,
    entityType: 'campaign_broadcasts',
    entityId: updated._id
  });

  emitRealtimeEvent({
    portal: 'ADMIN',
    event: 'broadcast:accepted',
    payload: {
      broadcast_id: String(updated._id),
      accepted_count: updated.acceptances.length,
      vehicles_needed: updated.vehicles_needed
    }
  });

  emitRealtimeEvent({
    portal: 'PARTNER',
    event: 'broadcast:offer',
    payload: {
      broadcast_id: String(updated._id),
      accepted_count: updated.acceptances.length,
      vehicles_needed: updated.vehicles_needed
    }
  });

  emitRealtimeEvent({
    portal: 'CLIENT',
    clientId: updated.client_id,
    event: 'client:broadcast_update',
    payload: {
      broadcast_id: String(updated._id),
      broadcast_code: updated.broadcast_code,
      accepted_count: updated.acceptances.length,
      vehicles_needed: updated.vehicles_needed,
      status: updated.status
    }
  });

  res.json({
    accepted: true,
    broadcast_code: updated.broadcast_code,
    accepted_count: updated.acceptances.length,
    vehicles_needed: updated.vehicles_needed,
    status: updated.status
  });
}

async function rejectPartnerBroadcast(req, res) {
  const partner = await Partner.findById(req.partnerId).select('_id approval_status').lean();
  if (!partner || partner.approval_status !== 'APPROVED') {
    throw new AppError(403, 'Only verified/approved partners can respond to ad offers');
  }
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Campaign offer not found');

  const updated = await CampaignBroadcast.findOneAndUpdate(
    { _id: id, 'acceptances.partner_id': { $ne: partner._id } },
    { $addToSet: { rejected_partner_ids: partner._id } },
    { new: true }
  );
  if (!updated) throw new AppError(404, 'Campaign offer not found or already accepted');
  res.json({ rejected: true, broadcast_code: updated.broadcast_code });
}

async function listClientBroadcasts(req, res) {
  const rows = await CampaignBroadcast.find({ client_id: req.clientId })
    .sort({ _id: -1 })
    .lean();

  const broadcasts = rows.map((b) => {
    const acceptances = Array.isArray(b.acceptances) ? b.acceptances : [];
    return {
      id: String(b._id),
      broadcast_code: b.broadcast_code,
      ticket_code: b.ticket_code,
      campaign_title: b.campaign_title,
      city: b.city,
      ad_locations: b.ad_locations || [],
      vehicles_needed: b.vehicles_needed,
      duration_days: b.duration_days,
      total_paid_credits: b.total_paid_credits,
      status: b.status,
      accepted_count: acceptances.length,
      slots_remaining: Math.max(0, Number(b.vehicles_needed || 0) - acceptances.length),
      broadcasted_at: b.broadcasted_at,
      scheduled_at: b.scheduled_at,
      install_date_time: b.install_date_time || null,
      install_location: b.install_location || null,
      created_at: b.created_at,
      accepted_vehicles: acceptances.map((a) => ({
        partner_name: a.partner_name,
        vehicle_code: a.vehicle_code,
        registration_number: a.registration_number,
        accepted_at: a.accepted_at
      }))
    };
  });

  res.json({ broadcasts });
}

module.exports = {
  bookClientCampaignAndPay,
  listAdminBroadcasts,
  sendBroadcastToPartners,
  scheduleBroadcastInstallation,
  listPartnerBroadcasts,
  acceptPartnerBroadcast,
  rejectPartnerBroadcast,
  listClientBroadcasts
};
