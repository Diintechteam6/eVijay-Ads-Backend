const { withTransaction } = require('../config/db');
const env = require('../config/env');
const { nextCode, isValidObjectId } = require('../utils/codes');
const { decryptText } = require('../utils/crypto');
const { writeAuditLog, notifyScopedAdmins } = require('../utils/audit');
const { emitRealtimeEvent } = require('../utils/realtime');
const { assertRecordInAdminScope } = require('../utils/adminScope');
const { AppError } = require('../middleware/error');
const { createPartnerPayout, reviewWithdrawalRequest } = require('../services/earningsService');
const {
  isCashfreePgConfigured,
  isCashfreePayoutConfigured,
  createCashfreeOrder,
  fetchCashfreeOrderStatus,
  executeCashfreePayout
} = require('../utils/cashfree');
const {
  Client,
  ClientCreditTransaction,
  ClientInvoice,
  ClientPayment,
  SupportTicket,
  CampaignBroadcast,
  Partner,
  WithdrawalRequest,
  CashfreeOrder,
  serialize
} = require('../model');

async function getCashfreeConfig(_req, res) {
  res.json({
    pg_configured: isCashfreePgConfigured(),
    payout_configured: isCashfreePayoutConfigured(),
    env: env.CASHFREE_ENV
  });
}

async function createClientCashfreeOrder(req, res) {
  const { purpose, amount, invoice_id, booking_payload, return_url } = req.body || {};
  const allowedPurposes = ['WALLET_ADD', 'CAMPAIGN_BOOK', 'INVOICE_PAY'];
  if (!allowedPurposes.includes(purpose)) {
    throw new AppError(400, 'Invalid Cashfree order purpose');
  }

  const client = await Client.findById(req.clientId);
  if (!client) throw new AppError(404, 'Client not found');

  let finalAmount = Number(amount);
  let resolvedInvoiceId = null;

  if (purpose === 'INVOICE_PAY') {
    if (!isValidObjectId(invoice_id)) throw new AppError(400, 'Valid invoice_id is required');
    const inv = await ClientInvoice.findOne({ _id: invoice_id, client_id: req.clientId });
    if (!inv) throw new AppError(404, 'Invoice not found');
    if (inv.status === 'VOID' || inv.status === 'PAID') {
      throw new AppError(400, 'Invoice is already paid or void');
    }
    const remaining = Number((Number(inv.total_amount || 0) - Number(inv.paid_amount || 0)).toFixed(2));
    if (remaining <= 0) throw new AppError(400, 'No outstanding balance on this invoice');
    finalAmount = Number.isFinite(finalAmount) && finalAmount > 0 ? Math.min(finalAmount, remaining) : remaining;
    resolvedInvoiceId = inv._id;
  } else if (purpose === 'CAMPAIGN_BOOK') {
    const bp = booking_payload || {};
    const needed = Math.round(Number(bp.vehicles_needed));
    const days = Math.round(Number(bp.duration_days));
    const cost = Math.round(Number(bp.total_cost));
    if (!bp.city || !Number.isFinite(needed) || needed < 1 || !Number.isFinite(days) || days < 1 || !Number.isFinite(cost) || cost < 1) {
      throw new AppError(400, 'city, vehicles_needed, duration_days, and total_cost are required in booking_payload');
    }
    finalAmount = cost;
  } else {
    if (!Number.isFinite(finalAmount) || finalAmount < 1) {
      throw new AppError(400, 'Please enter a valid amount greater than 0');
    }
  }

  const orderId = `EVJ_${Date.now()}_${Math.floor(1000 + Math.random() * 9000)}`;
  const cfOrder = await createCashfreeOrder({
    orderId,
    amount: finalAmount,
    customerId: String(client._id),
    customerName: client.contact_person || client.company_name,
    customerEmail: client.email,
    customerPhone: client.mobile || req.user?.mobile,
    returnUrl: return_url || undefined,
    orderNote: `${purpose} - ${client.company_name}`
  });

  const orderDoc = await CashfreeOrder.create({
    order_id: orderId,
    cf_order_id: cfOrder.cf_order_id || null,
    payment_session_id: cfOrder.payment_session_id,
    purpose,
    client_id: client._id,
    invoice_id: resolvedInvoiceId,
    amount: Number(finalAmount.toFixed(2)),
    status: 'CREATED',
    mode: cfOrder.mode,
    booking_payload: purpose === 'CAMPAIGN_BOOK' ? booking_payload : null,
    created_by: req.user._id
  });

  res.status(201).json({
    order: serialize(orderDoc),
    payment_session_id: cfOrder.payment_session_id,
    order_id: orderId,
    cashfree_env: cfOrder.cashfree_env,
    mode: cfOrder.mode
  });
}

