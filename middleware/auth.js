const env = require('../config/env');
const { verifyJwt } = require('../utils/crypto');
const { User, UserSession, RolePermission, ClientUser, Client, Partner } = require('../model');

function extractToken(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  if (req.query && typeof req.query.token === 'string' && req.query.token) {
    return req.query.token;
  }
  return null;
}

async function authenticate(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const payload = verifyJwt(token, env.JWT_SECRET);
    if (!payload || payload.type !== 'access') {
      return res.status(401).json({ error: 'Invalid or expired access token' });
    }

    if (payload.sid) {
      const session = await UserSession.findOne({
        session_id: payload.sid,
        user_id: payload.sub
      }).lean();

      if (!session || session.revoked_at) {
        return res.status(401).json({ error: 'Session has been revoked. Please log in again.' });
      }
      if (new Date(session.expires_at).getTime() < Date.now()) {
        return res.status(401).json({ error: 'Session expired. Please log in again.' });
      }
    }

    const user = await User.findById(payload.sub).lean();
    if (!user) {
      return res.status(401).json({ error: 'User account not found' });
    }

    if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
      return res.status(403).json({ error: `Account is ${user.status.toLowerCase()}. Contact support.` });
    }

    const role = await RolePermission.findOne({ role_code: user.role_code }).lean();
    let permissions = role ? [...role.permissions] : [];

    const authUser = {
      id: String(user._id),
      _id: user._id,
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
      two_factor_enabled: Boolean(user.two_factor_enabled),
      status: user.status,
      session_id: payload.sid || null,
      permissions
    };

    if (user.portal === 'CLIENT') {
      const cu = await ClientUser.findOne({ user_id: user._id }).lean();
      const client = cu ? await Client.findById(cu.client_id).lean() : null;

      if (!cu || !client) {
        return res.status(403).json({ error: 'Client membership missing' });
      }
      if (cu.status !== 'ACTIVE' || client.status !== 'ACTIVE') {
        return res.status(403).json({ error: 'Client account or user membership is not active' });
      }

      if (Array.isArray(cu.custom_permissions) && cu.custom_permissions.length > 0) {
        authUser.permissions = Array.from(new Set([...authUser.permissions, ...cu.custom_permissions]));
      }

      authUser.client_id = String(client._id);
      authUser.client_object_id = client._id;
      authUser.client_code = client.client_code;
      authUser.client_name = client.company_name;
      authUser.client_role = cu.client_role;
      authUser.client_settings = {
        gps_detail_level: client.gps_detail_level,
        allow_campaign_creation: Boolean(client.allow_campaign_creation),
        allow_assignment_requests: Boolean(client.allow_assignment_requests),
        allow_support_requests: Boolean(client.allow_support_requests)
      };
    }

    if (user.portal === 'PARTNER') {
      const partner = await Partner.findOne({ user_id: user._id }).lean();
      if (!partner) {
        return res.status(403).json({ error: 'Partner profile missing' });
      }
      if (partner.approval_status === 'SUSPENDED') {
        return res.status(403).json({ error: 'Partner account is suspended. Contact eVijay Ads support.' });
      }
      authUser.partner_id = String(partner._id);
      authUser.partner_object_id = partner._id;
      authUser.partner_code = partner.partner_code;
      authUser.partner_approval_status = partner.approval_status;
      authUser.gps_consent_given = Boolean(partner.gps_consent_given);
    }

    req.user = authUser;
    next();
  } catch (err) {
    next(err);
  }
}

function requirePortal(...allowedPortals) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!allowedPortals.includes(req.user.portal)) {
      return res.status(403).json({ error: `Access denied for ${req.user.portal} portal` });
    }
    next();
  };
}

function requirePermission(...requiredPerms) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (req.user.role_code === 'SUPER_ADMIN') {
      return next();
    }
    const hasAny = requiredPerms.some((p) => req.user.permissions.includes(p));
    if (!hasAny) {
      return res.status(403).json({ error: 'Insufficient permissions for this action' });
    }
    next();
  };
}

function requireClientTenant(req, res, next) {
  if (!req.user || req.user.portal !== 'CLIENT' || !req.user.client_object_id) {
    return res.status(403).json({ error: 'Client tenant context required' });
  }
  req.clientId = req.user.client_object_id;
  next();
}

function requirePartnerSelf(req, res, next) {
  if (!req.user || req.user.portal !== 'PARTNER' || !req.user.partner_object_id) {
    return res.status(403).json({ error: 'Partner context required' });
  }
  req.partnerId = req.user.partner_object_id;
  next();
}

module.exports = {
  authenticate,
  requirePortal,
  requirePermission,
  requireClientTenant,
  requirePartnerSelf
};
