import { env } from "../config/env";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import { getBtcMacroState } from "../agents/macroFlow.agent";
import {
  fetchMexcKlines,
  getCachedMexcTickers24h,
  MexcKline,
  MexcTicker24h
} from "./mexcClient.service";
import { runFundamentalShield } from "./fundamental.service";
import { loadKvStateFromDb, persistDualState, readJsonFileSafe, registerDbHydrator } from "./persistence.service";
import { pushActivityLog } from "./activityLog.service";
import { sendTelegramTextMessage } from "../agents/executive.agent";
import { buildSpot1dSignalReplyMarkup } from "../utils/exchangeLinks";
import { getCurrentTradingSession } from "../utils/tradingSession";
import { hasActiveSignal, registerSpot1dSignal } from "./signalTracker.service";

// =============================================================================
// STAGE 8.0 — ISOLATED 1D SPOT INVESTOR SCANNER (Upgraded from @Cryptoavtoai_bot)
// - Liquid $4.5M+ /USDT Spot pairs only (excludes stablecoins, ETFs, RWA stocks)
// - Closed 1D candle: Close > EMA200, EMA50 > EMA200, 40 <= RSI <= 65, Vol >= 1.5x
// - Gated by MEXC Fundamental Shield (no ST/delist) + BTC flash-crash guard
// - ATR(14) targets: SL = -2*ATR, TP1 = +2*ATR (1:1), TP2 = +4*ATR (1:2), TP3 = +6*ATR
// =============================================================================

export interface Spot1dCandidate {
  symbol: string;
  entryPrice: number;
  stopLossPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  riskRewardRatio: number;
  ema50: number;
  ema200: number;
  rsi14: number;
  atr14: number;
  volumeRatio15d: number;
  quoteVolume24hUsd: number;
  candleOpenTime: number;
  fundamentalBadge: string;
  detectedAt: string;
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
  candidates: Spot1dCandidate[];
}

const MIN_SPOT_1D_QUOTE_VOLUME = 4_500_000; // $4.5M daily liquidity floor
const MAX_SPOT_1D_SCAN = 120;
const SPOT_CONCURRENCY = 6;
const SEEN_FILE = "spot1d_seen.json";

let spot1dEnabled = (process.env.SPOT_1D_ENABLED ?? env.SPOT_1D_ENABLED ?? "true").toLowerCase() !== "false";
let seenKeys: Record<string, number> = loadSeenKeys();
let latestSpotSnapshot: Spot1dScanSnapshot | null = null;

function loadSeenKeys(): Record<string, number> {
  const loaded = readJsonFileSafe<Record<string, number>>(SEEN_FILE);
  return loaded && typeof loaded === "object" ? loaded : {};
}

