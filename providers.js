"use strict";

const crypto = require("node:crypto");

/**
 * Pluggable Provider Adapter Layer
 * ------------------------------------------------------------
 * - THE_ODDS_API_KEY      -> Live/upcoming sports odds (The Odds API v4)
 * - CRICKET_API_KEY       -> Live cricket scorecards (CricketData.org / CricAPI v1)
 * - CRICKET_PROVIDER      -> Defaults to "cricketdata" when CRICKET_API_KEY is set
 * - CASINO_AGGREGATOR_URL -> Commercial Seamless Wallet aggregator launch endpoint
 * - CASINO_HMAC_SECRET    -> HMAC-SHA256 secret for Seamless Wallet webhooks
 *
 * Quota-safe polling intervals (customizable via env):
 * - ODDS_POLL_MS          -> Default 180000 (3 min)
 * - CRICKET_POLL_MS       -> Default 120000 (2 min)
 */

const feedHealth = {
  odds: { lastSync: null, count: 0, remaining: null, error: null },
  cricket: { lastSync: null, count: 0, error: null }
};

function getProviderStatus() {
  const hasOdds = Boolean(process.env.THE_ODDS_API_KEY);
  const hasCricket = Boolean(process.env.CRICKET_API_KEY);
  const hasCasino = Boolean(process.env.CASINO_AGGREGATOR_URL);
  return {
    odds: {
      mode: hasOdds ? "LIVE" : "SIMULATOR",
      provider: hasOdds ? "The Odds API v4" : "Built-in Demo Simulator",
      envKey: "THE_ODDS_API_KEY",
      lastSync: feedHealth.odds.lastSync,
      eventCount: feedHealth.odds.count,
      requestsRemaining: feedHealth.odds.remaining,
      error: feedHealth.odds.error
    },
    cricketScore: {
      mode: hasCricket ? "LIVE" : "SIMULATOR",
      provider: hasCricket ? (process.env.CRICKET_PROVIDER || "cricketdata") : "Built-in Ball-by-Ball Simulator",
      envKey: "CRICKET_API_KEY",
      lastSync: feedHealth.cricket.lastSync,
      matchCount: feedHealth.cricket.count,
      error: feedHealth.cricket.error
    },
    casino: {
      mode: hasCasino ? "LIVE" : "SIMULATOR",
      provider: hasCasino ? "Seamless Aggregator" : "Built-in Provably-Fair Mini-Games",
      envKey: "CASINO_AGGREGATOR_URL / CASINO_HMAC_SECRET"
    }
  };
}

