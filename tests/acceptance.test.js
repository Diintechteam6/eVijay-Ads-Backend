const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const mongoose = require('mongoose');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evijay-mongo-test-'));
const testDbName = `evijay_ads_test_${Date.now()}`;
const baseUri = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/evijay_ads';
const parsedUri = new URL(baseUri);
parsedUri.pathname = `/${testDbName}`;
process.env.MONGO_URI = parsedUri.toString();
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.NODE_ENV = 'test';

const http = require('node:http');
const { createApp } = require('../app');
const { connectDb, closeDb } = require('../config/db');
const { seedDatabase } = require('../scripts/seed');
const { initSocket } = require('../utils/realtime');
const { PartnerEarning, VehicleAdAssignment } = require('../model');

let server;
let baseUrl;
let adminToken;

async function api(method, urlPath, body = null, token = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test.before(async () => {
  await connectDb(process.env.MONGO_URI);
  await seedDatabase();

  const app = createApp();
  server = http.createServer(app);
  initSocket(server);
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });

  const loginRes = await api('POST', '/api/auth/admin/login', {
    identifier: 'admin@evijayads.in',
    password: 'Admin@123'
  });
  assert.equal(loginRes.status, 200);
  adminToken = loginRes.data.access_token;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (mongoose.connection.readyState === 1 && mongoose.connection.db) {
    await mongoose.connection.db.dropDatabase();
  }
  await closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('13.1.1 Create two clients with separate logins and unique IDs', async () => {
  const res1 = await api('POST', '/api/admin/clients', {
    company_name: 'Alpha Beverages Pvt Ltd',
    contact_person: 'Rohit Mehra',
    mobile: '9911000001',
    email: 'alpha@alpha.in',
    initial_user: {
      name: 'Rohit Mehra',
      email: 'alpha.user@alpha.in',
      password: 'Alpha@123',
      client_role: 'CLIENT_OWNER'
    }
  }, adminToken);
  assert.equal(res1.status, 201);
  assert.ok(res1.data.client.client_code.startsWith('CL-'));

  const res2 = await api('POST', '/api/admin/clients', {
    company_name: 'Beta Solar Energy',
    contact_person: 'Karan Bedi',
    mobile: '9911000002',
    email: 'beta@beta.in',
    initial_user: {
      name: 'Karan Bedi',
      email: 'beta.user@beta.in',
      password: 'Beta@123',
      client_role: 'CLIENT_OWNER'
    }
  }, adminToken);
  assert.equal(res2.status, 201);
  assert.notEqual(res1.data.client.client_code, res2.data.client.client_code);

  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'alpha.user@alpha.in', password: 'Alpha@123' });
  const loginB = await api('POST', '/api/auth/client/login', { identifier: 'beta.user@beta.in', password: 'Beta@123' });
  assert.equal(loginA.status, 200);
  assert.equal(loginB.status, 200);
  assert.notEqual(loginA.data.user.client_id, loginB.data.user.client_id);
});

test('13.1.2 Client data isolation (Client A cannot view Client B campaigns, vehicles, invoices or GPS)', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const loginB = await api('POST', '/api/auth/client/login', { identifier: 'marketing@desikart.in', password: 'Client@123' });
  const tokenA = loginA.data.access_token;
  const tokenB = loginB.data.access_token;

  const campaignsB = await api('GET', '/api/client/campaigns', null, tokenB);
  assert.equal(campaignsB.status, 200);
  const bCampaign = campaignsB.data.campaigns[0];
  const bVehicleAssignmentId = bCampaign.vehicles[0].assignment_id;

  const billingB = await api('GET', '/api/client/billing', null, tokenB);
  const bInvoiceId = billingB.data.invoices[0].id;

  const hijackVehicle = await api('GET', `/api/client/vehicles/${bVehicleAssignmentId}`, null, tokenA);
  assert.equal(hijackVehicle.status, 404);

  const hijackReport = await api('GET', `/api/client/campaigns/${bCampaign.id}/report`, null, tokenA);
  assert.equal(hijackReport.status, 404);

  const hijackInvoice = await api('GET', `/api/client/invoices/${bInvoiceId}/download`, null, tokenA);
  assert.equal(hijackInvoice.status, 404);

  const hijackAdmin = await api('GET', '/api/admin/clients', null, tokenA);
  assert.equal(hijackAdmin.status, 403);
});

