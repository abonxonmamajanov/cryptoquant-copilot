import { env } from "../config/env";
import {
  fetchMexcKlines,
  fetchMexcTickers24h,
  getActiveMexcMirror,
  getCachedBinanceGlobalVolumes24h,
  getCachedMexcFuturesMap,
  MexcKline,
  MexcTicker24h
} from "../services/mexcClient.service";
import { getActiveDirectionFilter } from "../services/subscription.service";
import { isTokenizedStockSymbol } from "../services/rwaStocks.service";
import {
  BTC_ECOSYSTEM_SYMBOLS,
  classifyCoinLeaderAffinity,
  ETH_ECOSYSTEM_SYMBOLS,
  getDualLeaderState,
  LeaderGroup
} from "../services/btcEthBeta.service";

const STABLECOIN_BASES = new Set([
  "USDT", "USDC", "FDUSD", "TUSD", "DAI", "USDD", "USDP", "BUSD",
  "PYUSD", "USDE", "EUR", "EURC", "AEUR", "USD1", "RLUSD", "GUSD",
  "FRAX", "LUSD", "CRVUSD", "USTC", "EURT", "XAUT", "PAXG", "USAT",
  "GOLD", "SILVER", "OIL"
]);

const LEVERAGED_SUFFIXES = ["3L", "3S", "5L", "5S", "2L", "2S", "UP", "DOWN", "BULL", "BEAR"];
const BLOCKED_BASE_SUBSTRINGS = ["GOLD", "PAXG", "XAUT", "USOON"];

// Stage 9.1 Adaptive Multi-Tier Precision Funnel:
// - Primary: MEXC Spot >= $500K OR Global Blue-Chip Bridge (MEXC >= $50K & Binance >= $2M or MEXC Futures >= $5M)
// - Adaptive Floor: If primary < 140 coins (bear/holiday low volume), auto-expand down to $150K MEXC Spot
// - Wildcards: up to 35 active movers ($80K-$150K, 2%-18% 24h move) — protected downstream by Critic MEXC Order-Book Depth Wall!
const MIN_QUOTE_VOLUME_24H = Math.max(100_000, env.SCOUT_MIN_QUOTE_VOLUME_24H || 500_000);
const ADAPTIVE_MIN_PRIMARY_TARGET = 140;
const ADAPTIVE_FALLBACK_VOLUME_24H = 150_000;
const GLOBAL_BRIDGE_MIN_MEXC_VOL = 50_000;
const GLOBAL_BRIDGE_MIN_BINANCE_VOL = 2_000_000;
const GLOBAL_BRIDGE_MIN_FUTURES_VOL = 5_000_000;
const WILDCARD_MIN_QUOTE_VOLUME_24H = 80_000;
const MAX_UNIVERSE_PRIMARY = Math.max(40, Math.min(400, env.SCOUT_MAX_UNIVERSE || 280));
const WILDCARD_SLOTS = Math.max(0, Math.min(60, env.SCOUT_WILDCARD_SLOTS ?? 35));
const SCOUT_CONCURRENCY = 8;
const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes per symbol
const KLINES_CACHE_TTL_MS = 10 * 60 * 1000;

const alertCooldownMap = new Map<string, number>();
const scoutKlines15mCache = new Map<string, { klines: MexcKline[]; fetchedAt: number }>();

export function getCachedScoutKlines15m(symbol: string, maxAgeMs = KLINES_CACHE_TTL_MS): MexcKline[] | null {
  const hit = scoutKlines15mCache.get(symbol.toUpperCase().trim());
  if (hit && Date.now() - hit.fetchedAt <= maxAgeMs) {
    return hit.klines;
  }
  return null;
}

export interface ScoutCandidate {
  symbol: string;
  exchange: "MEXC";
  lastPrice: number;
  priceChange24hPct: number;
  quoteVolume24hUsd: number;
  globalQuoteVolume24hUsd?: number;
  volumeSpikeRatio15m: number;
  momentum15mPct: number;
  scoutScore: number;
  isAnomaly: boolean;
  isNewAlert: boolean;
  isBreakout15m?: boolean;
  breakoutDirection?: "LONG" | "SHORT" | null;
  isMeanRev15m?: boolean;
  meanRevDirection?: "LONG" | "SHORT" | null;
  candleBodyAtrRatio?: number;
  isWildcard?: boolean;
  techPrefilterPassed?: boolean;
  leaderGroup?: LeaderGroup;
  leaderBadgeUz?: string;
  leaderImpulseAligned?: boolean;
  reasons: string[];
  detectedAt: string;
}

