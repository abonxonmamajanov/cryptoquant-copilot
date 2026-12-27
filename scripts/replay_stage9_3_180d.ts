import fs from "fs";
import path from "path";
import axios from "axios";
import {
  PRECISION_80_CONFIG,
  PRECISION_BREAKOUT_CONFIG,
  recomputeLevelsForMode,
  runTechnicianAgent
} from "../src/agents/technician.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import { isDailyRolloverQuietWindow } from "../src/services/pipeline.service";
import { setCalendarEventsForTest, setNewsShieldOverrideForTest } from "../src/services/newsShield.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import type { ScoutCandidate } from "../src/agents/scout.agent";
import type { MacroFlowResult } from "../src/agents/macroFlow.agent";
import type { MexcKline } from "../src/services/mexcClient.service";

// =============================================================================
// STAGE 9.3 LIVE-CODE 180-DAY WALK-FORWARD REPLAY (EXACT PRODUCTION AGENTS)
// Compares Stage 9.2 Baseline vs Stage 9.3 Spot Smart Flow Guard on REAL
// Binance Vision Spot takerBuyQuoteAssetVolume (30 liquid coins x 180 days,
// 0.25% round-trip friction, SL-first intrabar fills, zero lookahead).
// =============================================================================

// [openTime, open, high, low, close, quoteVol, closeTime, takerBuyQuoteVol]
type FlowBar = [number, number, number, number, number, number, number, number];

const FRICTION_PCT = 0.25;
const START_BAL = 1000;
const SIZE_USD = 100;

const ETH_BETA = new Set([
  "ARBUSDT", "OPUSDT", "STRKUSDT", "ENAUSDT", "LDOUSDT", "PEPEUSDT", "AAVEUSDT",
  "UNIUSDT", "ENSUSDT", "PENDLEUSDT", "EIGENUSDT", "ETHFIUSDT", "LINKUSDT", "CRVUSDT", "ETCUSDT", "SHIBUSDT"
]);

const REPLAY_COINS = [
  "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "AVAXUSDT", "LINKUSDT", "SUIUSDT",
  "PEPEUSDT", "AAVEUSDT", "UNIUSDT", "NEARUSDT", "APTUSDT", "ARBUSDT", "OPUSDT", "ENAUSDT", "LDOUSDT", "LTCUSDT",
  "DOTUSDT", "TRXUSDT", "BCHUSDT", "FILUSDT", "INJUSDT", "TIAUSDT", "WIFUSDT", "STXUSDT", "RENDERUSDT", "FETUSDT"
];

const CACHE_CANDIDATES = [
  path.resolve(
    "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/91020bee-18dc-45e0-bf2c-74ce37fdbd6b/scratch/cache_stage9_3_15m_flow.json"
  ),
  path.resolve(__dirname, "../data/cache_stage9_3_15m_flow.json")
];

async function fetchIntervalHistory(symbol: string, interval: "15m" | "1h" | "4h", days: number): Promise<FlowBar[]> {
  const stepMs = interval === "15m" ? 15 * 60_000 : interval === "1h" ? 60 * 60_000 : 4 * 60 * 60_000;
  const endMs = Date.now();
  let cursor = endMs - days * 24 * 60 * 60_000;
  const out: FlowBar[] = [];
  while (cursor < endMs - stepMs) {
    const res = await axios.get<unknown[][]>("https://data-api.binance.vision/api/v3/klines", {
      params: { symbol, interval, startTime: cursor, limit: 1000 },
      timeout: 12_000,
      httpsAgent: resilientHttpsAgent
    });
    const rows = Array.isArray(res.data) ? res.data : [];
    if (rows.length === 0) break;
    for (const r of rows) {
      out.push([
        Number(r[0]),
        Number(r[1]),
        Number(r[2]),
        Number(r[3]),
        Number(r[4]),
        Number(r[7]),
        Number(r[6]),
        Number(r[10])
      ]);
    }
    const lastOpen = Number(rows[rows.length - 1][0]);
    if (lastOpen <= cursor) break;
    cursor = lastOpen + stepMs;
    if (rows.length < 1000) break;
  }
  return out;
}

