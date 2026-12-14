const dns = require('node:dns');
const mongoose = require('mongoose');
const env = require('./env');
const {
  RolePermission,
  SystemSetting,
  User,
  VehicleAdAssignment,
  AdSpaceCatalog,
  CityAdPricing,
  WithdrawalRequest,
  Counter
} = require('../model');

const ROLE_DEFINITIONS = [
  {
    role_code: 'SUPER_ADMIN',
    portal: 'ADMIN',
    display_name: 'Super Admin',
    description: 'Full platform access: creates staff, clients, system settings, permissions and financial controls.',
    permissions: [
      'admin:overview',
      'admin:users:manage',
      'admin:settings:manage',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:approve',
      'partners:payout_details',
      'vehicles:read',
      'vehicles:write',
      'assignments:read',
      'assignments:write',
      'installations:write',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write',
      'audit:read'
    ]
  },
  {
    role_code: 'STATE_ADMIN',
    portal: 'ADMIN',
    display_name: 'State Admin',
    description: 'Manages state-level City Admins, Area Managers, clients, partners, vehicles, campaigns, pricing, and finance across an assigned state.',
    permissions: [
      'admin:overview',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:approve',
      'vehicles:read',
      'vehicles:write',
      'assignments:read',
      'assignments:write',
      'installations:write',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write'
    ]
  },
  {
    role_code: 'CITY_ADMIN',
    portal: 'ADMIN',
    display_name: 'City Admin',
    description: 'Manages city-level operations, partners, vehicles, campaigns, city pricing, assignments, GPS tracking and support for an assigned city.',
    permissions: [
      'admin:overview',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:approve',
      'vehicles:read',
      'vehicles:write',
      'assignments:read',
      'assignments:write',
      'installations:write',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write'
    ]
  },
  {
    role_code: 'AREA_MANAGER',
    portal: 'ADMIN',
    display_name: 'Area Manager',
    description: 'Manages area-level fleet onboarding, vehicle verification, ad assignments, GPS monitoring and support for an assigned city/area.',
    permissions: [
      'admin:overview',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:approve',
      'vehicles:read',
      'vehicles:write',
      'assignments:read',
      'assignments:write',
      'installations:write',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write'
    ]
  },
  {
    role_code: 'OPERATIONS_ADMIN',
    portal: 'ADMIN',
    display_name: 'Operations Admin',
    description: 'Manages partner onboarding, vehicle verification, campaign-to-vehicle assignments, ad status and support workflows.',
    permissions: [
      'admin:overview',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:approve',
      'vehicles:read',
      'vehicles:write',
      'assignments:read',
      'assignments:write',
      'installations:write',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write'
    ]
  },
  {
    role_code: 'FINANCE_ADMIN',
    portal: 'ADMIN',
    display_name: 'Finance Admin',
    description: 'Views billing and earnings; records client receipts and partner payouts. Cannot change GPS or campaign assignment.',
    permissions: [
      'admin:overview',
      'clients:read',
      'clients:write',
      'client_users:manage',
      'campaigns:read',
      'campaigns:write',
      'creatives:write',
      'partners:read',
      'partners:payout_details',
      'vehicles:read',
      'assignments:read',
      'finance:read',
      'finance:write'
    ]
  },
  {
    role_code: 'SUPPORT_STAFF',
    portal: 'ADMIN',
    display_name: 'Support Staff',
    description: 'Views assigned support tickets and relevant partner contact details; updates ticket status without financial access.',
    permissions: [
      'admin:overview',
      'partners:read',
      'vehicles:read',
      'gps:read',
      'finance:read',
      'finance:write',
      'support:read',
      'support:write'
    ]
  },
  {
    role_code: 'CLIENT_OWNER',
    portal: 'CLIENT',
    display_name: 'Client Owner',
    description: 'Full access to own client campaigns, assigned vehicles, permitted GPS routes, billing and user view.',
    permissions: [
      'client:home',
      'client:campaigns:read',
      'client:campaigns:write_if_enabled',
      'client:vehicles:read',
      'client:gps:read',
      'client:billing:read',
      'client:reports:download',
      'client:support:write_if_enabled'
    ]
  },
  {
    role_code: 'CAMPAIGN_MANAGER',
    portal: 'CLIENT',
    display_name: 'Campaign Manager',
    description: 'Manages own client campaign monitoring, assigned vehicle tracking, reports and campaign requests.',
    permissions: [
      'client:home',
      'client:campaigns:read',
      'client:campaigns:write_if_enabled',
      'client:vehicles:read',
      'client:gps:read',
      'client:reports:download',
      'client:support:write_if_enabled'
    ]
  },
  {
    role_code: 'VIEWER',
    portal: 'CLIENT',
    display_name: 'Reporting Viewer',
    description: 'Read-only access to own client campaigns, vehicle lists, permitted route history and reports.',
    permissions: [
      'client:home',
      'client:campaigns:read',
      'client:vehicles:read',
      'client:gps:read',
      'client:reports:download'
    ]
  },
  {
    role_code: 'PARTNER',
    portal: 'PARTNER',
    display_name: 'E-Rickshaw Partner',
    description: 'Own vehicle, current/previous ads, ad request button, GPS sharing, own earnings and own support tickets.',
    permissions: [
      'partner:ads:read',
      'partner:ad_request:create',
      'partner:gps:write',
      'partner:earnings:read',
      'partner:support:write',
      'partner:profile:manage'
    ]
  }
];

