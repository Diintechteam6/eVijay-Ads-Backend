const { nextCode, getSetting, isValidObjectId } = require('../utils/codes');
const {
  computeGpsFreshness,
  detectRouteGaps,
  applyClientGpsPolicy,
  toIsoTimestamp,
  computeRouteDistanceKm,
  computeTodayDistanceByVehicle
} = require('../utils/gps');
const { writeAuditLog } = require('../utils/audit');
const { saveBase64Asset } = require('../utils/uploads');
const { AppError } = require('../middleware/error');
const {
  User,
  Client,
  Campaign,
  VehicleAdAssignment,
  AdStatusHistory,
  InstallationVerification,
  GpsLocationLog,
  PartnerEarning,
  ClientInvoice,
  ClientPayment,
  SupportTicket,
  ClientCreditTransaction,
  serialize
} = require('../model');

async function getClientHome(req, res) {
  const clientId = req.clientId;

  const [client, campaigns, assignments, invoices, recentHistory] = await Promise.all([
    Client.findById(clientId).select(
      'client_code company_name brand_name business_category wallet_amount credit_balance contact_person email mobile billing_address gstin logo_url gps_detail_level allow_campaign_creation allow_assignment_requests allow_support_requests'
    ).lean(),
    Campaign.find({ client_id: clientId }).sort({ _id: -1 }).lean(),
    VehicleAdAssignment.find({ client_id: clientId }).select('campaign_id status').lean(),
    ClientInvoice.find({ client_id: clientId, status: { $ne: 'VOID' } }).lean(),
    AdStatusHistory.find()
      .populate({
        path: 'assignment_id',
        match: { client_id: clientId },
        select: 'client_id campaign_id',
        populate: { path: 'campaign_id', select: 'name' }
      })
      .populate('vehicle_id', 'vehicle_code masked_identifier')
      .sort({ _id: -1 })
      .limit(40)
      .lean()
  ]);

  const enrichedCampaigns = campaigns.map((c) => {
    const cid = String(c._id);
    const cAsn = assignments.filter((a) => String(a.campaign_id) === cid);
    return {
      ...serialize(c),
      assigned_vehicles: cAsn.length,
      running_ads: cAsn.filter((a) => a.status === 'ACTIVE').length,
      stopped_ads: cAsn.filter((a) => ['STOPPED', 'PAUSED'].includes(a.status)).length
    };
  });

  const totalInvoiced = invoices.reduce((s, inv) => s + Number(inv.total_amount || 0), 0);
  const totalPaid = invoices.reduce((s, inv) => s + Number(inv.paid_amount || 0), 0);
  const outstandingBalance = totalInvoiced - totalPaid;

  const recentActivity = recentHistory
    .filter((h) => h.assignment_id)
    .slice(0, 12)
    .map((h) => ({
      id: String(h._id),
      assignment_id: h.assignment_id?._id ? String(h.assignment_id._id) : null,
      campaign_id: h.assignment_id?.campaign_id?._id ? String(h.assignment_id.campaign_id._id) : null,
      old_status: h.old_status,
      new_status: h.new_status,
      reason: h.reason,
      changed_at: h.changed_at,
      vehicle_code: h.vehicle_id?.vehicle_code,
      masked_identifier: h.vehicle_id?.masked_identifier,
      campaign_name: h.assignment_id?.campaign_id?.name
    }));

  res.json({
    client: serialize(client),
    summary: {
      active_campaigns: enrichedCampaigns.filter((c) => c.status === 'ACTIVE').length,
      total_campaigns: enrichedCampaigns.length,
      assigned_vehicles: enrichedCampaigns.reduce((s, c) => s + c.assigned_vehicles, 0),
      running_ads: enrichedCampaigns.reduce((s, c) => s + c.running_ads, 0),
      stopped_ads: enrichedCampaigns.reduce((s, c) => s + c.stopped_ads, 0),
      total_invoiced: Number(totalInvoiced.toFixed(2)),
      total_paid: Number(totalPaid.toFixed(2)),
      outstanding_balance: Number(outstandingBalance.toFixed(2))
    },
    campaigns: enrichedCampaigns,
    recent_activity: recentActivity
  });
}

