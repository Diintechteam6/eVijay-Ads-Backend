const { AuditLog, Notification, User } = require('../model');
const { textMatchesState } = require('./adminScope');

async function writeAuditLog({
  actor = null,
  action,
  entityType,
  entityId = null,
  clientId = null,
  before = null,
  after = null,
  ipAddress = null,
  session = null
}) {
  await AuditLog.create([{
    actor_user_id: actor ? (actor._id || actor.id) : null,
    actor_role: actor ? actor.role_code : null,
    actor_name: actor ? actor.name : 'System',
    action,
    entity_type: entityType,
    entity_id: entityId !== null && entityId !== undefined ? String(entityId) : null,
    client_id: clientId || null,
    before_json: before ? JSON.stringify(before) : null,
    after_json: after ? JSON.stringify(after) : null,
    ip_address: ipAddress
  }], session ? { session } : {});
}

async function createNotification({
  userId,
  portal,
  channel = 'IN_APP',
  title,
  message,
  entityType = null,
  entityId = null,
  session = null
}) {
  await Notification.create([{
    user_id: userId,
    portal,
    channel,
    title,
    message,
    entity_type: entityType,
    entity_id: entityId !== null && entityId !== undefined ? String(entityId) : null
  }], session ? { session } : {});
}

function tokenizeAreaText(value) {
  return String(value || '')
    .split(/[,&/|()]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

async function notifyScopedAdmins({
  city = '',
  zone = '',
  extraRoles = [],
  title,
  message,
  entityType = null,
  entityId = null,
  session = null
}) {
  const roles = Array.from(new Set(['SUPER_ADMIN', 'STATE_ADMIN', 'CITY_ADMIN', 'AREA_MANAGER', ...extraRoles]));
  const candidates = await User.find({
    portal: 'ADMIN',
    role_code: { $in: roles },
    status: 'ACTIVE'
  })
    .select('_id role_code assigned_state assigned_city assigned_zone')
    .lean();

  const cityTokens = tokenizeAreaText(city);
  const zoneTokens = tokenizeAreaText(zone);

  const recipients = candidates.filter((adm) => {
    if (adm.role_code === 'SUPER_ADMIN' || extraRoles.includes(adm.role_code)) return true;

    if (adm.role_code === 'STATE_ADMIN') {
      return adm.assigned_state ? textMatchesState(city, adm.assigned_state) : false;
    }

    if (adm.role_code === 'CITY_ADMIN' || adm.role_code === 'AREA_MANAGER') {
      const admCity = String(adm.assigned_city || '').trim().toLowerCase();
      if (admCity) {
        if (cityTokens.length === 0) return false;
        const cityMatch = cityTokens.some((ct) => ct === admCity || ct.includes(admCity) || admCity.includes(ct));
        if (!cityMatch) return false;
      }
      if (adm.role_code === 'AREA_MANAGER') {
        const admZoneTokens = tokenizeAreaText(adm.assigned_zone);
        if (admZoneTokens.length > 0) {
          if (zoneTokens.length === 0) return false;
          return admZoneTokens.some((az) => zoneTokens.some((zt) => zt.includes(az) || az.includes(zt)));
        }
      }
      return true;
    }
    return false;
  });

  if (recipients.length === 0) return;

  await Promise.all(
    recipients.map((adm) =>
      createNotification({
        userId: adm._id,
        portal: 'ADMIN',
        title,
        message,
        entityType,
        entityId,
        session
      })
    )
  );
}

module.exports = {
  writeAuditLog,
  createNotification,
  notifyScopedAdmins
};
