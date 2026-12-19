const express = require('express');
const mongoose = require('mongoose');
const env = require('../config/env');
const { hashPassword, verifyPassword, signJwt, verifyJwt } = require('../utils/crypto');
const { nextCode, isValidObjectId } = require('../utils/codes');
const { createNotification } = require('../utils/audit');
const { emitRealtimeEvent } = require('../utils/realtime');
const { AppError } = require('../middleware/error');
const { User, Partner, SupportTicket } = require('../model');

const partsAccountSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    mobile: { type: String, required: true, trim: true },
    role: { type: String, enum: ['DRIVER', 'SELLER'], required: true },
    shop_name: { type: String, default: null, trim: true },
    city: { type: String, default: 'Muzaffarpur', trim: true },
    area: { type: String, default: null, trim: true },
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

const SEED_SELLERS = [
  { name: 'Ramesh Verma', mobile: '9876500001', shop_name: 'Verma EV Spares', city: 'Lucknow', area: 'Charbagh' },
  { name: 'Suresh Sahni', mobile: '9876500002', shop_name: 'Sahni E-Rickshaw Parts', city: 'Muzaffarpur', area: 'Motijheel' },
  { name: 'Ankit Mishra', mobile: '9876500003', shop_name: 'Mishra Auto Electric', city: 'Kanpur', area: 'Fazalganj' }
];

const CATEGORY_PHOTO_MAP = {
  Battery: '/images/parts/battery.jpg',
  'Motor & Controller': '/images/parts/motor-controller.jpg',
  'Tyre & Tube': '/images/parts/tyre-tube.jpg',
  Charger: '/images/parts/charger.jpg',
  'Body & Canopy': '/images/parts/body-canopy.jpg',
  'Lights & Wiring': '/images/parts/lights-wiring.jpg',
  'Brake & Suspension': '/images/parts/brake-suspension.jpg',
  Other: '/images/parts/other-parts.jpg'
};

