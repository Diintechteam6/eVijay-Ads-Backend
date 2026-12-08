const { mongoose, applySchemaOptions } = require('./base');

const adSpaceCatalogSchema = new mongoose.Schema({
  space_code: { type: String, required: true, unique: true },
  vehicle_category: { type: String, enum: ['E_RICKSHAW', 'TAXI_CAB'], required: true },
  name: { type: String, required: true },
  default_advertiser_price_per_day: { type: Number, required: true, min: 0 },
  default_driver_payment_per_day: { type: Number, required: true, min: 0 },
  description: { type: String, default: null },
  is_active: { type: Boolean, default: true }
});
applySchemaOptions(adSpaceCatalogSchema);
adSpaceCatalogSchema.index({ vehicle_category: 1, name: 1 }, { unique: true });

const cityAdPricingSchema = new mongoose.Schema({
  pricing_code: { type: String, required: true, unique: true },
  city: { type: String, required: true },
  city_lower: { type: String, required: true },
  vehicle_category: { type: String, enum: ['E_RICKSHAW', 'TAXI_CAB'], required: true },
  ad_space: { type: String, required: true },
  advertiser_price_per_day: { type: Number, required: true, min: 0 },
  driver_payment_per_day: { type: Number, required: true, min: 0 },
  monthly_discount_pct: { type: Number, default: 0, min: 0, max: 100 },
  quarterly_discount_pct: { type: Number, default: 0, min: 0, max: 100 },
  half_yearly_discount_pct: { type: Number, default: 0, min: 0, max: 100 },
  status: { type: String, enum: ['ACTIVE', 'INACTIVE'], default: 'ACTIVE' },
  updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(cityAdPricingSchema);
cityAdPricingSchema.pre('validate', function () {
  this.city_lower = this.city ? String(this.city).trim().toLowerCase() : '';
});
cityAdPricingSchema.index({ city_lower: 1, vehicle_category: 1, ad_space: 1 }, { unique: true });

module.exports = {
  AdSpaceCatalog: mongoose.model('AdSpaceCatalog', adSpaceCatalogSchema, 'ad_space_catalog'),
  CityAdPricing: mongoose.model('CityAdPricing', cityAdPricingSchema, 'city_ad_pricing')
};
