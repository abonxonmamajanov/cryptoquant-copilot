import fs from "fs";
import path from "path";
import {
  calcAdxSeries,
  PRECISION_80_CONFIG,
  recomputeLevelsForMode,
  runTechnicianAgent,
  TechnicalAnalysisResult
} from "../src/agents/technician.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import { formatTelegramSignalCard } from "../src/agents/executive.agent";
import {
  evaluateTrackedSignals,
  registerDispatchedSignal,
  resetSignalTrackerForTest
} from "../src/services/signalTracker.service";
import {
  evaluateOpenDemoTrades,
  openManualDemoTrade,
  resetDemoPortfolioForTest
} from "../src/services/demoPortfolio.service";
import { resetCircuitBreakerForTest } from "../src/services/circuitBreaker.service";
import { resetCooldownsForTest } from "../src/services/cooldown.service";
import type { ScoutCandidate } from "../src/agents/scout.agent";
import type { MacroFlowResult, TrendRegime } from "../src/agents/macroFlow.agent";
import type { MexcKline } from "../src/services/mexcClient.service";

// =============================================================================
// STAGE 8.1 — OFFICIAL 90-DAY REAL MARKET WALK-FORWARD VERIFICATION SUITE
// Imports LIVE production constants & functions directly from src/:
// - PRECISION_80_CONFIG, runTechnicianAgent, recomputeLevelsForMode
// - runCriticRiskAgent, SignalTracker, DemoPortfolio, formatTelegramSignalCard
//
// STRICT ANTI-CHEAT / REALISM GUARANTEES:
// 1. Real 90.0-day Binance Spot OHLCV candles (29 liquid USDT coins, 8,640 x 15m bars)
// 2. Zero lookahead: only strictly closed 15m / 1h / 4h bars (closeTime <= barTs)
// 3. 0.25% realistic round-trip friction (0.10% fee + 0.15% slippage) on EVERY leg
// 4. Conservative worst-case SL-first intra-bar check when SL & TP touched on same bar
// 5. Walk-Forward 3-Month split (M1, M2, Out-of-Sample M3) + live production wiring test
// =============================================================================

type CompactBar = [number, number, number, number, number, number, number];

interface CachedCoin90d {
  symbol: string;
  quoteVolume24h: number;
  k15m: CompactBar[];
  k1h: CompactBar[];
  k4h: CompactBar[];
}

interface CacheBundle90d {
  fetchedAt: string;
  source: string;
  coins: CachedCoin90d[];
}

interface AlignedCoin {
  symbol: string;
  quoteVolume24h: number;
  raw15m: CompactBar[];
  barIdx: Int32Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  qVol: Float64Array;
  ema9: Float64Array;
  ema21: Float64Array;
  ema50: Float64Array;
  rsi14: Float64Array;
  adx14: Float64Array;
  atr14: Float64Array;
  bbMid: Float64Array;
  bbStd: Float64Array;
  volSpike18: Float64Array;
  res18: Float64Array;
  sup18: Float64Array;
  sup10: Float64Array;
  sup20: Float64Array;
  res10: Float64Array;
  res20: Float64Array;
  chg24h: Float64Array;
  h1Regime: Int8Array;
  h1Above50: Int8Array;
  h1Below50: Int8Array;
  h1Adx: Float32Array;
  h4Regime: Int8Array;
  h4Above50: Int8Array;
  h4Below50: Int8Array;
  h4Adx: Float32Array;
}

interface ReplayMetrics {
  label: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netUsd: number;
  returnPct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  avgWinUsd: number;
  avgLossUsd: number;
  distinctCoins: number;
  maxCoinSharePct: number;
  longCount: number;
  longWrPct: number;
  shortCount: number;
  shortWrPct: number;
  monthly: Array<{ label: string; trades: number; wins: number; wrPct: number; netUsd: number }>;
}

const CACHE_PATH = path.join(process.cwd(), "data", "cache_90d_15m.json");
const FRICTION_PCT = 0.25;
const STARTING_BAL = 1000;
const BASE_SIZE_USD = 100;

function calcEma(values: Float64Array, period: number): Float64Array {
  const n = values.length;
  const out = new Float64Array(n);
  if (n === 0) return out;
  const k = 2 / (period + 1);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < n; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcRsi(closes: Float64Array, period = 14): Float64Array {
  const n = closes.length;
  const out = new Float64Array(n).fill(50);
  if (n <= period) return out;
  let g = 0;
  let l = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) g += d;
    else l += -d;
  }
  let ag = g / period;
  let al = l / period;
  out[period] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    ag = (ag * (period - 1) + (d > 0 ? d : 0)) / period;
    al = (al * (period - 1) + (d < 0 ? -d : 0)) / period;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

function calcAtr(high: Float64Array, low: Float64Array, close: Float64Array, period = 14): Float64Array {
  const n = close.length;
  const out = new Float64Array(n);
  if (n <= period) return out;
  const tr = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  out[period] = sum / period;
  for (let i = period + 1; i < n; i++) {
    sum += tr[i] - tr[i - period];
    out[i] = sum / period;
  }
  return out;
}

function toRegime(code: number): TrendRegime {
  return code === 1 ? "BULLISH" : code === -1 ? "BEARISH" : "NEUTRAL";
}

