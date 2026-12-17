const { mongoose, applySchemaOptions } = require('./base');

const partnerSchema = new mongoose.Schema({
  partner_code: { type: String, required: true, unique: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  full_name: { type: String, required: true },
  mobile: { type: String, default: null },
  alternate_mobile: { type: String, default: null },
  city: { type: String, required: true },
  operating_zone: { type: String, default: null },
  driver_photo_url: { type: String, default: null },
  identity_doc_type: { type: String, default: 'AADHAAR' },
  identity_doc_number_encrypted: { type: String, default: null },
  identity_doc_url: { type: String, default: null },
  kyc_status: { type: String, enum: ['PENDING', 'VERIFIED', 'REJECTED'], default: 'PENDING' },
  kyc_notes: { type: String, default: null },
  kyc_verified_at: { type: Date, default: null },
  kyc_verified_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  payout_method: { type: String, enum: ['UPI', 'BANK'], default: 'UPI' },
  upi_id_encrypted: { type: String, default: null },
  bank_account_name_encrypted: { type: String, default: null },
  bank_account_number_encrypted: { type: String, default: null },
  bank_ifsc_encrypted: { type: String, default: null },
  payout_masked: { type: String, default: 'Not configured' },
  approval_status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'], default: 'PENDING' },
  approval_reason: { type: String, default: null },
  approved_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  approved_at: { type: Date, default: null },
  gps_consent_given: { type: Boolean, default: false },
  gps_consent_at: { type: Date, default: null },
  privacy_notice_version: { type: String, default: 'v1.0' }
});
applySchemaOptions(partnerSchema);

const vehicleSchema = new mongoose.Schema({
  vehicle_code: { type: String, required: true, unique: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
  registration_number: { type: String, required: true, unique: true },
  masked_identifier: { type: String, required: true },
  vehicle_category: { type: String, enum: ['E_RICKSHAW', 'TAXI_CAB', 'BIKE'], default: 'E_RICKSHAW' },
  vehicle_model: { type: String, default: 'E-Rickshaw' },
  city: { type: String, required: true },
  operating_zone: { type: String, default: null },
  vehicle_photo_url: { type: String, default: null },
  vehicle_photo_2_url: { type: String, default: null },
  rc_doc_url: { type: String, default: null },
  device_id: { type: String, default: null },
  gps_interval_seconds: { type: Number, default: 30 },
  approval_status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'], default: 'PENDING' },
  status_reason: { type: String, default: null },
  last_gps_lat: { type: Number, default: null },
  last_gps_lng: { type: Number, default: null },
  last_gps_accuracy: { type: Number, default: null },
  last_gps_speed: { type: Number, default: null },
  last_gps_at: { type: Date, default: null },
  physical_cover_status: {
    type: String,
    enum: ['NONE', 'PENDING_VERIFICATION', 'VERIFIED', 'ISSUE_REPORTED'],
    default: 'NONE'
  }
});
applySchemaOptions(vehicleSchema);

const vehicleAdAssignmentSchema = new mongoose.Schema({
  assignment_code: { type: String, required: true, unique: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true },
  campaign_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', required: true },
  creative_id: { type: mongoose.Schema.Types.ObjectId, ref: 'AdCreative', required: true },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true },
  vehicle_category: { type: String, enum: ['E_RICKSHAW', 'TAXI_CAB', 'BIKE'], default: 'E_RICKSHAW' },
  city: { type: String, default: null },
  ad_spaces: { type: [String], default: ['Back Side'] },
  status: { type: String, enum: ['ACTIVE', 'PAUSED', 'STOPPED', 'COMPLETED', 'REPLACED', 'EXPIRED'], default: 'ACTIVE' },
  start_at: { type: Date, required: true },
  planned_end_at: { type: Date, required: true },
  actual_end_at: { type: Date, default: null },
  total_valid_days: { type: Number, default: 0 },
  advertiser_price_per_day: { type: Number, default: 0 },
  total_advertiser_price: { type: Number, default: 0 },
  package_type: { type: String, enum: ['DAILY', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'CUSTOM'], default: 'DAILY' },
  discount_percent: { type: Number, default: 0 },
  space_pricing_snapshot: { type: String, default: null },
  partner_daily_rate: { type: Number, required: true },
  earning_policy: { type: String, enum: ['ACTIVE_DAYS_ONLY', 'PRORATED_HOURS', 'FIXED_TERM'], default: 'ACTIVE_DAYS_ONLY' },
  earning_rule_snapshot: { type: String, required: true },
  special_terms: { type: String, default: null },
  stop_reason: { type: String, default: null },
  physical_verified: { type: Boolean, default: false },
  last_accrued_date: { type: String, default: null },
  assigned_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(vehicleAdAssignmentSchema);
// Critical DB constraint: At most ONE active/paused advertisement assignment per vehicle
vehicleAdAssignmentSchema.index(
  { vehicle_id: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['ACTIVE', 'PAUSED'] } },
    name: 'idx_vehicle_single_active_assignment'
  }
);
vehicleAdAssignmentSchema.index({ client_id: 1, campaign_id: 1 });
vehicleAdAssignmentSchema.index({ partner_id: 1, status: 1 });

const adStatusHistorySchema = new mongoose.Schema({
  assignment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'VehicleAdAssignment', required: true, index: true },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  old_status: { type: String, default: null },
  new_status: { type: String, required: true },
  reason: { type: String, default: null },
  changed_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  changed_by_name: { type: String, default: null },
  changed_at: { type: Date, default: Date.now }
});
applySchemaOptions(adStatusHistorySchema);

