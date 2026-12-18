const { withTransaction } = require('../config/db');
const { nextCode, reserveCodes } = require('../utils/codes');
const { writeAuditLog, createNotification, notifyScopedAdmins } = require('../utils/audit');
const { AppError } = require('../middleware/error');
const {
  VehicleAdAssignment,
  PartnerEarning,
  PartnerPayout,
  Partner,
  WithdrawalRequest,
  User,
  serialize
} = require('../model');

function toDateOnly(isoOrDate) {
  if (!isoOrDate) return null;
  if (isoOrDate instanceof Date) return isoOrDate.toISOString().slice(0, 10);
  return String(isoOrDate).slice(0, 10);
}

function inclusiveDaysBetween(startStr, endStr) {
  if (!startStr || !endStr) return 0;
  const start = new Date(`${toDateOnly(startStr)}T00:00:00Z`);
  const end = new Date(`${toDateOnly(endStr)}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  return Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
}

function enumerateDates(startDateStr, endDateStr) {
  const dates = [];
  const start = new Date(`${startDateStr}T00:00:00Z`);
  const end = new Date(`${endDateStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
    return dates;
  }
  const cur = new Date(start);
  while (cur <= end) {
    dates.push(cur.toISOString().slice(0, 10));
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return dates;
}

function computeAssignmentDayStats(assignment, accruedDays = null, accruedAmount = null, asOfDate = new Date()) {
  const totalValidDays = assignment.total_valid_days > 0
    ? assignment.total_valid_days
    : inclusiveDaysBetween(assignment.start_at, assignment.planned_end_at);

  const todayStr = toDateOnly(asOfDate);
  const startStr = toDateOnly(assignment.start_at);
  const plannedEndStr = toDateOnly(assignment.planned_end_at);
  const effectiveEndStr = assignment.actual_end_at
    ? toDateOnly(assignment.actual_end_at)
    : (todayStr < plannedEndStr ? todayStr : plannedEndStr);

  const elapsedDays = Math.min(totalValidDays, inclusiveDaysBetween(startStr, effectiveEndStr));
  const completedDays = accruedDays !== null ? Math.min(totalValidDays, Number(accruedDays)) : elapsedDays;

  const isClosed = ['STOPPED', 'COMPLETED', 'REPLACED', 'EXPIRED'].includes(assignment.status);
  const remainingDays = isClosed ? 0 : Math.max(0, Number((totalValidDays - completedDays).toFixed(2)));
  const dailyRate = Number(assignment.partner_daily_rate || 0);
  const earnedToDate = accruedAmount !== null
    ? Number(accruedAmount)
    : Number((completedDays * dailyRate).toFixed(2));
  const futureEarning = Number((remainingDays * dailyRate).toFixed(2));

  return {
    total_valid_days: totalValidDays,
    completed_days: Number(completedDays.toFixed(2)),
    remaining_days: remainingDays,
    earned_to_date: Number(earnedToDate.toFixed(2)),
    future_earning: futureEarning
  };
}

async function syncAssignmentEarnings(assignmentId, targetDateStr = null, actor = null, session = null) {
  const assignment = await VehicleAdAssignment.findById(assignmentId).session(session || null);
  if (!assignment) {
    throw new AppError(404, 'Assignment not found');
  }

  const todayStr = targetDateStr || new Date().toISOString().slice(0, 10);
  const startDate = toDateOnly(assignment.start_at);
  const plannedEnd = toDateOnly(assignment.planned_end_at);
  const actualEnd = assignment.actual_end_at ? toDateOnly(assignment.actual_end_at) : null;

  let effectiveEnd = todayStr;
  if (plannedEnd && plannedEnd < effectiveEnd) effectiveEnd = plannedEnd;
  if (actualEnd && actualEnd < effectiveEnd) effectiveEnd = actualEnd;

  if (assignment.status !== 'ACTIVE' && !actualEnd) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const allDates = enumerateDates(startDate, effectiveEnd);
  if (allDates.length === 0) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const existingRows = await PartnerEarning.find({
    assignment_id: assignment._id,
    entry_type: 'DAILY_ACCRUAL'
  }).select('earning_date').session(session || null).lean();
  const existingSet = new Set(existingRows.map((r) => r.earning_date));

  const missingDates = allDates.filter((d) => !existingSet.has(d));
  if (missingDates.length === 0) {
    return { accrued_days: 0, added_amount: 0 };
  }

  const codes = await reserveCodes('partner_earnings', 'ERN', missingDates.length, 5, session);
  let addedDays = 0;
  let addedAmount = 0;
  const docsToInsert = [];

  missingDates.forEach((d, idx) => {
    let eligibleDay = 1;
    let amount = Number(assignment.partner_daily_rate);

    if (assignment.earning_policy === 'PRORATED_HOURS' && actualEnd && d === actualEnd && assignment.actual_end_at) {
      const endDt = new Date(assignment.actual_end_at);
      const hours = Math.max(1, endDt.getUTCHours() + endDt.getUTCMinutes() / 60);
      if (hours < 24) {
        eligibleDay = Number((hours / 24).toFixed(2));
        amount = Number((assignment.partner_daily_rate * eligibleDay).toFixed(2));
      }
    }

    docsToInsert.push({
      earning_code: codes[idx],
      partner_id: assignment.partner_id,
      vehicle_id: assignment.vehicle_id,
      assignment_id: assignment._id,
      entry_type: 'DAILY_ACCRUAL',
      earning_date: d,
      eligible_days: eligibleDay,
      rate_applied: assignment.partner_daily_rate,
      amount,
      policy_note: `Policy: ${assignment.earning_policy} @ ₹${assignment.partner_daily_rate}/day`,
      created_by: actor ? (actor._id || actor.id) : null
    });
    addedDays += eligibleDay;
    addedAmount += amount;
  });

  if (docsToInsert.length > 0) {
    await PartnerEarning.insertMany(docsToInsert, session ? { session } : {});
    assignment.last_accrued_date = allDates[allDates.length - 1];
    await assignment.save(session ? { session } : {});
  }

  return {
    accrued_days: Number(addedDays.toFixed(2)),
    added_amount: Number(addedAmount.toFixed(2))
  };
}

async function getPartnerEarningsSummary(partnerId) {
  const [rows, payouts, withdrawals, assignments] = await Promise.all([
    PartnerEarning.find({ partner_id: partnerId }).lean(),
    PartnerPayout.find({ partner_id: partnerId, status: 'PAID' }).lean(),
    WithdrawalRequest.find({ partner_id: partnerId }).lean(),
    VehicleAdAssignment.find({ partner_id: partnerId })
      .populate('campaign_id', 'name')
      .populate('client_id', 'company_name brand_name')
      .populate('vehicle_id', 'vehicle_code registration_number vehicle_category')
      .sort({ _id: -1 })
      .lean()
  ]);

  const monthPrefix = new Date().toISOString().slice(0, 7);

  let grossEarned = 0;
  let totalEligibleDays = 0;
  let monthlyEarned = 0;

  const byAssignment = new Map();
  for (const r of rows) {
    const signed = r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount);
    grossEarned += signed;
    if (r.entry_type === 'DAILY_ACCRUAL') totalEligibleDays += Number(r.eligible_days || 0);
    if (String(r.earning_date || '').startsWith(monthPrefix)) monthlyEarned += signed;

    const aId = String(r.assignment_id);
    if (!byAssignment.has(aId)) byAssignment.set(aId, { days: 0, amount: 0 });
    const bucket = byAssignment.get(aId);
    bucket.amount += signed;
    if (r.entry_type === 'DAILY_ACCRUAL') bucket.days += Number(r.eligible_days || 0);
  }

  const withdrawnAmount = payouts.reduce((s, p) => s + Number(p.amount || 0), 0);
  const pendingWithdrawal = withdrawals
    .filter((w) => ['PENDING', 'APPROVED'].includes(w.status))
    .reduce((s, w) => s + Number(w.amount || 0), 0);

  const availableBalance = Math.max(0, Number((grossEarned - withdrawnAmount - pendingWithdrawal).toFixed(2)));

  let activeAdvertisements = 0;
  let totalValidDays = 0;
  let completedDays = 0;
  let remainingDays = 0;
  let futureEarning = 0;

  const adWiseEarnings = assignments.map((a) => {
    const bucket = byAssignment.get(String(a._id)) || { days: 0, amount: 0 };
    const stats = computeAssignmentDayStats(a, bucket.days, bucket.amount);

    if (a.status === 'ACTIVE') {
      activeAdvertisements += 1;
      totalValidDays += stats.total_valid_days;
      completedDays += stats.completed_days;
      remainingDays += stats.remaining_days;
      futureEarning += stats.future_earning;
    }

    return {
      assignment_id: String(a._id),
      assignment_code: a.assignment_code,
      status: a.status,
      shop_name: a.client_id?.brand_name || a.client_id?.company_name || 'Advertiser',
      campaign_name: a.campaign_id?.name || '',
      vehicle_code: a.vehicle_id?.vehicle_code,
      vehicle_category: a.vehicle_category || a.vehicle_id?.vehicle_category || 'E_RICKSHAW',
      ad_spaces: a.ad_spaces || ['Back Side'],
      start_at: a.start_at,
      planned_end_at: a.planned_end_at,
      actual_end_at: a.actual_end_at,
      driver_payment_per_day: Number(a.partner_daily_rate || 0),
      ...stats
    };
  });

  return {
    total_earnings: Number(grossEarned.toFixed(2)),
    gross_earned: Number(grossEarned.toFixed(2)),
    available_balance: availableBalance,
    pending_amount: availableBalance,
    withdrawn_amount: Number(withdrawnAmount.toFixed(2)),
    paid_amount: Number(withdrawnAmount.toFixed(2)),
    pending_withdrawal: Number(pendingWithdrawal.toFixed(2)),
    future_earning: Number(futureEarning.toFixed(2)),
    active_advertisements: activeAdvertisements,
    total_valid_days: totalValidDays,
    completed_days: Number(completedDays.toFixed(2)),
    remaining_days: Number(remainingDays.toFixed(2)),
    total_eligible_days: Number(totalEligibleDays.toFixed(2)),
    monthly_earned: Number(monthlyEarned.toFixed(2)),
    ad_wise_earnings: adWiseEarnings
  };
}

async function addEarningAdjustment({ assignmentId, entryType, amount, policyNote, actor }) {
  if (!['ADJUSTMENT', 'BONUS', 'DEDUCTION'].includes(entryType)) {
    throw new AppError(400, 'entry_type must be ADJUSTMENT, BONUS, or DEDUCTION');
  }
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount === 0) {
    throw new AppError(400, 'Adjustment amount must be a non-zero number');
  }
  if (!policyNote || !String(policyNote).trim()) {
    throw new AppError(400, 'Policy note / reason is required for financial adjustments');
  }

  const assignment = await VehicleAdAssignment.findById(assignmentId).lean();
  if (!assignment) {
    throw new AppError(404, 'Assignment not found');
  }

  const code = await nextCode('partner_earnings', 'ERN', 5);
  const today = new Date().toISOString().slice(0, 10);

  const created = await PartnerEarning.create({
    earning_code: code,
    partner_id: assignment.partner_id,
    vehicle_id: assignment.vehicle_id,
    assignment_id: assignment._id,
    entry_type: entryType,
    earning_date: today,
    eligible_days: 0,
    rate_applied: 0,
    amount: Math.abs(numAmount),
    policy_note: policyNote.trim(),
    created_by: actor._id || actor.id
  });

  const out = serialize(created);
  await writeAuditLog({
    actor,
    action: 'PARTNER_EARNING_ADJUSTMENT',
    entityType: 'partner_earnings',
    entityId: out.id,
    after: out
  });

  return out;
}

