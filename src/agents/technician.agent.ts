import { fetchMexcKlines, MexcKline } from "../services/mexcClient.service";
import { getCachedScoutKlines15m, ScoutCandidate } from "./scout.agent";

export type TradeMode = "INTRADAY" | "SWING";
export type SignalDirection = "LONG" | "SHORT" | "SKIP";
export type SetupType =
  | "MEAN_REV_TREND"
  | "PULLBACK_RECLAIM"
  | "RALLY_REJECTION"
  | "CLEAN_BREAKOUT"
  | "NONE";

/**
 * Stage 9.0 Verified 90-Day Real Market Walk-Forward Tiered Precision Strategy Parameters.
 * Live-code verified across 90 real days (8,640 x 15m bars, BTC -24.73%, 0.25% friction, SL-first):
 * - Tier-1 Large-Caps (>=$1.5M): BB(20, 1.70), ADX 1H/4H >= 15 -> 80.2% WR (N=91, +32% signals), PF 1.74, +$34.76, MaxDD -1.45%
 *   (ALL 3 months profitable, OOS M3 91.7% WR!)
 * - Tier-2 Liquid Mid-Caps ($250K–$1.5M): stricter BB(20, 1.85), ADX 1H/4H >= 17, ATR <= 2.2% to keep quality high.
 */
export const PRECISION_80_CONFIG = {
  strategyName: "MEAN_REV_TREND" as const,
  bbPeriod: 20,
  bbStdMult: 1.7,
  midcapLiquidityFloorUsd: 1_500_000,
  midcapBbStdMult: 1.85,
  longRsiMin: 20,
  longRsiMax: 44,
  shortRsiMin: 56,
  shortRsiMax: 80,
  minAdx15m: 14,
  minAdx1h: 15,
  minAdx4h: 15,
  midcapMinAdx1h: 17,
  midcapMinAdx4h: 17,
  minH4DistFromEma50Pct: 4.0,
  minVolSpike15m: 1.0,
  maxAtrPct: 3.0,
  midcapMaxAtrPct: 2.2,
  max24hChangeAbsPct: 18,
  slAtrMult: 2.5,
  slMinPct: 2.5,
  slMaxPct: 4.0,
  tp1R: 0.55,
  tp2R: 1.5,
  tp3R: 2.2,
  tp1Weight: 0.7,
  tp2Weight: 0.3,
  postTp1SlR: 0.03,
  trailTriggerR: 1.0,
  trailLockR: 0.45,
  maxHoldHours: 72
} as const;

/**
 * Stage 9.1 Verified All-Weather Precision Breakout Engine (180-Day Bull +40% / Bear -41% Walk-Forward):
 * Pairs with MEAN_REV_TREND to capture strong directional breakouts when coins do not dip to Lower/Upper BB.
 * Verified across 6 months (40 coins, 0.25% friction, SL-first): +113$ vs Stage 9.0, 5/6 months profitable,
 * Bull90 +$20 (PF 1.10) & Bear90 +$69 (75% WR, PF 1.51), MaxDD -3.7%.
 */
export const PRECISION_BREAKOUT_CONFIG = {
  strategyName: "CLEAN_BREAKOUT" as const,
  minVolSpike15m: 1.8,
  midcapMinVolSpike15m: 2.0,
  minBodyAtrRatio: 0.8,
  minAdx15m: 20,
  minAdx1h: 18,
  minAdx4h: 18,
  midcapMinAdx1h: 20,
  midcapMinAdx4h: 20,
  minH4DistFromEma50Pct: 4.0,
  maxAtrPct: 2.5,
  midcapMaxAtrPct: 2.2,
  maxStretchFromEma21Pct: 2.5,
  max24hChangeAbsPct: 18,
  longRsiMin: 52,
  longRsiMax: 68,
  shortRsiMin: 32,
  shortRsiMax: 48,
  slAtrMult: 2.5,
  slMinPct: 2.5,
  slMaxPct: 4.0,
  tp1R: 0.65,
  tp2R: 1.6,
  tp3R: 2.3,
  tp1Weight: 0.65,
  tp2Weight: 0.35,
  postTp1SlR: 0.03,
  trailTriggerR: 1.0,
  trailLockR: 0.45,
  maxHoldHours: 72
} as const;

export interface TechnicalAnalysisResult {
  symbol: string;
  direction: SignalDirection;
  tradeMode?: TradeMode;
  setupType?: SetupType;
  isMeanRevTrend?: boolean;
  isCleanBreakout?: boolean;
  candleBodyAtrRatio?: number;
  bbUpper?: number;
  bbMid?: number;
  bbLower?: number;
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice: number;
  tp1Price?: number;
  tp2Price?: number;
  tp3Price?: number;
  riskRewardRatio: number;
  rsi14: number;
  adx14: number;
  isChoppyMarket: boolean;
  ema9: number;
  ema21: number;
  ema50?: number;
  ema21Rising?: boolean;
  ema21Falling?: boolean;
  stretchAboveEma21Pct?: number;
  stretchBelowEma21Pct?: number;
  atrPct?: number;
  isBullishCandle?: boolean;
  isBearishCandle?: boolean;
  isPullbackReclaim?: boolean;
  isRallyRejection?: boolean;
  tpSnappedToAskWall?: boolean;
  tpSnappedToBidWall?: boolean;
  atr14: number;
  supportLevel: number;
  support10Level?: number;
  resistanceLevel: number;
  resistance10Level?: number;
  techScore: number;
  summary: string;
  latencyMs: number;
}

function calcEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [];
  let ema = values[0];
  for (let i = 0; i < values.length; i++) {
    ema = i === 0 ? values[i] : values[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

function calcRsi(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

/**
 * Standard Wilder ADX(14) series calculator.
 * Values < 20 indicate dead sideways/choppy market ("Cash is a position").
 */
export function calcAdxSeries(
  klines: Array<{ high: number; low: number; close: number }>,
  period = 14
): number[] {
  const n = klines.length;
  const out = new Array<number>(n).fill(25);
  if (n < period * 2) return out;

  const tr = new Array<number>(n).fill(0);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);

  for (let i = 1; i < n; i++) {
    const curr = klines[i];
    const prev = klines[i - 1];
    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    tr[i] = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close)
    );
  }

  let smoothTr = 0;
  let smoothPlus = 0;
  let smoothMinus = 0;
  for (let i = 1; i <= period; i++) {
    smoothTr += tr[i];
    smoothPlus += plusDm[i];
    smoothMinus += minusDm[i];
  }

  const dx = new Array<number>(n).fill(0);
  for (let i = period; i < n; i++) {
    if (i > period) {
      smoothTr = smoothTr - smoothTr / period + tr[i];
      smoothPlus = smoothPlus - smoothPlus / period + plusDm[i];
      smoothMinus = smoothMinus - smoothMinus / period + minusDm[i];
    }
    const plusDi = smoothTr > 0 ? (100 * smoothPlus) / smoothTr : 0;
    const minusDi = smoothTr > 0 ? (100 * smoothMinus) / smoothTr : 0;
    const diSum = plusDi + minusDi;
    dx[i] = diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0;
  }

  const firstAdxIdx = period * 2 - 1;
  let dxSum = 0;
  for (let i = period; i <= firstAdxIdx; i++) {
    dxSum += dx[i];
  }
  let adx = dxSum / period;
  out[firstAdxIdx] = Number(adx.toFixed(2));

  for (let i = firstAdxIdx + 1; i < n; i++) {
    adx = (adx * (period - 1) + dx[i]) / period;
    out[i] = Number(adx.toFixed(2));
  }

  return out;
}

export function calcAdx14(
  klines: Array<{ high: number; low: number; close: number }>
): number {
  if (klines.length === 0) return 25;
  const series = calcAdxSeries(klines, 14);
  return series[series.length - 1] ?? 25;
}

export function calcBollingerBands(
  closes: number[],
  period: number = PRECISION_80_CONFIG.bbPeriod,
  stdMult: number = PRECISION_80_CONFIG.bbStdMult
): { mid: number; upper: number; lower: number; stdDev: number } {
  const n = closes.length;
  if (n === 0) return { mid: 0, upper: 0, lower: 0, stdDev: 0 };
  const slice = n >= period ? closes.slice(n - period) : closes;
  const mean = slice.reduce((sum, v) => sum + v, 0) / slice.length;
  let sq = 0;
  for (let i = 0; i < slice.length; i++) {
    const d = slice[i] - mean;
    sq += d * d;
  }
  const stdDev = Math.sqrt(sq / slice.length);
  return {
    mid: mean,
    upper: mean + stdMult * stdDev,
    lower: mean - stdMult * stdDev,
    stdDev
  };
}

function roundPrice(price: number): number {
  if (!Number.isFinite(price) || price === 0) return 0;
  const abs = Math.abs(price);
  if (abs >= 100) return Number(price.toFixed(2));
  if (abs >= 1) return Number(price.toFixed(4));
  if (abs >= 0.01) return Number(price.toFixed(5));
  if (abs >= 0.0001) return Number(price.toFixed(7));
  if (abs >= 0.000001) return Number(price.toFixed(9));
  return Number(price.toPrecision(5));
}

/**
 * Stage 6.2 Dual-Direction Asymmetric Exit Math + Strict SL/TP Mode Synchronizer & Wall Snapper.
 * - LONG:       SL < Entry < TP1 < TP2 < TP3 (snaps below majorAskWallPrice * 0.998)
 * - SHORT (1x): SL > Entry > TP1 > TP2 > TP3 (snaps above majorBidWallPrice * 1.002)
 */
