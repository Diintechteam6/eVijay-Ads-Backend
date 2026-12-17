const express = require('express');
const mongoose = require('mongoose');
const { hashPassword, verifyPassword } = require('../utils/crypto');
const { nextCode } = require('../utils/codes');
const { AppError } = require('../middleware/error');
const { User, Partner } = require('../model');

const partsAccountSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    mobile: { type: String, required: true, trim: true },
    role: { type: String, enum: ['DRIVER', 'SELLER'], required: true },
    shop_name: { type: String, default: null, trim: true },
    city: { type: String, default: 'Muzaffarpur', trim: true },
    password_hash: { type: String, required: true }
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);
partsAccountSchema.index({ mobile: 1, role: 1 }, { unique: true });

const partsListingSchema = new mongoose.Schema(
  {
    part_code: { type: String, required: true, unique: true },
    title: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    condition: { type: String, enum: ['NEW', 'USED'], default: 'NEW' },
    price: { type: Number, required: true, min: 1 },
    city: { type: String, required: true, trim: true },
    area: { type: String, default: null, trim: true },
    description: { type: String, default: null, trim: true },
    photo_url: { type: String, default: null },
    seller_name: { type: String, required: true, trim: true },
    seller_shop: { type: String, default: null, trim: true },
    seller_mobile: { type: String, required: true, trim: true },
    status: { type: String, enum: ['ACTIVE', 'SOLD'], default: 'ACTIVE', index: true }
  },
  { timestamps: { createdAt: 'created_at', updatedAt: 'updated_at' } }
);

const PartsAccount = mongoose.models.PartsAccount || mongoose.model('PartsAccount', partsAccountSchema, 'parts_accounts');
const PartsListing = mongoose.models.PartsListing || mongoose.model('PartsListing', partsListingSchema, 'e_rickshaw_parts');

function serializeAccount(acc) {
  return {
    id: String(acc._id),
    name: acc.name,
    mobile: acc.mobile,
    role: acc.role,
    shop_name: acc.shop_name || null,
    city: acc.city || 'Muzaffarpur'
  };
}

function serializeListing(doc) {
  return {
    id: String(doc._id),
    part_code: doc.part_code,
    title: doc.title,
    category: doc.category,
    condition: doc.condition,
    price: doc.price,
    city: doc.city,
    area: doc.area || null,
    description: doc.description || null,
    photo_url: doc.photo_url || null,
    seller_name: doc.seller_name,
    seller_shop: doc.seller_shop || null,
    seller_mobile: doc.seller_mobile,
    status: doc.status,
    created_at: doc.created_at
  };
}

const router = express.Router();

router.post('/auth/register', async (req, res) => {
  const { name, mobile, password, role = 'DRIVER', shop_name = '', city = 'Muzaffarpur' } = req.body || {};
  const cleanRole = role === 'SELLER' ? 'SELLER' : 'DRIVER';
  const cleanMobile = String(mobile || '').trim();
  if (!name || !cleanMobile || !password || String(password).length < 4) {
    throw new AppError(400, 'Name, mobile number, and password (min 4 chars) are required');
  }
  const existing = await PartsAccount.findOne({ mobile: cleanMobile, role: cleanRole });
  if (existing) {
    if (verifyPassword(String(password), existing.password_hash)) {
      return res.json({ user: serializeAccount(existing) });
    }
    throw new AppError(409, `A ${cleanRole.toLowerCase()} account with this mobile already exists. Please login.`);
  }
  const doc = await PartsAccount.create({
    name: String(name).trim(),
    mobile: cleanMobile,
    role: cleanRole,
    shop_name: cleanRole === 'SELLER' ? String(shop_name || '').trim() || null : null,
    city: String(city || 'Muzaffarpur').trim(),
    password_hash: hashPassword(String(password))
  });
  res.status(201).json({ user: serializeAccount(doc) });
});