async function createPartnerPayout({ partnerId, earningIds = [], amount, paymentMethod, transactionReference, paidAt, batchLabel, notes, actor }) {
  if (!paymentMethod || !transactionReference) {
    throw new AppError(400, 'payment_method and transaction_reference are required');
  }

  const partner = await Partner.findById(partnerId).lean();
  if (!partner) {
    throw new AppError(404, 'Partner not found');
  }

  return withTransaction(async (session) => {
    const query = { partner_id: partner._id, payout_status: 'PENDING' };
    if (Array.isArray(earningIds) && earningIds.length > 0) {
      query._id = { $in: earningIds };
    }

    const pendingRows = await PartnerEarning.find(query).sort({ earning_date: 1, _id: 1 }).session(session || null).lean();
    if (pendingRows.length === 0) {
      throw new AppError(400, 'No pending earnings found to pay out for this partner');
    }

    const totalAmount = pendingRows.reduce((sum, r) => {
      return sum + (r.entry_type === 'DEDUCTION' ? -Number(r.amount) : Number(r.amount));
    }, 0);

    if (totalAmount <= 0) {
      throw new AppError(400, 'Net payout amount must be greater than zero');
    }

    const hasCustomAmount = amount !== undefined && amount !== null && String(amount).trim() !== '';
    const requestedAmount = hasCustomAmount ? Number(amount) : totalAmount;
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new AppError(400, 'Pay amount must be greater than zero');
    }
    if (requestedAmount > totalAmount + 0.01) {
      throw new AppError(400, `Pay amount cannot exceed pending payout (${totalAmount.toFixed(2)})`);
    }

    const payoutAmount = Number(Math.min(requestedAmount, totalAmount).toFixed(2));
    const payoutCode = await nextCode('partner_payouts', 'PAY', 4, session);
    const paidDate = paidAt ? new Date(paidAt) : new Date();

    const [payoutDoc] = await PartnerPayout.create([{
      payout_code: payoutCode,
      partner_id: partner._id,
      batch_label: batchLabel || `Payout ${paidDate.toISOString().slice(0, 10)}`,
      amount: payoutAmount,
      payment_method: paymentMethod,
      transaction_reference: transactionReference.trim(),
      paid_at: paidDate,
      status: 'PAID',
      notes: notes || null,
      processed_by: actor._id || actor.id
    }], session ? { session } : {});

    if (payoutAmount >= totalAmount - 0.01) {
      await PartnerEarning.updateMany(
        { _id: { $in: pendingRows.map((r) => r._id) } },
        { $set: { payout_status: 'PAID', payout_id: payoutDoc._id } },
        session ? { session } : {}
      );
    } else {
      let remaining = payoutAmount;
      const fullPaidIds = [];
      for (const row of pendingRows) {
        if (remaining <= 0.005) break;
        if (row.entry_type === 'DEDUCTION') continue;
        const rowVal = Number(row.amount);
        if (rowVal <= remaining + 0.005) {
          fullPaidIds.push(row._id);
          remaining = Number((remaining - rowVal).toFixed(2));
        } else {
          const leftover = Number((rowVal - remaining).toFixed(2));
          await PartnerEarning.updateOne(
            { _id: row._id },
            { $set: { amount: leftover } },
            session ? { session } : {}
          );
          const splitCode = await nextCode('partner_earnings', 'ERN', 5, session);
          await PartnerEarning.create([{
            earning_code: splitCode,
            partner_id: row.partner_id,
            vehicle_id: row.vehicle_id,
            assignment_id: row.assignment_id,
            earning_date: row.earning_date,
            entry_type: row.entry_type,
            eligible_days: Number(row.eligible_days ?? 0),
            rate_applied: Number(row.rate_applied ?? 0),
            amount: remaining,
            policy_note: `${row.policy_note || 'Earning'} (Partial Payout ${payoutCode})`,
            payout_status: 'PAID',
            payout_id: payoutDoc._id,
            created_by: actor._id || actor.id
          }], session ? { session } : {});
          remaining = 0;
        }
      }
      if (fullPaidIds.length > 0) {
        await PartnerEarning.updateMany(
          { _id: { $in: fullPaidIds } },
          { $set: { payout_status: 'PAID', payout_id: payoutDoc._id } },
          session ? { session } : {}
        );
      }
    }

    const payout = serialize(payoutDoc);

    await writeAuditLog({
      actor,
      action: 'PARTNER_PAYOUT_RECORDED',
      entityType: 'partner_payouts',
      entityId: payout.id,
      after: payout,
      session
    });

    await createNotification({
      userId: partner.user_id,
      portal: 'PARTNER',
      title: 'Payout Processed',
      message: `₹${payout.amount} paid via ${payout.payment_method} (Ref: ${payout.transaction_reference}).`,
      entityType: 'partner_payouts',
      entityId: payout.id,
      session
    });

    return payout;
  });
}