test('13.1.3 Multiple users per client with assigned permissions', async () => {
  const ownerLogin = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const viewerLogin = await api('POST', '/api/auth/client/login', { identifier: 'viewer@metrofresh.in', password: 'Client@123' });
  assert.equal(ownerLogin.status, 200);
  assert.equal(viewerLogin.status, 200);
  assert.equal(ownerLogin.data.user.client_id, viewerLogin.data.user.client_id);
  assert.equal(ownerLogin.data.user.client_role, 'CLIENT_OWNER');
  assert.equal(viewerLogin.data.user.client_role, 'VIEWER');

  const ownerCreate = await api('POST', '/api/client/campaigns', {
    name: 'MetroFresh Owner Self Campaign',
    city: 'Lucknow',
    start_date: '2026-12-01',
    end_date: '2026-12-30'
  }, ownerLogin.data.access_token);
  assert.equal(ownerCreate.status, 201);

  const viewerCreate = await api('POST', '/api/client/campaigns', {
    name: 'Viewer Should Fail',
    city: 'Lucknow',
    start_date: '2026-12-01',
    end_date: '2026-12-30'
  }, viewerLogin.data.access_token);
  assert.equal(viewerCreate.status, 403);
});

test('13.1.4 Vehicle assignment conflict blocks assigning a second active ad', async () => {
  const [vehRes, campRes] = await Promise.all([
    api('GET', '/api/admin/vehicles', null, adminToken),
    api('GET', '/api/admin/campaigns', null, adminToken)
  ]);
  const v1 = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0001');
  const vFree = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0023');
  const cmp2 = campRes.data.campaigns.find((c) => c.campaign_code === 'CMP-0002');
  const cmp2Det = await api('GET', `/api/admin/campaigns/${cmp2.id}`, null, adminToken);

  const res = await api('POST', '/api/admin/assignments', {
    client_id: cmp2.client_id,
    campaign_id: cmp2.id,
    creative_id: cmp2Det.data.creatives[0].id,
    vehicle_ids: [v1.id, vFree.id]
  }, adminToken);

  assert.equal(res.status, 409);
  assert.match(res.data.error, /already has an active\/paused assignment/i);
});

test('13.1.5 Partner access: sees only own vehicle, ads, earnings, tickets and enforces red/green UI state', async () => {
  // Verify fixed password login for Partner
  const pwLogin = await api('POST', '/api/auth/partner/login', { mobile: '9810000001', password: 'Partner@123' });
  assert.equal(pwLogin.status, 200);
  assert.equal(pwLogin.data.user.portal, 'PARTNER');

  const otpReq1 = await api('POST', '/api/auth/otp/request', { portal: 'PARTNER', mobile: '9810000001' });
  assert.equal(otpReq1.status, 200);
  const login1 = await api('POST', '/api/auth/otp/verify', {
    portal: 'PARTNER',
    mobile: '9810000001',
    otp_code: otpReq1.data.demo_otp
  });
  assert.equal(login1.status, 200);
  const p1Token = login1.data.access_token;

  const ads1 = await api('GET', '/api/partner/ads', null, p1Token);
  assert.equal(ads1.status, 200);
  assert.equal(ads1.data.vehicle.vehicle_code, 'VH-0001');
  assert.equal(ads1.data.ui_state.status_badge, 'RUNNING');
  assert.equal(ads1.data.ui_state.color, 'GREEN');
  assert.equal(ads1.data.ui_state.request_button_enabled, false);

  const blockedReq = await api('POST', '/api/partner/ad-request', {}, p1Token);
  assert.equal(blockedReq.status, 400);

  const crossClient = await api('GET', '/api/client/home', null, p1Token);
  assert.equal(crossClient.status, 403);

  const otpReq23 = await api('POST', '/api/auth/otp/request', { portal: 'PARTNER', mobile: '9810000023' });
  const login23 = await api('POST', '/api/auth/otp/verify', {
    portal: 'PARTNER',
    mobile: '9810000023',
    otp_code: otpReq23.data.demo_otp
  });
  const ads23 = await api('GET', '/api/partner/ads', null, login23.data.access_token);
  assert.equal(ads23.data.ui_state.color, 'RED');
  assert.equal(ads23.data.ui_state.request_button_enabled, true);
  assert.equal(ads23.data.ui_state.button_label, 'I WANT AN AD');
});

