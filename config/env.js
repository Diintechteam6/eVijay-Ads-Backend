require('dotenv').config();
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');

module.exports = {
  PORT: Number(process.env.PORT || 5000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  MONGO_URI: process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/evijay_ads',
  UPLOAD_DIR: process.env.UPLOAD_DIR || path.join(ROOT_DIR, 'uploads'),
  JWT_SECRET: process.env.JWT_SECRET || 'evijay-ads-dev-jwt-secret-change-in-production-2026',
  JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'evijay-ads-dev-refresh-secret-change-in-production-2026',
  ENCRYPTION_SECRET: process.env.ENCRYPTION_SECRET || 'evijay-ads-aes256-encryption-key-2026!',
  ACCESS_TOKEN_TTL_SECONDS: Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 60 * 60 * 24 * 7),
  REFRESH_TOKEN_TTL_SECONDS: Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 60 * 60 * 24 * 14),
  OTP_TTL_SECONDS: Number(process.env.OTP_TTL_SECONDS || 300),
  OTP_RATE_LIMIT_MAX: Number(process.env.OTP_RATE_LIMIT_MAX || 5),
  OTP_RATE_LIMIT_WINDOW_SECONDS: Number(process.env.OTP_RATE_LIMIT_WINDOW_SECONDS || 600),
  GPS_STALE_MINUTES: Number(process.env.GPS_STALE_MINUTES || 5),
  GPS_UNAVAILABLE_MINUTES: Number(process.env.GPS_UNAVAILABLE_MINUTES || 60),
  GPS_GAP_MINUTES: Number(process.env.GPS_GAP_MINUTES || 15),
  GPS_RETENTION_DAYS: Number(process.env.GPS_RETENTION_DAYS || 180),
  SUPPORT_PHONE: process.env.SUPPORT_PHONE || '+91-9876543210',
  CORS_ORIGIN: process.env.CORS_ORIGIN || '*',
  GOOGLE_CLIENT_ID: (process.env.GOOGLE_CLIENT_ID || '').trim(),
  R2_ACCOUNT_ID: (process.env.R2_ACCOUNT_ID || '').trim(),
  R2_ENDPOINT: (process.env.R2_ENDPOINT || '').trim(),
  R2_ACCESS_KEY_ID: (process.env.R2_ACCESS_KEY_ID || '').trim(),
  R2_SECRET_ACCESS_KEY: (process.env.R2_SECRET_ACCESS_KEY || '').trim(),
  R2_BUCKET_NAME: (process.env.R2_BUCKET_NAME || '').trim(),
  R2_PUBLIC_URL: (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
  CASHFREE_APP_ID: (process.env.CASHFREE_APP_ID || '').trim(),
  CASHFREE_SECRET_KEY: (process.env.CASHFREE_SECRET_KEY || '').trim(),
  CASHFREE_ENV: (process.env.CASHFREE_ENV || 'sandbox').trim().toLowerCase() === 'production' ? 'production' : 'sandbox',
  CASHFREE_API_VERSION: (process.env.CASHFREE_API_VERSION || '2023-08-01').trim(),
  CASHFREE_PAYOUT_CLIENT_ID: (process.env.CASHFREE_PAYOUT_CLIENT_ID || '').trim(),
  CASHFREE_PAYOUT_CLIENT_SECRET: (process.env.CASHFREE_PAYOUT_CLIENT_SECRET || '').trim()
};