let connectedUri = null;
let initialized = false;

async function ensureRolesAndSettings() {
  for (const r of ROLE_DEFINITIONS) {
    await RolePermission.findOneAndUpdate(
      { role_code: r.role_code },
      {
        $set: {
          portal: r.portal,
          display_name: r.display_name,
          permissions: r.permissions,
          description: r.description
        }
      },
      { upsert: true, returnDocument: 'after' }
    );
  }

  const defaultSettings = [
    ['support_phone', env.SUPPORT_PHONE],
    ['gps_stale_minutes', String(env.GPS_STALE_MINUTES)],
    ['gps_unavailable_minutes', String(env.GPS_UNAVAILABLE_MINUTES)],
    ['gps_gap_minutes', String(env.GPS_GAP_MINUTES)],
    ['gps_default_interval_seconds', '30'],
    ['gps_retention_days', String(env.GPS_RETENTION_DAYS)],
    ['privacy_notice_text', 'eVijay Ads collects vehicle GPS coordinates only during active partner consent to verify campaign coverage and generate permitted advertiser route reports. Personal bank and identity documents are encrypted and never shared with advertisers.']
  ];

  for (const [key, value] of defaultSettings) {
    await SystemSetting.updateOne(
      { key },
      { $setOnInsert: { key, value } },
      { upsert: true }
    );
  }

  const defaultSpaces = [
    { space_code: 'ER_BACK_SIDE', vehicle_category: 'E_RICKSHAW', name: 'Back Side', default_advertiser_price_per_day: 50, default_driver_payment_per_day: 20, description: 'Rear stepney / back panel advertisement space' },
    { space_code: 'ER_LEFT_SIDE', vehicle_category: 'E_RICKSHAW', name: 'Left Side', default_advertiser_price_per_day: 50, default_driver_payment_per_day: 20, description: 'Left exterior panel space' },
    { space_code: 'ER_RIGHT_SIDE', vehicle_category: 'E_RICKSHAW', name: 'Right Side', default_advertiser_price_per_day: 50, default_driver_payment_per_day: 20, description: 'Right exterior panel space' },
    { space_code: 'ER_MIDDLE_SPACE', vehicle_category: 'E_RICKSHAW', name: 'Middle Space', default_advertiser_price_per_day: 50, default_driver_payment_per_day: 20, description: 'Interior / middle passenger partition space' },
    { space_code: 'TX_ROOF_CARRIER', vehicle_category: 'TAXI_CAB', name: 'Roof / Luggage Carrier', default_advertiser_price_per_day: 200, default_driver_payment_per_day: 80, description: 'Rooftop / luggage carrier display board' },
    { space_code: 'TX_REAR_VIEW_MIRROR', vehicle_category: 'TAXI_CAB', name: 'Rear View Mirror', default_advertiser_price_per_day: 300, default_driver_payment_per_day: 120, description: 'Interior rear view mirror branding tag/screen' }
  ];

  for (const sp of defaultSpaces) {
    await AdSpaceCatalog.updateOne(
      { space_code: sp.space_code },
      { $setOnInsert: { ...sp, is_active: true } },
      { upsert: true }
    );
  }

  // Seed default city-wise pricing for key cities only if city_ad_pricing is empty
  const existingPricingCount = await CityAdPricing.countDocuments();
  if (existingPricingCount === 0) {
    const defaultCities = ['Muzaffarpur', 'Lucknow', 'Kanpur', 'Delhi', 'Gurugram', 'Varanasi', 'Muzaffarnagar'];
    let seq = 0;
    const rows = [];
    for (const city of defaultCities) {
      for (const sp of defaultSpaces) {
        seq += 1;
        rows.push({
          pricing_code: `PRC-${String(seq).padStart(4, '0')}`,
          city,
          city_lower: city.toLowerCase(),
          vehicle_category: sp.vehicle_category,
          ad_space: sp.name,
          advertiser_price_per_day: sp.default_advertiser_price_per_day,
          driver_payment_per_day: sp.default_driver_payment_per_day,
          monthly_discount_pct: 5,
          quarterly_discount_pct: 10,
          half_yearly_discount_pct: 15,
          status: 'ACTIVE'
        });
      }
    }
    await CityAdPricing.insertMany(rows);
    await Counter.findByIdAndUpdate('city_ad_pricing', { $max: { seq } }, { upsert: true });
  }
}