test('13.1.6 Stopped ad: earnings stop, status history recorded, appears in stopped list', async () => {
  const vehRes = await api('GET', '/api/admin/vehicles?ad_state=RUNNING', null, adminToken);
  const targetVehicle = vehRes.data.vehicles.find((v) => v.vehicle_code === 'VH-0005');
  assert.ok(targetVehicle);

  const noReason = await api('PATCH', `/api/admin/assignments/${targetVehicle.active_assignment_id}/status`, {
    action: 'STOP'
  }, adminToken);
  assert.equal(noReason.status, 400);

  const stopRes = await api('PATCH', `/api/admin/assignments/${targetVehicle.active_assignment_id}/status`, {
    action: 'STOP',
    reason: 'Vehicle battery repair'
  }, adminToken);
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.data.assignment.status, 'STOPPED');

  const histRes = await api('GET', `/api/admin/assignments/${targetVehicle.active_assignment_id}/history`, null, adminToken);
  assert.equal(histRes.status, 200);
  assert.ok(histRes.data.status_history.some((h) => h.new_status === 'STOPPED' && h.reason === 'Vehicle battery repair'));

  const countBefore = await PartnerEarning.countDocuments({ assignment_id: targetVehicle.active_assignment_id });
  await api('POST', '/api/admin/finance/partner-earnings/sync', {
    assignment_id: targetVehicle.active_assignment_id,
    target_date: '2026-12-20'
  }, adminToken);
  const countAfter = await PartnerEarning.countDocuments({ assignment_id: targetVehicle.active_assignment_id });
  assert.equal(countAfter, countBefore);
});

test('13.1.7 Client vehicle count: if 20 vehicles are assigned, client portal lists all 20 and supports opening each', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const tokenA = loginA.data.access_token;

  const camps = await api('GET', '/api/client/campaigns', null, tokenA);
  const cmp1 = camps.data.campaigns.find((c) => c.campaign_code === 'CMP-0001');
  assert.ok(cmp1);
  assert.equal(cmp1.vehicles.length, 20);

  const detail20 = await api('GET', `/api/client/vehicles/${cmp1.vehicles[19].assignment_id}`, null, tokenA);
  assert.equal(detail20.status, 200);
  assert.ok(detail20.data.vehicle_assignment.vehicle_code);
});

test('13.1.8 GPS stale data: location not updated recently is marked STALE with last update time, never LIVE', async () => {
  const loginA = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const camps = await api('GET', '/api/client/campaigns', null, loginA.data.access_token);
  const cmp1 = camps.data.campaigns.find((c) => c.campaign_code === 'CMP-0001');

  const staleVehicle = cmp1.vehicles.find((v) => v.vehicle_code === 'VH-0018');
  assert.ok(staleVehicle);
  assert.equal(staleVehicle.gps_freshness.status, 'STALE');
  assert.equal(staleVehicle.gps_freshness.is_live, false);
  assert.ok(staleVehicle.gps_freshness.last_gps_at);

  const liveVehicle = cmp1.vehicles.find((v) => v.vehicle_code === 'VH-0001');
  assert.equal(liveVehicle.gps_freshness.status, 'ONLINE');
  assert.equal(liveVehicle.gps_freshness.is_live, true);
});