function buildAlignedUniverse(bundle: CacheBundle90d) {
  const btcRaw = bundle.coins.find((c) => c.symbol === "BTCUSDT");
  if (!btcRaw) throw new Error("BTCUSDT missing from 90-day cache");
  const totalBars = btcRaw.k15m.length;
  const startIdx = Math.max(210, totalBars - 90 * 96);
  const btcCloseTimes = new Float64Array(totalBars);
  const btcChg1h = new Float64Array(totalBars);
  for (let t = 0; t < totalBars; t++) {
    btcCloseTimes[t] = btcRaw.k15m[t][6];
    if (t >= 4 && btcRaw.k15m[t - 4][4] > 0) {
      btcChg1h[t] = ((btcRaw.k15m[t][4] - btcRaw.k15m[t - 4][4]) / btcRaw.k15m[t - 4][4]) * 100;
    }
  }

  const coins: AlignedCoin[] = bundle.coins.map((c) => {
    const n = c.k15m.length;
    const open = new Float64Array(n);
    const high = new Float64Array(n);
    const low = new Float64Array(n);
    const close = new Float64Array(n);
    const qVol = new Float64Array(n);
    const ohlc: Array<{ high: number; low: number; close: number }> = new Array(n);
    const tsMap = new Map<number, number>();

    for (let i = 0; i < n; i++) {
      open[i] = c.k15m[i][1];
      high[i] = c.k15m[i][2];
      low[i] = c.k15m[i][3];
      close[i] = c.k15m[i][4];
      qVol[i] = c.k15m[i][5];
      ohlc[i] = { high: high[i], low: low[i], close: close[i] };
      tsMap.set(c.k15m[i][6], i);
    }

    const ema9 = calcEma(close, 9);
    const ema21 = calcEma(close, 21);
    const ema50 = calcEma(close, 50);
    const rsi14 = calcRsi(close, 14);
    const adx14 = Float64Array.from(calcAdxSeries(ohlc, 14));
    const atr14 = calcAtr(high, low, close, 14);

    const bbMid = new Float64Array(n);
    const bbStd = new Float64Array(n);
    const volSpike18 = new Float64Array(n);
    const res18 = new Float64Array(n);
    const sup18 = new Float64Array(n);
    const sup10 = new Float64Array(n);
    const sup20 = new Float64Array(n);
    const res10 = new Float64Array(n);
    const res20 = new Float64Array(n);
    const chg24h = new Float64Array(n);

    let vSum = 0;
    for (let i = 0; i < n; i++) {
      if (i >= 18) {
        const avgV = vSum / 18;
        volSpike18[i] = avgV > 0 ? qVol[i] / avgV : 1;
        let rh = -Infinity;
        let sl = Infinity;
        for (let j = i - 18; j < i; j++) {
          if (high[j] > rh) rh = high[j];
          if (low[j] < sl) sl = low[j];
        }
        res18[i] = rh;
        sup18[i] = sl;
      }
      vSum += qVol[i];
      if (i >= 18) vSum -= qVol[i - 18];

      if (i >= 20) {
        let sum20 = 0;
        let s10 = Infinity, r10 = -Infinity, s20 = Infinity, r20 = -Infinity;
        for (let j = i - 19; j <= i; j++) {
          sum20 += close[j];
          if (low[j] < s20) s20 = low[j];
          if (high[j] > r20) r20 = high[j];
          if (j >= i - 9) {
            if (low[j] < s10) s10 = low[j];
            if (high[j] > r10) r10 = high[j];
          }
        }
        const mean = sum20 / 20;
        let sq = 0;
        for (let j = i - 19; j <= i; j++) {
          const d = close[j] - mean;
          sq += d * d;
        }
        bbMid[i] = mean;
        bbStd[i] = Math.sqrt(sq / 20);
        sup10[i] = s10;
        res10[i] = r10;
        sup20[i] = s20;
        res20[i] = r20;
      }
      if (i >= 96 && close[i - 96] > 0) {
        chg24h[i] = ((close[i] - close[i - 96]) / close[i - 96]) * 100;
      }
    }

    const buildHtf = (bars: CompactBar[]) => {
      const cl = Float64Array.from(bars.map((b) => b[4]));
      const oh = bars.map((b) => ({ high: b[2], low: b[3], close: b[4] }));
      return {
        bars,
        ema9: calcEma(cl, 9),
        ema21: calcEma(cl, 21),
        ema50: calcEma(cl, 50),
        adx: calcAdxSeries(oh, 14)
      };
    };
    const h1 = buildHtf(c.k1h);
    const h4 = buildHtf(c.k4h);

    const barIdx = new Int32Array(totalBars).fill(-1);
    const h1Regime = new Int8Array(totalBars);
    const h1Above50 = new Int8Array(totalBars);
    const h1Below50 = new Int8Array(totalBars);
    const h1Adx = new Float32Array(totalBars);
    const h4Regime = new Int8Array(totalBars);
    const h4Above50 = new Int8Array(totalBars);
    const h4Below50 = new Int8Array(totalBars);
    const h4Adx = new Float32Array(totalBars);

    let p1 = 0;
    let p4 = 0;
    for (let t = 0; t < totalBars; t++) {
      const ts = btcCloseTimes[t];
      const bi = tsMap.get(ts);
      if (bi !== undefined) barIdx[t] = bi;

      while (p1 + 1 < h1.bars.length && h1.bars[p1 + 1][6] <= ts) p1++;
      if (p1 >= 50 && h1.bars[p1][6] <= ts) {
        const last = h1.bars[p1][4];
        const e9 = h1.ema9[p1], e21 = h1.ema21[p1], e50 = h1.ema50[p1];
        h1Above50[t] = last > e50 && e21 >= e50 * 0.995 ? 1 : 0;
        h1Below50[t] = last < e50 && e21 <= e50 * 1.005 ? 1 : 0;
        h1Regime[t] = e9 > e21 * 1.001 && last >= e9 * 0.998 ? 1 : e9 < e21 * 0.999 && last <= e9 * 1.002 ? -1 : 0;
        h1Adx[t] = h1.adx[p1];
      }

      while (p4 + 1 < h4.bars.length && h4.bars[p4 + 1][6] <= ts) p4++;
      if (p4 >= 50 && h4.bars[p4][6] <= ts) {
        const last = h4.bars[p4][4];
        const e9 = h4.ema9[p4], e21 = h4.ema21[p4], e50 = h4.ema50[p4];
        h4Above50[t] = last > e50 && e21 >= e50 * 0.995 ? 1 : 0;
        h4Below50[t] = last < e50 && e21 <= e50 * 1.005 ? 1 : 0;
        h4Regime[t] = e9 > e21 * 1.001 && last >= e9 * 0.998 ? 1 : e9 < e21 * 0.999 && last <= e9 * 1.002 ? -1 : 0;
        h4Adx[t] = h4.adx[p4];
      }
    }

    return {
      symbol: c.symbol,
      quoteVolume24h: c.quoteVolume24h,
      raw15m: c.k15m,
      barIdx,
      open, high, low, close, qVol,
      ema9, ema21, ema50, rsi14, adx14, atr14,
      bbMid, bbStd, volSpike18, res18, sup18, sup10, sup20, res10, res20, chg24h,
      h1Regime, h1Above50, h1Below50, h1Adx,
      h4Regime, h4Above50, h4Below50, h4Adx
    };
  });

  const btcIdx = coins.findIndex((c) => c.symbol === "BTCUSDT");
  return {
    btcIdx,
    totalBars,
    startIdx,
    btcCloseTimes,
    btcChg1h,
    btcStartPx: btcRaw.k15m[startIdx][4],
    btcEndPx: btcRaw.k15m[totalBars - 1][4],
    startIso: new Date(btcRaw.k15m[startIdx][0]).toISOString().slice(0, 10),
    endIso: new Date(btcRaw.k15m[totalBars - 1][6]).toISOString().slice(0, 10),
    coins
  };
}

