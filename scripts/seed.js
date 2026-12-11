const env = require('../config/env');
const { connectDb, closeDb } = require('../config/db');
const { hashPassword, encryptText, maskPayoutValue, maskVehicleRegistration } = require('../utils/crypto');
const { createAssignmentsBatch, updateAssignmentStatus } = require('../services/assignmentService');
const { syncAssignmentEarnings, createPartnerPayout, requestPartnerWithdrawal } = require('../services/earningsService');
const {
  Counter,
  User,
  Client,
  ClientUser,
  Campaign,
  AdCreative,
  Partner,
  Vehicle,
  VehicleAdAssignment,
  InstallationVerification,
  GpsLocationLog,
  PartnerEarning,
  WithdrawalRequest,
  ClientInvoice,
  ClientPayment,
  SupportTicket
} = require('../model');

function makeSvgDataUrl(title, subtitle, bg1, bg2) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="420" viewBox="0 0 420 420">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${bg1}"/><stop offset="100%" stop-color="${bg2}"/></linearGradient></defs>
    <rect width="420" height="420" rx="210" fill="url(#g)"/>
    <circle cx="210" cy="210" r="188" fill="none" stroke="#ffffff" stroke-opacity="0.35" stroke-width="6" stroke-dasharray="14 8"/>
    <text x="210" y="185" text-anchor="middle" fill="#ffffff" font-family="Arial,sans-serif" font-size="30" font-weight="700">${title}</text>
    <text x="210" y="226" text-anchor="middle" fill="#f8fafc" font-family="Arial,sans-serif" font-size="16" font-weight="600">${subtitle}</text>
    <text x="210" y="275" text-anchor="middle" fill="#e2e8f0" font-family="Arial,sans-serif" font-size="12">eVijay Ads • Stepney Cover</text>
  </svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function dateMinutesAgo(mins) {
  return new Date(Date.now() - mins * 60000);
}

function dateDaysAgo(days) {
  return new Date(Date.now() - days * 86400000);
}