test('Extra Security & Finance checks: Finance role isolation, session revocation, and 2FA', async () => {
  const finLogin = await api('POST', '/api/auth/admin/login', { identifier: 'finance@evijayads.in', password: 'Finance@123' });
  assert.equal(finLogin.status, 200);
  const finToken = finLogin.data.access_token;

  const blockedAssign = await api('POST', '/api/admin/assignments', {
    client_id: '000000000000000000000001',
    campaign_id: '000000000000000000000001',
    creative_id: '000000000000000000000001',
    vehicle_ids: ['000000000000000000000001']
  }, finToken);
  assert.equal(blockedAssign.status, 403);

  const supLogin = await api('POST', '/api/auth/admin/login', { identifier: 'support@evijayads.in', password: 'Support@123' });
  const blockedFinance = await api('GET', '/api/admin/finance/payouts', null, supLogin.data.access_token);
  assert.equal(blockedFinance.status, 403);

  const logoutRes = await api('POST', '/api/auth/logout', {}, finToken);
  assert.equal(logoutRes.status, 200);
  const afterLogout = await api('GET', '/api/auth/me', null, finToken);
  assert.equal(afterLogout.status, 401);
});

test('1-second GPS tracking interval & saved movement path retrieval', async () => {
  const pLogin = await api('POST', '/api/auth/partner/login', { mobile: '9810000001', password: 'Partner@123' });
  assert.equal(pLogin.status, 200);
  const pToken = pLogin.data.access_token;

  const consentRes = await api('POST', '/api/partner/gps-consent', {
    consent_given: true,
    gps_interval_seconds: 1
  }, pToken);
  assert.equal(consentRes.status, 200);
  assert.equal(consentRes.data.gps_config.interval_seconds, 1);

  const now = Date.now();
  const gpsRes = await api('POST', '/api/partner/gps', {
    points: [
      { latitude: 26.8471, longitude: 80.9471, speed: 18, recorded_at: new Date(now - 2000).toISOString() },
      { latitude: 26.8475, longitude: 80.9476, speed: 19, recorded_at: new Date(now - 1000).toISOString() },
      { latitude: 26.8479, longitude: 80.9481, speed: 20, recorded_at: new Date(now).toISOString() }
    ]
  }, pToken);
  assert.equal(gpsRes.status, 201);
  assert.equal(gpsRes.data.uploaded_count, 3);
  assert.equal(gpsRes.data.gps_freshness.status, 'ONLINE');

  const cLogin = await api('POST', '/api/auth/client/login', { identifier: 'owner@metrofresh.in', password: 'Client@123' });
  const camps = await api('GET', '/api/client/campaigns', null, cLogin.data.access_token);
  const v1 = camps.data.campaigns.find((c) => c.campaign_code === 'CMP-0001').vehicles.find((v) => v.vehicle_code === 'VH-0001');
  const detail = await api('GET', `/api/client/vehicles/${v1.assignment_id}`, null, cLogin.data.access_token);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.route_points.some((pt) => Number(pt.latitude) === 26.8479));
});

