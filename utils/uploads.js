const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const env = require('../config/env');

const ALLOWED_CATEGORIES = new Set(['logos', 'creatives', 'vehicles', 'partners', 'installations', 'documents']);

function saveBase64Asset(dataUrl, category = 'creatives', prefix = 'asset') {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  if (!dataUrl.startsWith('data:')) {
    // Already a URL or SVG/relative path
    return dataUrl;
  }
  if (!ALLOWED_CATEGORIES.has(category)) {
    throw new Error('Invalid upload category');
  }

  const match = /^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    throw new Error('Invalid base64 data URL');
  }

  const mime = match[1].toLowerCase();
  const extMap = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'application/pdf': 'pdf'
  };
  const ext = extMap[mime];
  if (!ext) {
    throw new Error(`Unsupported file mime type: ${mime}`);
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error('File exceeds 10MB limit');
  }

  const targetDir = path.join(env.UPLOAD_DIR, category);
  fs.mkdirSync(targetDir, { recursive: true });
  const filename = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const filePath = path.join(targetDir, filename);
  fs.writeFileSync(filePath, buffer);
  return `/api/files/${category}/${filename}`;
}

module.exports = {
  saveBase64Asset,
  ALLOWED_CATEGORIES
};
