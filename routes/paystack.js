// PitchKing — Paystack endpoints (ADDITIVE, new file).
// - POST /api/payments/card/init    → mint a reference + hand the frontend
//                                      the public key + server-computed amount
//                                      for the Paystack Inline card popup.
// - POST /api/paystack/webhook      → Paystack's charge.success confirmation
//                                      for mobile-money (STK) pushes.
// - GET  /api/paystack/status       → which provider is currently active
//                                      (surfaced on the admin dashboard).
//
// None of the existing KCB routes (backend/routes/kcb.js) were touched.

const express = require("express");
const {
  initializeCardPayment,
  verifyPaystackWebhookSignature,
  handlePaystackWebhook,
  activeProvider,
} = require("../lib/payment");
const { rateLimit } = require("../lib/security");

const router = express.Router();

// A single card-payment attempt should never need more than a handful
// of init calls — this just blunts abuse, same spirit as the other
// payment-initiating routes in server.js.
const cardInitLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  bucket: "paystack-card-init",
  message: "Please wait before trying another card payment.",
});

router.post("/payments/card/init", cardInitLimiter, (req, res) => {
  const { amount, email, accountRef, description } = req.body || {};
  if (!(Number(amount) > 0)) {
    return res.status(400).json({ error: "A valid amount is required." });
  }
  const result = initializeCardPayment({ amount, email, accountRef, description });
  if (!result.success) {
    return res.status(400).json({ error: result.error || "Card payments are not available." });
  }
  res.json(result);
});

// Paystack's own webhook. Mounted in server.js with express.raw() BEFORE
// the global express.json() parser so the HMAC signature can be checked
// against the exact bytes Paystack sent (re-serialised JSON can fail the
// signature check even when the content is logically identical).
router.post("/paystack/webhook", (req, res) => {
  const signature = req.headers["x-paystack-signature"];
  const raw = req.body; // Buffer — see server.js for the express.raw() wiring.

  if (!Buffer.isBuffer(raw) || !verifyPaystackWebhookSignature(raw, signature)) {
    console.warn("[paystack webhook] rejected — missing or invalid signature.");
    // Paystack retries on non-2xx, which is exactly what we want for a
    // signature we can't verify — but we still answer fast and cleanly.
    return res.status(401).json({ error: "Invalid signature" });
  }

  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    return res.status(400).json({ error: "Malformed payload" });
  }

  const result = handlePaystackWebhook(body);
  console.log(`[paystack webhook] ${result.status} — ref=${result.checkoutRequestId || "-"} :: ${result.message || result.event || ""}`);

  // Paystack only requires a 200 OK to stop retrying.
  res.sendStatus(200);
});

router.get("/paystack/status", (req, res) => {
  res.json({ ok: true, activeProvider });
});

module.exports = router;