async function listClientCampaignsAndVehicles(req, res) {
  const clientId = req.clientId;
  const { campaign_id, city, area, status, search, start_date, end_date } = req.query;

  const campQuery = { client_id: clientId };
  if (campaign_id && isValidObjectId(campaign_id)) campQuery._id = campaign_id;
  if (city) campQuery.city = new RegExp(`^${String(city).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  if (status) campQuery.status = status;
  if (start_date) campQuery.end_date = { $gte: start_date };
  if (end_date) campQuery.start_date = { $lte: end_date };

  const [campaigns, clientRow, allAsn, allAccruals, staleMins, unavailMins] = await Promise.all([
    Campaign.find(campQuery).sort({ _id: -1 }).lean(),
    Client.findById(clientId).select('gps_detail_level').lean(),
    VehicleAdAssignment.find({ client_id: clientId })
      .populate('vehicle_id')
      .populate('creative_id', 'title artwork_url')
      .sort({ _id: 1 })
      .lean(),
    PartnerEarning.find({ entry_type: 'DAILY_ACCRUAL' }).select('assignment_id eligible_days').lean(),
    getSetting('gps_stale_minutes', 5),
    getSetting('gps_unavailable_minutes', 60)
  ]);

  const detailLevel = clientRow ? clientRow.gps_detail_level : 'AREA_ONLY';
  const gpsSettings = { staleMinutes: Number(staleMins), unavailableMinutes: Number(unavailMins) };
  const todayMap = detailLevel === 'DISABLED'
    ? new Map()
    : await computeTodayDistanceByVehicle(
        GpsLocationLog,
        allAsn.map((a) => a.vehicle_id?._id)
      );

  const daysByAsn = new Map();
  for (const e of allAccruals) {
    const k = String(e.assignment_id);
    daysByAsn.set(k, (daysByAsn.get(k) || 0) + Number(e.eligible_days || 0));
  }

  const result = await Promise.all(campaigns.map(async (c) => {
    const cid = String(c._id);
    const campAsn = allAsn.filter((a) => String(a.campaign_id) === cid);

    let vehicles = await Promise.all(campAsn.map(async (row) => {
      const v = row.vehicle_id;
      const gpsFreshness = await computeGpsFreshness(v?.last_gps_at, gpsSettings);
      let latestLocation = null;
      if (detailLevel === 'PRECISE' && v?.last_gps_lat !== null && v?.last_gps_lat !== undefined) {
        latestLocation = {
          latitude: v.last_gps_lat,
          longitude: v.last_gps_lng,
          precision: 'PRECISE'
        };
      } else if (detailLevel === 'AREA_ONLY' && v?.last_gps_lat !== null && v?.last_gps_lat !== undefined) {
        latestLocation = {
          latitude: Number(Number(v.last_gps_lat).toFixed(2)),
          longitude: Number(Number(v.last_gps_lng).toFixed(2)),
          area: v.operating_zone || v.city,
          precision: 'AREA_ONLY'
        };
      }

      const todayDist = todayMap.get(String(v?._id))?.today_distance_km ?? 0;

      return {
        assignment_id: String(row._id),
        assignment_code: row.assignment_code,
        vehicle_id: String(v?._id),
        vehicle_code: v?.vehicle_code,
        registration_number: v?.registration_number || null,
        vehicle_category: row.vehicle_category || v?.vehicle_category || 'E_RICKSHAW',
        masked_identifier: v?.masked_identifier,
        city: row.city || v?.city,
        operating_zone: v?.operating_zone,
        ad_spaces: row.ad_spaces || [],
        status: row.status,
        start_at: row.start_at,
        planned_end_at: row.planned_end_at,
        actual_end_at: row.actual_end_at,
        total_valid_days: row.total_valid_days || 0,
        advertiser_price_per_day: row.advertiser_price_per_day || 0,
        total_advertiser_price: row.total_advertiser_price || 0,
        active_days: Number((daysByAsn.get(String(row._id)) || 0).toFixed(2)),
        physical_verified: Boolean(row.physical_verified),
        physical_cover_status: v?.physical_cover_status,
        creative_title: row.creative_id?.title,
        creative_artwork_url: row.creative_id?.artwork_url,
        last_gps_at: gpsFreshness.last_gps_at,
        gps_freshness: gpsFreshness,
        today_distance_km: todayDist,
        latest_location: latestLocation
      };
    }));

    if (area) {
      vehicles = vehicles.filter((v) => String(v.operating_zone || '').toLowerCase().includes(String(area).toLowerCase()));
    }
    if (search) {
      const q = String(search).toLowerCase();
      vehicles = vehicles.filter((v) =>
        String(v.vehicle_code || '').toLowerCase().includes(q) ||
        String(v.masked_identifier || '').toLowerCase().includes(q) ||
        String(v.operating_zone || '').toLowerCase().includes(q)
      );
    }

    return {
      ...serialize(c),
      assigned_vehicle_count: vehicles.length,
      vehicles
    };
  }));

  res.json({ campaigns: result });
}

async function getClientVehicleDetail(req, res) {
  const clientId = req.clientId;
  const { assignmentId } = req.params;
  const { start_date, end_date } = req.query;

  if (!isValidObjectId(assignmentId)) {
    throw new AppError(404, 'Assigned vehicle record not found for your account');
  }

  // Strict tenant isolation: must match BOTH assignment _id AND client_id
  const assignment = await VehicleAdAssignment.findOne({ _id: assignmentId, client_id: clientId })
    .populate('campaign_id', 'campaign_code name city start_date end_date')
    .populate('creative_id', 'title version artwork_url')
    .populate('vehicle_id', 'vehicle_code masked_identifier vehicle_model city operating_zone last_gps_at last_gps_lat last_gps_lng physical_cover_status')
    .lean();

  if (!assignment) {
    throw new AppError(404, 'Assigned vehicle record not found for your account');
  }

  const [clientRow, timeline, verifications, accrualRows, gapThresholdStr] = await Promise.all([
    Client.findById(clientId).select('gps_detail_level').lean(),
    AdStatusHistory.find({ assignment_id: assignment._id }).select('old_status new_status reason changed_at').sort({ _id: 1 }).lean(),
    InstallationVerification.find({ assignment_id: assignment._id }).select('verification_type photo_url notes verified_at').sort({ _id: -1 }).lean(),
    PartnerEarning.find({ assignment_id: assignment._id, entry_type: 'DAILY_ACCRUAL' }).select('eligible_days').lean(),
    getSetting('gps_gap_minutes', 15)
  ]);

  const detailLevel = clientRow ? clientRow.gps_detail_level : 'AREA_ONLY';
  const activeDays = accrualRows.reduce((s, r) => s + Number(r.eligible_days || 0), 0);

  const periodStart = new Date(assignment.start_at);
  const periodEnd = new Date(assignment.actual_end_at || assignment.planned_end_at);

  let rawPoints = [];
  if (detailLevel !== 'DISABLED' && assignment.vehicle_id) {
    let minDate = periodStart;
    let maxDate = periodEnd;
    if (start_date) {
      const sd = new Date(`${start_date}T00:00:00.000Z`);
      if (sd > minDate) minDate = sd;
    }
    if (end_date) {
      const ed = new Date(`${end_date}T23:59:59.999Z`);
      if (ed < maxDate) maxDate = ed;
    }

    rawPoints = await GpsLocationLog.find({
      vehicle_id: assignment.vehicle_id._id,
      recorded_at: { $gte: minDate, $lte: maxDate }
    }).sort({ recorded_at: 1 }).limit(2000).lean();
  }

  const routePoints = rawPoints.map((pt) => applyClientGpsPolicy(pt, detailLevel)).filter(Boolean);
  const gaps = detectRouteGaps(rawPoints, Number(gapThresholdStr));
  const routeDistanceKm = detailLevel === 'DISABLED' ? 0 : computeRouteDistanceKm(rawPoints);
  const todayMap = detailLevel === 'DISABLED' || !assignment.vehicle_id?._id
    ? new Map()
    : await computeTodayDistanceByVehicle(GpsLocationLog, [assignment.vehicle_id._id]);
  const todayDistanceKm = todayMap.get(String(assignment.vehicle_id?._id))?.today_distance_km ?? 0;
  const v = assignment.vehicle_id;
  const gpsFreshness = await computeGpsFreshness(v?.last_gps_at);

  let latestLocation = null;
  if (detailLevel === 'PRECISE' && v?.last_gps_lat !== null && v?.last_gps_lat !== undefined) {
    latestLocation = { latitude: v.last_gps_lat, longitude: v.last_gps_lng, precision: 'PRECISE' };
  } else if (detailLevel === 'AREA_ONLY' && v?.last_gps_lat !== null && v?.last_gps_lat !== undefined) {
    latestLocation = {
      latitude: Number(Number(v.last_gps_lat).toFixed(2)),
      longitude: Number(Number(v.last_gps_lng).toFixed(2)),
      area: v.operating_zone || v.city,
      precision: 'AREA_ONLY'
    };
  }

  res.json({
    vehicle_assignment: {
      assignment_id: String(assignment._id),
      assignment_code: assignment.assignment_code,
      vehicle_id: String(v?._id),
      vehicle_code: v?.vehicle_code,
      masked_identifier: v?.masked_identifier,
      vehicle_model: v?.vehicle_model,
      city: v?.city,
      operating_zone: v?.operating_zone,
      campaign_id: String(assignment.campaign_id?._id),
      campaign_code: assignment.campaign_id?.campaign_code,
      campaign_name: assignment.campaign_id?.name,
      creative_title: assignment.creative_id?.title,
      creative_version: assignment.creative_id?.version,
      creative_artwork_url: assignment.creative_id?.artwork_url,
      status: assignment.status,
      start_at: assignment.start_at,
      planned_end_at: assignment.planned_end_at,
      actual_end_at: assignment.actual_end_at,
      active_days: Number(activeDays.toFixed(2)),
      physical_verified: Boolean(assignment.physical_verified),
      physical_cover_status: v?.physical_cover_status,
      stop_reason: assignment.stop_reason,
      gps_freshness: gpsFreshness,
      today_distance_km: todayDistanceKm,
      route_distance_km: routeDistanceKm,
      latest_location: latestLocation
    },
    gps_policy: {
      detail_level: detailLevel,
      permitted_from: toIsoTimestamp(periodStart),
      permitted_to: toIsoTimestamp(periodEnd),
      privacy_notice: 'Partner identity, bank details, and trips outside campaign dates are excluded.'
    },
    timeline: timeline.map(serialize),
    verifications: verifications.map(serialize),
    route_points: routePoints,
    tracking_gaps: gaps
  });
}

async function getClientBilling(req, res) {
  const clientId = req.clientId;
  const [campaigns, invDocs, payDocs] = await Promise.all([
    Campaign.find({ client_id: clientId })
      .select('campaign_code name billing_model client_billing_rate campaign_budget start_date end_date status')
      .sort({ _id: -1 })
      .lean(),
    ClientInvoice.find({ client_id: clientId }).populate('campaign_id', 'name campaign_code').sort({ _id: -1 }).lean(),
    ClientPayment.find({ client_id: clientId }).populate('invoice_id', 'invoice_number').sort({ _id: -1 }).lean()
  ]);

  res.json({
    read_only: true,
    campaigns: campaigns.map(serialize),
    invoices: invDocs.map((inv) => ({
      ...serialize(inv),
      campaign_name: inv.campaign_id?.name,
      campaign_code: inv.campaign_id?.campaign_code,
      outstanding_balance: Number((Number(inv.total_amount) - Number(inv.paid_amount)).toFixed(2))
    })),
    receipts: payDocs.map((p) => ({
      ...serialize(p),
      invoice_number: p.invoice_id?.invoice_number
    }))
  });
}

async function downloadInvoice(req, res) {
  const clientId = req.clientId;
  const { invoiceId } = req.params;
  if (!isValidObjectId(invoiceId)) throw new AppError(404, 'Invoice not found');

  const inv = await ClientInvoice.findOne({ _id: invoiceId, client_id: clientId })
    .populate('client_id', 'company_name billing_address gstin client_code')
    .populate('campaign_id', 'name campaign_code')
    .lean();

  if (!inv) throw new AppError(404, 'Invoice not found');
  const payments = await ClientPayment.find({ invoice_id: inv._id, client_id: clientId }).lean();

  if (req.query.format === 'json') {
    return res.json({ invoice: serialize(inv), payments: payments.map(serialize) });
  }

  const cl = inv.client_id || {};
  const cmp = inv.campaign_id || {};
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>Invoice ${inv.invoice_number}</title>
<style>body{font-family:Arial,sans-serif;max-width:780px;margin:32px auto;color:#111}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{border:1px solid #ddd;padding:10px;text-align:left}.head{display:flex;justify-content:space-between;border-bottom:2px solid #0f172a;padding-bottom:12px}</style>
</head><body>
<div class="head"><div><h1>eVijay Ads</h1><p>Every Ride, A Moving Advertisement</p></div><div><h2>TAX INVOICE</h2><p><strong>${inv.invoice_number}</strong><br>Status: ${inv.status}</p></div></div>
<p><strong>Billed To:</strong> ${cl.company_name} (${cl.client_code})<br>${cl.billing_address || ''}<br>GSTIN: ${cl.gstin || 'N/A'}</p>
<p><strong>Campaign:</strong> ${cmp.name} (${cmp.campaign_code})<br>Period: ${inv.billing_period_start || '-'} to ${inv.billing_period_end || '-'}</p>
<table><thead><tr><th>Description</th><th>Subtotal</th><th>Tax (${inv.tax_percent}%)</th><th>Total</th><th>Paid</th><th>Outstanding</th></tr></thead>
<tbody><tr><td>E-Rickshaw Stepney Cover Campaign</td><td>₹${inv.subtotal_amount}</td><td>₹${inv.tax_amount}</td><td>₹${inv.total_amount}</td><td>₹${inv.paid_amount}</td><td>₹${(inv.total_amount - inv.paid_amount).toFixed(2)}</td></tr></tbody></table>
</body></html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${inv.invoice_number}.html"`);
  res.send(html);
}