function verifyHmacSignature(rawBody, signatureHeader) {
  const secret = process.env.CASINO_HMAC_SECRET || "apexexch-dev-hmac-secret";
  if (!signatureHeader) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(String(signatureHeader).replace(/^sha256=/i, ""), "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ============================================================
// Sport Key Normalizer for The Odds API
// ============================================================
function normalizeSportKey(sportKey = "") {
  const k = String(sportKey).toLowerCase();
  if (k.includes("cricket")) return "cricket";
  if (k.includes("tennis")) return "tennis";
  if (k.includes("soccer") || k.includes("football")) return "football";
  return "football";
}

function slugId(prefix, raw) {
  return `${prefix}_${crypto.createHash("sha1").update(String(raw)).digest("hex").slice(0, 10)}`;
}

// ============================================================
// Live Adapter 1: The Odds API v4
// ============================================================
async function syncTheOddsApi(db) {
  const apiKey = process.env.THE_ODDS_API_KEY;
  if (!apiKey) return [];

  const url = `https://api.the-odds-api.com/v4/sports/upcoming/odds?regions=uk,eu&markets=h2h&oddsFormat=decimal&apiKey=${encodeURIComponent(apiKey)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const remaining = res.headers.get("x-requests-remaining");
    if (remaining !== null) feedHealth.odds.remaining = Number(remaining);

    if (!res.ok) {
      feedHealth.odds.error = `HTTP ${res.status}`;
      console.warn(`[OddsAPI] Sync returned HTTP ${res.status}`);
      return [];
    }

    const events = await res.json();
    if (!Array.isArray(events)) return [];

    const upsert = db.prepare(`
      INSERT INTO markets (id, sport, event, meta, status, r1, r2, b1, l1, b2, l2, vol, ball_running, bet_delay_ms, min_bet, max_bet)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 3000, 100, 100000)
      ON CONFLICT(id) DO UPDATE SET
        b1 = excluded.b1,
        l1 = excluded.l1,
        b2 = excluded.b2,
        l2 = excluded.l2,
        status = CASE WHEN markets.status = 'SUSPENDED' THEN 'SUSPENDED' ELSE excluded.status END,
        meta = excluded.meta
    `);

    const syncedRows = [];
    for (const ev of events.slice(0, 12)) {
      const bookmaker = ev.bookmakers?.[0];
      const h2h = bookmaker?.markets?.find((m) => m.key === "h2h");
      const outcomes = h2h?.outcomes || [];
      if (outcomes.length < 2) continue;

      const r1 = String(outcomes[0].name || ev.home_team || "Team A");
      const r2 = String(outcomes[1].name || ev.away_team || "Team B");
      const b1 = Number(Math.max(1.05, Number(outcomes[0].price) || 1.9).toFixed(2));
      const b2 = Number(Math.max(1.05, Number(outcomes[1].price) || 1.9).toFixed(2));
      const spread1 = b1 < 2 ? 0.02 : 0.04;
      const spread2 = b2 < 2 ? 0.02 : 0.04;
      const l1 = Number((b1 + spread1).toFixed(2));
      const l2 = Number((b2 + spread2).toFixed(2));
      const id = slugId("odds", ev.id || `${ev.home_team}_${ev.away_team}`);
      const sport = normalizeSportKey(ev.sport_key);
      const commence = ev.commence_time ? new Date(ev.commence_time).getTime() : Date.now() + 3600000;
      const isLive = commence <= Date.now();
      const title = `${ev.home_team || r1} vs ${ev.away_team || r2}`;
      const meta = `${ev.sport_title || sport.toUpperCase()} · ${bookmaker?.title || "Live Feed"}`;

      upsert.run(id, sport, title, meta, isLive ? "LIVE" : "SOON", r1, r2, b1, l1, b2, l2, isLive ? "Live" : "Pre");
      const row = db.prepare("SELECT * FROM markets WHERE id = ?").get(id);
      if (row) syncedRows.push(simulator.formatMarketPayload(row));
    }

    feedHealth.odds.lastSync = new Date().toISOString();
    feedHealth.odds.count = syncedRows.length;
    feedHealth.odds.error = null;
    console.log(`[OddsAPI] Synced ${syncedRows.length} live markets (quota remaining: ${feedHealth.odds.remaining ?? "n/a"})`);
    return syncedRows;
  } catch (err) {
    feedHealth.odds.error = err.message;
    console.warn(`[OddsAPI] Sync skipped: ${err.message}`);
    return [];
  }
}

// ============================================================
// Live Adapter 2: CricketData.org (CricAPI v1)
// ============================================================
async function syncCricketData(db) {
  const apiKey = process.env.CRICKET_API_KEY;
  if (!apiKey) return [];

  const url = `https://api.cricapi.com/v1/currentMatches?apikey=${encodeURIComponent(apiKey)}&offset=0`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) {
      feedHealth.cricket.error = `HTTP ${res.status}`;
      console.warn(`[CricketData] Sync returned HTTP ${res.status}`);
      return [];
    }

    const json = await res.json();
    if (json.status !== "success" || !Array.isArray(json.data)) {
      feedHealth.cricket.error = json.reason || "Invalid API response";
      console.warn(`[CricketData] ${feedHealth.cricket.error}`);
      return [];
    }

    const scUpdates = [];
    const upsertMarket = db.prepare(`
      INSERT INTO markets (id, sport, event, meta, status, r1, r2, b1, l1, b2, l2, vol, ball_running, bet_delay_ms, min_bet, max_bet)
      VALUES (?, 'cricket', ?, ?, ?, ?, ?, 1.92, 1.95, 1.98, 2.02, 'Cricket', 0, 3000, 100, 100000)
      ON CONFLICT(id) DO UPDATE SET
        event = excluded.event,
        meta = excluded.meta,
        status = CASE WHEN markets.status = 'SUSPENDED' THEN 'SUSPENDED' ELSE excluded.status END
    `);

    const relevant = json.data
      .filter((m) => Array.isArray(m.teams) && m.teams.length >= 2)
      .slice(0, 6);

    for (const m of relevant) {
      const id = slugId("cric", m.id || m.name);
      const t1 = m.teams[0] || "Team 1";
      const t2 = m.teams[1] || "Team 2";
      const short1 = m.teamInfo?.[0]?.shortname || t1.slice(0, 3).toUpperCase();
      const short2 = m.teamInfo?.[1]?.shortname || t2.slice(0, 3).toUpperCase();
      const scoreObj = Array.isArray(m.score) && m.score.length > 0 ? m.score[m.score.length - 1] : null;
      const runs = scoreObj?.r ?? 0;
      const wickets = scoreObj?.w ?? 0;
      const oversStr = scoreObj?.o !== undefined ? String(scoreObj.o) : "0.0";
      const oversFloat = Math.max(0.16, parseFloat(oversStr) || 0.16);
      const isLive = m.matchStarted && !m.matchEnded;

      upsertMarket.run(
        id,
        `${t1} vs ${t2}`,
        `${(m.matchType || "CRICKET").toUpperCase()} · ${m.status || "Live"}`,
        isLive ? "LIVE" : "SOON",
        t1,
        t2
      );

      const scorecard = {
        eventId: id,
        title: `${t1} vs ${t2}`,
        competition: m.status || `${(m.matchType || "Cricket").toUpperCase()} · CricketData Live`,
        status: isLive ? "LIVE" : "UPCOMING",
        battingTeam: short1,
        bowlingTeam: short2,
        runs,
        wickets,
        overs: oversStr,
        crr: scoreObj ? (runs / oversFloat).toFixed(2) : "0.00",
        rrr: "—",
        runsNeeded: 0,
        ballsLeft: 0,
        striker: { name: short1, runs, balls: 0 },
        nonStriker: { name: short2, runs: 0, balls: 0 },
        bowler: { name: m.venue ? m.venue.split(",")[0] : "Live Feed", figures: `${(m.matchType || "").toUpperCase()}` },
        lastBalls: []
      };

      simulator.scorecards[id] = scorecard;
      scUpdates.push(scorecard);
    }

    feedHealth.cricket.lastSync = new Date().toISOString();
    feedHealth.cricket.count = scUpdates.length;
    feedHealth.cricket.error = null;
    console.log(`[CricketData] Synced ${scUpdates.length} live cricket matches`);
    return scUpdates;
  } catch (err) {
    feedHealth.cricket.error = err.message;
    console.warn(`[CricketData] Sync skipped: ${err.message}`);
    return [];
  }
}

