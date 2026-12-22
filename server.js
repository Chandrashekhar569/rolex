"use strict";

require("./env").loadEnvFile();

const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const {
  db,
  hashPassword,
  verifyPassword,
  hashToken,
  generateSessionToken,
  makeCode,
  runTx,
  logAudit,
  cleanupExpiredSessions,
  publicUser
} = require("./db");
const {
  simulator,
  CASINO_GAMES,
  getProviderStatus,
  verifyHmacSignature,
  syncTheOddsApi,
  syncCricketData
} = require("./providers");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const SESSION_TTL_MS = Math.max(1, Number(process.env.SESSION_TTL_HOURS || 24)) * 60 * 60 * 1000;
const COOKIE_NAME = "rp_session";
const IS_SECURE_COOKIE = process.env.COOKIE_SECURE === "true";

const ADMIN_ROLES = new Set(["Super Admin", "Super Master", "Master", "Agent"]);
const ALLOWED_CREATE_ROLES = {
  "Super Admin": ["Super Master", "Master", "Agent", "User"],
  "Super Master": ["Master", "Agent", "User"],
  Master: ["Agent", "User"],
  Agent: ["User"]
};

function getDownlineIdSet(rootUserId) {
  const rows = db.prepare(`
    WITH RECURSIVE tree(id) AS (
      SELECT id FROM users WHERE parent_id = ?
      UNION ALL
      SELECT u.id FROM users u INNER JOIN tree t ON u.parent_id = t.id
    )
    SELECT id FROM tree
  `).all(rootUserId);
  return new Set(rows.map((r) => r.id));
}

function assertInDownline(session, targetUserId) {
  if (session.user.role === "Super Admin") return true;
  return getDownlineIdSet(session.user.id).has(Number(targetUserId));
}
const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
  "/app.js": { file: "app.js", type: "application/javascript; charset=utf-8" },
  "/exchange": { file: "exchange.html", type: "text/html; charset=utf-8" },
  "/exchange.html": { file: "exchange.html", type: "text/html; charset=utf-8" },
  "/exchange.css": { file: "exchange.css", type: "text/css; charset=utf-8" },
  "/exchange.js": { file: "exchange.js", type: "application/javascript; charset=utf-8" },
  "/panel-core.js": { file: "panel-core.js", type: "application/javascript; charset=utf-8" },
  "/gold365": { file: "gold365.html", type: "text/html; charset=utf-8" },
  "/gold365.html": { file: "gold365.html", type: "text/html; charset=utf-8" },
  "/gold365.css": { file: "gold365.css", type: "text/css; charset=utf-8" },
  "/11xplay": { file: "11xplay.html", type: "text/html; charset=utf-8" },
  "/11xplay.html": { file: "11xplay.html", type: "text/html; charset=utf-8" },
  "/11xplay.css": { file: "11xplay.css", type: "text/css; charset=utf-8" }
};

// Real-time SSE subscriber hub
const sseClients = new Set();
function broadcastSSE(eventName, payload) {
  if (sseClients.size === 0) return;
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch (_) { sseClients.delete(res); }
  }
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 65536) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Simple in-memory rate limiter for login attempts
const loginAttempts = new Map();
function isRateLimited(ip) {
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const maxAttempts = 15;
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.start > windowMs) {
    loginAttempts.set(ip, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > maxAttempts;
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) return fwd.split(",")[0].trim();
  return req.socket.remoteAddress || "";
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function setSecurityHeaders(res, isApi = true) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  if (isApi) {
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cache-Control", "no-store");
  }
}

function sendJson(res, status, payload) {
  setSecurityHeaders(res, true);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

const UPLOADS_DIR = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, "uploads"));
fs.mkdirSync(path.join(UPLOADS_DIR, "qrs"), { recursive: true });
fs.mkdirSync(path.join(UPLOADS_DIR, "screenshots"), { recursive: true });

function saveDataUrlImage(dataUrl, subdir) {
  if (!dataUrl || typeof dataUrl !== "string") return "";
  const match = dataUrl.match(/^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw Object.assign(new Error("Invalid image format. Use PNG, JPG, or WEBP."), { status: 400 });
  }
  const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
  const buf = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  if (buf.length > 5 * 1024 * 1024) {
    throw Object.assign(new Error("Image too large. Maximum size is 5 MB."), { status: 400 });
  }
  const filename = `${subdir}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
  fs.writeFileSync(path.join(UPLOADS_DIR, subdir, filename), buf);
  return `/api/uploads/${subdir}/${filename}`;
}

function getParentOwnerForUser(user) {
  if (user.parent_id) {
    const parent = db.prepare("SELECT id, username, whatsapp_number FROM users WHERE id = ?").get(user.parent_id);
    if (parent) return parent;
  }
  return db.prepare("SELECT id, username, whatsapp_number FROM users WHERE role = 'Super Admin' ORDER BY id ASC LIMIT 1").get();
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function setSessionCookie(res, token) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    "SameSite=Lax"
  ];
  if (IS_SECURE_COOKIE) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`);
}

