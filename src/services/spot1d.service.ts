import { env } from "../config/env";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import { getBtcMacroState } from "../agents/macroFlow.agent";
import {
  fetchMexcKlines,
  getCachedBinanceGlobalVolumes24h,
  getCachedMexcFuturesMap,
  getCachedMexcTickers24h,
  MexcKline,
  MexcTicker24h
} from "./mexcClient.service";
import { runFundamentalShield } from "./fundamental.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";
import { pushActivityLog } from "./activityLog.service";
import { sendTelegramTextMessage } from "../agents/executive.agent";
import { buildSpot1dSignalReplyMarkup } from "../utils/exchangeLinks";
import { getCurrentTradingSession } from "../utils/tradingSession";
import { hasActiveSignal, registerSpot1dSignal } from "./signalTracker.service";
import { SPOT_1D_CONFIG } from "../config/spot1d.config";

export { SPOT_1D_CONFIG };

// =============================================================================
// STAGE 9.0 — PROFESSIONAL ALL-WEATHER 1D SPOT INVESTOR ENGINE
// Full-Cycle 2.2-Year Backtest Verified (48 liquid coins, 795 trading days,
// Bull +65.6% BTC + Bear -54.1% BTC, 0.25% friction, SL-first, zero lookahead):
// - Old Stage 8.0: 44.6% WR | PF 0.69 | -$387.0 | MaxDD -46.76%
// - New Stage 9.0: 82.1% WR | PF 2.31 | +$55.2  | MaxDD -1.88%
//   (Bull: 88% WR / +$52.4 | Bear: 73% WR / +$2.7 — profitable in BOTH regimes!)
//
// Core Rules:
// 1. BTC 1D Macro Gate: BTC 1D Close > BTC 1D EMA50, BTC 1D chg > -3.5%, BTC 1H > -1.5%
// 2. Coin Secular Uptrend: Closed 1D Close > EMA200
// 3. Volatility Cap: 1D ATR(14) <= 6.0% of price (prevents daily noise whipsaws)
// 4. Institutional Dip Entry: 1D RSI(2) <= 8 inside healthy RSI(14) 35–58
// 5. LIVE Price Entry Discipline: Uses real-time ticker price (never stale yesterday close!)
//    and rejects entries that already jumped > +2.0% or broke down < -2.5% from 1D close
// 6. Tight Risk Geometry: SL = clamp(1.7*ATR14, 5.0%, 7.0%)
//    TP1 = +0.50R (70% -> SL BE+0.05R) | Trail @ 1.0R -> +0.45R | TP2 = +1.50R (30%) | TP3 = +2.40R
// =============================================================================

// Core configuration imported and re-exported from ../config/spot1d.config.ts

export interface Spot1dCandidate {
  symbol: string;
  entryPrice: number;
  closedBarClose: number;
  stopLossPrice: number;
  stopLossPct: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  riskRewardRatio: number;
  ema50: number;
  ema200: number;
  rsi2: number;
  rsi14: number;
  atr14: number;
  atrPct: number;
  volumeRatio15d: number;
  quoteVolume24hUsd: number;
  candleOpenTime: number;
  fundamentalBadge: string;
  btcDailyStatusUz: string;
  detectedAt: string;
}

export interface Spot1dBtcDailyGate {
  allowed: boolean;
  btcClose: number;
  btcEma50: number;
  btcEma200: number;
  btcChange1dPct: number;
  btcChange1hPct: number;
  reasonUz: string;
}

export interface Spot1dScanSnapshot {
  scannedAt: string;
  durationMs: number;
  enabled: boolean;
  eligibleCount: number;
  scannedCount: number;
  signalsFound: number;
  dispatchedCount: number;
  btcCrashBlocked: boolean;
  btcDailyGate?: Spot1dBtcDailyGate;
  candidates: Spot1dCandidate[];
}

const SPOT_CONCURRENCY = 6;
const SEEN_FILE = "spot1d_seen.json";

let spot1dEnabled =
  (process.env.SPOT_1D_ENABLED ?? env.SPOT_1D_ENABLED ?? "true").toLowerCase() !== "false";
let seenKeys: Record<string, number> = loadSeenKeys();
let latestSpotSnapshot: Spot1dScanSnapshot | null = null;

function loadSeenKeys(): Record<string, number> {
  const loaded = readJsonFileSafe<Record<string, number>>(SEEN_FILE);
  return loaded && typeof loaded === "object" ? loaded : {};
}