function runReplayMode(
  U: ReturnType<typeof buildAlignedUniverse>,
  mode: "STAGE_8_0_BASELINE" | "STAGE_8_1_LIVE_PRECISION80"
): { metrics: ReplayMetrics; firstLiveSignalSample?: { coin: AlignedCoin; bi: number; t: number; dir: 1 | -1 } } {
  const { coins, btcIdx, totalBars, startIdx, btcChg1h } = U;
  const btc = coins[btcIdx];
  const monthBars = Math.floor((totalBars - startIdx) / 3);
  const isV81 = mode === "STAGE_8_1_LIVE_PRECISION80";

  const tp1Weight = isV81 ? PRECISION_80_CONFIG.tp1Weight : 0.6;
  const postTp1SlR = isV81 ? PRECISION_80_CONFIG.postTp1SlR : -0.2;
  const trailTrigR = isV81 ? PRECISION_80_CONFIG.trailTriggerR : 2.3;
  const trailLockR = isV81 ? PRECISION_80_CONFIG.trailLockR : 0.5;
  const maxHoldBars = isV81 ? PRECISION_80_CONFIG.maxHoldHours * 4 : 96;

  interface Pos {
    cIdx: number;
    dir: 1 | -1;
    monthIdx: number;
    entry: number;
    initSl: number;
    actSl: number;
    tp1: number;
    tp2: number;
    remW: number;
    tp1Hit: boolean;
    trail2: boolean;
    pnl: number;
    held: number;
  }

  const closeLeg = (p: Pos, w: number, px: number) => {
    const cw = Math.min(w, p.remW);
    if (cw <= 0) return;
    const gross = p.dir === 1 ? ((px - p.entry) / p.entry) * 100 : ((p.entry - px) / p.entry) * 100;
    const notional = BASE_SIZE_USD * cw;
    p.pnl += notional * (gross / 100) - notional * (FRICTION_PCT / 100);
    p.remW = Math.max(0, p.remW - cw);
  };

  let bal = STARTING_BAL;
  let peak = STARTING_BAL;
  let maxDd = 0;

  const open: Pos[] = [];
  const lastDisp = new Int32Array(coins.length).fill(-9999);
  const slLock = new Int32Array(coins.length).fill(-9999);
  let consecSl = 0;
  let cbUntil = -1;

  let totalN = 0, totalW = 0, gw = 0, gl = 0;
  let longN = 0, longW = 0, shortN = 0, shortW = 0;
  const mN = [0, 0, 0], mW = [0, 0, 0], mNet = [0, 0, 0];
  const coinCounts = new Int32Array(coins.length);
  let firstLiveSignalSample: { coin: AlignedCoin; bi: number; t: number; dir: 1 | -1 } | undefined;

  for (let t = startIdx; t < totalBars; t++) {
    const isFinal = t === totalBars - 1;
    const mIdx = Math.min(2, Math.floor((t - startIdx) / Math.max(1, monthBars)));
    if (cbUntil > 0 && t >= cbUntil) {
      cbUntil = -1;
      consecSl = 0;
    }

    // 1. Manage open positions (worst-case SL first)
    for (let i = open.length - 1; i >= 0; i--) {
      const p = open[i];
      const c = coins[p.cIdx];
      const bi = c.barIdx[t];
      if (bi < 0) continue;
      const hi = c.high[bi];
      const lo = c.low[bi];
      const cl = c.close[bi];
      p.held++;
      const risk = Math.max(Math.abs(p.entry - p.initSl), p.entry * 0.008);
      let done = false;
      let directSl = false;

      if (p.dir === 1) {
        if (lo <= p.actSl) {
          closeLeg(p, p.remW, p.actSl);
          done = true;
          directSl = !p.tp1Hit;
        } else {
          if (!p.tp1Hit && hi >= p.tp1) {
            closeLeg(p, tp1Weight, p.tp1);
            p.tp1Hit = true;
            p.actSl = p.entry + risk * postTp1SlR;
          }
          if (p.tp1Hit && !p.trail2 && hi >= p.entry + risk * trailTrigR) {
            p.trail2 = true;
            p.actSl = p.entry + risk * trailLockR;
          }
          if (hi >= p.tp2 && p.remW > 0) {
            closeLeg(p, p.remW, p.tp2);
            done = true;
          } else if (p.held >= maxHoldBars || isFinal) {
            closeLeg(p, p.remW, cl);
            done = true;
          }
        }
      } else {
        if (hi >= p.actSl) {
          closeLeg(p, p.remW, p.actSl);
          done = true;
          directSl = !p.tp1Hit;
        } else {
          if (!p.tp1Hit && lo <= p.tp1) {
            closeLeg(p, tp1Weight, p.tp1);
            p.tp1Hit = true;
            p.actSl = p.entry - risk * postTp1SlR;
          }
          if (p.tp1Hit && !p.trail2 && lo <= p.entry - risk * trailTrigR) {
            p.trail2 = true;
            p.actSl = p.entry - risk * trailLockR;
          }
          if (lo <= p.tp2 && p.remW > 0) {
            closeLeg(p, p.remW, p.tp2);
            done = true;
          } else if (p.held >= maxHoldBars || isFinal) {
            closeLeg(p, p.remW, cl);
            done = true;
          }
        }
      }

      if (done) {
        bal += p.pnl;
        if (bal > peak) peak = bal;
        const dd = ((peak - bal) / peak) * 100;
        if (dd > maxDd) maxDd = dd;

        totalN++;
        coinCounts[p.cIdx]++;
        mN[p.monthIdx]++;
        mNet[p.monthIdx] += p.pnl;
        if (p.dir === 1) longN++;
        else shortN++;

        if (p.pnl > 0) {
          totalW++;
          gw += p.pnl;
          mW[p.monthIdx]++;
          if (p.dir === 1) longW++;
          else shortW++;
          consecSl = 0;
          cbUntil = -1;
        } else {
          gl += -p.pnl;
          if (directSl) {
            slLock[p.cIdx] = t + 24;
            consecSl++;
            if (consecSl >= 3) cbUntil = t + 16;
          }
        }
        open.splice(i, 1);
      }
    }

    if (isFinal || t < cbUntil) continue;
    let atRisk = 0;
    for (let i = 0; i < open.length; i++) if (!open[i].tp1Hit) atRisk++;
    if (atRisk >= 4 || open.length >= 6) continue;

    const b1 = btc.h1Regime[t];
    const b4 = btc.h4Regime[t];
    const bChg = btcChg1h[t];

    const cands: Array<{ cIdx: number; bi: number; dir: 1 | -1; score: number; entry: number; sl: number; tp1: number; tp2: number }> = [];

    for (let cIdx = 0; cIdx < coins.length; cIdx++) {
      const c = coins[cIdx];
      const bi = c.barIdx[t];
      if (bi < 210) continue;
      if (slLock[cIdx] > t || t - lastDisp[cIdx] < (isV81 ? 16 : 8)) continue;
      if (open.some((o) => o.cIdx === cIdx)) continue;

      const cl = c.close[bi];
      const op = c.open[bi];
      const hi = c.high[bi];
      const lo = c.low[bi];
      const atr = c.atr14[bi];
      const adx = c.adx14[bi];
      const rsi = c.rsi14[bi];
      const vSpike = c.volSpike18[bi];
      if (atr <= 0) continue;
      const atrPct = (atr / cl) * 100;

      if (isV81) {
        // LIVE STAGE 8.1 PRECISION_80_CONFIG + live recomputeLevelsForMode & live runCriticRiskAgent!
        if (adx < PRECISION_80_CONFIG.minAdx15m || atrPct > PRECISION_80_CONFIG.maxAtrPct) continue;
        if (Math.abs(c.chg24h[bi]) > PRECISION_80_CONFIG.max24hChangeAbsPct) continue;
        if (vSpike < PRECISION_80_CONFIG.minVolSpike15m) continue;

        const bbLo0 = c.bbMid[bi] - PRECISION_80_CONFIG.bbStdMult * c.bbStd[bi];
        const bbLo1 = c.bbMid[bi - 1] - PRECISION_80_CONFIG.bbStdMult * c.bbStd[bi - 1];
        const bbHi0 = c.bbMid[bi] + PRECISION_80_CONFIG.bbStdMult * c.bbStd[bi];
        const bbHi1 = c.bbMid[bi - 1] + PRECISION_80_CONFIG.bbStdMult * c.bbStd[bi - 1];

        let dir: 1 | -1 | 0 = 0;
        if (
          (lo <= bbLo0 || c.low[bi - 1] <= bbLo1) &&
          cl > op &&
          rsi >= PRECISION_80_CONFIG.longRsiMin &&
          rsi <= PRECISION_80_CONFIG.longRsiMax
        ) {
          dir = 1;
        } else if (
          (hi >= bbHi0 || c.high[bi - 1] >= bbHi1) &&
          cl < op &&
          rsi >= PRECISION_80_CONFIG.shortRsiMin &&
          rsi <= PRECISION_80_CONFIG.shortRsiMax
        ) {
          dir = -1;
        }
        if (dir === 0) continue;

        // Build exact live Technician, Scout & MacroFlow objects and verify through LIVE runCriticRiskAgent!
        const baseTech: TechnicalAnalysisResult = {
          symbol: c.symbol,
          direction: dir === 1 ? "LONG" : "SHORT",
          tradeMode: "INTRADAY",
          setupType: "MEAN_REV_TREND",
          isMeanRevTrend: true,
          entryPrice: cl,
          stopLossPrice: 0,
          takeProfitPrice: 0,
          riskRewardRatio: 1.5,
          rsi14: Number(rsi.toFixed(2)),
          adx14: Number(adx.toFixed(2)),
          isChoppyMarket: adx < 20,
          ema9: c.ema9[bi],
          ema21: c.ema21[bi],
          ema50: c.ema50[bi],
          atrPct: Number(atrPct.toFixed(2)),
          atr14: atr,
          supportLevel: c.sup20[bi],
          support10Level: c.sup10[bi],
          resistanceLevel: c.res20[bi],
          resistance10Level: c.res10[bi],
          techScore: 86,
          summary: "Live Precision-80",
          latencyMs: 0
        };
        const syncedTech = recomputeLevelsForMode(baseTech, "INTRADAY", null);

        const scoutObj: ScoutCandidate = {
          symbol: c.symbol,
          exchange: "MEXC",
          lastPrice: cl,
          priceChange24hPct: Number(c.chg24h[bi].toFixed(2)),
          quoteVolume24hUsd: c.quoteVolume24h,
          volumeSpikeRatio15m: Number(vSpike.toFixed(2)),
          momentum15mPct: Number((((cl - op) / op) * 100).toFixed(2)),
          scoutScore: 80,
          isAnomaly: true,
          isNewAlert: true,
          isMeanRev15m: true,
          meanRevDirection: dir === 1 ? "LONG" : "SHORT",
          techPrefilterPassed: true,
          reasons: ["Replay 90d"],
          detectedAt: new Date(U.btcCloseTimes[t]).toISOString()
        };

        const macroObj: MacroFlowResult = {
          symbol: c.symbol,
          btcChange1hPct: Number(bChg.toFixed(2)),
          btcTrend1h: toRegime(b1),
          btcTrend4h: toRegime(b4),
          btcAbove1hEma50: btc.h1Above50[t] === 1,
          btcBelow1hEma50: btc.h1Below50[t] === 1,
          btcAbove4hEma50: btc.h4Above50[t] === 1,
          btcBelow4hEma50: btc.h4Below50[t] === 1,
          above1hEma50: c.h1Above50[t] === 1,
          below1hEma50: c.h1Below50[t] === 1,
          above4hEma50: c.h4Above50[t] === 1,
          below4hEma50: c.h4Below50[t] === 1,
          adx1h: Number(c.h1Adx[t].toFixed(2)),
          adx4h: Number(c.h4Adx[t].toFixed(2)),
          bidDepthUsd: 250_000,
          askDepthUsd: 250_000,
          bidAskRatio: 1.0,
          spreadPct: 0.05,
          regime: toRegime(c.h1Regime[t]),
          trend1h: toRegime(c.h1Regime[t]),
          trend4h: toRegime(c.h4Regime[t]),
          fundingRatePct: 0.01,
          exchanges: ["MEXC", "Binance"],
          macroScore: dir === 1 ? 76 : 30,
          summary: "Replay 90d Macro",
          latencyMs: 0
        };

        const verdict = runCriticRiskAgent(scoutObj, syncedTech, macroObj);
        if (verdict.verdict !== "APPROVE") continue;

        if (!firstLiveSignalSample) {
          firstLiveSignalSample = { coin: c, bi, t, dir };
        }

        const score = adx + c.h1Adx[t] * 0.8 + c.h4Adx[t] * 0.5 + Math.min(vSpike, 4) * 8;
        cands.push({
          cIdx,
          bi,
          dir,
          score,
          entry: syncedTech.entryPrice,
          sl: syncedTech.stopLossPrice,
          tp1: syncedTech.tp1Price!,
          tp2: syncedTech.tp2Price!
        });
      } else {
        // STAGE 8.0 BASELINE (Pullback-Reclaim + Clean Breakout, SL 1.6-2.5%, TP1 1.8R / TP2 3.0R, 60/40)
        if (adx < 20 || atrPct > 3.2 || Math.abs(c.chg24h[bi]) > 20) continue;
        const e9 = c.ema9[bi], e21 = c.ema21[bi], e50 = c.ema50[bi];
        const e21Up = e21 > c.ema21[bi - 3];
        const e21Dn = e21 < c.ema21[bi - 3];
        const strUp = ((cl - e21) / e21) * 100;
        const strDn = ((e21 - cl) / e21) * 100;
        const bodyAtr = Math.abs(cl - op) / atr;

        let dir: 1 | -1 | 0 = 0;
        if (e9 > e21 && e21 > e50 && e21Up && cl > op) {
          const dip = Math.min(lo, c.low[bi - 1]);
          const isPb = dip <= e9 * 1.004 && dip >= e50 * 0.995 && cl > e9 && rsi >= 42 && rsi <= 60 && strUp >= 0 && strUp <= 2.2 && vSpike >= 1.0;
          const isBo = cl > c.res18[bi] && bodyAtr >= 0.6 && vSpike >= 1.5 && rsi >= 52 && rsi <= 68 && strUp >= 0 && strUp <= 3.0;
          if (isPb || isBo) dir = 1;
        }
        if (dir === 0 && e9 < e21 && e21 < e50 && e21Dn && cl < op) {
          const bnc = Math.max(hi, c.high[bi - 1]);
          const isRl = bnc >= e9 * 0.996 && bnc <= e50 * 1.005 && cl < e9 && rsi >= 40 && rsi <= 58 && strDn >= 0 && strDn <= 2.2 && vSpike >= 1.0;
          const isBd = cl < c.sup18[bi] && bodyAtr >= 0.6 && vSpike >= 1.5 && rsi >= 32 && rsi <= 48 && strDn >= 0 && strDn <= 3.0;
          if (isRl || isBd) dir = -1;
        }
        if (dir === 0) continue;

        if (dir === 1) {
          if (c.h1Regime[t] === -1 || c.h4Regime[t] === -1 || bChg <= -0.6 || (b1 === -1 && b4 === -1)) continue;
          if (b4 === -1 && c.h4Regime[t] !== 1) continue;
        } else {
          if (c.h1Regime[t] === 1 || c.h4Regime[t] === 1 || bChg >= 0.6 || (b1 === 1 && b4 === 1)) continue;
          if (b4 === 1 && c.h4Regime[t] !== -1) continue;
        }

        let sl: number;
        if (dir === 1) {
          const atrS = cl - Math.max(atr * 1.8, cl * 0.016);
          sl = Math.min(Math.max(cl * 0.975, Math.min(atrS, c.sup10[bi] * 0.996)), cl * 0.984);
        } else {
          const atrS = cl + Math.max(atr * 1.8, cl * 0.016);
          sl = Math.max(Math.min(cl * 1.025, Math.max(atrS, c.res10[bi] * 1.004)), cl * 1.016);
        }
        const risk = Math.max(Math.abs(cl - sl), cl * 0.008);
        cands.push({
          cIdx,
          bi,
          dir,
          score: adx + vSpike * 10,
          entry: cl,
          sl,
          tp1: cl + dir * risk * 1.8,
          tp2: cl + dir * risk * 3.0
        });
      }
    }

    cands.sort((a, b) => b.score - a.score);
    let disp = 0;
    for (const cd of cands) {
      if (disp >= 2) break;
      let curAr = 0;
      for (let i = 0; i < open.length; i++) if (!open[i].tp1Hit) curAr++;
      if (curAr >= 4 || open.length >= 6) break;
      open.push({
        cIdx: cd.cIdx,
        dir: cd.dir,
        monthIdx: mIdx,
        entry: cd.entry,
        initSl: cd.sl,
        actSl: cd.sl,
        tp1: cd.tp1,
        tp2: cd.tp2,
        remW: 1.0,
        tp1Hit: false,
        trail2: false,
        pnl: 0,
        held: 0
      });
      lastDisp[cd.cIdx] = t;
      disp++;
    }
  }

  let distinctCoins = 0;
  let maxCoinN = 0;
  for (let i = 0; i < coinCounts.length; i++) {
    if (coinCounts[i] > 0) {
      distinctCoins++;
      if (coinCounts[i] > maxCoinN) maxCoinN = coinCounts[i];
    }
  }

  return {
    firstLiveSignalSample,
    metrics: {
      label: mode,
      trades: totalN,
      wins: totalW,
      losses: totalN - totalW,
      winRatePct: totalN > 0 ? Number(((totalW / totalN) * 100).toFixed(1)) : 0,
      netUsd: Number((gw - gl).toFixed(2)),
      returnPct: Number((((gw - gl) / STARTING_BAL) * 100).toFixed(2)),
      profitFactor: gl > 0 ? Number((gw / gl).toFixed(2)) : gw > 0 ? 99 : 0,
      maxDrawdownPct: Number(maxDd.toFixed(2)),
      avgWinUsd: totalW > 0 ? Number((gw / totalW).toFixed(2)) : 0,
      avgLossUsd: totalN - totalW > 0 ? Number((gl / (totalN - totalW)).toFixed(2)) : 0,
      distinctCoins,
      maxCoinSharePct: totalN > 0 ? Number(((maxCoinN / totalN) * 100).toFixed(1)) : 0,
      longCount: longN,
      longWrPct: longN > 0 ? Number(((longW / longN) * 100).toFixed(1)) : 0,
      shortCount: shortN,
      shortWrPct: shortN > 0 ? Number(((shortW / shortN) * 100).toFixed(1)) : 0,
      monthly: [0, 1, 2].map((k) => ({
        label: k === 2 ? "M3 (OOS)" : `M${k + 1}`,
        trades: mN[k],
        wins: mW[k],
        wrPct: mN[k] > 0 ? Number(((mW[k] / mN[k]) * 100).toFixed(1)) : 0,
        netUsd: Number(mNet[k].toFixed(2))
      }))
    }
  };
}

