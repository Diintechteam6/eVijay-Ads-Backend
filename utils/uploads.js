const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const env = require('../config/env');
const { AppError } = require('../middleware/error');
const { isR2Configured, uploadBufferToR2 } = require('./r2');

const ALLOWED_CATEGORIES = new Set([
  'logos',
  'avatars',
  'creatives',
  'vehicles',
  'partners',
  'clients',
  'installations',
  'documents',
  'kyc'
]);

const MIME_TO_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf'
};

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB

function sanitizePrefix(prefix = 'asset') {
  const clean = String(prefix || 'asset')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return clean || 'asset';
}

async function uploadBufferAsset(buffer, mimeType, category = 'creatives', prefix = 'asset') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError(400, 'Uploaded image buffer is empty');
  }
  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new AppError(400, 'Invalid upload category');
  }

  const normalizedMime = String(mimeType || '').toLowerCase().trim();
  const ext = MIME_TO_EXT[normalizedMime];
  if (!ext) {
    throw new AppError(400, `Unsupported file mime type: ${normalizedMime || 'unknown'}`);
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    throw new AppError(400, 'File exceeds 10MB limit');
  }

  const contentType = normalizedMime === 'image/jpg' ? 'image/jpeg' : normalizedMime;
  const safePrefix = sanitizePrefix(prefix);
  const filename = `${safePrefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const objectKey = `${category}/${filename}`;

  if (isR2Configured()) {
    const url = await uploadBufferToR2({
      buffer,
      key: objectKey,
      contentType,
      category
    });
    return {
      url,
      key: objectKey,
      filename,
      category,
      mime: contentType,
      size: buffer.length,
      storage: 'cloudflare-r2'
    };
  }

  const targetDir = path.join(env.UPLOAD_DIR, category);
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, filename);
  fs.writeFileSync(filePath, buffer);
  return {
    url: `/api/files/${category}/${filename}`,
    key: objectKey,
    filename,
    category,
    mime: contentType,
    size: buffer.length,
    storage: 'local'
  };
}

async function saveBase64Asset(dataUrl, category = 'creatives', prefix = 'asset') {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  if (!dataUrl.startsWith('data:')) {
    // Already an R2 https:// URL or relative /api/files/... path
    return dataUrl;
  }
  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new AppError(400, 'Invalid upload category');
  }

  const match = /^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    throw new AppError(400, 'Invalid image upload format');
  }

  const mime = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], 'base64');
  const uploaded = await uploadBufferAsset(buffer, mime, category, prefix);
  return uploaded.url;
}

module.exports = {
  uploadBufferAsset,
  saveBase64Asset,
  ALLOWED_CATEGORIES,
  MIME_TO_EXT,
  MAX_UPLOAD_BYTES
};
