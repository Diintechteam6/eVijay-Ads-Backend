const { mongoose, serialize } = require('./base');
const authModels = require('./authModels');
const clientCampaignModels = require('./clientCampaignModels');
const partnerVehicleModels = require('./partnerVehicleModels');
const financeSupportModels = require('./financeSupportModels');
const pricingModels = require('./pricingModels');
const campaignBroadcastModels = require('./campaignBroadcastModels');

module.exports = {
  mongoose,
  serialize,
  ...authModels,
  ...clientCampaignModels,
  ...partnerVehicleModels,
  ...financeSupportModels,
  ...pricingModels,
  ...campaignBroadcastModels
};
