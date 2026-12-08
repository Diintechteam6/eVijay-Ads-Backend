const { AuditLog, Notification } = require('../model');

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

module.exports = {
  writeAuditLog,
  createNotification
};
