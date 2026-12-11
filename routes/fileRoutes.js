const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const env = require('../config/env');
const { authenticate } = require('../middleware/auth');
const { ALLOWED_CATEGORIES } = require('../utils/uploads');
const { isR2Configured, getObjectFromR2 } = require('../utils/r2');

const router = express.Router();

async function serveStoredFile(req, res, next, category, safeName) {
  try {
    const fullPath = path.join(env.UPLOAD_DIR, category, safeName);
    if (fs.existsSync(fullPath)) {
      return res.sendFile(fullPath);
    }

    if (isR2Configured()) {
      const r2Object = await getObjectFromR2(`${category}/${safeName}`);
      if (r2Object && r2Object.stream) {
        res.setHeader('Content-Type', r2Object.contentType);
        if (r2Object.contentLength) {
          res.setHeader('Content-Length', String(r2Object.contentLength));
        }
        if (category !== 'documents' && r2Object.cacheControl) {
          res.setHeader('Cache-Control', r2Object.cacheControl);
        }
        r2Object.stream.on('error', (streamErr) => next(streamErr));
        return r2Object.stream.pipe(res);
      }
    }

    return res.status(404).json({ error: 'File not found' });
  } catch (err) {
    return next(err);
  }
}

router.get('/:category/:filename', (req, res, next) => {
  const { category, filename } = req.params;
  if (!ALLOWED_CATEGORIES.has(category)) {
    return res.status(404).json({ error: 'File category not found' });
  }
  const safeName = path.basename(filename);

  // Restrict sensitive identity/RC documents to authenticated Admin or Partner
  if (category === 'documents') {
    return authenticate(req, res, () => {
      if (req.user.portal === 'CLIENT') {
        return res.status(403).json({ error: 'Access to partner identity documents is restricted' });
      }
      return serveStoredFile(req, res, next, category, safeName);
    });
  }

  return serveStoredFile(req, res, next, category, safeName);
});

module.exports = router;
