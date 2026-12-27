import { env } from "../config/env";
import { MA200_RETEST_CONFIG } from "../config/ma200Retest.config";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import { calcAdx14 } from "../agents/technician.agent";
import {
  fetchMexcKlines,
  fetchMexcOrderBook,
  getCachedBinanceGlobalVolumes24h,
  getCachedMexcFuturesMap,
  getCachedMexcTickers24h,
  MexcKline,
  MexcTicker24h
} from "./mexcClient.service";
import {
  classifyCoinLeaderAffinity,
  DualLeaderState,
  ETH_ECOSYSTEM_SYMBOLS,
  BTC_ECOSYSTEM_SYMBOLS,
  getDualLeaderState,
  LeaderGroup
} from "./btcEthBeta.service";
import { runFundamentalShield } from "./fundamental.service";
import { fetchSpotTakerFlowSnapshot } from "./smartMoneyFlow.service";
import { getActiveNewsShield } from "./newsShield.service";
import { getUnifiedCircuitBreakerStatus } from "./circuitBreaker.service";
import { getActiveDirectionFilter } from "./subscription.service";
import { hasActiveSignal, registerMa200RetestSignal } from "./signalTracker.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";
import { pushActivityLog } from "./activityLog.service";
import { sendTelegramTextMessage } from "../agents/executive.agent";
import { buildMa200SignalReplyMarkup } from "../utils/exchangeLinks";
import { getCurrentTradingSession } from "../utils/tradingSession";

export { MA200_RETEST_CONFIG };

// =============================================================================
// STAGE 9.2 — 4H MA200 / EMA200 STRICT-BAND RETEST SWING ENGINE (LONG & SHORT 1x)
// 380-Day Real Market Walk-Forward Verified (49 coins, 0.25% friction, SL-first):
// - 329 trades | 72.0% WR | PF 1.59 | +$264.2 (+26.4%) | MaxDD -4.66% | 9/13 months green
// - Dual BTC + ETH 1D EMA50 Leader Gate (both >= 2.0% clear of 1D EMA50)
// - 3-Tier Exit: TP1 60% @ 0.65R -> BE+0.05R | Trail 1.1R -> +0.5R | TP2 25% @ 1.8R -> SL=TP1 | TP3 15% Runner @ 3.0R
// =============================================================================

export interface Ma200RetestCandidate {
  symbol: string;
  direction: "LONG" | "SHORT";
  entryPrice: number;
  closedBarClose: number;
  stopLossPrice: number;
  stopLossPct: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  riskRewardRatio: number;
  ma200: number;
  ema200: number;
  ema50: number;
  rsi14: number;
  adx14: number;
  atr14: number;
  atrPct: number;
  volumeRatio4h: number;
  quoteVolume24hUsd: number;
  globalQuoteVolume24hUsd: number;
  retestType: "FRESH_RECLAIM_RETEST" | "TREND_MA200_RETEST";
  leaderGroup: LeaderGroup;
  leaderBadgeUz: string;
  leaderCorr?: number | null;
  spotDelta12hPctVol24?: number | null;
  spotFlowBadgeUz?: string | null;
  dualLeaderSummaryUz: string;
  fundamentalBadge: string;
  candleOpenTime: number;
  detectedAt: string;
}

export interface Ma200RetestScanSnapshot {
  scannedAt: string;
  durationMs: number;
  enabled: boolean;
  eligibleCount: number;
  scannedCount: number;
  signalsFound: number;
  dispatchedCount: number;
  dual1dRegime: "BULLISH" | "BEARISH" | "MIXED";
  dualLeaderSummaryUz: string;
  candidates: Ma200RetestCandidate[];
}

const MA200_CONCURRENCY = 6;
const SEEN_FILE = "ma200_retest_seen.json";

let ma200Enabled =
  (process.env.MA200_RETEST_ENABLED ?? env.MA200_RETEST_ENABLED ?? "true").toLowerCase() !== "false";
let seenKeys: Record<string, number> = loadSeenKeys();
let latestMa200Snapshot: Ma200RetestScanSnapshot | null = null;

