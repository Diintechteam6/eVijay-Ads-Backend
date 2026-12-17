const { withTransaction } = require('../config/db');
const { nextCode, isValidObjectId } = require('../utils/codes');
const { decryptText } = require('../utils/crypto');
const { writeAuditLog, createNotification } = require('../utils/audit');
const {
  syncAssignmentEarnings,
  addEarningAdjustment,
  createPartnerPayout,
  reviewWithdrawalRequest
} = require('../services/earningsService');
const { AppError } = require('../middleware/error');
const {
  getAdminStateScope,
  getAdminCityScope,
  getAdminZoneScope,
  textMatchesState,
  textMatchesCity,
  matchesZoneValue,
  buildScopeCityFilter,
  assertRecordInAdminScope
} = require('../utils/adminScope');
const {
  SupportTicket,
  Partner,
  VehicleAdAssignment,
  PartnerEarning,
  PartnerPayout,
  WithdrawalRequest,
  ClientInvoice,
  ClientPayment,
  Campaign,
  AuditLog,
  serialize
} = require('../model');

async function listTickets(req, res) {
  const { status, ticket_type, category, priority } = req.query;
  const stateScope = getAdminStateScope(req);
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const query = {};
  if (status) query.status = status;
  if (ticket_type) query.ticket_type = ticket_type;
  if (category) query.category = category;
  if (priority) query.priority = priority;

  const docs = await SupportTicket.find(query)
    .populate('partner_id', 'partner_code full_name mobile city operating_zone')
    .populate('vehicle_id', 'vehicle_code registration_number city operating_zone')
    .populate('client_id', 'company_name')
    .populate('assigned_to', 'name')
    .sort({ _id: -1 })
    .lean();

  const statusOrder = { OPEN: 1, IN_PROGRESS: 2, SCHEDULED: 3, RESOLVED: 4, CLOSED: 5 };
  const zoneTokens = zoneScope
    ? zoneScope.split(/[,&/|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    : [];
  const scopedDocs = (stateScope || cityScope || zoneScope)
    ? docs.filter((t) => {
        const ticketCity = t.vehicle_id?.city || t.partner_id?.city || '';
        if (stateScope && !textMatchesState(ticketCity, stateScope)) return false;
        if (cityScope && !textMatchesCity(ticketCity, cityScope)) return false;
        if (zoneScope) {
          const ticketZone = String(t.vehicle_id?.operating_zone || t.partner_id?.operating_zone || '').toLowerCase();
          return ticketZone && zoneTokens.some((tok) => ticketZone.includes(tok));
        }
        return true;
      })
    : docs;

  const tickets = scopedDocs
    .map((t) => ({
      ...serialize(t),
      partner_id: t.partner_id ? String(t.partner_id._id) : null,
      partner_code: t.partner_id?.partner_code,
      partner_name: t.partner_id?.full_name,
      partner_mobile: t.partner_id?.mobile,
      vehicle_id: t.vehicle_id ? String(t.vehicle_id._id) : null,
      vehicle_code: t.vehicle_id?.vehicle_code,
      registration_number: t.vehicle_id?.registration_number,
      city: t.vehicle_id?.city || t.partner_id?.city || null,
      client_id: t.client_id ? String(t.client_id._id) : null,
      client_name: t.client_id?.company_name,
      assigned_to: t.assigned_to ? String(t.assigned_to._id) : null,
      assigned_to_name: t.assigned_to?.name
    }))
    .sort((a, b) => (statusOrder[a.status] || 9) - (statusOrder[b.status] || 9));

  res.json({ tickets });
}

async function createTicket(req, res) {
  const {
    ticket_type = 'SUPPORT',
    category = 'OTHER',
    client_id = null,
    partner_id = null,
    vehicle_id = null,
    assignment_id = null,
    priority = 'MEDIUM',
    subject,
    description,
    assigned_to = null,
    visit_scheduled_at = null
  } = req.body || {};

  if (!subject) throw new AppError(400, 'Ticket subject is required');

  const ticketCode = await nextCode('support_tickets', 'TKT', 4);
  const doc = await SupportTicket.create({
    ticket_code: ticketCode,
    ticket_type,
    category,
    source: 'ADMIN',
    client_id: client_id || null,
    partner_id: partner_id || null,
    vehicle_id: vehicle_id || null,
    assignment_id: assignment_id || null,
    priority,
    status: 'OPEN',
    subject: subject.trim(),
    description: description || null,
    assigned_to: assigned_to || null,
    visit_scheduled_at: visit_scheduled_at ? new Date(visit_scheduled_at) : null,
    created_by: req.user._id
  });

  const ticket = serialize(doc);
  await writeAuditLog({
    actor: req.user,
    action: 'TICKET_CREATED',
    entityType: 'support_tickets',
    entityId: ticket.id,
    clientId: client_id || null,
    after: ticket
  });

  res.status(201).json({ ticket });
}

async function updateTicket(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Support ticket not found');
  const { status, priority, assigned_to, call_notes, visit_scheduled_at, resolution_notes } = req.body || {};

  const existing = await SupportTicket.findById(id)
    .populate('partner_id', 'city operating_zone')
    .populate('vehicle_id', 'city operating_zone');
  if (!existing) throw new AppError(404, 'Support ticket not found');
  const ticketCity = existing.vehicle_id?.city || existing.partner_id?.city || '';
  const ticketZone = existing.vehicle_id?.operating_zone || existing.partner_id?.operating_zone || '';
  assertRecordInAdminScope(req, ticketCity, 'support ticket', ticketZone);
  const before = serialize(existing);

  if (status) existing.status = status;
  if (priority) existing.priority = priority;
  if (assigned_to !== undefined) existing.assigned_to = assigned_to || null;
  if (call_notes !== undefined) existing.call_notes = call_notes;
  if (visit_scheduled_at !== undefined) existing.visit_scheduled_at = visit_scheduled_at ? new Date(visit_scheduled_at) : null;
  if (resolution_notes !== undefined) existing.resolution_notes = resolution_notes;
  await existing.save();

  const updated = serialize(existing);

  if (existing.partner_id) {
    const partner = await Partner.findById(existing.partner_id).lean();
    if (partner) {
      await createNotification({
        userId: partner.user_id,
        portal: 'PARTNER',
        title: `Ticket ${existing.ticket_code} Updated`,
        message: `Status: ${updated.status}${updated.resolution_notes ? ` — ${updated.resolution_notes}` : ''}`,
        entityType: 'support_tickets',
        entityId: updated.id
      });
    }
  }

  await writeAuditLog({
    actor: req.user,
    action: 'TICKET_UPDATED',
    entityType: 'support_tickets',
    entityId: id,
    clientId: existing.client_id,
    before,
    after: updated
  });

  res.json({ ticket: updated });
}

async function listPartnerEarnings(req, res) {
  const { partner_id, assignment_id, payout_status } = req.query;
  const query = {};
  if (partner_id && isValidObjectId(partner_id)) query.partner_id = partner_id;
  if (assignment_id && isValidObjectId(assignment_id)) query.assignment_id = assignment_id;
  if (payout_status) query.payout_status = payout_status;

  const partnerScopeFilter = buildScopeCityFilter(req);
  const zoneScope = getAdminZoneScope(req);
  const rawScopedPartners = await Partner.find(partnerScopeFilter)
    .select('partner_code full_name mobile city operating_zone payout_masked payout_method payout_encrypted')
    .lean();
  const scopedPartners = zoneScope
    ? rawScopedPartners.filter((p) => matchesZoneValue(p.operating_zone, zoneScope))
    : rawScopedPartners;
  const scopedPartnerIds = scopedPartners.map((p) => p._id);
  const hasPartnerScope = Object.keys(partnerScopeFilter).length > 0 || Boolean(zoneScope);
  if (hasPartnerScope && !query.partner_id) {
    query.partner_id = { $in: scopedPartnerIds };
  }
  const earningScopeQuery = hasPartnerScope
    ? { partner_id: { $in: scopedPartnerIds } }
    : {};

  const [rows, allEarnings] = await Promise.all([
    PartnerEarning.find(query)
      .populate('partner_id', 'partner_code full_name payout_masked')
      .populate('vehicle_id', 'vehicle_code')
      .populate({
        path: 'assignment_id',
        select: 'assignment_code campaign_id client_id',
        populate: [
          { path: 'campaign_id', select: 'name' },
          { path: 'client_id', select: 'company_name brand_name' }
        ]
      })
      .populate('payout_id', 'payout_code transaction_reference')
      .sort({ earning_date: -1, _id: -1 })
      .limit(300)
      .lean(),
    PartnerEarning.find(earningScopeQuery).select('partner_id entry_type amount payout_status').lean()
  ]);
  const allPartners = scopedPartners;

  const earnings = rows.map((e) => ({
    ...serialize(e),
    partner_id: String(e.partner_id?._id || e.partner_id),
    partner_code: e.partner_id?.partner_code,
    partner_name: e.partner_id?.full_name,
    payout_masked: e.partner_id?.payout_masked,
    vehicle_code: e.vehicle_id?.vehicle_code,
    assignment_code: e.assignment_id?.assignment_code,
    campaign_name: e.assignment_id?.campaign_id?.name,
    shop_name: e.assignment_id?.client_id?.brand_name || e.assignment_id?.client_id?.company_name || null,
    payout_code: e.payout_id?.payout_code,
    payout_reference: e.payout_id?.transaction_reference
  }));

  const partnerSummaries = allPartners
    .map((p) => {
      const pid = String(p._id);
      const pRows = allEarnings.filter((r) => String(r.partner_id) === pid);
      let gross = 0;
      let pending = 0;
      let paid = 0;
      for (const r of pRows) {
        const val = r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount);
        gross += val;
        if (r.payout_status === 'PENDING') pending += val;
        if (r.payout_status === 'PAID') paid += val;
      }
      return {
        partner_id: pid,
        partner_code: p.partner_code,
        full_name: p.full_name,
        mobile: p.mobile,
        payout_method: p.payout_method || 'UPI',
        payout_masked: p.payout_masked,
        payout_account: decryptText(p.payout_encrypted) || p.payout_masked || null,
        gross_earned: Number(gross.toFixed(2)),
        pending_payout: Number(pending.toFixed(2)),
        paid_amount: Number(paid.toFixed(2))
      };
    })
    .filter((s) => s.gross_earned > 0 || s.pending_payout > 0)
    .sort((a, b) => b.pending_payout - a.pending_payout);

  res.json({ earnings, partner_summaries: partnerSummaries });
}

async function syncAllActiveEarnings(req, res) {
  const { target_date, assignment_id } = req.body || {};

  const summary = await withTransaction(async (session) => {
    let targetAssignments;
    if (assignment_id) {
      if (!isValidObjectId(assignment_id)) throw new AppError(404, 'Assignment not found');
      targetAssignments = await VehicleAdAssignment.find({ _id: assignment_id }).select('_id').session(session || null).lean();
    } else {
      targetAssignments = await VehicleAdAssignment.find({ status: 'ACTIVE' }).select('_id').session(session || null).lean();
    }

    let totalDays = 0;
    let totalAmount = 0;
    for (const a of targetAssignments) {
      const r = await syncAssignmentEarnings(a._id, target_date || null, req.user, session);
      totalDays += r.accrued_days;
      totalAmount += r.added_amount;
    }
    return {
      processed_assignments: targetAssignments.length,
      accrued_days: totalDays,
      added_amount: Number(totalAmount.toFixed(2))
    };
  });

  res.json(summary);
}

async function adjustEarning(req, res) {
  const { assignment_id, entry_type, amount, policy_note } = req.body || {};
  if (!isValidObjectId(assignment_id)) throw new AppError(404, 'Assignment not found');
  const created = await addEarningAdjustment({
    assignmentId: assignment_id,
    entryType: entry_type,
    amount,
    policyNote: policy_note,
    actor: req.user
  });
  res.status(201).json({ earning: created });
}

async function listPayouts(req, res) {
  const docs = await PartnerPayout.find()
    .populate('partner_id', 'partner_code full_name payout_masked city operating_zone')
    .populate('processed_by', 'name')
    .sort({ _id: -1 })
    .lean();

  const stateScope = getAdminStateScope(req);
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const scopedDocs = (stateScope || cityScope || zoneScope)
    ? docs.filter((p) => {
        const c = p.partner_id?.city || '';
        if (stateScope && !textMatchesState(c, stateScope)) return false;
        if (cityScope && !textMatchesCity(c, cityScope)) return false;
        if (zoneScope && !matchesZoneValue(p.partner_id?.operating_zone, zoneScope)) return false;
        return true;
      })
    : docs;

  const payouts = scopedDocs.map((p) => ({
    ...serialize(p),
    partner_id: String(p.partner_id?._id || p.partner_id),
    partner_code: p.partner_id?.partner_code,
    partner_name: p.partner_id?.full_name,
    payout_masked: p.partner_id?.payout_masked,
    processed_by_name: p.processed_by?.name
  }));
  res.json({ payouts });
}

async function processPayout(req, res) {
  const { partner_id, earning_ids, amount, payment_method, transaction_reference, paid_at, batch_label, notes } = req.body || {};
  if (!isValidObjectId(partner_id)) throw new AppError(404, 'Partner not found');
  const partner = await Partner.findById(partner_id).select('city operating_zone').lean();
  if (!partner) throw new AppError(404, 'Partner not found');
  assertRecordInAdminScope(req, partner.city, 'partner', partner.operating_zone);
  const payout = await createPartnerPayout({
    partnerId: partner_id,
    earningIds: earning_ids,
    amount,
    paymentMethod: payment_method,
    transactionReference: transaction_reference,
    paidAt: paid_at,
    batchLabel: batch_label,
    notes,
    actor: req.user
  });
  res.status(201).json({ payout });
}

async function listInvoices(req, res) {
  const { client_id, status } = req.query;
  const query = {};
  if (client_id && isValidObjectId(client_id)) query.client_id = client_id;
  if (status) query.status = status;

  const stateScope = getAdminStateScope(req);
  const cityScope = getAdminCityScope(req);
  const [invDocs, payDocs] = await Promise.all([
    ClientInvoice.find(query)
      .populate('client_id', 'company_name client_code gstin city')
      .populate('campaign_id', 'name campaign_code city')
      .sort({ _id: -1 })
      .lean(),
    ClientPayment.find()
      .populate('invoice_id', 'invoice_number')
      .populate('client_id', 'company_name city')
      .sort({ _id: -1 })
      .limit(100)
      .lean()
  ]);

  const scopedInvDocs = (stateScope || cityScope)
    ? invDocs.filter((inv) => {
        const c = inv.campaign_id?.city || inv.client_id?.city || '';
        if (stateScope && !textMatchesState(c, stateScope)) return false;
        if (cityScope && !textMatchesCity(c, cityScope)) return false;
        return true;
      })
    : invDocs;
  const scopedPayDocs = (stateScope || cityScope)
    ? payDocs.filter((p) => {
        const c = p.client_id?.city || '';
        if (stateScope && !textMatchesState(c, stateScope)) return false;
        if (cityScope && !textMatchesCity(c, cityScope)) return false;
        return true;
      })
    : payDocs;

  const invoices = scopedInvDocs.map((inv) => ({
    ...serialize(inv),
    client_id: String(inv.client_id?._id || inv.client_id),
    client_name: inv.client_id?.company_name,
    client_code: inv.client_id?.client_code,
    gstin: inv.client_id?.gstin,
    campaign_id: String(inv.campaign_id?._id || inv.campaign_id),
    campaign_name: inv.campaign_id?.name,
    campaign_code: inv.campaign_id?.campaign_code,
    outstanding_balance: Number((Number(inv.total_amount) - Number(inv.paid_amount)).toFixed(2))
  }));

  const receipts = scopedPayDocs.map((p) => ({
    ...serialize(p),
    invoice_number: p.invoice_id?.invoice_number,
    client_name: p.client_id?.company_name
  }));

  res.json({ invoices, receipts });
}

async function createInvoice(req, res) {
  const {
    client_id,
    campaign_id,
    billing_period_start,
    billing_period_end,
    subtotal_amount,
    tax_percent = 18,
    due_date,
    notes
  } = req.body || {};

  if (!client_id || !campaign_id || subtotal_amount === undefined) {
    throw new AppError(400, 'client_id, campaign_id, and subtotal_amount are required');
  }
  if (!isValidObjectId(client_id) || !isValidObjectId(campaign_id)) {
    throw new AppError(404, 'Campaign or client not found');
  }

  const sub = Number(subtotal_amount);
  const taxPct = Number(tax_percent);
  if (!Number.isFinite(sub) || sub <= 0) {
    throw new AppError(400, 'subtotal_amount must be greater than zero');
  }

  const campaign = await Campaign.findOne({ _id: campaign_id, client_id }).lean();
  if (!campaign) {
    throw new AppError(404, 'Campaign not found for this client');
  }

  const taxAmount = Number(((sub * taxPct) / 100).toFixed(2));
  const totalAmount = Number((sub + taxAmount).toFixed(2));
  const invNumber = await nextCode('client_invoices', 'INV-2026', 4);

  const invDoc = await ClientInvoice.create({
    invoice_number: invNumber,
    client_id,
    campaign_id,
    billing_period_start: billing_period_start || campaign.start_date,
    billing_period_end: billing_period_end || campaign.end_date,
    subtotal_amount: sub,
    tax_percent: taxPct,
    tax_amount: taxAmount,
    total_amount: totalAmount,
    due_date: due_date || null,
    notes: notes || null,
    created_by: req.user._id
  });

  const invoice = serialize(invDoc);
  await writeAuditLog({
    actor: req.user,
    action: 'CLIENT_INVOICE_CREATED',
    entityType: 'client_invoices',
    entityId: invoice.id,
    clientId: client_id,
    after: invoice
  });

  res.status(201).json({ invoice });
}

async function recordInvoicePayment(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Invoice not found');
  const { amount, payment_method = 'NEFT', transaction_reference, received_at, notes } = req.body || {};
  const payAmount = Number(amount);

  if (!Number.isFinite(payAmount) || payAmount <= 0 || !transaction_reference) {
    throw new AppError(400, 'Valid positive amount and transaction_reference are required');
  }

  const result = await withTransaction(async (session) => {
    const inv = await ClientInvoice.findById(id).session(session || null);
    if (!inv) throw new AppError(404, 'Invoice not found');
    if (inv.status === 'VOID') throw new AppError(400, 'Cannot record payment on void invoice');

    const remaining = Number((inv.total_amount - inv.paid_amount).toFixed(2));
    if (payAmount > remaining + 0.01) {
      throw new AppError(400, `Payment ₹${payAmount} exceeds remaining balance ₹${remaining}`);
    }

    const before = { paid_amount: inv.paid_amount, status: inv.status };
    const receiptNumber = await nextCode('client_payments', 'RCPT', 4, session);
    const [recDoc] = await ClientPayment.create([{
      receipt_number: receiptNumber,
      client_id: inv.client_id,
      invoice_id: inv._id,
      amount: payAmount,
      payment_method,
      transaction_reference: transaction_reference.trim(),
      received_at: received_at ? new Date(received_at) : new Date(),
      notes: notes || null,
      recorded_by: req.user._id
    }], session ? { session } : {});

    inv.paid_amount = Number((inv.paid_amount + payAmount).toFixed(2));
    inv.status = inv.paid_amount >= inv.total_amount - 0.01 ? 'PAID' : 'PARTIALLY_PAID';
    await inv.save(session ? { session } : {});

    const updatedInvoice = serialize(inv);
    const receipt = serialize(recDoc);

    await writeAuditLog({
      actor: req.user,
      action: 'CLIENT_PAYMENT_RECORDED',
      entityType: 'client_payments',
      entityId: receipt.id,
      clientId: inv.client_id,
      before,
      after: { invoice: updatedInvoice, receipt },
      session
    });

    return { invoice: updatedInvoice, receipt };
  });

  res.status(201).json(result);
}

async function listWithdrawals(req, res) {
  const { status, partner_id } = req.query;
  const query = {};
  if (status) query.status = status;
  if (partner_id && isValidObjectId(partner_id)) query.partner_id = partner_id;

  const docs = await WithdrawalRequest.find(query)
    .populate('partner_id', 'partner_code full_name mobile city operating_zone payout_masked payout_method payout_encrypted')
    .populate('reviewed_by', 'name')
    .sort({ _id: -1 })
    .lean();

  const stateScope = getAdminStateScope(req);
  const cityScope = getAdminCityScope(req);
  const zoneScope = getAdminZoneScope(req);
  const scopedDocs = (stateScope || cityScope || zoneScope)
    ? docs.filter((w) => {
        const c = w.partner_id?.city || '';
        if (stateScope && !textMatchesState(c, stateScope)) return false;
        if (cityScope && !textMatchesCity(c, cityScope)) return false;
        if (zoneScope && !matchesZoneValue(w.partner_id?.operating_zone, zoneScope)) return false;
        return true;
      })
    : docs;

  const withdrawals = scopedDocs.map((w) => ({
    ...serialize(w),
    partner_id: String(w.partner_id?._id || w.partner_id),
    partner_code: w.partner_id?.partner_code,
    partner_name: w.partner_id?.full_name,
    partner_mobile: w.partner_id?.mobile,
    payout_masked: w.partner_id?.payout_masked,
    payout_account: decryptText(w.partner_id?.payout_encrypted) || w.partner_id?.payout_masked || null,
    reviewed_by_name: w.reviewed_by?.name || null
  }));
  res.json({ withdrawals });
}

async function updateWithdrawalStatus(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Withdrawal request not found');
  const existingW = await WithdrawalRequest.findById(id).populate('partner_id', 'city operating_zone').lean();
  if (!existingW) throw new AppError(404, 'Withdrawal request not found');
  assertRecordInAdminScope(req, existingW.partner_id?.city, 'withdrawal request', existingW.partner_id?.operating_zone);
  const { action, payment_method, transaction_id, rejection_reason, notes } = req.body || {};

  const updated = await reviewWithdrawalRequest({
    withdrawalId: id,
    action,
    paymentMethod: payment_method,
    transactionId: transaction_id,
    rejectionReason: rejection_reason,
    notes,
    actor: req.user
  });
  res.json({ withdrawal: updated });
}

async function listAuditLogs(req, res) {
  const { entity_type, client_id, limit = 100 } = req.query;
  const query = {};
  if (entity_type) query.entity_type = entity_type;
  if (client_id && isValidObjectId(client_id)) query.client_id = client_id;
  const logs = await AuditLog.find(query).sort({ _id: -1 }).limit(Number(limit)).lean();
  res.json({ audit_logs: logs.map(serialize) });
}

async function deleteTicket(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Ticket not found');
  const ticket = await SupportTicket.findById(id).populate('partner_id', 'city operating_zone').populate('vehicle_id', 'city operating_zone');
  if (!ticket) throw new AppError(404, 'Ticket not found');
  assertRecordInAdminScope(
    req,
    ticket.vehicle_id?.city || ticket.partner_id?.city,
    'support ticket',
    ticket.vehicle_id?.operating_zone || ticket.partner_id?.operating_zone
  );
  await SupportTicket.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_TICKET_DELETED',
    entityType: 'support_ticket',
    entityId: id,
    before: serialize(ticket)
  });
  res.json({ deleted: true, id });
}