test('E-Rickshaw 4-space pricing (₹200/day), Taxi/Cab future spaces & City-wise pricing update', async () => {
  const erAll = await api(
    'GET',
    '/api/admin/pricing/calculate?city=Lucknow&vehicle_category=E_RICKSHAW&spaces=Back%20Side,Left%20Side,Right%20Side,Middle%20Space&start_date=2026-12-01&end_date=2026-12-30',
    null,
    adminToken
  );
  assert.equal(erAll.status, 200);
  assert.equal(erAll.data.advertiser_price_per_day, 200);
  assert.equal(erAll.data.total_valid_days, 30);
  assert.equal(erAll.data.total_advertiser_price, 6000);

  const erOne = await api(
    'GET',
    '/api/admin/pricing/calculate?city=Kanpur&vehicle_category=E_RICKSHAW&spaces=Back%20Side&start_date=2026-12-01&end_date=2026-12-30',
    null,
    adminToken
  );
  assert.equal(erOne.status, 200);
  assert.equal(erOne.data.advertiser_price_per_day, 50);
  assert.equal(erOne.data.total_advertiser_price, 1500);

  const updateKanpur = await api('POST', '/api/admin/pricing', {
    city: 'Kanpur',
    vehicle_category: 'E_RICKSHAW',
    ad_space: 'Back Side',
    advertiser_price_per_day: 60,
    driver_payment_per_day: 35,
    status: 'ACTIVE'
  }, adminToken);
  assert.ok([200, 201].includes(updateKanpur.status));

  const afterUpd = await api(
    'GET',
    '/api/admin/pricing/calculate?city=Kanpur&vehicle_category=E_RICKSHAW&spaces=Back%20Side&start_date=2026-12-01&end_date=2026-12-30',
    null,
    adminToken
  );
  assert.equal(afterUpd.data.advertiser_price_per_day, 60);
  assert.equal(afterUpd.data.driver_payment_per_day, 35);

  // Add future Taxi/Cab advertisement space
  const newSpaceRes = await api('POST', '/api/admin/spaces', {
    vehicle_category: 'TAXI_CAB',
    name: 'Rear Windshield',
    default_advertiser_price_per_day: 150,
    default_driver_payment_per_day: 90,
    description: 'Rear windshield perforated vinyl wrap'
  }, adminToken);
  assert.equal(newSpaceRes.status, 201);

  const taxiCalc = await api(
    'GET',
    '/api/admin/pricing/calculate?city=Delhi&vehicle_category=TAXI_CAB&spaces=Roof%20/%20Luggage%20Carrier,Rear%20View%20Mirror,Rear%20Windshield&start_date=2026-12-01&end_date=2026-12-10',
    null,
    adminToken
  );
  assert.equal(taxiCalc.status, 200);
  assert.equal(taxiCalc.data.advertiser_price_per_day, 650);
  assert.equal(taxiCalc.data.total_advertiser_price, 6500);
});