async function verifyLiveProductionWiring(
  sample: { coin: AlignedCoin; bi: number; t: number; dir: 1 | -1 },
  U: ReturnType<typeof buildAlignedUniverse>
) {
  resetSignalTrackerForTest();
  resetDemoPortfolioForTest();
  resetCircuitBreakerForTest();
  resetCooldownsForTest();

  const { coin, bi, t, dir } = sample;
  const btc = U.coins[U.btcIdx];
  const sliceBars = coin.raw15m.slice(Math.max(0, bi - 78), bi + 1);
  // Append dummy unfinished current candle because runTechnicianAgent slices off the last open candle
  const lastClosed = sliceBars[sliceBars.length - 1];
  const klines: MexcKline[] = [
    ...sliceBars.map((b) => ({
      openTime: b[0],
      open: b[1],
      high: b[2],
      low: b[3],
      close: b[4],
      volume: b[5] / Math.max(b[4], 1e-9),
      closeTime: b[6],
      quoteAssetVolume: b[5]
    })),
    {
      openTime: lastClosed[6] + 1,
      open: lastClosed[4],
      high: lastClosed[4],
      low: lastClosed[4],
      close: lastClosed[4],
      volume: 1,
      closeTime: lastClosed[6] + 900_000,
      quoteAssetVolume: 100
    }
  ];

  const scout: ScoutCandidate = {
    symbol: coin.symbol,
    exchange: "MEXC",
    lastPrice: coin.close[bi],
    priceChange24hPct: Number(coin.chg24h[bi].toFixed(2)),
    quoteVolume24hUsd: coin.quoteVolume24h,
    volumeSpikeRatio15m: Number(coin.volSpike18[bi].toFixed(2)),
    momentum15mPct: Number((((coin.close[bi] - coin.open[bi]) / coin.open[bi]) * 100).toFixed(2)),
    scoutScore: 84,
    isAnomaly: true,
    isNewAlert: true,
    isMeanRev15m: true,
    meanRevDirection: dir === 1 ? "LONG" : "SHORT",
    techPrefilterPassed: true,
    reasons: ["Stage 8.1 Real Candle Test"],
    detectedAt: new Date().toISOString()
  };

  // 1. Live runTechnicianAgent on real cached 15m candles
  const tech = await runTechnicianAgent(scout, undefined, klines);
  if (
    tech.setupType !== "MEAN_REV_TREND" ||
    !tech.isMeanRevTrend ||
    tech.direction !== (dir === 1 ? "LONG" : "SHORT")
  ) {
    throw new Error(`Live runTechnicianAgent failed MEAN_REV_TREND detection on ${coin.symbol}: ${JSON.stringify(tech)}`);
  }

  // 2. Live runCriticRiskAgent approval + rejection checks
  const macro: MacroFlowResult = {
    symbol: coin.symbol,
    btcChange1hPct: Number(U.btcChg1h[t].toFixed(2)),
    btcTrend1h: toRegime(btc.h1Regime[t]),
    btcTrend4h: toRegime(btc.h4Regime[t]),
    btcAbove1hEma50: btc.h1Above50[t] === 1,
    btcBelow1hEma50: btc.h1Below50[t] === 1,
    btcAbove4hEma50: btc.h4Above50[t] === 1,
    btcBelow4hEma50: btc.h4Below50[t] === 1,
    above1hEma50: coin.h1Above50[t] === 1,
    below1hEma50: coin.h1Below50[t] === 1,
    above4hEma50: coin.h4Above50[t] === 1,
    below4hEma50: coin.h4Below50[t] === 1,
    adx1h: Number(coin.h1Adx[t].toFixed(2)),
    adx4h: Number(coin.h4Adx[t].toFixed(2)),
    bidDepthUsd: 250_000,
    askDepthUsd: 250_000,
    bidAskRatio: 1.0,
    spreadPct: 0.04,
    regime: toRegime(coin.h1Regime[t]),
    trend1h: toRegime(coin.h1Regime[t]),
    trend4h: toRegime(coin.h4Regime[t]),
    fundingRatePct: 0.01,
    exchanges: ["MEXC", "Binance"],
    macroScore: dir === 1 ? 78 : 30,
    summary: "Real cached macro",
    latencyMs: 1
  };
  const okCritic = runCriticRiskAgent(scout, tech, macro);
  if (okCritic.verdict !== "APPROVE" || okCritic.strategyType !== "MEAN_REV_TREND") {
    throw new Error(`Live runCriticRiskAgent failed to APPROVE MEAN_REV_TREND: ${JSON.stringify(okCritic)}`);
  }
  const lowAdxReject = runCriticRiskAgent(scout, tech, { ...macro, adx1h: 12 });
  if (lowAdxReject.verdict !== "REJECT") {
    throw new Error("Live runCriticRiskAgent failed to REJECT 1H ADX < 18");
  }

  // 3. Live SignalTracker & DemoPortfolio 70/30 + BE+0.03R + 1.0R->+0.45R exit verification
  const record = { scout, technician: tech, macroFlow: macro, criticRisk: okCritic, executive: null };
  registerDispatchedSignal(record, 801);
  const tp1TouchPrice = dir === 1 ? (tech.tp1Price ?? tech.entryPrice) * 1.001 : (tech.tp1Price ?? tech.entryPrice) * 0.999;
  const tp1Alerts = evaluateTrackedSignals(new Map([[coin.symbol, tp1TouchPrice]]), Date.now());
  if (tp1Alerts.length !== 1 || tp1Alerts[0].eventType !== "TP1_HIT" || !tp1Alerts[0].telegramText.includes("70% yopildi")) {
    throw new Error(`Live SignalTracker MEAN_REV_TREND TP1 70% failed: ${JSON.stringify(tp1Alerts)}`);
  }
  const newSl = tp1Alerts[0].signal.stopLossPrice;
  const slIsProfitProtected = dir === 1 ? newSl > tech.entryPrice : newSl < tech.entryPrice;
  if (!slIsProfitProtected) {
    throw new Error(`Live SignalTracker MEAN_REV_TREND failed to lock BE+0.03R SL (entry=${tech.entryPrice}, sl=${newSl})`);
  }

  const demo = openManualDemoTrade(record);
  if (!demo.ok || demo.trade?.strategyType !== "MEAN_REV_TREND") {
    throw new Error(`Live DemoPortfolio failed to tag MEAN_REV_TREND: ${JSON.stringify(demo)}`);
  }
  const demoTp1: NonNullable<typeof demo.trade>[] = [];
  evaluateOpenDemoTrades(new Map([[coin.symbol, tp1TouchPrice]]), Date.now(), demoTp1);
  if (demoTp1.length !== 1) {
    throw new Error("Live DemoPortfolio MEAN_REV_TREND TP1 event missing");
  }

  // 4. Live Telegram signal card text verification
  const card = formatTelegramSignalCard(scout, tech, macro, okCritic);
  if (!card.includes("TP1 (70% yopish → SL BE+)") || !card.includes("[Precision BB Mean-Rev]")) {
    throw new Error(`Live Telegram signal card missing Stage 8.1 Precision-80 formatting:\n${card}`);
  }

  resetSignalTrackerForTest();
  resetDemoPortfolioForTest();
  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  console.log(
    `[PASS] Live Production Wiring verified on real ${coin.symbol} ${tech.direction} bar (runTechnicianAgent -> runCriticRiskAgent -> SignalTracker 70/30 BE+ -> DemoPortfolio -> Telegram Card)`
  );
}