async function verifyClientCashfreeOrder(req, res) {
  const { order_id } = req.body || {};
  if (!order_id) throw new AppError(400, 'order_id is required');

  const existingOrder = await CashfreeOrder.findOne({ order_id: String(order_id).trim(), client_id: req.clientId });
  if (!existingOrder) throw new AppError(404, 'Cashfree order not found');

  if (existingOrder.status === 'PAID' && existingOrder.processed_at) {
    const client = await Client.findById(req.clientId).lean();
    return res.json({
      verified: true,
      already_processed: true,
      order: serialize(existingOrder),
      wallet_amount: Number(client?.wallet_amount || 0),
      credit_balance: Number(client?.credit_balance || 0)
    });
  }

  const cfStatus = await fetchCashfreeOrderStatus(existingOrder.order_id);
  if (cfStatus.order_status !== 'PAID') {
    if (['EXPIRED', 'TERMINATED', 'CANCELLED'].includes(cfStatus.order_status)) {
      existingOrder.status = 'FAILED';
      await existingOrder.save();
    }
    throw new AppError(400, `Payment not completed yet (Status: ${cfStatus.order_status})`);
  }

  const outcome = await withTransaction(async (session) => {
    const order = await CashfreeOrder.findById(existingOrder._id).session(session || null);
    if (order.status === 'PAID' && order.processed_at) {
      const client = await Client.findById(req.clientId).session(session || null);
      return { already_processed: true, order, client };
    }

    const client = await Client.findById(req.clientId).session(session || null);
    if (!client) throw new AppError(404, 'Client not found');

    const cfRef = cfStatus.cf_payment_id || order.order_id;
    const payMethod = cfStatus.payment_method || 'CASHFREE';
    let extra = {};

    if (order.purpose === 'WALLET_ADD') {
      client.wallet_amount = Number((Number(client.wallet_amount || 0) + order.amount).toFixed(2));
      await client.save(session ? { session } : {});

      const txCode = await nextCode('client_credit_transactions', 'CRD', 4, session);
      const [txDoc] = await ClientCreditTransaction.create([{
        tx_code: txCode,
        client_id: client._id,
        tx_type: 'ADD_AMOUNT',
        amount_inr: order.amount,
        credits: 0,
        conversion_rate: 1,
        payment_method: payMethod,
        reference: cfRef,
        note: `Cashfree payment (${order.order_id}) added to wallet`,
        created_by: req.user._id
      }], session ? { session } : {});
      extra.transaction = serialize(txDoc);
    } else if (order.purpose === 'INVOICE_PAY') {
      const inv = await ClientInvoice.findOne({ _id: order.invoice_id, client_id: client._id }).session(session || null);
      if (!inv) throw new AppError(404, 'Invoice not found');
      const receiptNumber = await nextCode('client_payments', 'RCPT', 4, session);
      const [recDoc] = await ClientPayment.create([{
        receipt_number: receiptNumber,
        client_id: client._id,
        invoice_id: inv._id,
        amount: order.amount,
        payment_method: payMethod,
        transaction_reference: cfRef,
        received_at: new Date(),
        notes: `Paid via Cashfree (${order.order_id})`,
        recorded_by: req.user._id
      }], session ? { session } : {});
      inv.paid_amount = Number((Number(inv.paid_amount || 0) + order.amount).toFixed(2));
      inv.status = inv.paid_amount + 0.01 >= inv.total_amount ? 'PAID' : 'PARTIALLY_PAID';
      await inv.save(session ? { session } : {});
      extra.receipt = serialize(recDoc);
      extra.invoice = serialize(inv);
    } else if (order.purpose === 'CAMPAIGN_BOOK') {
      const bp = order.booking_payload || {};
      const needed = Math.round(Number(bp.vehicles_needed));
      const days = Math.round(Number(bp.duration_days));
      const cost = order.amount;

      const txCode = await nextCode('client_credit_transactions', 'CRD', 4, session);
      await ClientCreditTransaction.create([{
        tx_code: txCode,
        client_id: client._id,
        tx_type: 'CAMPAIGN_DEBIT',
        amount_inr: cost,
        credits: cost,
        conversion_rate: 1,
        payment_method: payMethod,
        reference: cfRef,
        note: `Cashfree direct payment (${order.order_id}) for ${needed} E-Rickshaws × ${days} Days in ${bp.city}`,
        created_by: req.user._id
      }], session ? { session } : {});

      const ticketCode = await nextCode('support_tickets', 'TKT', 4, session);
      const titleFinal = String(bp.campaign_title || '').trim() || `${client.company_name} (${bp.city} · ${needed} E-Rickshaws)`;
      const [ticketDoc] = await SupportTicket.create([{
        ticket_code: ticketCode,
        ticket_type: 'CLIENT_REQUEST',
        category: 'ASSIGNMENT_REQUEST',
        source: 'CLIENT_PORTAL',
        client_id: client._id,
        priority: 'HIGH',
        status: 'OPEN',
        subject: bp.subject || `[Paid Campaign · ${bp.city}] ${titleFinal}`,
        description: bp.description || `${needed} E-Rickshaws × ${days} Days in ${bp.city} | Paid via Cashfree: ₹${cost}`,
        created_by: req.user._id
      }], session ? { session } : {});

      const broadcastCode = await nextCode('campaign_broadcasts', 'BRD', 4, session);
      const [broadcastDoc] = await CampaignBroadcast.create([{
        broadcast_code: broadcastCode,
        ticket_code: ticketCode,
        client_id: client._id,
        campaign_title: titleFinal,
        city: String(bp.city).trim(),
        ad_locations: Array.isArray(bp.ad_locations) ? bp.ad_locations.map(String) : [],
        vehicles_needed: needed,
        duration_days: days,
        total_paid_credits: cost,
        status: 'PENDING_BROADCAST',
        created_by: req.user._id
      }], session ? { session } : {});

      extra.ticket = serialize(ticketDoc);
      extra.broadcast = serialize(broadcastDoc);
      extra._notify = {
        city: broadcastDoc.city,
        zone: (broadcastDoc.ad_locations || []).join(', '),
        companyName: client.company_name,
        cost,
        needed,
        days,
        broadcastId: broadcastDoc._id,
        broadcastCode: broadcastDoc.broadcast_code
      };
    }

    order.status = 'PAID';
    order.cf_payment_id = cfRef;
    order.payment_method = payMethod;
    order.processed_at = new Date();
    await order.save(session ? { session } : {});

    return { already_processed: false, order, client, extra };
  });

  if (outcome.extra?._notify) {
    const n = outcome.extra._notify;
    await notifyScopedAdmins({
      city: n.city,
      zone: n.zone,
      title: 'New Paid Campaign Request (Cashfree)',
      message: `${n.companyName} paid ₹${n.cost} via Cashfree for ${n.needed} E-Rickshaws in ${n.city} (${n.days} days).`,
      entityType: 'campaign_broadcasts',
      entityId: n.broadcastId
    });
    emitRealtimeEvent({
      portal: 'ADMIN',
      event: 'broadcast:new',
      payload: { broadcast_code: n.broadcastCode, city: n.city, vehicles_needed: n.needed }
    });
    delete outcome.extra._notify;
  }

  await writeAuditLog({
    actor: req.user,
    action: `CASHFREE_${existingOrder.purpose}_PAID`,
    entityType: 'cashfree_orders',
    entityId: String(outcome.order._id),
    clientId: outcome.client._id,
    after: { order_id: outcome.order.order_id, amount: outcome.order.amount, cf_payment_id: outcome.order.cf_payment_id }
  });

  res.json({
    verified: true,
    already_processed: outcome.already_processed,
    order: serialize(outcome.order),
    wallet_amount: Number(outcome.client.wallet_amount || 0),
    credit_balance: Number(outcome.client.credit_balance || 0),
    ...(outcome.extra || {})
  });
}