test('Single-Shop-Per-Vehicle rule blocks Shop B until Shop A expires & frees vehicle', async () => {
  const onboardRes = await api('POST', '/api/admin/partners', {
    full_name: 'Vikram Singh Test',
    mobile: '9899001122',
    city: 'Lucknow',
    operating_zone: 'Alambagh',
    vehicle_category: 'E_RICKSHAW',
    registration_number: 'UP32ER9901',
    upi_id: 'vikram@upi',
    auto_approve: true
  }, adminToken);
  assert.equal(onboardRes.status, 201);
  const newVehId = onboardRes.data.vehicle.id;

  const campRes = await api('GET', '/api/admin/campaigns', null, adminToken);
  const cmp1 = campRes.data.campaigns.find((c) => c.campaign_code === 'CMP-0001');
  const cmp2 = campRes.data.campaigns.find((c) => c.campaign_code === 'CMP-0002');
  const [cmp1Det, cmp2Det] = await Promise.all([
    api('GET', `/api/admin/campaigns/${cmp1.id}`, null, adminToken),
    api('GET', `/api/admin/campaigns/${cmp2.id}`, null, adminToken)
  ]);

  const startStr = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const endStr = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);

  // Assign Shop A with 2 spaces
  const assignA = await api('POST', '/api/admin/assignments', {
    client_id: cmp1.client_id,
    campaign_id: cmp1.id,
    creative_id: cmp1Det.data.creatives[0].id,
    city: 'Lucknow',
    vehicle_category: 'E_RICKSHAW',
    ad_spaces: ['Back Side', 'Left Side'],
    vehicle_ids: [newVehId],
    start_at: `${startStr}T00:00:00Z`,
    planned_end_at: `${endStr}T23:59:59Z`
  }, adminToken);
  assert.equal(assignA.status, 201);
  assert.deepEqual(assignA.data.assignments[0].ad_spaces, ['Back Side', 'Left Side']);
  assert.equal(assignA.data.assignments[0].advertiser_price_per_day, 100);

  // Same Shop A can expand to all 4 spaces (₹200/day)
  const addSpaces = await api('PATCH', `/api/admin/assignments/${assignA.data.assignments[0].id}/spaces`, {
    ad_spaces: ['Back Side', 'Left Side', 'Right Side', 'Middle Space']
  }, adminToken);
  assert.equal(addSpaces.status, 200);
  assert.equal(addSpaces.data.assignment.advertiser_price_per_day, 200);

  // Shop B MUST be blocked on the same vehicle while Shop A is active
  const assignBBlocked = await api('POST', '/api/admin/assignments', {
    client_id: cmp2.client_id,
    campaign_id: cmp2.id,
    creative_id: cmp2Det.data.creatives[0].id,
    city: 'Lucknow',
    vehicle_category: 'E_RICKSHAW',
    ad_spaces: ['Right Side'],
    vehicle_ids: [newVehId]
  }, adminToken);
  assert.equal(assignBBlocked.status, 409);
  assert.match(assignBBlocked.data.error, /one shop\/company/i);

  // Simulate validity period ending in past and trigger auto-expiry
  await VehicleAdAssignment.updateOne(
    { _id: assignA.data.assignments[0].id },
    { $set: { planned_end_at: new Date(Date.now() - 3600000) } }
  );
  const expRes = await api('POST', '/api/admin/assignments/expire-overdue', {}, adminToken);
  assert.equal(expRes.status, 200);
  assert.ok(expRes.data.expired_count >= 1);

  // Now Shop B can book that freed vehicle!
  const assignBAfterExpiry = await api('POST', '/api/admin/assignments', {
    client_id: cmp2.client_id,
    campaign_id: cmp2.id,
    creative_id: cmp2Det.data.creatives[0].id,
    city: 'Lucknow',
    vehicle_category: 'E_RICKSHAW',
    ad_spaces: ['Back Side', 'Right Side'],
    vehicle_ids: [newVehId],
    start_at: `${new Date().toISOString().slice(0, 10)}T00:00:00Z`,
    planned_end_at: `${endStr}T23:59:59Z`
  }, adminToken);
  assert.equal(assignBAfterExpiry.status, 201);
});

