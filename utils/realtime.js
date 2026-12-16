const { Server } = require('socket.io');
const env = require('../config/env');
const { verifyJwt } = require('./crypto');
const { User, ClientUser, Partner } = require('../model');

let ioInstance = null;

function initSocket(httpServer) {
  ioInstance = new Server(httpServer, {
    cors: {
      origin: env.CORS_ORIGIN === '*' ? true : env.CORS_ORIGIN,
      methods: ['GET', 'POST'],
      credentials: true
    }
  });

  ioInstance.use(async (socket, next) => {
    try {
      const token =
        socket.handshake.auth?.token ||
        socket.handshake.query?.token ||
        (socket.handshake.headers?.authorization || '').replace(/^Bearer\s+/i, '');

      if (!token) {
        return next(new Error('Authentication required'));
      }

      const payload = verifyJwt(token, env.JWT_SECRET);
      if (!payload || payload.type !== 'access') {
        return next(new Error('Invalid token'));
      }

      const user = await User.findById(payload.sub).lean();
      if (!user || user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
        return next(new Error('Account not active'));
      }

      socket.user = {
        id: String(user._id),
        portal: user.portal,
        role_code: user.role_code
      };

      if (user.portal === 'CLIENT') {
        const cu = await ClientUser.findOne({ user_id: user._id }).lean();
        if (!cu) return next(new Error('Client mapping missing'));
        socket.user.client_id = String(cu.client_id);
      } else if (user.portal === 'PARTNER') {
        const p = await Partner.findOne({ user_id: user._id }).lean();
        if (!p) return next(new Error('Partner mapping missing'));
        socket.user.partner_id = String(p._id);
      }

      next();
    } catch (err) {
      next(err);
    }
  });

  ioInstance.on('connection', (socket) => {
    const u = socket.user;
    if (!u) return;

    if (u.portal === 'ADMIN') {
      socket.join('admin');
    } else if (u.portal === 'CLIENT' && u.client_id) {
      socket.join(`client:${u.client_id}`);
    } else if (u.portal === 'PARTNER' && u.partner_id) {
      socket.join('partner');
      socket.join(`partner:${u.partner_id}`);
    }
  });

  return ioInstance;
}

function getIo() {
  return ioInstance;
}

function emitVehicleLocation({ vehicle, partner, activeAssignment, gpsFreshness, clientDetailLevel = 'PRECISE' }) {
  if (!ioInstance || !vehicle) return;

  const adminPayload = {
    vehicle_id: String(vehicle._id || vehicle.id),
    vehicle_code: vehicle.vehicle_code,
    registration_number: vehicle.registration_number,
    vehicle_category: vehicle.vehicle_category || 'E_RICKSHAW',
    city: vehicle.city,
    operating_zone: vehicle.operating_zone,
    partner_id: partner ? String(partner._id || partner.id) : null,
    partner_name: partner?.full_name || null,
    partner_mobile: partner?.mobile || null,
    last_gps_lat: vehicle.last_gps_lat,
    last_gps_lng: vehicle.last_gps_lng,
    last_gps_speed: vehicle.last_gps_speed,
    last_gps_at: vehicle.last_gps_at,
    gps_freshness: gpsFreshness,
    active_assignment_id: activeAssignment ? String(activeAssignment._id || activeAssignment.id) : null,
    active_ad_spaces: activeAssignment?.ad_spaces || []
  };

  ioInstance.to('admin').emit('vehicle:location', adminPayload);

  if (activeAssignment?.client_id && clientDetailLevel !== 'DISABLED') {
    const lat = clientDetailLevel === 'AREA_ONLY' && vehicle.last_gps_lat !== null
      ? Number(Number(vehicle.last_gps_lat).toFixed(2))
      : vehicle.last_gps_lat;
    const lng = clientDetailLevel === 'AREA_ONLY' && vehicle.last_gps_lng !== null
      ? Number(Number(vehicle.last_gps_lng).toFixed(2))
      : vehicle.last_gps_lng;

    ioInstance.to(`client:${String(activeAssignment.client_id)}`).emit('vehicle:location', {
      assignment_id: String(activeAssignment._id || activeAssignment.id),
      vehicle_id: String(vehicle._id || vehicle.id),
      vehicle_code: vehicle.vehicle_code,
      masked_identifier: vehicle.masked_identifier,
      vehicle_category: vehicle.vehicle_category || 'E_RICKSHAW',
      city: vehicle.city,
      operating_zone: vehicle.operating_zone,
      last_gps_lat: lat,
      last_gps_lng: lng,
      last_gps_at: vehicle.last_gps_at,
      gps_freshness: gpsFreshness,
      precision: clientDetailLevel
    });
  }
}

function emitRealtimeEvent({ portal, event, payload, clientId, partnerId } = {}) {
  if (!ioInstance || !event) return;
  try {
    if (portal === 'ADMIN') {
      ioInstance.to('admin').emit(event, payload || {});
    } else if (portal === 'CLIENT' && clientId) {
      ioInstance.to(`client:${String(clientId)}`).emit(event, payload || {});
    } else if (portal === 'PARTNER' && partnerId) {
      ioInstance.to(`partner:${String(partnerId)}`).emit(event, payload || {});
    } else if (portal === 'PARTNER') {
      ioInstance.to('partner').emit(event, payload || {});
    } else {
      ioInstance.emit(event, payload || {});
    }
  } catch {
    // ignore socket broadcast errors
  }
}

module.exports = {
  initSocket,
  getIo,
  emitVehicleLocation,
  emitRealtimeEvent
};
