const crypto = require('node:crypto');
const env = require('../config/env');
const { AppError } = require('../middleware/error');

const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const VALID_ISSUERS = new Set(['accounts.google.com', 'https://accounts.google.com']);

let certsCache = {
  keys: [],
  expiresAt: 0
};

function isConfiguredGoogleClientId(clientId) {
  const val = String(clientId || '').trim();
  if (!val) return false;
  if (val.startsWith('your-google-')) return false;
  return true;
}

function base64UrlToBuffer(str) {
  const padded = String(str).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(str).length + 3) % 4);
  return Buffer.from(padded, 'base64');
}

function parseJsonSegment(seg, label) {
  try {
    return JSON.parse(base64UrlToBuffer(seg).toString('utf8'));
  } catch {
    throw new AppError(401, `Invalid Google token ${label}`);
  }
}

async function defaultFetchGoogleCerts() {
  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new AppError(502, 'Failed to fetch Google OAuth public certificates');
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = (maxAgeMatch ? Number(maxAgeMatch[1]) : 3600) * 1000;
  const data = await res.json();
  if (!data || !Array.isArray(data.keys)) {
    throw new AppError(502, 'Invalid Google OAuth JWKS payload');
  }
  return { keys: data.keys, ttlMs };
}

async function getCertKey(kid, fetchCertsFn) {
  const now = Date.now();
  if (!fetchCertsFn && certsCache.expiresAt > now) {
    const cached = certsCache.keys.find((k) => k.kid === kid);
    if (cached) return cached;
  }

  const loader = fetchCertsFn || defaultFetchGoogleCerts;
  const result = await loader();
  const keys = Array.isArray(result) ? result : result.keys || [];
  const ttlMs = !Array.isArray(result) && result.ttlMs ? result.ttlMs : 3600 * 1000;

  if (!fetchCertsFn) {
    certsCache = {
      keys,
      expiresAt: Date.now() + ttlMs
    };
  }

  return keys.find((k) => k.kid === kid) || null;
}

async function verifyGoogleIdToken(idToken, options = {}) {
  const expectedClientId = String(options.clientId !== undefined ? options.clientId : env.GOOGLE_CLIENT_ID || '').trim();
  if (!isConfiguredGoogleClientId(expectedClientId)) {
    throw new AppError(503, 'Google Sign-In is not configured on the server (set GOOGLE_CLIENT_ID in .env)');
  }

  if (!idToken || typeof idToken !== 'string') {
    throw new AppError(400, 'Google ID token (id_token) is required');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new AppError(401, 'Malformed Google ID token');
  }

  const [headerPart, payloadPart, sigPart] = parts;
  const header = parseJsonSegment(headerPart, 'header');
  const payload = parseJsonSegment(payloadPart, 'payload');

  if (header.alg !== 'RS256' || !header.kid) {
    throw new AppError(401, 'Unsupported Google ID token signing algorithm');
  }

  const jwk = await getCertKey(header.kid, options.fetchCerts);
  if (!jwk) {
    throw new AppError(401, 'Unable to verify Google ID token key');
  }

  let verified = false;
  try {
    const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${headerPart}.${payloadPart}`);
    verifier.end();
    verified = verifier.verify(publicKey, base64UrlToBuffer(sigPart));
  } catch {
    verified = false;
  }

  if (!verified) {
    throw new AppError(401, 'Invalid Google ID token signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || Number(payload.exp) <= nowSec - 60) {
    throw new AppError(401, 'Google ID token has expired');
  }
  if (!VALID_ISSUERS.has(payload.iss)) {
    throw new AppError(401, 'Invalid Google ID token issuer');
  }

  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audiences.includes(expectedClientId)) {
    throw new AppError(401, 'Google ID token audience mismatch (Client ID does not match)');
  }

  if (!payload.sub || !payload.email) {
    throw new AppError(401, 'Google account email and subject are required');
  }
  if (payload.email_verified !== true) {
    throw new AppError(401, 'Google email address must be verified');
  }

  const email = String(payload.email).trim();
  return {
    google_id: String(payload.sub),
    email,
    email_lower: email.toLowerCase(),
    name: String(payload.name || email.split('@')[0]).trim(),
    picture: payload.picture ? String(payload.picture) : null
  };
}

function clearGoogleCertsCache() {
  certsCache = { keys: [], expiresAt: 0 };
}

module.exports = {
  verifyGoogleIdToken,
  isConfiguredGoogleClientId,
  clearGoogleCertsCache
};
