// PitchKing — Head-to-Head Challenges (multi-participant)
// This route is COMPLETELY SEPARATE from routes/bets.js (the old 1v1 system).
// The old bets routes remain untouched and fully functional.
//
// Flow:
//   1. Creator creates a challenge → stake deducted → status "open"
//   2. Participants join via challenge ID → stake deducted → added to participants[]
//   3. Creator ends challenge → every participant gets a vote checkbox → status "voting"
//   4. Each participant votes for a winner → once ALL have voted, winner is determined → status "completed"
//   5. Winner's wallet is credited 88% of total pot; system keeps 12%
//   6. Winner can withdraw from wallet
//   7. If nobody joins within 30 minutes, creator can refund and withdraw their stake

const express = require("express");
const crypto = require("crypto");
const store = require("../lib/store");
const { sendEmail } = require("../lib/email");
const { initiateSTKPush, waitForSettlement, resolvePayment } = require("../lib/payment");

const router = express.Router();

// ──────────────────────────────────────────────
// PUBLIC CHAT DROPS — broadcast board
// A tiny in-memory ring buffer of recent chat drops so a message
// one user types is rained on every user's screen (via the poll).
// Additive only — no other logic depends on this.
// ──────────────────────────────────────────────
const CHAT_DROPS = [];
const CHAT_DROPS_MAX = 100;
let CHAT_DROP_SEQ = 0;

router.post("/chat-drops", (req, res) => {
  const name = String((req.body && req.body.name) || "anon").trim().slice(0, 20) || "anon";
  const message = String((req.body && req.body.message) || "").trim().slice(0, 120);
  if (!message) return res.status(400).json({ error: "message is required" });
  CHAT_DROP_SEQ += 1;
  const drop = {
    id: CHAT_DROP_SEQ,
    name,
    message,
    timestamp: new Date().toISOString(),
  };
  CHAT_DROPS.push(drop);
  if (CHAT_DROPS.length > CHAT_DROPS_MAX) CHAT_DROPS.splice(0, CHAT_DROPS.length - CHAT_DROPS_MAX);
  res.status(201).json(drop);
});

router.get("/chat-drops", (req, res) => {
  const since = Number(req.query.since || 0);
  const list = CHAT_DROPS.filter((d) => d.id > since);
  res.json({ lastId: CHAT_DROP_SEQ, drops: list });
});

const SYSTEM_PERCENT = 12;
const WINNER_PERCENT = 88;
const REFUND_WINDOW_MS = 30 * 60 * 1000; // 30 minutes

function getSettings() {
  const rows = store.readAll("settings");
  return rows[0] || { winnerPercent: WINNER_PERCENT, platformPercent: SYSTEM_PERCENT };
}

function genChallengeId() {
  // Short readable ID like "CH-7F3K9Q2R"
  return "CH-" + crypto.randomBytes(4).toString("hex").toUpperCase();
}

function publicChallenge(c) {
  return {
    id: c.id,
    name: c.name,
    amount: c.amount,
    status: c.status,
    creatorUsername: c.creator.username,
    participantCount: c.participants.length,
    participantUsernames: c.participants.map((p) => p.username),
    contributions: c.participants.map((p) => ({
      username: p.username,
      contributed: c.amount,
    })),
    totalPot: c.amount * c.participants.length,
    createdAt: c.createdAt,
    endedAt: c.endedAt || null,
    winner: c.winner || null,
  };
}

