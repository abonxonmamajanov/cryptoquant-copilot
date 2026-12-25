import { fetchMexcKlines, MexcKline } from "./mexcClient.service";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import {
  calcAdxSeries,
  calcBollingerBands,
  PRECISION_80_CONFIG,
  PRECISION_BREAKOUT_CONFIG
} from "../agents/technician.agent";

// =============================================================================
// STAGE 9.1 — SYNCHRONIZED HISTORICAL BACKTEST ENGINE
// Matches live Stage 9.1 All-Weather Dual Precision strategy:
// - MEAN_REV_TREND: BB(20, 1.70) (70% @ TP1 0.55R -> BE+0.03R -> 1.0R +0.45R -> TP2 1.50R)
// - CLEAN_BREAKOUT: 18-bar box break (65% @ TP1 0.65R -> BE+0.03R -> 1.0R +0.45R -> TP2 1.60R)
// =============================================================================

export interface BacktestTrade {
  entryIndex: number;
  exitIndex: number;
  direction: "LONG" | "SHORT";
  strategy: "MEAN_REV_TREND" | "PULLBACK_RECLAIM" | "RALLY_REJECTION" | "CLEAN_BREAKOUT";
  entryPrice: number;
  exitPrice: number;
  outcome: "TP_HIT" | "SL_HIT" | "EXPIRED";
  pnlPct: number;
}

export interface BacktestResult {
  symbol: string;
  interval: "15m";
  candlesAnalyzed: number;
  totalTrades: number;
  longTrades: number;
  shortTrades: number;
  meanRevTrades: number;
  pullbackTrades: number;
  breakoutTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnlPct: number;
  maxDrawdownPct: number;
  trades: BacktestTrade[];
  generatedAt: string;
}

