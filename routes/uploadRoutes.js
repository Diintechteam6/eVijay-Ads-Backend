const express = require('express');
const multer = require('multer');
const { authenticate } = require('../middleware/auth');
const { AppError } = require('../middleware/error');
const {
  uploadBufferAsset,
  saveBase64Asset,
  ALLOWED_CATEGORIES,
  MAX_UPLOAD_BYTES
} = require('../utils/uploads');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 5
  }
});

const uploadFields = upload.fields([
  { name: 'image', maxCount: 1 },
  { name: 'file', maxCount: 1 },
  { name: 'images', maxCount: 5 },
  { name: 'files', maxCount: 5 }
]);

function runMulter(req, res, next) {
  const contentType = req.headers['content-type'] || '';
  if (!contentType.includes('multipart/form-data')) {
    return next();
  }
  uploadFields(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return next(new AppError(400, 'File exceeds 10MB limit'));
      }
      return next(new AppError(400, err.message));
    }
    return next(err);
  });
}

async function handleUploadRequest(req, res, next, { allowedCategories = ALLOWED_CATEGORIES } = {}) {
  try {
    const category = String(req.body?.category || req.query?.category || 'creatives').trim();
    const prefix = String(req.body?.prefix || req.query?.prefix || 'asset').trim();

    if (!allowedCategories.has(category)) {
      throw new AppError(400, `Invalid upload category: ${category}`);
    }

    const filesMap = req.files || {};
    const singleFile = filesMap.image?.[0] || filesMap.file?.[0] || null;
    const multiFiles = [...(filesMap.images || []), ...(filesMap.files || [])];

    if (multiFiles.length > 0) {
      const uploadedList = await Promise.all(
        multiFiles.map((f, idx) =>
          uploadBufferAsset(f.buffer, f.mimetype, category, `${prefix}-${idx + 1}`)
        )
      );
      return res.status(201).json({
        urls: uploadedList.map((u) => u.url),
        files: uploadedList
      });
    }

    if (singleFile) {
      const uploaded = await uploadBufferAsset(singleFile.buffer, singleFile.mimetype, category, prefix);
      return res.status(201).json(uploaded);
    }

    // Fallback: JSON base64 dataUrl upload
    const base64Input = req.body?.image || req.body?.file || req.body?.dataUrl;
    if (typeof base64Input === 'string' && base64Input.trim()) {
      const url = await saveBase64Asset(base64Input.trim(), category, prefix);
      return res.status(201).json({
        url,
        category
      });
    }

    throw new AppError(400, 'No image file provided. Send multipart field "image" or JSON "image".');
  } catch (err) {
    next(err);
  }
}

// Authenticated upload endpoint for Admin, SuperAdmin, Client, and Partner portals
router.post('/', authenticate, runMulter, (req, res, next) =>
  handleUploadRequest(req, res, next)
);

// Public onboarding image upload restricted strictly to partner/vehicle registration photos
const PUBLIC_ONBOARDING_CATEGORIES = new Set(['vehicles', 'partners']);
router.post('/onboarding', runMulter, (req, res, next) =>
  handleUploadRequest(req, res, next, { allowedCategories: PUBLIC_ONBOARDING_CATEGORIES })
);

module.exports = router;