// ============================================================
// Built-In Demo / Live Feed Simulator
// ============================================================
class DemoFeedSimulator {
  constructor() {
    this.version = 1;
    this.scorecards = {
      m1: {
        eventId: "m1",
        title: "India vs Australia",
        competition: "T20 International Series",
        status: "LIVE",
        battingTeam: "IND",
        bowlingTeam: "AUS",
        runs: 158,
        wickets: 4,
        oversBalls: 16 * 6 + 3,
        target: 194,
        striker: { name: "S. Yadav", runs: 54, balls: 29 },
        nonStriker: { name: "H. Pandya", runs: 22, balls: 13 },
        bowler: { name: "P. Cummins", figures: "2/31 (3.3)" },
        lastBalls: ["1", "4", "0", "6", "1", "2"]
      },
      m2: {
        eventId: "m2",
        title: "Mumbai vs Chennai",
        competition: "Premier T20 League",
        status: "LIVE",
        battingTeam: "MUM",
        bowlingTeam: "CHN",
        runs: 112,
        wickets: 2,
        oversBalls: 12 * 6 + 1,
        target: 181,
        striker: { name: "R. Sharma", runs: 48, balls: 31 },
        nonStriker: { name: "T. Varma", runs: 26, balls: 18 },
        bowler: { name: "R. Jadeja", figures: "1/22 (2.1)" },
        lastBalls: ["1", "0", "4", "1", "1", "0"]
      }
    };

    this.fancyMarkets = {
      m1: [
        { selection_id: "f1_1", name: "20 Overs Run IND", min_bet: 100, max_bet: 50000, bet_delay: 3000, bet_allow: true, back_rate: 100, back_price: 192, lay_rate: 100, lay_price: 190, ball_running: false, suspended: false, status: "OPEN" },
        { selection_id: "f1_2", name: "S. Yadav Runs", min_bet: 100, max_bet: 25000, bet_delay: 3000, bet_allow: true, back_rate: 100, back_price: 68, lay_rate: 100, lay_price: 66, ball_running: false, suspended: false, status: "OPEN" },
        { selection_id: "f1_3", name: "17th Over Runs", min_bet: 100, max_bet: 20000, bet_delay: 2000, bet_allow: true, back_rate: 95, back_price: 9, lay_rate: 105, lay_price: 8, ball_running: false, suspended: false, status: "OPEN" }
      ],
      m2: [
        { selection_id: "f2_1", name: "15 Overs Run MUM", min_bet: 100, max_bet: 50000, bet_delay: 3000, bet_allow: true, back_rate: 100, back_price: 138, lay_rate: 100, lay_price: 136, ball_running: false, suspended: false, status: "OPEN" },
        { selection_id: "f2_2", name: "Fall of 3rd Wkt MUM", min_bet: 100, max_bet: 25000, bet_delay: 3000, bet_allow: true, back_rate: 100, back_price: 129, lay_rate: 100, lay_price: 127, ball_running: false, suspended: false, status: "OPEN" }
      ]
    };
  }