function normalizeMongoUri(rawUri) {
  try {
    const u = new URL(rawUri);
    if (!u.pathname || u.pathname === '/') {
      u.pathname = '/evijay_ads';
    }
    return u.toString();
  } catch {
    return rawUri;
  }
}

async function connectDb(customUri) {
  const uri = normalizeMongoUri(customUri || env.MONGO_URI);
  if (mongoose.connection.readyState === 1 && connectedUri === uri && initialized) {
    return mongoose.connection;
  }

  if (uri.startsWith('mongodb+srv://')) {
    const servers = dns.getServers();
    if (servers.length === 0 || servers.every((s) => s === '127.0.0.1' || s === '::1')) {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
    }
  }

  if (mongoose.connection.readyState !== 0 && connectedUri !== uri) {
    await mongoose.disconnect();
    initialized = false;
  }

  if (mongoose.connection.readyState === 0) {
    await mongoose.connect(uri);
    connectedUri = uri;
  }

  if (!initialized) {
    await Promise.all([
      User.init(),
      VehicleAdAssignment.init(),
      AdSpaceCatalog.init(),
      CityAdPricing.init(),
      WithdrawalRequest.init()
    ]);
    await ensureRolesAndSettings();
    initialized = true;
  }

  return mongoose.connection;
}

async function closeDb() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
    connectedUri = null;
    initialized = false;
  }
}

async function withTransaction(fn) {
  const topoType = mongoose.connection.client?.topology?.description?.type;
  const supportsTransactions = topoType === 'ReplicaSetWithPrimary' || topoType === 'Sharded';

  if (!supportsTransactions) {
    return await fn(null);
  }

  const session = await mongoose.startSession();
  try {
    let result;
    try {
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        err?.code === 20 ||
        err?.originalError?.code === 20 ||
        msg.includes('Transaction numbers are only allowed on a replica set') ||
        msg.includes('does not support retryable writes')
      ) {
        return await fn(null);
      }
      throw err;
    }
  } finally {
    await session.endSession();
  }
}

module.exports = {
  connectDb,
  closeDb,
  withTransaction,
  ensureRolesAndSettings,
  ROLE_DEFINITIONS
};