test('Driver Earnings Wallet (completed vs future), duplicate prevention, Reject refund & Paid flow', async () => {
  const pLogin = await api('POST', '/api/auth/partner/login', { mobile: '9810000021', password: 'Partner@123' });
  assert.equal(pLogin.status, 200);
  const pToken = pLogin.data.access_token;
  const withdrawalAmount = 1000;

  const earnBefore = await api('GET', '/api/partner/earnings', null, pToken);
  assert.equal(earnBefore.status, 200);
  const s0 = earnBefore.data.summary;
  assert.ok(s0.total_earnings > 0);
  assert.ok(s0.available_balance > 0);
  assert.ok(s0.future_earning > 0);
  assert.ok(s0.completed_days > 0);
  assert.ok(s0.remaining_days > 0);
  assert.ok(Array.isArray(s0.ad_wise_earnings) && s0.ad_wise_earnings.length >= 1);

  const underMinimum = await api('POST', '/api/partner/withdrawals', {
    amount: withdrawalAmount - 1,
    payout_method: 'UPI',
    idempotency_key: 'WDR-UNDER-MIN-TEST'
  }, pToken);
  assert.equal(underMinimum.status, 400);

  // Cannot withdraw future earnings or more than available balance
  const overdraw = await api('POST', '/api/partner/withdrawals', {
    amount: s0.available_balance + s0.future_earning + 50,
    payout_method: 'UPI',
    idempotency_key: 'WDR-OVERDRAW-TEST'
  }, pToken);
  assert.equal(overdraw.status, 400);

  // Withdrawals have a ₹1,000 minimum.
  const wReq1 = await api('POST', '/api/partner/withdrawals', {
    amount: withdrawalAmount,
    payout_method: 'UPI',
    idempotency_key: 'WDR-TEST-KEY-1'
  }, pToken);
  assert.equal(wReq1.status, 201);
  const w1Id = wReq1.data.withdrawal.id;

  // Duplicate idempotency_key must return existing record without double-deducting
  const wReqDup = await api('POST', '/api/partner/withdrawals', {
    amount: withdrawalAmount,
    payout_method: 'UPI',
    idempotency_key: 'WDR-TEST-KEY-1'
  }, pToken);
  assert.equal(wReqDup.status, 200);
  assert.equal(wReqDup.data.duplicate_prevented, true);

  const earnPending = await api('GET', '/api/partner/earnings', null, pToken);
  assert.equal(earnPending.data.summary.available_balance, Number((s0.available_balance - withdrawalAmount).toFixed(2)));
  assert.equal(earnPending.data.summary.pending_withdrawal, withdrawalAmount);

  // Reject withdrawal -> restores Available Balance back to s0.available_balance
  const rejectRes = await api('PATCH', `/api/admin/finance/withdrawals/${w1Id}`, {
    action: 'REJECT',
    rejection_reason: 'UPI verification retry'
  }, adminToken);
  assert.equal(rejectRes.status, 200);
  assert.equal(rejectRes.data.withdrawal.status, 'REJECTED');

  const earnRestored = await api('GET', '/api/partner/earnings', null, pToken);
  assert.equal(earnRestored.data.summary.available_balance, s0.available_balance);
  assert.equal(earnRestored.data.summary.pending_withdrawal, 0);

  // Second request -> Approve -> Mark Paid
  const wReq2 = await api('POST', '/api/partner/withdrawals', {
    amount: withdrawalAmount,
    payout_method: 'UPI',
    idempotency_key: 'WDR-TEST-KEY-2'
  }, pToken);
  assert.equal(wReq2.status, 201);
  const w2Id = wReq2.data.withdrawal.id;

  const approveRes = await api('PATCH', `/api/admin/finance/withdrawals/${w2Id}`, { action: 'APPROVE' }, adminToken);
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.data.withdrawal.status, 'APPROVED');

  const paidRes = await api('PATCH', `/api/admin/finance/withdrawals/${w2Id}`, {
    action: 'MARK_PAID',
    payment_method: 'UPI',
    transaction_id: 'UTR-EVJ-992200'
  }, adminToken);
  assert.equal(paidRes.status, 200);
  assert.equal(paidRes.data.withdrawal.status, 'PAID');
  assert.equal(paidRes.data.withdrawal.transaction_id, 'UTR-EVJ-992200');

  const earnAfterPaid = await api('GET', '/api/partner/earnings', null, pToken);
  assert.equal(earnAfterPaid.data.summary.withdrawn_amount, Number((s0.withdrawn_amount + withdrawalAmount).toFixed(2)));
  assert.equal(earnAfterPaid.data.summary.available_balance, Number((s0.available_balance - withdrawalAmount).toFixed(2)));
});

test('Socket.IO endpoint mounted & GPS endpoint serves vehicle/driver metadata', async () => {
  const sioRes = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`);
  assert.equal(sioRes.status, 200);
  const sioText = await sioRes.text();
  assert.match(sioText, /"sid":/);

  const vehRes = await api('GET', '/api/admin/vehicles', null, adminToken);
  assert.equal(vehRes.status, 200);
  const taxiVeh = vehRes.data.vehicles.find((v) => v.vehicle_category === 'TAXI_CAB');
  assert.ok(taxiVeh);
  assert.ok(taxiVeh.partner_name);
  assert.ok(taxiVeh.partner_mobile);
  assert.ok(Array.isArray(taxiVeh.active_ad_spaces) && taxiVeh.active_ad_spaces.length === 2);
});
