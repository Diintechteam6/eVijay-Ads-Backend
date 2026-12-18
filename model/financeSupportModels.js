const { mongoose, applySchemaOptions } = require('./base');

const partnerPayoutSchema = new mongoose.Schema({
  payout_code: { type: String, required: true, unique: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
  batch_label: { type: String, default: null },
  amount: { type: Number, required: true },
  payment_method: { type: String, enum: ['UPI', 'NEFT', 'IMPS', 'BANK_TRANSFER', 'CASH', 'CASHFREE'], required: true },
  transaction_reference: { type: String, required: true },
  paid_at: { type: Date, required: true },
  status: { type: String, enum: ['PROCESSING', 'PAID', 'FAILED'], default: 'PAID' },
  notes: { type: String, default: null },
  processed_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(partnerPayoutSchema);

const partnerEarningSchema = new mongoose.Schema({
  earning_code: { type: String, required: true, unique: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
  assignment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'VehicleAdAssignment', required: true },
  entry_type: { type: String, enum: ['DAILY_ACCRUAL', 'ADJUSTMENT', 'BONUS', 'DEDUCTION'], default: 'DAILY_ACCRUAL' },
  earning_date: { type: String, required: true },
  eligible_days: { type: Number, default: 1 },
  rate_applied: { type: Number, required: true },
  amount: { type: Number, required: true },
  policy_note: { type: String, default: null },
  payout_id: { type: mongoose.Schema.Types.ObjectId, ref: 'PartnerPayout', default: null },
  payout_status: { type: String, enum: ['PENDING', 'PAID', 'ON_HOLD'], default: 'PENDING' },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(partnerEarningSchema);
partnerEarningSchema.index({ partner_id: 1, assignment_id: 1, payout_status: 1 });

const clientInvoiceSchema = new mongoose.Schema({
  invoice_number: { type: String, required: true, unique: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  campaign_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Campaign', required: true },
  billing_period_start: { type: String, default: null },
  billing_period_end: { type: String, default: null },
  subtotal_amount: { type: Number, required: true },
  tax_percent: { type: Number, default: 18 },
  tax_amount: { type: Number, required: true },
  total_amount: { type: Number, required: true },
  paid_amount: { type: Number, default: 0 },
  status: { type: String, enum: ['DRAFT', 'ISSUED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'VOID'], default: 'ISSUED' },
  due_date: { type: String, default: null },
  notes: { type: String, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(clientInvoiceSchema);

const clientPaymentSchema = new mongoose.Schema({
  receipt_number: { type: String, required: true, unique: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  invoice_id: { type: mongoose.Schema.Types.ObjectId, ref: 'ClientInvoice', required: true },
  amount: { type: Number, required: true },
  payment_method: { type: String, required: true },
  transaction_reference: { type: String, required: true },
  received_at: { type: Date, required: true },
  notes: { type: String, default: null },
  recorded_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(clientPaymentSchema);

const supportTicketSchema = new mongoose.Schema({
  ticket_code: { type: String, required: true, unique: true },
  ticket_type: { type: String, enum: ['SUPPORT', 'AD_REQUEST', 'CLIENT_REQUEST'], default: 'SUPPORT' },
  category: {
    type: String,
    enum: ['NEW_AD', 'DAMAGED_COVER', 'REMOVED_COVER', 'GPS_ISSUE', 'VEHICLE_MAINTENANCE', 'PAYMENT_QUERY', 'ASSIGNMENT_REQUEST', 'OTHER'],
    required: true
  },
  source: { type: String, default: 'ADMIN' },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', default: null },
  vehicle_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', default: null },
  assignment_id: { type: mongoose.Schema.Types.ObjectId, ref: 'VehicleAdAssignment', default: null },
  priority: { type: String, enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'], default: 'MEDIUM' },
  status: { type: String, enum: ['OPEN', 'IN_PROGRESS', 'SCHEDULED', 'RESOLVED', 'CLOSED'], default: 'OPEN' },
  subject: { type: String, required: true },
  description: { type: String, default: null },
  assigned_to: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  call_notes: { type: String, default: null },
  visit_scheduled_at: { type: Date, default: null },
  resolution_notes: { type: String, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(supportTicketSchema);

const notificationSchema = new mongoose.Schema({
  user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  portal: { type: String, required: true },
  channel: { type: String, enum: ['IN_APP', 'PUSH', 'SMS', 'EMAIL'], default: 'IN_APP' },
  title: { type: String, required: true },
  message: { type: String, required: true },
  entity_type: { type: String, default: null },
  entity_id: { type: String, default: null },
  is_read: { type: Boolean, default: false }
});
applySchemaOptions(notificationSchema);

const auditLogSchema = new mongoose.Schema({
  actor_user_id: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  actor_role: { type: String, default: null },
  actor_name: { type: String, default: 'System' },
  action: { type: String, required: true },
  entity_type: { type: String, required: true },
  entity_id: { type: String, default: null },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', default: null },
  before_json: { type: String, default: null },
  after_json: { type: String, default: null },
  ip_address: { type: String, default: null }
});
applySchemaOptions(auditLogSchema);

const withdrawalRequestSchema = new mongoose.Schema({
  withdrawal_code: { type: String, required: true, unique: true },
  partner_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
  amount: { type: Number, required: true, min: 1 },
  payout_method: { type: String, enum: ['UPI', 'BANK', 'NEFT', 'IMPS', 'BANK_TRANSFER'], default: 'BANK' },
  payout_account_masked: { type: String, default: null },
  status: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAID'], default: 'PENDING' },
  idempotency_key: { type: String, default: null },
  requested_at: { type: Date, default: Date.now },
  reviewed_at: { type: Date, default: null },
  reviewed_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  paid_at: { type: Date, default: null },
  payment_method: { type: String, default: null },
  transaction_id: { type: String, default: null },
  rejection_reason: { type: String, default: null },
  notes: { type: String, default: null },
  payout_id: { type: mongoose.Schema.Types.ObjectId, ref: 'PartnerPayout', default: null }
});
applySchemaOptions(withdrawalRequestSchema);
withdrawalRequestSchema.index(
  { partner_id: 1, idempotency_key: 1 },
  { unique: true, partialFilterExpression: { idempotency_key: { $type: 'string' } } }
);

const cashfreeOrderSchema = new mongoose.Schema({
  order_id: { type: String, required: true, unique: true },
  cf_order_id: { type: String, default: null },
  payment_session_id: { type: String, default: null },
  purpose: { type: String, enum: ['WALLET_ADD', 'CAMPAIGN_BOOK', 'INVOICE_PAY'], required: true },
  client_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true, index: true },
  invoice_id: { type: mongoose.Schema.Types.ObjectId, ref: 'ClientInvoice', default: null },
  amount: { type: Number, required: true, min: 1 },
  status: { type: String, enum: ['CREATED', 'PAID', 'FAILED'], default: 'CREATED' },
  mode: { type: String, default: 'CASHFREE_PG' },
  cf_payment_id: { type: String, default: null },
  payment_method: { type: String, default: 'CASHFREE' },
  booking_payload: { type: mongoose.Schema.Types.Mixed, default: null },
  processed_at: { type: Date, default: null },
  created_by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }
});
applySchemaOptions(cashfreeOrderSchema);

module.exports = {
  PartnerPayout: mongoose.model('PartnerPayout', partnerPayoutSchema, 'partner_payouts'),
  PartnerEarning: mongoose.model('PartnerEarning', partnerEarningSchema, 'partner_earnings'),
  ClientInvoice: mongoose.model('ClientInvoice', clientInvoiceSchema, 'client_invoices'),
  ClientPayment: mongoose.model('ClientPayment', clientPaymentSchema, 'client_payments'),
  SupportTicket: mongoose.model('SupportTicket', supportTicketSchema, 'support_tickets'),
  Notification: mongoose.model('Notification', notificationSchema, 'notifications'),
  AuditLog: mongoose.model('AuditLog', auditLogSchema, 'audit_logs'),
  WithdrawalRequest: mongoose.model('WithdrawalRequest', withdrawalRequestSchema, 'withdrawal_requests'),
  CashfreeOrder: mongoose.model('CashfreeOrder', cashfreeOrderSchema, 'cashfree_orders')
};