export interface ScoutScanSnapshot {
  scannedAt: string;
  durationMs: number;
  activeMirror: string;
  totalUsdtPairs: number;
  filteredOutCount: number;
  liquidEligibleCount: number;
  deepScannedCount: number;
  prefilterPassedCount?: number;
  wildcardCount?: number;
  anomaliesDetected: number;
  candidates: ScoutCandidate[];
}

export interface ScoutScanOptions {
  maxPrimary?: number;
  wildcardSlots?: number;
  minQuoteVolume?: number;
}

export function isFilteredOutSymbol(symbol: string): boolean {
  const upper = String(symbol || "").toUpperCase().trim();
  if (!upper.endsWith("USDT")) return true;
  // Strict Stage 7.0 Isolation Wall: exclude MEXC Ondo (*ONUSDT) & xStocks (*XUSDT) from Crypto Scout
  if (isTokenizedStockSymbol(upper)) return true;
  const base = upper.slice(0, -4);
  // Strictly allow clean ASCII alphanumeric crypto tickers only (blocks GOLD(PAXG), OIL(USOON), non-ASCII memes)
  if (!base || !/^[A-Z0-9]{2,15}$/.test(base)) return true;
  if (STABLECOIN_BASES.has(base)) return true;
  for (const blocked of BLOCKED_BASE_SUBSTRINGS) {
    if (base.includes(blocked)) return true;
  }
  for (const suffix of LEVERAGED_SUFFIXES) {
    if (base.length > suffix.length + 1 && base.endsWith(suffix)) {
      return true;
    }
  }
  return false;
}