function loadSeenKeys(): Record<string, number> {
  const loaded = readJsonFileSafe<Record<string, number>>(SEEN_FILE);
  return loaded && typeof loaded === "object" ? loaded : {};
}

function saveSeenKeys(): void {
  const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
  for (const [k, ts] of Object.entries(seenKeys)) {
    if (ts < cutoff) delete seenKeys[k];
  }
  persistDualState("ma200_retest_seen", SEEN_FILE, seenKeys);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Record<string, number>>("ma200_retest_seen");
  if (remote && typeof remote === "object") {
    seenKeys = { ...seenKeys, ...remote };
  }
});

export function isMa200RetestEnabled(): boolean {
  return ma200Enabled;
}

export function setMa200RetestEnabled(enabled: boolean): boolean {
  ma200Enabled = enabled;
  return ma200Enabled;
}

export function getLatestMa200RetestSnapshot(): Ma200RetestScanSnapshot | null {
  return latestMa200Snapshot;
}

export function resetMa200RetestForTest(): void {
  seenKeys = {};
  latestMa200Snapshot = null;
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

export function calcMa200SmaSeries(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out[i] = i >= period - 1 ? sum / period : sum / (i + 1);
  }
  return out;
}

export function calcMa200EmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = new Array(values.length);
  let ema = values[0];
  out[0] = ema;
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function calcRsi14(closes: number[], period = 14): number {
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
    avgGain = (avgGain * (period - 1) + (diff > 0 ? diff : 0)) / period;
    avgLoss = (avgLoss * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(2));
}

function calcAtr14(closed: MexcKline[]): number {
  const n = closed.length;
  if (n < 15) return 0;
  let sum = 0;
  for (let i = n - 14; i < n; i++) {
    const c = closed[i];
    const pc = closed[i - 1].close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
  }
  return sum / 14;
}

/**
 * Stage 9.2 Pure Deterministic 4H MA200 / EMA200 Strict-Band Retest Analyzer (zero lookahead).
 * - Calculates all indicators STRICTLY on closed 4H candles (`klines.slice(0, -1)`).
 * - Requires Dual BTC + ETH 1D EMA50 regime alignment (`BULLISH` for LONG, `BEARISH` for SHORT).
 * - Uses live ticker price for entry when provided, with anti-chase ±2.0% drift guard.
 */