async function downloadCampaignReport(req, res) {
  const clientId = req.clientId;
  const { campaignId } = req.params;
  if (!isValidObjectId(campaignId)) throw new AppError(404, 'Campaign not found');

  const campaign = await Campaign.findOne({ _id: campaignId, client_id: clientId })
    .populate('client_id', 'company_name client_code')
    .lean();
  if (!campaign) throw new AppError(404, 'Campaign not found');

  const [asns, accruals] = await Promise.all([
    VehicleAdAssignment.find({ campaign_id: campaignId, client_id: clientId })
      .populate('vehicle_id', 'vehicle_code masked_identifier city operating_zone last_gps_at')
      .sort({ _id: 1 })
      .lean(),
    PartnerEarning.find({ entry_type: 'DAILY_ACCRUAL' }).select('assignment_id eligible_days').lean()
  ]);

  const daysMap = new Map();
  for (const e of accruals) {
    const k = String(e.assignment_id);
    daysMap.set(k, (daysMap.get(k) || 0) + Number(e.eligible_days || 0));
  }

  const rows = asns.map((a) => ({
    assignment_code: a.assignment_code,
    vehicle_code: a.vehicle_id?.vehicle_code,
    masked_identifier: a.vehicle_id?.masked_identifier,
    city: a.vehicle_id?.city,
    operating_zone: a.vehicle_id?.operating_zone,
    status: a.status,
    start_at: toIsoTimestamp(a.start_at),
    planned_end_at: toIsoTimestamp(a.planned_end_at),
    actual_end_at: toIsoTimestamp(a.actual_end_at),
    active_days: Number((daysMap.get(String(a._id)) || 0).toFixed(2)),
    physical_verified: a.physical_verified,
    last_gps_at: toIsoTimestamp(a.vehicle_id?.last_gps_at)
  }));

  if (req.query.format === 'json') {
    return res.json({ campaign: serialize(campaign), vehicles: rows });
  }

  const header = ['Campaign Code', 'Campaign Name', 'Assignment Code', 'Vehicle ID', 'Masked Identifier', 'City', 'Operating Zone', 'Status', 'Start At', 'Planned End', 'Actual End', 'Active Days', 'Cover Verified', 'Last GPS Update'];
  const csvLines = [header.join(',')];
  for (const r of rows) {
    const vals = [
      campaign.campaign_code,
      `"${String(campaign.name).replace(/"/g, '""')}"`,
      r.assignment_code,
      r.vehicle_code,
      `"${r.masked_identifier}"`,
      r.city,
      `"${r.operating_zone || ''}"`,
      r.status,
      r.start_at,
      r.planned_end_at,
      r.actual_end_at || '',
      r.active_days,
      r.physical_verified ? 'YES' : 'NO',
      r.last_gps_at || 'UNAVAILABLE'
    ];
    csvLines.push(vals.join(','));
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${campaign.campaign_code}-report.csv"`);
  res.send(csvLines.join('\n'));
}

async function createClientCampaign(req, res) {
  const client = req.user.client_settings;
  if (!client || !client.allow_campaign_creation) {
    throw new AppError(403, 'Campaign self-creation is not enabled for this client account');
  }
  if (!['CLIENT_OWNER', 'CAMPAIGN_MANAGER'].includes(req.user.client_role)) {
    throw new AppError(403, 'Viewer role cannot create campaigns');
  }

  const { name, objective, city, target_areas, start_date, end_date, target_vehicle_capacity = 10 } = req.body || {};
  if (!name || !city || !start_date || !end_date) {
    throw new AppError(400, 'name, city, start_date, and end_date are required');
  }

  const campaignCode = await nextCode('campaigns', 'CMP', 4);
  const campDoc = await Campaign.create({
    campaign_code: campaignCode,
    client_id: req.clientId,
    name: name.trim(),
    objective: objective || null,
    city: city.trim(),
    target_areas: target_areas || null,
    start_date,
    end_date,
    status: 'DRAFT',
    target_vehicle_capacity: Number(target_vehicle_capacity),
    created_by: req.user._id
  });

  const campaign = serialize(campDoc);
  await writeAuditLog({
    actor: req.user,
    action: 'CLIENT_CAMPAIGN_CREATED',
    entityType: 'campaigns',
    entityId: campaign.id,
    clientId: req.clientId,
    after: campaign
  });

  res.status(201).json({ campaign });
}

async function createClientSupportRequest(req, res) {
  if (!req.user.client_settings || !req.user.client_settings.allow_support_requests) {
    throw new AppError(403, 'Support requests are not enabled for this client account');
  }
  const { category = 'ASSIGNMENT_REQUEST', subject, description, assignment_id = null } = req.body || {};
  if (!subject) throw new AppError(400, 'Subject is required');

  const ticketCode = await nextCode('support_tickets', 'TKT', 4);
  const doc = await SupportTicket.create({
    ticket_code: ticketCode,
    ticket_type: 'CLIENT_REQUEST',
    category,
    source: 'CLIENT_PORTAL',
    client_id: req.clientId,
    assignment_id: assignment_id || null,
    priority: 'MEDIUM',
    status: 'OPEN',
    subject: subject.trim(),
    description: description || null,
    created_by: req.user._id
  });

  res.status(201).json({ ticket: serialize(doc) });
}

async function listClientSupportRequests(req, res) {
  const docs = await SupportTicket.find({ client_id: req.clientId })
    .select('ticket_code ticket_type category status subject description resolution_notes created_at updated_at')
    .sort({ _id: -1 })
    .lean();
  res.json({ tickets: docs.map(serialize) });
}

async function updateClientProfile(req, res) {
  const { name, mobile, brand_name, company_name, contact_person, avatar_photo } = req.body || {};

  const [user, client] = await Promise.all([
    User.findById(req.user._id),
    Client.findById(req.clientId)
  ]);
  if (!user || !client) throw new AppError(404, 'Client profile not found');

  if (typeof name === 'string' && name.trim()) user.name = name.trim();
  if (mobile !== undefined) user.mobile = String(mobile || '').trim() || null;

  if (avatar_photo) {
    user.avatar_url = await saveBase64Asset(avatar_photo, 'clients', client.client_code || 'client');
  }

  if (typeof brand_name === 'string' && brand_name.trim()) client.brand_name = brand_name.trim();
  if (typeof company_name === 'string' && company_name.trim()) client.company_name = company_name.trim();
  if (contact_person !== undefined) client.contact_person = String(contact_person || '').trim() || client.contact_person;
  if (mobile !== undefined) client.mobile = String(mobile || '').trim() || client.mobile;

  await Promise.all([user.save(), client.save()]);

  res.json({
    user: {
      ...req.user,
      id: String(user._id),
      name: user.name,
      email: user.email,
      mobile: user.mobile,
      avatar_url: user.avatar_url || null,
      client_name: client.company_name,
      brand_name: client.brand_name
    },
    client: serialize(client)
  });
}

const CREDIT_PER_DAY_RATE = 100;
const INR_TO_CREDIT_RATE = 1;

async function getClientCredits(req, res) {
  const [client, transactions] = await Promise.all([
    Client.findById(req.clientId).select('client_code company_name wallet_amount credit_balance').lean(),
    ClientCreditTransaction.find({ client_id: req.clientId }).sort({ _id: -1 }).limit(50).lean()
  ]);
  if (!client) throw new AppError(404, 'Client not found');

  res.json({
    wallet_amount: Number(client.wallet_amount || 0),
    credit_balance: Number(client.credit_balance || 0),
    conversion_rate: INR_TO_CREDIT_RATE,
    credit_per_day_rate: CREDIT_PER_DAY_RATE,
    transactions: transactions.map(serialize)
  });
}

async function addClientAmount(req, res) {
  const { amount, payment_method = 'UPI', reference = '', note = '' } = req.body || {};
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new AppError(400, 'Please enter a valid amount greater than 0');
  }

  const client = await Client.findById(req.clientId);
  if (!client) throw new AppError(404, 'Client not found');

  client.wallet_amount = Number((Number(client.wallet_amount || 0) + numericAmount).toFixed(2));
  await client.save();

  const txCode = await nextCode('client_credit_transactions', 'CRD', 4);
  const txDoc = await ClientCreditTransaction.create({
    tx_code: txCode,
    client_id: client._id,
    tx_type: 'ADD_AMOUNT',
    amount_inr: numericAmount,
    credits: 0,
    conversion_rate: INR_TO_CREDIT_RATE,
    payment_method: String(payment_method || 'UPI').trim(),
    reference: reference ? String(reference).trim() : `PAY-${Date.now().toString().slice(-6)}`,
    note: note ? String(note).trim() : 'Added funds to client wallet',
    created_by: req.user._id
  });

  await writeAuditLog({
    actor: req.user,
    action: 'CLIENT_WALLET_ADDED',
    entityType: 'clients',
    entityId: String(client._id),
    clientId: client._id,
    after: { amount_inr: numericAmount, wallet_amount: client.wallet_amount }
  });

  res.status(201).json({
    wallet_amount: client.wallet_amount,
    credit_balance: Number(client.credit_balance || 0),
    transaction: serialize(txDoc)
  });
}

