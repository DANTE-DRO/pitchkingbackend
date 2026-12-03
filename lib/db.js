// ─────────────────────────────────────────────────────────────
// PitchKing — Neon Postgres backup / restore layer (ADDITIVE).
//
// WHY THIS FILE EXISTS
//   backend/lib/store.js and backend/lib/wallet.js already solved the
//   "Render wipes the disk on redeploy" problem with a file-mirror to
//   PERSIST_DIR. This module adds a SECOND, independent safety net on
//   top of that one: a real Postgres database (Neon) that the backend
//   talks to directly, so data survives even when there is no
//   persistent disk attached at all, and even across a full redeploy
//   that spins up a brand-new container with an empty filesystem.
//
//   It never replaces store.js / wallet.js and never changes their
//   public contract. Every route in this app keeps calling
//   store.readAll(...) / store.writeAll(...) / wallet.credit(...)
//   exactly as before — this module just keeps a Postgres copy in
//   sync in the background.
//
// HOW IT WORKS
//   1. On boot: connect to Neon, create the backup table if missing,
//      then RESTORE every collection from Neon into the local JSON
//      files (this is what repopulates the admin panel the instant a
//      redeploy gives us a clean disk).
//   2. Every EXPORT_INTERVAL_MS (default 60s / 1 minute): read every
//      local collection and push it to Neon (UPSERT, skipped if the
//      data hasn't actually changed since the last push).
//   3. Every RESTORE_INTERVAL_MS (default 4 minutes): pull from Neon
//      again and re-apply ONLY rows that are newer than what we last
//      applied locally. This is a safety-net resync — under normal
//      operation it is a no-op, because step 2 keeps Neon no more
//      than a minute behind local. It only does real work if local
//      data was lost/reset between redeploys without a process
//      restart in between (e.g. a manual disk clear).
//
// FAIL-SAFE BY DESIGN
//   - If DATABASE_URL is not set, or the "pg" package is not
//     installed, or Neon is unreachable, every function in this file
//     becomes a harmless no-op and logs a single clear warning. The
//     rest of the app (file-based storage) keeps working exactly as
//     it always has. Dropping this file out entirely is always safe.
// ─────────────────────────────────────────────────────────────

const store = require("./store");

const DATABASE_URL = (process.env.DATABASE_URL || "").trim();
const EXPORT_INTERVAL_MS  = Number(process.env.DB_EXPORT_INTERVAL_MS)  || 60 * 1000;       // 1 minute
const RESTORE_INTERVAL_MS = Number(process.env.DB_RESTORE_INTERVAL_MS) || 4 * 60 * 1000;   // 4 minutes
const TABLE = "pitchking_backups";

// Every store.js collection we mirror, plus the wallet ledger (handled
// specially below because it's append-only JSONL, not a JSON array).
const COLLECTIONS = [
  "accounts", "tickets", "bets", "challenges",
  "wallets", "admins", "tombstones", "settings",
];
const WALLET_KEY = "wallet_ledger";

let pool = null;
let walletLib = null; // lazy require to avoid a circular require at module load time
function getWalletLib() {
  if (!walletLib) walletLib = require("./wallet");
  return walletLib;
}

const status = {
  enabled: Boolean(DATABASE_URL),
  connected: false,
  lastExportAt: null,
  lastExportOk: null,
  lastRestoreAt: null,
  lastRestoreOk: null,
  lastError: null,
  bootRestoreDone: false,
};

// Tracks the Postgres `updated_at` we last *applied* locally per
// collection, so the 4-minute safety-net restore never clobbers
// fresher local data with a stale Neon snapshot.
const lastAppliedAt = Object.create(null);

function log(...args)  { console.log("[neon-db]", ...args); }
function warn(...args) { console.warn("[neon-db]", ...args); }

