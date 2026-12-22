(() => {
  "use strict";

  const state = {
    user: null,
    events: [],
    games: [],
    activeEventId: null,
    activeNav: "home",
    catFilter: "all",
    selection: null,
    oddsCache: new Map(),
    delayTimer: null,
    es: null
  };

  const inr = (n) => "₹ " + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fmtSize = (s) => (s >= 1000 ? `${(s / 1000).toFixed(1)}K` : String(s));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : `idem-${Date.now()}-${Math.random().toString(16).slice(2)}`);

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  let toastTimer;
  function toast(msg, isErr = false) {
    const el = document.getElementById("exToast");
    el.textContent = msg;
    el.classList.toggle("err", isErr);
    el.removeAttribute("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.setAttribute("hidden", ""), 3400);
  }

  function updateAuthUI(user) {
    state.user = user || null;
    const form = document.getElementById("inlineAuthForm");
    const wallet = document.getElementById("inlineWallet");
    const risk = document.getElementById("riskControls");
    if (user) {
      form.setAttribute("hidden", "");
      wallet.removeAttribute("hidden");
      document.getElementById("exBalance").textContent = inr(user.balance);
      document.getElementById("exExposure").textContent = inr(user.exposure);
      document.getElementById("exUserPill").textContent = user.username;
      const isAdmin = ["Super Admin", "Super Master", "Master", "Agent"].includes(user.role);
      document.getElementById("adminLinkBtn").toggleAttribute("hidden", !isAdmin);
      if (risk) risk.toggleAttribute("hidden", !isAdmin);
    } else {
      wallet.setAttribute("hidden", "");
      form.removeAttribute("hidden");
      if (risk) risk.setAttribute("hidden", "");
    }
  }

  function requireSignedIn(actionLabel = "play") {
    if (state.user) return true;
    toast(`Click "Login With Demo ID →" or "Signup" in the top bar to ${actionLabel}.`, true);
    document.getElementById("topUser")?.focus();
    return false;
  }

  // =========================================================
  // INLINE LOGIN, DEMO ID, SIGNUP & LOGOUT
  // =========================================================
  document.getElementById("inlineAuthForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const data = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: document.getElementById("topUser").value.trim(),
          password: document.getElementById("topPass").value
        })
      });
      document.getElementById("topPass").value = "";
      updateAuthUI(data.user);
      connectStream();
      toast(`Welcome back, ${data.user.username}!`);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("demoIdBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/auth/demo", { method: "POST" });
      updateAuthUI(data.user);
      connectStream();
      toast(`Signed in as ${data.user.username} (${inr(data.user.balance)})!`);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById("exLogoutBtn").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
    if (state.es) { state.es.close(); state.es = null; }
    updateAuthUI(null);
    navigate("home");
    toast("Signed out.");
  });

  const signupModal = document.getElementById("signupModal");
  document.getElementById("openSignupBtn").addEventListener("click", () => signupModal.removeAttribute("hidden"));
  document.getElementById("signupCloseBtn").addEventListener("click", () => signupModal.setAttribute("hidden", ""));
  signupModal.addEventListener("click", (e) => { if (e.target === signupModal) signupModal.setAttribute("hidden", ""); });

  // Player Deposit / Withdraw Modal (Per-Admin QR Codes + Screenshot Upload + WhatsApp Support)
  const walletModal = document.getElementById("walletModal");
  let wmType = "DEPOSIT";
  let walletConfig = { qrs: [], whatsapp_number: "", admin_name: "" };
  let selectedQrId = null;

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("Could not read image."));
      reader.readAsDataURL(file);
    });
  }

  function renderDepositQrs() {
    const tabs = document.getElementById("wmQrTabs");
    const box = document.getElementById("wmQrBox");
    if (!tabs || !box) return;
    if (!walletConfig.qrs || walletConfig.qrs.length === 0) {
      tabs.innerHTML = "";
      box.innerHTML = `<div class="muted-xs" style="color:#94a3b8">Your admin has not uploaded a payment QR code yet.</div>`;
      selectedQrId = null;
      return;
    }
    if (!selectedQrId || !walletConfig.qrs.some((q) => q.id === selectedQrId)) {
      selectedQrId = walletConfig.qrs[0].id;
    }
    tabs.innerHTML = walletConfig.qrs.map((q) => `
      <button type="button" class="wm-qr-tab ${q.id === selectedQrId ? "active" : ""}" data-select-qr="${q.id}">${esc(q.label)}</button>
    `).join("");
    tabs.querySelectorAll("[data-select-qr]").forEach((b) => {
      b.addEventListener("click", () => { selectedQrId = Number(b.dataset.selectQr); renderDepositQrs(); });
    });
    const cur = walletConfig.qrs.find((q) => q.id === selectedQrId);
    box.innerHTML = `
      <img src="${esc(cur.image_path)}" alt="${esc(cur.label)}" />
      <strong>${esc(cur.label)}</strong>
      ${cur.upi_id ? `<div class="wm-upi-row mono"><span>${esc(cur.upi_id)}</span><button type="button" class="top-btn top-btn-navy" id="copyUpiBtn" style="height:24px;font-size:0.66rem;padding:0 0.5rem">Copy</button></div>` : ""}
    `;
    document.getElementById("copyUpiBtn")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(cur.upi_id);
      toast("UPI ID copied!");
    });
  }

  async function refreshWalletConfig() {
    try {
      walletConfig = await api("/api/v1/wallet/config");
      renderDepositQrs();
    } catch (_) {}
  }

  function setWmType(type) {
    wmType = type;
    document.getElementById("wmTitle").textContent = type === "DEPOSIT" ? "Deposit Request" : "Withdraw Request";
    document.getElementById("wmTabDeposit").classList.toggle("active", type === "DEPOSIT");
    document.getElementById("wmTabWithdraw").classList.toggle("active", type === "WITHDRAW");
    document.getElementById("wmSubmitBtn").textContent = type === "DEPOSIT" ? "Submit Deposit Request" : "Submit Withdraw Request";
    document.getElementById("wmQrSection").toggleAttribute("hidden", type !== "DEPOSIT");
    document.getElementById("wmScreenshotLabel").toggleAttribute("hidden", type !== "DEPOSIT");
    if (type !== "DEPOSIT") document.getElementById("wmSsPreview").setAttribute("hidden", "");
    document.getElementById("wmErr").setAttribute("hidden", "");
  }

  document.getElementById("wmScreenshotInput")?.addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    const prev = document.getElementById("wmSsPreview");
    if (!file) { prev.setAttribute("hidden", ""); return; }
    try {
      const url = await readFileAsDataUrl(file);
      document.getElementById("wmSsImg").src = url;
      prev.removeAttribute("hidden");
    } catch (_) {}
  });

  async function loadWalletRequests() {
    const listEl = document.getElementById("wmHistoryList");
    try {
      const data = await api("/api/v1/wallet/requests");
      listEl.innerHTML = data.requests.map((r) => `
        <div class="wm-hist-row">
          <div><strong class="mono">${esc(r.type)}</strong> · ${esc(r.method)} · <span class="mono">${inr(r.amount)}</span>${r.screenshot_path ? " 📎" : ""}</div>
          <span class="wm-st ${esc(r.status)}">${esc(r.status)}</span>
        </div>
      `).join("") || `<div class="muted-xs" style="color:#94a3b8">No requests submitted yet.</div>`;
    } catch (_) {
      listEl.innerHTML = "";
    }
  }

  async function openWalletModal(type) {
    if (!requireSignedIn("request a deposit or withdrawal")) return;
    setWmType(type);
    walletModal.removeAttribute("hidden");
    await Promise.all([refreshWalletConfig(), loadWalletRequests()]);
  }
  document.getElementById("openDepositBtn").addEventListener("click", () => openWalletModal("DEPOSIT"));
  document.getElementById("openWithdrawBtn").addEventListener("click", () => openWalletModal("WITHDRAW"));
  document.getElementById("ddDepositBtn")?.addEventListener("click", () => { document.getElementById("myAccountMenu").setAttribute("hidden", ""); openWalletModal("DEPOSIT"); });
  document.getElementById("ddWithdrawBtn")?.addEventListener("click", () => { document.getElementById("myAccountMenu").setAttribute("hidden", ""); openWalletModal("WITHDRAW"); });

  // My Account Dropdown
  const myAccountBtn = document.getElementById("myAccountBtn");
  const myAccountMenu = document.getElementById("myAccountMenu");
  myAccountBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    myAccountMenu.toggleAttribute("hidden");
  });
  document.addEventListener("click", () => myAccountMenu?.setAttribute("hidden", ""));
  myAccountMenu?.addEventListener("click", (e) => { if (e.target.closest("[data-nav]")) myAccountMenu.setAttribute("hidden", ""); });

  // Top Search Box filters Sports & Games live
  document.getElementById("topSearchInput")?.addEventListener("input", (e) => {
    const q = e.target.value.trim().toLowerCase();
    const grid = document.getElementById("homeGamesGrid");
    const list = state.games.filter((g) => (state.catFilter === "all" || g.category === state.catFilter) && (!q || g.name.toLowerCase().includes(q)));
    grid.innerHTML = list.map((g) => `
      <div class="cg-tile">
        <div class="cg-art" style="background:radial-gradient(circle at 50% 35%, ${esc(g.accent)}aa, #0a1220 82%);">
          <span>${g.glyph || "🎮"}</span>
          <span class="cg-badge ${g.playable ? "play" : "api"}">${esc(g.badge)}</span>
        </div>
        <div class="cg-footer">
          <div><strong>${esc(g.name)}</strong><small>${esc(g.provider)} · RTP ${esc(g.rtp)}</small></div>
          ${g.playable ? `<button type="button" class="top-btn top-btn-green" data-play-game="${esc(g.id)}">Play</button>` : `<button type="button" class="top-btn top-btn-navy" data-api-info="${esc(g.name)}">API</button>`}
        </div>
      </div>
    `).join("") || `<div class="muted-dark">No games match "${esc(q)}".</div>`;
    grid.querySelectorAll("[data-play-game]").forEach((b) => b.addEventListener("click", () => openGameModal(b.dataset.playGame)));
    grid.querySelectorAll("[data-api-info]").forEach((b) => b.addEventListener("click", () => toast(`${b.dataset.apiInfo} unlocks when CASINO_AGGREGATOR_URL is added to .env.`)));
  });

  // Floating 24x7 WhatsApp Support Badge (Uses ONLY this user's own parent admin's number!)
  document.getElementById("supportFab")?.addEventListener("click", async () => {
    if (state.user) await refreshWalletConfig();
    const num = (walletConfig.whatsapp_number || "").replace(/[^\d]/g, "");
    if (!num) {
      toast("Your admin has not added a WhatsApp support number yet.", true);
      return;
    }
    const msg = encodeURIComponent("i need suport");
    window.open(`https://wa.me/${num}?text=${msg}`, "_blank", "noopener,noreferrer");
  });
  document.getElementById("wmCloseBtn").addEventListener("click", () => walletModal.setAttribute("hidden", ""));
  walletModal.addEventListener("click", (e) => { if (e.target === walletModal) walletModal.setAttribute("hidden", ""); });
  document.getElementById("wmTabDeposit").addEventListener("click", () => setWmType("DEPOSIT"));
  document.getElementById("wmTabWithdraw").addEventListener("click", () => setWmType("WITHDRAW"));
  document.querySelectorAll("[data-wm-q]").forEach((b) => {
    b.addEventListener("click", () => { document.getElementById("wmAmount").value = b.dataset.wmQ; });
  });
  document.getElementById("walletReqForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("wmErr");
    errEl.setAttribute("hidden", "");
    try {
      const fileInput = document.getElementById("wmScreenshotInput");
      let screenshotData = "";
      if (wmType === "DEPOSIT" && fileInput?.files?.[0]) {
        screenshotData = await readFileAsDataUrl(fileInput.files[0]);
      }
      const res = await api("/api/v1/wallet/request", {
        method: "POST",
        body: JSON.stringify({
          type: wmType,
          method: document.getElementById("wmMethod").value,
          amount: Number(document.getElementById("wmAmount").value),
          remark: document.getElementById("wmRemark").value.trim(),
          qrId: wmType === "DEPOSIT" ? selectedQrId : null,
          screenshotData
        })
      });
      document.getElementById("wmRemark").value = "";
      if (fileInput) fileInput.value = "";
      document.getElementById("wmSsPreview").setAttribute("hidden", "");
      toast(`${res.request.type} request ${res.request.id} sent for verification!`);
      await loadWalletRequests();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.removeAttribute("hidden");
    }
  });

  document.getElementById("signupForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = document.getElementById("suErr");
    errEl.setAttribute("hidden", "");
    try {
      const data = await api("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          username: document.getElementById("suUser").value.trim(),
          password: document.getElementById("suPass").value
        })
      });
      signupModal.setAttribute("hidden", "");
      e.target.reset();
      updateAuthUI(data.user);
      connectStream();
      toast(`Account created! Welcome, ${data.user.username} (${inr(data.user.balance)}).`);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.removeAttribute("hidden");
    }
  });

  // =========================================================
  // NAVIGATION
  // =========================================================
  function navigate(nav) {
    state.activeNav = nav;
    document.querySelectorAll(".sky-link").forEach((b) => b.classList.toggle("active", b.dataset.nav === nav));
    document.querySelectorAll(".ex-pane").forEach((p) => p.classList.remove("active"));

    if (["crash", "live", "table", "slots"].includes(nav)) {
      state.catFilter = nav;
      document.querySelectorAll(".psc-tab").forEach((t) => t.classList.toggle("active", t.dataset.catFilter === nav));
      document.getElementById("pane-home").classList.add("active");
      renderGamesGrid();
      document.getElementById("homeGamesGrid").scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }

    if (nav === "sportsbook" || nav === "match") {
      document.getElementById("pane-match").classList.add("active");
      renderActiveEvent();
      return;
    }

    if (nav === "mybets") {
      if (!requireSignedIn("view your bets")) {
        document.getElementById("pane-home").classList.add("active");
        return;
      }
      document.getElementById("pane-mybets").classList.add("active");
      refreshMyBets().catch(() => {});
      return;
    }

    if (["inplay", "cricket", "football", "tennis"].includes(nav)) {
      const titles = { inplay: "In-Play Exchange", cricket: "Cricket Markets", football: "Football Markets", tennis: "Tennis Markets" };
      document.getElementById("sportsListTitle").textContent = titles[nav];
      document.getElementById("pane-sports-list").classList.add("active");
      renderSportsTable("filteredSportsBody", nav);
      return;
    }

    state.catFilter = "all";
    document.querySelectorAll(".psc-tab").forEach((t) => t.classList.toggle("active", t.dataset.catFilter === "all"));
    document.getElementById("pane-home").classList.add("active");
    renderGamesGrid();
    renderSportsTable("homeSportsBody", "all");
  }

  document.querySelectorAll("[data-nav]").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (el.tagName === "A") e.preventDefault();
      navigate(el.dataset.nav);
    });
  });

  document.querySelectorAll(".psc-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      state.catFilter = tab.dataset.catFilter;
      document.querySelectorAll(".psc-tab").forEach((t) => t.classList.toggle("active", t === tab));
      renderGamesGrid();
    });
  });

  // =========================================================
  // RENDERERS: COUNTS, 4-COL GAMES, SPORTS TABLES
  // =========================================================
  function updateCounts() {
    document.getElementById("sc-cricket").textContent = String(state.events.filter((e) => e.sport === "cricket").length);
    document.getElementById("sc-football").textContent = String(state.events.filter((e) => e.sport === "football").length);
    document.getElementById("sc-tennis").textContent = String(state.events.filter((e) => e.sport === "tennis").length);
    document.getElementById("sc-inplay").textContent = String(state.events.filter((e) => e.status === "LIVE").length);
  }

  function renderGamesGrid() {
    const grid = document.getElementById("homeGamesGrid");
    const list = state.catFilter === "all" ? state.games : state.games.filter((g) => g.category === state.catFilter);
    grid.innerHTML = list.map((g) => `
      <div class="cg-tile">
        <div class="cg-art" style="background:radial-gradient(circle at 50% 35%, ${esc(g.accent)}aa, #0a1220 82%);">
          <span>${g.glyph || "🎮"}</span>
          <span class="cg-badge ${g.playable ? "play" : "api"}">${esc(g.badge)}</span>
        </div>
        <div class="cg-footer">
          <div>
            <strong>${esc(g.name)}</strong>
            <small>${esc(g.provider)} · RTP ${esc(g.rtp)}</small>
          </div>
          ${g.playable
            ? `<button type="button" class="top-btn top-btn-green" data-play-game="${esc(g.id)}">Play</button>`
            : `<button type="button" class="top-btn top-btn-navy" data-api-info="${esc(g.name)}">API</button>`}
        </div>
      </div>
    `).join("");

    grid.querySelectorAll("[data-play-game]").forEach((b) => b.addEventListener("click", () => openGameModal(b.dataset.playGame)));
    grid.querySelectorAll("[data-api-info]").forEach((b) => b.addEventListener("click", () => toast(`${b.dataset.apiInfo} unlocks when CASINO_AGGREGATOR_URL is added to .env.`)));
  }

  function renderSportsTable(tbodyId, filter = "all") {
    const tbody = document.getElementById(tbodyId);
    if (!tbody) return;
    const evs = state.events.filter((ev) => {
      if (filter === "inplay") return ev.status === "LIVE";
      if (["cricket", "football", "tennis"].includes(filter)) return ev.sport === filter;
      return true;
    });
    tbody.innerHTML = evs.map((ev) => {
      const r1 = ev.runners?.[0];
      const r2 = ev.runners?.[1];
      const b1 = r1?.[2]?.[2]?.[0] ?? 1.9;
      const l1 = r1?.[3]?.[0]?.[0] ?? 1.92;
      const b2 = r2?.[2]?.[2]?.[0] ?? 1.95;
      const l2 = r2?.[3]?.[0]?.[0] ?? 1.98;
      return `
        <tr>
          <td class="col-left">
            <button type="button" class="match-link-btn" data-open-match="${esc(ev.market_id)}">
              <strong>${esc(ev.event)}</strong>
              <span>${esc(ev.sport.toUpperCase())} · ${esc(ev.status)} · ${esc(ev.meta)}</span>
            </button>
          </td>
          <td><button type="button" class="depth-btn d-back-1" data-quick data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r1?.[0] || "Team 1")}" data-side="BACK" data-odd="${b1.toFixed(2)}"><strong>${b1.toFixed(2)}</strong><span>Back</span></button></td>
          <td><button type="button" class="depth-btn d-lay-1" data-quick data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r1?.[0] || "Team 1")}" data-side="LAY" data-odd="${l1.toFixed(2)}"><strong>${l1.toFixed(2)}</strong><span>Lay</span></button></td>
          <td><button type="button" class="depth-btn d-back-1" data-quick data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r2?.[0] || "Team 2")}" data-side="BACK" data-odd="${b2.toFixed(2)}"><strong>${b2.toFixed(2)}</strong><span>Back</span></button></td>
          <td><button type="button" class="depth-btn d-lay-1" data-quick data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r2?.[0] || "Team 2")}" data-side="LAY" data-odd="${l2.toFixed(2)}"><strong>${l2.toFixed(2)}</strong><span>Lay</span></button></td>
        </tr>
      `;
    }).join("") || `<tr><td colspan="5" class="muted-dark" style="padding:1rem">No events available.</td></tr>`;

    tbody.querySelectorAll("[data-open-match]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeEventId = btn.dataset.openMatch;
        navigate("match");
      });
    });
    tbody.querySelectorAll("[data-quick]").forEach((b) => {
      b.addEventListener("click", () => {
        state.activeEventId = b.dataset.mid;
        navigate("match");
        openSlip(b.dataset.mid, b.dataset.ev, b.dataset.run, b.dataset.side, parseFloat(b.dataset.odd));
      });
    });
  }

  // Hero quick game buttons
  document.querySelectorAll(".hero-cta-strip [data-play-game]").forEach((b) => {
    b.addEventListener("click", () => openGameModal(b.dataset.playGame));
  });

  // =========================================================
  // MATCH DETAIL (SCORECARD + 3-LEVEL DEPTH + FANCY)
  // =========================================================
  function renderScorecard(sc) {
    const box = document.getElementById("scorecardBox");
    if (!sc) { box.setAttribute("hidden", ""); return; }
    box.removeAttribute("hidden");
    document.getElementById("scComp").textContent = sc.competition;
    document.getElementById("scTitle").textContent = sc.title;
    document.getElementById("scTeam").textContent = sc.battingTeam;
    document.getElementById("scRuns").textContent = `${sc.runs}/${sc.wickets}`;
    document.getElementById("scOvers").textContent = `(${sc.overs} ov)`;
    document.getElementById("scCrr").textContent = sc.crr;
    document.getElementById("scRrr").textContent = sc.rrr;
    document.getElementById("scNeed").textContent = sc.runsNeeded ? `${sc.runsNeeded} off ${sc.ballsLeft}` : "LIVE";
    document.getElementById("scBatsmen").textContent = `${sc.striker.name} ${sc.striker.runs}${sc.striker.balls ? `(${sc.striker.balls})*` : ""} · ${sc.nonStriker.name}`;
    document.getElementById("scBowler").textContent = `${sc.bowler.name} ${sc.bowler.figures || ""}`;
    document.getElementById("scBalls").innerHTML = (sc.lastBalls || []).map((b) => `<span class="ball-pill b-${esc(b)}">${esc(b)}</span>`).join("");
  }

  function renderActiveEvent() {
    const ev = state.events.find((e) => e.market_id === state.activeEventId) || state.events[0];
    if (!ev) return;
    state.activeEventId = ev.market_id;
    renderScorecard(ev.scorecard);
    document.getElementById("mbTitle").textContent = `${ev.event} — Match Odds`;

    const isSuspended = ev.status === "SUSPENDED";
    const isBall = Boolean(ev.ball_running);
    const stEl = document.getElementById("mcStatus");
    stEl.textContent = isSuspended ? "SUSPENDED" : isBall ? "BALL RUNNING" : "OPEN";
    stEl.classList.toggle("suspended", isSuspended || isBall);
    const ov = document.getElementById("marketOverlay");
    if (isSuspended || isBall) {
      document.getElementById("marketOverlayText").textContent = isSuspended ? "SUSPENDED" : "BALL RUNNING";
      ov.removeAttribute("hidden");
    } else ov.setAttribute("hidden", "");

    document.getElementById("btnToggleSuspend").textContent = isSuspended ? "Resume" : "Suspend";
    document.getElementById("btnToggleBall").textContent = isBall ? "Clear Ball" : "Ball Running";

    document.getElementById("depthBody").innerHTML = (ev.runners || []).map((r, rIdx) => {
      const [name, , backs, lays] = r;
      const key = `${ev.market_id}_${rIdx}`;
      const prev = state.oddsCache.get(key) || {};
      const bFlash = prev.b1 && prev.b1 !== backs[2][0] ? "flash" : "";
      const lFlash = prev.l1 && prev.l1 !== lays[0][0] ? "flash" : "";
      state.oddsCache.set(key, { b1: backs[2][0], l1: lays[0][0] });
      const bCells = backs.map((lvl, i) => `<td><button type="button" class="depth-btn ${i === 0 ? "d-back-3" : i === 1 ? "d-back-2" : `d-back-1 ${bFlash}`}" data-side="BACK" data-run="${esc(name)}" data-odd="${lvl[0].toFixed(2)}"><strong>${lvl[0].toFixed(2)}</strong><span>${fmtSize(lvl[1])}</span></button></td>`).join("");
      const lCells = lays.map((lvl, i) => `<td><button type="button" class="depth-btn ${i === 0 ? `d-lay-1 ${lFlash}` : i === 1 ? "d-lay-2" : "d-lay-3"}" data-side="LAY" data-run="${esc(name)}" data-odd="${lvl[0].toFixed(2)}"><strong>${lvl[0].toFixed(2)}</strong><span>${fmtSize(lvl[1])}</span></button></td>`).join("");
      return `<tr><td class="col-left"><strong>${esc(name)}</strong></td>${bCells}${lCells}</tr>`;
    }).join("");

    document.getElementById("bmGrid").innerHTML = (ev.bookmaker || []).map((bm) => `
      <div class="bm-row">
        <strong>${esc(bm.name)}</strong>
        <div class="bm-btns">
          <button type="button" class="depth-btn d-back-1" data-side="BACK" data-run="${esc(bm.name)} (BM)" data-odd="${(1 + bm.back / 100).toFixed(2)}"><strong>${bm.back}</strong><span>Back</span></button>
          <button type="button" class="depth-btn d-lay-1" data-side="LAY" data-run="${esc(bm.name)} (BM)" data-odd="${(1 + bm.lay / 100).toFixed(2)}"><strong>${bm.lay}</strong><span>Lay</span></button>
        </div>
      </div>
    `).join("");

    const fancyCard = document.getElementById("fancyCard");
    if (ev.fancy && ev.fancy.length > 0) {
      fancyCard.removeAttribute("hidden");
      document.getElementById("fancyList").innerHTML = ev.fancy.map((f) => `
        <div class="fancy-row">
          <div><div class="fancy-name">${esc(f.name)}</div><div class="fancy-lim mono">Min ${inr(f.min_bet)} · Max ${inr(f.max_bet)}</div></div>
          <div class="fancy-btns">
            <button type="button" class="depth-btn d-lay-1" data-side="LAY" data-run="${esc(f.name)} · NO ${f.lay_price}" data-odd="1.95"><strong>${f.lay_price}</strong><span>NO</span></button>
            <button type="button" class="depth-btn d-back-1" data-side="BACK" data-run="${esc(f.name)} · YES ${f.back_price}" data-odd="1.95"><strong>${f.back_price}</strong><span>YES</span></button>
          </div>
        </div>
      `).join("");
    } else fancyCard.setAttribute("hidden", "");

    document.querySelectorAll("#pane-match .depth-btn").forEach((b) => {
      b.addEventListener("click", () => {
        if (isSuspended || isBall) return toast("Market is paused.", true);
        openSlip(ev.market_id, ev.event, b.dataset.run, b.dataset.side, parseFloat(b.dataset.odd));
      });
    });
  }

  document.getElementById("btnToggleSuspend").addEventListener("click", async () => {
    const ev = state.events.find((e) => e.market_id === state.activeEventId);
    if (!ev) return;
    try {
      await api(`/api/v1/admin/markets/${encodeURIComponent(ev.market_id)}/toggle`, { method: "POST", body: JSON.stringify({ status: ev.status === "SUSPENDED" ? "LIVE" : "SUSPENDED" }) });
      toast("Market status updated.");
    } catch (err) { toast(err.message, true); }
  });
  document.getElementById("btnToggleBall").addEventListener("click", async () => {
    const ev = state.events.find((e) => e.market_id === state.activeEventId);
    if (!ev) return;
    try {
      await api(`/api/v1/admin/markets/${encodeURIComponent(ev.market_id)}/toggle`, { method: "POST", body: JSON.stringify({ ball_running: !ev.ball_running }) });
      toast("Ball running toggled.");
    } catch (err) { toast(err.message, true); }
  });

  // =========================================================
  // BET SLIP
  // =========================================================
  const slipEmpty = document.getElementById("slipEmpty");
  const slipForm = document.getElementById("slipForm");
  const slipStake = document.getElementById("slipStake");
  const slipSubmitBtn = document.getElementById("slipSubmitBtn");
  const slipDelayNote = document.getElementById("slipDelayNote");

  function openSlip(marketId, event, runner, side, odds) {
    state.selection = { marketId, event, runner, side, odds, idemKey: uuid() };
    slipEmpty.setAttribute("hidden", "");
    slipForm.removeAttribute("hidden");
    document.getElementById("slipCount").textContent = "1";
    document.getElementById("slipSel").classList.toggle("lay", side === "LAY");
    document.getElementById("slipSide").textContent = side;
    document.getElementById("slipMkt").textContent = event;
    document.getElementById("slipRun").textContent = runner;
    document.getElementById("slipOdds").value = odds.toFixed(2);
    recalcSlip();
  }
  function clearSlip() {
    clearInterval(state.delayTimer);
    state.selection = null;
    slipForm.setAttribute("hidden", "");
    slipEmpty.removeAttribute("hidden");
    slipDelayNote.setAttribute("hidden", "");
    slipSubmitBtn.disabled = false;
    document.getElementById("slipCount").textContent = "0";
  }
  function recalcSlip() {
    if (!state.selection) return;
    const s = Math.max(0, Number(slipStake.value) || 0);
    const o = state.selection.odds;
    document.getElementById("slipProfit").textContent = inr(state.selection.side === "BACK" ? s * (o - 1) : s);
    document.getElementById("slipLiability").textContent = inr(state.selection.side === "BACK" ? s : s * (o - 1));
  }
  slipStake.addEventListener("input", recalcSlip);
  document.getElementById("slipClose").addEventListener("click", clearSlip);
  document.querySelectorAll(".quick-row button").forEach((b) => {
    b.addEventListener("click", () => {
      slipStake.value = b.dataset.q === "MAX" && state.user ? String(Math.floor(state.user.balance)) : b.dataset.q;
      recalcSlip();
    });
  });

  slipForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (!requireSignedIn("place a bet")) return;
    if (!state.selection || slipSubmitBtn.disabled) return;
    const sel = { ...state.selection, stake: Number(slipStake.value) || 0 };
    let left = 2;
    slipSubmitBtn.disabled = true;
    slipDelayNote.removeAttribute("hidden");
    slipDelayNote.textContent = `Verifying market... (${left}s)`;
    state.delayTimer = setInterval(async () => {
      left -= 1;
      if (left > 0) { slipDelayNote.textContent = `Verifying market... (${left}s)`; return; }
      clearInterval(state.delayTimer);
      try {
        const res = await api("/api/v1/bets/place", {
          method: "POST",
          headers: { "Idempotency-Key": sel.idemKey },
          body: JSON.stringify({ marketId: sel.marketId, selection: `${sel.event} · ${sel.runner}`, side: sel.side, odds: sel.odds, stake: sel.stake })
        });
        updateAuthUI(res.user);
        clearSlip();
        toast(`Order ${res.bet.id} matched!`);
      } catch (err) {
        slipSubmitBtn.disabled = false;
        slipDelayNote.setAttribute("hidden", "");
        toast(err.message, true);
      }
    }, 600);
  });

  async function refreshMyBets() {
    const data = await api("/api/bets?panel=all");
    document.getElementById("myBetsBody").innerHTML = data.bets.map((b) => `
      <tr>
        <td class="mono">${esc(b.id)}</td><td>${esc(b.panel)}</td><td class="col-left">${esc(b.selection)}</td>
        <td>${esc(b.side)}</td><td class="mono">${Number(b.odds).toFixed(2)}</td><td class="mono">${inr(b.stake)}</td><td>${esc(b.status)}</td>
      </tr>
    `).join("") || `<tr><td colspan="7" style="padding:1rem;color:#64748b">No bets placed yet.</td></tr>`;
  }

  // =========================================================
  // 5 ANIMATED REAL-WALLET GAMES MODAL
  // =========================================================
  const gameModal = document.getElementById("gameModal");
  document.getElementById("gmCloseBtn").addEventListener("click", () => gameModal.setAttribute("hidden", ""));
  gameModal.addEventListener("click", (e) => { if (e.target === gameModal) gameModal.setAttribute("hidden", ""); });

  function openGameModal(gameId) {
    if (!requireSignedIn("play games")) return;
    const body = document.getElementById("gmBody");
    const title = document.getElementById("gmTitle");
    gameModal.removeAttribute("hidden");

    if (gameId === "apex-crash") {
      title.textContent = "🚀 Apex Crash";
      body.innerHTML = `
        <div class="crash-canvas-wrap"><canvas id="crashCanvas" width="490" height="210"></canvas><div class="crash-overlay-mult" id="mCrashOverlay"><strong id="mCrashVal">1.00x</strong><span id="mCrashSub">Ready for takeoff</span></div></div>
        <div class="slip-row-2"><div class="sf"><label>Stake (₹)</label><input type="number" id="mCrashStake" value="500" min="50" step="50" class="mono"></div><div class="sf"><label>Auto Cashout (x)</label><input type="number" id="mCrashTarget" value="2.00" min="1.10" max="20" step="0.1" class="mono"></div></div>
        <button class="top-btn top-btn-green btn-block" id="mCrashGo" type="button">Launch Round</button>
        <div class="gb-result mono" id="mCrashRes">Provably-fair SHA-256 hash generated per round.</div>`;
      const canvas = document.getElementById("crashCanvas");
      const ctx = canvas.getContext("2d");
      const drawCurve = (p, crashed) => {
        const w = canvas.width, h = canvas.height;
        ctx.clearRect(0, 0, w, h);
        const endX = Math.max(12, p * (w - 38) + 14);
        const endY = Math.max(22, h - 18 - Math.pow(p, 1.55) * (h - 46));
        ctx.beginPath(); ctx.moveTo(14, h - 18); ctx.quadraticCurveTo(endX * 0.65, h - 18, endX, endY); ctx.lineTo(endX, h - 18); ctx.closePath();
        ctx.fillStyle = crashed ? "rgba(244,63,94,0.22)" : "rgba(34,197,94,0.24)"; ctx.fill();
        ctx.beginPath(); ctx.moveTo(14, h - 18); ctx.quadraticCurveTo(endX * 0.65, h - 18, endX, endY);
        ctx.strokeStyle = crashed ? "#fb7185" : "#4ade80"; ctx.lineWidth = 4; ctx.stroke();
        ctx.font = "22px sans-serif"; ctx.fillText(crashed ? "💥" : "🚀", endX - 10, endY + 6);
      };
      drawCurve(0.02, false);
      document.getElementById("mCrashGo").onclick = async () => {
        const btn = document.getElementById("mCrashGo"); btn.disabled = true;
        const ov = document.getElementById("mCrashOverlay"); ov.classList.remove("crashed");
        try {
          const r = await api("/api/v1/casino/play-crash", { method: "POST", body: JSON.stringify({ stake: Number(document.getElementById("mCrashStake").value), cashoutAt: Number(document.getElementById("mCrashTarget").value) }) });
          const targetAnim = r.won ? Math.min(r.crashPoint, r.cashoutAt) : r.crashPoint;
          const dur = Math.min(2400, Math.max(900, targetAnim * 450));
          const start = performance.now();
          const step = (now) => {
            const p = Math.min(1, (now - start) / dur);
            document.getElementById("mCrashVal").textContent = `${(1 + (targetAnim - 1) * Math.pow(p, 1.35)).toFixed(2)}x`;
            drawCurve(p, !r.won && p >= 1);
            if (p < 1) requestAnimationFrame(step);
            else {
              if (!r.won) ov.classList.add("crashed");
              document.getElementById("mCrashVal").textContent = `${r.crashPoint.toFixed(2)}x`;
              document.getElementById("mCrashSub").textContent = r.won ? `Cashed out @ ${r.cashoutAt.toFixed(2)}x!` : `Crashed @ ${r.crashPoint.toFixed(2)}x`;
              const res = document.getElementById("mCrashRes");
              res.className = `gb-result mono ${r.won ? "win" : "loss"}`;
              res.textContent = `${r.won ? "WON " + inr(r.payout) : "CRASHED · LOST " + inr(r.stake)} · ${r.hash.slice(0, 14)}...`;
              updateAuthUI(r.user); btn.disabled = false;
            }
          };
          requestAnimationFrame(step);
        } catch (err) { btn.disabled = false; toast(err.message, true); }
      };
    } else if (gameId === "apex-dice") {
      title.textContent = "🎲 Apex Dice";
      body.innerHTML = `
        <div class="dice-visual-stage"><div class="die-cube" id="mDieCube">50</div><div style="width:100%"><div class="dice-track"><div class="dice-win-zone" id="mDiceWinZone" style="width:50%"></div><div class="dice-marker" id="mDiceMarker" style="left:50%"></div></div><div class="dice-meta mono" style="margin-top:0.5rem"><span>Roll Under: <b id="mDiceT">50</b></span><span>Multiplier: <b id="mDiceM">1.96x</b></span></div></div></div>
        <input type="range" id="mDiceSlider" min="10" max="90" value="50" style="width:100%">
        <div class="sf"><label>Stake (₹)</label><input type="number" id="mDiceStake" value="500" min="50" step="50" class="mono"></div>
        <button class="top-btn top-btn-green btn-block" id="mDiceGo" type="button">Roll Dice</button>
        <div class="gb-result mono" id="mDiceRes">Slide green win zone &amp; roll!</div>`;
      document.getElementById("mDiceSlider").oninput = (e) => {
        const t = Number(e.target.value);
        document.getElementById("mDiceT").textContent = String(t);
        document.getElementById("mDiceM").textContent = `${(98 / t).toFixed(2)}x`;
        document.getElementById("mDiceWinZone").style.width = `${t}%`;
      };
      document.getElementById("mDiceGo").onclick = async () => {
        const btn = document.getElementById("mDiceGo"); const cube = document.getElementById("mDieCube"); btn.disabled = true; cube.classList.add("rolling");
        try {
          const r = await api("/api/v1/casino/play-dice", { method: "POST", body: JSON.stringify({ stake: Number(document.getElementById("mDiceStake").value), target: Number(document.getElementById("mDiceSlider").value) }) });
          document.getElementById("mDiceMarker").style.left = `${Math.max(2, Math.min(98, r.roll))}%`;
          setTimeout(() => {
            cube.classList.remove("rolling"); cube.textContent = r.roll.toFixed(1);
            const res = document.getElementById("mDiceRes");
            res.className = `gb-result mono ${r.won ? "win" : "loss"}`;
            res.textContent = `${r.won ? "WON " + inr(r.payout) : "LOST " + inr(r.stake)} (Roll ${r.roll.toFixed(2)}) · ${r.hash.slice(0, 14)}...`;
            updateAuthUI(r.user); btn.disabled = false;
          }, 760);
        } catch (err) { cube.classList.remove("rolling"); btn.disabled = false; toast(err.message, true); }
      };
    } else if (gameId === "coin-flip") {
      let pick = "HEADS"; let totalRot = 0;
      title.textContent = "🪙 Coin Flip (1.96x)";
      body.innerHTML = `
        <div class="coin-stage"><div class="coin-3d" id="mCoin3d"><div class="coin-face coin-heads"><span>👑</span><small>HEADS</small></div><div class="coin-face coin-tails"><span>★</span><small>TAILS</small></div></div></div>
        <div class="gm-choices two"><button type="button" class="choice-btn active" data-fp="HEADS">👑 HEADS</button><button type="button" class="choice-btn" data-fp="TAILS">★ TAILS</button></div>
        <div class="sf"><label>Stake (₹)</label><input type="number" id="mFlipStake" value="500" min="50" step="50" class="mono"></div>
        <button class="top-btn top-btn-green btn-block" id="mFlipGo" type="button">Flip Coin</button>
        <div class="gb-result mono" id="mFlipRes">Spin the 3D coin!</div>`;
      body.querySelectorAll("[data-fp]").forEach((b) => b.onclick = () => { body.querySelectorAll("[data-fp]").forEach((x) => x.classList.remove("active")); b.classList.add("active"); pick = b.dataset.fp; });
      document.getElementById("mFlipGo").onclick = async () => {
        const btn = document.getElementById("mFlipGo"); btn.disabled = true;
        try {
          const r = await api("/api/v1/casino/play-coinflip", { method: "POST", body: JSON.stringify({ stake: Number(document.getElementById("mFlipStake").value), pick }) });
          const base = Math.ceil(totalRot / 360) * 360 + 1080;
          totalRot = r.resultSide === "TAILS" ? base + 180 : base;
          document.getElementById("mCoin3d").style.transform = `rotateY(${totalRot}deg)`;
          setTimeout(() => {
            const res = document.getElementById("mFlipRes");
            res.className = `gb-result mono ${r.won ? "win" : "loss"}`;
            res.textContent = `${r.won ? "WON " + inr(r.payout) : "LOST " + inr(r.stake)} (${r.resultSide}) · ${r.hash.slice(0, 14)}...`;
            updateAuthUI(r.user); btn.disabled = false;
          }, 1220);
        } catch (err) { btn.disabled = false; toast(err.message, true); }
      };
    } else if (gameId === "color-wheel") {
      let pick = "RED";
      title.textContent = "🎡 Color Spin";
      const slotColor = (s) => (s === 0 ? "GREEN" : s <= 7 ? "RED" : "BLACK");
      let stripHtml = "";
      for (let rep = 0; rep < 5; rep++) for (let s = 0; s < 15; s++) stripHtml += `<div class="r-slot r-${slotColor(s)}">${s}</div>`;
      body.innerHTML = `
        <div class="roulette-viewport"><div class="roulette-pointer"></div><div class="roulette-strip" id="mRStrip">${stripHtml}</div></div>
        <div class="gm-choices"><button type="button" class="choice-btn c-red active" data-cp="RED">RED 2x</button><button type="button" class="choice-btn" data-cp="GREEN">GREEN 14x</button><button type="button" class="choice-btn c-black" data-cp="BLACK">BLACK 2x</button></div>
        <div class="sf"><label>Stake (₹)</label><input type="number" id="mClrStake" value="500" min="50" step="50" class="mono"></div>
        <button class="top-btn top-btn-green btn-block" id="mClrGo" type="button">Spin Wheel</button>
        <div class="gb-result mono" id="mClrRes">15-slot provably-fair roulette slider.</div>`;
      body.querySelectorAll("[data-cp]").forEach((b) => b.onclick = () => { body.querySelectorAll("[data-cp]").forEach((x) => x.classList.remove("active")); b.classList.add("active"); pick = b.dataset.cp; });
      document.getElementById("mClrGo").onclick = async () => {
        const btn = document.getElementById("mClrGo"); const strip = document.getElementById("mRStrip"); btn.disabled = true;
        strip.style.transition = "none"; strip.style.transform = "translateX(0px)"; void strip.offsetWidth;
        try {
          const r = await api("/api/v1/casino/play-color", { method: "POST", body: JSON.stringify({ stake: Number(document.getElementById("mClrStake").value), pick }) });
          const shift = (3 * 15 + r.slot) * 70 + 35 - strip.parentElement.clientWidth / 2;
          strip.style.transition = "transform 2.4s cubic-bezier(0.12, 0.85, 0.18, 1)";
          strip.style.transform = `translateX(-${shift}px)`;
          setTimeout(() => {
            const res = document.getElementById("mClrRes");
            res.className = `gb-result mono ${r.won ? "win" : "loss"}`;
            res.textContent = `${r.won ? "WON " + inr(r.payout) : "LOST " + inr(r.stake)} (${r.resultColor} #${r.slot}) · ${r.hash.slice(0, 12)}...`;
            updateAuthUI(r.user); btn.disabled = false;
          }, 2450);
        } catch (err) { btn.disabled = false; toast(err.message, true); }
      };
    } else if (gameId === "mines-turbo") {
      title.textContent = "💎 Mines Turbo";
      body.innerHTML = `
        <div class="mines-board" id="mMinesBoard">${Array.from({ length: 25 }, () => `<div class="mine-tile">?</div>`).join("")}</div>
        <div class="slip-row-2"><div class="sf"><label>Mines (1–20)</label><input type="number" id="mMineCnt" value="3" min="1" max="20" class="mono"></div><div class="sf"><label>Gems</label><input type="number" id="mMinePicks" value="4" min="1" max="15" class="mono"></div></div>
        <div class="sf"><label>Stake (₹)</label><input type="number" id="mMineStake" value="500" min="50" step="50" class="mono"></div>
        <button class="top-btn top-btn-green btn-block" id="mMineGo" type="button">Reveal Gems</button>
        <div class="gb-result mono" id="mMineRes">Reveal the 5×5 board!</div>`;
      document.getElementById("mMineGo").onclick = async () => {
        const btn = document.getElementById("mMineGo"); const cells = Array.from(document.getElementById("mMinesBoard").children); btn.disabled = true;
        cells.forEach((c) => { c.className = "mine-tile"; c.textContent = "?"; });
        try {
          const r = await api("/api/v1/casino/play-mines", { method: "POST", body: JSON.stringify({ stake: Number(document.getElementById("mMineStake").value), mines: Number(document.getElementById("mMineCnt").value), picks: Number(document.getElementById("mMinePicks").value) }) });
          const chosen = Array.from({ length: 25 }, (_, i) => i).sort(() => Math.random() - 0.5).slice(0, r.picks);
          chosen.forEach((idx, step) => setTimeout(() => {
            const boom = !r.won && step === chosen.length - 1;
            cells[idx].classList.add(boom ? "boom" : "gem");
            cells[idx].textContent = boom ? "💣" : "💎";
          }, step * 170));
          setTimeout(() => {
            const res = document.getElementById("mMineRes");
            res.className = `gb-result mono ${r.won ? "win" : "loss"}`;
            res.textContent = `${r.won ? "WON " + inr(r.payout) + " (" + r.multiplier + "x)" : "HIT MINE · LOST " + inr(r.stake)} · ${r.hash.slice(0, 12)}...`;
            updateAuthUI(r.user); btn.disabled = false;
          }, chosen.length * 170 + 150);
        } catch (err) { btn.disabled = false; toast(err.message, true); }
      };
    }
  }

  // =========================================================
  // LIVE SSE STREAM (Only when signed in)
  // =========================================================
  function connectStream() {
    if (!state.user) return;
    if (state.es) state.es.close();
    const es = new EventSource("/api/v1/stream", { withCredentials: true });
    state.es = es;
    es.addEventListener("market_update", (evt) => {
      try {
        const delta = JSON.parse(evt.data);
        if (Array.isArray(delta.updatedMarkets)) {
          for (const upd of delta.updatedMarkets) {
            const idx = state.events.findIndex((e) => e.market_id === upd.market_id);
            if (idx >= 0) state.events[idx] = { ...state.events[idx], ...upd };
            else state.events.push(upd);
          }
        }
        if (Array.isArray(delta.scUpdates)) {
          for (const sc of delta.scUpdates) {
            const ev = state.events.find((e) => e.market_id === sc.eventId);
            if (ev) ev.scorecard = sc;
          }
        }
        updateCounts();
        if (state.activeNav === "match") renderActiveEvent();
        else if (state.activeNav === "home") renderSportsTable("homeSportsBody", "all");
        else if (["inplay", "cricket", "football", "tennis"].includes(state.activeNav)) renderSportsTable("filteredSportsBody", state.activeNav);
      } catch (_) {}
    });
  }

  // =========================================================
  // BOOT (Guest browse enabled — full portal shows instantly!)
  // =========================================================
  (async function boot() {
    try {
      const [bootData, evData, gameData] = await Promise.all([
        api("/api/v1/bootstrap"),
        api("/api/v1/events"),
        api("/api/v1/config/casino-catalog?category=all")
      ]);
      state.events = evData.events;
      state.games = gameData.games;
      if (state.events[0]) state.activeEventId = state.events[0].market_id;
      updateAuthUI(bootData.user);
      updateCounts();
      renderGamesGrid();
      renderSportsTable("homeSportsBody", "all");
      if (bootData.user) connectStream();
    } catch (err) {
      toast(err.message, true);
    }
  })();
})();