async function requestPartnerWithdrawal({ partnerId, amount, payoutMethod, notes, idempotencyKey, actor }) {
  const numAmount = Number(amount);
  if (!Number.isFinite(numAmount) || numAmount < 1000) {
    throw new AppError(400, 'Minimum withdrawal amount is ₹1,000');
  }

  const partner = await Partner.findById(partnerId).lean();
  if (!partner) throw new AppError(404, 'Partner not found');
  if (partner.approval_status !== 'APPROVED') {
    throw new AppError(403, 'Partner account must be approved before requesting withdrawals');
  }

  const hasUpi = Boolean(partner.upi_id_encrypted);
  const hasBank = Boolean(partner.bank_account_number_encrypted && partner.bank_ifsc_encrypted);
  if (!hasUpi && !hasBank) {
    throw new AppError(400, 'Please complete Payout KYC (Bank or UPI details) before requesting a withdrawal');
  }
  const requestedMethod = payoutMethod || (hasUpi ? 'UPI' : 'BANK');
  if (requestedMethod === 'UPI' && !hasUpi) {
    throw new AppError(400, 'UPI is not configured in your Payout KYC');
  }
  if (requestedMethod === 'BANK' && !hasBank) {
    throw new AppError(400, 'Bank account is not configured in your Payout KYC');
  }

  if (idempotencyKey) {
    const existing = await WithdrawalRequest.findOne({ partner_id: partnerId, idempotency_key: idempotencyKey }).lean();
    if (existing) {
      return { withdrawal: serialize(existing), duplicate_prevented: true };
    }
  }

  // Prevent accidental duplicate tap within 60 seconds
  const recentCutoff = new Date(Date.now() - 60000);
  const recentSame = await WithdrawalRequest.findOne({
    partner_id: partnerId,
    status: 'PENDING',
    amount: numAmount,
    requested_at: { $gte: recentCutoff }
  }).lean();
  if (recentSame) {
    throw new AppError(409, 'A matching pending withdrawal request was just submitted. Please wait before submitting again.');
  }

  // Sync active assignment accruals up to today before checking wallet balance
  const activeAsns = await VehicleAdAssignment.find({ partner_id: partnerId, status: 'ACTIVE' }).select('_id').lean();
  for (const a of activeAsns) {
    await syncAssignmentEarnings(a._id, null, actor);
  }

  const wallet = await getPartnerEarningsSummary(partnerId);
  if (numAmount > wallet.available_balance + 0.001) {
    throw new AppError(
      400,
      `Insufficient available balance. Available: ₹${wallet.available_balance} (Pending withdrawal: ₹${wallet.pending_withdrawal}; Future non-withdrawable earnings: ₹${wallet.future_earning}).`
    );
  }

  const code = await nextCode('withdrawal_requests', 'WDR', 4);
  const method = payoutMethod || partner.payout_method || 'BANK';

  const doc = await WithdrawalRequest.create({
    withdrawal_code: code,
    partner_id: partner._id,
    amount: Number(numAmount.toFixed(2)),
    payout_method: ['UPI', 'BANK', 'NEFT', 'IMPS', 'BANK_TRANSFER'].includes(method) ? method : 'BANK',
    payout_account_masked: partner.payout_masked || 'Registered Account',
    status: 'PENDING',
    idempotency_key: idempotencyKey || null,
    requested_at: new Date(),
    notes: notes || null
  });

  const out = serialize(doc);
  await writeAuditLog({
    actor,
    action: 'WITHDRAWAL_REQUESTED',
    entityType: 'withdrawal_requests',
    entityId: out.id,
    after: out
  });

  await notifyScopedAdmins({
    city: partner.city,
    zone: partner.operating_zone || '',
    extraRoles: ['FINANCE_ADMIN'],
    title: 'Driver Withdrawal Request',
    message: `${partner.full_name} (${partner.city}${partner.operating_zone ? ` · ${partner.operating_zone}` : ''}) requested ₹${out.amount} withdrawal (${code}).`,
    entityType: 'withdrawal_requests',
    entityId: out.id
  });

  return { withdrawal: out, wallet: await getPartnerEarningsSummary(partnerId) };
}

