const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const env = require('../config/env');

let cachedClient = null;
let cachedSignature = '';

function getR2Config() {
  const accountId = (process.env.R2_ACCOUNT_ID ?? env.R2_ACCOUNT_ID ?? '').trim();
  const explicitEndpoint = (process.env.R2_ENDPOINT ?? env.R2_ENDPOINT ?? '').trim().replace(/\/+$/, '');
  const endpoint = explicitEndpoint || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '');
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID ?? env.R2_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY ?? env.R2_SECRET_ACCESS_KEY ?? '').trim();
  const bucketName = (process.env.R2_BUCKET_NAME ?? env.R2_BUCKET_NAME ?? '').trim();
  const publicUrl = (process.env.R2_PUBLIC_URL ?? env.R2_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');

  const configured = Boolean(endpoint && accessKeyId && secretAccessKey && bucketName);
  return {
    configured,
    accountId,
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucketName,
    publicUrl
  };
}

function isR2Configured() {
  return getR2Config().configured;
}

function getR2Client() {
  const cfg = getR2Config();
  if (!cfg.configured) return null;

  const signature = `${cfg.endpoint}|${cfg.accessKeyId}|${cfg.secretAccessKey}`;
  if (!cachedClient || cachedSignature !== signature) {
    cachedClient = new S3Client({
      region: 'auto',
      endpoint: cfg.endpoint,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey
      }
    });
    cachedSignature = signature;
  }
  return cachedClient;
}

function buildR2AssetUrl(key, category) {
  const cfg = getR2Config();
  // Identity/RC documents stay behind authenticated Backend route
  if (category === 'documents') {
    return `/api/files/${key}`;
  }
  if (cfg.publicUrl) {
    return `${cfg.publicUrl}/${key}`;
  }
  return `/api/files/${key}`;
}

async function uploadBufferToR2({ buffer, key, contentType, category }) {
  const cfg = getR2Config();
  const client = getR2Client();
  if (!cfg.configured || !client) {
    throw new Error('Cloudflare R2 is not configured');
  }

  await client.send(
    new PutObjectCommand({
      Bucket: cfg.bucketName,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      CacheControl: 'public, max-age=31536000, immutable'
    })
  );

  return buildR2AssetUrl(key, category);
}

async function getObjectFromR2(key) {
  const cfg = getR2Config();
  const client = getR2Client();
  if (!cfg.configured || !client) return null;

  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: cfg.bucketName,
        Key: key
      })
    );
    return {
      stream: response.Body,
      contentType: response.ContentType || 'application/octet-stream',
      contentLength: response.ContentLength,
      cacheControl: response.CacheControl || 'public, max-age=31536000, immutable'
    };
  } catch (err) {
    if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
      return null;
    }
    throw err;
  }
}

module.exports = {
  getR2Config,
  isR2Configured,
  getR2Client,
  buildR2AssetUrl,
  uploadBufferToR2,
  getObjectFromR2
};
