const http = require('http');
const env = require('./config/env');
const { connectDb } = require('./config/db');
const { createApp } = require('./app');
const { seedDatabase } = require('./scripts/seed');
const { initSocket } = require('./utils/realtime');
const { expireOverdueAssignments } = require('./services/assignmentService');

async function startServer() {
  await connectDb(env.MONGO_URI);
  console.log('[MongoDB] Connected to database');

  const seedResult = await seedDatabase();
  if (seedResult.seeded || seedResult.message.includes('backfilled')) {
    console.log('[Seed]', seedResult.message);
  }

  // Expire any past-end assignments on boot so freed vehicles are immediately bookable
  try {
    await expireOverdueAssignments();
  } catch (err) {
    console.warn('[Expiry Sweep] Failed on boot:', err.message);
  }

  const app = createApp();
  const httpServer = http.createServer(app);
  initSocket(httpServer);

  httpServer.listen(env.PORT, '0.0.0.0', () => {
    console.log(`eVijay Ads API + Socket.IO running on http://0.0.0.0:${env.PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
