const crypto = require('node:crypto');
const env = require('../config/env');
const { AppError } = require('../middleware/error');

function isCashfreePgConfigured() {
  return Boolean(env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY);
}

function isCashfreePayoutConfigured() {
  return Boolean(
    (env.CASHFREE_PAYOUT_CLIENT_ID && env.CASHFREE_PAYOUT_CLIENT_SECRET)
    || (env.CASHFREE_APP_ID && env.CASHFREE_SECRET_KEY)
  );
}

function getPgBaseUrl() {
  return env.CASHFREE_ENV === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
}

function getPayoutBaseUrl() {
  return env.CASHFREE_ENV === 'production'
    ? 'https://payout-api.cashfree.com/payout/v1'
    : 'https://payout-gamma.cashfree.com/payout/v1';
}

function getPgHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-client-id': env.CASHFREE_APP_ID,
    'x-client-secret': env.CASHFREE_SECRET_KEY,
    'x-api-version': env.CASHFREE_API_VERSION || '2023-08-01'
  };
}

async function createCashfreeOrder({
  orderId,
  amount,
  currency = 'INR',
  customerId,
  customerName,
  customerEmail,
  customerPhone,
  returnUrl,
  orderNote = ''
}) {
  const numericAmount = Number(Number(amount).toFixed(2));
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new AppError(400, 'Invalid payment amount');
  }

  if (!isCashfreePgConfigured()) {
    return {
      mode: 'TEST_SIMULATION',
      cf_order_id: `cf_test_${Date.now()}`,
      order_id: orderId,
      payment_session_id: `session_test_${orderId}`,
      order_status: 'ACTIVE',
      cashfree_env: env.CASHFREE_ENV
    };
  }

  const cleanPhone = String(customerPhone || '').replace(/\D/g, '').slice(-10) || '9999999999';
  const payload = {
    order_id: orderId,
    order_amount: numericAmount,
    order_currency: currency,
    customer_details: {
      customer_id: String(customerId || 'cust_default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 45),
      customer_name: String(customerName || 'eVijay Client').slice(0, 100),
      customer_email: String(customerEmail || 'client@evijayads.in').slice(0, 100),
      customer_phone: cleanPhone
    },
    order_meta: returnUrl ? { return_url: returnUrl } : undefined,
    order_note: String(orderNote || 'eVijay Ads Payment').slice(0, 200)
  };

  const response = await fetch(`${getPgBaseUrl()}/orders`, {
    method: 'POST',
    headers: getPgHeaders(),
    body: JSON.stringify(payload)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AppError(
      response.status >= 400 && response.status < 500 ? 400 : 502,
      data.message || 'Cashfree order creation failed'
    );
  }

  return {
    mode: 'CASHFREE_PG',
    cf_order_id: data.cf_order_id,
    order_id: data.order_id,
    payment_session_id: data.payment_session_id,
    order_status: data.order_status,
    cashfree_env: env.CASHFREE_ENV
  };
}

async function fetchCashfreeOrderStatus(orderId) {
  if (!isCashfreePgConfigured()) {
    return {
      mode: 'TEST_SIMULATION',
      order_id: orderId,
      order_status: 'PAID',
      cf_payment_id: `CF_TEST_${Date.now()}`,
      payment_method: 'CASHFREE_UPI'
    };
  }

  const orderRes = await fetch(`${getPgBaseUrl()}/orders/${encodeURIComponent(orderId)}`, {
    method: 'GET',
    headers: getPgHeaders()
  });
  const orderData = await orderRes.json().catch(() => ({}));
  if (!orderRes.ok) {
    throw new AppError(400, orderData.message || 'Unable to verify Cashfree order');
  }

  let cfPaymentId = null;
  let paymentMethod = 'CASHFREE';
  try {
    const payRes = await fetch(`${getPgBaseUrl()}/orders/${encodeURIComponent(orderId)}/payments`, {
      method: 'GET',
      headers: getPgHeaders()
    });
    if (payRes.ok) {
      const payments = await payRes.json().catch(() => []);
      const successPay = Array.isArray(payments)
        ? payments.find((p) => p.payment_status === 'SUCCESS') || payments[0]
        : null;
      if (successPay) {
        cfPaymentId = String(successPay.cf_payment_id || '');
        if (successPay.payment_group) {
          paymentMethod = `CASHFREE_${String(successPay.payment_group).toUpperCase()}`;
        }
      }
    }
  } catch {
    // Non-fatal; order_status is authoritative
  }

  return {
    mode: 'CASHFREE_PG',
    order_id: orderData.order_id,
    order_status: orderData.order_status,
    order_amount: Number(orderData.order_amount || 0),
    cf_payment_id: cfPaymentId || String(orderData.cf_order_id || orderId),
    payment_method: paymentMethod
  };
}

function verifyCashfreeWebhookSignature({ rawBody, timestamp, signature }) {
  if (!env.CASHFREE_SECRET_KEY || !timestamp || !signature) return false;
  const payload = `${timestamp}${rawBody}`;
  const expected = crypto.createHmac('sha256', env.CASHFREE_SECRET_KEY).update(payload).digest('base64');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

async function getCashfreePayoutToken() {
  const clientId = env.CASHFREE_PAYOUT_CLIENT_ID || env.CASHFREE_APP_ID;
  const clientSecret = env.CASHFREE_PAYOUT_CLIENT_SECRET || env.CASHFREE_SECRET_KEY;
  if (!clientId || !clientSecret) {
    throw new AppError(400, 'Cashfree Payout credentials are not configured');
  }

  const res = await fetch(`${getPayoutBaseUrl()}/authorize`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Client-Id': clientId,
      'X-Client-Secret': clientSecret
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status !== 'SUCCESS' || !data.data?.token) {
    throw new AppError(502, data.message || 'Cashfree Payout authorization failed');
  }
  return data.data.token;
}

async function executeCashfreePayout({
  transferId,
  amount,
  beneName,
  beneEmail = 'partner@evijayads.in',
  benePhone = '9999999999',
  payoutMethod = 'UPI',
  upiId = '',
  bankAccount = '',
  ifsc = '',
  remarks = 'eVijay Ads Partner Payout'
}) {
  const numericAmount = Number(Number(amount).toFixed(2));
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new AppError(400, 'Invalid payout amount');
  }

  if (!isCashfreePayoutConfigured()) {
    return {
      mode: 'TEST_SIMULATION',
      transfer_id: transferId,
      reference_id: `CF_PAYOUT_TEST_${Date.now()}`,
      utr: `UTRTEST${Date.now().toString().slice(-8)}`,
      status: 'SUCCESS'
    };
  }

  const token = await getCashfreePayoutToken();
  const transferMode = payoutMethod === 'UPI' ? 'upi' : 'banktransfer';
  const cleanPhone = String(benePhone || '').replace(/\D/g, '').slice(-10) || '9999999999';

  const beneDetails = {
    name: String(beneName || 'eVijay Partner').slice(0, 100),
    email: String(beneEmail || 'partner@evijayads.in').slice(0, 100),
    phone: cleanPhone,
    address1: 'India'
  };
  if (transferMode === 'upi') {
    if (!upiId) throw new AppError(400, 'Partner UPI ID is required for Cashfree UPI payout');
    beneDetails.vpa = String(upiId).trim();
  } else {
    if (!bankAccount || !ifsc) throw new AppError(400, 'Partner Bank Account and IFSC are required for Cashfree Bank payout');
    beneDetails.bankAccount = String(bankAccount).trim();
    beneDetails.ifsc = String(ifsc).trim().toUpperCase();
  }

  const res = await fetch(`${getPayoutBaseUrl()}/directTransfer`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      amount: numericAmount,
      transferId,
      transferMode,
      remarks: String(remarks).slice(0, 70),
      beneDetails
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || (data.status && data.status === 'ERROR')) {
    throw new AppError(502, data.message || 'Cashfree directTransfer failed');
  }

  return {
    mode: 'CASHFREE_PAYOUT',
    transfer_id: transferId,
    reference_id: String(data.data?.referenceId || transferId),
    utr: String(data.data?.utr || data.data?.referenceId || transferId),
    status: data.status || 'SUCCESS'
  };
}

module.exports = {
  isCashfreePgConfigured,
  isCashfreePayoutConfigured,
  createCashfreeOrder,
  fetchCashfreeOrderStatus,
  verifyCashfreeWebhookSignature,
  executeCashfreePayout
};