async function executeAdminWithdrawalCashfreePayout(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Withdrawal request not found');

  const w = await WithdrawalRequest.findById(id).populate('partner_id').lean();
  if (!w) throw new AppError(404, 'Withdrawal request not found');
  assertRecordInAdminScope(req, w.partner_id?.city, 'withdrawal request', w.partner_id?.operating_zone);

  if (!['PENDING', 'APPROVED'].includes(w.status)) {
    throw new AppError(400, `Withdrawal is already ${w.status}`);
  }

  const partner = w.partner_id;
  if (!partner) throw new AppError(404, 'Partner not found');

  const upiId = decryptText(partner.upi_id_encrypted) || (partner.payout_method === 'UPI' ? decryptText(partner.payout_encrypted) : '');
  const bankAccount = decryptText(partner.bank_account_number_encrypted);
  const ifsc = decryptText(partner.bank_ifsc_encrypted);
  const method = w.payout_method === 'UPI' ? 'UPI' : 'BANK';

  const transferId = `EVJW_${w.withdrawal_code}_${Date.now().toString().slice(-6)}`;
  const cfPayout = await executeCashfreePayout({
    transferId,
    amount: w.amount,
    beneName: partner.full_name,
    benePhone: partner.mobile,
    payoutMethod: method,
    upiId,
    bankAccount,
    ifsc,
    remarks: `Withdrawal ${w.withdrawal_code}`
  });

  const updated = await reviewWithdrawalRequest({
    withdrawalId: id,
    actorUser: req.user,
    action: 'MARK_PAID',
    paymentMethod: 'CASHFREE',
    transactionId: cfPayout.utr || cfPayout.reference_id,
    notes: `${req.body?.notes ? `${req.body.notes} · ` : ''}Cashfree Payout (${cfPayout.mode}: ${cfPayout.transfer_id})`
  });

  res.json({
    withdrawal: updated,
    cashfree_payout: cfPayout
  });
}

