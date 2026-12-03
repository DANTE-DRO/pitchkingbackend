// ─────────────────────────────────────────────────────────────
// PitchKing — payment provider switcher.
//
// Every route in this app (raffle.js, bets.js, challenges.js, kcb.js)
// talks to THIS file, and only to this file. It never changed:
//   initiateSTKPush({ phone, amount, accountRef, description })
//   waitForSettlement(checkoutRequestId)
//   getPending(checkoutRequestId)
//   handleCallback(body)   /  getAccessToken()   /  _config
//
// What changed is what sits BEHIND this file. Set PAYMENT_PROVIDER in
// your environment to choose which gateway actually moves the money:
//
//   PAYMENT_PROVIDER=paystack   (default — new)
//   PAYMENT_PROVIDER=kcb        (the original KCB Buni integration)
//
// The two real implementations live at:
//   backend/lib/providers/paystack.js
//   backend/lib/providers/kcb.js        (byte-for-byte the old payment.js)
//
// CARD PAYMENTS are a Paystack-only addition and are always available
// through this file (resolvePayment / initializeCardPayment /
// verifyCardPayment) regardless of which provider handles mobile
// money, so switching PAYMENT_PROVIDER back to "kcb" never removes
// the "pay by card" option.
// ─────────────────────────────────────────────────────────────

const kcb = require("./providers/kcb");
const paystack = require("./providers/paystack");

const PAYMENT_PROVIDER = (process.env.PAYMENT_PROVIDER || "paystack").trim().toLowerCase();
const active = PAYMENT_PROVIDER === "kcb" ? kcb : paystack;

/**
 * Single entry point used by every business route (raffle/bets/
 * challenges). Handles BOTH payment methods and always returns
 * { payment, settlement } in the exact shape routes already expect,
 * so the rest of each route handler needs zero further changes.
 *
 *   paymentMethod: "mobile_money" (default) → unchanged STK flow
 *   paymentMethod: "card"                   → verify a Paystack
 *                                              Inline reference
 */
async function resolvePayment({ paymentMethod, phone, amount, accountRef, description, reference, email }) {
  if (paymentMethod === "card") {
    if (!reference) {
      return { payment: { success: false, error: "Missing card payment reference." } };
    }
    const verify = await paystack.verifyCardPayment({
      reference,
      expectedAmount: amount,
      phone,
      description,
      accountRef,
    });
    if (!verify.success) {
      return { payment: { success: false, error: verify.error || "Card payment could not be verified." } };
    }
    return {
      payment: {
        success: true,
        pending: false,
        checkoutRequestId: reference,
        invoiceNumber: reference,
        transactionId: reference,
        message: "Card payment verified",
      },
      settlement: verify.settlement,
    };
  }

  // Default: mobile money / STK push, through whichever provider is active.
  const payment = await active.initiateSTKPush({ phone, amount, accountRef, description, email });
  if (!payment.success) return { payment };
  const settlement = await active.waitForSettlement(payment.checkoutRequestId);
  return { payment, settlement };
}

module.exports = {
  // Unchanged surface — identical to the pre-Paystack payment.js.
  initiateSTKPush: (...args) => active.initiateSTKPush(...args),
  waitForSettlement: (...args) => active.waitForSettlement(...args),
  getPending: (...args) => active.getPending(...args),
  handleCallback: kcb.handleCallback,     // only meaningful when PAYMENT_PROVIDER=kcb
  getAccessToken: kcb.getAccessToken,     // only meaningful when PAYMENT_PROVIDER=kcb
  _config: active._config,

  // New — used by routes/raffle.js, routes/bets.js, routes/challenges.js
  // to support "paymentMethod: card" without changing anything else.
  resolvePayment,

  // New — used by routes/paystack.js (card init + webhook endpoints).
  initializeCardPayment: paystack.initializeCardPayment,
  verifyCardPayment: paystack.verifyCardPayment,
  verifyPaystackWebhookSignature: paystack.verifyWebhookSignature,
  handlePaystackWebhook: paystack.handleWebhook,
  getPaystackPending: paystack.getPending,

  activeProvider: PAYMENT_PROVIDER,
};