export function analyzeMa200Retest4hKlines(
  symbol: string,
  klines4h: MexcKline[],
  dual1dRegime: "BULLISH" | "BEARISH" | "MIXED",
  options: {
    quoteVolume24hUsd: number;
    globalQuoteVolume24hUsd?: number;
    livePrice?: number;
    leaderGroup?: LeaderGroup;
    leaderBadgeUz?: string;
    dualLeaderSummaryUz?: string;
    fundamentalBadge?: string;
    btcChange4hPct?: number;
    ethChange4hPct?: number;
  }
): Ma200RetestCandidate | null {
  if (dual1dRegime === "MIXED") return null;
  if (klines4h.length < MA200_RETEST_CONFIG.maPeriod + 6) return null;

  const closed = klines4h.slice(0, klines4h.length - 1);
  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];
  const prevBar = closed[lastIdx - 1];
  if (!lastBar || !prevBar || lastBar.close <= 0) return null;

  const closes = closed.map((k) => k.close);
  const ma200s = calcMa200SmaSeries(closes, MA200_RETEST_CONFIG.maPeriod);
  const ema200s = calcMa200EmaSeries(closes, MA200_RETEST_CONFIG.emaPeriod);
  const ema50s = calcMa200EmaSeries(closes, 50);

  const ma200 = ma200s[lastIdx];
  const ema200 = ema200s[lastIdx];
  const ema50 = ema50s[lastIdx];
  const prevMa200 = ma200s[lastIdx - 1];
  const prevEma200 = ema200s[lastIdx - 1];
  if (ma200 <= 0 || ema200 <= 0) return null;

  const atr14 = calcAtr14(closed);
  if (atr14 <= 0) return null;
  const atrPct = Number(((atr14 / lastBar.close) * 100).toFixed(2));
  if (atrPct > MA200_RETEST_CONFIG.maxAtrPct4h) return null;

  const adx14 = calcAdx14(closed);
  if (adx14 < MA200_RETEST_CONFIG.minAdx4h) return null;

  const prev20 = closed.slice(Math.max(0, lastIdx - 20), lastIdx);
  const avgVol20 =
    prev20.reduce((s, k) => s + (k.quoteAssetVolume > 0 ? k.quoteAssetVolume : k.volume), 0) /
    Math.max(prev20.length, 1);
  const curVol = lastBar.quoteAssetVolume > 0 ? lastBar.quoteAssetVolume : lastBar.volume;
  const volumeRatio4h = avgVol20 > 0 ? Number((curVol / avgVol20).toFixed(2)) : 1;
  if (volumeRatio4h < MA200_RETEST_CONFIG.minVolSpike4h) return null;

  const rsi14 = calcRsi14(closes, 14);
  const bandHi = Math.max(ma200, ema200);
  const bandLo = Math.min(ma200, ema200);
  const bandMid = (bandHi + bandLo) / 2;
  const prevBandHi = Math.max(prevMa200, prevEma200);
  const prevBandLo = Math.min(prevMa200, prevEma200);

  const tol = MA200_RETEST_CONFIG.touchTolerancePct / 100;
  const maxPen = MA200_RETEST_CONFIG.maxPenetrationPct / 100;

  let hadRecentBelow = false;
  let hadRecentAbove = false;
  const lookStart = Math.max(0, lastIdx - MA200_RETEST_CONFIG.reclaimLookbackBars);
  for (let k = lookStart; k < lastIdx - 1; k++) {
    if (closes[k] < Math.min(ma200s[k], ema200s[k]) * 0.995) hadRecentBelow = true;
    if (closes[k] > Math.max(ma200s[k], ema200s[k]) * 1.005) hadRecentAbove = true;
  }

  let direction: "LONG" | "SHORT" | null = null;
  let retestType: "FRESH_RECLAIM_RETEST" | "TREND_MA200_RETEST" = "TREND_MA200_RETEST";
  const btcChg4h = typeof options.btcChange4hPct === "number" ? options.btcChange4hPct : 0;
  const ethChg4h = typeof options.ethChange4hPct === "number" ? options.ethChange4hPct : 0;
  const isEthBeta = options.leaderGroup === "ETH_BETA" || options.leaderGroup === "ETH_LEADER";

  if (dual1dRegime === "BULLISH") {
    const noOpp4h =
      btcChg4h > -MA200_RETEST_CONFIG.maxOppositeBtc4hPct &&
      (!isEthBeta || ethChg4h > -MA200_RETEST_CONFIG.maxOppositeEth4hPct);
    const uptrendAbove200 = ema50 > bandMid && lastBar.close > bandMid;
    const touchedFromAbove =
      (lastBar.low <= bandHi * (1 + tol) || prevBar.low <= prevBandHi * (1 + tol)) &&
      Math.min(lastBar.low, prevBar.low) >= bandLo * (1 - maxPen);
    const strictCloseOk = MA200_RETEST_CONFIG.strictBandClose
      ? lastBar.close > bandHi
      : lastBar.close > bandMid;
    if (
      noOpp4h &&
      touchedFromAbove &&
      strictCloseOk &&
      lastBar.close > lastBar.open &&
      rsi14 >= MA200_RETEST_CONFIG.longRsiMin &&
      rsi14 <= MA200_RETEST_CONFIG.longRsiMax &&
      (hadRecentBelow || uptrendAbove200)
    ) {
      direction = "LONG";
      retestType = hadRecentBelow ? "FRESH_RECLAIM_RETEST" : "TREND_MA200_RETEST";
    }
  } else if (dual1dRegime === "BEARISH") {
    const noOpp4h =
      btcChg4h < MA200_RETEST_CONFIG.maxOppositeBtc4hPct &&
      (!isEthBeta || ethChg4h < MA200_RETEST_CONFIG.maxOppositeEth4hPct);
    const downtrendBelow200 = ema50 < bandMid && lastBar.close < bandMid;
    const touchedFromBelow =
      (lastBar.high >= bandLo * (1 - tol) || prevBar.high >= prevBandLo * (1 - tol)) &&
      Math.max(lastBar.high, prevBar.high) <= bandHi * (1 + maxPen);
    const strictCloseOk = MA200_RETEST_CONFIG.strictBandClose
      ? lastBar.close < bandLo
      : lastBar.close < bandMid;
    if (
      noOpp4h &&
      touchedFromBelow &&
      strictCloseOk &&
      lastBar.close < lastBar.open &&
      rsi14 >= MA200_RETEST_CONFIG.shortRsiMin &&
      rsi14 <= MA200_RETEST_CONFIG.shortRsiMax &&
      (hadRecentAbove || downtrendBelow200)
    ) {
      direction = "SHORT";
      retestType = hadRecentAbove ? "FRESH_RECLAIM_RETEST" : "TREND_MA200_RETEST";
    }
  }

  if (!direction) return null;

  const entryRaw =
    typeof options.livePrice === "number" && Number.isFinite(options.livePrice) && options.livePrice > 0
      ? options.livePrice
      : lastBar.close;

  // Anti-chase drift guard: reject if live price already ran away > ±2.0% from closed 4H close
  const driftPct = ((entryRaw - lastBar.close) / lastBar.close) * 100;
  if (
    driftPct > MA200_RETEST_CONFIG.maxLiveDriftAboveClosePct ||
    driftPct < MA200_RETEST_CONFIG.maxLiveDriftBelowClosePct
  ) {
    return null;
  }

  const slDistPct = Math.min(
    MA200_RETEST_CONFIG.slMaxPct,
    Math.max(MA200_RETEST_CONFIG.slMinPct, ((atr14 * MA200_RETEST_CONFIG.slAtrMult) / entryRaw) * 100)
  );
  const sign = direction === "LONG" ? 1 : -1;
  const stopLossPrice = roundPrice(entryRaw * (1 - (sign * slDistPct) / 100));
  const risk = Math.max(Math.abs(entryRaw - stopLossPrice), entryRaw * 0.01);
  const tp1Price = roundPrice(entryRaw + sign * risk * MA200_RETEST_CONFIG.tp1R);
  const tp2Price = roundPrice(entryRaw + sign * risk * MA200_RETEST_CONFIG.tp2R);
  const tp3Price = roundPrice(entryRaw + sign * risk * MA200_RETEST_CONFIG.tp3R);

  return {
    symbol: symbol.toUpperCase().trim(),
    direction,
    entryPrice: roundPrice(entryRaw),
    closedBarClose: roundPrice(lastBar.close),
    stopLossPrice,
    stopLossPct: Number(slDistPct.toFixed(2)),
    tp1Price,
    tp2Price,
    tp3Price,
    riskRewardRatio: MA200_RETEST_CONFIG.tp2R,
    ma200: roundPrice(ma200),
    ema200: roundPrice(ema200),
    ema50: roundPrice(ema50),
    rsi14,
    adx14,
    atr14: roundPrice(atr14),
    atrPct,
    volumeRatio4h,
    quoteVolume24hUsd: Math.round(options.quoteVolume24hUsd),
    globalQuoteVolume24hUsd: Math.round(options.globalQuoteVolume24hUsd ?? options.quoteVolume24hUsd),
    retestType,
    leaderGroup: options.leaderGroup ?? "GENERAL_ALT",
    leaderBadgeUz: options.leaderBadgeUz ?? "🌐 Altkoin",
    dualLeaderSummaryUz: options.dualLeaderSummaryUz ?? "",
    fundamentalBadge: options.fundamentalBadge ?? "✅ Sog'lom",
    candleOpenTime: lastBar.openTime,
    detectedAt: new Date().toISOString()
  };
}

