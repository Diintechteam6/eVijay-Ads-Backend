const crypto = require('node:crypto');
const env = require('../config/env');
const { withTransaction } = require('../config/db');
const {
  hashPassword,
  verifyPassword,
  sha256,
  encryptText,
  signJwt,
  verifyJwt,
  generateOtpCode,
  maskPayoutValue,
  maskVehicleRegistration
} = require('../utils/crypto');
const { nextCode } = require('../utils/codes');
const { verifyGoogleIdToken } = require('../utils/googleAuth');
const { assertGlobalUniqueContact } = require('../utils/uniqueUser');
const { saveBase64Asset } = require('../utils/uploads');
const { writeAuditLog, createNotification } = require('../utils/audit');
const { emitRealtimeEvent } = require('../utils/realtime');
const { AppError } = require('../middleware/error');
const {
  User,
  UserSession,
  OtpCode,
  RolePermission,
  ClientUser,
  Client,
  Partner,
  Vehicle,
  Notification,
  serialize
} = require('../model');

async function issueTokensForUser(user, req) {
  const sessionId = crypto.randomUUID();
  const refreshSecretToken = crypto.randomBytes(32).toString('hex');
  const userIdStr = String(user._id || user.id);

  const refreshJwt = signJwt(
    { sub: userIdStr, sid: sessionId, type: 'refresh', tok: refreshSecretToken },
    env.JWT_REFRESH_SECRET,
    env.REFRESH_TOKEN_TTL_SECONDS
  );
  const accessJwt = signJwt(
    { sub: userIdStr, sid: sessionId, portal: user.portal, role: user.role_code, type: 'access' },
    env.JWT_SECRET,
    env.ACCESS_TOKEN_TTL_SECONDS
  );

  const expiresAt = new Date(Date.now() + env.REFRESH_TOKEN_TTL_SECONDS * 1000);
  await UserSession.create({
    session_id: sessionId,
    user_id: user._id || user.id,
    refresh_token_hash: sha256(refreshJwt),
    device_info: req.headers['user-agent'] || 'web',
    ip_address: req.ip || null,
    expires_at: expiresAt
  });

  await User.updateOne({ _id: user._id || user.id }, { $set: { last_login_at: new Date() } });

  return {
    access_token: accessJwt,
    refresh_token: refreshJwt,
    expires_in: env.ACCESS_TOKEN_TTL_SECONDS,
    session_id: sessionId
  };
}

async function buildUserResponse(userId) {
  const user = await User.findById(userId).lean();
  if (!user) return null;

  const role = await RolePermission.findOne({ role_code: user.role_code }).lean();
  const out = {
    id: String(user._id),
    user_uid: user.user_uid,
    portal: user.portal,
    role_code: user.role_code,
    role_display_name: role ? role.display_name : user.role_code,
    assigned_state: user.assigned_state || null,
    assigned_city: user.assigned_city || null,
    assigned_zone: user.assigned_zone || null,
    name: user.name,
    email: user.email,
    mobile: user.mobile,
    auth_provider: user.auth_provider || 'LOCAL',
    avatar_url: user.avatar_url || null,
    two_factor_enabled: Boolean(user.two_factor_enabled),
    status: user.status,
    permissions: role ? role.permissions : []
  };

  if (user.portal === 'CLIENT') {
    const cu = await ClientUser.findOne({ user_id: user._id }).lean();
    const c = cu ? await Client.findById(cu.client_id).lean() : null;
    if (cu && c) {
      out.client_id = String(c._id);
      out.client_code = c.client_code;
      out.client_name = c.company_name;
      out.brand_name = c.brand_name;
      out.client_logo_url = c.logo_url;
      out.client_role = cu.client_role;
      out.client_settings = {
        gps_detail_level: c.gps_detail_level,
        allow_campaign_creation: Boolean(c.allow_campaign_creation),
        allow_assignment_requests: Boolean(c.allow_assignment_requests),
        allow_support_requests: Boolean(c.allow_support_requests)
      };
    }
  }

  if (user.portal === 'PARTNER') {
    const p = await Partner.findOne({ user_id: user._id }).lean();
    if (p) {
      out.partner = serialize(p);
    }
  }

  return out;
}

