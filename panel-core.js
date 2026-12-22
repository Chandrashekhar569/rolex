(() => {
  "use strict";

  // Shared live engine for /gold365 (Aurum365) and /11xplay (ElevenX)
  const PANEL_NAME = document.body.dataset.panel || "ApexExch";
  const state = {
    user: null,
    events: [],
    games: [],
    filter: "inplay",
    selection: null,
    walletConfig: { qrs: [], whatsapp_number: "" },
    selectedQrId: null,
    wmType: "DEPOSIT",
    es: null
  };

  const inr = (n) => "₹ " + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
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
    let el = document.getElementById("coreToast");
    if (!el) {
      el = document.createElement("div");
      el.id = "coreToast";
      el.style.cssText = "position:fixed;bottom:18px;right:18px;z-index:999;padding:11px 16px;border-radius:8px;font:600 13px Inter,sans-serif;box-shadow:0 12px 28px rgba(0,0,0,.35);";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.background = isErr ? "#7f1d1d" : "#064e3b";
    el.style.color = isErr ? "#fecaca" : "#a7f3d0";
    el.style.border = `1px solid ${isErr ? "#ef4444" : "#10b981"}`;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3400);
  }

  function readFileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error("Could not read file."));
      r.readAsDataURL(file);
    });
  }

  // Inject shared modals once (Login, Signup, Wallet QR+Screenshot, Bet Slip)
  function injectModals() {
    if (document.getElementById("coreAuthModal")) return;
    const style = document.createElement("style");
    style.textContent = `
      .cm-back{position:fixed;inset:0;z-index:900;background:rgba(2,6,23,.76);backdrop-filter:blur(4px);display:grid;place-items:center;padding:16px;font-family:Inter,system-ui,sans-serif}
      .cm-back[hidden]{display:none!important}
      .cm-card{width:min(100%,440px);background:#0f172a;color:#f8fafc;border:1px solid rgba(148,163,184,.3);border-radius:12px;padding:20px;box-shadow:0 24px 60px rgba(0,0,0,.55);max-height:92vh;overflow-y:auto}
      .cm-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}
      .cm-head h3{margin:0;font-size:18px}
      .cm-x{background:#1e293b;color:#fff;border:0;border-radius:6px;padding:5px 10px;cursor:pointer;font-weight:700}
      .cm-form{display:flex;flex-direction:column;gap:10px}
      .cm-form label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#cbd5e1;font-weight:600}
      .cm-form input,.cm-form select{height:38px;border-radius:7px;border:1px solid rgba(255,255,255,.16);background:#020617;color:#fff;padding:0 10px;font-size:13px}
      .cm-form input[type="file"]{height:auto;padding:8px 10px;border:1px dashed rgba(92,183,234,.45);border-radius:8px;background:rgba(15,23,42,.85);color:#cbd5e1;cursor:pointer;display:flex;align-items:center}
      .cm-form input[type="file"]::file-selector-button{margin-right:10px;padding:6px 12px;border:0;border-radius:6px;background:linear-gradient(135deg,#2563eb,#1d4ed8);color:#fff;font-weight:700;font-size:12px;cursor:pointer}
      .cm-form input[type="file"]::file-selector-button:hover{filter:brightness(1.12)}
      .cm-form input[type="file"]:hover{border-color:#22c55e}
      .cm-btn{height:39px;border:0;border-radius:7px;font-weight:800;cursor:pointer;color:#fff;font-size:13px}
      .cm-btn-green{background:#16a34a}.cm-btn-red{background:#dc2626}.cm-btn-blue{background:#2563eb}
      .cm-tabs{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:10px}
      .cm-tab{padding:8px;border-radius:7px;border:1px solid rgba(255,255,255,.16);background:#1e293b;color:#cbd5e1;font-weight:700;cursor:pointer}
      .cm-tab.active{background:#16a34a;color:#fff;border-color:#16a34a}
      .cm-qr-box{background:#020617;border:1px solid rgba(255,255,255,.12);border-radius:9px;padding:10px;text-align:center}
      .cm-qr-box img{width:155px;height:155px;object-fit:contain;background:#fff;border-radius:6px;padding:5px}
      .cm-qr-tabs{display:flex;flex-wrap:wrap;gap:4px;margin-bottom:6px}
      .cm-qr-t{padding:4px 8px;border-radius:5px;border:1px solid rgba(255,255,255,.16);background:#1e293b;color:#e2e8f0;font-size:11px;font-weight:700;cursor:pointer}
      .cm-qr-t.active{background:#16a34a;border-color:#16a34a}
      .cm-qrow{display:grid;grid-template-columns:repeat(5,1fr);gap:4px}
      .cm-qrow button{padding:5px;border-radius:5px;border:1px solid rgba(255,255,255,.15);background:#1e293b;color:#fff;font-size:11px;font-weight:700;cursor:pointer}
      .cm-hist{margin-top:12px;border-top:1px solid rgba(255,255,255,.12);padding-top:10px;display:flex;flex-direction:column;gap:5px;font-size:12px}
      .cm-hist-row{display:flex;justify-content:space-between;padding:6px 8px;background:#020617;border-radius:6px}
    `;
    document.head.appendChild(style);

    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="cm-back" id="coreAuthModal" hidden>
        <div class="cm-card">
          <div class="cm-head"><h3 id="caTitle">Sign In</h3><button class="cm-x" id="caClose">✕</button></div>
          <form class="cm-form" id="caForm">
            <label>Username <input id="caUser" required placeholder="Username" /></label>
            <label>Password <input id="caPass" type="password" required minlength="6" placeholder="Password" /></label>
            <button type="submit" class="cm-btn cm-btn-green" id="caSubmit">Sign In</button>
            <button type="button" class="cm-btn cm-btn-red" id="caDemo">Login With Demo ID →</button>
          </form>
        </div>
      </div>

      <div class="cm-back" id="coreWalletModal" hidden>
        <div class="cm-card">
          <div class="cm-head"><h3 id="cwTitle">Deposit Request</h3><button class="cm-x" id="cwClose">✕</button></div>
          <div class="cm-tabs">
            <button type="button" class="cm-tab active" id="cwTabDep">+ Deposit</button>
            <button type="button" class="cm-tab" id="cwTabWd">− Withdraw</button>
          </div>
          <form class="cm-form" id="cwForm">
            <div id="cwQrWrap">
              <div class="cm-qr-tabs" id="cwQrTabs"></div>
              <div class="cm-qr-box" id="cwQrBox"><span style="color:#94a3b8;font-size:12px">No QR uploaded by your admin yet.</span></div>
            </div>
            <label>Method <select id="cwMethod"><option value="UPI">UPI</option><option value="IMPS">IMPS / Bank</option><option value="USDT">USDT (TRC20)</option></select></label>
            <label>Amount (₹) <input id="cwAmount" type="number" min="100" step="100" value="1000" required /></label>
            <div class="cm-qrow">
              <button type="button" data-wq="500">500</button><button type="button" data-wq="1000">1K</button>
              <button type="button" data-wq="5000">5K</button><button type="button" data-wq="10000">10K</button><button type="button" data-wq="25000">25K</button>
            </div>
            <label id="cwSsLabel">Upload Payment Screenshot <input id="cwSsFile" type="file" accept="image/png,image/jpeg,image/webp" /></label>
            <label>UTR / Note <input id="cwRemark" placeholder="Optional reference note" /></label>
            <button type="submit" class="cm-btn cm-btn-green" id="cwSubmit">Submit Request</button>
          </form>
          <div class="cm-hist" id="cwHist"></div>
        </div>
      </div>

      <div class="cm-back" id="coreSlipModal" hidden>
        <div class="cm-card">
          <div class="cm-head"><h3>Place Bet (${esc(PANEL_NAME)})</h3><button class="cm-x" id="csClose">✕</button></div>
          <form class="cm-form" id="csForm">
            <div id="csInfo" style="padding:10px;border-radius:8px;background:#1e3a8a;font-size:13px;font-weight:700"></div>
            <label>Odds <input id="csOdds" readonly /></label>
            <label>Stake (₹) <input id="csStake" type="number" min="100" step="100" value="1000" /></label>
            <div style="display:flex;justify-content:space-between;font-size:12px;color:#cbd5e1">
              <span>Profit: <b id="csProfit" style="color:#4ade80">₹ 0.00</b></span>
              <span>Liability: <b id="csLiab" style="color:#fda4af">₹ 0.00</b></span>
            </div>
            <button type="submit" class="cm-btn cm-btn-blue">Confirm Order</button>
          </form>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    // Wire auth modal
    let authMode = "login";
    window.__openAuth = (mode) => {
      authMode = mode;
      document.getElementById("caTitle").textContent = mode === "signup" ? "Create Player Account" : `Sign In · ${PANEL_NAME}`;
      document.getElementById("caSubmit").textContent = mode === "signup" ? "Signup & Play" : "Sign In";
      document.getElementById("coreAuthModal").hidden = false;
    };
    document.getElementById("caClose").onclick = () => { document.getElementById("coreAuthModal").hidden = true; };
    document.getElementById("caDemo").onclick = async () => {
      try {
        const d = await api("/api/auth/demo", { method: "POST" });
        document.getElementById("coreAuthModal").hidden = true;
        updateAuthUI(d.user);
        connectStream();
        toast(`Signed in as ${d.user.username}!`);
      } catch (e) { toast(e.message, true); }
    };
    document.getElementById("caForm").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const ep = authMode === "signup" ? "/api/auth/register" : "/api/auth/login";
        const d = await api(ep, {
          method: "POST",
          body: JSON.stringify({ username: document.getElementById("caUser").value.trim(), password: document.getElementById("caPass").value })
        });
        document.getElementById("coreAuthModal").hidden = true;
        e.target.reset();
        updateAuthUI(d.user);
        connectStream();
        toast(`Welcome, ${d.user.username}!`);
      } catch (err) { toast(err.message, true); }
    };

    // Wire wallet modal
    const setWType = (t) => {
      state.wmType = t;
      document.getElementById("cwTitle").textContent = t === "DEPOSIT" ? "Deposit Request" : "Withdraw Request";
      document.getElementById("cwTabDep").classList.toggle("active", t === "DEPOSIT");
      document.getElementById("cwTabWd").classList.toggle("active", t === "WITHDRAW");
      document.getElementById("cwQrWrap").hidden = t !== "DEPOSIT";
      document.getElementById("cwSsLabel").hidden = t !== "DEPOSIT";
    };
    window.__openWallet = async (t = "DEPOSIT") => {
      if (!state.user) { window.__openAuth("login"); return toast("Please sign in first.", true); }
      setWType(t);
      document.getElementById("coreWalletModal").hidden = false;
      await refreshWalletConfig();
      const h = await api("/api/v1/wallet/requests").catch(() => ({ requests: [] }));
      document.getElementById("cwHist").innerHTML = (h.requests || []).slice(0, 5).map((r) =>
        `<div class="cm-hist-row"><span>${esc(r.type)} · ${esc(r.method)} · ${inr(r.amount)}</span><b>${esc(r.status)}</b></div>`
      ).join("") || `<span style="color:#94a3b8">No requests yet.</span>`;
    };
    document.getElementById("cwClose").onclick = () => { document.getElementById("coreWalletModal").hidden = true; };
    document.getElementById("cwTabDep").onclick = () => setWType("DEPOSIT");
    document.getElementById("cwTabWd").onclick = () => setWType("WITHDRAW");
    document.querySelectorAll("[data-wq]").forEach((b) => { b.onclick = () => { document.getElementById("cwAmount").value = b.dataset.wq; }; });
    document.getElementById("cwForm").onsubmit = async (e) => {
      e.preventDefault();
      try {
        const f = document.getElementById("cwSsFile")?.files?.[0];
        const screenshotData = state.wmType === "DEPOSIT" && f ? await readFileAsDataUrl(f) : "";
        const res = await api("/api/v1/wallet/request", {
          method: "POST",
          body: JSON.stringify({
            type: state.wmType,
            method: document.getElementById("cwMethod").value,
            amount: Number(document.getElementById("cwAmount").value),
            remark: document.getElementById("cwRemark").value.trim(),
            qrId: state.wmType === "DEPOSIT" ? state.selectedQrId : null,
            screenshotData
          })
        });
        toast(`${res.request.type} ${res.request.id} submitted!`);
        document.getElementById("coreWalletModal").hidden = true;
      } catch (err) { toast(err.message, true); }
    };

    // Wire slip modal
    const recalc = () => {
      if (!state.selection) return;
      const s = Number(document.getElementById("csStake").value) || 0;
      const o = state.selection.odds;
      document.getElementById("csProfit").textContent = inr(state.selection.side === "BACK" ? s * (o - 1) : s);
      document.getElementById("csLiab").textContent = inr(state.selection.side === "BACK" ? s : s * (o - 1));
    };
    document.getElementById("csStake").oninput = recalc;
    document.getElementById("csClose").onclick = () => { document.getElementById("coreSlipModal").hidden = true; };
    window.__openSlip = (mid, ev, runner, side, odds) => {
      if (!state.user) { window.__openAuth("login"); return toast("Sign in or click Demo ID to bet.", true); }
      state.selection = { mid, ev, runner, side, odds, key: uuid() };
      const info = document.getElementById("csInfo");
      info.style.background = side === "LAY" ? "#9f1239" : "#1e3a8a";
      info.textContent = `${side} · ${ev} · ${runner}`;
      document.getElementById("csOdds").value = odds.toFixed(2);
      recalc();
      document.getElementById("coreSlipModal").hidden = false;
    };
    document.getElementById("csForm").onsubmit = async (e) => {
      e.preventDefault();
      if (!state.selection) return;
      try {
        const res = await api("/api/v1/bets/place", {
          method: "POST",
          headers: { "Idempotency-Key": state.selection.key },
          body: JSON.stringify({
            marketId: state.selection.mid,
            selection: `${state.selection.ev} · ${state.selection.runner}`,
            side: state.selection.side,
            odds: state.selection.odds,
            stake: Number(document.getElementById("csStake").value)
          })
        });
        updateAuthUI(res.user);
        document.getElementById("coreSlipModal").hidden = true;
        toast(`Order ${res.bet.id} matched on ${PANEL_NAME}!`);
      } catch (err) { toast(err.message, true); }
    };
  }

  async function refreshWalletConfig() {
    try {
      state.walletConfig = await api("/api/v1/wallet/config");
      const tabs = document.getElementById("cwQrTabs");
      const box = document.getElementById("cwQrBox");
      if (!tabs || !box) return;
      const qrs = state.walletConfig.qrs || [];
      if (qrs.length === 0) {
        tabs.innerHTML = "";
        box.innerHTML = `<span style="color:#94a3b8;font-size:12px">Your admin has not uploaded a QR code yet.</span>`;
        state.selectedQrId = null;
        return;
      }
      if (!state.selectedQrId || !qrs.some((q) => q.id === state.selectedQrId)) state.selectedQrId = qrs[0].id;
      tabs.innerHTML = qrs.map((q) => `<button type="button" class="cm-qr-t ${q.id === state.selectedQrId ? "active" : ""}" data-qr="${q.id}">${esc(q.label)}</button>`).join("");
      tabs.querySelectorAll("[data-qr]").forEach((b) => { b.onclick = () => { state.selectedQrId = Number(b.dataset.qr); refreshWalletConfig(); }; });
      const cur = qrs.find((q) => q.id === state.selectedQrId);
      box.innerHTML = `<img src="${esc(cur.image_path)}" alt="${esc(cur.label)}" /><div style="font-size:12px;font-weight:700;margin-top:4px">${esc(cur.label)} ${cur.upi_id ? `· ${esc(cur.upi_id)}` : ""}</div>`;
    } catch (_) {}
  }

  function updateAuthUI(user) {
    state.user = user || null;
    document.querySelectorAll("[data-auth-out]").forEach((el) => { el.hidden = Boolean(user); });
    document.querySelectorAll("[data-auth-in]").forEach((el) => { el.hidden = !user; });
    if (user) {
      const isAdmin = ["Super Admin", "Super Master", "Master", "Agent"].includes(user.role);
      document.querySelectorAll("[data-admin-only]").forEach((el) => { el.hidden = !isAdmin; });
      document.querySelectorAll("[data-bal]").forEach((el) => { el.textContent = inr(user.balance); });
      document.querySelectorAll("[data-exp]").forEach((el) => { el.textContent = inr(user.exposure); });
      document.querySelectorAll("[data-uname]").forEach((el) => { el.textContent = user.username; });
      refreshWalletConfig();
    } else {
      document.querySelectorAll("[data-admin-only]").forEach((el) => { el.hidden = true; });
    }
  }

  function renderMarkets(containerId, filter = state.filter) {
    const el = document.getElementById(containerId);
    if (!el) return;
    const rows = state.events.filter((e) => {
      if (filter === "inplay") return e.status === "LIVE";
      if (["cricket", "football", "tennis"].includes(filter)) return e.sport === filter;
      return true;
    });
    el.innerHTML = rows.map((ev) => {
      const r1 = ev.runners?.[0];
      const r2 = ev.runners?.[1];
      const b1 = r1?.[2]?.[2]?.[0] ?? 1.9;
      const l1 = r1?.[3]?.[0]?.[0] ?? 1.92;
      const b2 = r2?.[2]?.[2]?.[0] ?? 1.95;
      const l2 = r2?.[3]?.[0]?.[0] ?? 1.98;
      const isLive = ev.status === "LIVE";
      return `
        <tr>
          <td class="col-game">
            <div class="game-line">
              <span class="g-dot ${isLive ? "live" : ""}"></span>
              <div>
                <strong>${esc(ev.event)}</strong>
                <small>${esc(ev.sport.toUpperCase())} · ${esc(ev.meta)}</small>
              </div>
            </div>
          </td>
          <td class="col-tags">
            <span class="tag-pill">F</span><span class="tag-pill bm">BM</span><span class="tag-pill tv">LIVE</span>
          </td>
          <td><button class="odd b" data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r1?.[0] || "1")}" data-side="BACK" data-odd="${b1.toFixed(2)}">${b1.toFixed(2)}</button></td>
          <td><button class="odd l" data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r1?.[0] || "1")}" data-side="LAY" data-odd="${l1.toFixed(2)}">${l1.toFixed(2)}</button></td>
          <td><button class="odd b muted-o" disabled>-</button></td>
          <td><button class="odd l muted-o" disabled>-</button></td>
          <td><button class="odd b" data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r2?.[0] || "2")}" data-side="BACK" data-odd="${b2.toFixed(2)}">${b2.toFixed(2)}</button></td>
          <td><button class="odd l" data-mid="${esc(ev.market_id)}" data-ev="${esc(ev.event)}" data-run="${esc(r2?.[0] || "2")}" data-side="LAY" data-odd="${l2.toFixed(2)}">${l2.toFixed(2)}</button></td>
        </tr>
      `;
    }).join("") || `<tr><td colspan="8" style="padding:18px;text-align:center;color:#64748b">No markets found in this category.</td></tr>`;

    el.querySelectorAll(".odd:not(:disabled)").forEach((b) => {
      b.onclick = () => window.__openSlip(b.dataset.mid, b.dataset.ev, b.dataset.run, b.dataset.side, parseFloat(b.dataset.odd));
    });

    // Optional highlight ticker strip (Gold365)
    const strip = document.getElementById("highlightStrip");
    if (strip) {
      strip.innerHTML = state.events.slice(0, 5).map((e) => `
        <button type="button" class="hl-card" data-hl="${esc(e.market_id)}">
          <strong>${esc(e.event)}</strong>
          <span>${esc(e.sport.toUpperCase())} · ${esc(e.status)}</span>
        </button>
      `).join("");
    }
  }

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
          renderMarkets("marketsBody");
        }
      } catch (_) {}
    });
  }

  // Bind global controls
  document.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-action]");
    if (!t) return;
    const act = t.dataset.action;
    if (act === "login") window.__openAuth("login");
    if (act === "signup") window.__openAuth("signup");
    if (act === "deposit") window.__openWallet("DEPOSIT");
    if (act === "withdraw") window.__openWallet("WITHDRAW");
    if (act === "logout") {
      try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
      if (state.es) state.es.close();
      updateAuthUI(null);
      toast("Signed out.");
    }
    if (act === "whatsapp") {
      if (state.user) await refreshWalletConfig();
      const num = (state.walletConfig.whatsapp_number || "").replace(/[^\d]/g, "");
      if (!num) return toast("Your admin has not added a WhatsApp support number yet.", true);
      window.open(`https://wa.me/${num}?text=${encodeURIComponent("i need suport")}`, "_blank", "noopener,noreferrer");
    }
    if (act === "filter") {
      state.filter = t.dataset.filter || "all";
      document.querySelectorAll("[data-action='filter']").forEach((b) => b.classList.toggle("active", b.dataset.filter === state.filter));
      renderMarkets("marketsBody");
    }
  });

  // Boot
  (async function boot() {
    injectModals();
    try {
      const [b, ev] = await Promise.all([api("/api/v1/bootstrap"), api("/api/v1/events")]);
      state.events = ev.events;
      updateAuthUI(b.user);
      renderMarkets("marketsBody", "all");
      if (b.user) connectStream();
    } catch (err) { toast(err.message, true); }
  })();
})();