// ──────────────────────────────────────────────
// CREATE CHALLENGE
// Body: { name, amount, phone, email, username, agreeRisk, confirm18 }
// ──────────────────────────────────────────────
router.post("/challenges", async (req, res) => {
  const { name, amount, phone, email, username, agreeRisk, confirm18 } = req.body;

  if (!name || !amount || !phone || !email || !username) {
    return res.status(400).json({ error: "Challenge name, amount, phone, email and username are all required" });
  }
  if (!agreeRisk) {
    return res.status(400).json({ error: "You must agree that you are willing to risk your money" });
  }
  if (!confirm18) {
    return res.status(400).json({ error: "You must confirm you are 18 years or above" });
  }

  const stake = Number(amount);
  if (!(stake > 0)) return res.status(400).json({ error: "Amount must be greater than 0" });

  const challengeId = genChallengeId();

  // 1) Take payment — mobile money STK (unchanged) or the new card option.
  const paymentMethod = req.body.paymentMethod === "card" ? "card" : "mobile_money";
  const { payment, settlement } = await resolvePayment({
    paymentMethod,
    phone,
    amount: stake,
    accountRef: challengeId,
    description: `Stake for challenge "${name}"`,
    reference: req.body.reference,
    email,
  });
  if (!payment.success) {
    return res.status(402).json({ error: payment.error || "Payment could not be completed. Please try again." });
  }

  // 2) Only create the challenge once settlement actually succeeds —
  //    otherwise a cancelled/failed payment would still leave a live
  //    challenge record on the system.
  if (settlement.status !== "SUCCESS") {
    return res.status(402).json({
      error: settlement.message || "Payment was not completed. Please try again.",
      checkoutRequestId: payment.checkoutRequestId,
    });
  }

  const creatorParticipant = {
    participantId: crypto.randomUUID(),
    username,
    phone,
    email,
    stakePaid: true,
    voted: false,
    votedFor: null,
    joinedAt: new Date().toISOString(),
  };

  const challenge = {
    id: challengeId,
    name: String(name).trim(),
    amount: stake,
    status: "open", // open | voting | completed | refunded
    creator: {
      username,
      phone,
      email,
      participantId: creatorParticipant.participantId,
    },
    participants: [creatorParticipant],
    winner: null,
    payout: null,
    createdAt: new Date().toISOString(),
    endedAt: null,
  };

  store.insert("challenges", challenge);

  res.status(201).json({
    id: challenge.id,
    name: challenge.name,
    amount: challenge.amount,
    checkoutRequestId: payment.checkoutRequestId || null,
    invoiceNumber: payment.invoiceNumber || null,
    mpesaReceipt: settlement.mpesaReceipt || null,
    creatorParticipantId: creatorParticipant.participantId,
    message: "Payment successful. Challenge created — share the Challenge ID so others can join.",
  });
});

