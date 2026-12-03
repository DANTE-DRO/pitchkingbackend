// ─────────────────────────────────────────────────────────────
// PitchKing — Paystack payment integration.
//
// Exposes the SAME function shapes as lib/providers/kcb.js
// (initiateSTKPush, waitForSettlement, getPending, _config) so that
// lib/payment.js can switch between KCB and Paystack without any
// route file needing to change. It also exposes two Paystack-only
// extras used for the new "pay by card" option:
//   - initializeCardPayment({ amount, email, accountRef, description })
//   - verifyCardPayment({ reference, expectedAmount, phone, description })
//
// MOBILE MONEY / STK PUSH (Kenya M-Pesa via Paystack)
//   1. POST https://api.paystack.co/charge  with a `mobile_money` object
//      → Paystack pushes the M-Pesa PIN prompt to the customer's phone.
//   2. Paystack posts a `charge.success` webhook to /api/paystack/webhook
//      once the customer enters their PIN.
//   3. waitForSettlement() resolves as soon as that webhook lands (and,
//      as a safety net, also actively re-checks Paystack directly every
//      few seconds in case the webhook is delayed or not yet configured
//      on the Paystack dashboard).
//
// CARD PAYMENTS
//   Card details never touch this server — the frontend uses Paystack's
//   own hosted "Inline" popup (PCI compliance stays with Paystack). This
//   server only (a) hands the popup a reference + the exact amount it
//   computed itself, and (b) re-verifies that reference with Paystack's
//   secret key before trusting it, exactly the way waitForSettlement()
//   re-verifies an M-Pesa push before anything is handed over.
// ─────────────────────────────────────────────────────────────

const crypto = require("crypto");

const PAYSTACK_SECRET_KEY = (process.env.PAYSTACK_SECRET_KEY || "").trim();
const PAYSTACK_PUBLIC_KEY = (process.env.PAYSTACK_PUBLIC_KEY || "").trim();
const PAYSTACK_BASE_URL   = "https://api.paystack.co";
const PAYSTACK_CURRENCY   = (process.env.PAYSTACK_CURRENCY || "KES").trim();
const MPESA_PROVIDER_CODE = (process.env.PAYSTACK_MPESA_PROVIDER || "mpesa").trim();

const CHARGE_TIMEOUT_MS = 20_000;
const VERIFY_TIMEOUT_MS = 15_000;

// In-memory ledger of pending Paystack charges, mirroring the shape of
// the KCB provider's own `pending` map so waitForSettlement/getPending
// behave identically from the caller's point of view.
const pending = new Map();

// Lazy require to avoid any circular-require surprises at boot.
let walletLib = null;
function getWalletLib() {
  if (!walletLib) walletLib = require("../wallet");
  return walletLib;
}