function getAuthUser(req) {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const tokenHash = hashToken(token);
  const row = db.prepare(`
    SELECT u.*, s.expires_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash);
  if (!row) return null;
  if (row.expires_at < Date.now() || row.locked) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
    return null;
  }
  return { user: row, tokenHash };
}

function requireAuth(req, res) {
  const session = getAuthUser(req);
  if (!session) {
    sendError(res, 401, "Authentication required");
    return null;
  }
  return session;
}

function requireAdmin(req, res) {
  const session = requireAuth(req, res);
  if (!session) return null;
  if (!ADMIN_ROLES.has(session.user.role)) {
    sendError(res, 403, "Operator permissions required");
    return null;
  }
  return session;
}

function csvEscape(v) {
  const s = String(v ?? "");
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// ============================================================
// API Router
// ============================================================
async function handleApi(req, res, urlObj) {
  const { pathname, searchParams } = urlObj;
  const method = req.method || "GET";
  const ip = getClientIp(req);

  // Protected uploaded image serving (QRs & payment screenshots)
  const uploadMatch = pathname.match(/^\/api\/uploads\/(qrs|screenshots)\/([a-zA-Z0-9._-]+)$/);
  if (uploadMatch && (method === "GET" || method === "HEAD")) {
    const session = requireAuth(req, res);
    if (!session) return;
    const [, kind, filename] = uploadMatch;
    const safePath = path.resolve(UPLOADS_DIR, kind, path.basename(filename));
    if (!safePath.startsWith(path.join(UPLOADS_DIR, kind) + path.sep) || !fs.existsSync(safePath)) {
      return sendError(res, 404, "Image not found.");
    }
    const ext = path.extname(safePath).toLowerCase();
    const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp" }[ext] || "application/octet-stream";
    setSecurityHeaders(res, false);
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "private, max-age=300" });
    if (method === "HEAD") res.end();
    else res.end(fs.readFileSync(safePath));
    return;
  }

  // POST /api/admin/whatsapp (Save logged-in admin's own WhatsApp support number)
  if (pathname === "/api/admin/whatsapp" && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const cleaned = String(body.number || "").replace(/[^\d]/g, "").slice(0, 16);
    db.prepare("UPDATE users SET whatsapp_number = ? WHERE id = ?").run(cleaned, session.user.id);
    logAudit(session.user.username, "WHATSAPP_UPDATED", cleaned || "CLEARED", ip);
    return sendJson(res, 200, { whatsapp_number: cleaned });
  }

  // GET /api/admin/qrs (Admin lists their own uploaded QR codes)
  if (pathname === "/api/admin/qrs" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const qrs = db.prepare("SELECT * FROM payment_qrs WHERE owner_id = ? ORDER BY id DESC").all(session.user.id);
    return sendJson(res, 200, { qrs, whatsapp_number: session.user.whatsapp_number || "" });
  }

  // POST /api/admin/qrs (Admin uploads a new payment QR code image)
  if (pathname === "/api/admin/qrs" && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const body = await readJsonBody(req, 8 * 1024 * 1024);
    const label = String(body.label || "Payment QR").trim().slice(0, 60);
    const upiId = String(body.upiId || "").trim().slice(0, 80);
    if (!body.imageData) return sendError(res, 400, "QR code image is required.");
    const imagePath = saveDataUrlImage(body.imageData, "qrs");
    const info = db.prepare(`
      INSERT INTO payment_qrs (owner_id, label, upi_id, image_path, active)
      VALUES (?, ?, ?, ?, 1)
    `).run(session.user.id, label, upiId, imagePath);
    logAudit(session.user.username, "QR_UPLOADED", label, ip);
    const created = db.prepare("SELECT * FROM payment_qrs WHERE id = ?").get(Number(info.lastInsertRowid));
    return sendJson(res, 201, { qr: created });
  }

  // PATCH /api/admin/qrs/:id (Toggle active status)
  const qrPatchMatch = pathname.match(/^\/api\/admin\/qrs\/(\d+)$/);
  if (qrPatchMatch && method === "PATCH") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const qrId = Number(qrPatchMatch[1]);
    const row = db.prepare("SELECT * FROM payment_qrs WHERE id = ?").get(qrId);
    if (!row || (row.owner_id !== session.user.id && session.user.role !== "Super Admin")) {
      return sendError(res, 404, "QR code not found.");
    }
    const body = await readJsonBody(req);
    const nextActive = typeof body.active === "boolean" ? Number(body.active) : (row.active ? 0 : 1);
    db.prepare("UPDATE payment_qrs SET active = ? WHERE id = ?").run(nextActive, qrId);
    return sendJson(res, 200, { qr: db.prepare("SELECT * FROM payment_qrs WHERE id = ?").get(qrId) });
  }

  // DELETE /api/admin/qrs/:id
  if (qrPatchMatch && method === "DELETE") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const qrId = Number(qrPatchMatch[1]);
    const row = db.prepare("SELECT * FROM payment_qrs WHERE id = ?").get(qrId);
    if (!row || (row.owner_id !== session.user.id && session.user.role !== "Super Admin")) {
      return sendError(res, 404, "QR code not found.");
    }
    db.prepare("DELETE FROM payment_qrs WHERE id = ?").run(qrId);
    logAudit(session.user.username, "QR_DELETED", row.label, ip);
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/v1/wallet/config (Returns ONLY this player's parent admin's QRs & WhatsApp number!)
  if (pathname === "/api/v1/wallet/config" && method === "GET") {
    const session = getAuthUser(req);
    if (!session) return sendJson(res, 200, { qrs: [], whatsapp_number: "", admin_name: "" });
    const owner = getParentOwnerForUser(session.user);
    if (!owner) return sendJson(res, 200, { qrs: [], whatsapp_number: "", admin_name: "" });
    let qrs = db.prepare("SELECT id, label, upi_id, image_path FROM payment_qrs WHERE owner_id = ? AND active = 1 ORDER BY id DESC").all(owner.id);
    // Fallback to Super Admin QR codes only if parent has none uploaded
    if (qrs.length === 0 && owner.id !== session.user.id) {
      const sa = db.prepare("SELECT id FROM users WHERE role = 'Super Admin' ORDER BY id ASC LIMIT 1").get();
      if (sa && sa.id !== owner.id) {
        qrs = db.prepare("SELECT id, label, upi_id, image_path FROM payment_qrs WHERE owner_id = ? AND active = 1 ORDER BY id DESC").all(sa.id);
      }
    }
    return sendJson(res, 200, {
      qrs,
      whatsapp_number: owner.whatsapp_number || "",
      admin_name: owner.username
    });
  }

  // Health probe
  if (pathname === "/api/health" && method === "GET") {
    const dbCheck = db.prepare("SELECT 1 AS ok").get();
    return sendJson(res, 200, { status: "ok", db: Boolean(dbCheck?.ok), uptime: Math.floor(process.uptime()) });
  }

  // POST /api/auth/login
  if (pathname === "/api/auth/login" && method === "POST") {
    if (isRateLimited(ip)) {
      return sendError(res, 429, "Too many login attempts. Please wait 5 minutes.");
    }
    const body = await readJsonBody(req);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!username || !password) return sendError(res, 400, "Username and password are required.");

    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (!user || !verifyPassword(password, user.password_hash)) {
      logAudit(username || "UNKNOWN", "LOGIN_FAILED", "Invalid credentials", ip);
      return sendError(res, 401, "Invalid username or password.");
    }
    if (user.locked) {
      logAudit(user.username, "LOGIN_BLOCKED", "Account is locked", ip);
      return sendError(res, 403, "This account is locked. Contact your administrator.");
    }
    // Block players (role='User') from signing into the RolexPanel Admin portal
    if (body.portal === "admin" && !ADMIN_ROLES.has(user.role)) {
      logAudit(user.username, "ADMIN_LOGIN_DENIED", "Player attempted RolexPanel access", ip);
      const panelMap = { Gold365: "/gold365", "11xplay": "/11xplay" };
      const targetUrl = panelMap[user.panel] || "/exchange";
      return sendError(res, 403, `Players cannot access RolexPanel. Please log in on your platform: ${targetUrl}`);
    }

    const token = generateSessionToken();
    const expiresAt = Date.now() + SESSION_TTL_MS;
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
      hashToken(token),
      user.id,
      expiresAt
    );
    logAudit(user.username, "LOGIN", `Role: ${user.role}`, ip);
    setSessionCookie(res, token);
    return sendJson(res, 200, { user: publicUser(user) });
  }

  // POST /api/auth/register (Public player signup — strictly 'User' role)
  if (pathname === "/api/auth/register" && method === "POST") {
    if (isRateLimited(ip)) {
      return sendError(res, 429, "Too many requests. Please wait a few minutes.");
    }
    const body = await readJsonBody(req);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return sendError(res, 400, "Username must be 3–32 chars (letters, numbers, _ . -).");
    }
    if (password.length < 6) {
      return sendError(res, 400, "Password must be at least 6 characters.");
    }
    const exists = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (exists) return sendError(res, 409, "Username is already taken.");

    const created = runTx(() => {
      const info = db.prepare(`
        INSERT INTO users (username, password_hash, role, panel, share_pct, credit_limit, balance, exposure, locked, bet_locked)
        VALUES (?, ?, 'User', 'ApexExch', 0, 10000, 10000, 0, 0, 0)
      `).run(username, hashPassword(password));
      const userId = Number(info.lastInsertRowid);
      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, 'ApexExch', 'Welcome Starting Balance', 'CREDIT', '—', 10000, 10000, 'COMPLETED')
      `).run(userId, username);
      logAudit(username, "PLAYER_SIGNUP", "Self-registered User", ip);
      return db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    });

    const token = generateSessionToken();
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
      hashToken(token), created.id, Date.now() + SESSION_TTL_MS
    );
    setSessionCookie(res, token);
    return sendJson(res, 201, { user: publicUser(created) });
  }

  // POST /api/auth/demo (One-click Demo Player ID login — strictly 'User' role)
  if (pathname === "/api/auth/demo" && method === "POST") {
    let demoUser = db.prepare("SELECT * FROM users WHERE username = 'DEMO_PLAYER' COLLATE NOCASE").get();
    if (!demoUser) {
      const info = db.prepare(`
        INSERT INTO users (username, password_hash, role, panel, share_pct, credit_limit, balance, exposure, locked, bet_locked)
        VALUES ('DEMO_PLAYER', ?, 'User', 'ApexExch', 0, 50000, 50000, 0, 0, 0)
      `).run(hashPassword(generateSessionToken()));
      demoUser = db.prepare("SELECT * FROM users WHERE id = ?").get(Number(info.lastInsertRowid));
      logAudit("DEMO_PLAYER", "DEMO_CREATED", "Auto-created Demo Player ID", ip);
    } else if (demoUser.locked) {
      db.prepare("UPDATE users SET locked = 0 WHERE id = ?").run(demoUser.id);
      demoUser.locked = 0;
    }
    const token = generateSessionToken();
    db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
      hashToken(token), demoUser.id, Date.now() + SESSION_TTL_MS
    );
    setSessionCookie(res, token);
    return sendJson(res, 200, { user: publicUser(demoUser) });
  }

  // POST /api/auth/logout
  if (pathname === "/api/auth/logout" && method === "POST") {
    const session = getAuthUser(req);
    if (session) {
      db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(session.tokenHash);
      logAudit(session.user.username, "LOGOUT", "Session ended", ip);
    }
    clearSessionCookie(res);
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/auth/me
  if (pathname === "/api/auth/me" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    return sendJson(res, 200, { user: publicUser(session.user) });
  }

  // POST /api/auth/change-password
  if (pathname === "/api/auth/change-password" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const currentPassword = String(body.currentPassword || "");
    const newPassword = String(body.newPassword || "");
    if (newPassword.length < 6) {
      return sendError(res, 400, "New password must be at least 6 characters.");
    }
    if (!verifyPassword(currentPassword, session.user.password_hash)) {
      return sendError(res, 400, "Current password is incorrect.");
    }
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(
      hashPassword(newPassword),
      session.user.id
    );
    logAudit(session.user.username, "PASSWORD_CHANGED", session.user.username, ip);
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/dashboard (Operators only — scoped to downline for non-Super Admin)
  if (pathname === "/api/dashboard" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const isSA = session.user.role === "Super Admin";
    const allowedIds = isSA ? null : getDownlineIdSet(session.user.id);
    const totalUsers = isSA ? db.prepare("SELECT COUNT(*) AS c FROM users").get().c : allowedIds.size;
    const allOpenBets = db.prepare("SELECT user_id FROM bets WHERE status = 'OPEN'").all();
    const openBets = isSA ? allOpenBets.length : allOpenBets.filter((b) => allowedIds.has(b.user_id) || b.user_id === session.user.id).length;
    const allPendingReqs = db.prepare("SELECT user_id FROM requests WHERE status = 'PENDING'").all();
    const pendingRequests = isSA ? allPendingReqs.length : allPendingReqs.filter((r) => allowedIds.has(r.user_id)).length;
    const panels = db.prepare("SELECT * FROM panel_endpoints").all();
    const allLedger = db.prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT 100").all();
    const recentLedger = (isSA ? allLedger : allLedger.filter((l) => allowedIds.has(l.user_id) || l.user_id === session.user.id)).slice(0, 6);
    return sendJson(res, 200, {
      user: publicUser(session.user),
      stats: { totalUsers, openBets, pendingRequests, onlinePanels: panels.length },
      panels,
      recentLedger
    });
  }

  // GET /api/panels
  if (pathname === "/api/panels" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const panels = db.prepare("SELECT * FROM panel_endpoints").all();
    return sendJson(res, 200, { panels });
  }

  // GET /api/markets
  if (pathname === "/api/markets" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const sport = searchParams.get("sport") || "all";
    const markets = sport === "all"
      ? db.prepare("SELECT * FROM markets").all()
      : db.prepare("SELECT * FROM markets WHERE sport = ?").all(sport);
    return sendJson(res, 200, { markets });
  }

  // GET /api/users (Super Admin sees all; Super Master / Master / Agent see ONLY their own downline tree)
  if (pathname === "/api/users" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const q = (searchParams.get("q") || "").trim().toLowerCase();
    let rows = db.prepare(`
      SELECT u.*, p.username AS created_by_name, p.role AS created_by_role
      FROM users u
      LEFT JOIN users p ON p.id = u.parent_id
      ORDER BY u.id DESC
    `).all();
    if (session.user.role !== "Super Admin") {
      const allowedIds = getDownlineIdSet(session.user.id);
      rows = rows.filter((u) => allowedIds.has(u.id));
    }
    if (q) {
      rows = rows.filter((u) =>
        u.username.toLowerCase().includes(q) ||
        u.panel.toLowerCase().includes(q) ||
        u.role.toLowerCase().includes(q) ||
        (u.created_by_name || "").toLowerCase().includes(q)
      );
    }
    const users = rows.map((r) => ({
      ...publicUser(r),
      created_by_name: r.created_by_name || "SYSTEM",
      created_by_role: r.created_by_role || ""
    }));
    return sendJson(res, 200, { users, allowedRoles: ALLOWED_CREATE_ROLES[session.user.role] || [] });
  }

  // POST /api/users (Strictly enforces role-creation hierarchy & Agent single-portal lock)
  if (pathname === "/api/users" && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const role = String(body.role || "User");
    let panel = String(body.panel || session.user.panel || "Laser");
    const credit = Math.max(0, Number(body.credit) || 0);
    const share = Math.max(0, Math.min(100, Number(body.share) || 0));

    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return sendError(res, 400, "Username must be 3–32 chars (letters, numbers, _ . -).");
    }
    if (password.length < 6) {
      return sendError(res, 400, "Initial password must be at least 6 characters.");
    }
    const allowedRoles = ALLOWED_CREATE_ROLES[session.user.role] || [];
    if (!allowedRoles.includes(role)) {
      return sendError(res, 403, `${session.user.role} cannot create '${role}' accounts. Allowed: ${allowedRoles.join(", ")}.`);
    }
    // Agent can ONLY create players on their own single assigned portal (unless assigned RolexPanel = all 3)
    if (session.user.role === "Agent" && session.user.panel !== "RolexPanel") {
      if (body.panel && body.panel !== session.user.panel) {
        return sendError(res, 403, `Agents can only create users on their assigned portal (${session.user.panel}).`);
      }
      panel = session.user.panel;
    }

    const exists = db.prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (exists) return sendError(res, 409, "Username already exists.");

    const created = runTx(() => {
      const creator = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (credit > 0 && session.user.role !== "Super Admin" && credit > creator.balance) {
        throw Object.assign(new Error(`Insufficient coins in your balance (${creator.balance}).`), { status: 400 });
      }
      if (credit > 0 && session.user.role !== "Super Admin") {
        db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(+(creator.balance - credit).toFixed(2), creator.id);
      }
      const info = db.prepare(`
        INSERT INTO users (username, password_hash, role, panel, parent_id, share_pct, credit_limit, balance, exposure, locked, bet_locked)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0)
      `).run(username, hashPassword(password), role, panel, session.user.id, share, credit, credit);
      const userId = Number(info.lastInsertRowid);
      if (credit > 0) {
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, 'CREDIT', '—', ?, ?, 'COMPLETED')
        `).run(userId, username, panel, `Initial Coins (${role}: ${username} · from ${creator.username})`, credit, credit);
      }
      logAudit(session.user.username, "USER_CREATED", `${username} (${role} · ${panel})`, ip);
      return db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    });

    return sendJson(res, 201, { user: publicUser(created) });
  }

  // POST /api/admin/tokens/mint (Super Admin ONLY — mints new tokens into Super Admin treasury)
  if (pathname === "/api/admin/tokens/mint" && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    if (session.user.role !== "Super Admin") {
      return sendError(res, 403, "Only Super Admin can add/mint new coins.");
    }
    const body = await readJsonBody(req);
    const amount = Number(body.amount);
    const remark = String(body.remark || "").trim().slice(0, 120);
    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 400, "Coin amount must be greater than zero.");
    }

    const updated = runTx(() => {
      const sa = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      const newBalance = +(sa.balance + amount).toFixed(2);
      const newCredit = +(sa.credit_limit + amount).toFixed(2);
      db.prepare("UPDATE users SET balance = ?, credit_limit = ? WHERE id = ?").run(newBalance, newCredit, sa.id);
      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, 'RolexPanel', ?, 'CREDIT', '—', ?, ?, 'COMPLETED')
      `).run(sa.id, sa.username, `Coins Added by Super Admin${remark ? " · " + remark : ""}`, amount, newBalance);
      logAudit(sa.username, "TOKENS_MINTED", `+${amount}${remark ? " · " + remark : ""}`, ip);
      return db.prepare("SELECT * FROM users WHERE id = ?").get(sa.id);
    });

    return sendJson(res, 200, { user: publicUser(updated) });
  }

  // POST /api/users/:id/dw (Circulates tokens atomically between sender admin & target user)
  const dwMatch = pathname.match(/^\/api\/users\/(\d+)\/dw$/);
  if (dwMatch && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const targetId = Number(dwMatch[1]);
    const body = await readJsonBody(req);
    const type = body.type === "WITHDRAW" ? "WITHDRAW" : "DEPOSIT";
    const amount = Number(body.amount);
    const remark = String(body.remark || "").trim().slice(0, 120);

    if (!Number.isFinite(amount) || amount <= 0) {
      return sendError(res, 400, "Amount must be greater than zero.");
    }
    if (targetId === session.user.id) {
      return sendError(res, 400, "Use 'Add Coins' (Super Admin) to add coins to your own balance.");
    }
    if (!assertInDownline(session, targetId)) {
      return sendError(res, 403, "You can only manage coins for users in your own downline.");
    }

    const updated = runTx(() => {
      const sender = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      const target = db.prepare("SELECT * FROM users WHERE id = ?").get(targetId);
      if (!target) throw Object.assign(new Error("User not found"), { status: 404 });

      let senderNewBal = sender.balance;
      let targetNewBal = target.balance;
      let targetNewCredit = target.credit_limit;

      if (type === "DEPOSIT") {
        if (amount > sender.balance) {
          throw Object.assign(new Error(`Insufficient coins in your balance (${sender.balance}).`), { status: 400 });
        }
        senderNewBal = +(sender.balance - amount).toFixed(2);
        targetNewBal = +(target.balance + amount).toFixed(2);
        targetNewCredit = +(target.credit_limit + amount).toFixed(2);
      } else {
        if (amount > target.balance) {
          throw Object.assign(new Error("Insufficient user balance for withdrawal."), { status: 400 });
        }
        targetNewBal = +(target.balance - amount).toFixed(2);
        senderNewBal = +(sender.balance + amount).toFixed(2);
      }

      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(senderNewBal, sender.id);
      db.prepare("UPDATE users SET balance = ?, credit_limit = ? WHERE id = ?").run(targetNewBal, targetNewCredit, target.id);

      const note = remark ? ` · ${remark}` : "";
      // Sender ledger entry
      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, ?, ?, ?, '—', ?, ?, 'COMPLETED')
      `).run(
        sender.id, sender.username, target.panel,
        `${type === "DEPOSIT" ? "Coins Sent to" : "Coins Recalled from"} ${target.username}${note}`,
        type === "DEPOSIT" ? "DEBIT" : "CREDIT",
        amount, senderNewBal
      );
      // Target ledger entry
      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, ?, ?, ?, '—', ?, ?, 'COMPLETED')
      `).run(
        target.id, target.username, target.panel,
        `${type === "DEPOSIT" ? "Coins Received from" : "Coins Returned to"} ${sender.username}${note}`,
        type === "DEPOSIT" ? "CREDIT" : "DEBIT",
        amount, targetNewBal
      );

      logAudit(sender.username, `CHAIN_${type}`, `${sender.username} ${type === "DEPOSIT" ? "->" : "<-"} ${target.username}: ${amount}`, ip);
      return {
        user: db.prepare("SELECT * FROM users WHERE id = ?").get(target.id),
        operator: db.prepare("SELECT * FROM users WHERE id = ?").get(sender.id)
      };
    });

    return sendJson(res, 200, { user: publicUser(updated.user), operator: publicUser(updated.operator) });
  }

  // PATCH /api/users/:id/locks
  const lockMatch = pathname.match(/^\/api\/users\/(\d+)\/locks$/);
  if (lockMatch && method === "PATCH") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const targetId = Number(lockMatch[1]);
    const body = await readJsonBody(req);
    const target = db.prepare("SELECT * FROM users WHERE id = ?").get(targetId);
    if (!target) return sendError(res, 404, "User not found.");
    if (!assertInDownline(session, target.id)) {
      return sendError(res, 403, "You can only reset passwords for users in your own downline.");
    }
    if (target.id === session.user.id && body.locked === true) {
      return sendError(res, 400, "You cannot lock your own active account.");
    }
    if (!assertInDownline(session, target.id)) {
      return sendError(res, 403, "You can only lock/unlock users in your own downline.");
    }

    const nextLocked = typeof body.locked === "boolean" ? Number(body.locked) : target.locked;
    const nextBetLocked = typeof body.bet_locked === "boolean" ? Number(body.bet_locked) : target.bet_locked;
    db.prepare("UPDATE users SET locked = ?, bet_locked = ? WHERE id = ?").run(nextLocked, nextBetLocked, target.id);
    if (nextLocked) {
      db.prepare("DELETE FROM sessions WHERE user_id = ?").run(target.id);
    }
    logAudit(session.user.username, "USER_LOCK_UPDATE", `${target.username} locked=${nextLocked} bet_locked=${nextBetLocked}`, ip);
    return sendJson(res, 200, { user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(target.id)) });
  }

  // POST /api/users/:id/reset-password
  const resetPwMatch = pathname.match(/^\/api\/users\/(\d+)\/reset-password$/);
  if (resetPwMatch && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const targetId = Number(resetPwMatch[1]);
    const body = await readJsonBody(req);
    const newPassword = String(body.newPassword || "");
    if (newPassword.length < 6) return sendError(res, 400, "Password must be at least 6 characters.");
    const target = db.prepare("SELECT * FROM users WHERE id = ?").get(targetId);
    if (!target) return sendError(res, 404, "User not found.");
    if (!assertInDownline(session, target.id)) {
      return sendError(res, 403, "You can only reset passwords for users in your own downline.");
    }

    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(newPassword), target.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(target.id, session.tokenHash);
    logAudit(session.user.username, "USER_PASSWORD_RESET", target.username, ip);
    return sendJson(res, 200, { ok: true });
  }

  // GET /api/bets (Strictly scoped: SA=all, Operators=own+downline, Users=own only)
  if (pathname === "/api/bets" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const panel = searchParams.get("panel") || "all";
    let bets = panel === "all"
      ? db.prepare("SELECT * FROM bets ORDER BY created_at DESC, id DESC").all()
      : db.prepare("SELECT * FROM bets WHERE panel = ? ORDER BY created_at DESC, id DESC").all(panel);
    if (session.user.role === "User") {
      bets = bets.filter((b) => b.user_id === session.user.id);
    } else if (session.user.role !== "Super Admin") {
      const allowedIds = getDownlineIdSet(session.user.id);
      bets = bets.filter((b) => b.user_id === session.user.id || allowedIds.has(b.user_id));
    }
    return sendJson(res, 200, { bets });
  }

  // POST /api/bets
  if (pathname === "/api/bets" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const panel = String(body.panel || "Laser247");
    const selection = String(body.selection || "").trim().slice(0, 140);
    const side = body.side === "LAY" ? "LAY" : "BACK";
    const odds = Number(body.odds);
    const stake = Number(body.stake);
    const marketId = body.marketId ? String(body.marketId) : null;

    if (!selection || !Number.isFinite(odds) || odds <= 1 || !Number.isFinite(stake) || stake < 100) {
      return sendError(res, 400, "Invalid bet parameters (minimum stake 100, odds > 1.0).");
    }

    const exposure = side === "BACK" ? stake : +(stake * (odds - 1)).toFixed(2);
    const result = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) {
        throw Object.assign(new Error("Betting is locked for your account."), { status: 403 });
      }
      if (exposure > user.balance) {
        throw Object.assign(new Error("Insufficient available balance for this exposure."), { status: 400 });
      }
      const newBalance = +(user.balance - exposure).toFixed(2);
      const newExposure = +(user.exposure + exposure).toFixed(2);
      const betId = makeCode("BT");

      db.prepare("UPDATE users SET balance = ?, exposure = ? WHERE id = ?").run(newBalance, newExposure, user.id);
      db.prepare(`
        INSERT INTO bets (id, user_id, username, panel, market_id, selection, side, odds, stake, exposure, status, pnl)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', 0)
      `).run(betId, user.id, user.username, panel, marketId, selection, side, odds, stake, exposure);

      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'MATCHED')
      `).run(user.id, user.username, panel, `${selection} (${betId})`, side, odds.toFixed(2), stake, newBalance);

      logAudit(user.username, "BET_PLACED", `${betId} ${side} ${odds} x ${stake} (${panel})`, ip);
      return {
        bet: db.prepare("SELECT * FROM bets WHERE id = ?").get(betId),
        user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id))
      };
    });

    return sendJson(res, 201, result);
  }

  // POST /api/bets/:id/settle
  const settleMatch = pathname.match(/^\/api\/bets\/([A-Za-z0-9-]+)\/settle$/);
  if (settleMatch && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const betId = settleMatch[1];
    const body = await readJsonBody(req);
    const outcome = String(body.outcome || "").toUpperCase();
    if (!["WON", "LOST", "VOID"].includes(outcome)) {
      return sendError(res, 400, "Outcome must be WON, LOST, or VOID.");
    }

    const updated = runTx(() => {
      const bet = db.prepare("SELECT * FROM bets WHERE id = ?").get(betId);
      if (!bet) throw Object.assign(new Error("Bet not found."), { status: 404 });
      if (bet.status !== "OPEN") throw Object.assign(new Error("Bet is already settled."), { status: 400 });

      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(bet.user_id);
      const profit = bet.side === "BACK" ? +(bet.stake * (bet.odds - 1)).toFixed(2) : bet.stake;
      let newBalance = user.balance;
      const newExposure = Math.max(0, +(user.exposure - bet.exposure).toFixed(2));
      let pnl = 0;

      if (outcome === "WON") {
        newBalance = +(user.balance + bet.exposure + profit).toFixed(2);
        pnl = profit;
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, 'CREDIT', ?, ?, ?, 'SETTLED')
        `).run(user.id, user.username, bet.panel, `Bet Won (${bet.id} · ${bet.selection})`, bet.odds.toFixed(2), bet.exposure + profit, newBalance);
      } else if (outcome === "VOID") {
        newBalance = +(user.balance + bet.exposure).toFixed(2);
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, 'CREDIT', ?, ?, ?, 'VOID')
        `).run(user.id, user.username, bet.panel, `Bet Voided (${bet.id})`, bet.odds.toFixed(2), bet.exposure, newBalance);
      } else {
        pnl = -bet.exposure;
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, 'DEBIT', ?, ?, ?, 'SETTLED')
        `).run(user.id, user.username, bet.panel, `Bet Lost (${bet.id} · ${bet.selection})`, bet.odds.toFixed(2), bet.exposure, newBalance);
      }

      db.prepare("UPDATE users SET balance = ?, exposure = ? WHERE id = ?").run(newBalance, newExposure, user.id);
      db.prepare("UPDATE bets SET status = ?, pnl = ?, settled_at = datetime('now') WHERE id = ?").run(outcome, pnl, bet.id);
      logAudit(session.user.username, "BET_SETTLED", `${bet.id} -> ${outcome}`, ip);
      return db.prepare("SELECT * FROM bets WHERE id = ?").get(bet.id);
    });

    return sendJson(res, 200, { bet: updated });
  }

  // GET /api/v1/wallet/requests (Player's own Deposit/Withdraw request history)
  if (pathname === "/api/v1/wallet/requests" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const requests = db.prepare("SELECT * FROM requests WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 20").all(session.user.id);
    return sendJson(res, 200, { requests });
  }

  // POST /api/v1/wallet/request (Player submits Deposit w/ screenshot or Withdraw request -> Admin Queue)
  if (pathname === "/api/v1/wallet/request" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req, 8 * 1024 * 1024);
    const type = String(body.type || "DEPOSIT").toUpperCase() === "WITHDRAW" ? "WITHDRAW" : "DEPOSIT";
    const methodName = ["UPI", "IMPS", "USDT"].includes(String(body.method || "").toUpperCase())
      ? String(body.method).toUpperCase()
      : "UPI";
    const amount = Number(body.amount);
    const remark = String(body.remark || "").trim().slice(0, 120);
    const qrId = body.qrId ? Number(body.qrId) : null;

    if (!Number.isFinite(amount) || amount < 100) {
      return sendError(res, 400, "Minimum request amount is ₹100.");
    }
    if (type === "WITHDRAW" && amount > session.user.balance) {
      return sendError(res, 400, "Insufficient available balance for this withdrawal.");
    }

    const screenshotPath = body.screenshotData ? saveDataUrlImage(body.screenshotData, "screenshots") : "";
    const reqId = makeCode("REQ");
    db.prepare(`
      INSERT INTO requests (id, user_id, username, panel, type, method, amount, remark, status, screenshot_path, qr_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
    `).run(reqId, session.user.id, session.user.username, session.user.panel || "ApexExch", type, methodName, amount, remark, screenshotPath, qrId);

    logAudit(session.user.username, `PLAYER_${type}_REQUEST`, `${reqId} · ${methodName} · ${amount}${screenshotPath ? " · screenshot attached" : ""}`, ip);
    const created = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqId);
    return sendJson(res, 201, { request: created });
  }

  // GET /api/requests (Super Admin sees all; other admins see only their own downline users' requests)
  if (pathname === "/api/requests" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const requests = session.user.role === "Super Admin"
      ? db.prepare("SELECT * FROM requests ORDER BY created_at DESC, id DESC").all()
      : db.prepare(`
          SELECT r.* FROM requests r
          JOIN users u ON u.id = r.user_id
          WHERE u.parent_id = ?
          ORDER BY r.created_at DESC, r.id DESC
        `).all(session.user.id);
    return sendJson(res, 200, { requests });
  }

  // POST /api/requests/:id/process
  const reqProcMatch = pathname.match(/^\/api\/requests\/([A-Za-z0-9-]+)\/process$/);
  if (reqProcMatch && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const reqId = reqProcMatch[1];
    const body = await readJsonBody(req);
    const approve = Boolean(body.approve);

    const updated = runTx(() => {
      const r = db.prepare("SELECT * FROM requests WHERE id = ?").get(reqId);
      if (!r) throw Object.assign(new Error("Request not found."), { status: 404 });
      if (r.status !== "PENDING") throw Object.assign(new Error("Request already processed."), { status: 400 });

      const nextStatus = approve ? "APPROVED" : "REJECTED";
      if (approve) {
        const approver = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
        const target = db.prepare("SELECT * FROM users WHERE id = ?").get(r.user_id);
        let approverNewBal = approver.balance;
        let targetNewBal = target.balance;

        if (r.type === "DEPOSIT") {
          if (r.amount > approver.balance) {
            throw Object.assign(new Error(`Insufficient coins in your balance (${approver.balance}) to approve deposit.`), { status: 400 });
          }
          approverNewBal = +(approver.balance - r.amount).toFixed(2);
          targetNewBal = +(target.balance + r.amount).toFixed(2);
        } else {
          if (r.amount > target.balance) {
            throw Object.assign(new Error("User balance is too low to approve withdrawal."), { status: 400 });
          }
          targetNewBal = +(target.balance - r.amount).toFixed(2);
          approverNewBal = +(approver.balance + r.amount).toFixed(2);
        }

        db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(approverNewBal, approver.id);
        db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(targetNewBal, target.id);
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, ?, '—', ?, ?, 'COMPLETED')
        `).run(
          approver.id, approver.username, r.panel,
          `${r.type} ${r.id} (${r.type === "DEPOSIT" ? "Sent to" : "Returned from"} ${r.username})`,
          r.type === "DEPOSIT" ? "DEBIT" : "CREDIT",
          r.amount, approverNewBal
        );
        db.prepare(`
          INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
          VALUES (?, ?, ?, ?, ?, '—', ?, ?, 'COMPLETED')
        `).run(
          target.id, target.username, r.panel,
          `${r.type} Approved (${r.id} · by ${approver.username})`,
          r.type === "DEPOSIT" ? "CREDIT" : "DEBIT",
          r.amount, targetNewBal
        );
      }

      db.prepare("UPDATE requests SET status = ?, processed_by = ?, processed_at = datetime('now') WHERE id = ?")
        .run(nextStatus, session.user.username, r.id);
      logAudit(session.user.username, `REQUEST_${nextStatus}`, `${r.id} (${r.username} · ${r.amount})`, ip);
      return db.prepare("SELECT * FROM requests WHERE id = ?").get(r.id);
    });

    return sendJson(res, 200, { request: updated });
  }

  // GET /api/statement (Strictly scoped: SA=all, Operators=own+downline, Users=own only)
  if (pathname === "/api/statement" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const panel = searchParams.get("panel") || "all";
    let entries = panel === "all"
      ? db.prepare("SELECT * FROM ledger ORDER BY id DESC LIMIT 200").all()
      : db.prepare("SELECT * FROM ledger WHERE panel = ? ORDER BY id DESC LIMIT 200").all(panel);
    if (session.user.role === "User") {
      entries = entries.filter((l) => l.user_id === session.user.id);
    } else if (session.user.role !== "Super Admin") {
      const allowedIds = getDownlineIdSet(session.user.id);
      entries = entries.filter((l) => l.user_id === session.user.id || allowedIds.has(l.user_id));
    }
    return sendJson(res, 200, { entries });
  }

  // GET /api/statement/export (Strictly scoped)
  if (pathname === "/api/statement/export" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const panel = searchParams.get("panel") || "all";
    let rows = panel === "all"
      ? db.prepare("SELECT * FROM ledger ORDER BY id DESC").all()
      : db.prepare("SELECT * FROM ledger WHERE panel = ? ORDER BY id DESC").all(panel);
    if (session.user.role === "User") {
      rows = rows.filter((l) => l.user_id === session.user.id);
    } else if (session.user.role !== "Super Admin") {
      const allowedIds = getDownlineIdSet(session.user.id);
      rows = rows.filter((l) => l.user_id === session.user.id || allowedIds.has(l.user_id));
    }
    const header = "ID,CreatedAt,Username,Panel,Description,Type,Odds,Amount,BalanceAfter,Status\n";
    const body = rows.map((r) =>
      [r.id, r.created_at, r.username, r.panel, r.description, r.type, r.odds, r.amount, r.balance_after ?? "", r.status]
        .map(csvEscape).join(",")
    ).join("\n");
    setSecurityHeaders(res, true);
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="rolexpanel-statement.csv"'
    });
    res.end(header + body);
    return;
  }

  // GET /api/reports/pnl
  if (pathname === "/api/reports/pnl" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const panels = db.prepare("SELECT name, accent FROM panel_endpoints").all();
    const betStats = db.prepare(`
      SELECT panel,
             COUNT(*) AS bet_count,
             COALESCE(SUM(stake), 0) AS turnover,
             COALESCE(SUM(pnl), 0) AS total_pnl
      FROM bets
      GROUP BY panel
    `).all();
    const map = new Map(betStats.map((b) => [b.panel, b]));
    const summary = panels.map((p) => {
      const s = map.get(p.name) || { bet_count: 0, turnover: 0, total_pnl: 0 };
      return {
        panel: p.name,
        accent: p.accent,
        bet_count: s.bet_count,
        turnover: s.turnover,
        pnl: s.total_pnl
      };
    });
    return sendJson(res, 200, { summary });
  }

  // GET /api/audit-logs
  if (pathname === "/api/audit-logs" && method === "GET") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const logs = db.prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100").all();
    return sendJson(res, 200, { logs });
  }

  // ============================================================
  // V1 EXCHANGE, LIVE SCORE, STREAM & SEAMLESS WALLET APIS
  // ============================================================

  // GET /api/v1/bootstrap (Guest-browse friendly; returns user: null when logged out)
  if (pathname === "/api/v1/bootstrap" && method === "GET") {
    const session = getAuthUser(req);
    return sendJson(res, 200, {
      brand: "ApexExch",
      providers: getProviderStatus(),
      user: session ? publicUser(session.user) : null,
      keyMaps: {
        market_odds_keys: ["selection_id", "status", "back_depth", "lay_depth"],
        fancy_odds_keys: ["selection_id", "name", "min_bet", "max_bet", "bet_delay", "bet_allow", "back_rate", "back_price", "lay_rate", "lay_price", "ball_running", "suspended", "status"]
      }
    });
  }

  // GET /api/v1/providers
  if (pathname === "/api/v1/providers" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    return sendJson(res, 200, { providers: getProviderStatus() });
  }

  // POST /api/v1/admin/sync-feeds (Manual refresh for Odds API & CricketData)
  if (pathname === "/api/v1/admin/sync-feeds" && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const [updatedMarkets, scUpdates] = await Promise.all([
      syncTheOddsApi(db),
      syncCricketData(db)
    ]);
    if (updatedMarkets.length > 0 || scUpdates.length > 0) {
      broadcastSSE("market_update", { version: simulator.version, updatedMarkets, scUpdates });
    }
    return sendJson(res, 200, {
      syncedMarkets: updatedMarkets.length,
      syncedCricketMatches: scUpdates.length,
      providers: getProviderStatus()
    });
  }

  // GET /api/v1/events (Guest-browse friendly public odds feed)
  if (pathname === "/api/v1/events" && method === "GET") {
    const sport = searchParams.get("sport") || "all";
    const rows = sport === "all"
      ? db.prepare("SELECT * FROM markets").all()
      : db.prepare("SELECT * FROM markets WHERE sport = ?").all(sport);
    const events = rows.map((r) => ({
      ...simulator.formatMarketPayload(r),
      scorecard: simulator.getScorecard(r.id)
    }));
    return sendJson(res, 200, { events, version: simulator.version });
  }

  // GET /api/v1/events/:id
  const eventMatch = pathname.match(/^\/api\/v1\/events\/([A-Za-z0-9_-]+)$/);
  if (eventMatch && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    const row = db.prepare("SELECT * FROM markets WHERE id = ?").get(eventMatch[1]);
    if (!row) return sendError(res, 404, "Event not found.");
    return sendJson(res, 200, {
      event: simulator.formatMarketPayload(row),
      scorecard: simulator.getScorecard(row.id)
    });
  }

  // GET /api/v1/stream (Real-Time SSE Feed)
  if (pathname === "/api/v1/stream" && method === "GET") {
    const session = requireAuth(req, res);
    if (!session) return;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, version: simulator.version })}\n\n`);
    sseClients.add(res);
    req.on("close", () => sseClients.delete(res));
    return;
  }

  // POST /api/v1/bets/place (Idempotent, Market-Checked, Atomic)
  if (pathname === "/api/v1/bets/place" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const idemKey = String(req.headers["idempotency-key"] || body.idempotencyKey || "").trim() || null;
    const marketId = String(body.marketId || "").trim();
    const selection = String(body.selection || "").trim().slice(0, 140);
    const sideRaw = String(body.side || "BACK").toUpperCase();
    const side = sideRaw === "LAY" || sideRaw === "NO" ? "LAY" : "BACK";
    const odds = Number(body.odds);
    const stake = Number(body.stake);

    if (!selection || !Number.isFinite(odds) || odds <= 1 || !Number.isFinite(stake) || stake < 100) {
      return sendError(res, 400, "Minimum stake is ₹100 and odds must exceed 1.00.");
    }

    if (idemKey) {
      const existing = db.prepare("SELECT * FROM bets WHERE idempotency_key = ?").get(idemKey);
      if (existing) {
        const u = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
        return sendJson(res, 200, { bet: existing, user: publicUser(u), deduplicated: true });
      }
    }

    const result = runTx(() => {
      if (marketId) {
        const mkt = db.prepare("SELECT * FROM markets WHERE id = ?").get(marketId);
        if (mkt) {
          if (mkt.status !== "OPEN" && mkt.status !== "LIVE") {
            throw Object.assign(new Error("Market is currently SUSPENDED."), { status: 409 });
          }
          if (mkt.ball_running) {
            throw Object.assign(new Error("Ball running — bets temporarily paused."), { status: 409 });
          }
          if (stake < mkt.min_bet || stake > mkt.max_bet) {
            throw Object.assign(new Error(`Stake must be between ₹${mkt.min_bet} and ₹${mkt.max_bet}.`), { status: 400 });
          }
        }
      }

      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) {
        throw Object.assign(new Error("Betting is locked for your account."), { status: 403 });
      }

      const exposure = side === "BACK" ? stake : +(stake * (odds - 1)).toFixed(2);
      if (exposure > user.balance) {
        throw Object.assign(new Error("Insufficient available balance for this liability."), { status: 400 });
      }

      const newBalance = +(user.balance - exposure).toFixed(2);
      const newExposure = +(user.exposure + exposure).toFixed(2);
      const betId = makeCode("APX");

      db.prepare("UPDATE users SET balance = ?, exposure = ? WHERE id = ?").run(newBalance, newExposure, user.id);
      db.prepare(`
        INSERT INTO bets (id, user_id, username, panel, market_id, selection, side, odds, stake, exposure, status, pnl, idempotency_key)
        VALUES (?, ?, ?, 'ApexExch', ?, ?, ?, ?, ?, ?, 'OPEN', 0, ?)
      `).run(betId, user.id, user.username, marketId || null, selection, side, odds, stake, exposure, idemKey);

      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status, idempotency_key)
        VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'MATCHED', ?)
      `).run(user.id, user.username, `${selection} (${betId})`, side, odds.toFixed(2), stake, newBalance, idemKey);

      logAudit(user.username, "EXCHANGE_BET", `${betId} ${side} ${odds} x ${stake}`, ip);
      return {
        bet: db.prepare("SELECT * FROM bets WHERE id = ?").get(betId),
        user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id))
      };
    });

    return sendJson(res, 201, result);
  }

  // POST /api/v1/admin/markets/:id/toggle
  const mktToggleMatch = pathname.match(/^\/api\/v1\/admin\/markets\/([A-Za-z0-9_-]+)\/toggle$/);
  if (mktToggleMatch && method === "POST") {
    const session = requireAdmin(req, res);
    if (!session) return;
    const marketId = mktToggleMatch[1];
    const body = await readJsonBody(req);
    const mkt = db.prepare("SELECT * FROM markets WHERE id = ?").get(marketId);
    if (!mkt) return sendError(res, 404, "Market not found.");

    const nextStatus = body.status === "SUSPENDED" ? "SUSPENDED" : body.status === "OPEN" || body.status === "LIVE" ? "LIVE" : mkt.status;
    const nextBallRunning = typeof body.ball_running === "boolean" ? Number(body.ball_running) : mkt.ball_running;

    db.prepare("UPDATE markets SET status = ?, ball_running = ? WHERE id = ?").run(nextStatus, nextBallRunning, marketId);
    const updatedRow = db.prepare("SELECT * FROM markets WHERE id = ?").get(marketId);
    const payload = simulator.formatMarketPayload(updatedRow);
    broadcastSSE("market_update", { updatedMarkets: [payload], version: simulator.version });
    logAudit(session.user.username, "MARKET_TOGGLE", `${marketId} status=${nextStatus} ball_running=${nextBallRunning}`, ip);
    return sendJson(res, 200, { market: payload });
  }

  // GET /api/v1/config/casino-catalog (Guest-browse friendly)
  if (pathname === "/api/v1/config/casino-catalog" && method === "GET") {
    const cat = searchParams.get("category") || "all";
    const games = cat === "all" ? CASINO_GAMES : CASINO_GAMES.filter((g) => g.category === cat);
    return sendJson(res, 200, { games, provider: getProviderStatus().casino });
  }

  // POST /api/v1/casino/play-dice (Provably-Fair Demo Mini-Game using Seamless Wallet Ledger)
  if (pathname === "/api/v1/casino/play-dice" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const stake = Number(body.stake);
    const target = Math.max(10, Math.min(90, Number(body.target) || 50));
    if (!Number.isFinite(stake) || stake < 50) return sendError(res, 400, "Minimum stake is ₹50.");

    const serverSeed = crypto.randomBytes(16).toString("hex");
    const pfHash = crypto.createHash("sha256").update(serverSeed).digest("hex");
    const roll = (parseInt(pfHash.slice(0, 8), 16) % 10000) / 100; // 0.00 - 99.99
    const won = roll < target;
    const multiplier = Number((98 / target).toFixed(2));
    const payout = won ? +(stake * multiplier).toFixed(2) : 0;
    const roundId = makeCode("DICE");

    const resData = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) throw Object.assign(new Error("Gaming is locked for your account."), { status: 403 });
      if (stake > user.balance) throw Object.assign(new Error("Insufficient balance."), { status: 400 });

      const afterDebit = +(user.balance - stake).toFixed(2);
      const afterCredit = +(afterDebit + payout).toFixed(2);
      const txDebit = makeCode("TXD");

      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(afterCredit, user.id);
      db.prepare(`
        INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash)
        VALUES (?, ?, 'Apex Originals', 'apex-dice', ?, ?, 'debit', ?, ?, ?)
      `).run(user.id, user.username, roundId, txDebit, stake, afterDebit, pfHash);

      if (won) {
        const txCredit = makeCode("TXC");
        db.prepare(`
          INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash)
          VALUES (?, ?, 'Apex Originals', 'apex-dice', ?, ?, 'credit', ?, ?, ?)
        `).run(user.id, user.username, roundId, txCredit, payout, afterCredit, pfHash);
      }

      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'SETTLED')
      `).run(
        user.id, user.username,
        `Apex Dice (${roundId} · Roll ${roll.toFixed(2)} vs <${target})`,
        won ? "CREDIT" : "DEBIT",
        `${multiplier}x`,
        won ? +(payout - stake).toFixed(2) : stake,
        afterCredit
      );

      return {
        roundId, roll, target, won, multiplier, payout, stake, hash: pfHash,
        user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id))
      };
    });

    return sendJson(res, 200, resData);
  }

  // POST /api/v1/casino/play-crash (Provably-Fair Crash Round)
  if (pathname === "/api/v1/casino/play-crash" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const stake = Number(body.stake);
    const cashoutAt = Math.max(1.1, Math.min(20, Number(body.cashoutAt) || 2.0));
    if (!Number.isFinite(stake) || stake < 50) return sendError(res, 400, "Minimum stake is ₹50.");

    const seed = crypto.randomBytes(16).toString("hex");
    const pfHash = crypto.createHash("sha256").update(seed).digest("hex");
    const r = (parseInt(pfHash.slice(0, 8), 16) % 1000) / 1000;
    const crashPoint = Number(Math.max(1.0, Math.min(18.5, 0.97 / Math.max(0.055, 1 - r))).toFixed(2));
    const won = crashPoint >= cashoutAt;
    const payout = won ? +(stake * cashoutAt).toFixed(2) : 0;
    const roundId = makeCode("CRSH");

    const resData = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) throw Object.assign(new Error("Gaming is locked for your account."), { status: 403 });
      if (stake > user.balance) throw Object.assign(new Error("Insufficient balance."), { status: 400 });

      const afterDebit = +(user.balance - stake).toFixed(2);
      const afterCredit = +(afterDebit + payout).toFixed(2);

      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(afterCredit, user.id);
      db.prepare(`
        INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash)
        VALUES (?, ?, 'Apex Originals', 'apex-crash', ?, ?, 'debit', ?, ?, ?)
      `).run(user.id, user.username, roundId, makeCode("TXD"), stake, afterDebit, pfHash);

      if (won) {
        db.prepare(`
          INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash)
          VALUES (?, ?, 'Apex Originals', 'apex-crash', ?, ?, 'credit', ?, ?, ?)
        `).run(user.id, user.username, roundId, makeCode("TXC"), payout, afterCredit, pfHash);
      }

      db.prepare(`
        INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status)
        VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'SETTLED')
      `).run(
        user.id, user.username,
        `Apex Crash (${roundId} · Crash ${crashPoint}x vs ${cashoutAt}x)`,
        won ? "CREDIT" : "DEBIT",
        `${cashoutAt}x`,
        won ? +(payout - stake).toFixed(2) : stake,
        afterCredit
      );

      return {
        roundId, crashPoint, cashoutAt, won, payout, stake, hash: pfHash,
        user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id))
      };
    });

    return sendJson(res, 200, resData);
  }

  // POST /api/v1/casino/play-coinflip (Provably-Fair Heads/Tails 1.96x)
  if (pathname === "/api/v1/casino/play-coinflip" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const stake = Number(body.stake);
    const pick = String(body.pick || "HEADS").toUpperCase() === "TAILS" ? "TAILS" : "HEADS";
    if (!Number.isFinite(stake) || stake < 50) return sendError(res, 400, "Minimum stake is ₹50.");

    const seed = crypto.randomBytes(16).toString("hex");
    const pfHash = crypto.createHash("sha256").update(seed).digest("hex");
    const resultSide = parseInt(pfHash.slice(0, 8), 16) % 2 === 0 ? "HEADS" : "TAILS";
    const won = pick === resultSide;
    const multiplier = 1.96;
    const payout = won ? +(stake * multiplier).toFixed(2) : 0;
    const roundId = makeCode("FLIP");

    const resData = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) throw Object.assign(new Error("Gaming is locked for your account."), { status: 403 });
      if (stake > user.balance) throw Object.assign(new Error("Insufficient balance."), { status: 400 });
      const afterDebit = +(user.balance - stake).toFixed(2);
      const afterCredit = +(afterDebit + payout).toFixed(2);
      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(afterCredit, user.id);
      db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'coin-flip', ?, ?, 'debit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXD"), stake, afterDebit, pfHash);
      if (won) db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'coin-flip', ?, ?, 'credit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXC"), payout, afterCredit, pfHash);
      db.prepare("INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status) VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'SETTLED')").run(user.id, user.username, `Coin Flip (${roundId} · ${resultSide} vs ${pick})`, won ? "CREDIT" : "DEBIT", "1.96x", won ? +(payout - stake).toFixed(2) : stake, afterCredit);
      return { roundId, pick, resultSide, won, multiplier, payout, stake, hash: pfHash, user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) };
    });
    return sendJson(res, 200, resData);
  }

  // POST /api/v1/casino/play-color (Provably-Fair Color Spin: RED 2x, BLACK 2x, GREEN 14x)
  if (pathname === "/api/v1/casino/play-color" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const stake = Number(body.stake);
    const pick = ["RED", "BLACK", "GREEN"].includes(String(body.pick || "").toUpperCase()) ? String(body.pick).toUpperCase() : "RED";
    if (!Number.isFinite(stake) || stake < 50) return sendError(res, 400, "Minimum stake is ₹50.");

    const seed = crypto.randomBytes(16).toString("hex");
    const pfHash = crypto.createHash("sha256").update(seed).digest("hex");
    const slot = parseInt(pfHash.slice(0, 8), 16) % 15; // 0 = GREEN, 1..7 = RED, 8..14 = BLACK
    const resultColor = slot === 0 ? "GREEN" : slot <= 7 ? "RED" : "BLACK";
    const multiplier = pick === "GREEN" ? 14 : 2;
    const won = pick === resultColor;
    const payout = won ? +(stake * multiplier).toFixed(2) : 0;
    const roundId = makeCode("CLR");

    const resData = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) throw Object.assign(new Error("Gaming is locked for your account."), { status: 403 });
      if (stake > user.balance) throw Object.assign(new Error("Insufficient balance."), { status: 400 });
      const afterDebit = +(user.balance - stake).toFixed(2);
      const afterCredit = +(afterDebit + payout).toFixed(2);
      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(afterCredit, user.id);
      db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'color-wheel', ?, ?, 'debit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXD"), stake, afterDebit, pfHash);
      if (won) db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'color-wheel', ?, ?, 'credit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXC"), payout, afterCredit, pfHash);
      db.prepare("INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status) VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'SETTLED')").run(user.id, user.username, `Color Spin (${roundId} · ${resultColor} vs ${pick})`, won ? "CREDIT" : "DEBIT", `${multiplier}x`, won ? +(payout - stake).toFixed(2) : stake, afterCredit);
      return { roundId, pick, resultColor, slot, won, multiplier, payout, stake, hash: pfHash, user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) };
    });
    return sendJson(res, 200, resData);
  }

  // POST /api/v1/casino/play-mines (Provably-Fair 1-click Mines Turbo round)
  if (pathname === "/api/v1/casino/play-mines" && method === "POST") {
    const session = requireAuth(req, res);
    if (!session) return;
    const body = await readJsonBody(req);
    const stake = Number(body.stake);
    const mines = Math.max(1, Math.min(20, Number(body.mines) || 3));
    const picks = Math.max(1, Math.min(25 - mines, Number(body.picks) || 3));
    if (!Number.isFinite(stake) || stake < 50) return sendError(res, 400, "Minimum stake is ₹50.");

    const seed = crypto.randomBytes(16).toString("hex");
    const pfHash = crypto.createHash("sha256").update(seed).digest("hex");
    // Calculate fair win probability & multiplier
    let winProb = 1;
    for (let i = 0; i < picks; i++) winProb *= (25 - mines - i) / (25 - i);
    const multiplier = Number(Math.max(1.05, 0.97 / winProb).toFixed(2));
    const roll = (parseInt(pfHash.slice(0, 8), 16) % 10000) / 10000;
    const won = roll < winProb;
    const payout = won ? +(stake * multiplier).toFixed(2) : 0;
    const roundId = makeCode("MINE");

    const resData = runTx(() => {
      const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user.id);
      if (user.bet_locked) throw Object.assign(new Error("Gaming is locked for your account."), { status: 403 });
      if (stake > user.balance) throw Object.assign(new Error("Insufficient balance."), { status: 400 });
      const afterDebit = +(user.balance - stake).toFixed(2);
      const afterCredit = +(afterDebit + payout).toFixed(2);
      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(afterCredit, user.id);
      db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'mines-turbo', ?, ?, 'debit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXD"), stake, afterDebit, pfHash);
      if (won) db.prepare("INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after, provably_fair_hash) VALUES (?, ?, 'Apex Originals', 'mines-turbo', ?, ?, 'credit', ?, ?, ?)").run(user.id, user.username, roundId, makeCode("TXC"), payout, afterCredit, pfHash);
      db.prepare("INSERT INTO ledger (user_id, username, panel, description, type, odds, amount, balance_after, status) VALUES (?, ?, 'ApexExch', ?, ?, ?, ?, ?, 'SETTLED')").run(user.id, user.username, `Mines Turbo (${roundId} · ${mines}m/${picks}p)`, won ? "CREDIT" : "DEBIT", `${multiplier}x`, won ? +(payout - stake).toFixed(2) : stake, afterCredit);
      return { roundId, mines, picks, won, multiplier, payout, stake, hash: pfHash, user: publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(user.id)) };
    });
    return sendJson(res, 200, resData);
  }

  // Seamless Wallet Webhooks (HMAC-SHA256 verified, idempotent)
  if (pathname.startsWith("/api/v1/webhooks/casino/") && method === "POST") {
    const raw = await readRawBody(req);
    const sig = req.headers["x-signature"];
    if (!verifyHmacSignature(raw, sig)) {
      return sendError(res, 401, "Invalid HMAC signature.");
    }
    const body = raw ? JSON.parse(raw) : {};
    const username = String(body.username || "").trim();
    const user = db.prepare("SELECT * FROM users WHERE username = ? COLLATE NOCASE").get(username);
    if (!user) return sendError(res, 404, "Player not found.");

    if (pathname.endsWith("/balance")) {
      return sendJson(res, 200, { username: user.username, balance: user.balance, currency: "INR" });
    }

    const txId = String(body.external_tx_id || "").trim();
    const amount = Number(body.amount);
    if (!txId || !Number.isFinite(amount) || amount < 0) {
      return sendError(res, 400, "Invalid transaction payload.");
    }

    const existing = db.prepare("SELECT * FROM casino_transactions WHERE external_tx_id = ?").get(txId);
    if (existing) {
      return sendJson(res, 200, { balance: existing.balance_after, deduplicated: true });
    }

    const action = pathname.endsWith("/debit") ? "debit" : pathname.endsWith("/credit") ? "credit" : "rollback";
    const updatedBal = runTx(() => {
      const fresh = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
      if (action === "debit" && amount > fresh.balance) {
        throw Object.assign(new Error("Insufficient funds"), { status: 400 });
      }
      const next = action === "debit" ? +(fresh.balance - amount).toFixed(2) : +(fresh.balance + amount).toFixed(2);
      db.prepare("UPDATE users SET balance = ? WHERE id = ?").run(next, fresh.id);
      db.prepare(`
        INSERT INTO casino_transactions (user_id, username, provider, game_id, round_id, external_tx_id, action, amount, balance_after)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(fresh.id, fresh.username, String(body.provider || "Aggregator"), String(body.game_id || "game"), String(body.round_id || txId), txId, action, amount, next);
      return next;
    });

    return sendJson(res, 200, { username: user.username, balance: updatedBal, currency: "INR" });
  }

  return sendError(res, 404, "API endpoint not found.");
}

// ============================================================
// Main HTTP Server
// ============================================================
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (urlObj.pathname.startsWith("/api/")) {
      await handleApi(req, res, urlObj);
      return;
    }

    // Serve safe static artwork from /assets/
    if (urlObj.pathname.startsWith("/assets/") && (req.method === "GET" || req.method === "HEAD")) {
      const assetsDir = path.resolve(__dirname, "assets");
      const reqFile = path.resolve(assetsDir, urlObj.pathname.slice("/assets/".length));
      if (reqFile.startsWith(assetsDir + path.sep) && fs.existsSync(reqFile)) {
        const ext = path.extname(reqFile).toLowerCase();
        const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml" }[ext];
        if (mime) {
          setSecurityHeaders(res, false);
          res.writeHead(200, { "Content-Type": mime, "Cache-Control": "public, max-age=3600" });
          if (req.method === "HEAD") res.end();
          else res.end(fs.readFileSync(reqFile));
          return;
        }
      }
      return sendError(res, 404, "Asset not found");
    }

    const staticEntry = STATIC_FILES[urlObj.pathname];
    if (staticEntry && (req.method === "GET" || req.method === "HEAD")) {
      const fullPath = path.join(__dirname, staticEntry.file);
      const data = fs.readFileSync(fullPath);
      setSecurityHeaders(res, false);
      res.writeHead(200, { "Content-Type": staticEntry.type, "Cache-Control": "no-cache" });
      if (req.method === "HEAD") res.end();
      else res.end(data);
      return;
    }

    sendError(res, 404, "Not found");
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error("[RolexPanel Error]", err);
    sendError(res, status, status >= 500 ? "Internal server error" : err.message);
  }
});

// Periodic cleanup of expired sessions every 15 minutes
const cleanupTimer = setInterval(cleanupExpiredSessions, 15 * 60 * 1000);
cleanupTimer.unref();

// Live Feed Simulator tick every 2.2s -> broadcast over SSE
const simTimer = setInterval(() => {
  try {
    const delta = simulator.tick(db);
    if (delta.updatedMarkets.length > 0 || delta.scUpdates.length > 0) {
      broadcastSSE("market_update", delta);
    }
  } catch (_) {}
}, 2200);
simTimer.unref();

// SSE heartbeat every 20s (prevents proxy/Cloudflare idle disconnects)
const hbTimer = setInterval(() => {
  broadcastSSE("ping", { t: Date.now() });
}, 20000);
hbTimer.unref();

// Quota-safe live external API polling (only active when keys exist in .env)
const ODDS_POLL_MS = Math.max(60000, Number(process.env.ODDS_POLL_MS || 180000));
const CRICKET_POLL_MS = Math.max(60000, Number(process.env.CRICKET_POLL_MS || 120000));
let oddsTimer = null;
let cricketTimer = null;

async function runLiveSyncOnce() {
  const [updatedMarkets, scUpdates] = await Promise.all([
    syncTheOddsApi(db),
    syncCricketData(db)
  ]);
  if (updatedMarkets.length > 0 || scUpdates.length > 0) {
    broadcastSSE("market_update", { version: simulator.version, updatedMarkets, scUpdates });
  }
}

server.listen(PORT, HOST, () => {
  console.log(`[RolexPanel] Server running at http://localhost:${PORT}`);
  console.log(`[ApexExch] Our panel ready at http://localhost:${PORT}/exchange`);
  const st = getProviderStatus();
  console.log(`[Feeds] Odds=${st.odds.mode} | Cricket=${st.cricketScore.mode} | Casino=${st.casino.mode}`);
  if (process.env.THE_ODDS_API_KEY || process.env.CRICKET_API_KEY) {
    runLiveSyncOnce();
  }
  if (process.env.THE_ODDS_API_KEY) {
    oddsTimer = setInterval(async () => {
      const m = await syncTheOddsApi(db);
      if (m.length > 0) broadcastSSE("market_update", { version: simulator.version, updatedMarkets: m, scUpdates: [] });
    }, ODDS_POLL_MS);
    oddsTimer.unref();
  }
  if (process.env.CRICKET_API_KEY) {
    cricketTimer = setInterval(async () => {
      const s = await syncCricketData(db);
      if (s.length > 0) broadcastSSE("market_update", { version: simulator.version, updatedMarkets: [], scUpdates: s });
    }, CRICKET_POLL_MS);
    cricketTimer.unref();
  }
});

function shutdown() {
  clearInterval(cleanupTimer);
  clearInterval(simTimer);
  clearInterval(hbTimer);
  if (oddsTimer) clearInterval(oddsTimer);
  if (cricketTimer) clearInterval(cricketTimer);
  for (const c of sseClients) { try { c.end(); } catch (_) {} }
  server.close(() => {
    try { db.close(); } catch (_) {}
    process.exit(0);
  });
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
