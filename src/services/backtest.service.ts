import { fetchMexcKlines, MexcKline } from "./mexcClient.service";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import { calcAdxSeries } from "../agents/technician.agent";

// =============================================================================
// STAGE 8.0 — SYNCHRONIZED HISTORICAL BACKTEST ENGINE
// Matches live Stage 6.2 / Stage 8.0 rules:
// - Dual-Direction: LONG (Pullback-Reclaim + Clean Breakout) & 1x SHORT (Rally-Rejection + Clean Breakdown)
// - ADX(14) >= 20 chop filter
// - Asymmetric Wall Street Exit Math: 60% @ TP1 (1.8R) + soft 0.2R SL -> 2.3R triggers +0.5R trail -> 40% @ TP2 (3.0R)
// =============================================================================

export interface BacktestTrade {
  entryIndex: number;
  exitIndex: number;
  direction: "LONG" | "SHORT";
  strategy: "PULLBACK_RECLAIM" | "RALLY_REJECTION" | "CLEAN_BREAKOUT";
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

const TP1_WEIGHT = 0.6;
const TP2_WEIGHT = 0.4;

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

    if (adx < 20) {
      i++;
      continue;
    }

    let atrSum = 0;
    for (let k = i - 13; k <= i; k++) atrSum += trs[k];
    const atr14 = atrSum / 14;
    if (atr14 <= 0) {
      i++;
      continue;
    }

    const prev18 = klines.slice(Math.max(0, i - 18), i);
    const avgVol18 =
      prev18.reduce((s, k) => s + (k.quoteAssetVolume > 0 ? k.quoteAssetVolume : k.volume), 0) /
      Math.max(prev18.length, 1);
    const barVol = bar.quoteAssetVolume > 0 ? bar.quoteAssetVolume : bar.volume;
    const volSpike = avgVol18 > 0 ? barVol / avgVol18 : 1;
    const bodyAtrRatio = Math.abs(bar.close - bar.open) / atr14;

    const stretchAbovePct = ema21[i] > 0 ? ((bar.close - ema21[i]) / ema21[i]) * 100 : 0;
    const stretchBelowPct = ema21[i] > 0 ? ((ema21[i] - bar.close) / ema21[i]) * 100 : 0;

    // 1. LONG Pullback-Reclaim
    const bullRibbon = ema9[i] > ema21[i] && ema21[i] > ema50[i] && ema21[i] > ema21[i - 3];
    const dipLow = Math.min(bar.low, prev.low);
    const longPullback =
      bullRibbon &&
      dipLow <= ema9[i] * 1.004 &&
      dipLow >= ema50[i] * 0.995 &&
      bar.close > ema9[i] &&
      bar.close > bar.open &&
      rsi >= 42 &&
      rsi <= 60 &&
      stretchAbovePct >= 0 &&
      stretchAbovePct <= 2.4 &&
      volSpike >= 1.0;

    // 2. LONG Clean Breakout
    const res18 = Math.max(...prev18.map((k) => k.high));
    const longBreakout =
      !longPullback &&
      bullRibbon &&
      bar.close > res18 &&
      bar.close > bar.open &&
      bodyAtrRatio >= 0.6 &&
      volSpike >= 1.5 &&
      rsi >= 52 &&
      rsi <= 68 &&
      stretchAbovePct >= 0 &&
      stretchAbovePct <= 3.0;

    // 3. SHORT Rally-Rejection (1x)
    const bearRibbon = ema9[i] < ema21[i] && ema21[i] < ema50[i] && ema21[i] < ema21[i - 3];
    const bounceHigh = Math.max(bar.high, prev.high);
    const shortRally =
      !longPullback &&
      !longBreakout &&
      bearRibbon &&
      bounceHigh >= ema9[i] * 0.996 &&
      bounceHigh <= ema50[i] * 1.005 &&
      bar.close < ema9[i] &&
      bar.close < bar.open &&
      rsi >= 40 &&
      rsi <= 58 &&
      stretchBelowPct >= 0 &&
      stretchBelowPct <= 2.4 &&
      volSpike >= 1.0;

    // 4. SHORT Clean Breakdown (1x)
    const sup18 = Math.min(...prev18.map((k) => k.low));
    const shortBreakdown =
      !longPullback &&
      !longBreakout &&
      !shortRally &&
      bearRibbon &&
      bar.close < sup18 &&
      bar.close < bar.open &&
      bodyAtrRatio >= 0.6 &&
      volSpike >= 1.5 &&
      rsi >= 32 &&
      rsi <= 48 &&
      stretchBelowPct >= 0 &&
      stretchBelowPct <= 3.0;

    if (!longPullback && !longBreakout && !shortRally && !shortBreakdown) {
      i++;
      continue;
    }

    const direction: "LONG" | "SHORT" = longPullback || longBreakout ? "LONG" : "SHORT";
    const strategy: BacktestTrade["strategy"] =
      longBreakout || shortBreakdown
        ? "CLEAN_BREAKOUT"
        : direction === "SHORT"
          ? "RALLY_REJECTION"
          : "PULLBACK_RECLAIM";

    const entryPrice = bar.close;
    let stopLoss: number;
    let risk: number;
    let tp1: number;
    let tp2: number;
    let softSl: number;
    let trailTrigger: number;
    let trailSl: number;

    if (direction === "LONG") {
      const recentLow = Math.min(...klines.slice(i - 9, i + 1).map((k) => k.low));
      const atrStop = entryPrice - Math.max(atr14 * 1.8, entryPrice * 0.016);
      const supStop = recentLow * 0.996;
      stopLoss = Math.min(Math.max(entryPrice * 0.975, Math.min(atrStop, supStop)), entryPrice * 0.984);
      risk = Math.max(entryPrice - stopLoss, entryPrice * 0.008);
      tp1 = entryPrice + risk * 1.8;
      tp2 = entryPrice + risk * 3.0;
      softSl = entryPrice - risk * 0.2;
      trailTrigger = entryPrice + risk * 2.3;
      trailSl = entryPrice + risk * 0.5;
    } else {
      const recentHigh = Math.max(...klines.slice(i - 9, i + 1).map((k) => k.high));
      const atrStop = entryPrice + Math.max(atr14 * 1.8, entryPrice * 0.016);
      const resStop = recentHigh * 1.004;
      stopLoss = Math.max(Math.min(entryPrice * 1.025, Math.max(atrStop, resStop)), entryPrice * 1.016);
      risk = Math.max(stopLoss - entryPrice, entryPrice * 0.008);
      tp1 = entryPrice - risk * 1.8;
      tp2 = entryPrice - risk * 3.0;
      softSl = entryPrice + risk * 0.2;
      trailTrigger = entryPrice - risk * 2.3;
      trailSl = entryPrice - risk * 0.5;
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
          realizedPnlPct = TP1_WEIGHT * tp1Pct + TP2_WEIGHT * slPct;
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
        realizedPnlPct = TP1_WEIGHT * tp1Pct + TP2_WEIGHT * tp2Pct;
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
      realizedPnlPct = tp1Hit ? TP1_WEIGHT * tp1Pct + TP2_WEIGHT * remPct : remPct;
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
  const breakoutTrades = trades.filter((t) => t.strategy === "CLEAN_BREAKOUT").length;
  const pullbackTrades = trades.length - breakoutTrades;
  const winRatePct = trades.length > 0 ? Number(((wins / trades.length) * 100).toFixed(1)) : 0;
  const netPnlPct = Number((equity - 100).toFixed(2));

  return {
    symbol,
    interval: "15m",
    candlesAnalyzed: klines.length,
    totalTrades: trades.length,
    longTrades,
    shortTrades,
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