router.post('/auth/login', async (req, res) => {
  const { mobile, password, role = 'DRIVER' } = req.body || {};
  const cleanRole = role === 'SELLER' ? 'SELLER' : 'DRIVER';
  const cleanMobile = String(mobile || '').trim();
  if (!cleanMobile || !password) {
    throw new AppError(400, 'Mobile number and password are required');
  }
  let acc = await PartsAccount.findOne({ mobile: cleanMobile, role: cleanRole });
  if (!acc && cleanRole === 'DRIVER') {
    const partnerUser = await User.findOne({ portal: 'PARTNER', mobile: cleanMobile, status: { $ne: 'INACTIVE' } });
    if (partnerUser && verifyPassword(String(password), partnerUser.password_hash)) {
      const partnerProfile = await Partner.findOne({ user_id: partnerUser._id }).select('full_name city').lean();
      acc = await PartsAccount.create({
        name: partnerProfile?.full_name || partnerUser.full_name || 'eVijay Driver',
        mobile: cleanMobile,
        role: 'DRIVER',
        city: partnerProfile?.city || 'Muzaffarpur',
        password_hash: partnerUser.password_hash
      });
    }
  }
  if (!acc || !verifyPassword(String(password), acc.password_hash)) {
    throw new AppError(401, 'Invalid mobile number or password');
  }
  res.json({ user: serializeAccount(acc) });
});

router.get('/listings', async (req, res) => {
  const { category = '', city = '', search = '', seller_mobile = '', include_sold = '' } = req.query;
  const query = {};
  if (include_sold !== '1') query.status = 'ACTIVE';
  if (category) query.category = category;
  if (city) query.city = new RegExp(String(city).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (seller_mobile) query.seller_mobile = String(seller_mobile).trim();
  if (search) {
    const rx = new RegExp(String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    query.$or = [{ title: rx }, { category: rx }, { city: rx }, { seller_shop: rx }, { seller_name: rx }];
  }
  const rows = await PartsListing.find(query).sort({ _id: -1 }).limit(100).lean();
  res.json({ listings: rows.map(serializeListing) });
});

router.post('/listings', async (req, res) => {
  const {
    title,
    category = 'Other',
    condition = 'NEW',
    price,
    city,
    area = '',
    description = '',
    photo_url = '',
    seller_name,
    seller_shop = '',
    seller_mobile
  } = req.body || {};

  if (!title || !price || Number(price) <= 0 || !city || !seller_name || !seller_mobile) {
    throw new AppError(400, 'Part title, valid price, city, seller name & mobile are required');
  }

  const partCode = await nextCode('e_rickshaw_parts', 'PRT', 4);
  const doc = await PartsListing.create({
    part_code: partCode,
    title: String(title).trim(),
    category: String(category).trim(),
    condition: condition === 'USED' ? 'USED' : 'NEW',
    price: Number(price),
    city: String(city).trim(),
    area: area ? String(area).trim() : null,
    description: description ? String(description).trim() : null,
    photo_url: photo_url ? String(photo_url).trim() : null,
    seller_name: String(seller_name).trim(),
    seller_shop: seller_shop ? String(seller_shop).trim() : null,
    seller_mobile: String(seller_mobile).trim(),
    status: 'ACTIVE'
  });

  res.status(201).json({ listing: serializeListing(doc) });
});

router.patch('/listings/:id/status', async (req, res) => {
  const { status } = req.body || {};
  if (!['ACTIVE', 'SOLD'].includes(status)) {
    throw new AppError(400, 'status must be ACTIVE or SOLD');
  }
  const doc = await PartsListing.findByIdAndUpdate(req.params.id, { $set: { status } }, { new: true });
  if (!doc) throw new AppError(404, 'Part listing not found');
  res.json({ listing: serializeListing(doc) });
});

router.delete('/listings/:id', async (req, res) => {
  const doc = await PartsListing.findByIdAndDelete(req.params.id);
  if (!doc) throw new AppError(404, 'Part listing not found');
  res.json({ deleted: true });
});

module.exports = router;