async function deleteWithdrawal(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Withdrawal request not found');
  const w = await WithdrawalRequest.findById(id).populate('partner_id', 'city operating_zone');
  if (!w) throw new AppError(404, 'Withdrawal request not found');
  assertRecordInAdminScope(req, w.partner_id?.city, 'withdrawal request', w.partner_id?.operating_zone);
  if (['APPROVED', 'PAID'].includes(w.status)) {
    throw new AppError(409, 'Cannot delete approved or paid withdrawal records');
  }
  await WithdrawalRequest.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_WITHDRAWAL_DELETED',
    entityType: 'withdrawal_request',
    entityId: id,
    before: serialize(w)
  });
  res.json({ deleted: true, id });
}

async function deleteInvoice(req, res) {
  const { id } = req.params;
  if (!isValidObjectId(id)) throw new AppError(404, 'Invoice not found');
  const inv = await ClientInvoice.findById(id).populate('client_id', 'city').populate('campaign_id', 'city');
  if (!inv) throw new AppError(404, 'Invoice not found');
  assertRecordInAdminScope(req, inv.campaign_id?.city || inv.client_id?.city, 'invoice');
  if (Number(inv.paid_amount || 0) > 0) {
    throw new AppError(409, 'Cannot delete an invoice that already has recorded payments');
  }
  await ClientInvoice.deleteOne({ _id: id });
  await writeAuditLog({
    actor: req.user,
    action: 'ADMIN_INVOICE_DELETED',
    entityType: 'client_invoice',
    entityId: id,
    clientId: inv.client_id,
    before: serialize(inv)
  });
  res.json({ deleted: true, id });
}

module.exports = {
  listTickets,
  createTicket,
  updateTicket,
  deleteTicket,
  listPartnerEarnings,
  syncAllActiveEarnings,
  adjustEarning,
  listPayouts,
  processPayout,
  listWithdrawals,
  updateWithdrawalStatus,
  deleteWithdrawal,
  listInvoices,
  createInvoice,
  recordInvoicePayment,
  deleteInvoice,
  listAuditLogs
};