  formatOvers(balls) {
    return `${Math.floor(balls / 6)}.${balls % 6}`;
  }

  getScorecard(eventId) {
    const sc = this.scorecards[eventId];
    if (!sc) return null;
    // Live CricketData scorecards are already formatted
    if (typeof sc.overs === "string" && sc.oversBalls === undefined) {
      return sc;
    }
    const oversFloat = Math.max(0.16, Math.floor(sc.oversBalls / 6) + (sc.oversBalls % 6) / 6);
    const ballsLeft = Math.max(1, 120 - sc.oversBalls);
    const runsNeeded = Math.max(0, sc.target - sc.runs);
    return {
      ...sc,
      overs: this.formatOvers(sc.oversBalls),
      crr: (sc.runs / oversFloat).toFixed(2),
      rrr: ((runsNeeded / ballsLeft) * 6).toFixed(2),
      runsNeeded,
      ballsLeft
    };
  }

  buildDepth(price, sizeBase, isBack) {
    const step = price < 2 ? 0.01 : price < 3 ? 0.02 : 0.05;
    const sign = isBack ? -1 : 1;
    const lvl1 = [Number(price.toFixed(2)), sizeBase];
    const lvl2 = [Number(Math.max(1.01, price + sign * step).toFixed(2)), Math.round(sizeBase * 0.72)];
    const lvl3 = [Number(Math.max(1.01, price + sign * step * 2).toFixed(2)), Math.round(sizeBase * 0.45)];
    return isBack ? [lvl3, lvl2, lvl1] : [lvl1, lvl2, lvl3];
  }