function isDynamicStablecoinTicker(ticker: MexcTicker24h): boolean {
  if (ticker.lastPrice >= 0.985 && ticker.lastPrice <= 1.015 && ticker.lowPrice > 0 && ticker.highPrice > 0) {
    const vol24h = (ticker.highPrice - ticker.lowPrice) / ticker.lowPrice;
    if (vol24h < 0.008) return true;
  }
  return false;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function calcQuickEma(values: number[], period: number): number[] {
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

function calcQuickAtr14(closed: MexcKline[]): number {
  const n = closed.length;
  if (n < 3) return 0;
  const start = Math.max(1, n - 14);
  let sum = 0;
  let count = 0;
  for (let i = start; i < n; i++) {
    const c = closed[i];
    const pc = closed[i - 1].close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    count++;
  }
  return count > 0 ? sum / count : 0;
}

function calcQuickRsi14(closes: number[], period = 14): number {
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
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function calcQuickBb(closes: number[], period = 20, mult = 1.85): { upper: number; lower: number } {
  if (closes.length < period) return { upper: 0, lower: 0 };
  const slice = closes.slice(closes.length - period);
  const mean = slice.reduce((s, v) => s + v, 0) / period;
  let sq = 0;
  for (let i = 0; i < period; i++) {
    const d = slice[i] - mean;
    sq += d * d;
  }
  const sd = Math.sqrt(sq / period);
  return { upper: mean + mult * sd, lower: mean - mult * sd };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function runScoutScan(
  preloadedTickers?: MexcTicker24h[],
  options?: ScoutScanOptions
): Promise<ScoutScanSnapshot> {
  const started = Date.now();
  const [allTickers, binanceVolMap, mexcFutMap, dualLeader] = await Promise.all([
    preloadedTickers ? Promise.resolve(preloadedTickers) : fetchMexcTickers24h(),
    getCachedBinanceGlobalVolumes24h().catch(() => new Map<string, number>()),
    getCachedMexcFuturesMap().catch(() => new Map<string, { amount24Usd: number }>()),
    getDualLeaderState().catch(() => null)
  ]);
  const usdtTickers = allTickers.filter((t) => t.symbol.endsWith("USDT"));
  const dirFilter = getActiveDirectionFilter();

  const minVol = options?.minQuoteVolume ?? MIN_QUOTE_VOLUME_24H;
  const maxPrimary = options?.maxPrimary ?? MAX_UNIVERSE_PRIMARY;
  const wildcardSlots = options?.wildcardSlots ?? WILDCARD_SLOTS;

  const globalVolFor = (t: MexcTicker24h): number => {
    const binVol = binanceVolMap.get(t.symbol) ?? 0;
    const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
    return Math.max(t.quoteVolume, binVol, futVol * 0.5);
  };

  // Stage 9.2: When BTC or ETH triggers a strong 1H move, ensure their ecosystem beta coins are ALWAYS included!
  const btcImpulseActive = dualLeader ? dualLeader.btc.impulseDir1h !== "NEUTRAL" : false;
  const ethImpulseActive = dualLeader ? dualLeader.eth.impulseDir1h !== "NEUTRAL" : false;

  const eligible: MexcTicker24h[] = [];
  const adaptivePool: MexcTicker24h[] = [];
  const wildcardPool: MexcTicker24h[] = [];
  let filteredOutCount = 0;

  for (const t of usdtTickers) {
    if (isFilteredOutSymbol(t.symbol) || isDynamicStablecoinTicker(t)) {
      filteredOutCount++;
      continue;
    }
    const binVol = binanceVolMap.get(t.symbol) ?? 0;
    const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
    const passesGlobalBridge =
      t.quoteVolume >= GLOBAL_BRIDGE_MIN_MEXC_VOL &&
      (binVol >= GLOBAL_BRIDGE_MIN_BINANCE_VOL || futVol >= GLOBAL_BRIDGE_MIN_FUTURES_VOL);
    const passesLeaderBetaAuto =
      t.quoteVolume >= GLOBAL_BRIDGE_MIN_MEXC_VOL &&
      ((ethImpulseActive && ETH_ECOSYSTEM_SYMBOLS.has(t.symbol)) ||
        (btcImpulseActive && BTC_ECOSYSTEM_SYMBOLS.has(t.symbol)));

    if (t.quoteVolume >= minVol || passesGlobalBridge || passesLeaderBetaAuto) {
      eligible.push(t);
    } else if (t.quoteVolume >= ADAPTIVE_FALLBACK_VOLUME_24H) {
      adaptivePool.push(t);
    } else if (
      wildcardSlots > 0 &&
      t.quoteVolume >= WILDCARD_MIN_QUOTE_VOLUME_24H &&
      Math.abs(t.priceChangePercent) >= 2 &&
      Math.abs(t.priceChangePercent) <= 18
    ) {
      wildcardPool.push(t);
    } else {
      filteredOutCount++;
    }
  }

  // Stage 9.1/9.2 Adaptive Multi-Tier Broad Universe:
  // 1. Sort Primary (MEXC >= minVol OR Global Blue-Chip Bridge OR Active BTC/ETH Beta) by global liquidity
  let primaryUniverse = [...eligible]
    .sort((a, b) => globalVolFor(b) - globalVolFor(a))
    .slice(0, maxPrimary);

  // 2. Adaptive Bear/Holiday Floor: if primary < 140 coins, expand cleanly down to $150K MEXC Spot
  const adaptiveTarget = Math.min(ADAPTIVE_MIN_PRIMARY_TARGET, maxPrimary);
  if (!options?.minQuoteVolume && primaryUniverse.length < adaptiveTarget && adaptivePool.length > 0) {
    const needed = adaptiveTarget - primaryUniverse.length;
    const adaptiveAdds = [...adaptivePool]
      .sort((a, b) => globalVolFor(b) - globalVolFor(a))
      .slice(0, needed);
    primaryUniverse = [...primaryUniverse, ...adaptiveAdds];
  }
  const primarySet = new Set(primaryUniverse.map((t) => t.symbol));

  // Remaining adaptive coins with active momentum may fill wildcard slots
  for (const t of adaptivePool) {
    if (
      wildcardSlots > 0 &&
      !primarySet.has(t.symbol) &&
      Math.abs(t.priceChangePercent) >= 2 &&
      Math.abs(t.priceChangePercent) <= 18
    ) {
      wildcardPool.push(t);
    }
  }

  // 3. Append up to 35 Wildcard emerging volume movers (protected downstream by Critic MEXC Depth Wall)
  const wildcards = wildcardPool
    .filter((t) => !primarySet.has(t.symbol))
    .sort(
      (a, b) =>
        Math.max(b.quoteVolume, globalVolFor(b) * 0.25) * Math.abs(b.priceChangePercent) -
        Math.max(a.quoteVolume, globalVolFor(a) * 0.25) * Math.abs(a.priceChangePercent)
    )
    .slice(0, wildcardSlots);
  const wildcardSet = new Set(wildcards.map((t) => t.symbol));

  const scanUniverse = [...primaryUniverse, ...wildcards];
  const now = Date.now();

  const evaluated = await mapWithConcurrency(
    scanUniverse,
    SCOUT_CONCURRENCY,
    async (ticker): Promise<ScoutCandidate | null> => {
      try {
        // Fetch 100 15m candles for accurate Wilder RSI/EMA50 convergence (reused by Technician with 0 extra calls!)
        const klines = await fetchMexcKlines(ticker.symbol, "15m", 100);
        if (klines.length < 25) return null;

        scoutKlines15mCache.set(ticker.symbol, { klines, fetchedAt: Date.now() });

        const closed = klines.slice(0, klines.length - 1);
        const latest = closed[closed.length - 1];
        const prev18 = closed.slice(Math.max(0, closed.length - 19), closed.length - 1);
        const avgQuoteVol =
          prev18.reduce((sum, k) => sum + k.quoteAssetVolume, 0) / Math.max(prev18.length, 1);

        const volumeSpikeRatio15m =
          avgQuoteVol > 0 ? Number((latest.quoteAssetVolume / avgQuoteVol).toFixed(2)) : 0;

        const momentum15mPct =
          latest.open > 0
            ? Number((((latest.close - latest.open) / latest.open) * 100).toFixed(2))
            : 0;

        const atr14 = calcQuickAtr14(closed);
        const candleBody = Math.abs(latest.close - latest.open);
        const candleBodyAtrRatio = atr14 > 0 ? Number((candleBody / atr14).toFixed(2)) : 0;

        const resistance18 = Math.max(...prev18.map((k) => k.high));
        const support18 = Math.min(...prev18.map((k) => k.low));

        const closes = closed.map((k) => k.close);
        const ema9Series = calcQuickEma(closes, 9);
        const ema21Series = calcQuickEma(closes, 21);
        const ema50Series = calcQuickEma(closes, 50);
        const lastIdx = closes.length - 1;
        const ema9 = ema9Series[lastIdx];
        const ema21 = ema21Series[lastIdx];
        const ema50 = ema50Series[lastIdx];
        const ema21Prev3 = ema21Series[Math.max(0, lastIdx - 3)];
        const ema21Rising = ema21 > ema21Prev3;
        const ema21Falling = ema21 < ema21Prev3;
        const prevBar = closed[Math.max(0, lastIdx - 1)];

        const binVol = binanceVolMap.get(ticker.symbol) ?? 0;
        const futVol = mexcFutMap.get(ticker.symbol)?.amount24Usd ?? 0;
        const globalVol = Math.max(ticker.quoteVolume, binVol, futVol * 0.5);
        const effectiveLiq = Math.max(ticker.quoteVolume, binVol * 0.5, futVol * 0.25);
        const isTier1 = effectiveLiq >= 1_500_000;

        // Stage 9.2 Automatic BTC/ETH Ecosystem & Dynamic Beta Correlation Affinity
        const affinity = classifyCoinLeaderAffinity(ticker.symbol, klines, dualLeader);
        const primaryLeaderImpulse = dualLeader
          ? affinity.primaryLeader === "ETH"
            ? dualLeader.eth.impulseDir1h
            : dualLeader.btc.impulseDir1h
          : "NEUTRAL";
        const isBetaLinked =
          affinity.group === "ETH_BETA" ||
          affinity.group === "BTC_BETA" ||
          affinity.isDynamicCorrelated;
        const leaderImpulseBull = isBetaLinked && primaryLeaderImpulse === "BULLISH";
        const leaderImpulseBear = isBetaLinked && primaryLeaderImpulse === "BEARISH";

        const quickRsi = calcQuickRsi14(closes, 14);
        const abs24h = Math.abs(ticker.priceChangePercent);

        // Stage 9.1/9.2 Fast Technical Pre-filter: Precision Clean Breakout OR Legacy Pullback-Reclaim
        const bullRibbon = ema9 > ema21 && ema21 > ema50 && ema21Rising;
        const bearRibbon = ema9 < ema21 && ema21 < ema50 && ema21Falling;
        const reqBoVolLong = isTier1 ? (leaderImpulseBull ? 1.5 : 1.8) : 2.0;
        const reqBoVolShort = isTier1 ? (leaderImpulseBear ? 1.5 : 1.8) : 2.0;

        const isLongBreakout15m =
          bullRibbon &&
          latest.close > resistance18 &&
          latest.close > latest.open &&
          volumeSpikeRatio15m >= reqBoVolLong &&
          candleBodyAtrRatio >= 0.8 &&
          quickRsi >= 52 &&
          quickRsi <= 68 &&
          abs24h <= 18;
        const isShortBreakdown15m =
          bearRibbon &&
          latest.close < support18 &&
          latest.close < latest.open &&
          volumeSpikeRatio15m >= reqBoVolShort &&
          candleBodyAtrRatio >= 0.8 &&
          quickRsi >= 32 &&
          quickRsi <= 48 &&
          abs24h <= 18;

        const recentDipLow = Math.min(latest.low, prevBar.low);
        const quickPullbackLong =
          bullRibbon &&
          recentDipLow <= ema9 * 1.005 &&
          recentDipLow >= ema50 * 0.994 &&
          latest.close > ema9 &&
          latest.close > latest.open &&
          volumeSpikeRatio15m >= 1.0;

        const recentBounceHigh = Math.max(latest.high, prevBar.high);
        const quickRallyShort =
          bearRibbon &&
          recentBounceHigh >= ema9 * 0.995 &&
          recentBounceHigh <= ema50 * 1.006 &&
          latest.close < ema9 &&
          latest.close < latest.open &&
          volumeSpikeRatio15m >= 1.0;

        const isBreakout15m = isLongBreakout15m || isShortBreakdown15m;
        const breakoutDirection: "LONG" | "SHORT" | null = isLongBreakout15m
          ? "LONG"
          : isShortBreakdown15m
            ? "SHORT"
            : null;

        // Stage 9.0/9.1 Tiered Precision Mean-Rev Pre-filter:
        // - Tier-1 (>=$1.5M effective liquidity): BB(20, 1.70), ADX 1H/4H >= 15
        // - Tier-2 (<$1.5M): stricter BB(20, 1.85), ADX 1H/4H >= 17, ATR <= 2.2%
        const bbMultForTier = isTier1 ? 1.7 : 1.85;
        const bbCurr = calcQuickBb(closes, 20, bbMultForTier);
        const bbPrev = calcQuickBb(closes.slice(0, Math.max(1, closes.length - 1)), 20, bbMultForTier);

        const quickMeanRevLong =
          bbCurr.lower > 0 &&
          (latest.low <= bbCurr.lower || prevBar.low <= bbPrev.lower) &&
          latest.close > latest.open &&
          quickRsi >= 20 &&
          quickRsi <= 44 &&
          volumeSpikeRatio15m >= 1.0 &&
          abs24h <= 18;
        const quickMeanRevShort =
          !quickMeanRevLong &&
          bbCurr.upper > 0 &&
          (latest.high >= bbCurr.upper || prevBar.high >= bbPrev.upper) &&
          latest.close < latest.open &&
          quickRsi >= 56 &&
          quickRsi <= 80 &&
          volumeSpikeRatio15m >= 1.0 &&
          abs24h <= 18;

        const isMeanRev15m = quickMeanRevLong || quickMeanRevShort;
        const meanRevDirection: "LONG" | "SHORT" | null = quickMeanRevLong
          ? "LONG"
          : quickMeanRevShort
            ? "SHORT"
            : null;

        // Stage 9.1/9.2 Dual Precision Engine: MEAN_REV_TREND + PRECISION CLEAN_BREAKOUT
        const isPrecisionOnly = env.LIVE_STRATEGY_PROFILE === "PRECISION_80";
        const passesLong =
          (isPrecisionOnly
            ? quickMeanRevLong || isLongBreakout15m
            : quickMeanRevLong || quickPullbackLong || isLongBreakout15m) &&
          dirFilter !== "SHORT";
        const passesShort =
          (isPrecisionOnly
            ? quickMeanRevShort || isShortBreakdown15m
            : quickMeanRevShort || quickRallyShort || isShortBreakdown15m) &&
          dirFilter !== "LONG";
        const techPrefilterPassed = passesLong || passesShort;
        const leaderImpulseAligned =
          (passesLong && leaderImpulseBull) || (passesShort && leaderImpulseBear);

        const priceChange24hPct = Number(ticker.priceChangePercent.toFixed(2));
        const isBearCandidate = passesShort || (!passesLong && priceChange24hPct < -0.5);
        const dirChg = isBearCandidate ? -priceChange24hPct : priceChange24hPct;
        const dirMom = isBearCandidate ? -momentum15mPct : momentum15mPct;

        let volPoints = 0;
        if (volumeSpikeRatio15m >= 1.1 && volumeSpikeRatio15m <= 4.0) {
          volPoints = clamp(24 + (volumeSpikeRatio15m - 1.1) * 5.0, 24, 38);
        } else if (volumeSpikeRatio15m > 4.0 && volumeSpikeRatio15m <= 6.5) {
          volPoints = 24;
        } else if (volumeSpikeRatio15m > 6.5) {
          volPoints = clamp(18 - (volumeSpikeRatio15m - 6.5) * 1.8, 6, 18);
        } else {
          volPoints = clamp(volumeSpikeRatio15m * 18, 6, 20);
        }

        let breakoutPoints = 0;
        if (isMeanRev15m) {
          breakoutPoints = 30;
        } else if (isBreakout15m) {
          breakoutPoints = 29;
        } else if (dirChg >= 0.3 && dirChg <= 12) {
          breakoutPoints = 24;
        } else if (dirChg >= -2 && dirChg < 0.3) {
          breakoutPoints = 16;
        } else if (dirChg > 12 && dirChg <= 18) {
          breakoutPoints = 8;
        } else if (dirChg > 18) {
          breakoutPoints = -20 - Math.min(18, (dirChg - 18) * 0.9);
        } else {
          breakoutPoints = 4;
        }

        let momPoints = 0;
        if (dirMom >= 0.1 && dirMom <= 2.2) {
          momPoints = clamp(12 + dirMom * 4.0, 12, 20);
        } else if (dirMom > 2.2 && dirMom <= 3.8) {
          momPoints = 11;
        } else if (dirMom > 3.8) {
          momPoints = 3;
        } else if (dirMom >= -0.8) {
          momPoints = 6;
        } else {
          momPoints = 0;
        }

        const liqPoints =
          effectiveLiq >= minVol
            ? clamp(10 + (Math.log10(Math.max(effectiveLiq, 100_000)) - 6.17) * 4.5, 10, 18)
            : 8;

        const prefilterBonus = techPrefilterPassed ? 10 : 0;
        const leaderBetaBonus = leaderImpulseAligned ? 5 : 0;
        const scoutScore = Math.round(
          clamp(volPoints + breakoutPoints + momPoints + liqPoints + prefilterBonus + leaderBetaBonus, 0, 100)
        );

        const reasons: string[] = [];
        if (quickMeanRevLong) {
          reasons.push(`15m Precision BB Mean-Rev (LONG) | RSI ${Math.round(quickRsi)} | Hajm ${volumeSpikeRatio15m}x`);
        } else if (quickMeanRevShort) {
          reasons.push(`15m Precision BB Mean-Rev (SHORT) | RSI ${Math.round(quickRsi)} | Hajm ${volumeSpikeRatio15m}x`);
        } else if (isLongBreakout15m) {
          reasons.push(`15m Precision Clean Breakout (LONG) | Hajm ${volumeSpikeRatio15m}x | Tana ${candleBodyAtrRatio}x ATR`);
        } else if (isShortBreakdown15m) {
          reasons.push(`15m Precision Clean Breakdown (SHORT) | Hajm ${volumeSpikeRatio15m}x | Tana ${candleBodyAtrRatio}x ATR`);
        } else if (quickPullbackLong) {
          reasons.push(`15m EMA9/21 Pullback-Reclaim (LONG)`);
        } else if (quickRallyShort) {
          reasons.push(`15m EMA9/21 Rally-Rejection (SHORT)`);
        }
        if (leaderImpulseAligned) {
          reasons.push(`${affinity.badgeUz} • ${affinity.primaryLeader} impulsi bilan hamohang`);
        }
        if (priceChange24hPct >= 0.5 && priceChange24hPct <= 12) {
          reasons.push(`Sog'lom LONG trend zonasi (+${priceChange24hPct}%)`);
        } else if (priceChange24hPct <= -0.5 && priceChange24hPct >= -12) {
          reasons.push(`Nazoratli SHORT trend zonasi (${priceChange24hPct}%)`);
        } else if (Math.abs(priceChange24hPct) > 18) {
          reasons.push(`Haddan tashqari cho'zilgan 24s harakat (${priceChange24hPct}%)`);
        }
        if (ticker.quoteVolume >= minVol) {
          reasons.push(`Kuchli likvidlik ($${(ticker.quoteVolume / 1_000_000).toFixed(1)}M)`);
        } else if (globalVol >= GLOBAL_BRIDGE_MIN_BINANCE_VOL) {
          reasons.push(
            `Global ko'prik likvidlik (MEXC $${Math.round(ticker.quoteVolume / 1000)}K | Global $${(globalVol / 1_000_000).toFixed(1)}M)`
          );
        } else if (!wildcardSet.has(ticker.symbol)) {
          reasons.push(`Adaptiv likvid koin ($${Math.round(ticker.quoteVolume / 1000)}K)`);
        } else {
          reasons.push(`Wildcard faol koin ($${Math.round(ticker.quoteVolume / 1000)}K)`);
        }

        const isHealthySetup =
          techPrefilterPassed ||
          (dirChg >= 0.5 &&
            dirChg <= 12 &&
            volumeSpikeRatio15m >= 1.1 &&
            volumeSpikeRatio15m <= 5.0 &&
            dirMom > 0);
        const isAnomaly = isHealthySetup || (scoutScore >= 64 && Math.abs(priceChange24hPct) <= 18);

        let isNewAlert = false;
        if (isAnomaly) {
          const prevAlertTs = alertCooldownMap.get(ticker.symbol) || 0;
          if (now - prevAlertTs >= COOLDOWN_MS) {
            alertCooldownMap.set(ticker.symbol, now);
            isNewAlert = true;
          }
        }

        return {
          symbol: ticker.symbol,
          exchange: "MEXC",
          lastPrice: ticker.lastPrice,
          priceChange24hPct,
          quoteVolume24hUsd: Math.round(ticker.quoteVolume),
          globalQuoteVolume24hUsd: Math.round(globalVol),
          volumeSpikeRatio15m,
          momentum15mPct,
          scoutScore,
          isAnomaly,
          isNewAlert,
          isBreakout15m,
          breakoutDirection,
          isMeanRev15m,
          meanRevDirection,
          candleBodyAtrRatio,
          isWildcard: wildcardSet.has(ticker.symbol),
          techPrefilterPassed,
          leaderGroup: affinity.group,
          leaderBadgeUz: affinity.badgeUz,
          leaderImpulseAligned,
          reasons,
          detectedAt: new Date(now).toISOString()
        };
      } catch {
        return null;
      }
    }
  );

  // Prune stale cache entries so RAM remains bounded on Render 512MB
  if (scoutKlines15mCache.size > 400) {
    const cutoff = Date.now() - KLINES_CACHE_TTL_MS;
    for (const [k, v] of scoutKlines15mCache.entries()) {
      if (v.fetchedAt < cutoff) scoutKlines15mCache.delete(k);
    }
  }

  const allEvaluated = evaluated.filter((c): c is ScoutCandidate => c !== null);
  const prefilterPassedCount = allEvaluated.filter((c) => c.techPrefilterPassed).length;

  // Bubble real technical setups (and active BTC/ETH beta-aligned setups) to top, then sort by scoutScore
  const sorted = allEvaluated.sort((a, b) => {
    const aPass = a.techPrefilterPassed ? 1 : 0;
    const bPass = b.techPrefilterPassed ? 1 : 0;
    if (aPass !== bPass) return bPass - aPass;
    const aBeta = a.leaderImpulseAligned ? 1 : 0;
    const bBeta = b.leaderImpulseAligned ? 1 : 0;
    if (aBeta !== bBeta) return bBeta - aBeta;
    return b.scoutScore - a.scoutScore;
  });

  return {
    scannedAt: new Date(now).toISOString(),
    durationMs: Date.now() - started,
    activeMirror: getActiveMexcMirror(),
    totalUsdtPairs: usdtTickers.length,
    filteredOutCount,
    liquidEligibleCount: Math.max(eligible.length, primaryUniverse.length),
    deepScannedCount: allEvaluated.length,
    prefilterPassedCount,
    wildcardCount: wildcards.length,
    anomaliesDetected: allEvaluated.filter((c) => c.isAnomaly).length,
    candidates: sorted.slice(0, 60)
  };
}
