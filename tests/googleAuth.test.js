const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const { verifyGoogleIdToken, isConfiguredGoogleClientId, clearGoogleCertsCache } = require('../utils/googleAuth');
const { createApp } = require('../app');
const env = require('../config/env');

function b64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function createSignedJwt(payload, privateKey, headerOverrides = {}) {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'test-key-1', ...headerOverrides };
  const signingInput = `${b64Url(header)}.${b64Url(payload)}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const sig = signer.sign(privateKey);
  return `${signingInput}.${b64Url(sig)}`;
}

test('Google Client ID configuration helper rejects blank and placeholders', () => {
  assert.equal(isConfiguredGoogleClientId(''), false);
  assert.equal(isConfiguredGoogleClientId('   '), false);
  assert.equal(isConfiguredGoogleClientId('your-google-oauth-client-id.apps.googleusercontent.com'), false);
  assert.equal(isConfiguredGoogleClientId('123456-abc.apps.googleusercontent.com'), true);
});

test('verifyGoogleIdToken verifies valid RS256 Google JWT and rejects invalid audience/signature/expired', async () => {
  clearGoogleCertsCache();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  jwk.kid = 'test-key-1';
  jwk.alg = 'RS256';
  jwk.use = 'sig';

  const testClientId = '987654321-test.apps.googleusercontent.com';
  const now = Math.floor(Date.now() / 1000);
  const fetchCerts = async () => [jwk];

  const validToken = createSignedJwt({
    iss: 'https://accounts.google.com',
    aud: testClientId,
    sub: 'google-sub-12345',
    email: 'Advertiser@Example.com',
    email_verified: true,
    name: 'Test Advertiser',
    picture: 'https://example.com/avatar.png',
    iat: now,
    exp: now + 3600
  }, privateKey);

  const verified = await verifyGoogleIdToken(validToken, { clientId: testClientId, fetchCerts });
  assert.equal(verified.google_id, 'google-sub-12345');
  assert.equal(verified.email, 'Advertiser@Example.com');
  assert.equal(verified.email_lower, 'advertiser@example.com');
  assert.equal(verified.name, 'Test Advertiser');
  assert.equal(verified.picture, 'https://example.com/avatar.png');

  // Audience mismatch
  await assert.rejects(
    () => verifyGoogleIdToken(validToken, { clientId: 'other-client.apps.googleusercontent.com', fetchCerts }),
    /audience mismatch/i
  );

  // Unverified email
  const unverifiedEmailToken = createSignedJwt({
    iss: 'https://accounts.google.com',
    aud: testClientId,
    sub: 'google-sub-999',
    email: 'unverified@example.com',
    email_verified: false,
    exp: now + 3600
  }, privateKey);
  await assert.rejects(
    () => verifyGoogleIdToken(unverifiedEmailToken, { clientId: testClientId, fetchCerts }),
    /verified/i
  );

  // Expired token
  const expiredToken = createSignedJwt({
    iss: 'https://accounts.google.com',
    aud: testClientId,
    sub: 'google-sub-expired',
    email: 'old@example.com',
    email_verified: true,
    exp: now - 300
  }, privateKey);
  await assert.rejects(
    () => verifyGoogleIdToken(expiredToken, { clientId: testClientId, fetchCerts }),
    /expired/i
  );

  // Tampered signature
  const parts = validToken.split('.');
  const tamperedToken = `${parts[0]}.${parts[1]}.invalid_signature_bytes`;
  await assert.rejects(
    () => verifyGoogleIdToken(tamperedToken, { clientId: testClientId, fetchCerts }),
    /signature/i
  );

  // Missing GOOGLE_CLIENT_ID
  await assert.rejects(
    () => verifyGoogleIdToken(validToken, { clientId: '', fetchCerts }),
    /not configured/i
  );
});

test('POST /api/auth/google blocks SUPER_ADMIN and invalid portals', async () => {
  const prevClientId = env.GOOGLE_CLIENT_ID;
  env.GOOGLE_CLIENT_ID = '123456-test.apps.googleusercontent.com';

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const superAdminRes = await fetch(`${baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portal: 'SUPER_ADMIN', id_token: 'dummy.jwt.token' })
    });
    assert.equal(superAdminRes.status, 403);
    const superAdminJson = await superAdminRes.json();
    assert.match(superAdminJson.error, /Super Admin/i);

    const adminMalformedTokenRes = await fetch(`${baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portal: 'ADMIN', id_token: 'dummy.jwt.token' })
    });
    assert.equal(adminMalformedTokenRes.status, 401);

    const badPortalRes = await fetch(`${baseUrl}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portal: 'UNKNOWN', id_token: 'dummy.jwt.token' })
    });
    assert.equal(badPortalRes.status, 400);
  } finally {
    env.GOOGLE_CLIENT_ID = prevClientId;
    await new Promise((resolve) => server.close(resolve));
  }
});