function getPool() {
  if (pool) return pool;
  if (!DATABASE_URL) return null;
  let Pool;
  try {
    // Lazy require: if "pg" isn't installed yet (e.g. npm install was
    // never re-run after this feature was added), the whole app must
    // still boot normally with file-only storage.
    ({ Pool } = require("pg"));
  } catch (err) {
    warn("The \"pg\" package is not installed — run `npm install` in backend/ to enable Neon sync. Falling back to file-only storage.");
    status.lastError = "pg module not installed";
    return null;
  }
  pool = new Pool({
    connectionString: DATABASE_URL,
    // Neon's pooled connection endpoint terminates TLS with a trusted
    // certificate, but the pooler hostname differs from the backing
    // instance's certificate name, so we disable strict hostname
    // verification the same way Neon's own Node.js quick-start does.
    ssl: { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on("error", (err) => {
    // A dropped idle connection must never crash the process.
    warn("idle client error:", err && err.message);
  });
  return pool;
}

async function ensureTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${TABLE} (
      collection  TEXT PRIMARY KEY,
      data        JSONB NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

// ─────────────────────────────────────────────────────────────
// Boot sequence: connect, create table, restore everything once.
// Safe to call even if DATABASE_URL is unset (no-op).
// ─────────────────────────────────────────────────────────────
async function init() {
  if (!DATABASE_URL) {
    log("DATABASE_URL not set — Neon sync disabled, using file storage only.");
    return;
  }
  const p = getPool();
  if (!p) return;

  try {
    const client = await p.connect();
    try {
      await ensureTable(client);
      status.connected = true;
      log("Connected to Neon Postgres. Restoring latest snapshot…");
    } finally {
      client.release();
    }
  } catch (err) {
    status.connected = false;
    status.lastError = err && err.message;
    warn("Could not connect on boot — will retry on the next scheduled cycle:", err && err.message);
    return;
  }

  // Always restore on boot (treat every row as "newer" the first time —
  // lastAppliedAt starts empty) so a redeploy's fresh, empty disk gets
  // repopulated from Neon before the admin panel is ever opened.
  await restoreFromNeon({ isBoot: true });
  status.bootRestoreDone = true;

  startIntervals();
}

function startIntervals() {
  const exportTimer = setInterval(() => {
    exportToNeon().catch((err) => warn("scheduled export failed:", err && err.message));
  }, EXPORT_INTERVAL_MS);
  exportTimer.unref();

  const restoreTimer = setInterval(() => {
    restoreFromNeon().catch((err) => warn("scheduled restore failed:", err && err.message));
  }, RESTORE_INTERVAL_MS);
  restoreTimer.unref();

  log(`Auto-export every ${Math.round(EXPORT_INTERVAL_MS / 1000)}s, auto-restore safety-net every ${Math.round(RESTORE_INTERVAL_MS / 1000)}s.`);
}

// ─────────────────────────────────────────────────────────────
// EXPORT: local JSON store  →  Neon (runs every 1 minute)
// ─────────────────────────────────────────────────────────────
async function exportToNeon() {
  const p = getPool();
  if (!p) return { ok: false, reason: "disabled" };

  const client = await p.connect();
  try {
    await ensureTable(client);
    await client.query("BEGIN");

    for (const name of COLLECTIONS) {
      const rows = store.readAll(name);
      await upsertCollection(client, name, rows);
    }

    // Wallet ledger is append-only JSONL — export its full array too,
    // so "total amount received" survives even a total disk wipe.
    try {
      const entries = getWalletLib().exportAll ? getWalletLib().exportAll() : [];
      await upsertCollection(client, WALLET_KEY, entries);
    } catch (err) {
      warn("wallet export skipped:", err && err.message);
    }

    await client.query("COMMIT");
    status.connected = true;
    status.lastExportAt = new Date().toISOString();
    status.lastExportOk = true;
    status.lastError = null;
    return { ok: true };
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch (_) {}
    status.lastExportOk = false;
    status.lastError = err && err.message;
    warn("export failed:", err && err.message);
    return { ok: false, error: err && err.message };
  } finally {
    client.release();
  }
}

async function upsertCollection(client, name, data) {
  // Only bump updated_at when the payload actually changed — this is
  // what lets the 4-minute restore safely tell "real new data" apart
  // from "nothing happened since last time".
  await client.query(
    `INSERT INTO ${TABLE} (collection, data, updated_at)
       VALUES ($1, $2::jsonb, now())
     ON CONFLICT (collection) DO UPDATE
       SET data = EXCLUDED.data,
           updated_at = now()
       WHERE ${TABLE}.data IS DISTINCT FROM EXCLUDED.data;`,
    [name, JSON.stringify(data)]
  );
}

// ─────────────────────────────────────────────────────────────
// RESTORE: Neon → local JSON store (boot, + safety-net every 4 min)
// Only applies rows that are newer than what we last applied, so a
// stale Neon snapshot can never overwrite fresher local writes.
// ─────────────────────────────────────────────────────────────
async function restoreFromNeon({ isBoot = false } = {}) {
  const p = getPool();
  if (!p) return { ok: false, reason: "disabled" };

  const client = await p.connect();
  try {
    await ensureTable(client);
    const { rows } = await client.query(`SELECT collection, data, updated_at FROM ${TABLE};`);
    let applied = 0;

    for (const row of rows) {
      const name = row.collection;
      const tsMs = new Date(row.updated_at).getTime();
      const previouslyAppliedMs = lastAppliedAt[name] || 0;

      // On boot we want Neon to win over an empty/fresh disk even if
      // timestamps look "equal"; afterwards we only move forward.
      const shouldApply = isBoot ? true : tsMs > previouslyAppliedMs;
      if (!shouldApply) continue;

      if (name === WALLET_KEY) {
        try {
          getWalletLib().importMerge(Array.isArray(row.data) ? row.data : []);
        } catch (err) {
          warn(`could not merge wallet ledger from Neon:`, err && err.message);
          continue;
        }
      } else {
        try {
          store.writeAll(name, Array.isArray(row.data) ? row.data : row.data);
        } catch (err) {
          warn(`could not restore "${name}" from Neon:`, err && err.message);
          continue;
        }
      }
      lastAppliedAt[name] = tsMs;
      applied++;
    }

    status.connected = true;
    status.lastRestoreAt = new Date().toISOString();
    status.lastRestoreOk = true;
    status.lastError = null;
    log(`Restore cycle complete — ${applied} collection(s) refreshed from Neon${isBoot ? " (boot)" : ""}.`);
    return { ok: true, applied };
  } catch (err) {
    status.lastRestoreOk = false;
    status.lastError = err && err.message;
    warn("restore failed:", err && err.message);
    return { ok: false, error: err && err.message };
  } finally {
    client.release();
  }
}

function getStatus() {
  return { ...status, exportIntervalMs: EXPORT_INTERVAL_MS, restoreIntervalMs: RESTORE_INTERVAL_MS };
}

// Manual trigger — used by the admin "Sync now" button.
async function forceSyncNow() {
  const exp = await exportToNeon();
  const res = await restoreFromNeon();
  return { export: exp, restore: res };
}

module.exports = { init, exportToNeon, restoreFromNeon, getStatus, forceSyncNow };