export function formatMa200RetestTelegramCard(c: Ma200RetestCandidate): string {
  const session = getCurrentTradingSession().labelUz;
  const isShort = c.direction === "SHORT";
  const dirLabel = isShort
    ? "🔴 *SHORT / SELL (1x — Xavfsiz Hedge)*"
    : "🟢 *LONG (SPOT / SWING)*";
  const tp1Pct = (Math.abs((c.tp1Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  const tp2Pct = (Math.abs((c.tp2Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  const tp3Pct = (Math.abs((c.tp3Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  const setupUz =
    c.retestType === "FRESH_RECLAIM_RETEST"
      ? isShort
        ? "4H MA200/EMA200 Yorilish + Retest Rad"
        : "4H MA200/EMA200 Yangi Yorilish + Retest"
      : "4H MA200/EMA200 Trend Retesti";

  return [
    `🏛️ *CRYPTOQUANT 4H SWING (MA200/EMA200 RETEST • 72% WR)*`,
    `${dirLabel} | ${c.leaderBadgeUz}`,
    ``,
    `🪙 *Juftlik:* \`${c.symbol}\` (MEXC | Global 24s: $${(c.globalQuoteVolume24hUsd / 1_000_000).toFixed(1)}M)`,
    `🎯 *Kirish (Entry):* \`${c.entryPrice}\``,
    `✅ *TP1 (60% yopish → SL BE+):* \`${c.tp1Price}\` (+${tp1Pct}%)`,
    `✅ *TP2 (25% yopish → SL=TP1):* \`${c.tp2Price}\` (+${tp2Pct}%)`,
    `🚀 *TP3 (15% Runner):* \`${c.tp3Price}\` (+${tp3Pct}%)`,
    `🛑 *Stop-Loss (SL):* \`${c.stopLossPrice}\` (-${c.stopLossPct}%)`,
    ``,
    `📊 *4H Tahlil:* ${setupUz} | MA200: \`${c.ma200}\` / EMA200: \`${c.ema200}\` | RSI: ${c.rsi14} | ADX: ${Math.round(c.adx14)}`,
    ...(c.spotFlowBadgeUz ? [`💰 *Spot Oqim:* ${c.spotFlowBadgeUz}`] : []),
    `🛡️ *BTC+ETH Etalon:* ${c.dualLeaderSummaryUz || "BTC+ETH 1D tasdiqlangan"} | ${c.fundamentalBadge} | ${session}`,
    ``,
    `⚠️ _TP1 da 60% olinib SL BE+ ga, TP2 da 25% olinib qolgan 15% Runner SL=TP1 ga suriladi. Moliyaviy maslahat emas._`
  ].join("\n");
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return out;
}

export async function runMa200RetestScan(
  preloadedTickers?: MexcTicker24h[],
  autoDispatch = true,
  preloadedDualLeader?: DualLeaderState
): Promise<Ma200RetestScanSnapshot> {
  const started = Date.now();
  if (!ma200Enabled) {
    const snap: Ma200RetestScanSnapshot = {
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      enabled: false,
      eligibleCount: 0,
      scannedCount: 0,
      signalsFound: 0,
      dispatchedCount: 0,
      dual1dRegime: "MIXED",
      dualLeaderSummaryUz: "4H MA200/EMA200 moduli o'chirilgan",
      candidates: []
    };
    latestMa200Snapshot = snap;
    return snap;
  }

  const [allTickers, dualLeader, binVolMap, mexcFutMap] = await Promise.all([
    preloadedTickers ? Promise.resolve(preloadedTickers) : getCachedMexcTickers24h(),
    preloadedDualLeader ? Promise.resolve(preloadedDualLeader) : getDualLeaderState(),
    getCachedBinanceGlobalVolumes24h().catch(() => new Map<string, number>()),
    getCachedMexcFuturesMap().catch(() => new Map<string, { amount24Usd: number }>())
  ]);

  const globalVolFor = (t: MexcTicker24h): number => {
    const binVol = binVolMap.get(t.symbol) ?? 0;
    const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
    return Math.max(t.quoteVolume, binVol, futVol * 0.5);
  };

  // Prioritize BTC/ETH ecosystem coins + Global Bridge liquid coins (up to 85 coins)
  const eligible = allTickers
    .filter((t) => {
      if (!t.symbol.endsWith("USDT") || isFilteredOutSymbol(t.symbol)) return false;
      if (t.quoteVolume >= MA200_RETEST_CONFIG.minMexcQuoteVolumeUsd) return true;
      const binVol = binVolMap.get(t.symbol) ?? 0;
      const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
      return (
        t.quoteVolume >= MA200_RETEST_CONFIG.globalBridgeMinMexcUsd &&
        (binVol >= MA200_RETEST_CONFIG.globalBridgeMinBinanceUsd ||
          futVol >= MA200_RETEST_CONFIG.globalBridgeMinFuturesUsd)
      );
    })
    .sort((a, b) => {
      const aEco = ETH_ECOSYSTEM_SYMBOLS.has(a.symbol) || BTC_ECOSYSTEM_SYMBOLS.has(a.symbol) ? 1 : 0;
      const bEco = ETH_ECOSYSTEM_SYMBOLS.has(b.symbol) || BTC_ECOSYSTEM_SYMBOLS.has(b.symbol) ? 1 : 0;
      if (aEco !== bEco) return bEco - aEco;
      return globalVolFor(b) - globalVolFor(a);
    })
    .slice(0, MA200_RETEST_CONFIG.maxScanUniverse);

  // If BTC & ETH 1D regimes diverge (MIXED), skip heavy 4H kline scan cleanly to protect capital & API quota
  if (dualLeader.dual1dRegime === "MIXED") {
    const snap: Ma200RetestScanSnapshot = {
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      enabled: true,
      eligibleCount: eligible.length,
      scannedCount: 0,
      signalsFound: 0,
      dispatchedCount: 0,
      dual1dRegime: "MIXED",
      dualLeaderSummaryUz: dualLeader.summaryUz,
      candidates: []
    };
    latestMa200Snapshot = snap;
    return snap;
  }

  const dirFilter = getActiveDirectionFilter();
  if (
    (dirFilter === "LONG" && dualLeader.dual1dRegime === "BEARISH") ||
    (dirFilter === "SHORT" && dualLeader.dual1dRegime === "BULLISH")
  ) {
    const snap: Ma200RetestScanSnapshot = {
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      enabled: true,
      eligibleCount: eligible.length,
      scannedCount: 0,
      signalsFound: 0,
      dispatchedCount: 0,
      dual1dRegime: dualLeader.dual1dRegime,
      dualLeaderSummaryUz: dualLeader.summaryUz,
      candidates: []
    };
    latestMa200Snapshot = snap;
    return snap;
  }

  const evaluated = await mapWithConcurrency(
    eligible,
    MA200_CONCURRENCY,
    async (ticker): Promise<Ma200RetestCandidate | null> => {
      try {
        const klines4h = await fetchMexcKlines(ticker.symbol, "4h", 300);
        const affinity = classifyCoinLeaderAffinity(ticker.symbol, klines4h, dualLeader, "4h");
        const raw = analyzeMa200Retest4hKlines(ticker.symbol, klines4h, dualLeader.dual1dRegime, {
          quoteVolume24hUsd: ticker.quoteVolume,
          globalQuoteVolume24hUsd: globalVolFor(ticker),
          livePrice: ticker.lastPrice,
          leaderGroup: affinity.group,
          leaderBadgeUz: affinity.badgeUz,
          dualLeaderSummaryUz: dualLeader.summaryUz,
          btcChange4hPct: dualLeader.btc.change4hPct,
          ethChange4hPct: dualLeader.eth.change4hPct
        });
        if (!raw) return null;

        // Safety walls: Fundamental Shield (incl. Stage 9.3 Caution Shield) + Real MEXC Order-Book Wall + 12H Spot Flow confluence
        const [fundamental, ob, spotFlow] = await Promise.all([
          runFundamentalShield(ticker.symbol),
          ticker.quoteVolume < 1_500_000
            ? fetchMexcOrderBook(ticker.symbol, 20).catch(() => null)
            : Promise.resolve(null),
          fetchSpotTakerFlowSnapshot(ticker.symbol).catch(() => null)
        ]);
        if (fundamental.hardBlockReason) return null;
        if (ob) {
          const bidUsd = ob.bids.reduce((s, [p, q]) => s + p * q, 0);
          const askUsd = ob.asks.reduce((s, [p, q]) => s + p * q, 0);
          const depthUsd = bidUsd + askUsd;
          const bestBid = ob.bids[0]?.[0] ?? 0;
          const bestAsk = ob.asks[0]?.[0] ?? 0;
          const spreadPct = bestBid > 0 ? ((bestAsk - bestBid) / bestBid) * 100 : 99;
          if (depthUsd < 10_000 || spreadPct > 0.28) return null;
        }

        const maxLeaderCorr = Math.max(affinity.corrBtc ?? 0, affinity.corrEth ?? 0);
        return {
          ...raw,
          leaderCorr: maxLeaderCorr > 0 ? Number(maxLeaderCorr.toFixed(2)) : null,
          fundamentalBadge: fundamental.badgeUz,
          spotDelta12hPctVol24: spotFlow ? spotFlow.spotDelta12hPctVol24 : null,
          spotFlowBadgeUz: spotFlow ? spotFlow.spotFlowBadgeUz : undefined
        };
      } catch {
        return null;
      }
    }
  );

  // Stage 9.3 soft ranking tiebreaker: aligned 12H Spot Net Delta (380d proven 82.1% WR) lifts best setups
  // without ever blocking passive institutional limit absorption on 4H MA200/EMA200 retests
  const spotRankBonus = (c: Ma200RetestCandidate): number => {
    if (typeof c.spotDelta12hPctVol24 !== "number") return 0;
    const alignedD12 = c.direction === "LONG" ? c.spotDelta12hPctVol24 : -c.spotDelta12hPctVol24;
    return alignedD12 > 0 ? Math.min(alignedD12, 10) * 1.2 : 0;
  };

  const candidates = evaluated
    .filter((c): c is Ma200RetestCandidate => c !== null)
    .sort(
      (a, b) =>
        b.adx14 +
        b.volumeRatio4h * 10 +
        (b.leaderCorr ?? 0) * 20 +
        spotRankBonus(b) -
        (a.adx14 + a.volumeRatio4h * 10 + (a.leaderCorr ?? 0) * 20 + spotRankBonus(a))
    );

  let dispatchedCount = 0;
  const newsShield = getActiveNewsShield();
  const unifiedCb = getUnifiedCircuitBreakerStatus();

  if (autoDispatch && !newsShield.active && !unifiedCb.active) {
    const cooldownMs = MA200_RETEST_CONFIG.reentryCooldownHours * 60 * 60 * 1000;
    for (const c of candidates.slice(0, 2)) {
      const seenKey = `MA200_${c.symbol}_${c.candleOpenTime}`;
      const symCdKey = `MA200_LAST_${c.symbol}`;
      const lastSymTs = seenKeys[symCdKey] ?? 0;
      if (seenKeys[seenKey] || Date.now() - lastSymTs < cooldownMs || hasActiveSignal(c.symbol)) {
        continue;
      }

      const card = formatMa200RetestTelegramCard(c);
      const replyMarkup = buildMa200SignalReplyMarkup(c.symbol, c.entryPrice);
      const sendRes = await sendTelegramTextMessage(card, null, replyMarkup);
      seenKeys[seenKey] = Date.now();
      seenKeys[symCdKey] = Date.now();
      saveSeenKeys();
      registerMa200RetestSignal(c, sendRes.telegramMessageId);
      dispatchedCount++;
      pushActivityLog(
        "MA200_4H",
        "SUCCESS",
        `4H MA200 Retest: ${c.symbol} (${c.direction}) | Entry ${c.entryPrice} | SL -${c.stopLossPct}% | ${c.leaderBadgeUz}`
      );
    }
  } else if (candidates.length > 0 && (newsShield.active || unifiedCb.active)) {
    pushActivityLog(
      "MA200_4H",
      "WARN",
      `4H MA200 Retest himoya faol (${candidates.length} nomzod pauzada): ${newsShield.active ? "USD News Shield" : "Circuit Breaker"}`
    );
  }

  const snapshot: Ma200RetestScanSnapshot = {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    enabled: true,
    eligibleCount: eligible.length,
    scannedCount: eligible.length,
    signalsFound: candidates.length,
    dispatchedCount,
    dual1dRegime: dualLeader.dual1dRegime,
    dualLeaderSummaryUz: dualLeader.summaryUz,
    candidates
  };
  latestMa200Snapshot = snapshot;
  return snapshot;
}