function classifySource(description) {
  const d = String(description || "").toLowerCase();
  if (d.includes("tournament")) return "tournament";
  if (d.includes("raffle"))     return "raffle";
  if (d.includes("challenge"))  return "challenge";
  if (d.includes("bet"))        return "bet";
  return "unknown";
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Same Kenyan phone normalisation as the KCB provider — digits only, "2547XXXXXXXX". */
function normalisePhone(raw) {
  let p = String(raw || "").replace(/\D/g, "");
  if (p.startsWith("0"))       p = "254" + p.slice(1);
  else if (p.startsWith("7") || p.startsWith("1")) p = "254" + p;
  else if (p.startsWith("254")) { /* already good */ }
  else if (p.startsWith("+254")) p = p.slice(1);
  return p;
}

function toSubunits(amountKES) { return Math.round(Number(amountKES) * 100); }
function fromSubunits(subunits) { return Number(subunits) / 100; }

function authHeaders() {
  return {
    "Authorization": `Bearer ${PAYSTACK_SECRET_KEY}`,
    "Content-Type": "application/json",
    "Accept": "application/json",
  };
}

// ─────────────────────────────────────────────────────────────
// 1) MOBILE MONEY / STK PUSH
// ─────────────────────────────────────────────────────────────
async function initiateSTKPush({ phone, amount, accountRef, description, email }) {
  if (!PAYSTACK_SECRET_KEY) {
    return { success: false, error: "Payment gateway is not configured." };
  }
  const phoneDigits = normalisePhone(phone);
  if (!/^2547\d{8}$|^2541\d{8}$/.test(phoneDigits)) {
    return { success: false, error: "Please enter a valid Safaricom phone number (e.g. 07XXXXXXXX)." };
  }
  if (!(Number(amount) > 0)) {
    return { success: false, error: "A valid amount is required." };
  }

  const reference = String(accountRef || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .slice(0, 12) || `PK${Date.now()}${crypto.randomInt(1000, 9999)}`;
  const finalReference = `${reference}-${Date.now().toString(36)}${crypto.randomInt(100, 999)}`;

  // Paystack requires an email even for mobile money charges. Customers
  // of this app log in with just a phone number in some flows, so we
  // synthesise a stable, harmless placeholder when none was supplied.
  const payerEmail = (email && String(email).includes("@"))
    ? String(email).trim()
    : `${phoneDigits}@pitchking.customer`;

  let res, data;
  try {
    res = await fetchWithTimeout(`${PAYSTACK_BASE_URL}/charge`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        email: payerEmail,
        amount: toSubunits(amount),
        currency: PAYSTACK_CURRENCY,
        reference: finalReference,
        mobile_money: {
          phone: `+${phoneDigits}`,
          provider: MPESA_PROVIDER_CODE,
        },
        metadata: {
          accountRef: accountRef || null,
          description: description || null,
        },
      }),
    }, CHARGE_TIMEOUT_MS);
    const text = await res.text();
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
  } catch (e) {
    const msg = e.name === "AbortError"
      ? "Payment gateway timed out. Please try again."
      : `Network error contacting payment gateway: ${e.message}`;
    return { success: false, error: msg };
  }

  if (!res.ok || data.status !== true) {
    const msg =
      (data.data && data.data.gateway_response) ||
      data.message ||
      data.raw ||
      `HTTP ${res.status}`;
    console.error("[Paystack STK non-ok]", res.status, JSON.stringify(data));
    return { success: false, error: `Payment gateway declined the request: ${msg}`, raw: data };
  }

  const d = data.data || {};
  const checkoutId = d.reference || finalReference;
  const payStatus = String(d.status || "").toLowerCase(); // "pay_offline" | "success" | "send_otp" | "failed" | ...

  if (payStatus === "failed") {
    return { success: false, error: d.gateway_response || "Payment could not be initiated.", raw: data };
  }

  pending.set(checkoutId, {
    reference: checkoutId,
    phone: phoneDigits,
    amount: Number(amount),
    accountRef,
    description,
    createdAt: Date.now(),
    status: payStatus === "success" ? "SUCCESS" : "PENDING",
  });

  return {
    success: true,
    pending: true,
    checkoutRequestId: checkoutId,
    invoiceNumber: checkoutId,
    transactionId: checkoutId,
    message: d.display_text || "An M-Pesa prompt has been sent to your phone. Enter your PIN to confirm.",
  };
}

async function verifyTransactionWithPaystack(reference) {
  const res = await fetchWithTimeout(
    `${PAYSTACK_BASE_URL}/transaction/verify/${encodeURIComponent(reference)}`,
    { method: "GET", headers: authHeaders() },
    VERIFY_TIMEOUT_MS
  );
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { res, data };
}

/**
 * Polls the in-memory pending map (updated instantly by the Paystack
 * webhook) until the charge settles or timeoutMs elapses. As a safety
 * net — in case the webhook URL isn't reachable/configured yet on the
 * Paystack dashboard — it also actively re-verifies with Paystack
 * directly every ~5 seconds.
 */
