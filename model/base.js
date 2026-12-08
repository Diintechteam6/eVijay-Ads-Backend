const mongoose = require('mongoose');

function applySchemaOptions(schema) {
  schema.set('timestamps', { createdAt: 'created_at', updatedAt: 'updated_at' });
  const transform = (_doc, ret) => {
    if (ret._id !== undefined) {
      ret.id = String(ret._id);
    }
    delete ret.__v;
    return ret;
  };
  schema.set('toJSON', { virtuals: true, transform });
  schema.set('toObject', { virtuals: true, transform });
}

function serialize(doc) {
  if (!doc) return null;
  if (typeof doc.toObject === 'function') {
    return doc.toObject();
  }
  const obj = { ...doc };
  if (obj._id !== undefined && obj.id === undefined) {
    obj.id = String(obj._id);
  }
  delete obj.__v;
  return obj;
}

module.exports = {
  mongoose,
  applySchemaOptions,
  serialize
};
