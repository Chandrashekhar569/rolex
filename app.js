(() => {
  "use strict";

  const CASINO_CATALOG = {
    laser247: [
      { code: "AV", name: "Aviator Crash", meta: "Live Multiplier" },
      { code: "TP", name: "Teen Patti 20-20", meta: "Indian Card Game" },
      { code: "AB", name: "Andar Bahar Pro", meta: "HD Studio" },
      { code: "MN", name: "Mines Turbo", meta: "Instant Arcade" },
      { code: "RL", name: "Lightning Roulette", meta: "Live Dealer" },
      { code: "BJ", name: "VIP Blackjack", meta: "Multi-Seat" },
      { code: "DT", name: "Dragon Tiger", meta: "Fast Round" },
      { code: "JL", name: "JILI Slots", meta: "120+ Titles" }
    ],
    gold365: [
      { code: "TP", name: "Teen Patti One-Day", meta: "24/7 Live" },
      { code: "AB", name: "Andar Bahar Gold", meta: "High Limit" },
      { code: "AV", name: "Aviator Express", meta: "Crash Graph" },
      { code: "BC", name: "Speed Baccarat", meta: "Zero Comm." },
      { code: "RL", name: "Auto Roulette", meta: "Instant Spin" },
      { code: "LK", name: "Lucky 7 - B", meta: "Live Cards" },
      { code: "CW", name: "Cricket War", meta: "Sports Table" },
      { code: "PK", name: "Casino Hold'em", meta: "HD Stream" }
    ],
    "11xplay": [
      { code: "RL", name: "Immersive Roulette", meta: "4K Studio" },
      { code: "TP", name: "Muflis Teen Patti", meta: "Classic Table" },
      { code: "DT", name: "20-20 Dragon Tiger", meta: "Fast Settle" },
      { code: "JX", name: "JetX Crash", meta: "Multiplier" },
      { code: "AB", name: "Andar Bahar Live", meta: "Dual Limits" },
      { code: "WW", name: "Worli Matka", meta: "Numbers Game" },
      { code: "BJ", name: "Infinite Blackjack", meta: "Open Seats" },
      { code: "SB", name: "Super Sic Bo", meta: "Dice Table" }
    ]
  };

  const VIEW_META = {
    dashboard: ["Dashboard", "RolexPanel Unified Exchange Hub"],
    panels: ["Integrated Panels", "Laser247.zip · Gold365.camp · 11xplay.cx"],
    users: ["Client / Users", "Create IDs, adjust credits, share %, and lock accounts"],
    bets: ["Live Bet Monitor", "Open & matched positions across all 3 panels"],
    requests: ["Deposit / Withdraw", "Process pending UPI & bank requests"],
    statement: ["Account Statement", "Complete transaction & slip audit ledger"],
    reports: ["P&L Reports", "Panel-wise profit, loss, and turnover"],
    audit: ["Audit Logs", "Immutable SQLite security & operator log"],
    settings: ["Settings", "Security, connected endpoints, and server status"]
  };

  const state = {
    user: null,
    panels: [],
    markets: [],
    users: [],
    bets: [],
    requests: [],
    ledger: [],
    activePanel: "apexexch",
    consoleMode: "iframe",
    selection: null
  };

  const inr = (n) => "₹ " + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function api(path, options = {}) {
    const res = await fetch(path, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options
    });
    const rawText = await res.text().catch(() => "");
    let data = {};
    try { data = rawText ? JSON.parse(rawText) : {}; } catch (_) {}
    if (res.status === 401 && path !== "/api/auth/login" && path !== "/api/auth/me") {
      showLogin();
      throw new Error("Session expired. Please sign in again.");
    }
    if (!res.ok) {
      const msg = data.error || `Request failed (${res.status}). Make sure you are on http://localhost:3000 (running node server.js).`;
      throw new Error(msg);
    }
    return data;
  }

  // DOM
  const loginScreen = document.getElementById("loginScreen");
  const appShell = document.getElementById("appShell");
  const loginForm = document.getElementById("loginForm");
  const loginUsername = document.getElementById("loginUsername");
  const loginPassword = document.getElementById("loginPassword");
  const loginError = document.getElementById("loginError");
  const sidebar = document.getElementById("sidebar");
  const toastBar = document.getElementById("toastBar");
  const consoleShell = document.getElementById("consoleShell");
  const panelIframe = document.getElementById("panelIframe");

  let toastTimer;
  function showToast(msg, isError = false) {
    toastBar.textContent = msg;
    toastBar.style.background = isError ? "var(--danger-bg)" : "var(--success-bg)";
    toastBar.style.color = isError ? "var(--danger)" : "var(--success)";
    toastBar.style.borderColor = isError ? "rgba(220,38,38,.35)" : "rgba(13,159,110,.35)";
    toastBar.removeAttribute("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastBar.setAttribute("hidden", ""), 3600);
  }

  function showLogin() {
    state.user = null;
    appShell.setAttribute("hidden", "");
    loginScreen.removeAttribute("hidden");
    loginUsername.focus();
  }

  function showApp(user) {
    state.user = user;
    document.getElementById("operatorName").textContent = user.username;
    document.getElementById("operatorRole").textContent = user.role;
    document.getElementById("operatorAvatar").textContent = user.username.slice(0, 2).toUpperCase();
    document.getElementById("openMintBtn")?.toggleAttribute("hidden", user.role !== "Super Admin");
    loginScreen.setAttribute("hidden", "");
    appShell.removeAttribute("hidden");
  }

  function getActivePanelObj() {
    return state.panels.find((p) => p.id === state.activePanel) || {
      id: "apexexch",
      name: "Laser",
      url: "/exchange",
      ping_ms: 4
    };
  }

  // =========================================================
  // AUTH EVENTS
  // =========================================================
  document.getElementById("togglePwBtn")?.addEventListener("click", () => {
    loginPassword.type = loginPassword.type === "password" ? "text" : "password";
  });

  loginForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    loginError.setAttribute("hidden", "");
    try {
      const data = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username: loginUsername.value.trim(), password: loginPassword.value, portal: "admin" })
      });
      loginPassword.value = "";
      showApp(data.user);
      await loadDashboardAll();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.removeAttribute("hidden");
    }
  });

  document.getElementById("logoutBtn")?.addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
    showLogin();
  });

  // =========================================================
  // NAVIGATION & THEME
  // =========================================================
  async function switchView(viewName) {
    if (!VIEW_META[viewName]) return;
    document.querySelectorAll(".side-link").forEach((l) => l.classList.toggle("active", l.dataset.view === viewName));
    document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === `view-${viewName}`));
    document.getElementById("pageTitle").textContent = VIEW_META[viewName][0];
    document.getElementById("pageSubtitle").textContent = VIEW_META[viewName][1];
    sidebar.classList.remove("open");

    try {
      if (viewName === "dashboard") await refreshDashboard();
      if (viewName === "panels") await refreshMarkets();
      if (viewName === "users") await refreshUsers();
      if (viewName === "bets") await refreshBets();
      if (viewName === "requests") await refreshRequests();
      if (viewName === "statement") await refreshStatement();
      if (viewName === "reports") await refreshReports();
      if (viewName === "audit") await refreshAudit();
      if (viewName === "settings") await refreshHealth();
    } catch (err) {
      showToast(err.message, true);
    }
  }

  document.querySelectorAll(".side-link").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
  document.getElementById("pendingAlertBanner")?.addEventListener("click", () => switchView("requests"));
  document.getElementById("kpiPendingCard")?.addEventListener("click", () => switchView("requests"));
  document.querySelectorAll("[data-jump]").forEach((b) => b.addEventListener("click", () => switchView(b.dataset.jump)));
  document.getElementById("sidebarToggleBtn")?.addEventListener("click", () => sidebar.classList.add("open"));
  document.getElementById("sidebarCloseBtn")?.addEventListener("click", () => sidebar.classList.remove("open"));
  document.getElementById("tickerCloseBtn")?.addEventListener("click", () => document.getElementById("tickerBar")?.setAttribute("hidden", ""));

  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("rolex_theme", next); } catch (_) {}
  });
  try {
    const savedTheme = localStorage.getItem("rolex_theme");
    if (savedTheme === "dark" || savedTheme === "light") document.documentElement.dataset.theme = savedTheme;
  } catch (_) {}

  // =========================================================
  // DATA LOADERS
  // =========================================================
  async function loadDashboardAll() {
    await refreshDashboard();
    await refreshMarkets();
    await refreshBets();
    selectPanel(state.activePanel, false);
    renderCasino();
  }

  async function refreshDashboard() {
    const data = await api("/api/dashboard");
    state.user = data.user;
    state.panels = data.panels;
    document.getElementById("topBalance").textContent = inr(data.user.balance);
    document.getElementById("kpiBalance").textContent = inr(data.user.balance);
    document.getElementById("topExposure").textContent = inr(data.user.exposure);
    document.getElementById("kpiUsers").textContent = `${data.stats.totalUsers} Accounts`;
    document.getElementById("usersCountBadge").textContent = String(data.stats.totalUsers);
    document.getElementById("openBetsBadge").textContent = String(data.stats.openBets);
    const pendingCount = Number(data.stats.pendingRequests || 0);
    const reqBadge = document.getElementById("pendingReqBadge");
    reqBadge.textContent = String(pendingCount);
    reqBadge.classList.toggle("blinking", pendingCount > 0);
    document.getElementById("kpiPending").textContent = `${pendingCount} Open`;
    document.getElementById("kpiPendingPill").textContent = String(pendingCount);
    document.getElementById("kpiPendingCard")?.classList.toggle("has-pending", pendingCount > 0);
    const banner = document.getElementById("pendingAlertBanner");
    if (banner) {
      banner.toggleAttribute("hidden", pendingCount === 0);
      document.getElementById("pendingAlertText").textContent =
        `${pendingCount} Pending Deposit / Withdraw Request${pendingCount === 1 ? "" : "s"} awaiting verification`;
    }

    document.getElementById("recentLedgerBody").innerHTML = data.recentLedger.map((l) => `
      <tr>
        <td class="mono">${esc(String(l.created_at).slice(11, 19))}</td>
        <td>${esc(l.panel)}</td>
        <td>${esc(l.description)}</td>
        <td><span class="status-chip sc-info">${esc(l.type)}</span></td>
        <td class="text-right mono">${inr(l.amount)}</td>
      </tr>
    `).join("") || `<tr><td colspan="5" class="text-center muted-xs">No entries yet.</td></tr>`;
  }

  async function refreshMarkets() {
    const sport = document.getElementById("sportFilterSelect")?.value || "all";
    const data = await api(`/api/markets?sport=${encodeURIComponent(sport)}`);
    state.markets = data.markets;
    renderOdds();
  }

  function renderOdds() {
    document.getElementById("oddsBody").innerHTML = state.markets.map((m) => `
      <tr>
        <td><strong>${esc(m.event)}</strong><div class="muted-xs">${esc(m.meta)} · Vol ${esc(m.vol)}</div></td>
        <td class="text-center"><span class="status-chip ${m.status === "LIVE" ? "sc-ok" : "sc-info"}">${esc(m.status)}</span></td>
        <td class="text-center"><button class="odd-btn odd-back" type="button" data-mid="${esc(m.id)}" data-ev="${esc(m.event)}" data-run="${esc(m.r1)}" data-type="BACK" data-odd="${m.b1.toFixed(2)}"><strong>${m.b1.toFixed(2)}</strong><span>Back</span></button></td>
        <td class="text-center"><button class="odd-btn odd-lay" type="button" data-mid="${esc(m.id)}" data-ev="${esc(m.event)}" data-run="${esc(m.r1)}" data-type="LAY" data-odd="${m.l1.toFixed(2)}"><strong>${m.l1.toFixed(2)}</strong><span>Lay</span></button></td>
        <td class="text-center"><button class="odd-btn odd-back" type="button" data-mid="${esc(m.id)}" data-ev="${esc(m.event)}" data-run="${esc(m.r2)}" data-type="BACK" data-odd="${m.b2.toFixed(2)}"><strong>${m.b2.toFixed(2)}</strong><span>Back</span></button></td>
        <td class="text-center"><button class="odd-btn odd-lay" type="button" data-mid="${esc(m.id)}" data-ev="${esc(m.event)}" data-run="${esc(m.r2)}" data-type="LAY" data-odd="${m.l2.toFixed(2)}"><strong>${m.l2.toFixed(2)}</strong><span>Lay</span></button></td>
      </tr>
    `).join("");

    document.querySelectorAll(".odd-btn").forEach((b) => {
      b.addEventListener("click", () => openSlip(b.dataset.mid, b.dataset.ev, b.dataset.run, b.dataset.type, parseFloat(b.dataset.odd)));
    });
  }

  function renderCasino() {
    const games = CASINO_CATALOG[state.activePanel] || CASINO_CATALOG.laser247;
    document.getElementById("casinoGrid").innerHTML = games.map((g) => `
      <div class="casino-card">
        <div class="casino-code">${esc(g.code)}</div>
        <strong>${esc(g.name)}</strong>
        <span>${esc(g.meta)}</span>
      </div>
    `).join("");
  }

  async function refreshUsers() {
    const q = document.getElementById("userSearchInput")?.value || "";
    const data = await api(`/api/users?q=${encodeURIComponent(q)}`);
    state.users = data.users;
    const roleChip = (r) => {
      if (r === "Super Admin") return "sc-bad";
      if (r === "Super Master") return "sc-warn";
      if (r === "Master") return "sc-info";
      if (r === "Agent") return "sc-ok";
      return "";
    };
    document.getElementById("usersTableBody").innerHTML = data.users.map((u) => `
      <tr>
        <td class="mono"><strong>${esc(u.username)}</strong></td>
        <td><span class="status-chip ${roleChip(u.role)}">${esc(u.role)}</span></td>
        <td><strong class="mono" style="font-size:0.78rem">${esc(u.created_by_name || "SYSTEM")}</strong>${u.created_by_role ? `<div class="muted-xs">${esc(u.created_by_role)}</div>` : ""}</td>
        <td>${esc(u.panel)}</td>
        <td class="text-right mono">${u.share_pct}%</td>
        <td class="text-right mono">${inr(u.credit_limit)}</td>
        <td class="text-right mono">${inr(u.balance)}</td>
        <td class="text-center"><span class="status-chip ${u.locked ? "sc-bad" : "sc-ok"}">${u.locked ? "LOCKED" : "ACTIVE"}</span></td>
        <td class="text-center"><span class="status-chip ${u.bet_locked ? "sc-warn" : "sc-ok"}">${u.bet_locked ? "BET OFF" : "OPEN"}</span></td>
        <td class="text-right">
          <div class="actions-group">
            <button class="btn btn-primary btn-xs" type="button" data-dw="${u.id}" data-uname="${esc(u.username)}">D/W</button>
            <button class="btn btn-soft btn-xs" type="button" data-copylink="${esc(u.panel)}" data-uname="${esc(u.username)}" title="Copy player platform link">Link</button>
            <button class="btn btn-soft btn-xs" type="button" data-betlock="${u.id}" data-val="${u.bet_locked ? "0" : "1"}">${u.bet_locked ? "Allow Bet" : "Bet Lock"}</button>
            <button class="btn ${u.locked ? "btn-success-soft" : "btn-danger-soft"} btn-xs" type="button" data-lock="${u.id}" data-val="${u.locked ? "0" : "1"}">${u.locked ? "Unlock" : "Lock"}</button>
            <button class="btn btn-soft btn-xs" type="button" data-pw="${u.id}" data-uname="${esc(u.username)}">PW</button>
          </div>
        </td>
      </tr>
    `).join("");

    document.querySelectorAll("[data-dw]").forEach((btn) => btn.addEventListener("click", () => openDwModal(btn.dataset.dw, btn.dataset.uname)));
    document.querySelectorAll("[data-copylink]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const map = { Gold365: "/gold365", "11xplay": "/11xplay" };
        const path = map[btn.dataset.copylink] || "/exchange";
        const fullUrl = `${window.location.origin}${path}`;
        navigator.clipboard?.writeText(fullUrl).catch(() => {});
        showToast(`Copied link for ${btn.dataset.uname}: ${fullUrl}`);
      });
    });
    document.querySelectorAll("[data-pw]").forEach((btn) => btn.addEventListener("click", () => openResetPwModal(btn.dataset.pw, btn.dataset.uname)));
    document.querySelectorAll("[data-betlock]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/users/${btn.dataset.betlock}/locks`, { method: "PATCH", body: JSON.stringify({ bet_locked: btn.dataset.val === "1" }) });
          await refreshUsers();
          showToast("Bet lock status updated.");
        } catch (err) { showToast(err.message, true); }
      });
    });
    document.querySelectorAll("[data-lock]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/users/${btn.dataset.lock}/locks`, { method: "PATCH", body: JSON.stringify({ locked: btn.dataset.val === "1" }) });
          await refreshUsers();
          showToast("Account lock status updated.");
        } catch (err) { showToast(err.message, true); }
      });
    });
  }

  async function refreshBets() {
    const panel = document.getElementById("betsPanelFilter")?.value || "all";
    const data = await api(`/api/bets?panel=${encodeURIComponent(panel)}`);
    state.bets = data.bets;
    document.getElementById("betsTableBody").innerHTML = data.bets.map((b) => `
      <tr>
        <td class="mono">${esc(b.id)}</td>
        <td class="mono"><strong>${esc(b.username)}</strong></td>
        <td>${esc(b.panel)}</td>
        <td>${esc(b.selection)}</td>
        <td><span class="status-chip ${b.side === "LAY" ? "sc-bad" : "sc-info"}">${esc(b.side)}</span></td>
        <td class="text-right mono">${Number(b.odds).toFixed(2)}</td>
        <td class="text-right mono">${inr(b.stake)}</td>
        <td class="text-center"><span class="status-chip ${b.status === "OPEN" ? "sc-warn" : b.status === "WON" ? "sc-ok" : b.status === "LOST" ? "sc-bad" : "sc-info"}">${esc(b.status)}</span></td>
        <td class="text-right">
          ${b.status === "OPEN" ? `
            <div class="actions-group">
              <button class="btn btn-success-soft btn-xs" type="button" data-settle="${esc(b.id)}" data-out="WON">Win</button>
              <button class="btn btn-danger-soft btn-xs" type="button" data-settle="${esc(b.id)}" data-out="LOST">Loss</button>
              <button class="btn btn-soft btn-xs" type="button" data-settle="${esc(b.id)}" data-out="VOID">Void</button>
            </div>
          ` : `<span class="muted-xs">Settled</span>`}
        </td>
      </tr>
    `).join("") || `<tr><td colspan="9" class="text-center muted-xs">No bets found.</td></tr>`;

    document.querySelectorAll("[data-settle]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/bets/${encodeURIComponent(btn.dataset.settle)}/settle`, {
            method: "POST",
            body: JSON.stringify({ outcome: btn.dataset.out })
          });
          await refreshBets();
          await refreshDashboard();
          showToast(`Bet ${btn.dataset.settle} settled as ${btn.dataset.out}.`);
        } catch (err) { showToast(err.message, true); }
      });
    });
  }

  async function refreshRequests() {
    const data = await api("/api/requests");
    state.requests = data.requests;
    document.getElementById("requestsTableBody").innerHTML = data.requests.map((r) => `
      <tr>
        <td class="mono">${esc(r.id)}</td>
        <td class="mono"><strong>${esc(r.username)}</strong></td>
        <td>${esc(r.panel)}</td>
        <td><span class="status-chip ${r.type === "DEPOSIT" ? "sc-ok" : "sc-info"}">${esc(r.type)}</span></td>
        <td>${esc(r.method)}</td>
        <td class="text-right mono">${inr(r.amount)}</td>
        <td class="text-center">
          ${r.screenshot_path
            ? `<button class="btn btn-soft btn-xs" type="button" data-proof="${esc(r.screenshot_path)}" data-proof-id="${esc(r.id)}">View Proof</button>`
            : `<span class="muted-xs">—</span>`}
        </td>
        <td class="text-center"><span class="status-chip ${r.status === "APPROVED" ? "sc-ok" : r.status === "REJECTED" ? "sc-bad" : "sc-warn"}">${esc(r.status)}</span></td>
        <td class="text-right">
          ${r.status === "PENDING" ? `
            <div class="actions-group">
              <button class="btn btn-success-soft btn-xs" type="button" data-req="${esc(r.id)}" data-ok="1">Approve</button>
              <button class="btn btn-danger-soft btn-xs" type="button" data-req="${esc(r.id)}" data-ok="0">Reject</button>
            </div>
          ` : `<span class="muted-xs">Processed</span>`}
        </td>
      </tr>
    `).join("") || `<tr><td colspan="9" class="text-center muted-xs">No requests found.</td></tr>`;

    document.querySelectorAll("[data-proof]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.getElementById("proofModalTitle").textContent = `Transaction Proof · ${btn.dataset.proofId}`;
        document.getElementById("proofModalImg").src = btn.dataset.proof;
        document.getElementById("proofModal").removeAttribute("hidden");
      });
    });

    document.querySelectorAll("[data-req]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await api(`/api/requests/${encodeURIComponent(btn.dataset.req)}/process`, {
            method: "POST",
            body: JSON.stringify({ approve: btn.dataset.ok === "1" })
          });
          await refreshRequests();
          await refreshDashboard();
          showToast(`Request ${btn.dataset.req} updated.`);
        } catch (err) { showToast(err.message, true); }
      });
    });
  }

  async function refreshStatement() {
    const panel = document.getElementById("statementPanelFilter")?.value || "all";
    const data = await api(`/api/statement?panel=${encodeURIComponent(panel)}`);
    state.ledger = data.entries;
    document.getElementById("statementTableBody").innerHTML = data.entries.map((l) => `
      <tr>
        <td class="mono">${esc(String(l.created_at).slice(0, 19).replace("T", " "))}</td>
        <td>${esc(l.panel)}</td>
        <td>${esc(l.description)}</td>
        <td><span class="status-chip ${l.type === "LAY" || l.type === "DEBIT" ? "sc-bad" : "sc-ok"}">${esc(l.type)}</span></td>
        <td class="text-right mono">${esc(l.odds)}</td>
        <td class="text-right mono">${inr(l.amount)}</td>
        <td class="text-center"><span class="status-chip sc-info">${esc(l.status)}</span></td>
      </tr>
    `).join("");
  }

  async function refreshReports() {
    const data = await api("/api/reports/pnl");
    const maxTurn = Math.max(1, ...data.summary.map((d) => Math.abs(d.turnover)));
    document.getElementById("pnlBarChart").innerHTML = data.summary.map((d) => {
      const pct = Math.max(8, Math.round((Math.abs(d.turnover) / maxTurn) * 100));
      const pnlClass = d.pnl >= 0 ? "text-success" : "text-danger";
      return `
        <div class="bar-row">
          <div class="bar-meta"><span>${esc(d.panel)} (${d.bet_count} bets)</span><span class="mono ${pnlClass}">${d.pnl >= 0 ? "+" : ""}${inr(d.pnl)}</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%;background:${esc(d.accent)};"></div></div>
        </div>
      `;
    }).join("");

    document.getElementById("turnoverList").innerHTML = data.summary.map((d) => `
      <div class="turnover-row">
        <span class="qp-dot" style="background:${esc(d.accent)};"></span>
        <span>${esc(d.panel)}</span>
        <strong class="mono">${inr(d.turnover)}</strong>
      </div>
    `).join("");
  }

  async function refreshAudit() {
    const data = await api("/api/audit-logs");
    document.getElementById("auditTableBody").innerHTML = data.logs.map((l) => `
      <tr>
        <td class="mono">${esc(l.created_at)}</td>
        <td class="mono"><strong>${esc(l.actor)}</strong></td>
        <td><span class="status-chip sc-info">${esc(l.action)}</span></td>
        <td>${esc(l.target)}</td>
        <td class="mono muted-xs">${esc(l.ip)}</td>
      </tr>
    `).join("");
  }

  async function refreshHealth() {
    const box = document.getElementById("serverHealthBox");
    if (!box) return;
    const h = await api("/api/health");
    box.textContent = `Backend: ${h.status.toUpperCase()} · SQLite DB: ${h.db ? "CONNECTED" : "ERROR"} · Uptime: ${h.uptime}s`;
    try {
      const pData = await api("/api/v1/providers");
      const listEl = document.getElementById("providerStatusList");
      if (listEl && pData.providers) {
        const items = [
          ["Odds Feed", pData.providers.odds],
          ["Cricket Score", pData.providers.cricketScore],
          ["Casino Aggregator", pData.providers.casino]
        ];
        listEl.innerHTML = items.map(([label, obj]) => `
          <div class="ps-row">
            <div><strong>${esc(label)}</strong><div class="ps-key">${esc(obj.envKey)}</div></div>
            <span class="status-chip ${obj.mode === "LIVE" ? "sc-ok" : "sc-info"}">${esc(obj.mode)}</span>
          </div>
        `).join("");
      }
    } catch (_) {}
    await refreshAdminQrs();
  }

  async function refreshAdminQrs() {
    const grid = document.getElementById("qrAdminGrid");
    if (!grid) return;
    try {
      const data = await api("/api/admin/qrs");
      const waInput = document.getElementById("whatsappNumberInput");
      if (waInput) waInput.value = data.whatsapp_number || "";
      grid.innerHTML = data.qrs.map((q) => `
        <div class="qr-admin-item">
          <img src="${esc(q.image_path)}" alt="${esc(q.label)}" />
          <strong>${esc(q.label)}</strong>
          ${q.upi_id ? `<small class="mono">${esc(q.upi_id)}</small>` : ""}
          <div class="qr-admin-actions">
            <button type="button" class="btn btn-soft btn-xs" data-qr-toggle="${q.id}" data-act="${q.active ? "0" : "1"}">${q.active ? "Active" : "Paused"}</button>
            <button type="button" class="btn btn-danger-soft btn-xs" data-qr-del="${q.id}">Del</button>
          </div>
        </div>
      `).join("") || `<div class="muted-xs" style="grid-column:1/-1">No QR codes uploaded yet.</div>`;

      grid.querySelectorAll("[data-qr-toggle]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/admin/qrs/${btn.dataset.qrToggle}`, { method: "PATCH", body: JSON.stringify({ active: btn.dataset.act === "1" }) });
          await refreshAdminQrs();
        });
      });
      grid.querySelectorAll("[data-qr-del]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api(`/api/admin/qrs/${btn.dataset.qrDel}`, { method: "DELETE" });
          await refreshAdminQrs();
          showToast("QR code removed.");
        });
      });
    } catch (_) {}
  }

  document.getElementById("closeProofBtn")?.addEventListener("click", () => document.getElementById("proofModal").setAttribute("hidden", ""));
  document.getElementById("proofModal")?.addEventListener("click", (e) => { if (e.target.id === "proofModal") e.target.setAttribute("hidden", ""); });

  document.getElementById("whatsappForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/admin/whatsapp", {
        method: "POST",
        body: JSON.stringify({ number: document.getElementById("whatsappNumberInput").value.trim() })
      });
      document.getElementById("whatsappNumberInput").value = res.whatsapp_number;
      showToast("WhatsApp support number saved for your users.");
    } catch (err) { showToast(err.message, true); }
  });

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("Could not read image file."));
      reader.readAsDataURL(file);
    });
  }

  document.getElementById("qrUploadForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const file = document.getElementById("qrFileInput").files?.[0];
    if (!file) return showToast("Please select a QR code image.", true);
    try {
      const imageData = await readFileAsDataUrl(file);
      await api("/api/admin/qrs", {
        method: "POST",
        body: JSON.stringify({
          label: document.getElementById("qrLabelInput").value.trim(),
          upiId: document.getElementById("qrUpiInput").value.trim(),
          imageData
        })
      });
      e.target.reset();
      await refreshAdminQrs();
      showToast("Payment QR code uploaded!");
    } catch (err) { showToast(err.message, true); }
  });

  // =========================================================
  // INTEGRATED PANELS CONSOLE
  // =========================================================
  function selectPanel(panelId, openView = false) {
    state.activePanel = panelId;
    const p = getActivePanelObj();
    document.querySelectorAll(".console-tab").forEach((t) => t.classList.toggle("active", t.dataset.panel === panelId));
    document.getElementById("consoleUrlText").textContent = p.url;
    document.getElementById("consoleMetaText").textContent = `Ping: ${p.ping_ms}ms · Status: Online · ${panelId === "apexexch" ? "Internal Engine" : "API Connected"}`;
    document.getElementById("consoleExternalBtn").href = p.url;
    document.getElementById("iframeUrlLabel").textContent = p.url;
    document.getElementById("iframeOpenBtn").href = p.url;
    document.getElementById("slipPanelTag").textContent = p.name;
    renderCasino();
    // Auto-open our built-in internal panels live inside the console frame (same-origin, zero blocking!)
    if (["apexexch", "gold365", "11xplay"].includes(panelId)) {
      setConsoleMode("iframe");
    } else if (state.consoleMode === "iframe") {
      panelIframe.src = p.url;
    }
    if (openView) switchView("panels");
  }

  function setConsoleMode(mode) {
    state.consoleMode = mode;
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
    const smart = document.getElementById("smartConsoleBody");
    const frame = document.getElementById("iframeConsoleBody");
    if (mode === "iframe") {
      smart.setAttribute("hidden", "");
      frame.removeAttribute("hidden");
      panelIframe.src = getActivePanelObj().url;
    } else {
      frame.setAttribute("hidden", "");
      smart.removeAttribute("hidden");
    }
  }

  document.querySelectorAll(".console-tab").forEach((t) => t.addEventListener("click", () => selectPanel(t.dataset.panel)));
  document.querySelectorAll("[data-launch-panel]").forEach((b) => b.addEventListener("click", () => selectPanel(b.dataset.launchPanel, true)));
  document.querySelectorAll(".seg-btn").forEach((b) => b.addEventListener("click", () => setConsoleMode(b.dataset.mode)));
  document.getElementById("backToSmartBtn")?.addEventListener("click", () => setConsoleMode("smart"));
  document.getElementById("expandConsoleBtn")?.addEventListener("click", () => consoleShell.classList.toggle("expanded"));
  document.querySelectorAll(".subtab").forEach((st) => {
    st.addEventListener("click", () => {
      document.querySelectorAll(".subtab").forEach((x) => x.classList.remove("active"));
      st.classList.add("active");
      document.querySelectorAll(".subpane").forEach((p) => p.classList.toggle("active", p.id === `subpane-${st.dataset.subtab}`));
    });
  });

  document.getElementById("sportFilterSelect")?.addEventListener("change", () => refreshMarkets().catch((e) => showToast(e.message, true)));
  document.getElementById("userSearchInput")?.addEventListener("input", () => refreshUsers().catch((e) => showToast(e.message, true)));
  document.getElementById("betsPanelFilter")?.addEventListener("change", () => refreshBets().catch((e) => showToast(e.message, true)));
  document.getElementById("statementPanelFilter")?.addEventListener("change", () => refreshStatement().catch((e) => showToast(e.message, true)));
  document.getElementById("refreshAuditBtn")?.addEventListener("click", () => refreshAudit().catch((e) => showToast(e.message, true)));

  document.getElementById("exportCsvBtn")?.addEventListener("click", () => {
    const panel = document.getElementById("statementPanelFilter")?.value || "all";
    window.location.href = `/api/statement/export?panel=${encodeURIComponent(panel)}`;
  });

  // =========================================================
  // QUICK BET SLIP (Persisted to SQLite)
  // =========================================================
  const slipEmpty = document.getElementById("slipEmpty");
  const slipForm = document.getElementById("slipForm");
  const slipStake = document.getElementById("slipStake");

  function openSlip(marketId, event, runner, type, odds) {
    state.selection = { marketId, event, runner, type, odds };
    slipEmpty.setAttribute("hidden", "");
    slipForm.removeAttribute("hidden");
    document.getElementById("slipBox").classList.toggle("lay", type === "LAY");
    document.getElementById("slipType").textContent = type;
    document.getElementById("slipEvent").textContent = event;
    document.getElementById("slipRunner").textContent = runner;
    document.getElementById("slipOdds").value = odds.toFixed(2);
    recalcSlip();
  }

  function clearSlip() {
    state.selection = null;
    slipForm.setAttribute("hidden", "");
    slipEmpty.removeAttribute("hidden");
  }

  function recalcSlip() {
    if (!state.selection) return;
    const s = Math.max(0, Number(slipStake.value) || 0);
    const o = state.selection.odds;
    const profit = state.selection.type === "BACK" ? s * (o - 1) : s;
    const exp = state.selection.type === "BACK" ? s : s * (o - 1);
    document.getElementById("slipReturn").textContent = inr(profit);
    document.getElementById("slipExp").textContent = inr(exp);
  }

  slipStake?.addEventListener("input", recalcSlip);
  document.getElementById("slipClear")?.addEventListener("click", clearSlip);
  document.querySelectorAll(".quick-stakes button").forEach((b) => {
    b.addEventListener("click", () => {
      const amt = Number(b.dataset.amt);
      slipStake.value = amt === 500 ? String((Number(slipStake.value) || 0) + 500) : String(amt);
      recalcSlip();
    });
  });

  slipForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!state.selection) return;
    try {
      const panelName = getActivePanelObj().name;
      const res = await api("/api/bets", {
        method: "POST",
        body: JSON.stringify({
          panel: panelName,
          marketId: state.selection.marketId,
          selection: `${state.selection.event} · ${state.selection.runner}`,
          side: state.selection.type,
          odds: state.selection.odds,
          stake: Number(slipStake.value) || 0
        })
      });
      clearSlip();
      await refreshDashboard();
      showToast(`Bet ${res.bet.id} saved on ${panelName}.`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // =========================================================
  // MODALS (Create User, D/W, Reset Password)
  // =========================================================
  const createUserModal = document.getElementById("createUserModal");
  const openCreateUser = () => {
    const roleSel = document.getElementById("newUserRole");
    const panelSel = document.getElementById("newUserPanel");
    const myRole = state.user?.role || "Agent";
    const roleOptionsMap = {
      "Super Admin": ["Super Master", "Master", "Agent", "User"],
      "Super Master": ["Master", "Agent", "User"],
      Master: ["Agent", "User"],
      Agent: ["User"]
    };
    const allowed = roleOptionsMap[myRole] || ["User"];
    roleSel.innerHTML = allowed.map((r) => `<option value="${esc(r)}">${esc(r)}</option>`).join("");
    if (myRole === "Agent" && state.user?.panel && state.user.panel !== "RolexPanel") {
      panelSel.innerHTML = `<option value="${esc(state.user.panel)}">${esc(state.user.panel)} (Assigned Portal)</option>`;
      panelSel.disabled = true;
    } else {
      panelSel.innerHTML = `
        <option value="RolexPanel">Rolex Panel (All 3 Panels)</option>
        <option value="Laser">Laser (/exchange)</option>
        <option value="Gold365">Gold365 (/gold365)</option>
        <option value="11xplay">11xplay (/11xplay)</option>
      `;
      panelSel.disabled = false;
    }
    createUserModal.removeAttribute("hidden");
  };
  const closeCreateUser = () => createUserModal.setAttribute("hidden", "");
  document.getElementById("openCreateUserBtn")?.addEventListener("click", openCreateUser);
  document.getElementById("qaCreateUser")?.addEventListener("click", async () => { await switchView("users"); openCreateUser(); });
  document.getElementById("closeCreateUserBtn")?.addEventListener("click", closeCreateUser);
  document.getElementById("cancelCreateUserBtn")?.addEventListener("click", closeCreateUser);

  document.getElementById("createUserForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const res = await api("/api/users", {
        method: "POST",
        body: JSON.stringify({
          username: document.getElementById("newUserName").value.trim(),
          password: document.getElementById("newUserPassword").value,
          role: document.getElementById("newUserRole").value,
          panel: document.getElementById("newUserPanel").value,
          credit: Number(document.getElementById("newUserCredit").value) || 0,
          share: Number(document.getElementById("newUserShare").value) || 0
        })
      });
      e.target.reset();
      closeCreateUser();
      await refreshUsers();
      await refreshDashboard();
      showToast(`Created account ${res.user.username}.`);
    } catch (err) { showToast(err.message, true); }
  });

  // D/W Modal
  const dwModal = document.getElementById("dwModal");
  let dwTargetId = null;
  function openDwModal(id, username) {
    dwTargetId = id;
    document.getElementById("dwUserId").value = username;
    document.getElementById("dwAmount").value = "10000";
    document.getElementById("dwRemark").value = "";
    dwModal.removeAttribute("hidden");
  }
  const closeDw = () => dwModal.setAttribute("hidden", "");
  document.getElementById("closeDwBtn")?.addEventListener("click", closeDw);
  document.getElementById("cancelDwBtn")?.addEventListener("click", closeDw);

  document.getElementById("dwForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!dwTargetId) return;
    try {
      await api(`/api/users/${dwTargetId}/dw`, {
        method: "POST",
        body: JSON.stringify({
          type: document.getElementById("dwType").value,
          amount: Number(document.getElementById("dwAmount").value) || 0,
          remark: document.getElementById("dwRemark").value.trim()
        })
      });
      closeDw();
      await refreshUsers();
      await refreshDashboard();
      showToast("Credit entry recorded in SQLite ledger.");
    } catch (err) { showToast(err.message, true); }
  });

  // Reset Password Modal
  const resetPwModal = document.getElementById("resetPwModal");
  function openResetPwModal(id, username) {
    document.getElementById("resetPwUserId").value = id;
    document.getElementById("resetPwUsername").value = username;
    document.getElementById("resetPwInput").value = "";
    resetPwModal.removeAttribute("hidden");
  }
  const closeResetPw = () => resetPwModal.setAttribute("hidden", "");
  document.getElementById("closeResetPwBtn")?.addEventListener("click", closeResetPw);
  document.getElementById("cancelResetPwBtn")?.addEventListener("click", closeResetPw);

  document.getElementById("resetPwForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const id = document.getElementById("resetPwUserId").value;
    try {
      await api(`/api/users/${id}/reset-password`, {
        method: "POST",
        body: JSON.stringify({ newPassword: document.getElementById("resetPwInput").value })
      });
      closeResetPw();
      showToast("User password reset and old sessions cleared.");
    } catch (err) { showToast(err.message, true); }
  });

  // Super Admin Add / Mint Tokens Modal
  const mintModal = document.getElementById("mintModal");
  const openMint = () => mintModal.removeAttribute("hidden");
  const closeMint = () => mintModal.setAttribute("hidden", "");
  document.getElementById("openMintBtn")?.addEventListener("click", openMint);
  document.getElementById("closeMintBtn")?.addEventListener("click", closeMint);
  document.getElementById("cancelMintBtn")?.addEventListener("click", closeMint);
  mintModal?.addEventListener("click", (e) => { if (e.target === mintModal) closeMint(); });

  document.getElementById("mintForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const amount = Number(document.getElementById("mintAmount").value) || 0;
      const remark = document.getElementById("mintRemark").value.trim();
      const res = await api("/api/admin/tokens/mint", {
        method: "POST",
        body: JSON.stringify({ amount, remark })
      });
      closeMint();
      e.target.reset();
      await refreshDashboard();
      showToast(`Added ${inr(amount)} coins. New balance: ${inr(res.user.balance)}.`);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // Operator Change Password
  document.getElementById("passwordForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      await api("/api/auth/change-password", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: document.getElementById("currPassInput").value,
          newPassword: document.getElementById("newPassInput").value
        })
      });
      e.target.reset();
      showToast("Password updated securely.");
    } catch (err) { showToast(err.message, true); }
  });

  // Check active session on boot (block players from RolexPanel admin UI)
  (async function boot() {
    try {
      const data = await api("/api/auth/me");
      if (data.user.role === "User") {
        const map = { Gold365: "/gold365", "11xplay": "/11xplay" };
        window.location.replace(map[data.user.panel] || "/exchange");
        return;
      }
      showApp(data.user);
      await loadDashboardAll();
    } catch (_) {
      showLogin();
    }
  })();
})();
