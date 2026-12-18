const express = require('express');
const mongoose = require('mongoose');
const env = require('./config/env');
const authRoutes = require('./routes/authRoutes');
const adminRoutes = require('./routes/adminRoutes');
const clientRoutes = require('./routes/clientRoutes');
const partnerRoutes = require('./routes/partnerRoutes');
const fileRoutes = require('./routes/fileRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const partsRoutes = require('./routes/partsRoutes');
const { isR2Configured } = require('./utils/r2');
const { CityAdPricing, AdSpaceCatalog, Vehicle, Campaign } = require('./model');
const { notFoundHandler, errorHandler } = require('./middleware/error');

function createApp() {
  const app = express();

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', env.CORS_ORIGIN);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', async (req, res) => {
    const dbState = mongoose.connection.readyState === 1 ? 'connected' : 'disconnected';
    res.json({
      status: 'ok',
      service: 'eVijay Ads API',
      tagline: 'Every Ride, A Moving Advertisement.',
      database: dbState,
      engine: 'MongoDB (Mongoose)',
      storage: isR2Configured() ? 'Cloudflare R2' : 'Local Disk (R2 env pending)',
      timestamp: new Date().toISOString()
    });
  });

  app.get('/api/public/pricing', async (_req, res) => {
    const [cityPricing, adSpaces, approvedVehicles, activeCampaigns] = await Promise.all([
      CityAdPricing.find({ status: 'ACTIVE' })
        .select('city vehicle_category ad_space advertiser_price_per_day')
        .sort({ city: 1 })
        .lean(),
      AdSpaceCatalog.find({ is_active: true })
        .select('vehicle_category name default_advertiser_price_per_day')
        .lean(),
      Vehicle.find({ approval_status: 'APPROVED' })
        .select('city vehicle_category')
        .lean(),
      Campaign.find({ status: 'ACTIVE' })
        .select('city')
        .lean()
    ]);

    const statsMap = new Map();
    for (const v of approvedVehicles) {
      const c = String(v.city || '').trim();
      if (!c) continue;
      const key = c.toLowerCase();
      if (!statsMap.has(key)) {
        statsMap.set(key, { city: c, total_vehicles: 0, e_rickshaws: 0, taxi_cabs: 0, active_campaigns: 0 });
      }
      const entry = statsMap.get(key);
      entry.total_vehicles += 1;
      if (v.vehicle_category === 'TAXI_CAB') entry.taxi_cabs += 1;
      else entry.e_rickshaws += 1;
    }
    for (const camp of activeCampaigns) {
      const c = String(camp.city || '').trim();
      if (!c) continue;
      const key = c.toLowerCase();
      if (!statsMap.has(key)) {
        statsMap.set(key, { city: c, total_vehicles: 0, e_rickshaws: 0, taxi_cabs: 0, active_campaigns: 0 });
      }
      statsMap.get(key).active_campaigns += 1;
    }

    res.json({
      city_pricing: cityPricing,
      ad_spaces: adSpaces,
      city_stats: Array.from(statsMap.values()),
      total_approved_vehicles: approvedVehicles.length,
      credit_per_day_rate: 100
    });
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/client', clientRoutes);
  app.use('/api/partner', partnerRoutes);
  app.use('/api/upload', uploadRoutes);
  app.use('/api/files', fileRoutes);
  app.use('/api/notifications', notificationRoutes);
  app.use('/api/parts', partsRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