async function loadOrFetchDataset(): Promise<{
  coins: Array<{ symbol: string; k15m: FlowBar[]; k1h: FlowBar[]; k4h: FlowBar[] }>;
}> {
  for (const p of CACHE_CANDIDATES) {
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, "utf-8"));
    }
  }
  console.log("Local cache not found — downloading 190d real Binance Vision Spot takerBuyQuoteVol dataset...");
  const coins: Array<{ symbol: string; k15m: FlowBar[]; k1h: FlowBar[]; k4h: FlowBar[] }> = [];
  for (const symbol of REPLAY_COINS) {
    const [k15m, k1h, k4h] = await Promise.all([
      fetchIntervalHistory(symbol, "15m", 190),
      fetchIntervalHistory(symbol, "1h", 200),
      fetchIntervalHistory(symbol, "4h", 220)
    ]);
    if (k15m.length > 5000 && k1h.length > 1000 && k4h.length > 400) {
      coins.push({ symbol, k15m, k1h, k4h });
    }
  }
  return { coins };
}

function calcEma(vals: Float64Array, period: number): Float64Array {
  const n = vals.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const k = 2 / (period + 1);
  let e = vals[0];
  out[0] = e;
  for (let i = 1; i < n; i++) {
    e = vals[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

function calcAdx(high: Float64Array, low: Float64Array, close: Float64Array, period = 14): Float64Array {
  const n = close.length;
  const out = new Float64Array(n).fill(25);
  if (n < period * 2) return out;
  const tr = new Float64Array(n);
  const pdm = new Float64Array(n);
  const mdm = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const up = high[i] - high[i - 1];
    const dn = low[i - 1] - low[i];
    pdm[i] = up > dn && up > 0 ? up : 0;
    mdm[i] = dn > up && dn > 0 ? dn : 0;
    tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  }
  let sTr = 0, sP = 0, sM = 0;
  for (let i = 1; i <= period; i++) {
    sTr += tr[i];
    sP += pdm[i];
    sM += mdm[i];
  }
  const dx = new Float64Array(n);
  for (let i = period; i < n; i++) {
    if (i > period) {
      sTr = sTr - sTr / period + tr[i];
      sP = sP - sP / period + pdm[i];
      sM = sM - sM / period + mdm[i];
    }
    const pdi = sTr > 0 ? (100 * sP) / sTr : 0;
    const mdi = sTr > 0 ? (100 * sM) / sTr : 0;
    dx[i] = pdi + mdi > 0 ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
  }
  const first = period * 2 - 1;
  let sum = 0;
  for (let i = period; i <= first; i++) sum += dx[i];
  let adx = sum / period;
  out[first] = adx;
  for (let i = first + 1; i < n; i++) {
    adx = (adx * (period - 1) + dx[i]) / period;
    out[i] = adx;
  }
  return out;
}

function toRegime(v: number): "BULLISH" | "BEARISH" | "NEUTRAL" {
  return v === 1 ? "BULLISH" : v === -1 ? "BEARISH" : "NEUTRAL";
}

interface SimMetrics {
  n: number;
  wr: number;
  pf: number;
  net: number;
  maxDd: number;
}

async function main() {
  console.log("=== Stage 9.3 Live-Code 180-Day Replay (Stage 9.2 Baseline vs Stage 9.3 Spot Smart Flow Guard) ===");
  setNewsShieldOverrideForTest(null);
  setCalendarEventsForTest([]);

  const raw15 = await loadOrFetchDataset();
  const btcR = raw15.coins.find((c) => c.symbol === "BTCUSDT")!;
  const ethR = raw15.coins.find((c) => c.symbol === "ETHUSDT")!;
  const T15 = btcR.k15m.length;
  const start15 = Math.max(210, T15 - 180 * 96);
  const mid15 = start15 + 90 * 96;

  const btcCT = new Float64Array(T15);
  const btcChg1h = new Float64Array(T15);
  const ethChg1h = new Float64Array(T15);
  const ethMap15 = new Map<number, number>();
  ethR.k15m.forEach((b, i) => ethMap15.set(b[6], i));
  for (let t = 0; t < T15; t++) {
    btcCT[t] = btcR.k15m[t][6];
    if (t >= 4 && btcR.k15m[t - 4][4] > 0) {
      btcChg1h[t] = ((btcR.k15m[t][4] - btcR.k15m[t - 4][4]) / btcR.k15m[t - 4][4]) * 100;
    }
    const ei = ethMap15.get(btcCT[t]);
    if (ei !== undefined && ei >= 4 && ethR.k15m[ei - 4][4] > 0) {
      ethChg1h[t] = ((ethR.k15m[ei][4] - ethR.k15m[ei - 4][4]) / ethR.k15m[ei - 4][4]) * 100;
    }
  }

  const coins15 = raw15.coins.map((c) => {
    const n = c.k15m.length;
    const open = new Float64Array(n);
    const high = new Float64Array(n);
    const low = new Float64Array(n);
    const close = new Float64Array(n);
    const qVol = new Float64Array(n);
    const tbVol = new Float64Array(n);
    const tsMap = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      open[i] = c.k15m[i][1];
      high[i] = c.k15m[i][2];
      low[i] = c.k15m[i][3];
      close[i] = c.k15m[i][4];
      qVol[i] = c.k15m[i][5];
      tbVol[i] = c.k15m[i][7];
      tsMap.set(c.k15m[i][6], i);
    }
    const volSpk = new Float64Array(n);
    const chg24h = new Float64Array(n);
    const buyPct15m = new Float32Array(n).fill(50);
    const delta12hPct = new Float32Array(n);
    let v18 = 0, v48 = 0, tb48 = 0, v96 = 0;
    for (let i = 0; i < n; i++) {
      if (i >= 18) volSpk[i] = v18 > 0 ? qVol[i] / (v18 / 18) : 1;
      v18 += qVol[i];
      if (i >= 18) v18 -= qVol[i - 18];
      v48 += qVol[i];
      tb48 += tbVol[i];
      if (i >= 48) {
        v48 -= qVol[i - 48];
        tb48 -= tbVol[i - 48];
      }
      v96 += qVol[i];
      if (i >= 96) v96 -= qVol[i - 96];
      buyPct15m[i] = qVol[i] > 0 ? (tbVol[i] / qVol[i]) * 100 : 50;
      delta12hPct[i] = v96 > 0 ? ((2 * tb48 - v48) / v96) * 100 : 0;
      if (i >= 96 && close[i - 96] > 0) chg24h[i] = ((close[i] - close[i - 96]) / close[i - 96]) * 100;
    }

    const buildHtf = (bars: FlowBar[]) => {
      const m = bars.length;
      const h = Float64Array.from(bars.map((b) => b[2]));
      const l = Float64Array.from(bars.map((b) => b[3]));
      const cl = Float64Array.from(bars.map((b) => b[4]));
      const e9 = calcEma(cl, 9);
      const e21 = calcEma(cl, 21);
      const e50 = calcEma(cl, 50);
      const ax = calcAdx(h, l, cl, 14);
      const reg = new Int8Array(T15);
      const a50 = new Int8Array(T15);
      const b50 = new Int8Array(T15);
      const adx = new Float32Array(T15);
      const dist50 = new Float32Array(T15);
      let p = 0;
      for (let t = 0; t < T15; t++) {
        const ct = btcCT[t];
        while (p + 1 < m && bars[p + 1][6] <= ct) p++;
        if (p >= 50 && bars[p][6] <= ct) {
          reg[t] = e9[p] > e21[p] * 1.001 && cl[p] >= e9[p] * 0.998 ? 1 : e9[p] < e21[p] * 0.999 && cl[p] <= e9[p] * 1.002 ? -1 : 0;
          a50[t] = cl[p] > e50[p] && e21[p] >= e50[p] * 0.995 ? 1 : 0;
          b50[t] = cl[p] < e50[p] && e21[p] <= e50[p] * 1.005 ? 1 : 0;
          adx[t] = ax[p];
          dist50[t] = e50[p] > 0 ? Math.abs((cl[p] - e50[p]) / e50[p]) * 100 : 0;
        }
      }
      return { reg, a50, b50, adx, dist50 };
    };
    const h1 = buildHtf(c.k1h);
    const h4 = buildHtf(c.k4h);
    const barIdx = new Int32Array(T15).fill(-1);
    for (let t = 0; t < T15; t++) {
      const bi = tsMap.get(btcCT[t]);
      if (bi !== undefined) barIdx[t] = bi;
    }
    return {
      symbol: c.symbol,
      isEthBeta: ETH_BETA.has(c.symbol),
      raw15m: c.k15m,
      open, high, low, close, barIdx,
      volSpk, chg24h, buyPct15m, delta12hPct,
      h1Reg: h1.reg, h1A50: h1.a50, h1B50: h1.b50, h1Adx: h1.adx,
      h4Reg: h4.reg, h4A50: h4.a50, h4B50: h4.b50, h4Adx: h4.adx, h4Dist: h4.dist50
    };
  });

  const btc15 = coins15.find((c) => c.symbol === "BTCUSDT")!;
  const eth15 = coins15.find((c) => c.symbol === "ETHUSDT")!;

  interface Cand {
    cIdx: number;
    dir: 1 | -1;
    score: number;
    entry: number;
    sl: number;
    tp1: number;
    tp2: number;
    tp1W: number;
    passStage93: boolean;
  }
  const candsByBar = new Map<number, Cand[]>();

  for (let t = start15; t < T15 - 1; t++) {
    if (isDailyRolloverQuietWindow(new Date(btcCT[t]))) continue;
    const b1 = btc15.h1Reg[t], b4 = btc15.h4Reg[t], bChg = btcChg1h[t];
    const bA1 = btc15.h1A50[t], bB1 = btc15.h1B50[t], bA4 = btc15.h4A50[t], bB4 = btc15.h4B50[t];
    const eChg = ethChg1h[t];
    const btcImp = bChg >= 0.8 && b1 === 1 ? 1 : bChg <= -0.8 && b1 === -1 ? -1 : 0;
    const ethImp = eChg >= 0.8 && eth15.h1Reg[t] === 1 ? 1 : eChg <= -0.8 && eth15.h1Reg[t] === -1 ? -1 : 0;

    for (let ci = 0; ci < coins15.length; ci++) {
      const c = coins15[ci];
      const bi = c.barIdx[t];
      if (bi < 110) continue;
      const bullHtf = c.h1Reg[t] === 1 && c.h4Reg[t] === 1 && c.h1A50[t] === 1 && c.h4A50[t] === 1 && c.h1Adx[t] >= 15 && c.h4Adx[t] >= 15 && c.h4Dist[t] >= 4.0 && !(b1 === -1 && b4 === -1) && !(bB1 === 1 && bB4 === 1) && bChg > -0.6;
      const bearHtf = c.h1Reg[t] === -1 && c.h4Reg[t] === -1 && c.h1B50[t] === 1 && c.h4B50[t] === 1 && c.h1Adx[t] >= 15 && c.h4Adx[t] >= 15 && c.h4Dist[t] >= 4.0 && !(b1 === 1 && b4 === 1) && !(bA1 === 1 && bA4 === 1) && bChg < 0.6;
      if (!bullHtf && !bearHtf) continue;
      if (c.volSpk[bi] < 1.0 || Math.abs(c.chg24h[bi]) > 18) continue;
      if (bullHtf && !(c.close[bi] > c.open[bi])) continue;
      if (bearHtf && !(c.close[bi] < c.open[bi])) continue;

      const sliceBars = c.raw15m.slice(bi - 99, bi + 1);
      const lastClosed = sliceBars[sliceBars.length - 1];
      const klines: MexcKline[] = new Array(sliceBars.length + 1);
      for (let k = 0; k < sliceBars.length; k++) {
        const b = sliceBars[k];
        klines[k] = {
          openTime: b[0], open: b[1], high: b[2], low: b[3], close: b[4],
          volume: b[5] / Math.max(b[4], 1e-9), closeTime: b[6], quoteAssetVolume: b[5]
        };
      }
      klines[sliceBars.length] = {
        openTime: lastClosed[6] + 1, open: lastClosed[4], high: lastClosed[4], low: lastClosed[4], close: lastClosed[4],
        volume: 1, closeTime: lastClosed[6] + 900_000, quoteAssetVolume: 100
      };

      const dirPref = bullHtf ? 1 : -1;
      const leaderImp = c.isEthBeta ? (ethImp !== 0 ? ethImp : btcImp) : (btcImp !== 0 ? btcImp : ethImp);
      const scout: ScoutCandidate = {
        symbol: c.symbol, exchange: "MEXC", lastPrice: c.close[bi],
        priceChange24hPct: Number(c.chg24h[bi].toFixed(2)),
        quoteVolume24hUsd: 25_000_000, globalQuoteVolume24hUsd: 25_000_000,
        volumeSpikeRatio15m: Number(c.volSpk[bi].toFixed(2)),
        momentum15mPct: Number((((c.close[bi] - c.open[bi]) / c.open[bi]) * 100).toFixed(2)),
        scoutScore: 84, isAnomaly: true, isNewAlert: true, techPrefilterPassed: true,
        leaderGroup: c.isEthBeta ? "ETH_BETA" : "BTC_BETA",
        leaderImpulseAligned: leaderImp !== 0 && leaderImp === dirPref,
        reasons: ["Stage 9.3 Replay"], detectedAt: new Date(btcCT[t]).toISOString()
      };

      const rawTech = await runTechnicianAgent(scout, undefined, klines);
      const isPrec = rawTech.isMeanRevTrend || rawTech.setupType === "MEAN_REV_TREND" || rawTech.isCleanBreakout || rawTech.setupType === "CLEAN_BREAKOUT";
      if (rawTech.direction === "SKIP" || !isPrec) continue;

      const baseMacro: MacroFlowResult = {
        symbol: c.symbol, btcChange1hPct: Number(bChg.toFixed(2)),
        btcTrend1h: toRegime(b1), btcTrend4h: toRegime(b4),
        btcAbove1hEma50: bA1 === 1, btcBelow1hEma50: bB1 === 1, btcAbove4hEma50: bA4 === 1, btcBelow4hEma50: bB4 === 1,
        ethChange1hPct: Number(eChg.toFixed(2)),
        ethTrend1h: toRegime(eth15.h1Reg[t]), ethTrend4h: toRegime(eth15.h4Reg[t]),
        ethAbove1hEma50: eth15.h1A50[t] === 1, ethBelow1hEma50: eth15.h1B50[t] === 1,
        ethAbove4hEma50: eth15.h4A50[t] === 1, ethBelow4hEma50: eth15.h4B50[t] === 1,
        leaderGroup: c.isEthBeta ? "ETH_BETA" : "BTC_BETA",
        leaderImpulseActive: leaderImp !== 0, leaderImpulseDir: toRegime(leaderImp),
        above1hEma50: c.h1A50[t] === 1, below1hEma50: c.h1B50[t] === 1,
        above4hEma50: c.h4A50[t] === 1, below4hEma50: c.h4B50[t] === 1,
        adx1h: Number(c.h1Adx[t].toFixed(2)), adx4h: Number(c.h4Adx[t].toFixed(2)),
        h4DistFromEma50Pct: Number(c.h4Dist[t].toFixed(2)),
        mexcDepthUsd: 120_000, bidDepthUsd: 250_000, askDepthUsd: 250_000,
        bidAskRatio: rawTech.direction === "LONG" ? 1.15 : 0.88, spreadPct: 0.04,
        regime: toRegime(c.h1Reg[t]), trend1h: toRegime(c.h1Reg[t]), trend4h: toRegime(c.h4Reg[t]),
        fundingRatePct: 0.005, openInterestChange1hPct: 0.5, exchanges: ["MEXC", "Binance"],
        macroScore: 80, summary: "replay", latencyMs: 1
      };

      // Exact live CriticRisk WITHOUT Spot Flow fields (Stage 9.2) vs WITH real Binance Spot Flow (Stage 9.3)
      const criticBase = runCriticRiskAgent(scout, rawTech, baseMacro);
      if (criticBase.verdict !== "APPROVE") continue;

      const criticStage93 = runCriticRiskAgent(scout, rawTech, {
        ...baseMacro,
        spotBuyPct15m: Number(c.buyPct15m[bi].toFixed(2)),
        spotDelta12hPctVol24: Number(c.delta12hPct[bi].toFixed(2))
      });

      const levels = recomputeLevelsForMode(rawTech, criticBase.tradeMode);
      const tp1W = criticBase.strategyType === "CLEAN_BREAKOUT" ? PRECISION_BREAKOUT_CONFIG.tp1Weight : PRECISION_80_CONFIG.tp1Weight;
      const list = candsByBar.get(t) ?? [];
      list.push({
        cIdx: ci,
        dir: rawTech.direction === "LONG" ? 1 : -1,
        score: criticBase.confidenceScore,
        entry: levels.entryPrice,
        sl: levels.stopLossPrice,
        tp1: levels.tp1Price,
        tp2: levels.tp2Price,
        tp1W,
        passStage93: criticStage93.verdict === "APPROVE"
      });
      candsByBar.set(t, list);
    }
  }

  const runSim = (useStage93: boolean) => {
    const sim = (sIdx: number, eIdx: number): SimMetrics => {
      interface Pos {
        cIdx: number; dir: 1 | -1; entry: number; initSl: number; actSl: number;
        tp1: number; tp2: number; tp1W: number; remW: number; tp1Hit: boolean; trail2: boolean; pnl: number; held: number;
      }
      const closeLeg = (p: Pos, w: number, px: number) => {
        const cw = Math.min(w, p.remW);
        if (cw <= 0) return;
        const g = p.dir === 1 ? ((px - p.entry) / p.entry) * 100 : ((p.entry - px) / p.entry) * 100;
        p.pnl += SIZE_USD * cw * (g / 100) - SIZE_USD * cw * (FRICTION_PCT / 100);
        p.remW = Math.max(0, p.remW - cw);
      };
      let bal = START_BAL, peak = START_BAL, maxDd = 0, n = 0, w = 0, gw = 0, gl = 0, consecSl = 0, cbUntil = -1;
      const open: Pos[] = [];
      const lastDisp = new Int32Array(coins15.length).fill(-9999);
      const slLock = new Int32Array(coins15.length).fill(-9999);
      for (let t = sIdx; t < eIdx; t++) {
        const isFinal = t === eIdx - 1;
        if (cbUntil > 0 && t >= cbUntil) { cbUntil = -1; consecSl = 0; }
        for (let i = open.length - 1; i >= 0; i--) {
          const p = open[i], c = coins15[p.cIdx], bi = c.barIdx[t];
          if (bi < 0) continue;
          const hi = c.high[bi], lo = c.low[bi], cl = c.close[bi];
          p.held++;
          const risk = Math.max(Math.abs(p.entry - p.initSl), p.entry * 0.008);
          let done = false, directSl = false;
          if (p.dir === 1) {
            if (lo <= p.actSl) { closeLeg(p, p.remW, p.actSl); done = true; directSl = !p.tp1Hit; }
            else {
              if (!p.tp1Hit && hi >= p.tp1) { closeLeg(p, p.tp1W, p.tp1); p.tp1Hit = true; p.actSl = p.entry + risk * 0.03; }
              if (p.tp1Hit && !p.trail2 && hi >= p.entry + risk * 1.0) { p.trail2 = true; p.actSl = p.entry + risk * 0.45; }
              if (hi >= p.tp2 && p.remW > 0) { closeLeg(p, p.remW, p.tp2); done = true; }
              else if (p.held >= 288 || isFinal) { closeLeg(p, p.remW, cl); done = true; }
            }
          } else {
            if (hi >= p.actSl) { closeLeg(p, p.remW, p.actSl); done = true; directSl = !p.tp1Hit; }
            else {
              if (!p.tp1Hit && lo <= p.tp1) { closeLeg(p, p.tp1W, p.tp1); p.tp1Hit = true; p.actSl = p.entry - risk * 0.03; }
              if (p.tp1Hit && !p.trail2 && lo <= p.entry - risk * 1.0) { p.trail2 = true; p.actSl = p.entry - risk * 0.45; }
              if (lo <= p.tp2 && p.remW > 0) { closeLeg(p, p.remW, p.tp2); done = true; }
              else if (p.held >= 288 || isFinal) { closeLeg(p, p.remW, cl); done = true; }
            }
          }
          if (done) {
            bal += p.pnl;
            if (bal > peak) peak = bal;
            const dd = ((peak - bal) / peak) * 100;
            if (dd > maxDd) maxDd = dd;
            n++;
            if (p.pnl > 0) { w++; gw += p.pnl; consecSl = 0; cbUntil = -1; }
            else { gl += -p.pnl; if (directSl) { slLock[p.cIdx] = t + 24; consecSl++; if (consecSl >= 3) cbUntil = t + 16; } }
            open.splice(i, 1);
          }
        }
        if (isFinal || cbUntil > 0) continue;
        let atRisk = 0;
        for (const p of open) if (!p.tp1Hit) atRisk++;
        if (atRisk >= 5 || open.length >= 8) continue;
        const list = candsByBar.get(t);
        if (!list) continue;
        const sorted = [...list].sort((a, b) => b.score - a.score);
        for (const cand of sorted) {
          if (atRisk >= 5 || open.length >= 8) break;
          if (useStage93 && !cand.passStage93) continue;
          if (t < slLock[cand.cIdx] || t - lastDisp[cand.cIdx] < 16 || open.some((o) => o.cIdx === cand.cIdx)) continue;
          open.push({
            cIdx: cand.cIdx, dir: cand.dir, entry: cand.entry, initSl: cand.sl, actSl: cand.sl,
            tp1: cand.tp1, tp2: cand.tp2, tp1W: cand.tp1W, remW: 1, tp1Hit: false, trail2: false, pnl: 0, held: 0
          });
          lastDisp[cand.cIdx] = t;
          atRisk++;
        }
      }
      return { n, wr: n ? (w / n) * 100 : 0, pf: gl > 0 ? gw / gl : 99, net: bal - START_BAL, maxDd };
    };
    return { f: sim(start15, T15), b: sim(start15, mid15), r: sim(mid15, T15) };
  };

  const base = runSim(false);
  const s93 = runSim(true);

  const fmt = (label: string, r: ReturnType<typeof runSim>) =>
    console.log(
      `${label.padEnd(28)} | 180d: N=${String(r.f.n).padStart(3)} WR=${r.f.wr.toFixed(1)}% PF=${r.f.pf.toFixed(2)} Net=${r.f.net >= 0 ? "+" : ""}$${r.f.net.toFixed(1)} MaxDD=-${r.f.maxDd.toFixed(2)}% | Bull90:${r.b.net >= 0 ? "+" : ""}$${r.b.net.toFixed(1)}(N=${r.b.n}) | Bear90:${r.r.net >= 0 ? "+" : ""}$${r.r.net.toFixed(1)}(N=${r.r.n})`
    );

  fmt("Stage 9.2 Baseline", base);
  fmt("Stage 9.3 Spot Smart Flow", s93);

  resilientHttpsAgent.destroy();

  if (s93.f.net <= base.f.net || s93.f.pf <= base.f.pf || s93.f.wr <= base.f.wr || s93.f.maxDd >= base.f.maxDd) {
    throw new Error("Stage 9.3 failed to strictly improve all 180d metrics vs Stage 9.2 baseline!");
  }
  if (s93.f.wr < 71.5 || s93.f.pf < 1.28 || s93.f.maxDd > 4.0) {
    throw new Error(`Stage 9.3 missed minimum quality bar: WR=${s93.f.wr.toFixed(1)}%, PF=${s93.f.pf.toFixed(2)}, DD=${s93.f.maxDd.toFixed(2)}%`);
  }
  if (s93.b.net <= base.b.net || s93.r.net <= base.r.net) {
    throw new Error(`Stage 9.3 did not beat baseline in BOTH Bull90 & Bear90 regimes!`);
  }

  console.log(
    `[PASS] Stage 9.3 Live-Code 180d Replay PROVEN (+${(((s93.f.net - base.f.net) / Math.max(1, base.f.net)) * 100).toFixed(0)}% Net, -${(((base.f.maxDd - s93.f.maxDd) / base.f.maxDd) * 100).toFixed(0)}% MaxDD, Bull90 & Bear90 BOTH strictly higher!)`
  );
}

main().catch((err) => {
  console.error("STAGE 9.3 180D REPLAY FAILED:", err);
  process.exit(1);
});