async function findUserByIdentifier(portal, identifier) {
  const clean = String(identifier || '').trim();
  if (!clean) return null;
  return User.findOne({
    portal,
    $or: [
      { email_lower: clean.toLowerCase() },
      { mobile: clean }
    ]
  });
}

async function checkOtpRateLimit(portal, identifier) {
  const windowAgo = new Date(Date.now() - env.OTP_RATE_LIMIT_WINDOW_SECONDS * 1000);
  const cnt = await OtpCode.countDocuments({
    portal,
    identifier: String(identifier).trim(),
    created_at: { $gte: windowAgo }
  });

  if (cnt >= env.OTP_RATE_LIMIT_MAX) {
    throw new AppError(429, 'Too many OTP requests. Please wait a few minutes before retrying.');
  }
}

async function createOtpEntry(portal, identifier, purpose = 'LOGIN') {
  await checkOtpRateLimit(portal, identifier);
  const code = generateOtpCode();
  const expiresAt = new Date(Date.now() + env.OTP_TTL_SECONDS * 1000);
  await OtpCode.create({
    portal,
    identifier: String(identifier).trim(),
    purpose,
    code_hash: sha256(code),
    expires_at: expiresAt
  });
  return { code, expires_at: expiresAt.toISOString() };
}

async function verifyOtpEntry(portal, identifier, purpose, code) {
  const otpRow = await OtpCode.findOne({
    portal,
    identifier: String(identifier).trim(),
    purpose,
    consumed_at: null
  }).sort({ _id: -1 });

  if (!otpRow) {
    throw new AppError(400, 'No active OTP found. Please request a new OTP.');
  }
  if (new Date(otpRow.expires_at).getTime() < Date.now()) {
    throw new AppError(400, 'OTP has expired. Please request a new OTP.');
  }
  if (otpRow.attempts >= 5) {
    throw new AppError(429, 'Maximum OTP verification attempts exceeded.');
  }

  if (otpRow.code_hash !== sha256(String(code || '').trim())) {
    otpRow.attempts += 1;
    await otpRow.save();
    throw new AppError(401, 'Invalid OTP code.');
  }

  otpRow.consumed_at = new Date();
  await otpRow.save();
}