async function waitForSettlement(checkoutId, { timeoutMs = 90_000, intervalMs = 800 } = {}) {
  const started = Date.now();
  let lastVerifyAt = 0;

  while (Date.now() - started < timeoutMs) {
    const rec = pending.get(checkoutId);
    if (rec && rec.status === "SUCCESS") {
      return {
        status: "SUCCESS",
        mpesaReceipt: rec.mpesaReceipt || rec.reference,
        amount: rec.amount,
        phone: rec.phone,
        message: "Payment successful",
      };
    }
    if (rec && rec.status === "FAILED") {
      return {
        status: "FAILED",
        cancelled: Boolean(rec.cancelled),
        message: rec.failureReason || "Payment was not completed",
      };
    }

    if (PAYSTACK_SECRET_KEY && Date.now() - lastVerifyAt > 5_000) {
      lastVerifyAt = Date.now();
      try {
        const { res, data } = await verifyTransactionWithPaystack(checkoutId);
        if (res.ok && data && data.data) {
          const s = String(data.data.status || "").toLowerCase();
          if (s === "success") {
            if (rec) {
              rec.status = "SUCCESS";
              rec.mpesaReceipt = data.data.reference;
              rec.settledAt = Date.now();
            }
            creditWalletOnce({
              reference: checkoutId,
              mpesaReceipt: data.data.reference,
              amount: fromSubunits(data.data.amount),
              phone: rec ? rec.phone : null,
              accountRef: rec ? rec.accountRef : null,
              description: rec ? rec.description : null,
            });
            return {
              status: "SUCCESS",
              mpesaReceipt: data.data.reference,
              amount: fromSubunits(data.data.amount),
              phone: rec ? rec.phone : null,
              message: "Payment successful",
            };
          } else if (s === "failed" || s === "abandoned") {
            const msg = data.data.gateway_response || "Payment was not completed";
            if (rec) { rec.status = "FAILED"; rec.failureReason = msg; }
            return { status: "FAILED", cancelled: /cancel/i.test(msg), message: msg };
          }
        }
      } catch (_) { /* network hiccup — keep polling until timeout */ }
    }

    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { status: "TIMEOUT", message: "Payment confirmation timed out. Please try again." };
}

function getPending(checkoutId) {
  return pending.get(checkoutId) || null;
}

/**
 * Credits the immortal wallet exactly once per Paystack reference.
 * wallet.credit() already dedupes internally by mpesaReceipt /
 * checkoutRequestId, so calling this from both the webhook AND the
 * waitForSettlement() fallback path can never double-count.
 */
function creditWalletOnce({ reference, mpesaReceipt, amount, phone, accountRef, description }) {
  try {
    getWalletLib().credit({
      source: classifySource(description),
      amount,
      mpesaReceipt: mpesaReceipt || reference,
      checkoutRequestId: reference,
      phone,
      accountRef,
      description,
    });
  } catch (_) { /* wallet errors must never break the payment flow */ }
}

// ─────────────────────────────────────────────────────────────
// 2) PAYSTACK WEBHOOK (POST /api/paystack/webhook)
//    Verifies the x-paystack-signature header (HMAC-SHA512 of the RAW
//    body, keyed with the secret key) before trusting anything in it.
// ─────────────────────────────────────────────────────────────
function verifyWebhookSignature(rawBody, signatureHeader) {
  if (!PAYSTACK_SECRET_KEY || !signatureHeader) return false;
  try {
    const expected = crypto.createHmac("sha512", PAYSTACK_SECRET_KEY).update(rawBody).digest("hex");
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(String(signatureHeader), "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

function handleWebhook(body) {
  const event = body && body.event;
  const data = (body && body.data) || {};
  const reference = data.reference || null;

  if (event !== "charge.success") {
    return { ok: true, status: "IGNORED", event: event || "unknown", checkoutRequestId: reference };
  }

  const rec = reference ? pending.get(reference) : null;
  if (rec) {
    rec.status = "SUCCESS";
    rec.mpesaReceipt = data.reference;
    rec.settledAt = Date.now();
  }

  creditWalletOnce({
    reference,
    mpesaReceipt: data.reference,
    amount: fromSubunits(data.amount),
    phone: rec ? rec.phone : null,
    accountRef: rec ? rec.accountRef : null,
    description: rec ? rec.description : null,
  });

  return {
    ok: true,
    status: "SUCCESS",
    checkoutRequestId: reference,
    mpesaReceipt: data.reference,
    amount: fromSubunits(data.amount),
    phone: rec ? rec.phone : null,
    message: "Payment successful",
  };
}

// ─────────────────────────────────────────────────────────────
// 3) CARD PAYMENTS (Paystack Inline popup, verified server-side)
// ─────────────────────────────────────────────────────────────
function initializeCardPayment({ amount, email, accountRef, description }) {
  if (!PAYSTACK_PUBLIC_KEY) {
    return { success: false, error: "Card payments are not configured." };
  }
  if (!(Number(amount) > 0)) {
    return { success: false, error: "A valid amount is required." };
  }
  const payerEmail = (email && String(email).includes("@"))
    ? String(email).trim()
    : `guest-${Date.now()}@pitchking.customer`;

  const reference = `PKCARD${Date.now()}${crypto.randomInt(1000, 9999)}`;
  return {
    success: true,
    reference,
    publicKey: PAYSTACK_PUBLIC_KEY,
    amount: Number(amount),
    amountSubunits: toSubunits(amount),
    currency: PAYSTACK_CURRENCY,
    email: payerEmail,
    accountRef: accountRef || null,
    description: description || "PitchKing payment",
  };
}

/**
 * Verifies a card reference straight from Paystack's own records
 * (never trusts the browser's "payment succeeded" callback alone).
 * Returns a `settlement` object shaped exactly like waitForSettlement()'s
 * return value, so callers can treat card and mobile-money payments
 * identically after this point.
 */
async function verifyCardPayment({ reference, expectedAmount, phone, description, accountRef }) {
  if (!PAYSTACK_SECRET_KEY) {
    return { success: false, error: "Payment gateway is not configured." };
  }
  if (!reference) {
    return { success: false, error: "Missing payment reference." };
  }

  let res, data;
  try {
    ({ res, data } = await verifyTransactionWithPaystack(reference));
  } catch (e) {
    return { success: false, error: `Could not verify card payment: ${e.message}` };
  }

  if (!res.ok || !data || data.status !== true || !data.data) {
    const msg = (data && (data.message || data.data?.gateway_response)) || `HTTP ${res.status}`;
    return { success: false, error: `Card payment could not be verified: ${msg}` };
  }

  const d = data.data;
  const txStatus = String(d.status || "").toLowerCase();
  if (txStatus !== "success") {
    return { success: false, error: d.gateway_response || "Card payment was not successful." };
  }
  if (String(d.currency || "").toUpperCase() !== PAYSTACK_CURRENCY) {
    return { success: false, error: "Currency mismatch on card payment." };
  }
  const paidAmount = fromSubunits(d.amount);
  if (Math.abs(paidAmount - Number(expectedAmount)) > 1) {
    // Allow a 1 KES tolerance for rounding; anything beyond that is a
    // tampering attempt or a genuine mismatch — reject either way.
    return { success: false, error: "Paid amount does not match the expected amount." };
  }

  creditWalletOnce({
    reference,
    mpesaReceipt: d.reference,
    amount: paidAmount,
    phone: phone || (d.customer && d.customer.phone) || null,
    accountRef: accountRef || null,
    description: description || null,
  });

  return {
    success: true,
    settlement: {
      status: "SUCCESS",
      mpesaReceipt: d.reference,
      amount: paidAmount,
      phone: phone || null,
      message: "Card payment successful",
    },
  };
}

module.exports = {
  initiateSTKPush,
  waitForSettlement,
  getPending,
  verifyWebhookSignature,
  handleWebhook,
  initializeCardPayment,
  verifyCardPayment,
  _config: {
    PAYSTACK_CURRENCY,
    MPESA_PROVIDER_CODE,
    PUBLIC_KEY_SET: Boolean(PAYSTACK_PUBLIC_KEY),
    SECRET_KEY_SET: Boolean(PAYSTACK_SECRET_KEY),
  },
};