async function seedDatabase() {
  const existing = await User.countDocuments();
  if (existing > 0) {
    const updated = await User.updateMany(
      { portal: 'PARTNER', $or: [{ password_hash: null }, { password_hash: { $exists: false } }] },
      { $set: { password_hash: hashPassword('Partner@123') } }
    );
    return {
      seeded: false,
      message: updated.modifiedCount > 0
        ? `MongoDB already seeded; backfilled password on ${updated.modifiedCount} partner accounts`
        : 'MongoDB database already contains data'
    };
  }

  // 1. Admin Users
  const adminSpecs = [
    ['USR-0001', 'SUPER_ADMIN', 'Vikram Aditya (Super Admin)', 'admin@evijayads.in', '9800000001', 'Admin@123', null],
    ['USR-0002', 'OPERATIONS_ADMIN', 'Priya Sharma (Ops Admin)', 'ops@evijayads.in', '9800000002', 'Ops@123', null],
    ['USR-0003', 'FINANCE_ADMIN', 'Rajesh Verma (Finance Admin)', 'finance@evijayads.in', '9800000003', 'Finance@123', null],
    ['USR-0004', 'SUPPORT_STAFF', 'Ankit Mishra (Support Staff)', 'support@evijayads.in', '9800000004', 'Support@123', null],
    ['USR-0032', 'CITY_ADMIN', 'Aarav Singh (Lucknow City Admin)', 'city.lucknow@evijayads.in', '9800000005', 'City@123', 'Lucknow'],
    ['USR-0033', 'CITY_ADMIN', 'Rohan Tiwari (Kanpur City Admin)', 'city.kanpur@evijayads.in', '9800000006', 'City@123', 'Kanpur'],
    ['USR-0034', 'CITY_ADMIN', 'Kunal Kapoor (Delhi City Admin)', 'city.delhi@evijayads.in', '9800000007', 'City@123', 'Delhi'],
    ['USR-0035', 'CITY_ADMIN', 'Siddharth Rao (Gurugram City Admin)', 'city.gurugram@evijayads.in', '9800000008', 'City@123', 'Gurugram'],
    ['USR-0036', 'CITY_ADMIN', 'Vikas Chauhan (Noida City Admin)', 'city.noida@evijayads.in', '9800000009', 'City@123', 'Noida']
  ];
  const adminDocs = [];
  for (const [uid, role, name, email, mobile, pass, assignedCity] of adminSpecs) {
    adminDocs.push(await User.create({
      user_uid: uid,
      portal: 'ADMIN',
      role_code: role,
      assigned_city: assignedCity || null,
      name,
      email,
      mobile,
      password_hash: hashPassword(pass),
      status: 'ACTIVE'
    }));
  }

  const superAdmin = adminDocs[0];
  const financeAdmin = adminDocs[2];

  // 2. Two Independent Clients (Client A & Client B)
  const clientA = await Client.create({
    client_code: 'CL-0001',
    company_name: 'MetroFresh Dairy Pvt Ltd',
    brand_name: 'MetroFresh',
    contact_person: 'Siddharth Kapoor',
    mobile: '9820000001',
    email: 'owner@metrofresh.in',
    billing_address: 'Plot 18, Gomti Nagar Industrial Area, Lucknow 226010',
    gstin: '09AAACM1234F1Z5',
    logo_url: makeSvgDataUrl('MetroFresh', 'Pure Farm Dairy', '#0284c7', '#0369a1'),
    status: 'ACTIVE',
    gps_detail_level: 'PRECISE',
    allow_campaign_creation: true,
    allow_assignment_requests: true,
    allow_support_requests: true,
    created_by: superAdmin._id
  });

  const clientB = await Client.create({
    client_code: 'CL-0002',
    company_name: 'DesiKart Hyperlocal Ltd',
    brand_name: 'DesiKart',
    contact_person: 'Neha Agarwal',
    mobile: '9820000002',
    email: 'marketing@desikart.in',
    billing_address: 'Level 4, Cyber Heights, Vibhuti Khand, Lucknow 226010',
    gstin: '09AAACD5678G1Z2',
    logo_url: makeSvgDataUrl('DesiKart', '10-Min Grocery', '#ea580c', '#c2410c'),
    status: 'ACTIVE',
    gps_detail_level: 'AREA_ONLY',
    allow_campaign_creation: false,
    allow_assignment_requests: true,
    allow_support_requests: true,
    created_by: superAdmin._id
  });

  const clientUserSpecs = [
    ['USR-0005', clientA._id, 'CLIENT_OWNER', 'Siddharth Kapoor (Owner)', 'owner@metrofresh.in', '9820000001', 'Client@123'],
    ['USR-0006', clientA._id, 'VIEWER', 'Ritika Jain (Analyst Viewer)', 'viewer@metrofresh.in', '9820000003', 'Client@123'],
    ['USR-0007', clientB._id, 'CLIENT_OWNER', 'Neha Agarwal (Marketing Head)', 'marketing@desikart.in', '9820000002', 'Client@123']
  ];
  for (const [uid, cid, role, name, email, mobile, pass] of clientUserSpecs) {
    const u = await User.create({
      user_uid: uid,
      portal: 'CLIENT',
      role_code: role,
      name,
      email,
      mobile,
      password_hash: hashPassword(pass),
      status: 'ACTIVE'
    });
    await ClientUser.create({
      client_id: cid,
      user_id: u._id,
      client_role: role,
      status: 'ACTIVE'
    });
  }

  // 3. Campaigns & Creatives
  const today = new Date();
  const startStr = new Date(today.getTime() - 6 * 86400000).toISOString().slice(0, 10);
  const endStr = new Date(today.getTime() + 24 * 86400000).toISOString().slice(0, 10);
  const soonEndStr = new Date(today.getTime() + 5 * 86400000).toISOString().slice(0, 10);

  const cmpA1 = await Campaign.create({
    campaign_code: 'CMP-0001',
    client_id: clientA._id,
    name: 'MetroFresh Summer Milk Launch',
    objective: 'High-frequency neighborhood visibility across Gomti Nagar, Hazratganj & Alambagh routes.',
    city: 'Lucknow',
    target_areas: 'Gomti Nagar, Hazratganj, Indira Nagar, Alambagh',
    start_date: startStr,
    end_date: endStr,
    status: 'ACTIVE',
    target_vehicle_capacity: 25,
    billing_model: 'PER_VEHICLE_PER_DAY',
    client_billing_rate: 180,
    campaign_budget: 135000,
    default_partner_daily_rate: 75,
    created_by: superAdmin._id
  });

  const crA1 = await AdCreative.create({
    creative_code: 'CR-0001',
    campaign_id: cmpA1._id,
    client_id: clientA._id,
    title: 'MetroFresh A2 Cow Milk — Fresh Every Morning',
    version: 'v1.2',
    artwork_url: makeSvgDataUrl('MetroFresh', 'A2 Milk • ₹62/L', '#0ea5e9', '#0369a1'),
    cover_size: '12-inch Rear Stepney Cover',
    material: 'Heavy UV-Protected Vinyl Flex',
    print_vendor: 'Awadh Print House',
    production_batch: 'BATCH-LKO-26A',
    production_status: 'READY',
    installation_notes: 'Ensure logo faces straight upward on rear spare wheel.',
    created_by: superAdmin._id
  });

  const cmpB1 = await Campaign.create({
    campaign_code: 'CMP-0002',
    client_id: clientB._id,
    name: 'DesiKart 10-Min Grocery Blitz',
    objective: 'Market & railway station commuter coverage for instant grocery app installs.',
    city: 'Lucknow',
    target_areas: 'Charbagh, Aminabad, Chowk, Mahanagar',
    start_date: startStr,
    end_date: soonEndStr,
    status: 'ACTIVE',
    target_vehicle_capacity: 10,
    billing_model: 'FIXED_PACKAGE',
    client_billing_rate: 0,
    campaign_budget: 48000,
    default_partner_daily_rate: 80,
    created_by: superAdmin._id
  });

  const crB1 = await AdCreative.create({
    creative_code: 'CR-0002',
    campaign_id: cmpB1._id,
    client_id: clientB._id,
    title: 'DesiKart — Groceries in 10 Mins!',
    version: 'v1.0',
    artwork_url: makeSvgDataUrl('DesiKart', '10-Min Delivery', '#f97316', '#b91c1c'),
    cover_size: '12-inch Rear Stepney Cover',
    material: 'Weatherproof Matte Tarpaulin',
    print_vendor: 'Awadh Print House',
    production_batch: 'BATCH-DK-09',
    production_status: 'READY',
    installation_notes: 'Zip lock bottom strap tight around rim.',
    created_by: superAdmin._id
  });

  const cmpA2 = await Campaign.create({
    campaign_code: 'CMP-0003',
    client_id: clientA._id,
    name: 'MetroFresh Festive Ghee Drive',
    objective: 'Festive retail push in Old City.',
    city: 'Lucknow',
    target_areas: 'Chowk, Aminabad',
    start_date: startStr,
    end_date: endStr,
    status: 'ACTIVE',
    target_vehicle_capacity: 5,
    billing_model: 'PER_VEHICLE_PER_DAY',
    client_billing_rate: 180,
    campaign_budget: 27000,
    default_partner_daily_rate: 75,
    created_by: superAdmin._id
  });

  const crA2 = await AdCreative.create({
    creative_code: 'CR-0003',
    campaign_id: cmpA2._id,
    client_id: clientA._id,
    title: 'MetroFresh Shudh Desi Ghee',
    version: 'v1.0',
    artwork_url: makeSvgDataUrl('MetroFresh', 'Pure Desi Ghee', '#0284c7', '#1d4ed8'),
    cover_size: '12-inch Rear Stepney Cover',
    material: 'Weatherproof Vinyl Flex',
    print_vendor: 'Awadh Print House',
    production_batch: 'BATCH-LKO-26B',
    production_status: 'READY',
    created_by: superAdmin._id
  });

  // 4. Partners & Vehicles (24 vehicles total)
  const zones = ['Gomti Nagar', 'Hazratganj', 'Indira Nagar', 'Alambagh', 'Charbagh', 'Mahanagar'];
  const driverNames = [
    'Ramesh Kumar', 'Suresh Yadav', 'Imran Ali', 'Dinesh Chauhan', 'Manoj Tiwari',
    'Arjun Verma', 'Deepak Maurya', 'Salman Khan', 'Rakesh Patel', 'Kamlesh Gupta',
    'Vinod Nishad', 'Firoz Ahmad', 'Santosh Pal', 'Mukesh Rawat', 'Nitin Kashyap',
    'Harish Gautam', 'Sunil Lodhi', 'Pawan Sonkar', 'Ashok Vishwakarma', 'Gaurav Sahu',
    'Jitendra Singh', 'Naushad Ansari', 'Babloo Sharma', 'Kishan Kumar'
  ];

  const baseCoords = [
    [26.8467, 80.9462],
    [26.8505, 81.0054],
    [26.8794, 80.9859],
    [26.8124, 80.8998],
    [26.8316, 80.9206],
    [26.8766, 80.9554]
  ];

  const partners = [];
  const vehicles = [];

  for (let i = 1; i <= 24; i++) {
    const mobile = `981000${String(i).padStart(4, '0')}`;
    const name = driverNames[i - 1];
    const zone = zones[(i - 1) % zones.length];
    const isPendingPartner = i === 24;
    const approval = isPendingPartner ? 'PENDING' : 'APPROVED';
    const userStatus = isPendingPartner ? 'PENDING' : 'ACTIVE';
    const userUid = `USR-${String(7 + i).padStart(4, '0')}`;

    const u = await User.create({
      user_uid: userUid,
      portal: 'PARTNER',
      role_code: 'PARTNER',
      name,
      mobile,
      password_hash: hashPassword('Partner@123'),
      pin_hash: hashPassword('1234'),
      status: userStatus
    });

    const partnerCode = `PT-${String(i).padStart(4, '0')}`;
    const upi = `${name.split(' ')[0].toLowerCase()}${i}@okicici`;
    const isTaxi = i === 21 || i === 22;
    const city = i === 19 ? 'Kanpur' : (i === 20 ? 'Delhi' : (i === 22 ? 'Gurugram' : 'Lucknow'));
    const cityCenter = {
      Lucknow: baseCoords[(i - 1) % baseCoords.length],
      Kanpur: [26.4499, 80.3319],
      Delhi: [28.6139, 77.2090],
      Gurugram: [28.4595, 77.0266]
    }[city];
    const [bLat, bLng] = cityCenter;

    const p = await Partner.create({
      partner_code: partnerCode,
      user_id: u._id,
      full_name: name,
      mobile,
      city,
      operating_zone: city === 'Lucknow' ? zone : `${city} Central`,
      identity_doc_type: 'AADHAAR',
      identity_doc_number_encrypted: encryptText(`XXXX-XXXX-${String(1000 + i)}`),
      payout_method: 'UPI',
      upi_id_encrypted: encryptText(upi),
      payout_masked: maskPayoutValue('UPI', upi, null),
      approval_status: approval,
      approved_by: isPendingPartner ? null : superAdmin._id,
      approved_at: isPendingPartner ? null : new Date(),
      gps_consent_given: true,
      gps_consent_at: new Date()
    });
    partners.push(p);

    const vehicleCode = `VH-${String(i).padStart(4, '0')}`;
    const regNo = isTaxi ? `UP32TX${String(5100 + i)}` : `UP32ER${String(4100 + i)}`;
    const lat = Number((bLat + ((i % 5) - 2) * 0.003).toFixed(5));
    const lng = Number((bLng + ((i % 4) - 1.5) * 0.003).toFixed(5));

    let lastGpsAt = null;
    let speed = 0;
    if (i <= 16 || i === 19 || i === 20 || i === 21 || i === 22) {
      lastGpsAt = dateMinutesAgo((i % 3) + 1);
      speed = 14 + (i % 10);
    } else if (i <= 21) {
      lastGpsAt = dateMinutesAgo(18 + i); // STALE
      speed = 0;
    } else if (i <= 23) {
      lastGpsAt = dateMinutesAgo(140); // UNAVAILABLE
      speed = 0;
    }

    const v = await Vehicle.create({
      vehicle_code: vehicleCode,
      partner_id: p._id,
      registration_number: regNo,
      masked_identifier: `${vehicleCode} (${maskVehicleRegistration(regNo)})`,
      vehicle_category: isTaxi ? 'TAXI_CAB' : 'E_RICKSHAW',
      vehicle_model: isTaxi ? 'Maruti Dzire Tour Cab' : 'Mahindra Treo E-Rickshaw',
      city,
      operating_zone: city === 'Lucknow' ? zone : `${city} Central`,
      device_id: `DEV-${vehicleCode}`,
      gps_interval_seconds: 30,
      approval_status: approval,
      last_gps_lat: lastGpsAt ? lat : null,
      last_gps_lng: lastGpsAt ? lng : null,
      last_gps_accuracy: lastGpsAt ? 8.5 : null,
      last_gps_speed: lastGpsAt ? speed : null,
      last_gps_at: lastGpsAt
    });
    vehicles.push(v);
  }

  // Initialize sequence counters up to seeded totals before calling services
  await Counter.insertMany([
    { _id: 'users', seq: 36 },
    { _id: 'clients', seq: 2 },
    { _id: 'campaigns', seq: 3 },
    { _id: 'ad_creatives', seq: 3 },
    { _id: 'partners', seq: 24 },
    { _id: 'vehicles', seq: 24 },
    { _id: 'vehicle_ad_assignments', seq: 0 },
    { _id: 'partner_earnings', seq: 0 },
    { _id: 'partner_payouts', seq: 0 },
    { _id: 'withdrawal_requests', seq: 0 },
    { _id: 'client_invoices', seq: 2 },
    { _id: 'client_payments', seq: 2 },
    { _id: 'support_tickets', seq: 2 }
  ]);

  const startDate = dateDaysAgo(4);
  const endDate = new Date(Date.now() + 24 * 86400000);

  // Assign 20 E-Rickshaws to Client A (CMP-0001) — all 4 spaces (₹200/day advertiser)
  const asnA = await createAssignmentsBatch({
    clientId: cmpA1.client_id,
    campaignId: cmpA1._id,
    creativeId: crA1._id,
    vehicleIds: vehicles.slice(0, 20).map((v) => v._id),
    vehicleCategory: 'E_RICKSHAW',
    adSpaces: ['Back Side', 'Left Side', 'Right Side', 'Middle Space'],
    startAt: startDate,
    plannedEndAt: endDate,
    partnerDailyRate: 75,
    advertiserPricePerDay: 200,
    earningPolicy: 'ACTIVE_DAYS_ONLY',
    specialTerms: 'Minimum 4 hours daily city operation',
    actor: superAdmin
  });

  // Assign 2 Taxi/Cab vehicles (VH-0021 & VH-0022) to Client B (CMP-0002) with both Taxi spaces
  await createAssignmentsBatch({
    clientId: cmpB1.client_id,
    campaignId: cmpB1._id,
    creativeId: crB1._id,
    vehicleIds: vehicles.slice(20, 22).map((v) => v._id),
    vehicleCategory: 'TAXI_CAB',
    adSpaces: ['Roof / Luggage Carrier', 'Rear View Mirror'],
    startAt: startDate,
    plannedEndAt: new Date(Date.now() + 5 * 86400000),
    partnerDailyRate: 300,
    advertiserPricePerDay: 500,
    earningPolicy: 'ACTIVE_DAYS_ONLY',
    actor: superAdmin
  });

  // Assign & STOP vehicle 23 on CMP-0003
  const asn23 = await createAssignmentsBatch({
    clientId: cmpA2.client_id,
    campaignId: cmpA2._id,
    creativeId: crA2._id,
    vehicleIds: [vehicles[22]._id],
    startAt: dateDaysAgo(6),
    plannedEndAt: endDate,
    partnerDailyRate: 75,
    earningPolicy: 'ACTIVE_DAYS_ONLY',
    actor: superAdmin
  });

  await updateAssignmentStatus({
    assignmentId: asn23[0].id,
    action: 'STOP',
    reason: 'Stepney cover torn during heavy rain; awaiting replacement cover.',
    actor: superAdmin,
    effectiveAt: dateDaysAgo(1)
  });

  // Mark physical installation verified on first 12 vehicles of Client A
  for (let i = 0; i < 12; i++) {
    const a = asnA[i];
    await InstallationVerification.create({
      assignment_id: a.id,
      vehicle_id: a.vehicle_id,
      verification_type: 'INSTALLATION',
      installer_name: 'Sandeep Field Tech',
      photo_url: makeSvgDataUrl('COVER VERIFIED', `Vehicle ${vehicles[i].vehicle_code}`, '#10b981', '#047857'),
      geo_lat: 26.8467,
      geo_lng: 80.9462,
      notes: 'Rear stepney wheel cover strapped and verified.',
      verified_at: dateDaysAgo(4),
      recorded_by: superAdmin._id
    });
    await VehicleAdAssignment.updateOne({ _id: a.id }, { $set: { physical_verified: true } });
    await Vehicle.updateOne({ _id: a.vehicle_id }, { $set: { physical_cover_status: 'VERIFIED' } });
  }

  // Insert rich GPS route points for vehicles 1..5
  const routeTrail = [
    { minAgo: 110, lat: 26.8467, lng: 80.9462, speed: 16, area: 'Hazratganj Crossing' },
    { minAgo: 102, lat: 26.8492, lng: 80.9571, speed: 19, area: 'Sikandarbagh' },
    { minAgo: 95, lat: 26.8520, lng: 80.9715, speed: 18, area: 'Lohia Path' },
    { minAgo: 70, lat: 26.8548, lng: 80.9922, speed: 14, area: '1090 Chauraha' },
    { minAgo: 58, lat: 26.8511, lng: 81.0044, speed: 21, area: 'Patrakarpuram, Gomti Nagar' },
    { minAgo: 42, lat: 26.8489, lng: 81.0121, speed: 15, area: 'Husariya Chauraha' },
    { minAgo: 12, lat: 26.8501, lng: 81.0020, speed: 17, area: 'Gomti Nagar Market' },
    { minAgo: 2, lat: 26.8469, lng: 80.9491, speed: 18, area: 'Hazratganj' }
  ];

  const gpsDocs = [];
  for (let vIdx = 0; vIdx < 5; vIdx++) {
    const a = asnA[vIdx];
    for (const pt of routeTrail) {
      const lat = Number((pt.lat + vIdx * 0.002).toFixed(5));
      const lng = Number((pt.lng + vIdx * 0.002).toFixed(5));
      gpsDocs.push({
        vehicle_id: a.vehicle_id,
        assignment_id: a.id,
        latitude: lat,
        longitude: lng,
        location: { type: 'Point', coordinates: [lng, lat] },
        accuracy: 8,
        speed: pt.speed,
        is_moving: true,
        area_label: pt.area,
        device_id: `DEV-VH-000${vIdx + 1}`,
        recorded_at: dateMinutesAgo(pt.minAgo)
      });
    }
  }
  await GpsLocationLog.insertMany(gpsDocs);

  // Sync earnings & record sample payout for Partner 1, and a sample pending withdrawal for Partner 2
  await syncAssignmentEarnings(asnA[0].id, null, financeAdmin);
  await syncAssignmentEarnings(asnA[1].id, null, financeAdmin);
  const p1Pending = await PartnerEarning.find({ partner_id: partners[0]._id, payout_status: 'PENDING' }).limit(2).lean();
  if (p1Pending.length > 0) {
    await createPartnerPayout({
      partnerId: partners[0]._id,
      earningIds: p1Pending.map((r) => r._id),
      paymentMethod: 'UPI',
      transactionReference: 'UPI-HDFC-88412093',
      paidAt: dateDaysAgo(1),
      batchLabel: 'Weekly Cycle W48',
      notes: 'Initial 2-day settlement',
      actor: financeAdmin
    });
  }
  await requestPartnerWithdrawal({
    partnerId: partners[1]._id,
    amount: 100,
    payoutMethod: 'UPI',
    notes: 'Seeded pending driver withdrawal request',
    idempotencyKey: 'SEED-WDR-PT0002',
    actor: partners[1].user_id
  }).catch(() => {});

  // Client Invoices & Receipts
  const inv1 = await ClientInvoice.create({
    invoice_number: 'INV-2026-0001',
    client_id: cmpA1.client_id,
    campaign_id: cmpA1._id,
    billing_period_start: cmpA1.start_date,
    billing_period_end: cmpA1.end_date,
    subtotal_amount: 54000,
    tax_percent: 18,
    tax_amount: 9720,
    total_amount: 63720,
    paid_amount: 35000,
    status: 'PARTIALLY_PAID',
    due_date: cmpA1.end_date,
    notes: '20 E-Rickshaws Phase 1 Billing',
    created_by: financeAdmin._id
  });

  await ClientPayment.create({
    receipt_number: 'RCPT-0001',
    client_id: cmpA1.client_id,
    invoice_id: inv1._id,
    amount: 35000,
    payment_method: 'NEFT',
    transaction_reference: 'NEFT-ICICI-26119044',
    received_at: dateDaysAgo(3),
    notes: 'Advance 55% campaign payment',
    recorded_by: financeAdmin._id
  });

  const inv2 = await ClientInvoice.create({
    invoice_number: 'INV-2026-0002',
    client_id: cmpB1.client_id,
    campaign_id: cmpB1._id,
    billing_period_start: cmpB1.start_date,
    billing_period_end: cmpB1.end_date,
    subtotal_amount: 48000,
    tax_percent: 18,
    tax_amount: 8640,
    total_amount: 56640,
    paid_amount: 56640,
    status: 'PAID',
    due_date: cmpB1.end_date,
    notes: 'Fixed package invoice',
    created_by: financeAdmin._id
  });

  await ClientPayment.create({
    receipt_number: 'RCPT-0002',
    client_id: cmpB1.client_id,
    invoice_id: inv2._id,
    amount: 56640,
    payment_method: 'RTGS',
    transaction_reference: 'RTGS-AXIS-9920112',
    received_at: dateDaysAgo(2),
    notes: 'Full package settlement',
    recorded_by: financeAdmin._id
  });

  // Support Tickets & Partner Red-Button Ad Request
  await SupportTicket.create({
    ticket_code: 'TKT-0001',
    ticket_type: 'AD_REQUEST',
    category: 'NEW_AD',
    source: 'PARTNER_RED_BUTTON',
    partner_id: partners[22]._id,
    vehicle_id: vehicles[22]._id,
    assignment_id: asn23[0].id,
    priority: 'HIGH',
    status: 'OPEN',
    subject: 'Partner Ad Request — Babloo Sharma (VH-0023)',
    description: 'Old cover damaged in rain. Partner tapped I WANT AN AD.',
    created_by: partners[22].user_id
  });

  await SupportTicket.create({
    ticket_code: 'TKT-0002',
    ticket_type: 'SUPPORT',
    category: 'GPS_ISSUE',
    source: 'PARTNER_APP',
    partner_id: partners[16]._id,
    vehicle_id: vehicles[16]._id,
    priority: 'MEDIUM',
    status: 'IN_PROGRESS',
    subject: 'Background GPS paused on Xiaomi battery saver',
    description: 'Driver reported GPS not updating after phone lock.',
    call_notes: 'Guided driver on battery unrestricted setting.',
    created_by: partners[16].user_id
  });

  return { seeded: true, message: 'Seeded MongoDB demo dataset successfully' };
}

if (require.main === module) {
  connectDb(env.MONGO_URI)
    .then(() => seedDatabase())
    .then(async (res) => {
      console.log(res.message);
      await closeDb();
    })
    .catch(async (err) => {
      console.error(err);
      await closeDb();
      process.exit(1);
    });
}

module.exports = { seedDatabase };