async function adminLogin(req, res) {
  const { identifier, email, mobile, password, login_panel } = req.body || {};
  const loginId = identifier || email || mobile;
  if (!loginId || !password) {
    throw new AppError(400, 'Email/mobile and password are required');
  }

  const user = await findUserByIdentifier('ADMIN', loginId);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new AppError(401, 'Invalid admin credentials');
  }
  if (user.status !== 'ACTIVE') {
    throw new AppError(403, `Admin account is ${user.status.toLowerCase()}`);
  }
  const panelScope = String(login_panel || '').trim().toUpperCase();
  if (panelScope === 'SUPER_ADMIN' && user.role_code !== 'SUPER_ADMIN') {
    throw new AppError(403, 'Only Super Admin accounts can sign in at /superAdmin/login.');
  }
  if (panelScope === 'STATE_ADMIN' && user.role_code !== 'STATE_ADMIN') {
    throw new AppError(403, 'Only State Admin accounts can sign in at /stateAdmin/login.');
  }
  if (panelScope === 'AREA_MANAGER' && user.role_code !== 'AREA_MANAGER') {
    throw new AppError(403, 'Only Area Manager accounts can sign in at /areaManager/login.');
  }
  if (panelScope === 'CITY_ADMIN' && ['SUPER_ADMIN', 'STATE_ADMIN', 'AREA_MANAGER'].includes(user.role_code)) {
    const targetPath = user.role_code === 'SUPER_ADMIN' ? '/superAdmin/login' : (user.role_code === 'STATE_ADMIN' ? '/stateAdmin/login' : '/areaManager/login');
    throw new AppError(403, `Please sign in at ${targetPath}.`);
  }

  if (user.two_factor_enabled) {
    const otp = await createOtpEntry('ADMIN', user.email || user.mobile, 'ADMIN_2FA');
    const challengeToken = signJwt(
      { sub: String(user._id), portal: 'ADMIN', identifier: user.email || user.mobile, type: '2fa_challenge' },
      env.JWT_SECRET,
      300
    );
    return res.json({
      requires_2fa: true,
      challenge_token: challengeToken,
      message: '2FA verification code generated',
      ...(env.NODE_ENV !== 'production' ? { demo_otp: otp.code } : {})
    });
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: 'ADMIN_LOGIN',
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    requires_2fa: false,
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function verifyAdmin2FA(req, res) {
  const { challenge_token, otp_code } = req.body || {};
  if (!challenge_token || !otp_code) {
    throw new AppError(400, 'challenge_token and otp_code are required');
  }

  const payload = verifyJwt(challenge_token, env.JWT_SECRET);
  if (!payload || payload.type !== '2fa_challenge') {
    throw new AppError(401, 'Invalid or expired 2FA challenge');
  }

  const user = await User.findOne({ _id: payload.sub, portal: 'ADMIN' });
  if (!user || user.status !== 'ACTIVE') {
    throw new AppError(403, 'Admin account not active');
  }

  await verifyOtpEntry('ADMIN', payload.identifier, 'ADMIN_2FA', otp_code);
  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: 'ADMIN_2FA_VERIFIED',
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function clientLogin(req, res) {
  const { identifier, email, mobile, password } = req.body || {};
  const loginId = identifier || email || mobile;
  if (!loginId || !password) {
    throw new AppError(400, 'Email/mobile and password are required');
  }

  const user = await findUserByIdentifier('CLIENT', loginId);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new AppError(401, 'Invalid client login credentials');
  }
  if (user.status !== 'ACTIVE') {
    throw new AppError(403, `Client user account is ${user.status.toLowerCase()}`);
  }

  const cu = await ClientUser.findOne({ user_id: user._id }).lean();
  const client = cu ? await Client.findById(cu.client_id).lean() : null;
  if (!cu || !client || cu.status !== 'ACTIVE' || client.status !== 'ACTIVE') {
    throw new AppError(403, 'Client organization is suspended or inactive');
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: 'CLIENT_LOGIN',
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function partnerLogin(req, res) {
  const { identifier, mobile, password } = req.body || {};
  const loginId = identifier || mobile;
  if (!loginId || !password) {
    throw new AppError(400, 'Mobile number and password are required');
  }

  const user = await findUserByIdentifier('PARTNER', loginId);
  if (!user || !verifyPassword(password, user.password_hash)) {
    throw new AppError(401, 'Invalid partner mobile or password');
  }
  if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
    throw new AppError(403, `Partner account is ${user.status.toLowerCase()}`);
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: 'PARTNER_LOGIN',
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function googleLogin(req, res) {
  const { portal, id_token, credential, login_panel } = req.body || {};
  const targetPortal = String(portal || '').trim().toUpperCase();

  if (targetPortal === 'SUPER_ADMIN' || targetPortal === 'SUPERADMIN') {
    throw new AppError(403, 'Google Login is disabled for Super Admin. Please use email and password.');
  }
  if (!['ADMIN', 'CLIENT', 'PARTNER'].includes(targetPortal)) {
    throw new AppError(400, 'portal must be ADMIN, CLIENT, or PARTNER');
  }

  const token = id_token || credential;
  const googleProfile = await verifyGoogleIdToken(token);

  let user = await User.findOne({
    portal: targetPortal,
    $or: [
      { google_id: googleProfile.google_id },
      { email_lower: googleProfile.email_lower }
    ]
  });

  if (user) {
    if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
      throw new AppError(403, `Account is ${user.status.toLowerCase()}. Contact support.`);
    }

    if (targetPortal === 'ADMIN') {
      if (user.role_code === 'SUPER_ADMIN') {
        throw new AppError(403, 'Google Login is disabled for Super Admin accounts. Please use email and password on /superAdmin/login.');
      }
      if (user.status !== 'ACTIVE') {
        throw new AppError(403, `Admin account is ${user.status.toLowerCase()}`);
      }
      const panelScope = String(login_panel || '').trim().toUpperCase();
      if (panelScope === 'STATE_ADMIN' && user.role_code !== 'STATE_ADMIN') {
        throw new AppError(403, 'Only State Admin accounts can sign in at /stateAdmin/login.');
      }
      if (panelScope === 'AREA_MANAGER' && user.role_code !== 'AREA_MANAGER') {
        throw new AppError(403, 'Only Area Manager accounts can sign in at /areaManager/login.');
      }
      if (panelScope === 'CITY_ADMIN' && (user.role_code === 'AREA_MANAGER' || user.role_code === 'STATE_ADMIN')) {
        throw new AppError(403, `Please sign in at ${user.role_code === 'STATE_ADMIN' ? '/stateAdmin/login' : '/areaManager/login'}.`);
      }
    }

    if (targetPortal === 'CLIENT') {
      const cu = await ClientUser.findOne({ user_id: user._id });
      const client = cu ? await Client.findById(cu.client_id).lean() : null;
      if (!cu || !client || client.status !== 'ACTIVE') {
        throw new AppError(403, 'Client organization is suspended or inactive');
      }
      if (user.status === 'INVITED' || cu.status === 'INVITED') {
        user.status = 'ACTIVE';
        user.invite_token = null;
        user.invite_expires_at = null;
        cu.status = 'ACTIVE';
        await cu.save();
      } else if (cu.status !== 'ACTIVE') {
        throw new AppError(403, 'Client membership is suspended or inactive');
      }
    }

    if (targetPortal === 'PARTNER') {
      const partner = await Partner.findOne({ user_id: user._id });
      if (!partner) {
        throw new AppError(403, 'Partner profile missing');
      }
      if (partner.approval_status === 'SUSPENDED') {
        throw new AppError(403, 'Partner account is suspended. Contact eVijay Ads support.');
      }
      if (!partner.driver_photo_url && googleProfile.picture) {
        partner.driver_photo_url = googleProfile.picture;
        await partner.save();
      }
    }

    user.google_id = googleProfile.google_id;
    if (!user.email) user.email = googleProfile.email;
    if (!user.avatar_url && googleProfile.picture) user.avatar_url = googleProfile.picture;
    user.auth_provider = user.password_hash ? 'BOTH' : 'GOOGLE';
    await user.save();

    if (targetPortal === 'ADMIN' && user.two_factor_enabled) {
      const otp = await createOtpEntry('ADMIN', user.email || user.mobile, 'ADMIN_2FA');
      const challengeToken = signJwt(
        { sub: String(user._id), portal: 'ADMIN', identifier: user.email || user.mobile, type: '2fa_challenge' },
        env.JWT_SECRET,
        300
      );
      return res.json({
        requires_2fa: true,
        challenge_token: challengeToken,
        message: '2FA verification code generated',
        ...(env.NODE_ENV !== 'production' ? { demo_otp: otp.code } : {})
      });
    }
  } else {
    await assertGlobalUniqueContact({ email: googleProfile.email });
    if (targetPortal === 'ADMIN') {
      throw new AppError(403, `No Admin staff account found for ${googleProfile.email}. Ask Super Admin to add your email in Staff & Settings.`);
    }

    user = await withTransaction(async (session) => {
      const userUid = await nextCode('users', 'USR', 4, session);

      if (targetPortal === 'CLIENT') {
        const emailRegex = new RegExp(`^${googleProfile.email_lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
        let clientDoc = await Client.findOne({ email: emailRegex }).session(session || null);
        if (clientDoc && clientDoc.status !== 'ACTIVE') {
          throw new AppError(403, 'Client organization is suspended or inactive');
        }

        if (!clientDoc) {
          const clientCode = await nextCode('clients', 'CL', 4, session);
          const [createdClient] = await Client.create([{
            client_code: clientCode,
            company_name: googleProfile.name,
            brand_name: googleProfile.name,
            contact_person: googleProfile.name,
            mobile: null,
            email: googleProfile.email,
            logo_url: googleProfile.picture,
            status: 'ACTIVE',
            gps_detail_level: 'PRECISE',
            allow_campaign_creation: false,
            allow_assignment_requests: true,
            allow_support_requests: true
          }], session ? { session } : {});
          clientDoc = createdClient;
        }

        const [createdUser] = await User.create([{
          user_uid: userUid,
          portal: 'CLIENT',
          role_code: 'CLIENT_OWNER',
          name: googleProfile.name,
          email: googleProfile.email,
          google_id: googleProfile.google_id,
          auth_provider: 'GOOGLE',
          avatar_url: googleProfile.picture,
          status: 'ACTIVE'
        }], session ? { session } : {});

        await ClientUser.create([{
          client_id: clientDoc._id,
          user_id: createdUser._id,
          client_role: 'CLIENT_OWNER',
          status: 'ACTIVE'
        }], session ? { session } : {});

        return createdUser;
      }

      const [createdUser] = await User.create([{
        user_uid: userUid,
        portal: 'PARTNER',
        role_code: 'PARTNER',
        name: googleProfile.name,
        email: googleProfile.email,
        google_id: googleProfile.google_id,
        auth_provider: 'GOOGLE',
        avatar_url: googleProfile.picture,
        status: 'PENDING'
      }], session ? { session } : {});

      const partnerCode = await nextCode('partners', 'PT', 4, session);
      await Partner.create([{
        partner_code: partnerCode,
        user_id: createdUser._id,
        full_name: googleProfile.name,
        mobile: null,
        city: 'Lucknow',
        driver_photo_url: googleProfile.picture,
        approval_status: 'PENDING',
        gps_consent_given: false
      }], session ? { session } : {});

      return createdUser;
    });
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: `${targetPortal}_GOOGLE_LOGIN`,
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function requestOtp(req, res) {
  const { portal, identifier, mobile, email, purpose = 'LOGIN' } = req.body || {};
  const targetPortal = String(portal || 'PARTNER').toUpperCase();
  const targetId = identifier || mobile || email;

  if (!['CLIENT', 'PARTNER', 'ADMIN'].includes(targetPortal)) {
    throw new AppError(400, 'Invalid portal');
  }
  if (!targetId) {
    throw new AppError(400, 'Mobile number or email is required');
  }

  const user = await findUserByIdentifier(targetPortal, targetId);
  if (!user) {
    throw new AppError(404, `No ${targetPortal.toLowerCase()} account found for ${targetId}`);
  }
  if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
    throw new AppError(403, `Account is ${user.status.toLowerCase()}`);
  }

  const otp = await createOtpEntry(targetPortal, targetId, purpose);
  res.json({
    message: `OTP sent to ${targetId}`,
    expires_at: otp.expires_at,
    ...(env.NODE_ENV !== 'production' ? { demo_otp: otp.code } : {})
  });
}

async function verifyOtpLogin(req, res) {
  const { portal, identifier, mobile, email, otp_code, pin } = req.body || {};
  const targetPortal = String(portal || 'PARTNER').toUpperCase();
  const targetId = identifier || mobile || email;

  if (!['CLIENT', 'PARTNER'].includes(targetPortal)) {
    throw new AppError(400, 'OTP login is supported for CLIENT and PARTNER portals');
  }
  if (!targetId) {
    throw new AppError(400, 'Mobile number or email is required');
  }

  const user = await findUserByIdentifier(targetPortal, targetId);
  if (!user) {
    throw new AppError(404, 'Account not found');
  }
  if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
    throw new AppError(403, `Account is ${user.status.toLowerCase()}`);
  }

  if (targetPortal === 'PARTNER' && pin && user.pin_hash && !otp_code) {
    if (!verifyPassword(String(pin), user.pin_hash)) {
      throw new AppError(401, 'Invalid security PIN');
    }
  } else {
    if (!otp_code) {
      throw new AppError(400, 'otp_code is required');
    }
    await verifyOtpEntry(targetPortal, targetId, 'LOGIN', otp_code);
  }

  if (targetPortal === 'CLIENT') {
    const cu = await ClientUser.findOne({ user_id: user._id }).lean();
    const client = cu ? await Client.findById(cu.client_id).lean() : null;
    if (!cu || !client || cu.status !== 'ACTIVE' || client.status !== 'ACTIVE') {
      throw new AppError(403, 'Client organization is suspended or inactive');
    }
  }

  const tokens = await issueTokensForUser(user, req);
  await writeAuditLog({
    actor: user,
    action: `${targetPortal}_OTP_LOGIN`,
    entityType: 'users',
    entityId: user._id,
    ipAddress: req.ip
  });

  res.json({
    ...tokens,
    user: await buildUserResponse(user._id)
  });
}

async function partnerRegister(req, res) {
  const {
    full_name,
    mobile,
    alternate_mobile,
    city,
    operating_zone,
    registration_number,
    vehicle_category = 'E_RICKSHAW',
    vehicle_model,
    driver_photo,
    vehicle_photo,
    vehicle_photo_2,    identity_doc_type,
    identity_doc_number,
    identity_doc_photo,
    rc_doc_photo,
    payout_method = 'UPI',
    upi_id,
    bank_account_name,
    bank_account_number,
    bank_ifsc,
    gps_consent_given = true,
    password,
    pin
  } = req.body || {};

  if (!full_name || !mobile || !city || !registration_number) {
    throw new AppError(400, 'full_name, mobile, city, and registration_number are required');
  }
  if (password !== undefined && password !== null && String(password).length < 5) {
    throw new AppError(400, 'Password must be at least 5 characters long');
  }

  const cleanReg = String(registration_number).toUpperCase().replace(/\s+/g, '');

  const result = await withTransaction(async (session) => {
    await assertGlobalUniqueContact({ mobile: mobile.trim(), session });
    const existingVehicle = await Vehicle.findOne({ registration_number: cleanReg }).session(session || null);
    if (existingVehicle) {
      throw new AppError(409, 'A vehicle with this registration number is already registered');
    }

    const userUid = await nextCode('users', 'USR', 4, session);
    const passwordHash = password ? hashPassword(String(password)) : null;
    const pinHash = pin ? hashPassword(String(pin)) : null;

    const [userDoc] = await User.create([{
      user_uid: userUid,
      portal: 'PARTNER',
      role_code: 'PARTNER',
      name: full_name.trim(),
      mobile: mobile.trim(),
      password_hash: passwordHash,
      pin_hash: pinHash,
      status: 'PENDING'
    }], session ? { session } : {});

    const partnerCode = await nextCode('partners', 'PT', 4, session);
    const [driverPhotoUrl, identityDocUrl] = await Promise.all([
      saveBase64Asset(driver_photo, 'partners', partnerCode),
      saveBase64Asset(identity_doc_photo, 'documents', `${partnerCode}-id`)
    ]);
    const maskedPayout = maskPayoutValue(payout_method, upi_id, bank_account_number);

    const [partnerDoc] = await Partner.create([{
      partner_code: partnerCode,
      user_id: userDoc._id,
      full_name: full_name.trim(),
      mobile: mobile.trim(),
      alternate_mobile: alternate_mobile || null,
      city: city.trim(),
      operating_zone: operating_zone || null,
      driver_photo_url: driverPhotoUrl,
      identity_doc_type: identity_doc_type || 'AADHAAR',
      identity_doc_number_encrypted: encryptText(identity_doc_number),
      identity_doc_url: identityDocUrl,
      payout_method: payout_method === 'BANK' ? 'BANK' : 'UPI',
      upi_id_encrypted: encryptText(upi_id),
      bank_account_name_encrypted: encryptText(bank_account_name),
      bank_account_number_encrypted: encryptText(bank_account_number),
      bank_ifsc_encrypted: encryptText(bank_ifsc),
      payout_masked: maskedPayout,
      approval_status: 'PENDING',
      gps_consent_given: Boolean(gps_consent_given),
      gps_consent_at: gps_consent_given ? new Date() : null
    }], session ? { session } : {});

    const vehicleCode = await nextCode('vehicles', 'VH', 4, session);
    const [vehiclePhotoUrl, vehiclePhoto2Url, rcDocUrl] = await Promise.all([
      saveBase64Asset(vehicle_photo, 'vehicles', vehicleCode),
      vehicle_photo_2 ? saveBase64Asset(vehicle_photo_2, 'vehicles', `${vehicleCode}-2`) : Promise.resolve(null),
      saveBase64Asset(rc_doc_photo, 'documents', `${vehicleCode}-rc`)
    ]);
    const maskedId = `${vehicleCode} (${maskVehicleRegistration(cleanReg)})`;

    const validCategory = ['E_RICKSHAW', 'TAXI_CAB'].includes(vehicle_category) ? vehicle_category : 'E_RICKSHAW';
    await Vehicle.create([{
      vehicle_code: vehicleCode,
      partner_id: partnerDoc._id,
      registration_number: cleanReg,
      masked_identifier: maskedId,
      vehicle_category: validCategory,
      vehicle_model: vehicle_model || (validCategory === 'TAXI_CAB' ? 'Taxi / Cab' : 'E-Rickshaw'),
      city: city.trim(),
      operating_zone: operating_zone || null,
      vehicle_photo_url: vehiclePhotoUrl,
      vehicle_photo_2_url: vehiclePhoto2Url,
      rc_doc_url: rcDocUrl,
      approval_status: 'PENDING'
    }], session ? { session } : {});

    await writeAuditLog({
      action: 'PARTNER_SELF_REGISTERED',
      entityType: 'partners',
      entityId: String(partnerDoc._id),
      after: { partner_code: partnerCode, vehicle_code: vehicleCode, registration_number: cleanReg },
      ipAddress: req.ip,
      session
    });

    return {
      user_id: String(userDoc._id),
      partner_id: String(partnerDoc._id),
      partner_code: partnerCode,
      vehicle_code: vehicleCode,
      approval_status: 'PENDING'
    };
  });

  const cityTrim = city.trim();
  const zoneTrim = operating_zone ? String(operating_zone).trim() : '';
  const areaManagersInCity = await User.find({
    portal: 'ADMIN',
    role_code: 'AREA_MANAGER',
    status: 'ACTIVE',
    assigned_city: new RegExp(`^\\s*${cityTrim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')
  }).select('_id assigned_zone').lean();

  let notifyUsers = areaManagersInCity;
  if (zoneTrim && areaManagersInCity.length > 0) {
    const zoneLower = zoneTrim.toLowerCase();
    const zoneMatched = areaManagersInCity.filter((u) => {
      const tokens = String(u.assigned_zone || '').split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      return tokens.some((tok) => zoneLower.includes(tok) || tok.includes(zoneLower));
    });
    if (zoneMatched.length > 0) notifyUsers = zoneMatched;
  }

  if (notifyUsers.length === 0) {
    notifyUsers = await User.find({
      portal: 'ADMIN',
      status: 'ACTIVE',
      $or: [
        { role_code: 'CITY_ADMIN', assigned_city: new RegExp(`^\\s*${cityTrim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') },
        { role_code: 'SUPER_ADMIN' }
      ]
    }).select('_id').lean();
  }

  await Promise.all(
    notifyUsers.map((adm) =>
      createNotification({
        userId: adm._id,
        portal: 'ADMIN',
        title: 'New Partner Vehicle Request',
        message: `${full_name.trim()} (${cleanReg}) requested vehicle verification in ${cityTrim}${zoneTrim ? ` (${zoneTrim})` : ''}.`,
        entityType: 'partners',
        entityId: result.partner_id
      })
    )
  ).catch(() => {});

  emitRealtimeEvent({
    portal: 'ADMIN',
    event: 'partner:pending',
    payload: {
      partner_id: result.partner_id,
      partner_code: result.partner_code,
      city: cityTrim,
      operating_zone: zoneTrim || null
    }
  });

  res.status(201).json({
    message: 'Registration submitted. Your account is pending admin approval.',
    ...result
  });
}

async function acceptInvite(req, res) {
  const { invite_token, password } = req.body || {};
  if (!invite_token || !password) {
    throw new AppError(400, 'invite_token and new password are required');
  }

  const user = await User.findOne({ invite_token });
  if (!user) {
    throw new AppError(404, 'Invalid invite token');
  }
  if (user.invite_expires_at && new Date(user.invite_expires_at).getTime() < Date.now()) {
    throw new AppError(400, 'Invite token has expired');
  }

  user.password_hash = hashPassword(password);
  user.status = 'ACTIVE';
  user.invite_token = null;
  user.invite_expires_at = null;
  await user.save();

  if (user.portal === 'CLIENT') {
    await ClientUser.updateOne({ user_id: user._id }, { $set: { status: 'ACTIVE' } });
  }

  await writeAuditLog({
    actor: user,
    action: 'INVITE_ACCEPTED',
    entityType: 'users',
    entityId: user._id
  });

  res.json({ message: 'Account activated successfully. You can now log in.' });
}

async function resetPasswordConfirm(req, res) {
  const { portal, identifier, otp_code, new_password } = req.body || {};
  if (!portal || !identifier || !otp_code || !new_password) {
    throw new AppError(400, 'portal, identifier, otp_code, and new_password are required');
  }
  const targetPortal = String(portal).toUpperCase();
  const user = await findUserByIdentifier(targetPortal, identifier);
  if (!user) {
    throw new AppError(404, 'User not found');
  }
  await verifyOtpEntry(targetPortal, identifier, 'PASSWORD_RESET', otp_code);

  user.password_hash = hashPassword(new_password);
  await user.save();
  await UserSession.updateMany({ user_id: user._id, revoked_at: null }, { $set: { revoked_at: new Date() } });

  await writeAuditLog({
    actor: user,
    action: 'PASSWORD_RESET',
    entityType: 'users',
    entityId: user._id
  });

  res.json({ message: 'Password updated and previous sessions revoked.' });
}

async function refreshToken(req, res) {
  const { refresh_token } = req.body || {};
  if (!refresh_token) {
    throw new AppError(400, 'refresh_token is required');
  }

  const payload = verifyJwt(refresh_token, env.JWT_REFRESH_SECRET);
  if (!payload || payload.type !== 'refresh') {
    throw new AppError(401, 'Invalid or expired refresh token');
  }

  const session = await UserSession.findOne({ session_id: payload.sid, user_id: payload.sub }).lean();
  if (!session || session.revoked_at || session.refresh_token_hash !== sha256(refresh_token)) {
    throw new AppError(401, 'Refresh session invalid or revoked');
  }

  const user = await User.findById(payload.sub).lean();
  if (!user || user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
    throw new AppError(403, 'Account is not active');
  }

  const accessJwt = signJwt(
    { sub: String(user._id), sid: session.session_id, portal: user.portal, role: user.role_code, type: 'access' },
    env.JWT_SECRET,
    env.ACCESS_TOKEN_TTL_SECONDS
  );

  res.json({
    access_token: accessJwt,
    expires_in: env.ACCESS_TOKEN_TTL_SECONDS
  });
}

async function logout(req, res) {
  if (req.user && req.user.session_id) {
    await UserSession.updateOne(
      { session_id: req.user.session_id },
      { $set: { revoked_at: new Date() } }
    );
  }
  res.json({ message: 'Logged out and session revoked' });
}

async function revokeAllSessions(req, res) {
  await UserSession.updateMany(
    { user_id: req.user._id, revoked_at: null },
    { $set: { revoked_at: new Date() } }
  );
  res.json({ message: 'All active sessions revoked' });
}

async function getMe(req, res) {
  const profile = await buildUserResponse(req.user._id);
  const unread = await Notification.countDocuments({ user_id: req.user._id, is_read: false });
  res.json({
    user: profile,
    unread_notifications: unread
  });
}

module.exports = {
  adminLogin,
  verifyAdmin2FA,
  clientLogin,
  partnerLogin,
  googleLogin,
  requestOtp,
  verifyOtpLogin,
  partnerRegister,
  acceptInvite,
  resetPasswordConfirm,
  refreshToken,
  logout,
  revokeAllSessions,
  getMe,
  buildUserResponse,
  issueTokensForUser
};