const gpsLocationLogSchema = new mongoose.Schema({
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  assignment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'VehicleAdAssignment', default: null },
  latitude: { type: Number, required: true },
  longitude: { type: Number, required: true },
  location: {
    type: { type: String, enum: ['Point'], default: 'Point' },
    coordinates: { type: [Number], default: undefined }
  },
  accuracy: { type: Number, default: 10 },
  speed: { type: Number, default: 0 },
  heading: { type: Number, default: null },
  is_moving: { type: Boolean, default: false },
  area_label: { type: String, default: null },
  device_id: { type: String, default: null },
  recorded_at: { type: Date, required: true },
  received_at: { type: Date, default: Date.now }
});
applySchemaOptions(gpsLocationLogSchema);
gpsLocationLogSchema.pre('validate', function () {
  if (Number.isFinite(this.longitude) && Number.isFinite(this.latitude)) {
    this.location = { type: 'Point', coordinates: [this.longitude, this.latitude] };
  }
});
gpsLocationLogSchema.index({ vehicle_id: 1, recorded_at: -1 });
gpsLocationLogSchema.index({ location: '2dsphere' });

const installationVerificationSchema = new mongoose.Schema({
  assignment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'VehicleAdAssignment', required: true, index: true },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  verification_type: { type: String, enum: ['INSTALLATION', 'REPLACEMENT', 'SPOT_CHECK', 'REMOVAL'], default: 'INSTALLATION' },
  installer_name: { type: String, required: true },
  photo_url: { type: String, default: null },
  geo_lat: { type: Number, default: null },
  geo_lng: { type: Number, default: null },
  notes: { type: String, default: null },
  verified_at: { type: Date, default: Date.now },
  recorded_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(installationVerificationSchema);

const marketplaceListingSchema = new mongoose.Schema({
  listing_code: { type: String, required: true, unique: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
  seller_name: { type: String, required: true },
  seller_mobile: { type: String, required: true },
  vehicle_category: { type: String, enum: ['E_RICKSHAW', 'TAXI_CAB', 'BIKE'], default: 'E_RICKSHAW' },
  brand_model: { type: String, required: true },
  condition: { type: String, enum: ['NEW', 'USED'], default: 'USED' },
  year: { type: String, required: true },
  km_driven: { type: Number, default: 0 },
  price: { type: Number, required: true },
  battery_info: { type: String, default: null },
  range_km: { type: String, default: null },
  ownership: { type: String, default: null },
  city: { type: String, required: true },
  operating_area: { type: String, default: null },
  description: { type: String, default: null },
  photos: { type: [String], default: [] },
  status: { type: String, enum: ['ACTIVE', 'SOLD', 'REMOVED'], default: 'ACTIVE', index: true }
});
applySchemaOptions(marketplaceListingSchema);

module.exports = {
  Partner: mongoose.model('Partner', partnerSchema, 'partners'),
  Vehicle: mongoose.model('Vehicle', vehicleSchema, 'vehicles'),
  VehicleAdAssignment: mongoose.model('VehicleAdAssignment', vehicleAdAssignmentSchema, 'vehicle_ad_assignments'),
  AdStatusHistory: mongoose.model('AdStatusHistory', adStatusHistorySchema, 'ad_status_history'),
  GpsLocationLog: mongoose.model('GpsLocationLog', gpsLocationLogSchema, 'gps_location_logs'),
  InstallationVerification: mongoose.model('InstallationVerification', installationVerificationSchema, 'installation_verifications'),
  MarketplaceListing: mongoose.model('MarketplaceListing', marketplaceListingSchema, 'marketplace_listings')
};