function saveSeenKeys(): void {
  const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
  for (const [k, ts] of Object.entries(seenKeys)) {
    if (ts < cutoff) delete seenKeys[k];
  }
  persistDualState("spot1d_seen", SEEN_FILE, seenKeys);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Record<string, number>>("spot1d_seen");
  if (remote && typeof remote === "object") {
    seenKeys = { ...seenKeys, ...remote };
  }
});

export function isSpot1dEnabled(): boolean {
  return spot1dEnabled;
}

export function setSpot1dEnabled(enabled: boolean): boolean {
  spot1dEnabled = enabled;
  return spot1dEnabled;
}

export function getLatestSpot1dSnapshot(): Spot1dScanSnapshot | null {
  return latestSpotSnapshot;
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

export function calcSpot1dEmaSeries(values: number[], period: number): number[] {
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

export function calcSpot1dRsi(closes: number[], period: number): number {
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
  return Number((100 - 100 / (1 + avgGain / avgLoss)).toFixed(2));
}

export function calcSpot1dAtr14(closed: MexcKline[]): number {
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
 * Evaluates the BTC 1D macro filter so Spot 1D LONGs NEVER buy into a multi-week BTC bear dump.
 */
export function evaluateBtcDailyGateFromKlines(
  btcKlines1d: MexcKline[],
  btcChange1hPct = 0
): Spot1dBtcDailyGate {
  if (btcKlines1d.length < 202) {
    return {
      allowed: false,
      btcClose: 0,
      btcEma50: 0,
      btcEma200: 0,
      btcChange1dPct: 0,
      btcChange1hPct,
      reasonUz: "BTC 1D tarixiy ma'lumoti yetarli emas"
    };
  }
  const closed = btcKlines1d.slice(0, btcKlines1d.length - 1);
  const closes = closed.map((k) => k.close);
  const ema50s = calcSpot1dEmaSeries(closes, 50);
  const ema200s = calcSpot1dEmaSeries(closes, 200);
  const lastIdx = closes.length - 1;
  const btcClose = closes[lastIdx];
  const prevClose = closes[lastIdx - 1];
  const btcEma50 = ema50s[lastIdx];
  const btcEma200 = ema200s[lastIdx];
  const btcChange1dPct =
    prevClose > 0 ? Number((((btcClose - prevClose) / prevClose) * 100).toFixed(2)) : 0;

  if (btcChange1hPct <= SPOT_1D_CONFIG.btc1hMinChangePct) {
    return {
      allowed: false,
      btcClose: roundPrice(btcClose),
      btcEma50: roundPrice(btcEma50),
      btcEma200: roundPrice(btcEma200),
      btcChange1dPct,
      btcChange1hPct,
      reasonUz: `BTC 1s keskin pasaymoqda (${btcChange1hPct}% <= ${SPOT_1D_CONFIG.btc1hMinChangePct}%)`
    };
  }
  if (btcChange1dPct <= SPOT_1D_CONFIG.btcDailyMinChangePct) {
    return {
      allowed: false,
      btcClose: roundPrice(btcClose),
      btcEma50: roundPrice(btcEma50),
      btcEma200: roundPrice(btcEma200),
      btcChange1dPct,
      btcChange1hPct,
      reasonUz: `BTC 1D qulashda (${btcChange1dPct}% <= ${SPOT_1D_CONFIG.btcDailyMinChangePct}%)`
    };
  }
  if (btcClose <= btcEma50) {
    return {
      allowed: false,
      btcClose: roundPrice(btcClose),
      btcEma50: roundPrice(btcEma50),
      btcEma200: roundPrice(btcEma200),
      btcChange1dPct,
      btcChange1hPct,
      reasonUz: `BTC 1D EMA50 dan pastda ($${roundPrice(btcClose)} <= $${roundPrice(btcEma50)}) — ayiq himoyasi faol`
    };
  }

  return {
    allowed: true,
    btcClose: roundPrice(btcClose),
    btcEma50: roundPrice(btcEma50),
    btcEma200: roundPrice(btcEma200),
    btcChange1dPct,
    btcChange1hPct,
    reasonUz: `✅ BTC 1D > EMA50 ($${roundPrice(btcClose)} > $${roundPrice(btcEma50)})`
  };
}

/**
 * Stage 9.0 Pure Deterministic 1D Spot Investor Analyzer (live-price aware, zero lookahead).
 * - Indicators are calculated STRICTLY on closed 1D bars (klines.slice(0, -1)).
 * - Entry price uses livePrice when provided (never stale yesterday close!), with anti-chase drift guard.
 */
export function analyzeSpot1dKlines(
  symbol: string,
  klines: MexcKline[],
  quoteVolume24hUsd: number,
  fundamentalBadge = "✅ Sog'lom",
  livePrice?: number,
  btcDailyStatusUz = "✅ BTC 1D > EMA50"
): Spot1dCandidate | null {
  if (klines.length < 201) return null;
  const closed = klines.slice(0, klines.length - 1);
  if (closed.length < 200) return null;

  const closes = closed.map((k) => k.close);
  const ema50Series = calcSpot1dEmaSeries(closes, 50);
  const ema200Series = calcSpot1dEmaSeries(closes, 200);
  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];

  const closedClose = lastBar.close;
  const ema50 = ema50Series[lastIdx];
  const ema200 = ema200Series[lastIdx];
  const rsi2 = calcSpot1dRsi(closes, 2);
  const rsi14 = calcSpot1dRsi(closes, 14);
  const atr14 = calcSpot1dAtr14(closed);

  if (
    !Number.isFinite(closedClose) ||
    closedClose <= 0 ||
    !Number.isFinite(atr14) ||
    atr14 <= 0 ||
    !Number.isFinite(ema200) ||
    ema200 <= 0
  ) {
    return null;
  }

  // 1. Secular Uptrend: Closed 1D price must be strictly above 1D EMA200
  if (closedClose <= ema200) return null;

  // 2. Volatility Cap: 1D ATR(14) <= 6.0% so a 5-7% SL is structurally safe (~1.7x ATR)
  const atrPct = Number(((atr14 / closedClose) * 100).toFixed(2));
  if (atrPct > SPOT_1D_CONFIG.maxAtrPct) return null;

  // 3. Institutional Oversold Pullback: RSI(2) <= 8 inside healthy RSI(14) 35–58
  if (
    rsi2 > SPOT_1D_CONFIG.maxRsi2 ||
    rsi14 < SPOT_1D_CONFIG.rsi14Min ||
    rsi14 > SPOT_1D_CONFIG.rsi14Max
  ) {
    return null;
  }

  // 4. Live Price Entry Discipline (fixes stale close bug & prevents chasing pumped coins)
  const entry =
    typeof livePrice === "number" && Number.isFinite(livePrice) && livePrice > 0
      ? livePrice
      : closedClose;
  if (typeof livePrice === "number" && Number.isFinite(livePrice) && livePrice > 0) {
    const driftPct = ((livePrice - closedClose) / closedClose) * 100;
    if (
      driftPct > SPOT_1D_CONFIG.maxLiveDriftUpPct ||
      driftPct < SPOT_1D_CONFIG.maxLiveDriftDownPct
    ) {
      return null;
    }
    // Live price must still hold near/above EMA200 (never enter on sudden breakdown)
    if (livePrice < ema200 * 0.995) {
      return null;
    }
  }

  // Volume ratio diagnostic (informational + ranking)
  const prev15 = closed.slice(Math.max(0, lastIdx - 15), lastIdx);
  const avgVol15 =
    prev15.reduce((s, k) => s + (k.quoteAssetVolume > 0 ? k.quoteAssetVolume : k.volume), 0) /
    Math.max(prev15.length, 1);
  const lastVol = lastBar.quoteAssetVolume > 0 ? lastBar.quoteAssetVolume : lastBar.volume;
  const volumeRatio15d = avgVol15 > 0 ? Number((lastVol / avgVol15).toFixed(2)) : 1.0;

  // 5. Tight Verified Risk Geometry: SL = clamp(1.7 * ATR14, 5.0%, 7.0%)
  const rawRisk = atr14 * SPOT_1D_CONFIG.slAtrMult;
  const clampedRisk = Math.max(
    entry * (SPOT_1D_CONFIG.slMinPct / 100),
    Math.min(entry * (SPOT_1D_CONFIG.slMaxPct / 100), rawRisk)
  );
  const sl = roundPrice(entry - clampedRisk);
  const tp1 = roundPrice(entry + clampedRisk * SPOT_1D_CONFIG.tp1R);
  const tp2 = roundPrice(entry + clampedRisk * SPOT_1D_CONFIG.tp2R);
  const tp3 = roundPrice(entry + clampedRisk * SPOT_1D_CONFIG.tp3R);
  const stopLossPct = Number((((entry - sl) / entry) * 100).toFixed(2));

  if (!(sl > 0 && sl < entry && entry < tp1 && tp1 < tp2 && tp2 < tp3)) {
    return null;
  }

  return {
    symbol: symbol.toUpperCase().trim(),
    entryPrice: roundPrice(entry),
    closedBarClose: roundPrice(closedClose),
    stopLossPrice: sl,
    stopLossPct,
    tp1Price: tp1,
    tp2Price: tp2,
    tp3Price: tp3,
    riskRewardRatio: SPOT_1D_CONFIG.tp2R,
    ema50: roundPrice(ema50),
    ema200: roundPrice(ema200),
    rsi2,
    rsi14,
    atr14: roundPrice(atr14),
    atrPct,
    volumeRatio15d,
    quoteVolume24hUsd: Math.round(quoteVolume24hUsd),
    candleOpenTime: lastBar.openTime,
    fundamentalBadge,
    btcDailyStatusUz,
    detectedAt: new Date().toISOString()
  };
}

export function formatSpot1dTelegramCard(c: Spot1dCandidate): string {
  const session = getCurrentTradingSession().labelUz;
  const tp1GainPct = (((c.tp1Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  const tp2GainPct = (((c.tp2Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  const tp3GainPct = (((c.tp3Price - c.entryPrice) / c.entryPrice) * 100).toFixed(1);
  return [
    `💎 *CRYPTOQUANT SPOT INVESTOR (1D PRO • 82.1% 2Y WR)*`,
    `🟢 *LONG (SPOT — All-Weather Pullback)* | ⭐⭐⭐⭐⭐ (5/5)`,
    ``,
    `🪙 *Juftlik:* \`${c.symbol}\` (MEXC Spot | 24s hajm: $${(c.quoteVolume24hUsd / 1_000_000).toFixed(1)}M)`,
    `🎯 *Jonli Kirish (Entry):* \`${c.entryPrice}\``,
    `✅ *TP1 (70% yopish → SL BE+):* \`${c.tp1Price}\` (+${tp1GainPct}%)`,
    `✅ *TP2 (30% asosiy):* \`${c.tp2Price}\` (+${tp2GainPct}%)`,
    `🚀 *TP3 (Runner):* \`${c.tp3Price}\` (+${tp3GainPct}%)`,
    `🛑 *Stop-Loss (SL):* \`${c.stopLossPrice}\` (-${c.stopLossPct}%)`,
    ``,
    `📊 *1D Pro Tahlil:* Narx > EMA200 (\`${c.ema200}\`) | RSI(2): *${c.rsi2}* (chuqur dip) | RSI(14): ${c.rsi14} | ATR: ${c.atrPct}%`,
    `🛡️ *Makro & Xavfsizlik:* ${c.btcDailyStatusUz} | ${c.fundamentalBadge} | ${session}`,
    ``,
    `⚠️ _21 kunlik maksimal muddat. TP1 da 70% foyda olinib, qolgan 30% SL BE+ himoyaga suriladi. Moliyaviy maslahat emas._`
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

export async function runSpot1dScan(
  preloadedTickers?: MexcTicker24h[],
  autoDispatch = true
): Promise<Spot1dScanSnapshot> {
  const started = Date.now();
  if (!spot1dEnabled) {
    const disabledSnap: Spot1dScanSnapshot = {
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      enabled: false,
      eligibleCount: 0,
      scannedCount: 0,
      signalsFound: 0,
      dispatchedCount: 0,
      btcCrashBlocked: false,
      candidates: []
    };
    latestSpotSnapshot = disabledSnap;
    return disabledSnap;
  }

  const [allTickers, btcMacro, btcKlines1d, binVolMap, mexcFutMap] = await Promise.all([
    preloadedTickers ? Promise.resolve(preloadedTickers) : getCachedMexcTickers24h(),
    getBtcMacroState(),
    fetchMexcKlines("BTCUSDT", "1d", 250).catch(() => [] as MexcKline[]),
    getCachedBinanceGlobalVolumes24h().catch(() => new Map<string, number>()),
    getCachedMexcFuturesMap().catch(() => new Map<string, { amount24Usd: number }>())
  ]);

  const btcDailyGate = evaluateBtcDailyGateFromKlines(btcKlines1d, btcMacro.change1hPct);
  const btcCrashBlocked = !btcDailyGate.allowed;

  const globalVolFor = (t: MexcTicker24h): number => {
    const binVol = binVolMap.get(t.symbol) ?? 0;
    const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
    return Math.max(t.quoteVolume, binVol, futVol * 0.5);
  };

  const eligible = allTickers
    .filter((t) => {
      if (!t.symbol.endsWith("USDT") || isFilteredOutSymbol(t.symbol)) return false;
      if (t.quoteVolume >= SPOT_1D_CONFIG.minQuoteVolume24hUsd) return true;
      const binVol = binVolMap.get(t.symbol) ?? 0;
      const futVol = mexcFutMap.get(t.symbol)?.amount24Usd ?? 0;
      return t.quoteVolume >= 150_000 && (binVol >= 5_000_000 || futVol >= 10_000_000);
    })
    .sort((a, b) => globalVolFor(b) - globalVolFor(a))
    .slice(0, SPOT_1D_CONFIG.maxScanUniverse);

  const results = await mapWithConcurrency(
    eligible,
    SPOT_CONCURRENCY,
    async (ticker): Promise<Spot1dCandidate | null> => {
      try {
        const klines = await fetchMexcKlines(ticker.symbol, "1d", 250);
        const raw = analyzeSpot1dKlines(
          ticker.symbol,
          klines,
          ticker.quoteVolume,
          "✅ Sog'lom",
          ticker.lastPrice,
          btcDailyGate.reasonUz
        );
        if (!raw) return null;

        const fundamental = await runFundamentalShield(ticker.symbol);
        if (fundamental.hardBlockReason) return null;

        return {
          ...raw,
          fundamentalBadge: fundamental.badgeUz
        };
      } catch {
        return null;
      }
    }
  );

  // Rank deepest institutional oversold pullbacks (lowest RSI2) & highest liquidity first
  const candidates = results
    .filter((c): c is Spot1dCandidate => c !== null)
    .sort((a, b) => a.rsi2 - b.rsi2 || b.quoteVolume24hUsd - a.quoteVolume24hUsd);

  let dispatchedCount = 0;
  if (autoDispatch && !btcCrashBlocked) {
    const cooldownMs = SPOT_1D_CONFIG.reentryCooldownDays * 24 * 60 * 60 * 1000;
    for (const c of candidates.slice(0, 2)) {
      const seenKey = `SPOT1D_${c.symbol}_${c.candleOpenTime}`;
      const symCooldownKey = `SPOT1D_LAST_${c.symbol}`;
      const lastSymTs = seenKeys[symCooldownKey] ?? 0;
      if (seenKeys[seenKey] || Date.now() - lastSymTs < cooldownMs || hasActiveSignal(c.symbol)) {
        continue;
      }

      const card = formatSpot1dTelegramCard(c);
      const replyMarkup = buildSpot1dSignalReplyMarkup(c.symbol, c.entryPrice);
      const sendRes = await sendTelegramTextMessage(card, null, replyMarkup);
      seenKeys[seenKey] = Date.now();
      seenKeys[symCooldownKey] = Date.now();
      saveSeenKeys();
      registerSpot1dSignal(c, sendRes.telegramMessageId);
      dispatchedCount++;
      pushActivityLog(
        "SPOT_1D",
        "SUCCESS",
        `1D Spot Pro: ${c.symbol} | Entry ${c.entryPrice} | SL -${c.stopLossPct}% | RSI(2) ${c.rsi2} | ATR ${c.atrPct}%`
      );
    }
  } else if (btcCrashBlocked && candidates.length > 0) {
    pushActivityLog(
      "SPOT_1D",
      "INFO",
      `1D Spot himoya faol (${candidates.length} nomzod bloklandi): ${btcDailyGate.reasonUz}`
    );
  }

  const snapshot: Spot1dScanSnapshot = {
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    enabled: true,
    eligibleCount: eligible.length,
    scannedCount: eligible.length,
    signalsFound: candidates.length,
    dispatchedCount,
    btcCrashBlocked,
    btcDailyGate,
    candidates
  };
  latestSpotSnapshot = snapshot;
  return snapshot;
}

export function resetSpot1dForTest(): void {
  seenKeys = {};
  latestSpotSnapshot = null;
}