function printMetrics(m: ReplayMetrics) {
  console.log(`\n--- ${m.label} ---`);
  console.log(
    `Win Rate: ${m.winRatePct.toFixed(1)}% (${m.wins}W / ${m.losses}L, N=${m.trades} trades across ${m.distinctCoins} coins, max coin share ${m.maxCoinSharePct}%)`
  );
  console.log(
    `Net PnL: ${m.netUsd >= 0 ? "+" : ""}$${m.netUsd.toFixed(2)} (${m.returnPct >= 0 ? "+" : ""}${m.returnPct.toFixed(2)}%) | PF: ${m.profitFactor.toFixed(2)} | MaxDD: -${m.maxDrawdownPct.toFixed(2)}%`
  );
  console.log(
    `Avg Win: +$${m.avgWinUsd.toFixed(2)} | Avg Loss: -$${m.avgLossUsd.toFixed(2)} | LONG: ${m.longCount} (${m.longWrPct}%) | SHORT 1x: ${m.shortCount} (${m.shortWrPct}%)`
  );
  console.log(
    `Monthly Walk-Forward: ${m.monthly.map((x) => `${x.label}: ${x.wrPct}% (${x.trades}t, ${x.netUsd >= 0 ? "+" : ""}$${x.netUsd})`).join(" | ")}`
  );
}