  formatMarketPayload(marketRow) {
    const size1 = Math.round(18000 + Math.random() * 45000);
    const size2 = Math.round(14000 + Math.random() * 38000);
    return {
      market_id: marketRow.id,
      event: marketRow.event,
      meta: marketRow.meta,
      sport: marketRow.sport,
      status: marketRow.status,
      ball_running: Boolean(marketRow.ball_running),
      bet_delay_ms: marketRow.bet_delay_ms || 3000,
      min_bet: marketRow.min_bet || 100,
      max_bet: marketRow.max_bet || 100000,
      vol: marketRow.vol,
      version: this.version,
      updated_at: Date.now(),
      runners: [
        [marketRow.r1, "ACTIVE", this.buildDepth(marketRow.b1, size1, true), this.buildDepth(marketRow.l1, size1, false)],
        [marketRow.r2, "ACTIVE", this.buildDepth(marketRow.b2, size2, true), this.buildDepth(marketRow.l2, size2, false)]
      ],
      bookmaker: [
        { name: marketRow.r1, back: Math.max(1, Math.round((marketRow.b1 - 1) * 100)), lay: Math.max(2, Math.round((marketRow.l1 - 1) * 100)) },
        { name: marketRow.r2, back: Math.max(1, Math.round((marketRow.b2 - 1) * 100)), lay: Math.max(2, Math.round((marketRow.l2 - 1) * 100)) }
      ],
      fancy: this.fancyMarkets[marketRow.id] || []
    };
  }

  tick(db) {
    this.version += 1;
    const markets = db.prepare("SELECT * FROM markets WHERE (status = 'OPEN' OR status = 'LIVE') AND id NOT LIKE 'odds_%'").all();
    const updatedMarkets = [];

    if (markets.length > 0) {
      const pick = markets[Math.floor(Math.random() * markets.length)];
      const delta = (Math.random() > 0.5 ? 1 : -1) * (pick.b1 < 2 ? 0.01 : 0.02);
      const nextB1 = Number(Math.max(1.12, Math.min(5.2, pick.b1 + delta)).toFixed(2));
      const spread = nextB1 < 2 ? 0.02 : 0.04;
      const nextL1 = Number((nextB1 + spread).toFixed(2));
      const invB2 = Math.max(1.15, Math.min(6.5, 1 / Math.max(0.15, 1 - 1 / nextB1)));
      const nextB2 = Number(invB2.toFixed(2));
      const nextL2 = Number((nextB2 + spread).toFixed(2));

      db.prepare("UPDATE markets SET b1 = ?, l1 = ?, b2 = ?, l2 = ? WHERE id = ?").run(
        nextB1, nextL1, nextB2, nextL2, pick.id
      );
      updatedMarkets.push(
        this.formatMarketPayload({ ...pick, b1: nextB1, l1: nextL1, b2: nextB2, l2: nextL2 })
      );
    }

    // Advance built-in simulator scorecards (m1, m2) only
    const scUpdates = [];
    if (Math.random() > 0.55) {
      const simIds = ["m1", "m2"].filter((id) => this.scorecards[id]?.oversBalls !== undefined);
      if (simIds.length > 0) {
        const scId = simIds[Math.floor(Math.random() * simIds.length)];
        const sc = this.scorecards[scId];
        const outcomes = ["0", "1", "1", "2", "4", "1", "0", "6", "W", "1"];
        const ball = outcomes[Math.floor(Math.random() * outcomes.length)];
        sc.oversBalls += 1;
        if (ball === "W") {
          sc.wickets = Math.min(9, sc.wickets + 1);
        } else {
          const runs = Number(ball);
          sc.runs += runs;
          sc.striker.runs += runs;
          sc.striker.balls += 1;
        }
        sc.lastBalls = [...sc.lastBalls.slice(-5), ball];
        if (sc.oversBalls >= 120 || sc.runs >= sc.target) {
          sc.oversBalls = 60;
          sc.runs = 84;
          sc.wickets = 2;
          sc.lastBalls = ["1", "4", "0", "2", "1", "0"];
        }
        scUpdates.push(this.getScorecard(scId));

        const fl = this.fancyMarkets[scId];
        if (fl && fl[0]) {
          const shift = ball === "6" ? 2 : ball === "4" ? 1 : ball === "W" ? -3 : 0;
          fl[0].lay_price = Math.max(120, fl[0].lay_price + shift);
          fl[0].back_price = fl[0].lay_price + 2;
        }
      }
    }

    return { version: this.version, updatedMarkets, scUpdates };
  }
}