function saveSeenKeys(): void {
  // Prune entries older than 14 days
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

function calcEmaSeries(values: number[], period: number): number[] {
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
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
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
 * Pure deterministic 1D Spot analyzer (unit/E2E testable without network dependency).
 */
export function analyzeSpot1dKlines(
  symbol: string,
  klines: MexcKline[],
  quoteVolume24hUsd: number,
  fundamentalBadge = "✅ Sog'lom"
): Spot1dCandidate | null {
  if (klines.length < 201) return null;
  const closed = klines.slice(0, klines.length - 1);
  if (closed.length < 200) return null;

  const closes = closed.map((k) => k.close);
  const ema50Series = calcEmaSeries(closes, 50);
  const ema200Series = calcEmaSeries(closes, 200);
  const lastIdx = closed.length - 1;
  const lastBar = closed[lastIdx];

  const entry = lastBar.close;
  const ema50 = ema50Series[lastIdx];
  const ema200 = ema200Series[lastIdx];
  const rsi14 = calcRsi14(closes, 14);
  const atr14 = calcAtr14(closed);

  if (!Number.isFinite(atr14) || atr14 <= 0 || !Number.isFinite(ema200) || ema200 <= 0) {
    return null;
  }

  // Golden trend + healthy RSI pullback/momentum zone (40–65)
  if (!(entry > ema200 && ema50 > ema200 && rsi14 >= 40 && rsi14 <= 65)) {
    return null;
  }

  // Volume expansion vs prior 15 closed daily candles (excludes lastBar so it's not diluted)
  const prev15 = closed.slice(Math.max(0, lastIdx - 15), lastIdx);
  const avgVol15 =
    prev15.reduce((s, k) => s + (k.quoteAssetVolume > 0 ? k.quoteAssetVolume : k.volume), 0) /
    Math.max(prev15.length, 1);
  const lastVol = lastBar.quoteAssetVolume > 0 ? lastBar.quoteAssetVolume : lastBar.volume;
  const volumeRatio15d = avgVol15 > 0 ? Number((lastVol / avgVol15).toFixed(2)) : 0;

  if (volumeRatio15d < 1.5) {
    return null;
  }

  // Cap ATR risk between 2.5% and 14% for sane daily spot stops
  const rawRisk = atr14 * 2.0;
  const clampedRisk = Math.max(entry * 0.025, Math.min(entry * 0.14, rawRisk));
  const sl = roundPrice(entry - clampedRisk);
  const tp1 = roundPrice(entry + clampedRisk * 1.0);
  const tp2 = roundPrice(entry + clampedRisk * 2.0);
  const tp3 = roundPrice(entry + clampedRisk * 3.0);

  if (!(sl > 0 && sl < entry && entry < tp1 && tp1 < tp2 && tp2 < tp3)) {
    return null;
  }

  return {
    symbol: symbol.toUpperCase().trim(),
    entryPrice: roundPrice(entry),
    stopLossPrice: sl,
    tp1Price: tp1,
    tp2Price: tp2,
    tp3Price: tp3,
    riskRewardRatio: 2.0,
    ema50: roundPrice(ema50),
    ema200: roundPrice(ema200),
    rsi14,
    atr14: roundPrice(atr14),
    volumeRatio15d,
    quoteVolume24hUsd: Math.round(quoteVolume24hUsd),
    candleOpenTime: lastBar.openTime,
    fundamentalBadge,
    detectedAt: new Date().toISOString()
  };
}

export function formatSpot1dTelegramCard(c: Spot1dCandidate): string {
  const session = getCurrentTradingSession().labelUz;
  return [
    `💎 *CRYPTOQUANT SPOT INVESTOR (1D CHART)*`,
    `🟢 *LONG (SPOT — Uzoq muddatli)* | ⭐⭐⭐⭐⭐ (5/5)`,
    ``,
    `🪙 *Juftlik:* \`${c.symbol}\` (MEXC Spot | 24s hajm: $${(c.quoteVolume24hUsd / 1_000_000).toFixed(1)}M)`,
    `🎯 *Kirish (Entry):* \`${c.entryPrice}\``,
    `✅ *TP1 (1:1):* \`${c.tp1Price}\` (SL himoyaga suriladi)`,
    `✅ *TP2 (1:2 Asosiy):* \`${c.tp2Price}\``,
    `🚀 *TP3 (1:3 Runner):* \`${c.tp3Price}\``,
    `🛑 *Stop-Loss (SL):* \`${c.stopLossPrice}\``,
    ``,
    `📊 *1D Tahlil:* Narx > EMA200 (\`${c.ema200}\`), EMA50 > EMA200, RSI: ${c.rsi14}, Hajm: *${c.volumeRatio15d}x*`,
    `🛡️ *Fundamental:* ${c.fundamentalBadge} | ${session}`,
    ``,
    `⚠️ _Spot 1D signallari haftalar/oylar davomida yetilishi mumkin. Moliyaviy maslahat emas._`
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

  const allTickers = preloadedTickers ?? (await getCachedMexcTickers24h());
  const eligible = allTickers
    .filter(
      (t) =>
        t.symbol.endsWith("USDT") &&
        !isFilteredOutSymbol(t.symbol) &&
        t.quoteVolume >= MIN_SPOT_1D_QUOTE_VOLUME
    )
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, MAX_SPOT_1D_SCAN);

  const btcMacro = await getBtcMacroState();
  const btcCrashBlocked = btcMacro.change1hPct <= -1.5;

  const results = await mapWithConcurrency(
    eligible,
    SPOT_CONCURRENCY,
    async (ticker): Promise<Spot1dCandidate | null> => {
      try {
        const klines = await fetchMexcKlines(ticker.symbol, "1d", 250);
        const raw = analyzeSpot1dKlines(ticker.symbol, klines, ticker.quoteVolume);
        if (!raw) return null;

        // Verify MEXC Fundamental Shield (block ST / delist / halted spot coins)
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

  const candidates = results
    .filter((c): c is Spot1dCandidate => c !== null)
    .sort((a, b) => b.volumeRatio15d - a.volumeRatio15d);

  let dispatchedCount = 0;
  if (autoDispatch && !btcCrashBlocked) {
    for (const c of candidates.slice(0, 3)) {
      const seenKey = `SPOT1D_${c.symbol}_${c.candleOpenTime}`;
      if (seenKeys[seenKey] || hasActiveSignal(c.symbol)) continue;

      const card = formatSpot1dTelegramCard(c);
      const replyMarkup = buildSpot1dSignalReplyMarkup(c.symbol, c.entryPrice);
      const sendRes = await sendTelegramTextMessage(card, null, replyMarkup);
      seenKeys[seenKey] = Date.now();
      saveSeenKeys();
      registerSpot1dSignal(c, sendRes.telegramMessageId);
      dispatchedCount++;
      pushActivityLog(
        "SPOT_1D",
        "SUCCESS",
        `1D Spot signal: ${c.symbol} | Entry ${c.entryPrice} | Vol ${c.volumeRatio15d}x | RSI ${c.rsi14}`
      );
    }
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
    candidates
  };
  latestSpotSnapshot = snapshot;
  return snapshot;
}

export function resetSpot1dForTest(): void {
  seenKeys = {};
  latestSpotSnapshot = null;
}