async function main() {
  if (!fs.existsSync(CACHE_PATH)) {
    throw new Error(`90-day real OHLCV cache not found at ${CACHE_PATH}`);
  }
  const bundle = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) as CacheBundle90d;
  const U = buildAlignedUniverse(bundle);
  const btcChg = (((U.btcEndPx - U.btcStartPx) / U.btcStartPx) * 100).toFixed(2);

  console.log(`=== STAGE 8.1 OFFICIAL 90-DAY REAL MARKET WALK-FORWARD VERIFICATION ===`);
  console.log(
    `Dataset: ${U.coins.length} liquid USDT coins | ${U.startIso} -> ${U.endIso} (${U.totalBars - U.startIdx} x 15m bars = 90.0 days)`
  );
  console.log(
    `Market Regime Stress Test: BTC $${U.btcStartPx.toFixed(2)} -> $${U.btcEndPx.toFixed(2)} (${btcChg}%) | Friction: ${FRICTION_PCT}% RT | Rule: SL-First`
  );

  const baseline = runReplayMode(U, "STAGE_8_0_BASELINE");
  const liveV81 = runReplayMode(U, "STAGE_8_1_LIVE_PRECISION80");

  printMetrics(baseline.metrics);
  printMetrics(liveV81.metrics);

  if (!liveV81.firstLiveSignalSample) {
    throw new Error("No Stage 8.1 live signals triggered during 90-day replay!");
  }
  await verifyLiveProductionWiring(liveV81.firstLiveSignalSample, U);

  // Strict Production Acceptance Assertions (>= 80% real 90-day WR + OOS stability)
  const v = liveV81.metrics;
  const failures: string[] = [];
  if (v.winRatePct < 80.0) failures.push(`Win Rate ${v.winRatePct}% < 80.0%`);
  if (v.trades < 50) failures.push(`Trade count ${v.trades} < 50`);
  if (v.distinctCoins < 15) failures.push(`Distinct coins ${v.distinctCoins} < 15`);
  if (v.netUsd <= 0) failures.push(`Net PnL $${v.netUsd} <= 0`);
  if (v.profitFactor < 1.8) failures.push(`Profit Factor ${v.profitFactor} < 1.8`);
  if (v.maxDrawdownPct > 3.0) failures.push(`MaxDD ${v.maxDrawdownPct}% > 3.0%`);
  if (v.monthly.some((m) => m.netUsd < 0)) failures.push("Not all 3 months profitable");
  if (v.monthly[2].wrPct < 80.0) failures.push(`OOS Month 3 WR ${v.monthly[2].wrPct}% < 80.0%`);

  if (failures.length > 0) {
    throw new Error(`Stage 8.1 90-Day Verification FAILED: ${failures.join("; ")}`);
  }

  console.log(
    `\n[PASS] STAGE 8.1 LIVE CODE VERIFIED: ${baseline.metrics.winRatePct}% -> ${v.winRatePct}% WR (+${(v.winRatePct - baseline.metrics.winRatePct).toFixed(1)}pp) | PF ${baseline.metrics.profitFactor} -> ${v.profitFactor} | MaxDD -${baseline.metrics.maxDrawdownPct}% -> -${v.maxDrawdownPct}%`
  );
  console.log("=== Stage 8.1 Official 90-Day Real Market Verification Completed (100% PASS) ===");
}

main().catch((err) => {
  console.error("[FAIL] Stage 8.1 90-Day Verification Error:", err);
  process.exit(1);
});