async function reviewWithdrawalRequest({ withdrawalId, action, paymentMethod, transactionId, rejectionReason, notes, actor }) {
  const act = String(action || '').toUpperCase();
  if (!['APPROVE', 'REJECT', 'MARK_PAID'].includes(act)) {
    throw new AppError(400, 'action must be APPROVE, REJECT, or MARK_PAID');
  }

  const reqDoc = await WithdrawalRequest.findById(withdrawalId);
  if (!reqDoc) throw new AppError(404, 'Withdrawal request not found');
  const partner = await Partner.findById(reqDoc.partner_id).lean();

  if (reqDoc.status === 'PAID' || reqDoc.status === 'REJECTED') {
    throw new AppError(400, `Withdrawal ${reqDoc.withdrawal_code} is already ${reqDoc.status}`);
  }
  if (act === 'APPROVE' && reqDoc.status !== 'PENDING') {
    throw new AppError(400, 'Only PENDING withdrawals can be approved');
  }
  if (act === 'REJECT' && (!rejectionReason || !String(rejectionReason).trim())) {
    throw new AppError(400, 'rejection_reason is required when rejecting a withdrawal');
  }
  if (act === 'MARK_PAID' && (!paymentMethod || !transactionId)) {
    throw new AppError(400, 'payment_method and transaction_id are required to mark withdrawal as paid');
  }

  const before = serialize(reqDoc);

  return withTransaction(async (session) => {
    if (act === 'APPROVE') {
      reqDoc.status = 'APPROVED';
      reqDoc.reviewed_at = new Date();
      reqDoc.reviewed_by = actor._id || actor.id;
      if (notes) reqDoc.notes = notes;
      await reqDoc.save(session ? { session } : {});
    } else if (act === 'REJECT') {
      reqDoc.status = 'REJECTED';
      reqDoc.reviewed_at = new Date();
      reqDoc.reviewed_by = actor._id || actor.id;
      reqDoc.rejection_reason = rejectionReason.trim();
      if (notes) reqDoc.notes = notes;
      await reqDoc.save(session ? { session } : {});
    } else if (act === 'MARK_PAID') {
      const payoutCode = await nextCode('partner_payouts', 'PAY', 4, session);
      const paidDate = new Date();

      const [payoutDoc] = await PartnerPayout.create([{
        payout_code: payoutCode,
        partner_id: reqDoc.partner_id,
        batch_label: `Withdrawal ${reqDoc.withdrawal_code}`,
        amount: reqDoc.amount,
        payment_method: paymentMethod,
        transaction_reference: transactionId.trim(),
        paid_at: paidDate,
        status: 'PAID',
        notes: notes || `Settled withdrawal ${reqDoc.withdrawal_code}`,
        processed_by: actor._id || actor.id
      }], session ? { session } : {});

      // Mark oldest pending earning rows up to paid amount as PAID
      const pendingRows = await PartnerEarning.find({
        partner_id: reqDoc.partner_id,
        payout_status: 'PENDING'
      }).sort({ earning_date: 1, _id: 1 }).session(session || null).lean();

      let remainingToSettle = Number(reqDoc.amount);
      const settledIds = [];
      for (const er of pendingRows) {
        if (remainingToSettle <= 0) break;
        const val = er.entry_type === 'DEDUCTION' ? -Number(er.amount) : Number(er.amount);
        if (val <= remainingToSettle + 0.01) {
          settledIds.push(er._id);
          remainingToSettle -= val;
        }
      }
      if (settledIds.length > 0) {
        await PartnerEarning.updateMany(
          { _id: { $in: settledIds } },
          { $set: { payout_status: 'PAID', payout_id: payoutDoc._id } },
          session ? { session } : {}
        );
      }

      reqDoc.status = 'PAID';
      reqDoc.reviewed_at = reqDoc.reviewed_at || paidDate;
      reqDoc.reviewed_by = reqDoc.reviewed_by || (actor._id || actor.id);
      reqDoc.paid_at = paidDate;
      reqDoc.payment_method = paymentMethod;
      reqDoc.transaction_id = transactionId.trim();
      reqDoc.payout_id = payoutDoc._id;
      if (notes) reqDoc.notes = notes;
      await reqDoc.save(session ? { session } : {});
    }

    const updated = serialize(reqDoc);
    await writeAuditLog({
      actor,
      action: `WITHDRAWAL_${act}`,
      entityType: 'withdrawal_requests',
      entityId: updated.id,
      before,
      after: updated,
      session
    });

    if (partner) {
      await createNotification({
        userId: partner.user_id,
        portal: 'PARTNER',
        title: `Withdrawal ${updated.status}`,
        message: act === 'REJECT'
          ? `Withdrawal ${updated.withdrawal_code} (₹${updated.amount}) rejected: ${updated.rejection_reason}. Amount restored to Available Balance.`
          : act === 'MARK_PAID'
            ? `Withdrawal ${updated.withdrawal_code} (₹${updated.amount}) paid via ${updated.payment_method} (Txn: ${updated.transaction_id}).`
            : `Withdrawal ${updated.withdrawal_code} (₹${updated.amount}) approved and queued for payout.`,
        entityType: 'withdrawal_requests',
        entityId: updated.id,
        session
      });
    }

    return updated;
  });
}

module.exports = {
  inclusiveDaysBetween,
  computeAssignmentDayStats,
  syncAssignmentEarnings,
  getPartnerEarningsSummary,
  addEarningAdjustment,
  createPartnerPayout,
  requestPartnerWithdrawal,
  reviewWithdrawalRequest
};