const SEED_PARTS_CATALOG = [
  { title: '48V 130Ah Lead-Acid Battery (Set of 4)', category: 'Battery', price: 24000, description: 'Price ₹21,000 - ₹28,000 · 12-month warranty' },
  { title: '48V 100Ah Lithium-Ion Battery Pack', category: 'Battery', price: 38000, description: 'Price ₹34,000 - ₹45,000 · 3-year warranty' },
  { title: 'Single 12V 130Ah E-Rickshaw Battery', category: 'Battery', price: 6200, description: 'Price ₹5,500 - ₹7,000 · Tubular heavy duty' },
  { title: '1000W BLDC Motor (48V)', category: 'Motor & Controller', price: 5200, description: 'Price ₹4,500 - ₹6,200 · Copper winding' },
  { title: '1200W Heavy Duty BLDC Motor', category: 'Motor & Controller', price: 6500, description: 'Price ₹5,800 - ₹7,500 · High torque' },
  { title: '48V 24-Tube Controller (1000W/1200W)', category: 'Motor & Controller', price: 2400, description: 'Price ₹1,900 - ₹3,000 · Waterproof casing' },
  { title: 'Differential / Rear Axle Gearbox Assembly', category: 'Motor & Controller', price: 4800, description: 'Price ₹4,000 - ₹5,800 · Complete gear set' },
  { title: 'Motor Hall Sensor PCB', category: 'Motor & Controller', price: 350, description: 'Price ₹250 - ₹450 · Ready to fit' },
  { title: '48V 18A Smart Lead-Acid Charger', category: 'Charger', price: 2200, description: 'Price ₹1,800 - ₹2,800 · Auto cut-off' },
  { title: '48V 20A Lithium-Ion Fast Charger', category: 'Charger', price: 3800, description: 'Price ₹3,200 - ₹4,500 · Cooling fan' },
  { title: 'DC-DC Converter (48V to 12V)', category: 'Charger', price: 550, description: 'Price ₹400 - ₹750 · For lights & horn' },
  { title: '3.75-12 E-Rickshaw Rear Tyre (Heavy Duty)', category: 'Tyre & Tube', price: 1450, description: 'Price ₹1,200 - ₹1,750 · 6-ply nylon' },
  { title: '3.00-12 Front Tyre', category: 'Tyre & Tube', price: 1150, description: 'Price ₹950 - ₹1,400 · High grip tread' },
  { title: '3.75-12 / 3.00-12 Butyl Tube', category: 'Tyre & Tube', price: 280, description: 'Price ₹220 - ₹350 · Heavy duty valve' },
  { title: '12-Inch Steel Rim / Wheel Drum', category: 'Tyre & Tube', price: 950, description: 'Price ₹800 - ₹1,200 · Rust coated' },
  { title: 'Front Shocker / Fork Suspension Set', category: 'Brake & Suspension', price: 1650, description: 'Price ₹1,350 - ₹2,100 · Hydraulic pair' },
  { title: 'Rear Leaf Spring (Kamani Patta Set)', category: 'Brake & Suspension', price: 1400, description: 'Price ₹1,100 - ₹1,800 · Heavy load' },
  { title: 'Brake Shoe Set (Front / Rear)', category: 'Brake & Suspension', price: 280, description: 'Price ₹220 - ₹380 · Asbestos-free' },
  { title: 'Accelerator Throttle Grip & Brake Cable', category: 'Brake & Suspension', price: 260, description: 'Price ₹180 - ₹350 · Smooth response' },
  { title: 'Steering Cone Set & T-Handle', category: 'Brake & Suspension', price: 750, description: 'Price ₹600 - ₹950 · Bearing included' },
  { title: 'Full Body Wiring Harness Kit', category: 'Lights & Wiring', price: 950, description: 'Price ₹750 - ₹1,250 · Pure copper' },
  { title: 'LED Headlight Assembly', category: 'Lights & Wiring', price: 480, description: 'Price ₹350 - ₹650 · Bright white beam' },
  { title: 'Rear Tail Light & Indicator Set (Pair)', category: 'Lights & Wiring', price: 420, description: 'Price ₹300 - ₹550 · 12V LED' },
  { title: 'Digital Speedometer & Battery Meter', category: 'Lights & Wiring', price: 650, description: 'Price ₹500 - ₹850 · Voltage + km/h' },
  { title: 'Horn, Flasher & Combination Switch Set', category: 'Lights & Wiring', price: 450, description: 'Price ₹320 - ₹600 · Complete switch kit' },
  { title: 'Waterproof Roof Canopy / Hood', category: 'Body & Canopy', price: 1350, description: 'Price ₹1,000 - ₹1,800 · Thick tarpaulin' },
  { title: 'Front Windshield Glass with Frame', category: 'Body & Canopy', price: 1600, description: 'Price ₹1,300 - ₹2,000 · Laminated glass' },
  { title: 'Passenger & Driver Seat Cushion Set', category: 'Body & Canopy', price: 1850, description: 'Price ₹1,400 - ₹2,400 · High density foam' },
  { title: 'Side Curtain / Rain Cover Set', category: 'Body & Canopy', price: 900, description: 'Price ₹700 - ₹1,200 · Transparent window' },
  { title: 'Side Mirror Pair & Wiper Motor Kit', category: 'Body & Canopy', price: 650, description: 'Price ₹450 - ₹850 · Wide angle' },
  { title: '63A DC MCB Cut-Off Switch', category: 'Other', price: 250, description: 'Price ₹180 - ₹350 · Overload safety' },
  { title: 'Ignition Key Lock Set', category: 'Other', price: 280, description: 'Price ₹200 - ₹380 · 2 keys included' },
  { title: 'Stepney Tyre Bracket / Spare Mount', category: 'Other', price: 450, description: 'Price ₹350 - ₹600 · Heavy iron clamp' }
];

let partsSeedPromise = null;
async function ensureSeededPartsAndSellers() {
  if (partsSeedPromise) return partsSeedPromise;
  partsSeedPromise = (async () => {
    const sellerPassHash = hashPassword('seller123');
    for (const s of SEED_SELLERS) {
      await PartsAccount.updateOne(
        { mobile: s.mobile, role: 'SELLER' },
        {
          $setOnInsert: {
            name: s.name,
            mobile: s.mobile,
            role: 'SELLER',
            shop_name: s.shop_name,
            city: s.city,
            area: s.area || null,
            password_hash: sellerPassHash
          }
        },
        { upsert: true }
      );
    }
    const existingCount = await PartsListing.countDocuments();
    if (existingCount < 10) {
      const existingTitles = new Set((await PartsListing.find({}).select('title').lean()).map((d) => d.title));
      for (let i = 0; i < SEED_PARTS_CATALOG.length; i++) {
        const item = SEED_PARTS_CATALOG[i];
        if (existingTitles.has(item.title)) continue;
        const seller = SEED_SELLERS[i % SEED_SELLERS.length];
        const partCode = await nextCode('e_rickshaw_parts', 'PRT', 4);
        await PartsListing.create({
          part_code: partCode,
          title: item.title,
          category: item.category,
          condition: 'NEW',
          price: item.price,
          city: seller.city,
          area: seller.area,
          description: item.description,
          photo_url: CATEGORY_PHOTO_MAP[item.category] || '/images/parts/other-parts.jpg',
          seller_name: seller.name,
          seller_shop: seller.shop_name,
          seller_mobile: seller.mobile,
          status: 'ACTIVE'
        });
      }
    }
  })().catch((err) => {
    partsSeedPromise = null;
    throw err;
  });
  return partsSeedPromise;
}