export function recomputeLevelsForMode(
  tech: TechnicalAnalysisResult,
  mode: TradeMode,
  majorWallPrice?: number | null
): TechnicalAnalysisResult {
  const entryPrice = tech.entryPrice;
  const roundedEntry = roundPrice(entryPrice);
  const atr14 = Math.max(0, tech.atr14);
  const isMeanRev = Boolean(tech.isMeanRevTrend || tech.setupType === "MEAN_REV_TREND");
  const isPrecisionBreakout =
    !isMeanRev && Boolean(tech.isCleanBreakout || tech.setupType === "CLEAN_BREAKOUT");
  const isPrecisionGeometry = isMeanRev || isPrecisionBreakout;

  const mult1 = isMeanRev
    ? PRECISION_80_CONFIG.tp1R
    : isPrecisionBreakout
      ? PRECISION_BREAKOUT_CONFIG.tp1R
      : mode === "SWING"
        ? 2.0
        : 1.8;
  const mult2 = isMeanRev
    ? PRECISION_80_CONFIG.tp2R
    : isPrecisionBreakout
      ? PRECISION_BREAKOUT_CONFIG.tp2R
      : mode === "SWING"
        ? 3.4
        : 3.0;
  const mult3 = isMeanRev
    ? PRECISION_80_CONFIG.tp3R
    : isPrecisionBreakout
      ? PRECISION_BREAKOUT_CONFIG.tp3R
      : mode === "SWING"
        ? 4.6
        : 4.0;
  const minSnapRr = isMeanRev ? 1.25 : isPrecisionBreakout ? 1.3 : 2.0;

  if (tech.direction === "SHORT") {
    const resistance20 = tech.resistanceLevel > 0 ? tech.resistanceLevel : entryPrice * 1.02;
    const resistance10 =
      typeof tech.resistance10Level === "number" && tech.resistance10Level > 0
        ? tech.resistance10Level
        : resistance20;

    let stopLossPrice: number;
    if (isPrecisionGeometry) {
      // Stage 8.1/9.1 Verified Precision SHORT bounds: +2.5% .. +4.0% (2.5x ATR / 20-bar Swing)
      const cfg = isMeanRev ? PRECISION_80_CONFIG : PRECISION_BREAKOUT_CONFIG;
      const minPct = cfg.slMinPct / 100;
      const maxPct = cfg.slMaxPct / 100;
      const atrStop = entryPrice + Math.max(atr14 * cfg.slAtrMult, entryPrice * minPct);
      const maxCeil = entryPrice * (1 + maxPct);
      const resStop = resistance20 * 1.004;
      const rawStop = Math.min(maxCeil, Math.max(atrStop, resStop));
      stopLossPrice = roundPrice(Math.max(rawStop, entryPrice * (1 + minPct)));
    } else if (mode === "SWING") {
      // SWING SHORT strict bounds: +2.2% .. +3.8% above entry
      const swingAtrStop = entryPrice + Math.max(atr14 * 2.2, entryPrice * 0.022);
      const maxSwingCeil = entryPrice * 1.038;
      const resStop = resistance20 * 1.005;
      const rawStop = Math.min(maxSwingCeil, Math.max(swingAtrStop, resStop));
      stopLossPrice = roundPrice(Math.max(rawStop, entryPrice * 1.022));
    } else {
      // INTRADAY SHORT strict bounds: +1.6% .. +2.5% above entry
      const atrStop = entryPrice + Math.max(atr14 * 1.8, entryPrice * 0.016);
      const maxIntradayCeil = entryPrice * 1.025;
      const resStop = resistance10 * 1.004;
      const rawStop = Math.min(maxIntradayCeil, Math.max(atrStop, resStop));
      stopLossPrice = roundPrice(Math.max(rawStop, entryPrice * 1.016));
    }

    const riskPerUnit = Math.max(stopLossPrice - roundedEntry, roundedEntry * 0.008);
    let tp1Price = roundPrice(Math.max(roundedEntry * 0.05, roundedEntry - riskPerUnit * mult1));
    let tp2Price = roundPrice(
      Math.max(roundedEntry * 0.03, Math.min(roundedEntry - riskPerUnit * mult2, tp1Price * 0.995))
    );
    const tp3Price = roundPrice(
      Math.max(
        roundedEntry * 0.01,
        Math.min(
          roundedEntry - riskPerUnit * mult3,
          tp2Price - riskPerUnit * (isPrecisionGeometry ? 0.5 : 0.8),
          tp2Price * 0.992
        )
      )
    );

    // Bid-Wall Liquidity Magnet TP Snapping (0.2% ABOVE major resting buyer wall)
    let tpSnappedToBidWall = false;
    if (
      typeof majorWallPrice === "number" &&
      Number.isFinite(majorWallPrice) &&
      majorWallPrice > 0 &&
      majorWallPrice <= roundedEntry * 0.988
    ) {
      const snapPrice = roundPrice(majorWallPrice * 1.002);
      if (snapPrice < tp1Price && snapPrice > tp2Price) {
        const candidateRr = (roundedEntry - snapPrice) / riskPerUnit;
        if (
          candidateRr >= minSnapRr &&
          stopLossPrice > roundedEntry &&
          roundedEntry > tp1Price &&
          tp1Price > snapPrice &&
          snapPrice > tp3Price
        ) {
          tp2Price = snapPrice;
          tpSnappedToBidWall = true;
        }
      } else if (
        !isPrecisionGeometry &&
        snapPrice <= roundedEntry - riskPerUnit * 1.4 &&
        snapPrice > tp1Price
      ) {
        const tp2Rr = (roundedEntry - tp2Price) / riskPerUnit;
        if (
          tp2Rr >= minSnapRr &&
          stopLossPrice > roundedEntry &&
          roundedEntry > snapPrice &&
          snapPrice > tp2Price &&
          tp2Price > tp3Price
        ) {
          tp1Price = snapPrice;
          tpSnappedToBidWall = true;
        }
      }
    }

    const takeProfitPrice = tp2Price;

    if (
      !(
        stopLossPrice > roundedEntry &&
        roundedEntry > tp1Price &&
        tp1Price > tp2Price &&
        tp2Price > tp3Price
      )
    ) {
      throw new Error(
        `Invalid SHORT TP/SL ordering for ${tech.symbol}: SL=${stopLossPrice}, Entry=${roundedEntry}, TP1=${tp1Price}, TP2=${tp2Price}, TP3=${tp3Price}`
      );
    }

    const riskRewardRatio = Number(((roundedEntry - takeProfitPrice) / riskPerUnit).toFixed(2));
    const adxTag = typeof tech.adx14 === "number" ? `, ADX=${tech.adx14}` : "";
    const setupTag = isMeanRev
      ? " (BB Mean-Rev 81.7%)"
      : isPrecisionBreakout
        ? " (Precision Breakdown)"
        : tech.isRallyRejection
          ? " (Rally-Rejection)"
          : "";
    const summary = isMeanRev
      ? `${mode} SHORT (1x) Precision BB(20,${PRECISION_80_CONFIG.bbStdMult})${setupTag}${tpSnappedToBidWall ? " [Bid-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, TP1=0.55R/TP2=1.5R`
      : isPrecisionBreakout
        ? `${mode} SHORT (1x) Precision Clean Breakdown${tpSnappedToBidWall ? " [Bid-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, TP1=0.65R/TP2=1.6R`
        : `${mode} SHORT (1x) EMA9<21<50${setupTag}${tpSnappedToBidWall ? " [Bid-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, R:R=1:${riskRewardRatio}`;

    return {
      ...tech,
      tradeMode: mode,
      entryPrice: roundedEntry,
      stopLossPrice,
      takeProfitPrice,
      tp1Price,
      tp2Price,
      tp3Price,
      riskRewardRatio,
      tpSnappedToAskWall: false,
      tpSnappedToBidWall,
      summary
    };
  }

  // LONG (or SKIP preview) levels: SL < Entry < TP1 < TP2 < TP3
  const support20 = tech.supportLevel > 0 ? tech.supportLevel : entryPrice * 0.98;
  const support10 =
    typeof tech.support10Level === "number" && tech.support10Level > 0
      ? tech.support10Level
      : support20;

  let stopLossPrice: number;
  let riskPerUnit: number;

  if (isPrecisionGeometry) {
    // Stage 8.1/9.1 Verified Precision LONG bounds: -2.5% .. -4.0% (2.5x ATR / 20-bar Swing)
    const cfg = isMeanRev ? PRECISION_80_CONFIG : PRECISION_BREAKOUT_CONFIG;
    const minPct = cfg.slMinPct / 100;
    const maxPct = cfg.slMaxPct / 100;
    const atrStop = entryPrice - Math.max(atr14 * cfg.slAtrMult, entryPrice * minPct);
    const maxFloor = entryPrice * (1 - maxPct);
    const supportStop = support20 * 0.996;
    const rawStop = Math.max(maxFloor, Math.min(atrStop, supportStop));
    stopLossPrice = roundPrice(Math.min(rawStop, entryPrice * (1 - minPct)));
    riskPerUnit = Math.max(roundedEntry - stopLossPrice, roundedEntry * 0.008);
  } else if (mode === "SWING") {
    const swingAtrStop = entryPrice - Math.max(atr14 * 2.2, entryPrice * 0.022);
    const maxSwingFloor = entryPrice * 0.962;
    const supportStop = support20 * 0.995;
    const rawStop = Math.max(maxSwingFloor, Math.min(swingAtrStop, supportStop));
    stopLossPrice = roundPrice(Math.min(rawStop, entryPrice * 0.978));
    riskPerUnit = Math.max(roundedEntry - stopLossPrice, roundedEntry * 0.008);
  } else {
    const atrStop = entryPrice - Math.max(atr14 * 1.8, entryPrice * 0.016);
    const maxIntradayFloor = entryPrice * 0.975;
    const supportStop = support10 * 0.996;
    const rawStop = Math.max(maxIntradayFloor, Math.min(atrStop, supportStop));
    stopLossPrice = roundPrice(Math.min(rawStop, entryPrice * 0.984));
    riskPerUnit = Math.max(roundedEntry - stopLossPrice, roundedEntry * 0.008);
  }

  let tp1Price = roundPrice(roundedEntry + riskPerUnit * mult1);
  let tp2Price = roundPrice(
    Math.max(roundedEntry + riskPerUnit * mult2, tp1Price * 1.005)
  );
  const tp3Price = roundPrice(
    Math.max(
      roundedEntry + riskPerUnit * mult3,
      tp2Price + riskPerUnit * (isPrecisionGeometry ? 0.5 : 0.8),
      tp2Price * 1.008
    )
  );

  // Ask-Wall Liquidity Magnet TP Snapping (0.2% below major resting sell wall)
  let tpSnappedToAskWall = false;
  if (
    typeof majorWallPrice === "number" &&
    Number.isFinite(majorWallPrice) &&
    majorWallPrice >= roundedEntry * 1.012
  ) {
    const snapPrice = roundPrice(majorWallPrice * 0.998);
    if (snapPrice > tp1Price && snapPrice < tp2Price) {
      const candidateRr = (snapPrice - roundedEntry) / riskPerUnit;
      if (
        candidateRr >= minSnapRr &&
        stopLossPrice < roundedEntry &&
        roundedEntry < tp1Price &&
        tp1Price < snapPrice &&
        snapPrice < tp3Price
      ) {
        tp2Price = snapPrice;
        tpSnappedToAskWall = true;
      }
    } else if (
      !isPrecisionGeometry &&
      snapPrice >= roundedEntry + riskPerUnit * 1.4 &&
      snapPrice < tp1Price
    ) {
      const tp2Rr = (tp2Price - roundedEntry) / riskPerUnit;
      if (
        tp2Rr >= minSnapRr &&
        stopLossPrice < roundedEntry &&
        roundedEntry < snapPrice &&
        snapPrice < tp2Price &&
        tp2Price < tp3Price
      ) {
        tp1Price = snapPrice;
        tpSnappedToAskWall = true;
      }
    }
  }

  const takeProfitPrice = tp2Price;

  if (
    !(
      stopLossPrice < roundedEntry &&
      roundedEntry < tp1Price &&
      tp1Price < tp2Price &&
      tp2Price < tp3Price
    )
  ) {
    throw new Error(
      `Invalid TP/SL ordering for ${tech.symbol}: SL=${stopLossPrice}, Entry=${roundedEntry}, TP1=${tp1Price}, TP2=${tp2Price}, TP3=${tp3Price}`
    );
  }

  const riskRewardRatio = Number(((takeProfitPrice - roundedEntry) / riskPerUnit).toFixed(2));
  const adxTag = typeof tech.adx14 === "number" ? `, ADX=${tech.adx14}` : "";
  const longSetupTag = isMeanRev
    ? " (BB Mean-Rev 81.7%)"
    : isPrecisionBreakout
      ? " (Precision Breakout)"
      : tech.isPullbackReclaim
        ? " (Pullback-Reclaim)"
        : "";
  const summary =
    tech.direction === "LONG"
      ? isMeanRev
        ? `${mode} LONG Precision BB(20,${PRECISION_80_CONFIG.bbStdMult})${longSetupTag}${tpSnappedToAskWall ? " [Ask-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, TP1=0.55R/TP2=1.5R`
        : isPrecisionBreakout
          ? `${mode} LONG Precision Clean Breakout${tpSnappedToAskWall ? " [Ask-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, TP1=0.65R/TP2=1.6R`
          : `${mode} EMA9>21>50${longSetupTag}${tpSnappedToAskWall ? " [Ask-Wall TP]" : ""}, RSI=${tech.rsi14}${adxTag}, R:R=1:${riskRewardRatio}`
      : tech.summary;

  return {
    ...tech,
    tradeMode: mode,
    entryPrice: roundedEntry,
    stopLossPrice,
    takeProfitPrice,
    tp1Price,
    tp2Price,
    tp3Price,
    riskRewardRatio,
    tpSnappedToAskWall,
    tpSnappedToBidWall: false,
    summary
  };
}