const simulator = new DemoFeedSimulator();

const CASINO_GAMES = [
  { id: "apex-crash", name: "Apex Crash", category: "crash", provider: "Apex Originals", rtp: "97.0%", playable: true, badge: "PLAY NOW", accent: "#10b981", glyph: "🚀" },
  { id: "apex-dice", name: "Apex Dice", category: "crash", provider: "Apex Originals", rtp: "98.0%", playable: true, badge: "PLAY NOW", accent: "#38bdf8", glyph: "🎲" },
  { id: "coin-flip", name: "Coin Flip", category: "crash", provider: "Apex Originals", rtp: "98.0%", playable: true, badge: "PLAY NOW", accent: "#f59e0b", glyph: "🪙" },
  { id: "color-wheel", name: "Color Spin", category: "table", provider: "Apex Originals", rtp: "97.2%", playable: true, badge: "PLAY NOW", accent: "#ef4444", glyph: "🎡" },
  { id: "mines-turbo", name: "Mines Turbo", category: "crash", provider: "Apex Originals", rtp: "97.5%", playable: true, badge: "PLAY NOW", accent: "#8b5cf6", glyph: "💎" },
  { id: "teen-patti-live", name: "Teen Patti 20-20", category: "live", provider: "Live Studio", rtp: "96.8%", playable: false, badge: "API READY", accent: "#f59e0b", glyph: "🃏" },
  { id: "andar-bahar-hd", name: "Andar Bahar Pro", category: "live", provider: "Live Studio", rtp: "97.1%", playable: false, badge: "API READY", accent: "#f43f5e", glyph: "♠️" },
  { id: "dragon-tiger", name: "Dragon Tiger Speed", category: "live", provider: "Live Studio", rtp: "96.9%", playable: false, badge: "API READY", accent: "#fb923c", glyph: "🐉" },
  { id: "lucky-7", name: "Lucky 7 - B", category: "live", provider: "Live Studio", rtp: "96.5%", playable: false, badge: "API READY", accent: "#06b6d4", glyph: "7️⃣" },
  { id: "lightning-roulette", name: "Lightning Roulette", category: "table", provider: "Live Studio", rtp: "97.3%", playable: false, badge: "API READY", accent: "#a855f7", glyph: "🎯" },
  { id: "vip-blackjack", name: "VIP Blackjack", category: "table", provider: "Live Studio", rtp: "99.2%", playable: false, badge: "API READY", accent: "#14b8a6", glyph: "🂡" },
  { id: "speed-baccarat", name: "Speed Baccarat", category: "table", provider: "Live Studio", rtp: "98.9%", playable: false, badge: "API READY", accent: "#60a5fa", glyph: "👑" },
  { id: "poker-holdem", name: "Casino Hold'em", category: "table", provider: "Live Studio", rtp: "97.8%", playable: false, badge: "API READY", accent: "#ec4899", glyph: "♥️" },
  { id: "jili-fortune", name: "Fortune Gems", category: "slots", provider: "Slot Lobby", rtp: "97.0%", playable: false, badge: "API READY", accent: "#eab308", glyph: "💰" },
  { id: "super-sicbo", name: "Super Sic Bo", category: "slots", provider: "Slot Lobby", rtp: "97.2%", playable: false, badge: "API READY", accent: "#f97316", glyph: "🎰" },
  { id: "cricket-war", name: "Cricket War", category: "live", provider: "Sports Casino", rtp: "96.9%", playable: false, badge: "API READY", accent: "#22c55e", glyph: "🏏" }
];

module.exports = {
  simulator,
  CASINO_GAMES,
  getProviderStatus,
  verifyHmacSignature,
  syncTheOddsApi,
  syncCricketData
};