function serializeAccount(acc) {
  return {
    id: String(acc._id),
    name: acc.name,
    mobile: acc.mobile,
    role: acc.role,
    shop_name: acc.shop_name || null,
    city: acc.city || 'Muzaffarpur',
    area: acc.area || null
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

function issuePartsToken(acc) {
  return signJwt(
    {
      sub: String(acc._id),
      portal: 'PARTS',
      role: acc.role,
      mobile: acc.mobile
    },
    env.JWT_SECRET,
    env.ACCESS_TOKEN_TTL_SECONDS
  );
}

function requirePartsAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return next(new AppError(401, 'Authentication required'));
  }
  const token = header.slice(7).trim();
  const payload = verifyJwt(token, env.JWT_SECRET);
  if (!payload || !payload.sub) {
    return next(new AppError(401, 'Invalid or expired access token'));
  }
  req.partsAuth = payload;
  return next();
}

router.post('/auth/register', async (req, res) => {
  const { name, mobile, password, role = 'DRIVER', shop_name = '', city = 'Muzaffarpur', area = '' } = req.body || {};
  const cleanRole = role === 'SELLER' ? 'SELLER' : 'DRIVER';
  const cleanMobile = String(mobile || '').trim();
  if (!name || !cleanMobile || !password || String(password).length < 4) {
    throw new AppError(400, 'Name, mobile number, and password (min 4 chars) are required');
  }
  const existing = await PartsAccount.findOne({ mobile: cleanMobile, role: cleanRole });
  if (existing) {
    if (verifyPassword(String(password), existing.password_hash)) {
      return res.json({ access_token: issuePartsToken(existing), user: serializeAccount(existing) });
    }
    throw new AppError(409, `A ${cleanRole.toLowerCase()} account with this mobile already exists. Please login.`);
  }
  const doc = await PartsAccount.create({
    name: String(name).trim(),
    mobile: cleanMobile,
    role: cleanRole,
    shop_name: cleanRole === 'SELLER' ? String(shop_name || '').trim() || null : null,
    city: String(city || 'Muzaffarpur').trim(),
    area: area ? String(area).trim() : null,
    password_hash: hashPassword(String(password))
  });
  res.status(201).json({ access_token: issuePartsToken(doc), user: serializeAccount(doc) });
});

router.post('/auth/login', async (req, res) => {
  await ensureSeededPartsAndSellers();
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
  res.json({ access_token: issuePartsToken(acc), user: serializeAccount(acc) });
});

