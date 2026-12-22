"use strict";

const { DatabaseSync } = require("node:sqlite");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DB_PATH = path.resolve(process.env.DB_PATH || path.join(__dirname, "data", "rolexpanel.db"));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL;");
db.exec("PRAGMA foreign_keys = ON;");
db.exec("PRAGMA busy_timeout = 5000;");

// ============================================================
// Crypto Helpers (scrypt + constant-time verification)
// ============================================================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, keyHex] = storedHash.split(":");
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(String(password), salt, 64);
  const keyBuf = Buffer.from(keyHex, "hex");
  if (derived.length !== keyBuf.length) return false;
  return crypto.timingSafeEqual(derived, keyBuf);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function makeCode(prefix) {
  return `${prefix}-${crypto.randomInt(1000, 9999)}${crypto.randomBytes(1).toString("hex").toUpperCase()}`;
}

function runTx(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    throw err;
  }
}

// ============================================================
// Schema
// ============================================================
function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('Super Admin','Super Master','Master','Agent','User')),
      panel TEXT NOT NULL,
      share_pct REAL NOT NULL DEFAULT 0,
      credit_limit REAL NOT NULL DEFAULT 0,
      balance REAL NOT NULL DEFAULT 0,
      exposure REAL NOT NULL DEFAULT 0,
      locked INTEGER NOT NULL DEFAULT 0,
      bet_locked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS panel_endpoints (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      domain TEXT NOT NULL,
      url TEXT NOT NULL,
      accent TEXT NOT NULL,
      ping_ms INTEGER NOT NULL DEFAULT 25,
      status TEXT NOT NULL DEFAULT 'ONLINE',
      description TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS markets (
      id TEXT PRIMARY KEY,
      sport TEXT NOT NULL,
      event TEXT NOT NULL,
      meta TEXT NOT NULL,
      status TEXT NOT NULL,
      r1 TEXT NOT NULL,
      r2 TEXT NOT NULL,
      b1 REAL NOT NULL,
      l1 REAL NOT NULL,
      b2 REAL NOT NULL,
      l2 REAL NOT NULL,
      vol TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bets (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      panel TEXT NOT NULL,
      market_id TEXT,
      selection TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('BACK','LAY')),
      odds REAL NOT NULL,
      stake REAL NOT NULL,
      exposure REAL NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('OPEN','WON','LOST','VOID')),
      pnl REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      settled_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      panel TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('DEPOSIT','WITHDRAW')),
      method TEXT NOT NULL,
      amount REAL NOT NULL,
      remark TEXT DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('PENDING','APPROVED','REJECTED')),
      processed_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      processed_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      username TEXT NOT NULL,
      panel TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT NOT NULL,
      odds TEXT NOT NULL DEFAULT '—',
      amount REAL NOT NULL,
      balance_after REAL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS casino_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      provider TEXT NOT NULL,
      game_id TEXT NOT NULL,
      round_id TEXT NOT NULL,
      external_tx_id TEXT NOT NULL UNIQUE,
      action TEXT NOT NULL CHECK(action IN ('debit','credit','rollback')),
      amount REAL NOT NULL,
      balance_after REAL NOT NULL,
      provably_fair_hash TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'COMPLETED',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS payment_qrs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      upi_id TEXT DEFAULT '',
      image_path TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_exp ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status);
    CREATE INDEX IF NOT EXISTS idx_ledger_panel ON ledger(panel);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_casino_tx_user ON casino_transactions(user_id);
    CREATE INDEX IF NOT EXISTS idx_qrs_owner ON payment_qrs(owner_id);
  `);

  // Safe idempotent column migrations for existing databases
  const safeAlter = (sql) => { try { db.exec(sql); } catch (_) {} };
  safeAlter("ALTER TABLE markets ADD COLUMN ball_running INTEGER NOT NULL DEFAULT 0");
  safeAlter("ALTER TABLE markets ADD COLUMN bet_delay_ms INTEGER NOT NULL DEFAULT 3000");
  safeAlter("ALTER TABLE markets ADD COLUMN min_bet REAL NOT NULL DEFAULT 100");
  safeAlter("ALTER TABLE markets ADD COLUMN max_bet REAL NOT NULL DEFAULT 100000");
  safeAlter("ALTER TABLE bets ADD COLUMN idempotency_key TEXT");
  safeAlter("CREATE UNIQUE INDEX IF NOT EXISTS idx_bets_idem ON bets(idempotency_key) WHERE idempotency_key IS NOT NULL");
  safeAlter("ALTER TABLE ledger ADD COLUMN idempotency_key TEXT");
  safeAlter("CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_idem ON ledger(idempotency_key) WHERE idempotency_key IS NOT NULL");
  safeAlter("ALTER TABLE users ADD COLUMN parent_id INTEGER");
  safeAlter("ALTER TABLE users ADD COLUMN whatsapp_number TEXT DEFAULT ''");
  safeAlter("ALTER TABLE requests ADD COLUMN screenshot_path TEXT DEFAULT ''");
  safeAlter("ALTER TABLE requests ADD COLUMN qr_id INTEGER");
}

function seedIfEmpty() {
  // Always ensure the 3 partner panel endpoints exist
  const upsertPanel = db.prepare(`
    INSERT INTO panel_endpoints (id, name, domain, url, accent, ping_ms, status, description)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      domain = excluded.domain,
      url = excluded.url,
      accent = excluded.accent,
      description = excluded.description
  `);
  upsertPanel.run(
    "apexexch",
    "Laser",
    "/exchange",
    "/exchange",
    "#10b981",
    4,
    "ONLINE",
    "Our Laser-style Sports Exchange, Live Cricket Scorecard, Fancy Markets & 5 Playable Provably-Fair Games."
  );
  // Remove legacy laser247 external entry so only our 3 built-in panels exist
  db.prepare("DELETE FROM panel_endpoints WHERE id = 'laser247'").run();
  upsertPanel.run(
    "gold365",
    "Gold365",
    "/gold365",
    "/gold365",
    "#f59e0b",
    5,
    "ONLINE",
    "Our Gold365-style exchange with black/gold header, violet navbar, Others sidebar, live 1/X/2 odds, QR Deposit & WhatsApp."
  );
  upsertPanel.run(
    "11xplay",
    "11xplay",
    "/11xplay",
    "/11xplay",
    "#0284c7",
    5,
    "ONLINE",
    "Our 11xplay-style crisp white/blue exchange with dual banners, racing strips, live odds, QR Deposit & WhatsApp."
  );

  // Seed markets if empty
  const marketCount = db.prepare("SELECT COUNT(*) AS c FROM markets").get().c;
  if (marketCount === 0) {
    const insMarket = db.prepare(`
      INSERT INTO markets (id, sport, event, meta, status, r1, r2, b1, l1, b2, l2, vol)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insMarket.run("m1", "cricket", "India vs Australia", "T20I · Match Odds", "LIVE", "India", "Australia", 1.82, 1.84, 2.18, 2.22, "14.2L");
    insMarket.run("m2", "cricket", "Mumbai vs Chennai", "League · Match Odds", "LIVE", "Mumbai", "Chennai", 1.94, 1.96, 2.02, 2.05, "22.5L");
    insMarket.run("m3", "football", "Arsenal vs Man City", "EPL · Match Odds", "LIVE", "Arsenal", "Man City", 2.48, 2.52, 2.74, 2.78, "11.4L");
    insMarket.run("m4", "football", "Real Madrid vs Barcelona", "La Liga · Match Odds", "SOON", "Real Madrid", "Barcelona", 2.06, 2.10, 3.35, 3.45, "8.6L");
    insMarket.run("m5", "tennis", "Alcaraz vs Sinner", "ATP Masters · Winner", "LIVE", "Alcaraz", "Sinner", 1.76, 1.79, 2.26, 2.30, "6.4L");
    insMarket.run("m6", "tennis", "Djokovic vs Medvedev", "ATP Finals · Winner", "SOON", "Djokovic", "Medvedev", 1.65, 1.68, 2.42, 2.48, "5.1L");
  }

  // Bootstrap admin + starter downline only when users table is empty
  const userCount = db.prepare("SELECT COUNT(*) AS c FROM users").get().c;
  if (userCount === 0) {
    const adminUser = (process.env.DEFAULT_ADMIN_USER || "admin").trim();
    const adminPass = process.env.DEFAULT_ADMIN_PASS || "Rolex@2026";
    const tempPassHash = hashPassword(crypto.randomBytes(12).toString("hex"));

    const insUser = db.prepare(`
      INSERT INTO users (username, password_hash, role, panel, share_pct, credit_limit, balance, exposure, locked, bet_locked)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const adminRes = insUser.run(adminUser, hashPassword(adminPass), "Super Admin", "RolexPanel", 100, 2000000, 1250000, 18500, 0, 0);
    const adminId = Number(adminRes.lastInsertRowid);

    const smPassHash = process.env.DEFAULT_SUPER_PASS ? hashPassword(process.env.DEFAULT_SUPER_PASS) : tempPassHash;
    const mPassHash = process.env.DEFAULT_MASTER_PASS ? hashPassword(process.env.DEFAULT_MASTER_PASS) : tempPassHash;
    const agPassHash = process.env.DEFAULT_AGENT_PASS ? hashPassword(process.env.DEFAULT_AGENT_PASS) : tempPassHash;
    const usrPassHash = process.env.DEFAULT_USER_PASS ? hashPassword(process.env.DEFAULT_USER_PASS) : tempPassHash;

    const sm1 = Number(insUser.run("L247_SM01", smPassHash, "Super Master", "Laser", 80, 500000, 420500, 0, 0, 0).lastInsertRowid);
    const m1 = Number(insUser.run("G365_M402", mPassHash, "Master", "Gold365", 60, 300000, 285000, 2500, 0, 0).lastInsertRowid);
    const ag1 = Number(insUser.run("11X_AG55", agPassHash, "Agent", "11xplay", 40, 150000, 112400, 2765, 0, 0).lastInsertRowid);
    const u1 = Number(insUser.run("L247_USR9", usrPassHash, "User", "Laser", 0, 50000, 34800, 5000, 0, 0).lastInsertRowid);
    const u2 = Number(insUser.run("G365_USR4", tempPassHash, "User", "Gold365", 0, 75000, 51200, 0, 0, 1).lastInsertRowid);
    insUser.run("11X_USR2", tempPassHash, "User", "11xplay", 0, 40000, 12000, 0, 1, 1);

    const insBet = db.prepare(`
      INSERT INTO bets (id, user_id, username, panel, market_id, selection, side, odds, stake, exposure, status, pnl)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insBet.run("BT-402", u1, "L247_USR9", "Laser247", "m1", "India vs Australia · India", "BACK", 1.82, 5000, 5000, "OPEN", 0);
    insBet.run("BT-401", ag1, "11X_AG55", "11xplay", "m5", "Alcaraz vs Sinner · Alcaraz", "LAY", 1.79, 3500, 2765, "OPEN", 0);
    insBet.run("BT-399", m1, "G365_M402", "Gold365", "m3", "Arsenal vs Man City · Arsenal", "BACK", 2.48, 2500, 2500, "WON", 3700);

    const insReq = db.prepare(`
      INSERT INTO requests (id, user_id, username, panel, type, method, amount, remark, status, processed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insReq.run("REQ-904", u1, "L247_USR9", "Laser247", "DEPOSIT", "UPI", 25000, "UTR 5123984012", "PENDING", null);
    insReq.run("REQ-903", m1, "G365_M402", "Gold365", "WITHDRAW", "IMPS", 40000, "Primary bank", "PENDING", null);
    insReq.run("REQ-902", ag1, "11X_AG55", "11xplay", "DEPOSIT", "USDT", 60000, "TRC20 transfer", "PENDING", null);
    insReq.run("REQ-901", u2, "G365_USR4", "Gold365", "DEPOSIT", "UPI", 15000, "Verified", "APPROVED", adminUser);

    const insLedger = db.prepare(`
      INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insLedger.run(adminId, adminUser, "RolexPanel", "Opening Super Admin Balance", "CREDIT", "—", 1250000, 1250000, "COMPLETED");
    insLedger.run(u2, "G365_USR4", "Gold365", "Deposit Approved (REQ-901)", "CREDIT", "—", 15000, 51200, "COMPLETED");
    insLedger.run(u1, "L247_USR9", "Laser247", "India vs Australia · India (BT-402)", "BACK", "1.82", 5000, 34800, "MATCHED");
    insLedger.run(ag1, "11X_AG55", "11xplay", "Alcaraz vs Sinner · Alcaraz (BT-401)", "LAY", "1.79", 3500, 112400, "MATCHED");
    insLedger.run(sm1, "L247_SM01", "Laser247", "Branch Allocation", "CREDIT", "—", 420500, 420500, "COMPLETED");

    logAudit("SYSTEM", "BOOTSTRAP", `Created Super Admin '${adminUser}'`, "127.0.0.1");
    console.log(`[RolexPanel] Database initialized at ${DB_PATH}`);
    if (!process.env.DEFAULT_ADMIN_PASS) {
      console.log(`[RolexPanel] Bootstrap admin created -> username: ${adminUser} | password: ${adminPass} (change immediately after login or set DEFAULT_ADMIN_PASS env var)`);
    }
  }
}

function logAudit(actor, action, target, ip = "") {
  db.prepare("INSERT INTO audit_logs (actor, action, target, ip) VALUES (?, ?, ?, ?)").run(
    String(actor),
    String(action),
    String(target),
    String(ip)
  );
}

function cleanupExpiredSessions() {
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    panel: u.panel,
    parent_id: u.parent_id || null,
    whatsapp_number: u.whatsapp_number || "",
    share_pct: u.share_pct,
    credit_limit: u.credit_limit,
    balance: u.balance,
    exposure: u.exposure,
    locked: Boolean(u.locked),
    bet_locked: Boolean(u.bet_locked),
    created_at: u.created_at
  };
}

initSchema();
seedIfEmpty();
cleanupExpiredSessions();

module.exports = {
  db,
  DB_PATH,
  hashPassword,
  verifyPassword,
  hashToken,
  generateSessionToken,
  makeCode,
  runTx,
  logAudit,
  cleanupExpiredSessions,
  publicUser
};