function calcEmaSeries(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let ema = values[0] ?? 0;
  for (let i = 0; i < values.length; i++) {
    ema = i === 0 ? values[i] : values[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

function calcRsiSeries(closes: number[], period = 14): number[] {
  const n = closes.length;
  const out = new Array<number>(n).fill(50);
  if (n <= period) return out;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function runBacktestOnKlines(symbol: string, klines: MexcKline[]): BacktestResult {
  if (klines.length < 60) {
    throw new Error(`Insufficient historical candles for ${symbol}: ${klines.length}`);
  }

  const closes = klines.map((k) => k.close);
  const ema9 = calcEmaSeries(closes, 9);
  const ema21 = calcEmaSeries(closes, 21);
  const ema50 = calcEmaSeries(closes, 50);
  const rsiSeries = calcRsiSeries(closes, 14);
  const adxSeries = calcAdxSeries(klines, 14);

  const trs: number[] = [0];
  for (let idx = 1; idx < klines.length; idx++) {
    const c = klines[idx];
    const pc = klines[idx - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc)));
  }

  const trades: BacktestTrade[] = [];
  let i = 52;
  let equity = 100;
  let peak = 100;
  let maxDd = 0;

  while (i < klines.length - 8) {
    const bar = klines[i];
    const prev = klines[i - 1];
    const rsi = rsiSeries[i];
    const adx = adxSeries[i];

    if (adx < PRECISION_80_CONFIG.minAdx15m) {
      i++;
      continue;
    }

    let atrSum = 0;
    for (let k = i - 13; k <= i; k++) atrSum += trs[k];
    const atr14 = atrSum / 14;
    const atrPct = bar.close > 0 ? (atr14 / bar.close) * 100 : 99;
    if (atr14 <= 0 || atrPct > PRECISION_80_CONFIG.maxAtrPct) {
      i++;
      continue;
    }

    const prev18 = klines.slice(Math.max(0, i - 18), i);
    const avgVol18 =
      prev18.reduce((s, k) => s + (k.quoteAssetVolume > 0 ? k.quoteAssetVolume : k.volume), 0) /
      Math.max(prev18.length, 1);
    const barVol = bar.quoteAssetVolume > 0 ? bar.quoteAssetVolume : bar.volume;
    const volSpike = avgVol18 > 0 ? barVol / avgVol18 : 1;

    // 1. Stage 9.0/9.1 MEAN_REV_TREND: BB(20, 1.70) touch + reversal candle + HTF EMA50 trend proxy
    const bbCurr = calcBollingerBands(
      closes.slice(Math.max(0, i - 19), i + 1),
      PRECISION_80_CONFIG.bbPeriod,
      PRECISION_80_CONFIG.bbStdMult
    );
    const bbPrev = calcBollingerBands(
      closes.slice(Math.max(0, i - 20), i),
      PRECISION_80_CONFIG.bbPeriod,
      PRECISION_80_CONFIG.bbStdMult
    );
    const htfBullProxy = bar.close >= ema50[i] * 0.992 && ema50[i] >= ema50[Math.max(0, i - 12)];
    const htfBearProxy = bar.close <= ema50[i] * 1.008 && ema50[i] <= ema50[Math.max(0, i - 12)];

    const longMeanRev =
      htfBullProxy &&
      (bar.low <= bbCurr.lower || prev.low <= bbPrev.lower) &&
      bar.close > bar.open &&
      rsi >= PRECISION_80_CONFIG.longRsiMin &&
      rsi <= PRECISION_80_CONFIG.longRsiMax &&
      volSpike >= PRECISION_80_CONFIG.minVolSpike15m;

    const shortMeanRev =
      !longMeanRev &&
      htfBearProxy &&
      (bar.high >= bbCurr.upper || prev.high >= bbPrev.upper) &&
      bar.close < bar.open &&
      rsi >= PRECISION_80_CONFIG.shortRsiMin &&
      rsi <= PRECISION_80_CONFIG.shortRsiMax &&
      volSpike >= PRECISION_80_CONFIG.minVolSpike15m;

    // 2. Stage 9.1 PRECISION CLEAN_BREAKOUT: 18-bar box break + >=0.8 ATR body + >=1.8x vol
    const res18 = Math.max(...prev18.map((k) => k.high));
    const sup18 = Math.min(...prev18.map((k) => k.low));
    const bodyAtr = Math.abs(bar.close - bar.open) / atr14;
    const stretchUp = ema21[i] > 0 ? ((bar.close - ema21[i]) / ema21[i]) * 100 : 0;
    const stretchDn = ema21[i] > 0 ? ((ema21[i] - bar.close) / ema21[i]) * 100 : 0;

    const longBreakout =
      !longMeanRev &&
      !shortMeanRev &&
      ema9[i] > ema21[i] &&
      ema21[i] > ema50[i] &&
      ema21[i] > ema21[Math.max(0, i - 3)] &&
      bar.close > res18 &&
      bar.close > bar.open &&
      bodyAtr >= PRECISION_BREAKOUT_CONFIG.minBodyAtrRatio &&
      volSpike >= PRECISION_BREAKOUT_CONFIG.minVolSpike15m &&
      adx >= PRECISION_BREAKOUT_CONFIG.minAdx15m &&
      atrPct <= PRECISION_BREAKOUT_CONFIG.maxAtrPct &&
      rsi >= PRECISION_BREAKOUT_CONFIG.longRsiMin &&
      rsi <= PRECISION_BREAKOUT_CONFIG.longRsiMax &&
      stretchUp >= 0 &&
      stretchUp <= PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct;

    const shortBreakout =
      !longMeanRev &&
      !shortMeanRev &&
      !longBreakout &&
      ema9[i] < ema21[i] &&
      ema21[i] < ema50[i] &&
      ema21[i] < ema21[Math.max(0, i - 3)] &&
      bar.close < sup18 &&
      bar.close < bar.open &&
      bodyAtr >= PRECISION_BREAKOUT_CONFIG.minBodyAtrRatio &&
      volSpike >= PRECISION_BREAKOUT_CONFIG.minVolSpike15m &&
      adx >= PRECISION_BREAKOUT_CONFIG.minAdx15m &&
      atrPct <= PRECISION_BREAKOUT_CONFIG.maxAtrPct &&
      rsi >= PRECISION_BREAKOUT_CONFIG.shortRsiMin &&
      rsi <= PRECISION_BREAKOUT_CONFIG.shortRsiMax &&
      stretchDn >= 0 &&
      stretchDn <= PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct;

    if (!longMeanRev && !shortMeanRev && !longBreakout && !shortBreakout) {
      i++;
      continue;
    }

    const direction: "LONG" | "SHORT" = longMeanRev || longBreakout ? "LONG" : "SHORT";
    const strategy: BacktestTrade["strategy"] =
      longBreakout || shortBreakout ? "CLEAN_BREAKOUT" : "MEAN_REV_TREND";
    const cfg = strategy === "CLEAN_BREAKOUT" ? PRECISION_BREAKOUT_CONFIG : PRECISION_80_CONFIG;
    const tp1Weight = cfg.tp1Weight;
    const tp2Weight = cfg.tp2Weight;

    const entryPrice = bar.close;
    const slMin = cfg.slMinPct / 100;
    const slMax = cfg.slMaxPct / 100;
    let stopLoss: number;
    let risk: number;
    let tp1: number;
    let tp2: number;
    let softSl: number;
    let trailTrigger: number;
    let trailSl: number;

    if (direction === "LONG") {
      const recentLow = Math.min(...klines.slice(Math.max(0, i - 19), i + 1).map((k) => k.low));
      const atrStop = entryPrice - Math.max(atr14 * cfg.slAtrMult, entryPrice * slMin);
      const supStop = recentLow * 0.996;
      stopLoss = Math.min(Math.max(entryPrice * (1 - slMax), Math.min(atrStop, supStop)), entryPrice * (1 - slMin));
      risk = Math.max(entryPrice - stopLoss, entryPrice * 0.008);
      tp1 = entryPrice + risk * cfg.tp1R;
      tp2 = entryPrice + risk * cfg.tp2R;
      softSl = entryPrice + risk * cfg.postTp1SlR;
      trailTrigger = entryPrice + risk * cfg.trailTriggerR;
      trailSl = entryPrice + risk * cfg.trailLockR;
    } else {
      const recentHigh = Math.max(...klines.slice(Math.max(0, i - 19), i + 1).map((k) => k.high));
      const atrStop = entryPrice + Math.max(atr14 * cfg.slAtrMult, entryPrice * slMin);
      const resStop = recentHigh * 1.004;
      stopLoss = Math.max(Math.min(entryPrice * (1 + slMax), Math.max(atrStop, resStop)), entryPrice * (1 + slMin));
      risk = Math.max(stopLoss - entryPrice, entryPrice * 0.008);
      tp1 = entryPrice - risk * cfg.tp1R;
      tp2 = entryPrice - risk * cfg.tp2R;
      softSl = entryPrice - risk * cfg.postTp1SlR;
      trailTrigger = entryPrice - risk * cfg.trailTriggerR;
      trailSl = entryPrice - risk * cfg.trailLockR;
    }

    const dirPct = (px: number) =>
      direction === "SHORT"
        ? ((entryPrice - px) / entryPrice) * 100
        : ((px - entryPrice) / entryPrice) * 100;

    const tp1Pct = dirPct(tp1);
    const tp2Pct = dirPct(tp2);

    let activeSl = stopLoss;
    let tp1Hit = false;
    let trailStep2 = false;
    let outcome: BacktestTrade["outcome"] = "EXPIRED";
    let exitIdx = Math.min(i + 48, klines.length - 1);
    let exitPrice = closes[exitIdx];
    let realizedPnlPct = dirPct(exitPrice);

    for (let j = i + 1; j <= Math.min(i + 48, klines.length - 1); j++) {
      const candle = klines[j];
      const hitSl = direction === "SHORT" ? candle.high >= activeSl : candle.low <= activeSl;
      const hitTp2 = direction === "SHORT" ? candle.low <= tp2 : candle.high >= tp2;
      const hitTrail = direction === "SHORT" ? candle.low <= trailTrigger : candle.high >= trailTrigger;
      const hitTp1 = direction === "SHORT" ? candle.low <= tp1 : candle.high >= tp1;

      // Conservative order: SL checked before TP if both touched inside same bar
      if (hitSl) {
        exitIdx = j;
        exitPrice = activeSl;
        const slPct = dirPct(activeSl);
        if (tp1Hit) {
          realizedPnlPct = tp1Weight * tp1Pct + tp2Weight * slPct;
          outcome = realizedPnlPct > 0 ? "TP_HIT" : "SL_HIT";
        } else {
          realizedPnlPct = slPct;
          outcome = "SL_HIT";
        }
        break;
      }

      if (hitTp2) {
        exitIdx = j;
        exitPrice = tp2;
        outcome = "TP_HIT";
        realizedPnlPct = tp1Weight * tp1Pct + tp2Weight * tp2Pct;
        break;
      }

      if (!tp1Hit && hitTp1) {
        tp1Hit = true;
        if (hitTrail) {
          trailStep2 = true;
          activeSl = trailSl;
        } else {
          activeSl = softSl;
        }
      } else if (tp1Hit && !trailStep2 && hitTrail) {
        trailStep2 = true;
        activeSl = trailSl;
      }
    }

    if (outcome === "EXPIRED") {
      const remPct = dirPct(exitPrice);
      realizedPnlPct = tp1Hit ? tp1Weight * tp1Pct + tp2Weight * remPct : remPct;
    }

    const pnlPct = Number(realizedPnlPct.toFixed(2));
    trades.push({
      entryIndex: i,
      exitIndex: exitIdx,
      direction,
      strategy,
      entryPrice,
      exitPrice,
      outcome,
      pnlPct
    });

    equity = equity * (1 + pnlPct / 100);
    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    i = exitIdx + (outcome === "SL_HIT" ? 8 : 4);
  }

  const wins = trades.filter((t) => t.pnlPct > 0).length;
  const losses = trades.filter((t) => t.pnlPct <= 0).length;
  const longTrades = trades.filter((t) => t.direction === "LONG").length;
  const shortTrades = trades.filter((t) => t.direction === "SHORT").length;
  const meanRevTrades = trades.filter((t) => t.strategy === "MEAN_REV_TREND").length;
  const breakoutTrades = trades.filter((t) => t.strategy === "CLEAN_BREAKOUT").length;
  const pullbackTrades = trades.length - breakoutTrades - meanRevTrades;
  const winRatePct = trades.length > 0 ? Number(((wins / trades.length) * 100).toFixed(1)) : 0;
  const netPnlPct = Number((equity - 100).toFixed(2));

  return {
    symbol,
    interval: "15m",
    candlesAnalyzed: klines.length,
    totalTrades: trades.length,
    longTrades,
    shortTrades,
    meanRevTrades,
    pullbackTrades,
    breakoutTrades,
    wins,
    losses,
    winRatePct,
    netPnlPct,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    trades: trades.slice(-20),
    generatedAt: new Date().toISOString()
  };
}

export async function runHistoricalBacktest(
  rawSymbol: string,
  limit = 240
): Promise<BacktestResult> {
  const symbol = rawSymbol.toUpperCase().trim();
  if (isFilteredOutSymbol(symbol)) {
    throw new Error(`Symbol ${symbol} is filtered out (stablecoin, leveraged token, or non-USDT).`);
  }

  const safeLimit = Math.max(80, Math.min(500, limit));
  const klines = await fetchMexcKlines(symbol, "15m", safeLimit);
  return runBacktestOnKlines(symbol, klines);
}