// ──────────────────────────────────────────────
// JOIN CHALLENGE
// Body: { challengeId, username, email, phone, amount, agreeRisk, confirm18 }
// ──────────────────────────────────────────────
router.post("/challenges/join", async (req, res) => {
  const { challengeId, username, email, phone, amount, agreeRisk, confirm18 } = req.body;

  if (!challengeId || !username || !email || !phone || !amount) {
    return res.status(400).json({ error: "Challenge ID, username, email, phone and amount are all required" });
  }
  if (!agreeRisk) {
    return res.status(400).json({ error: "You must agree that you are willing to risk your money" });
  }
  if (!confirm18) {
    return res.status(400).json({ error: "You must confirm you are 18 years or above" });
  }

  const c = store.readAll("challenges").find((b) => b.id === challengeId.toUpperCase());
  if (!c) return res.status(404).json({ error: "No challenge found with that Challenge ID" });
  if (c.status !== "open") {
    return res.status(400).json({ error: "This challenge is no longer open for new participants" });
  }

  const joinAmount = Number(amount);
  if (joinAmount !== c.amount) {
    return res.status(400).json({ error: `The stake amount for this challenge is KSh ${c.amount}. You must match it exactly.` });
  }

  // Prevent duplicate join (same email or phone)
  const alreadyIn = c.participants.some((p) => p.email === email || p.phone === phone);
  if (alreadyIn) {
    return res.status(409).json({ error: "You have already joined this challenge" });
  }

  // 1) Send the real STK Push to the joiner's phone.
  //    IMPORTANT: KCB Buni deduplicates concurrent STK pushes that share the
  //    same accountReference on the same till. The creator's push already
  //    used c.id as its reference, so a joiner reusing c.id verbatim gets
  //    silently swallowed by the gateway and never lands on the phone.
  //    We append a short per-join suffix so every joiner gets a unique
  //    reference while still tying the payment back to this challenge.
  const joinRef = `${c.id}J${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const paymentMethod = req.body.paymentMethod === "card" ? "card" : "mobile_money";
  const { payment, settlement } = await resolvePayment({
    paymentMethod,
    phone,
    amount: joinAmount,
    accountRef: joinRef,
    description: `Stake to join challenge "${c.name}"`,
    reference: req.body.reference,
    email,
  });
  if (!payment.success) {
    return res.status(402).json({ error: payment.error || "Payment could not be completed. Please try again." });
  }

  // 2) Only add them to the challenge once settlement actually succeeds.
  if (settlement.status !== "SUCCESS") {
    const cancelled = /cancel/i.test(settlement.message || "") || settlement.resultCode === 1032;
    return res.status(402).json({
      error: cancelled
        ? "Payment cancelled."
        : (settlement.message || "Payment was not completed. Please try again."),
      checkoutRequestId: payment.checkoutRequestId,
    });
  }

  // 3) Re-read the challenge in case its state changed while we were
  //    waiting for the PIN (e.g. creator ended it, or another joiner
  //    slipped in). This keeps the join safe and race-free.
  const fresh = store.findById("challenges", c.id);
  if (!fresh || fresh.status !== "open") {
    return res.status(400).json({
      error: "This challenge is no longer open for new participants. Your payment will be reviewed for refund.",
      checkoutRequestId: payment.checkoutRequestId,
      mpesaReceipt: settlement.mpesaReceipt || null,
    });
  }
  const alreadyInFresh = fresh.participants.some((p) => p.email === email || p.phone === phone);
  if (alreadyInFresh) {
    return res.status(409).json({
      error: "You have already joined this challenge.",
      checkoutRequestId: payment.checkoutRequestId,
      mpesaReceipt: settlement.mpesaReceipt || null,
    });
  }

  const newParticipant = {
    participantId: crypto.randomUUID(),
    username,
    phone,
    email,
    stakePaid: true,
    voted: false,
    votedFor: null,
    joinedAt: new Date().toISOString(),
  };

  fresh.participants.push(newParticipant);
  store.update("challenges", fresh.id, { participants: fresh.participants });

  res.json({
    id: fresh.id,
    name: fresh.name,
    amount: fresh.amount,
    participantCount: fresh.participants.length,
    participantId: newParticipant.participantId,
    checkoutRequestId: payment.checkoutRequestId || null,
    invoiceNumber: payment.invoiceNumber || null,
    mpesaReceipt: settlement.mpesaReceipt || null,
    message: "Payment successful. You joined the challenge!",
  });
});

// ──────────────────────────────────────────────
// GET CHALLENGE DETAILS (public — by ID)
// ──────────────────────────────────────────────
router.get("/challenges/:id", (req, res) => {
  const c = store.findById("challenges", req.params.id.toUpperCase());
  if (!c) return res.status(404).json({ error: "Challenge not found" });
  res.json({
    id: c.id,
    name: c.name,
    amount: c.amount,
    status: c.status,
    creatorUsername: c.creator.username,
    creatorParticipantId: c.creator.participantId,
    participants: c.participants.map((p) => ({
      participantId: p.participantId,
      username: p.username,
      voted: p.voted,
      votedFor: p.votedFor,
      contributed: c.amount,
    })),
    participantCount: c.participants.length,
    contributions: c.participants.map((p) => ({
      username: p.username,
      contributed: c.amount,
    })),
    totalPot: c.amount * c.participants.length,
    winner: c.winner,
    payout: c.payout,
    createdAt: c.createdAt,
    endedAt: c.endedAt,
    refundEligible: isRefundEligible(c),
  });
});

// Look up all challenges a given email is part of (as creator or participant).
// Returns each with the caller's participantId embedded so the frontend can act
// on it directly (end / vote / refund / withdraw). Additive endpoint — does not
// change any existing behaviour.
router.get("/my-challenges", (req, res) => {
  const email = String(req.query.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "email query parameter is required" });

  const all = store.readAll("challenges");
  const mine = all
    .filter((c) => c.participants.some((p) => (p.email || "").toLowerCase() === email))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map((c) => {
      const me = c.participants.find((p) => (p.email || "").toLowerCase() === email);
      const isCreator = c.creator && c.creator.participantId === me.participantId;
      return {
        id: c.id,
        name: c.name,
        amount: c.amount,
        status: c.status,
        creatorUsername: c.creator.username,
        isCreator,
        myParticipantId: me.participantId,
        myUsername: me.username,
        voted: me.voted,
        votedFor: me.votedFor,
        participants: c.participants.map((p) => ({
          participantId: p.participantId,
          username: p.username,
          voted: p.voted,
          votedFor: p.votedFor,
          contributed: c.amount,
        })),
        contributions: c.participants.map((p) => ({ username: p.username, contributed: c.amount })),
        participantCount: c.participants.length,
        totalPot: c.amount * c.participants.length,
        winner: c.winner,
        payout: c.payout,
        createdAt: c.createdAt,
        endedAt: c.endedAt,
        refundEligible: isRefundEligible(c),
      };
    });

  res.json(mine);
});

function isRefundEligible(c) {
  if (c.status !== "open") return false;
  // Only the creator alone (no other participants) and 30 minutes passed
  if (c.participants.length > 1) return false;
  const elapsed = Date.now() - new Date(c.createdAt).getTime();
  return elapsed >= REFUND_WINDOW_MS;
}

// ──────────────────────────────────────────────
// LIST ALL OPEN CHALLENGES (for notifications / browse)
// ──────────────────────────────────────────────
router.get("/challenges", (req, res) => {
  const all = store.readAll("challenges");
  res.json(
    all
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .map(publicChallenge)
  );
});

// ──────────────────────────────────────────────
// END CHALLENGE (creator only) → starts voting
// Body: { creatorParticipantId }
// ──────────────────────────────────────────────
router.post("/challenges/:id/end", (req, res) => {
  const c = store.findById("challenges", req.params.id.toUpperCase());
  if (!c) return res.status(404).json({ error: "Challenge not found" });
  if (c.status !== "open") {
    return res.status(400).json({ error: "This challenge cannot be ended in its current state" });
  }

  const { creatorParticipantId } = req.body;
  if (creatorParticipantId !== c.creator.participantId) {
    return res.status(403).json({ error: "Only the challenge creator can end this challenge" });
  }
  if (c.participants.length < 2) {
    return res.status(400).json({ error: "You need at least 2 participants to end a challenge" });
  }

  const updated = store.update("challenges", c.id, {
    status: "voting",
    endedAt: new Date().toISOString(),
  });

  res.json({
    id: updated.id,
    status: updated.status,
    message: "Challenge ended. All participants can now vote for the winner.",
  });
});

// ──────────────────────────────────────────────
// VOTE FOR WINNER (participant only)
// Body: { participantId, voteForParticipantId }
// ──────────────────────────────────────────────
router.post("/challenges/:id/vote", (req, res) => {
  const c = store.findById("challenges", req.params.id.toUpperCase());
  if (!c) return res.status(404).json({ error: "Challenge not found" });
  if (c.status !== "voting") {
    return res.status(400).json({ error: "Voting is not open for this challenge" });
  }

  const { participantId, voteForParticipantId } = req.body;
  if (!participantId || !voteForParticipantId) {
    return res.status(400).json({ error: "participantId and voteForParticipantId are required" });
  }

  const voter = c.participants.find((p) => p.participantId === participantId);
  if (!voter) return res.status(403).json({ error: "You are not a participant in this challenge" });
  if (voter.voted) return res.status(400).json({ error: "You have already voted" });

  const candidate = c.participants.find((p) => p.participantId === voteForParticipantId);
  if (!candidate) return res.status(400).json({ error: "The participant you voted for does not exist" });

  voter.voted = true;
  voter.votedFor = voteForParticipantId;
  store.update("challenges", c.id, { participants: c.participants });

  // Check if everyone has voted
  const allVoted = c.participants.every((p) => p.voted);
  if (allVoted) {
    return res.json(determineWinner(c));
  }

  const remaining = c.participants.filter((p) => !p.voted).length;
  res.json({
    id: c.id,
    status: c.status,
    message: `Vote recorded. Waiting for ${remaining} more participant(s) to vote.`,
  });
});

function determineWinner(c) {
  // Tally votes
  const tally = {};
  c.participants.forEach((p) => {
    if (p.votedFor) {
      tally[p.votedFor] = (tally[p.votedFor] || 0) + 1;
    }
  });

  let maxVotes = 0;
  let winners = [];
  Object.entries(tally).forEach(([pid, count]) => {
    if (count > maxVotes) {
      maxVotes = count;
      winners = [pid];
    } else if (count === maxVotes) {
      winners.push(pid);
    }
  });

  // Tie-breaker: pick randomly among tied participants
  const winnerPid = winners[Math.floor(Math.random() * winners.length)];
  const winnerParticipant = c.participants.find((p) => p.participantId === winnerPid);

  const settings = getSettings();
  const totalPot = c.amount * c.participants.length;
  const winnerAmount = Math.round((totalPot * settings.winnerPercent) / 100);
  const platformAmount = totalPot - winnerAmount;

  const updated = store.update("challenges", c.id, {
    status: "completed",
    winner: {
      participantId: winnerParticipant.participantId,
      username: winnerParticipant.username,
      email: winnerParticipant.email,
      phone: winnerParticipant.phone,
      votesReceived: maxVotes,
    },
    payout: {
      totalPot,
      winnerPercent: settings.winnerPercent,
      platformPercent: settings.platformPercent,
      winnerAmount,
      platformAmount,
    },
  });

  // Credit winner's wallet
  ensureWallet(winnerParticipant.email, winnerParticipant.username, winnerParticipant.phone);
  creditWallet(winnerParticipant.email, winnerAmount, c.id, c.name);

  // Send email to winner
  sendEmail({
    to: winnerParticipant.email,
    subject: `You won the challenge "${c.name}" on PitchKing!`,
    html: `
      <p>Congratulations <strong>${winnerParticipant.username}</strong>!</p>
      <p>You won the challenge <strong>${c.name}</strong> (ID: ${c.id}).</p>
      <p>Total pot: KSh ${totalPot.toLocaleString()}<br/>
         Your winnings (88%): <strong style="color:#00ff88;">KSh ${winnerAmount.toLocaleString()}</strong><br/>
         Platform fee (12%): KSh ${platformAmount.toLocaleString()}</p>
      <p>The winnings have been credited to your PitchKing wallet. You can withdraw anytime.</p>
      <p>— PitchKing</p>
    `,
  }).catch(() => {});

  return {
    id: updated.id,
    status: "completed",
    winner: updated.winner,
    payout: updated.payout,
    message: `All participants have voted. The winner is ${winnerParticipant.username}! KSh ${winnerAmount.toLocaleString()} has been credited to their wallet.`,
  };
}

// ──────────────────────────────────────────────
// REFUND (creator only, when nobody joined within 30 min)
// Body: { creatorParticipantId }
// ──────────────────────────────────────────────
router.post("/challenges/:id/refund", (req, res) => {
  const c = store.findById("challenges", req.params.id.toUpperCase());
  if (!c) return res.status(404).json({ error: "Challenge not found" });

  const { creatorParticipantId } = req.body;
  if (creatorParticipantId !== c.creator.participantId) {
    return res.status(403).json({ error: "Only the challenge creator can request a refund" });
  }
  if (c.participants.length > 1) {
    return res.status(400).json({ error: "Refund is only available when nobody has joined your challenge" });
  }
  if (!isRefundEligible(c)) {
    const elapsedMin = Math.floor((Date.now() - new Date(c.createdAt).getTime()) / 60000);
    const remainingMin = Math.ceil((REFUND_WINDOW_MS - (Date.now() - new Date(c.createdAt).getTime())) / 60000);
    return res.status(400).json({
      error: `Refund is available 30 minutes after creation. ${remainingMin > 0 ? `Please wait ${remainingMin} more minute(s).` : ""} (Elapsed: ${elapsedMin} min)`,
    });
  }

  // Credit the creator's wallet with their stake back
  ensureWallet(c.creator.email, c.creator.username, c.creator.phone);
  creditWallet(c.creator.email, c.amount, c.id, `Refund: ${c.name}`);

  store.update("challenges", c.id, {
    status: "refunded",
    endedAt: new Date().toISOString(),
  });

  res.json({
    id: c.id,
    status: "refunded",
    message: `Your stake of KSh ${c.amount.toLocaleString()} has been refunded to your wallet. You can withdraw it anytime.`,
  });
});

// ──────────────────────────────────────────────
// WALLET: Get balance and history
// Query: ?email=...
// ──────────────────────────────────────────────
router.get("/wallet", (req, res) => {
  const email = (req.query.email || "").trim().toLowerCase();
  if (!email) return res.status(400).json({ error: "email query parameter is required" });

  const wallet = store.readAll("wallets").find((w) => w.email === email);
  if (!wallet) {
    return res.json({ email, username: null, balance: 0, transactions: [], totalWithdrew: 0 });
  }
  res.json(wallet);
});

// ──────────────────────────────────────────────
// WALLET: Withdraw
// Body: { email, amount, phone }
// ──────────────────────────────────────────────
router.post("/wallet/withdraw", async (req, res) => {
  const { email, amount, phone } = req.body;
  if (!email || !amount || !phone) {
    return res.status(400).json({ error: "email, amount and phone are required" });
  }

  const withdrawAmount = Number(amount);
  if (!(withdrawAmount > 0)) return res.status(400).json({ error: "Amount must be greater than 0" });

  const wallet = store.readAll("wallets").find((w) => w.email === email.trim().toLowerCase());
  if (!wallet) return res.status(404).json({ error: "No wallet found for this email" });
  if (wallet.balance < withdrawAmount) {
    return res.status(400).json({ error: `Insufficient balance. Your wallet has KSh ${wallet.balance.toLocaleString()}.` });
  }

  // Payout via STK (business logic unchanged — same call the route always made)
  const payment = await initiateSTKPush({
    phone,
    amount: withdrawAmount,
    accountRef: `WALLET-${wallet.id}`,
    description: `Wallet withdrawal`,
  });
  if (!payment.success) {
    return res.status(402).json({ error: payment.error || "Withdrawal could not be completed. Please try again." });
  }

  const txn = {
    id: crypto.randomUUID(),
    type: "withdrawal",
    amount: withdrawAmount,
    phone,
    transactionId: payment.transactionId,
    timestamp: new Date().toISOString(),
  };

  wallet.balance -= withdrawAmount;
  wallet.totalWithdrew += withdrawAmount;
  wallet.transactions.push(txn);
  store.update("wallets", wallet.id, {
    balance: wallet.balance,
    totalWithdrew: wallet.totalWithdrew,
    transactions: wallet.transactions,
  });

  res.json({
    balance: wallet.balance,
    withdrew: withdrawAmount,
    transactionId: payment.transactionId,
    checkoutRequestId: payment.checkoutRequestId || null,
    invoiceNumber: payment.invoiceNumber || null,
    message: `Withdrawal of KSh ${withdrawAmount.toLocaleString()} successful. Remaining balance: KSh ${wallet.balance.toLocaleString()}.`,
  });
});

// ──────────────────────────────────────────────
// WALLET HELPERS
// ──────────────────────────────────────────────
function ensureWallet(email, username, phone) {
  const normalizedEmail = email.trim().toLowerCase();
  const wallets = store.readAll("wallets");
  let wallet = wallets.find((w) => w.email === normalizedEmail);
  if (!wallet) {
    wallet = {
      id: crypto.randomUUID(),
      email: normalizedEmail,
      username,
      phone,
      balance: 0,
      totalWithdrew: 0,
      transactions: [],
      createdAt: new Date().toISOString(),
    };
    store.insert("wallets", wallet);
  }
  return wallet;
}

function creditWallet(email, amount, challengeId, description) {
  const wallets = store.readAll("wallets");
  const normalizedEmail = email.trim().toLowerCase();
  const wallet = wallets.find((w) => w.email === normalizedEmail);
  if (!wallet) return;

  const txn = {
    id: crypto.randomUUID(),
    type: "credit",
    amount,
    challengeId,
    description,
    timestamp: new Date().toISOString(),
  };

  wallet.balance += amount;
  wallet.transactions.push(txn);
  store.update("wallets", wallet.id, {
    balance: wallet.balance,
    transactions: wallet.transactions,
  });
}

module.exports = router;
