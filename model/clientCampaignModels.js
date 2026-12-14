const { mongoose, applySchemaOptions } = require('./base');

const clientSchema = new mongoose.Schema({
  client_code: { type: String, required: true, unique: true },
  company_name: { type: String, required: true },
  brand_name: { type: String, default: null },
  contact_person: { type: String, required: true },
  mobile: { type: String, default: null },
  email: { type: String, required: true },
  city: { type: String, default: null },
  billing_address: { type: String, default: null },
  gstin: { type: String, default: null },
  logo_url: { type: String, default: null },
  business_category: { type: String, default: 'All Others' },
  wallet_amount: { type: Number, default: 0 },
  credit_balance: { type: Number, default: 0 },
  status: { type: String, enum: ['ACTIVE', 'SUSPENDED', 'INACTIVE'], default: 'ACTIVE' },
  gps_detail_level: { type: String, enum: ['PRECISE', 'AREA_ONLY', 'DISABLED'], default: 'PRECISE' },
  allow_campaign_creation: { type: Boolean, default: false },
  allow_assignment_requests: { type: Boolean, default: true },
  allow_support_requests: { type: Boolean, default: true },
  privacy_agreement_accepted: { type: Boolean, default: true },
  notes: { type: String, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(clientSchema);

const clientUserSchema = new mongoose.Schema({
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  client_role: { type: String, enum: ['CLIENT_OWNER', 'CAMPAIGN_MANAGER', 'VIEWER'], required: true },
  custom_permissions: { type: [String], default: [] },
  status: { type: String, enum: ['ACTIVE', 'SUSPENDED', 'INACTIVE', 'INVITED'], default: 'ACTIVE' }
});
applySchemaOptions(clientUserSchema);

const campaignSchema = new mongoose.Schema({
  campaign_code: { type: String, required: true, unique: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  name: { type: String, required: true },
  objective: { type: String, default: null },
  city: { type: String, required: true },
  target_areas: { type: String, default: null },
  start_date: { type: String, required: true },
  end_date: { type: String, required: true },
  status: { type: String, enum: ['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED'], default: 'DRAFT' },
  target_vehicle_capacity: { type: Number, default: 10 },
  billing_model: { type: String, enum: ['PER_VEHICLE_PER_DAY', 'FIXED_PACKAGE', 'NEGOTIATED'], default: 'PER_VEHICLE_PER_DAY' },
  client_billing_rate: { type: Number, default: 0 },
  campaign_budget: { type: Number, default: 0 },
  default_partner_daily_rate: { type: Number, default: 50 },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(campaignSchema);

const adCreativeSchema = new mongoose.Schema({
  creative_code: { type: String, required: true, unique: true },
  campaign_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', required: true, index: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  title: { type: String, required: true },
  version: { type: String, default: 'v1' },
  artwork_url: { type: String, default: null },
  cover_size: { type: String, default: 'Standard Rear Stepney (12 inch)' },
  material: { type: String, default: 'Weatherproof Vinyl Flex' },
  print_vendor: { type: String, default: null },
  production_batch: { type: String, default: null },
  production_status: { type: String, enum: ['DESIGN', 'PRINTING', 'READY', 'ARCHIVED'], default: 'READY' },
  installation_notes: { type: String, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(adCreativeSchema);

const clientCreditTxSchema = new mongoose.Schema({
  tx_code: { type: String, required: true, unique: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  tx_type: { type: String, enum: ['ADD_AMOUNT', 'CONVERT_TO_CREDIT', 'ADMIN_CREDIT', 'CAMPAIGN_DEBIT'], required: true },
  amount_inr: { type: Number, default: 0 },
  credits: { type: Number, default: 0 },
  conversion_rate: { type: Number, default: 1 },
  payment_method: { type: String, default: 'UPI' },
  reference: { type: String, default: null },
  note: { type: String, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(clientCreditTxSchema);

module.exports = {
  Client: mongoose.model('Client', clientSchema, 'clients'),
  ClientUser: mongoose.model('ClientUser', clientUserSchema, 'client_users'),
  Campaign: mongoose.model('Campaign', campaignSchema, 'campaigns'),
  AdCreative: mongoose.model('AdCreative', adCreativeSchema, 'ad_creatives'),
  ClientCreditTransaction: mongoose.model('ClientCreditTransaction', clientCreditTxSchema, 'client_credit_transactions')
};
