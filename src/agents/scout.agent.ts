import { env } from "../config/env";
import {
  fetchMexcKlines,
  fetchMexcTickers24h,
  getActiveMexcMirror,
  MexcKline,
  MexcTicker24h
} from "../services/mexcClient.service";
import { getActiveDirectionFilter } from "../services/subscription.service";
import { isTokenizedStockSymbol } from "../services/rwaStocks.service";

const STABLECOIN_BASES = new Set([
  "USDT", "USDC", "FDUSD", "TUSD", "DAI", "USDD", "USDP", "BUSD",
  "PYUSD", "USDE", "EUR", "EURC", "AEUR", "USD1", "RLUSD", "GUSD",
  "FRAX", "LUSD", "CRVUSD", "USTC", "EURT", "XAUT", "PAXG", "USAT",
  "GOLD", "SILVER", "OIL"
]);

const LEVERAGED_SUFFIXES = ["3L", "3S", "5L", "5S", "2L", "2S", "UP", "DOWN", "BULL", "BEAR"];
const BLOCKED_BASE_SUBSTRINGS = ["GOLD", "PAXG", "XAUT", "USOON"];

// Stage 9.0 Broad Precision Funnel defaults ($500K+ Primary + 35 Wildcards down to $250K = ~70-85 liquid MEXC coins)
const MIN_QUOTE_VOLUME_24H = Math.max(250_000, env.SCOUT_MIN_QUOTE_VOLUME_24H || 500_000);
const WILDCARD_MIN_QUOTE_VOLUME_24H = 250_000;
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
  const allTickers = preloadedTickers ?? (await fetchMexcTickers24h());
  const usdtTickers = allTickers.filter((t) => t.symbol.endsWith("USDT"));
  const dirFilter = getActiveDirectionFilter();

  const minVol = options?.minQuoteVolume ?? MIN_QUOTE_VOLUME_24H;
  const maxPrimary = options?.maxPrimary ?? MAX_UNIVERSE_PRIMARY;
  const wildcardSlots = options?.wildcardSlots ?? WILDCARD_SLOTS;

  const eligible: MexcTicker24h[] = [];
  const wildcardPool: MexcTicker24h[] = [];
  let filteredOutCount = 0;

  for (const t of usdtTickers) {
    if (isFilteredOutSymbol(t.symbol) || isDynamicStablecoinTicker(t)) {
      filteredOutCount++;
      continue;
    }
    if (t.quoteVolume >= minVol) {
      eligible.push(t);
    } else if (
      wildcardSlots > 0 &&
      t.quoteVolume >= WILDCARD_MIN_QUOTE_VOLUME_24H &&
      Math.abs(t.priceChangePercent) >= 3 &&
      Math.abs(t.priceChangePercent) <= 15
    ) {
      wildcardPool.push(t);
    } else {
      filteredOutCount++;
    }
  }

  // Stage 8.0 Dynamic Broad Universe:
  // 1. Sort all $1.5M+ pairs by 24h liquidity (most liquid TOP 50 scanned in first ~3s)
  const primaryUniverse = [...eligible]
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, maxPrimary);
  const primarySet = new Set(primaryUniverse.map((t) => t.symbol));

  // 2. Append up to 20 Wildcard emerging volume movers (ranked 281-500 with active momentum)
  const wildcards = wildcardPool
    .filter((t) => !primarySet.has(t.symbol))
    .sort(
      (a, b) =>
        b.quoteVolume * Math.abs(b.priceChangePercent) -
        a.quoteVolume * Math.abs(a.priceChangePercent)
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
        // Fetch 80 15m candles in a single lightweight call (reused by Technician with 0 extra API calls!)
        const klines = await fetchMexcKlines(ticker.symbol, "15m", 80);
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

        // Stage 1 Fast Technical Pre-filter (Pullback-Reclaim OR Clean Breakout)
        const bullRibbon = ema9 > ema21 && ema21 > ema50 && ema21Rising;
        const bearRibbon = ema9 < ema21 && ema21 < ema50 && ema21Falling;

        const isLongBreakout15m =
          bullRibbon &&
          latest.close > resistance18 &&
          latest.close > latest.open &&
          volumeSpikeRatio15m >= 1.5 &&
          candleBodyAtrRatio >= 0.6;
        const isShortBreakdown15m =
          bearRibbon &&
          latest.close < support18 &&
          latest.close < latest.open &&
          volumeSpikeRatio15m >= 1.5 &&
          candleBodyAtrRatio >= 0.6;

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

        // Stage 9.0 Tiered Precision Pre-filter:
        // - Tier-1 (>=$1.5M): BB(20, 1.70), ADX 1H/4H >= 15 (80.2% WR, +32% signals)
        // - Tier-2 ($250K-$1.5M): stricter BB(20, 1.85), ADX 1H/4H >= 17, ATR <= 2.2%
        const quickRsi = calcQuickRsi14(closes, 14);
        const bbMultForTier = ticker.quoteVolume >= 1_500_000 ? 1.7 : 1.85;
        const bbCurr = calcQuickBb(closes, 20, bbMultForTier);
        const bbPrev = calcQuickBb(closes.slice(0, Math.max(1, closes.length - 1)), 20, bbMultForTier);
        const abs24h = Math.abs(ticker.priceChangePercent);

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

        const isPrecisionOnly = env.LIVE_STRATEGY_PROFILE === "PRECISION_80";
        const passesLong =
          (isPrecisionOnly
            ? quickMeanRevLong
            : quickMeanRevLong || quickPullbackLong || isLongBreakout15m) &&
          dirFilter !== "SHORT";
        const passesShort =
          (isPrecisionOnly
            ? quickMeanRevShort
            : quickMeanRevShort || quickRallyShort || isShortBreakdown15m) &&
          dirFilter !== "LONG";
        const techPrefilterPassed = passesLong || passesShort;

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
          breakoutPoints = 28;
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
          ticker.quoteVolume >= minVol
            ? clamp(10 + (Math.log10(ticker.quoteVolume) - 6.17) * 4.5, 10, 18)
            : 6;

        const prefilterBonus = techPrefilterPassed ? 10 : 0;
        const scoutScore = Math.round(
          clamp(volPoints + breakoutPoints + momPoints + liqPoints + prefilterBonus, 0, 100)
        );

        const reasons: string[] = [];
        if (quickMeanRevLong) {
          reasons.push(`15m Precision BB Mean-Rev (LONG) | RSI ${Math.round(quickRsi)} | Hajm ${volumeSpikeRatio15m}x`);
        } else if (quickMeanRevShort) {
          reasons.push(`15m Precision BB Mean-Rev (SHORT) | RSI ${Math.round(quickRsi)} | Hajm ${volumeSpikeRatio15m}x`);
        } else if (isLongBreakout15m) {
          reasons.push(`15m Clean Breakout (LONG) | Hajm ${volumeSpikeRatio15m}x | Tana ${candleBodyAtrRatio}x ATR`);
        } else if (isShortBreakdown15m) {
          reasons.push(`15m Clean Breakdown (SHORT) | Hajm ${volumeSpikeRatio15m}x | Tana ${candleBodyAtrRatio}x ATR`);
        } else if (quickPullbackLong) {
          reasons.push(`15m EMA9/21 Pullback-Reclaim (LONG)`);
        } else if (quickRallyShort) {
          reasons.push(`15m EMA9/21 Rally-Rejection (SHORT)`);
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
        } else {
          reasons.push(`Wildcard faol koin ($${(ticker.quoteVolume / 1_000_000).toFixed(2)}M)`);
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

  // Bubble real technical setups (Pullback/Rally/Breakout) to top, then sort by scoutScore
  const sorted = allEvaluated.sort((a, b) => {
    const aPass = a.techPrefilterPassed ? 1 : 0;
    const bPass = b.techPrefilterPassed ? 1 : 0;
    if (aPass !== bPass) return bPass - aPass;
    return b.scoutScore - a.scoutScore;
  });

  return {
    scannedAt: new Date(now).toISOString(),
    durationMs: Date.now() - started,
    activeMirror: getActiveMexcMirror(),
    totalUsdtPairs: usdtTickers.length,
    filteredOutCount,
    liquidEligibleCount: eligible.length,
    deepScannedCount: allEvaluated.length,
    prefilterPassedCount,
    wildcardCount: wildcards.length,
    anomaliesDetected: allEvaluated.filter((c) => c.isAnomaly).length,
    candidates: sorted.slice(0, 60)
  };
}
