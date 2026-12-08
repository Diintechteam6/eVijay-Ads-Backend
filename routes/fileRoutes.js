const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const env = require('../config/env');
const { authenticate } = require('../middleware/auth');
const { ALLOWED_CATEGORIES } = require('../utils/uploads');

const router = express.Router();

router.get('/:category/:filename', (req, res, next) => {
  const { category, filename } = req.params;
  if (!ALLOWED_CATEGORIES.has(category)) {
    return res.status(404).json({ error: 'File category not found' });
  }
  const safeName = path.basename(filename);
  const fullPath = path.join(env.UPLOAD_DIR, category, safeName);

  // Restrict sensitive identity/RC documents to authenticated Admin or Partner
  if (category === 'documents') {
    return authenticate(req, res, () => {
      if (req.user.portal === 'CLIENT') {
        return res.status(403).json({ error: 'Access to partner identity documents is restricted' });
      }
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: 'File not found' });
      }
      return res.sendFile(fullPath);
    });
  }

  if (!fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  res.sendFile(fullPath);
});

module.exports = router;
