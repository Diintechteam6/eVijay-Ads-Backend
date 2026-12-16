const { mongoose, applySchemaOptions } = require('./base');

const campaignBroadcastAcceptanceSchema = new mongoose.Schema({
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  partner_code: { type: String, required: true },
  partner_name: { type: String, required: true },
  partner_mobile: { type: String, default: null },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
  vehicle_code: { type: String, default: null },
  registration_number: { type: String, default: null },
  accepted_at: { type: Date, default: Date.now },
  schedule_sent_at: { type: Date, default: null },
  install_date_time: { type: String, default: null },
  install_location: { type: String, default: null },
  install_notes: { type: String, default: null }
}, { _id: true });

const campaignBroadcastSchema = new mongoose.Schema({
  broadcast_code: { type: String, required: true, unique: true },
  ticket_code: { type: String, default: null },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  campaign_title: { type: String, required: true },
  city: { type: String, required: true, index: true },
  ad_locations: { type: [String], default: [] },
  vehicles_needed: { type: Number, required: true, min: 1 },
  duration_days: { type: Number, required: true, min: 1 },
  total_paid_credits: { type: Number, required: true, min: 0 },
  partner_daily_rate: { type: Number, default: 75 },
  status: {
    type: String,
    enum: ['PENDING_BROADCAST', 'BROADCASTED', 'FILLED', 'SCHEDULED', 'CLOSED'],
    default: 'PENDING_BROADCAST',
    index: true
  },
  broadcasted_at: { type: Date, default: null },
  broadcasted_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  acceptances: { type: [campaignBroadcastAcceptanceSchema], default: [] },
  rejected_partner_ids: { type: [mongoose.Schema.Types.ObjectId], default: [] },
  install_date_time: { type: String, default: null },
  install_location: { type: String, default: null },
  install_notes: { type: String, default: null },
  scheduled_at: { type: Date, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});

applySchemaOptions(campaignBroadcastSchema);

module.exports = {
  CampaignBroadcast: mongoose.model('CampaignBroadcast', campaignBroadcastSchema, 'campaign_broadcasts')
};