async function executeAdminDirectCashfreePayout(req, res) {
  const { partner_id, earning_ids, amount, batch_label, notes } = req.body || {};
  if (!isValidObjectId(partner_id)) throw new AppError(400, 'Valid partner_id is required');

  const partner = await Partner.findById(partner_id).lean();
  if (!partner) throw new AppError(404, 'Partner not found');
  assertRecordInAdminScope(req, partner.city, 'partner payout', partner.operating_zone);

  const upiId = decryptText(partner.upi_id_encrypted) || (partner.payout_method === 'UPI' ? decryptText(partner.payout_encrypted) : '');
  const bankAccount = decryptText(partner.bank_account_number_encrypted);
  const ifsc = decryptText(partner.bank_ifsc_encrypted);
  const method = partner.payout_method === 'UPI' && upiId ? 'UPI' : 'BANK';

  const transferId = `EVJP_${partner.partner_code}_${Date.now().toString().slice(-6)}`;
  const cfPayout = await executeCashfreePayout({
    transferId,
    amount,
    beneName: partner.full_name,
    benePhone: partner.mobile,
    payoutMethod: method,
    upiId,
    bankAccount,
    ifsc,
    remarks: batch_label || `Partner Payout ${partner.partner_code}`
  });

  const payout = await createPartnerPayout({
    partnerId: partner_id,
    earningIds: earning_ids,
    amount,
    paymentMethod: 'CASHFREE',
    transactionReference: cfPayout.utr || cfPayout.reference_id,
    paidAt: new Date(),
    batchLabel: batch_label || 'Cashfree Payout',
    notes: `${notes ? `${notes} · ` : ''}Cashfree (${cfPayout.mode}: ${cfPayout.transfer_id})`,
    actorUser: req.user
  });

  res.status(201).json({
    payout,
    cashfree_payout: cfPayout
  });
}

module.exports = {
  getCashfreeConfig,
  createClientCashfreeOrder,
  verifyClientCashfreeOrder,
  executeAdminWithdrawalCashfreePayout,
  executeAdminDirectCashfreePayout
};