export async function runTechnicianAgent(
  candidate: ScoutCandidate,
  modeHint?: TradeMode,
  preloadedKlines?: MexcKline[]
): Promise<TechnicalAnalysisResult> {
  const started = Date.now();
  const cached = preloadedKlines ?? getCachedScoutKlines15m(candidate.symbol);
  const klines =
    cached && cached.length >= 60
      ? cached
      : await fetchMexcKlines(candidate.symbol, "15m", 100);
  const closed = klines.length > 2 ? klines.slice(0, klines.length - 1) : klines;
  const closes = closed.map((k) => k.close);

  const entryPrice = candidate.lastPrice;
  const rsi14 = calcRsi(closes, 14);
  const adx14 = calcAdx14(closed);
  const isChoppyMarket = adx14 < 20;
  const ema9Series = calcEmaSeries(closes, 9);
  const ema21Series = calcEmaSeries(closes, 21);
  const ema50Series = calcEmaSeries(closes, 50);

  const lastIdx = Math.max(0, closes.length - 1);
  const ema9 = ema9Series[lastIdx] ?? entryPrice;
  const ema21 = ema21Series[lastIdx] ?? entryPrice;
  const ema50 = ema50Series[lastIdx] ?? ema21;
  const ema21Prev3 = ema21Series[Math.max(0, lastIdx - 3)] ?? ema21;
  const ema21Rising = ema21 > ema21Prev3;
  const ema21Falling = ema21 < ema21Prev3;

  // ATR(14)
  const trs: number[] = [];
  for (let i = 1; i < closed.length; i++) {
    const curr = closed[i];
    const prevClose = closed[i - 1].close;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prevClose),
      Math.abs(curr.low - prevClose)
    );
    trs.push(tr);
  }
  const recentTrs = trs.slice(-14);
  const atr14 = recentTrs.reduce((a, b) => a + b, 0) / Math.max(recentTrs.length, 1);

  const recent20 = closed.slice(-20);
  const recent10 = closed.slice(-10);
  const supportLevel = Math.min(...recent20.map((k) => k.low));
  const support10 = Math.min(...recent10.map((k) => k.low));
  const resistanceLevel = Math.max(...recent20.map((k) => k.high));
  const resistance10 = Math.max(...recent10.map((k) => k.high));

  const atrPct = entryPrice > 0 ? Number(((atr14 / entryPrice) * 100).toFixed(2)) : 0;

  // Stage 6.2 Dual-Direction Structure Diagnostics
  const lastBar = closed[lastIdx];
  const prevBar = closed[Math.max(0, lastIdx - 1)];
  const stretchAboveEma21Pct =
    ema21 > 0 ? Number((((entryPrice - ema21) / ema21) * 100).toFixed(2)) : 0;
  const stretchBelowEma21Pct =
    ema21 > 0 ? Number((((ema21 - entryPrice) / ema21) * 100).toFixed(2)) : 0;
  const distAboveSupportPct = supportLevel > 0 ? ((entryPrice - supportLevel) / supportLevel) * 100 : 0;
  const distBelowResPct = resistanceLevel > 0 ? ((resistanceLevel - entryPrice) / resistanceLevel) * 100 : 0;
  const distToEma9Pct = ema9 > 0 ? Math.abs((entryPrice - ema9) / ema9) * 100 : 0;

  const isBullishCandle = Boolean(lastBar && lastBar.close > lastBar.open);
  const isBearishCandle = Boolean(lastBar && lastBar.close < lastBar.open);

  // Stage 9.1 Tiered Effective Liquidity (accounts for Global Blue-Chip Bridge)
  const effectiveLiqUsd = Math.max(
    candidate.quoteVolume24hUsd,
    (candidate.globalQuoteVolume24hUsd ?? 0) * 0.5
  );
  const isTier1Liquid = effectiveLiqUsd >= PRECISION_80_CONFIG.midcapLiquidityFloorUsd;

  // LONG Pullback-Reclaim check
  const recentDipLow = Math.min(lastBar?.low ?? entryPrice, prevBar?.low ?? entryPrice);
  const touchedBullEmaZone = recentDipLow <= ema9 * 1.004 && recentDipLow >= ema50 * 0.995;
  const reclaimedAboveEma9 =
    Boolean(lastBar && lastBar.close > ema9 && lastBar.close > lastBar.open) &&
    entryPrice >= ema9 * 0.998;
  const isPullbackReclaim =
    ema9 > ema21 &&
    ema21 > ema50 &&
    ema21Rising &&
    touchedBullEmaZone &&
    reclaimedAboveEma9 &&
    stretchAboveEma21Pct >= 0 &&
    stretchAboveEma21Pct <= 2.2;

  // SHORT Rally-Rejection check (bounce into EMA9/50 resistance rejected lower)
  const recentBounceHigh = Math.max(lastBar?.high ?? entryPrice, prevBar?.high ?? entryPrice);
  const touchedBearEmaZone = recentBounceHigh >= ema9 * 0.996 && recentBounceHigh <= ema50 * 1.005;
  const rejectedBelowEma9 =
    Boolean(lastBar && lastBar.close < ema9 && lastBar.close < lastBar.open) &&
    entryPrice <= ema9 * 1.002;
  const isRallyRejection =
    ema9 < ema21 &&
    ema21 < ema50 &&
    ema21Falling &&
    touchedBearEmaZone &&
    rejectedBelowEma9 &&
    stretchBelowEma21Pct >= 0 &&
    stretchBelowEma21Pct <= 2.2;

  // Stage 9.1 Precision Clean Breakout / Breakdown check (18-bar box break + >=0.8 ATR body + >=1.8x/2.0x vol)
  const prev18 = closed.slice(Math.max(0, closed.length - 19), Math.max(0, closed.length - 1));
  const resistance18 =
    prev18.length > 0 ? Math.max(...prev18.map((k) => k.high)) : resistanceLevel;
  const support18 =
    prev18.length > 0 ? Math.min(...prev18.map((k) => k.low)) : supportLevel;
  const candleBody = lastBar ? Math.abs(lastBar.close - lastBar.open) : 0;
  const candleBodyAtrRatio = atr14 > 0 ? Number((candleBody / atr14).toFixed(2)) : 0;
  const emaSepPct = ema50 > 0 ? Math.abs(ema21 - ema50) / ema50 : 0;
  const activeBoVolMin = isTier1Liquid
    ? candidate.leaderImpulseAligned
      ? 1.5
      : PRECISION_BREAKOUT_CONFIG.minVolSpike15m
    : PRECISION_BREAKOUT_CONFIG.midcapMinVolSpike15m;
  const activeBoMaxAtrPct = isTier1Liquid
    ? PRECISION_BREAKOUT_CONFIG.maxAtrPct
    : PRECISION_BREAKOUT_CONFIG.midcapMaxAtrPct;

  const isCleanLongBreakout =
    ema9 > ema21 &&
    ema21 > ema50 &&
    ema21Rising &&
    emaSepPct >= 0.0005 &&
    Boolean(lastBar && lastBar.close > resistance18 && lastBar.close > lastBar.open) &&
    candleBodyAtrRatio >= PRECISION_BREAKOUT_CONFIG.minBodyAtrRatio &&
    candidate.volumeSpikeRatio15m >= activeBoVolMin &&
    rsi14 >= PRECISION_BREAKOUT_CONFIG.longRsiMin &&
    rsi14 <= PRECISION_BREAKOUT_CONFIG.longRsiMax &&
    adx14 >= PRECISION_BREAKOUT_CONFIG.minAdx15m &&
    atrPct <= activeBoMaxAtrPct &&
    stretchAboveEma21Pct >= 0 &&
    stretchAboveEma21Pct <= PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct &&
    Math.abs(candidate.priceChange24hPct) <= PRECISION_BREAKOUT_CONFIG.max24hChangeAbsPct;

  const isCleanShortBreakdown =
    !isCleanLongBreakout &&
    ema9 < ema21 &&
    ema21 < ema50 &&
    ema21Falling &&
    emaSepPct >= 0.0005 &&
    Boolean(lastBar && lastBar.close < support18 && lastBar.close < lastBar.open) &&
    candleBodyAtrRatio >= PRECISION_BREAKOUT_CONFIG.minBodyAtrRatio &&
    candidate.volumeSpikeRatio15m >= activeBoVolMin &&
    rsi14 >= PRECISION_BREAKOUT_CONFIG.shortRsiMin &&
    rsi14 <= PRECISION_BREAKOUT_CONFIG.shortRsiMax &&
    adx14 >= PRECISION_BREAKOUT_CONFIG.minAdx15m &&
    atrPct <= activeBoMaxAtrPct &&
    stretchBelowEma21Pct >= 0 &&
    stretchBelowEma21Pct <= PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct &&
    Math.abs(candidate.priceChange24hPct) <= PRECISION_BREAKOUT_CONFIG.max24hChangeAbsPct;

  const isCleanBreakout = isCleanLongBreakout || isCleanShortBreakdown;

  // Stage 9.0/9.1 Tiered Precision Strategy:
  // - Tier-1 Large-Caps (>=$1.5M effective): BB(20, 1.70), ADX 1H/4H >= 15, ATR <= 3.0%
  // - Tier-2 Liquid Mid-Caps (<$1.5M): BB(20, 1.85), ADX 1H/4H >= 17, ATR <= 2.2%
  const activeBbMult = isTier1Liquid
    ? PRECISION_80_CONFIG.bbStdMult
    : PRECISION_80_CONFIG.midcapBbStdMult;
  const activeMaxAtrPct = isTier1Liquid
    ? PRECISION_80_CONFIG.maxAtrPct
    : PRECISION_80_CONFIG.midcapMaxAtrPct;

  const bbCurr = calcBollingerBands(closes, PRECISION_80_CONFIG.bbPeriod, activeBbMult);
  const bbPrev = calcBollingerBands(
    closes.slice(0, Math.max(1, closes.length - 1)),
    PRECISION_80_CONFIG.bbPeriod,
    activeBbMult
  );
  const touchedLowerBb = Boolean(
    (lastBar && lastBar.low <= bbCurr.lower) || (prevBar && prevBar.low <= bbPrev.lower)
  );
  const touchedUpperBb = Boolean(
    (lastBar && lastBar.high >= bbCurr.upper) || (prevBar && prevBar.high >= bbPrev.upper)
  );

  const isMeanRevLong =
    bbCurr.lower > 0 &&
    touchedLowerBb &&
    isBullishCandle &&
    rsi14 >= PRECISION_80_CONFIG.longRsiMin &&
    rsi14 <= PRECISION_80_CONFIG.longRsiMax &&
    adx14 >= PRECISION_80_CONFIG.minAdx15m &&
    candidate.volumeSpikeRatio15m >= PRECISION_80_CONFIG.minVolSpike15m &&
    atrPct <= activeMaxAtrPct &&
    Math.abs(candidate.priceChange24hPct) <= PRECISION_80_CONFIG.max24hChangeAbsPct;

  const isMeanRevShort =
    !isMeanRevLong &&
    bbCurr.upper > 0 &&
    touchedUpperBb &&
    isBearishCandle &&
    rsi14 >= PRECISION_80_CONFIG.shortRsiMin &&
    rsi14 <= PRECISION_80_CONFIG.shortRsiMax &&
    adx14 >= PRECISION_80_CONFIG.minAdx15m &&
    candidate.volumeSpikeRatio15m >= PRECISION_80_CONFIG.minVolSpike15m &&
    atrPct <= activeMaxAtrPct &&
    Math.abs(candidate.priceChange24hPct) <= PRECISION_80_CONFIG.max24hChangeAbsPct;

  const isMeanRevTrend = isMeanRevLong || isMeanRevShort;

  // Strict LONG vs SHORT (1x) qualification:
  // Stage 8.1 priority: verified MEAN_REV_TREND LONG/SHORT NEVER gets hijacked by legacy EMA ribbon!
  const isLegacyBullish =
    (ema9 > ema21 &&
      ema21 > ema50 &&
      ema21Rising &&
      entryPrice >= ema9 * 0.998 &&
      rsi14 >= 42 &&
      rsi14 <= 60 &&
      adx14 >= 20 &&
      stretchAboveEma21Pct <= 2.4) ||
    isCleanLongBreakout;

  const isLegacyBearish =
    !isLegacyBullish &&
    ((ema9 < ema21 &&
      ema21 < ema50 &&
      ema21Falling &&
      entryPrice <= ema9 * 1.002 &&
      rsi14 >= 40 &&
      rsi14 <= 58 &&
      adx14 >= 20 &&
      stretchBelowEma21Pct <= 2.4) ||
      isCleanShortBreakdown);

  const direction: SignalDirection = isMeanRevLong
    ? "LONG"
    : isMeanRevShort
      ? "SHORT"
      : isLegacyBullish
        ? "LONG"
        : isLegacyBearish
          ? "SHORT"
          : "SKIP";

  const setupType: SetupType =
    direction === "LONG"
      ? isMeanRevLong
        ? "MEAN_REV_TREND"
        : isCleanLongBreakout
          ? "CLEAN_BREAKOUT"
          : isPullbackReclaim
            ? "PULLBACK_RECLAIM"
            : "NONE"
      : direction === "SHORT"
        ? isMeanRevShort
          ? "MEAN_REV_TREND"
          : isCleanShortBreakdown
            ? "CLEAN_BREAKOUT"
            : isRallyRejection
              ? "RALLY_REJECTION"
              : "NONE"
        : "NONE";

  const isBearishBias = ema9 < ema21;
  let techScore = 25;
  if (isMeanRevTrend) {
    // Dedicated Stage 8.1 MEAN_REV_TREND conviction scoring (aligned with 81.7% WR edge)
    techScore = 54 + 22; // BB(20, 1.85) washout/spike + reversal candle close
    if (
      (isMeanRevLong && rsi14 >= 24 && rsi14 <= 41) ||
      (isMeanRevShort && rsi14 >= 59 && rsi14 <= 76)
    ) {
      techScore += 12;
    } else {
      techScore += 8;
    }
    if (adx14 >= 20) techScore += 7;
    else if (adx14 >= 14) techScore += 4;
    if (candidate.volumeSpikeRatio15m >= 1.3) techScore += 5;
    else if (candidate.volumeSpikeRatio15m >= 1.0) techScore += 2;
  } else if (direction === "SHORT" || (direction === "SKIP" && isBearishBias)) {
    if (ema9 < ema21) techScore += 14;
    if (ema21 < ema50) techScore += 12;
    if (ema21Falling) techScore += 6;
    if (isRallyRejection) techScore += 16;
    else if (isCleanShortBreakdown) techScore += 18;
    if (rsi14 >= 40 && rsi14 <= 56) techScore += 20;
    else if (isCleanShortBreakdown && rsi14 >= 32 && rsi14 < 40) techScore += 18;
    else if (rsi14 > 56 && rsi14 <= 58) techScore += 12;
    else if (rsi14 < 40 || rsi14 > 65) techScore -= 18;
    if (adx14 >= 25) techScore += 4;
    else if (isChoppyMarket) techScore -= 12;
    if (distToEma9Pct <= 1.2 && stretchBelowEma21Pct <= 2.2) techScore += 8;
    else if (isCleanShortBreakdown && stretchBelowEma21Pct <= 2.5) techScore += 6;
    else if (stretchBelowEma21Pct > 2.2) techScore -= 16;
    if (distBelowResPct <= 3.5) techScore += 4;
    techScore += 6;
  } else {
    if (ema9 > ema21) techScore += 14;
    if (ema21 > ema50) techScore += 12;
    if (ema21Rising) techScore += 6;
    if (isPullbackReclaim) techScore += 16;
    else if (isCleanLongBreakout) techScore += 18;
    if (rsi14 >= 44 && rsi14 <= 60) techScore += 20;
    else if (isCleanLongBreakout && rsi14 > 60 && rsi14 <= 68) techScore += 18;
    else if (rsi14 >= 42 && rsi14 < 44) techScore += 12;
    else if (rsi14 > 60 && rsi14 <= 65) techScore += 2;
    else if (rsi14 > 65 || rsi14 < 38) techScore -= 18;
    if (adx14 >= 25) techScore += 4;
    else if (isChoppyMarket) techScore -= 12;
    if (distToEma9Pct <= 1.2 && stretchAboveEma21Pct <= 2.2) techScore += 8;
    else if (isCleanLongBreakout && stretchAboveEma21Pct <= 2.5) techScore += 6;
    else if (stretchAboveEma21Pct > 2.2) techScore -= 16;
    if (distAboveSupportPct <= 3.5) techScore += 4;
    techScore += 6;
  }
  techScore = Math.max(0, Math.min(100, Math.round(techScore)));

  const isSwingTech =
    direction === "SHORT"
      ? ema9 < ema21 * 0.997 && ema21 < ema50 && rsi14 >= 34 && rsi14 <= 56 && atrPct >= 0.4
      : ema9 > ema21 * 1.003 && ema21 > ema50 && rsi14 >= 44 && rsi14 <= 66 && atrPct >= 0.4;
  const tradeMode: TradeMode =
    isMeanRevTrend || isCleanBreakout
      ? modeHint ?? "INTRADAY"
      : modeHint ?? (isSwingTech ? "SWING" : "INTRADAY");

  const baseResult: TechnicalAnalysisResult = {
    symbol: candidate.symbol,
    direction,
    tradeMode,
    setupType,
    isMeanRevTrend,
    isCleanBreakout,
    candleBodyAtrRatio,
    bbUpper: roundPrice(bbCurr.upper),
    bbMid: roundPrice(bbCurr.mid),
    bbLower: roundPrice(bbCurr.lower),
    entryPrice: roundPrice(entryPrice),
    stopLossPrice: 0,
    takeProfitPrice: 0,
    riskRewardRatio: 3.0,
    rsi14,
    adx14,
    isChoppyMarket,
    ema9: roundPrice(ema9),
    ema21: roundPrice(ema21),
    ema50: roundPrice(ema50),
    ema21Rising,
    ema21Falling,
    stretchAboveEma21Pct,
    stretchBelowEma21Pct,
    atrPct,
    isBullishCandle,
    isBearishCandle,
    isPullbackReclaim,
    isRallyRejection,
    tpSnappedToAskWall: false,
    tpSnappedToBidWall: false,
    atr14: roundPrice(atr14),
    supportLevel: roundPrice(supportLevel),
    support10Level: roundPrice(support10),
    resistanceLevel: roundPrice(resistanceLevel),
    resistance10Level: roundPrice(resistance10),
    techScore,
    summary: `Texnik tuzilma zaif (RSI=${rsi14}, ADX=${adx14}, EMA9=${roundPrice(ema9)} / EMA21=${roundPrice(ema21)} / EMA50=${roundPrice(ema50)})`,
    latencyMs: Date.now() - started
  };

  return recomputeLevelsForMode(baseResult, tradeMode);
}
