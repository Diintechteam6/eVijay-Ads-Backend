const { mongoose, applySchemaOptions } = require('./base');

const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 }
});

const rolePermissionSchema = new mongoose.Schema({
  role_code: { type: String, required: true, unique: true },
  portal: { type: String, enum: ['ADMIN', 'CLIENT', 'PARTNER'], required: true },
  display_name: { type: String, required: true },
  permissions: { type: [String], default: [] },
  description: { type: String, default: '' }
});
applySchemaOptions(rolePermissionSchema);

const userSchema = new mongoose.Schema({
  user_uid: { type: String, required: true, unique: true },
  portal: { type: String, enum: ['ADMIN', 'CLIENT', 'PARTNER'], required: true },
  role_code: { type: String, required: true },
  assigned_state: { type: String, default: null },
  assigned_city: { type: String, default: null },
  assigned_zone: { type: String, default: null },
  name: { type: String, required: true },
  email: { type: String, default: null },
  email_lower: { type: String, default: null },
  mobile: { type: String, default: null },
  password_hash: { type: String, default: null },
  pin_hash: { type: String, default: null },
  google_id: { type: String, default: null },
  auth_provider: { type: String, enum: ['LOCAL', 'GOOGLE', 'BOTH'], default: 'LOCAL' },
  avatar_url: { type: String, default: null },
  two_factor_enabled: { type: Boolean, default: false },
  two_factor_secret: { type: String, default: null },
  status: { type: String, enum: ['ACTIVE', 'PENDING', 'SUSPENDED', 'INACTIVE', 'INVITED'], default: 'ACTIVE' },
  invite_token: { type: String, default: null },
  invite_expires_at: { type: Date, default: null },
  last_login_at: { type: Date, default: null }
});
applySchemaOptions(userSchema);
userSchema.pre('validate', function () {
  this.email_lower = this.email ? String(this.email).trim().toLowerCase() : null;
});
userSchema.index(
  { portal: 1, email_lower: 1 },
  { unique: true, partialFilterExpression: { email_lower: { $type: 'string' } } }
);
userSchema.index(
  { portal: 1, mobile: 1 },
  { unique: true, partialFilterExpression: { mobile: { $type: 'string' } } }
);
userSchema.index(
  { portal: 1, google_id: 1 },
  { unique: true, partialFilterExpression: { google_id: { $type: 'string' } } }
);

const userSessionSchema = new mongoose.Schema({
  session_id: { type: String, required: true, unique: true },
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  refresh_token_hash: { type: String, required: true },
  device_info: { type: String, default: null },
  ip_address: { type: String, default: null },
  revoked_at: { type: Date, default: null },
  expires_at: { type: Date, required: true }
});
applySchemaOptions(userSessionSchema);

const otpCodeSchema = new mongoose.Schema({
  portal: { type: String, required: true },
  identifier: { type: String, required: true },
  purpose: { type: String, default: 'LOGIN' },
  code_hash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  expires_at: { type: Date, required: true },
  consumed_at: { type: Date, default: null }
});
applySchemaOptions(otpCodeSchema);
otpCodeSchema.index({ portal: 1, identifier: 1, created_at: -1 });

const systemSettingSchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  value: { type: String, required: true },
  updated_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(systemSettingSchema);

module.exports = {
  Counter: mongoose.model('Counter', counterSchema, 'counters'),
  RolePermission: mongoose.model('RolePermission', rolePermissionSchema, 'roles_permissions'),
  User: mongoose.model('User', userSchema, 'users'),
  UserSession: mongoose.model('UserSession', userSessionSchema, 'user_sessions'),
  OtpCode: mongoose.model('OtpCode', otpCodeSchema, 'otp_codes'),
  SystemSetting: mongoose.model('SystemSetting', systemSettingSchema, 'system_settings')
};