router.get('/listings', requirePartsAuth, async (req, res) => {
  await ensureSeededPartsAndSellers();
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

router.post('/listings', requirePartsAuth, async (req, res) => {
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

router.patch('/listings/:id/status', requirePartsAuth, async (req, res) => {
  const { status } = req.body || {};
  if (!['ACTIVE', 'SOLD'].includes(status)) {
    throw new AppError(400, 'status must be ACTIVE or SOLD');
  }
  const doc = await PartsListing.findByIdAndUpdate(req.params.id, { $set: { status } }, { new: true });
  if (!doc) throw new AppError(404, 'Part listing not found');
  res.json({ listing: serializeListing(doc) });
});

router.delete('/listings/:id', requirePartsAuth, async (req, res) => {
  const doc = await PartsListing.findByIdAndDelete(req.params.id);
  if (!doc) throw new AppError(404, 'Part listing not found');
  res.json({ deleted: true });
});

router.get('/service-requests', requirePartsAuth, async (req, res) => {
  const { city = '', area = '' } = req.query;
  const rows = await SupportTicket.find({
    category: 'VEHICLE_MAINTENANCE',
    status: { $in: ['OPEN', 'IN_PROGRESS', 'SCHEDULED', 'RESOLVED'] }
  })
    .populate('partner_id', 'partner_code full_name mobile city operating_zone user_id')
    .populate('vehicle_id', 'vehicle_code registration_number city operating_zone')
    .sort({ _id: -1 })
    .limit(80)
    .lean();

  const cleanCity = String(city || '').trim().toLowerCase();
  const areaTokens = String(area || '')
    .split(/[,&/|]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const cityMatched = cleanCity
    ? rows.filter((t) => {
        const tc = String(t.vehicle_id?.city || t.partner_id?.city || '').trim().toLowerCase();
        return tc && (tc === cleanCity || tc.includes(cleanCity) || cleanCity.includes(tc));
      })
    : rows;

  const areaMatched = areaTokens.length > 0
    ? cityMatched.filter((t) => {
        const tz = String(t.vehicle_id?.operating_zone || t.partner_id?.operating_zone || '').trim().toLowerCase();
        if (!tz) return true;
        return areaTokens.some((tok) => tz.includes(tok) || tok.includes(tz));
      })
    : cityMatched;

  const finalRows = areaMatched.length > 0 ? areaMatched : cityMatched;

  res.json({
    service_requests: finalRows.map((t) => ({
      id: String(t._id),
      ticket_code: t.ticket_code,
      status: t.status,
      priority: t.priority,
      subject: t.subject,
      description: t.description || null,
      call_notes: t.call_notes || null,
      resolution_notes: t.resolution_notes || null,
      partner_name: t.partner_id?.full_name || 'Partner',
      partner_code: t.partner_id?.partner_code || '',
      partner_mobile: t.partner_id?.mobile || '',
      city: t.vehicle_id?.city || t.partner_id?.city || '',
      area: t.vehicle_id?.operating_zone || t.partner_id?.operating_zone || '',
      vehicle_number: t.vehicle_id?.registration_number || '',
      vehicle_code: t.vehicle_id?.vehicle_code || '',
      created_at: t.created_at
    }))
  });
});

router.patch('/service-requests/:id', requirePartsAuth, async (req, res) => {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Service request not found');
  const { status = 'IN_PROGRESS', provider_name = '', provider_shop = '', provider_mobile = '', note = '' } = req.body || {};
  if (!['IN_PROGRESS', 'RESOLVED'].includes(status)) {
    throw new AppError(400, 'status must be IN_PROGRESS or RESOLVED');
  }

  const doc = await SupportTicket.findById(id).populate('partner_id', 'user_id full_name');
  if (!doc) throw new AppError(404, 'Service request not found');

  const providerLabel = provider_shop ? `${provider_shop} (${provider_name || 'Service Provider'})` : (provider_name || 'Area Service Provider');
  doc.status = status;
  if (status === 'IN_PROGRESS') {
    doc.call_notes = `Accepted by ${providerLabel}${provider_mobile ? ` · ${provider_mobile}` : ''}${note ? ` — ${note}` : ''}`;
  } else {
    doc.resolution_notes = `Completed by ${providerLabel}${note ? ` — ${note}` : ''}`;
  }
  await doc.save();

  if (doc.partner_id?.user_id) {
    const notifTitle = status === 'IN_PROGRESS' ? `Service Accepted · ${doc.ticket_code}` : `Service Completed · ${doc.ticket_code}`;
    const notifMsg = `${providerLabel}${provider_mobile ? ` (${provider_mobile})` : ''} ${status === 'IN_PROGRESS' ? 'has accepted your service request and will contact you shortly.' : 'marked your service request as completed.'}`;
    await createNotification({
      userId: doc.partner_id.user_id,
      portal: 'PARTNER',
      title: notifTitle,
      message: notifMsg,
      entityType: 'support_tickets',
      entityId: String(doc._id)
    });
    emitRealtimeEvent({
      portal: 'PARTNER',
      partnerId: doc.partner_id._id,
      event: 'partner:ticket_update',
      payload: { ticket_code: doc.ticket_code, status: doc.status, title: notifTitle, message: notifMsg }
    });
  }

  res.json({
    service_request: {
      id: String(doc._id),
      ticket_code: doc.ticket_code,
      status: doc.status,
      call_notes: doc.call_notes,
      resolution_notes: doc.resolution_notes
    }
  });
});

module.exports = router;