async function convertClientCredits(req, res) {
  const { amount } = req.body || {};
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new AppError(400, 'Please enter a valid amount to convert');
  }

  const client = await Client.findById(req.clientId);
  if (!client) throw new AppError(404, 'Client not found');

  const currentWallet = Number(client.wallet_amount || 0);
  if (numericAmount > currentWallet) {
    throw new AppError(400, `Insufficient wallet balance (Available: ₹${currentWallet}). Please add amount first.`);
  }

  const creditsToAdd = Math.round(numericAmount * INR_TO_CREDIT_RATE);
  client.wallet_amount = Number((currentWallet - numericAmount).toFixed(2));
  client.credit_balance = Number(client.credit_balance || 0) + creditsToAdd;
  await client.save();

  const txCode = await nextCode('client_credit_transactions', 'CRD', 4);
  const txDoc = await ClientCreditTransaction.create({
    tx_code: txCode,
    client_id: client._id,
    tx_type: 'CONVERT_TO_CREDIT',
    amount_inr: numericAmount,
    credits: creditsToAdd,
    conversion_rate: INR_TO_CREDIT_RATE,
    payment_method: 'WALLET',
    reference: txCode,
    note: `Converted ₹${numericAmount} into ${creditsToAdd} Ad Credits`,
    created_by: req.user._id
  });

  await writeAuditLog({
    actor: req.user,
    action: 'CLIENT_CREDITS_CONVERTED',
    entityType: 'clients',
    entityId: String(client._id),
    clientId: client._id,
    after: { amount_inr: numericAmount, credits: creditsToAdd, credit_balance: client.credit_balance }
  });

  res.status(201).json({
    wallet_amount: client.wallet_amount,
    credit_balance: client.credit_balance,
    credits_added: creditsToAdd,
    transaction: serialize(txDoc)
  });
}

module.exports = {
  getClientHome,
  listClientCampaignsAndVehicles,
  getClientVehicleDetail,
  getClientBilling,
  downloadInvoice,
  downloadCampaignReport,
  createClientCampaign,
  createClientSupportRequest,
  listClientSupportRequests,
  updateClientProfile,
  getClientCredits,
  addClientAmount,
  convertClientCredits
};
