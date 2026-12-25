import { isFilteredOutSymbol } from "../agents/scout.agent";
import type { TrendRegime } from "../agents/macroFlow.agent";
import { analyzeTokenOnDemand, normalizeMexcSymbol } from "./tokenCheck.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";
import { generateCoinWatchAiNote } from "./aiAnalyst.service";
import { buildTradingViewMexcUrl } from "../utils/exchangeLinks";

// =============================================================================
// STAGE 8.2 — SMART PERSONAL COIN RADAR (EVENT-DRIVEN CRYPTO WATCHLIST)
// Monitors user-selected MEXC Spot crypto pairs 24/7 across ALL 5 Agents:
// - 60s Fast Monitor (0 extra API calls): ±X% price surge/drop + S/R breakout
// - 15m Deep Radar: 1H/4H trend shift, EMA50 cross, RSI <=30/>=70, Vol >=2.0x,
//   Whale OBI/Taker pressure, OI delta, & Precision-80 ready entry!
// - Strict anti-spam per-event cooldowns + Dual-Mode Persistence (JSON + Postgres)
// =============================================================================

export interface WatchedCoinItem {
  symbol: string;
  moveThresholdPct: number;
  addedAt: string;
  anchorPrice: number;
  lastPrice: number;
  lastSupport: number;
  lastResistance: number;
  lastTrend1h: TrendRegime;
  lastTrend4h: TrendRegime;
  lastAbove1hEma50: boolean;
  lastAbove4hEma50: boolean;
  lastRsi14: number;
  lastAdx14: number;
  lastObiRatio: number;
  lastTakerBuyPct: number;
  lastOiChange1hPct: number | null;
  lastCheckedAt: string;
  cooldowns: Record<string, number>;
  alertsSentCount: number;
  lastAlertSummary: string | null;
}

export interface WatchAlertDispatch {
  symbol: string;
  severity: "INFO" | "WARN" | "ALERT" | "SUCCESS";
  eventKeys: string[];
  summaryLog: string;
  telegramCaption: string;
  replyMarkup: Record<string, unknown>;
  chartPng?: Buffer | null;
}

export interface AddWatchResult {
  ok: boolean;
  error?: string;
  item?: WatchedCoinItem;
  passportCaption?: string;
  chartPng?: Buffer;
  replyMarkup?: Record<string, unknown>;
}

const WATCH_FILE = "coin_watchlist.json";
const MAX_WATCHED_COINS = 8;
const DEFAULT_THRESHOLD_PCT = 2.5;
const MIN_THRESHOLD_PCT = 0.5;
const MAX_THRESHOLD_PCT = 15.0;

// Anti-spam per-event cooldown windows (ms)
const COOLDOWN_PRICE_MS = 30 * 60 * 1000; // 30m
const COOLDOWN_LEVEL_MS = 45 * 60 * 1000; // 45m
const COOLDOWN_TREND_MS = 60 * 60 * 1000; // 60m
const COOLDOWN_INDICATOR_MS = 45 * 60 * 1000; // 45m
const COOLDOWN_WHALE_MS = 60 * 60 * 1000; // 60m
const COOLDOWN_SIGNAL_MS = 90 * 60 * 1000; // 90m

let watchedCoins: WatchedCoinItem[] = loadState();

function normalizeItem(raw: Partial<WatchedCoinItem>): WatchedCoinItem | null {
  const symbol = String(raw.symbol || "").toUpperCase().trim();
  if (!symbol || !symbol.endsWith("USDT")) return null;
  const threshold = Number(raw.moveThresholdPct ?? DEFAULT_THRESHOLD_PCT);
  return {
    symbol,
    moveThresholdPct: Number.isFinite(threshold)
      ? Math.max(MIN_THRESHOLD_PCT, Math.min(MAX_THRESHOLD_PCT, Number(threshold.toFixed(2))))
      : DEFAULT_THRESHOLD_PCT,
    addedAt: String(raw.addedAt || new Date().toISOString()),
    anchorPrice: Number(raw.anchorPrice ?? raw.lastPrice ?? 0),
    lastPrice: Number(raw.lastPrice ?? raw.anchorPrice ?? 0),
    lastSupport: Number(raw.lastSupport ?? 0),
    lastResistance: Number(raw.lastResistance ?? 0),
    lastTrend1h:
      raw.lastTrend1h === "BULLISH" || raw.lastTrend1h === "BEARISH" ? raw.lastTrend1h : "NEUTRAL",
    lastTrend4h:
      raw.lastTrend4h === "BULLISH" || raw.lastTrend4h === "BEARISH" ? raw.lastTrend4h : "NEUTRAL",
    lastAbove1hEma50: raw.lastAbove1hEma50 !== false,
    lastAbove4hEma50: raw.lastAbove4hEma50 !== false,
    lastRsi14: Number(raw.lastRsi14 ?? 50),
    lastAdx14: Number(raw.lastAdx14 ?? 20),
    lastObiRatio: Number(raw.lastObiRatio ?? 1),
    lastTakerBuyPct: Number(raw.lastTakerBuyPct ?? 50),
    lastOiChange1hPct: typeof raw.lastOiChange1hPct === "number" ? raw.lastOiChange1hPct : null,
    lastCheckedAt: String(raw.lastCheckedAt || new Date().toISOString()),
    cooldowns: raw.cooldowns && typeof raw.cooldowns === "object" ? { ...raw.cooldowns } : {},
    alertsSentCount: Number(raw.alertsSentCount ?? 0),
    lastAlertSummary: raw.lastAlertSummary ?? null
  };
}

function loadState(): WatchedCoinItem[] {
  const parsed = readJsonFileSafe<Partial<WatchedCoinItem>[]>(WATCH_FILE);
  if (!Array.isArray(parsed)) return [];
  return parsed.map(normalizeItem).filter((x): x is WatchedCoinItem => x !== null).slice(0, MAX_WATCHED_COINS);
}

function saveState(): void {
  persistDualState("coin_watchlist", WATCH_FILE, watchedCoins);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Partial<WatchedCoinItem>[]>("coin_watchlist");
  if (Array.isArray(remote)) {
    watchedCoins = remote
      .map(normalizeItem)
      .filter((x): x is WatchedCoinItem => x !== null)
      .slice(0, MAX_WATCHED_COINS);
  }
});

function canFireEvent(item: WatchedCoinItem, key: string, cooldownMs: number, now: number): boolean {
  const lastTs = item.cooldowns[key] ?? 0;
  return now - lastTs >= cooldownMs;
}

function markEventFired(item: WatchedCoinItem, key: string, now: number): void {
  item.cooldowns[key] = now;
}

export function buildWatchAlertReplyMarkup(symbol: string, livePrice: number) {
  const sym = symbol.toUpperCase().trim();
  const safePx = Number.isFinite(livePrice) ? String(livePrice) : "0";
  return {
    inline_keyboard: [
      [
        { text: "📈 TradingView (15M)", url: buildTradingViewMexcUrl(sym, "15") },
        { text: "🔄 Jonli narx", callback_data: `sig_refresh:${sym}:${safePx}` }
      ],
      [
        { text: "📊 1H Grafik", callback_data: `sig_1h:${sym}` },
        { text: "🔎 To'liq tahlil", callback_data: `watch_check:${sym}` }
      ],
      [
        { text: "🛒 Demo $100", callback_data: `demo_buy:${sym}:100` },
        { text: "💵 Demo $50", callback_data: `demo_buy:${sym}:50` },
        { text: "🔕 O'chirish", callback_data: `watch_remove:${sym}` }
      ]
    ]
  };
}

export function listWatchedCoins(): WatchedCoinItem[] {
  return watchedCoins.map((w) => ({ ...w, cooldowns: { ...w.cooldowns } }));
}

export function isCoinWatched(rawSymbol: string): boolean {
  try {
    const sym = normalizeMexcSymbol(rawSymbol);
    return watchedCoins.some((w) => w.symbol === sym);
  } catch {
    return false;
  }
}

export function removeWatchedCoin(rawSymbol: string): { ok: boolean; symbol?: string; error?: string } {
  try {
    const sym = normalizeMexcSymbol(rawSymbol);
    const before = watchedCoins.length;
    watchedCoins = watchedCoins.filter((w) => w.symbol !== sym);
    if (watchedCoins.length === before) {
      return { ok: false, symbol: sym, error: `${sym} kuzatuv ro'yxatida topilmadi.` };
    }
    saveState();
    return { ok: true, symbol: sym };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Noto'g'ri koin nomi" };
  }
}

export async function addWatchedCoin(
  rawSymbol: string,
  rawThresholdPct?: number
): Promise<AddWatchResult> {
  let symbol: string;
  try {
    symbol = normalizeMexcSymbol(rawSymbol);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Koin nomi noto'g'ri" };
  }

  // Strictly crypto only (blocks stablecoins, leveraged ETFs, and RWA tokenized stocks)
  if (isFilteredOutSymbol(symbol)) {
    return {
      ok: false,
      error: `${symbol} qo'shilmadi — faqat MEXC Spot kripto USDT juftliklari kuzatiladi (stablecoin, ETF va RWA aksiyalar emas).`
    };
  }

  const moveThresholdPct =
    typeof rawThresholdPct === "number" && Number.isFinite(rawThresholdPct)
      ? Math.max(MIN_THRESHOLD_PCT, Math.min(MAX_THRESHOLD_PCT, Number(rawThresholdPct.toFixed(2))))
      : DEFAULT_THRESHOLD_PCT;

  const existingIdx = watchedCoins.findIndex((w) => w.symbol === symbol);
  if (existingIdx === -1 && watchedCoins.length >= MAX_WATCHED_COINS) {
    return {
      ok: false,
      error: `Kuzatuv ro'yxati to'lgan (maks ${MAX_WATCHED_COINS} ta koin). Avval birortasini /unwatch orqali o'chiring.`
    };
  }

  // Run full live 5-Agent baseline snapshot (works for ANY liquid or emerging MEXC Spot crypto!)
  const analysis = await analyzeTokenOnDemand(symbol);
  const { scout, technician, macroFlow, orderFlow, criticRisk } = analysis.record;
  const nowIso = new Date().toISOString();

  const item: WatchedCoinItem = {
    symbol,
    moveThresholdPct,
    addedAt: existingIdx >= 0 ? watchedCoins[existingIdx].addedAt : nowIso,
    anchorPrice: technician.entryPrice,
    lastPrice: technician.entryPrice,
    lastSupport: technician.supportLevel,
    lastResistance: technician.resistanceLevel,
    lastTrend1h: macroFlow.trend1h ?? macroFlow.regime,
    lastTrend4h: macroFlow.trend4h ?? macroFlow.regime,
    lastAbove1hEma50: macroFlow.above1hEma50 !== false,
    lastAbove4hEma50: macroFlow.above4hEma50 !== false,
    lastRsi14: technician.rsi14,
    lastAdx14: technician.adx14,
    lastObiRatio: orderFlow && !orderFlow.degraded ? orderFlow.weightedObiRatio : macroFlow.bidAskRatio,
    lastTakerBuyPct: orderFlow && !orderFlow.degraded ? orderFlow.takerBuyPct : 50,
    lastOiChange1hPct: typeof macroFlow.openInterestChange1hPct === "number" ? macroFlow.openInterestChange1hPct : null,
    lastCheckedAt: nowIso,
    cooldowns: existingIdx >= 0 ? watchedCoins[existingIdx].cooldowns : {},
    alertsSentCount: existingIdx >= 0 ? watchedCoins[existingIdx].alertsSentCount : 0,
    lastAlertSummary: existingIdx >= 0 ? watchedCoins[existingIdx].lastAlertSummary : null
  };

  if (existingIdx >= 0) {
    watchedCoins[existingIdx] = item;
  } else {
    watchedCoins.push(item);
  }
  saveState();

  const chgSign = scout.priceChange24hPct >= 0 ? "+" : "";
  const oiTag =
    item.lastOiChange1hPct !== null
      ? ` | OI 1s: ${item.lastOiChange1hPct >= 0 ? "+" : ""}${item.lastOiChange1hPct}%`
      : "";
  const passportCaption = [
    `👁️ *SHAXSIY KOIN RADARI YOQILDI — ${symbol}*`,
    ``,
    `💵 *Joriy narx:* \`${item.lastPrice}\` (24s: ${chgSign}${scout.priceChange24hPct}% | Hajm: $${(scout.quoteVolume24hUsd / 1_000_000).toFixed(2)}M)`,
    `🎚️ *Narx sezgirligi:* *±${item.moveThresholdPct}%* (har ±${item.moveThresholdPct}% harakatda darhol xabar)`,
    `🧱 *Darajalar (15M):* Support \`${item.lastSupport}\` | Resistance \`${item.lastResistance}\``,
    `📊 *Trend & Indikatorlar:* 1H *${item.lastTrend1h}* / 4H *${item.lastTrend4h}* | RSI: ${item.lastRsi14} | ADX: ${item.lastAdx14}`,
    `🐋 *Order-Flow:* OBI ${item.lastObiRatio}x | Taker Buy ${item.lastTakerBuyPct}%${oiTag}`,
    `🧠 *5-Agent holati:* ${criticRisk.verdict} (${criticRisk.confidenceScore}/100)`,
    ``,
    `🔔 *Kuzatiladigan 6 ta hodisa (spamsiz):*`,
    `• ±${item.moveThresholdPct}% keskin o'sish/tushish (har 60s)`,
    `• Support / Resistance yorilishi (har 60s)`,
    `• 1H/4H trend burilishi va EMA50 kesishuvi`,
    `• 2x+ hajm portlashi va RSI <=30 / >=70 ekstremumi`,
    `• Kitlar OBI/Taker bosimi va OI keskin o'zgarishi`,
    `• Precision-80 (81.2% WR) tayyor kirish signali`
  ].join("\n");

  return {
    ok: true,
    item,
    passportCaption,
    chartPng: analysis.chartPng,
    replyMarkup: buildWatchAlertReplyMarkup(symbol, item.lastPrice)
  };
}

/**
 * 60-Second Fast Radar Check (0 extra API calls — uses shared MEXC 24h priceMap!)
 * Catches rapid ±X% price moves and Support/Resistance breakouts within 60 seconds.
 */
export function evaluateWatchedCoinsFast(
  priceMap: Map<string, number>,
  now = Date.now()
): WatchAlertDispatch[] {
  if (watchedCoins.length === 0) return [];

  const alerts: WatchAlertDispatch[] = [];
  let mutated = false;

  for (const item of watchedCoins) {
    const live = priceMap.get(item.symbol);
    if (!live || !Number.isFinite(live) || live <= 0) continue;

    item.lastPrice = live;
    const events: string[] = [];
    const eventKeys: string[] = [];

    // 1. Sharp price surge / drop from anchorPrice
    const pctDiff = item.anchorPrice > 0 ? ((live - item.anchorPrice) / item.anchorPrice) * 100 : 0;
    if (pctDiff >= item.moveThresholdPct && canFireEvent(item, "PRICE_UP", COOLDOWN_PRICE_MS, now)) {
      events.push(`🚀 *Keskin o'sish:* tayanch narxdan *+${pctDiff.toFixed(2)}%* ko'tarildi (\`${item.anchorPrice}\` → \`${live}\`)`);
      eventKeys.push("PRICE_UP");
      markEventFired(item, "PRICE_UP", now);
      item.anchorPrice = live;
    } else if (pctDiff <= -item.moveThresholdPct && canFireEvent(item, "PRICE_DN", COOLDOWN_PRICE_MS, now)) {
      events.push(`📉 *Keskin tushish:* tayanch narxdan *${pctDiff.toFixed(2)}%* pasaydi (\`${item.anchorPrice}\` → \`${live}\`)`);
      eventKeys.push("PRICE_DN");
      markEventFired(item, "PRICE_DN", now);
      item.anchorPrice = live;
    }

    // 2. Key 15m Resistance / Support breakout
    if (
      item.lastResistance > 0 &&
      live >= item.lastResistance * 1.002 &&
      canFireEvent(item, "BREAK_RES", COOLDOWN_LEVEL_MS, now)
    ) {
      events.push(`🧱 *Qarshilik (Resistance) yorildi:* \`${item.lastResistance}\` dan yuqoriga o'tdi (\`${live}\`)`);
      eventKeys.push("BREAK_RES");
      markEventFired(item, "BREAK_RES", now);
      item.lastResistance = live * 1.015;
    } else if (
      item.lastSupport > 0 &&
      live <= item.lastSupport * 0.998 &&
      canFireEvent(item, "BREAK_SUP", COOLDOWN_LEVEL_MS, now)
    ) {
      events.push(`⚠️ *Qo'llab-quvvatlash (Support) buzildi:* \`${item.lastSupport}\` dan pastga tushdi (\`${live}\`)`);
      eventKeys.push("BREAK_SUP");
      markEventFired(item, "BREAK_SUP", now);
      item.lastSupport = live * 0.985;
    }

    if (events.length > 0) {
      mutated = true;
      item.alertsSentCount += 1;
      item.lastAlertSummary = eventKeys.join("+");
      const isBull = eventKeys.includes("PRICE_UP") || eventKeys.includes("BREAK_RES");
      const header = isBull
        ? `👁️📈 *RADAR OGOHLANTIRISHI: ${item.symbol} — O'SISH IMPULSI*`
        : `👁️📉 *RADAR OGOHLANTIRISHI: ${item.symbol} — TUSHISH BOSIMI*`;

      const caption = [
        header,
        ``,
        ...events.map((e) => `• ${e}`),
        ``,
        `💵 *Jonli narx:* \`${live}\` | *1H/4H:* ${item.lastTrend1h}/${item.lastTrend4h} | *RSI:* ${item.lastRsi14}`,
        `🐋 *Oxirgi Order-Flow:* OBI ${item.lastObiRatio}x | Taker Buy ${item.lastTakerBuyPct}%`,
        `🧱 *Keyingi darajalar:* Support \`${item.lastSupport}\` | Resistance \`${item.lastResistance}\``
      ].join("\n");

      alerts.push({
        symbol: item.symbol,
        severity: isBull ? "SUCCESS" : "ALERT",
        eventKeys,
        summaryLog: `${item.symbol} 60s Radar [${eventKeys.join("+")}] @ ${live}`,
        telegramCaption: caption,
        replyMarkup: buildWatchAlertReplyMarkup(item.symbol, live),
        chartPng: null
      });
    }
  }

  if (mutated) saveState();
  return alerts;
}

/**
 * 15-Minute Deep 5-Agent Radar Check (runs ONLY on watched coins, max 8).
 * Detects 1H/4H trend flips, EMA50 crosses, 2x volume spikes, RSI 30/70 extremes,
 * Whale OBI/Taker/OI surges, and Precision-80 ready setups — with live 15m PNG chart + AI note!
 */
export async function evaluateWatchedCoinsDeep(now = Date.now()): Promise<WatchAlertDispatch[]> {
  if (watchedCoins.length === 0) return [];

  const alerts: WatchAlertDispatch[] = [];
  let mutated = false;

  for (const item of watchedCoins) {
    try {
      const analysis = await analyzeTokenOnDemand(item.symbol);
      const { scout, technician, macroFlow, orderFlow, criticRisk } = analysis.record;

      const newPrice = technician.entryPrice;
      const newTrend1h = macroFlow.trend1h ?? macroFlow.regime;
      const newTrend4h = macroFlow.trend4h ?? macroFlow.regime;
      const newAbove1h = macroFlow.above1hEma50 !== false;
      const newAbove4h = macroFlow.above4hEma50 !== false;
      const newObi = orderFlow && !orderFlow.degraded ? orderFlow.weightedObiRatio : macroFlow.bidAskRatio;
      const newTaker = orderFlow && !orderFlow.degraded ? orderFlow.takerBuyPct : 50;
      const newOi1h = typeof macroFlow.openInterestChange1hPct === "number" ? macroFlow.openInterestChange1hPct : null;

      const events: string[] = [];
      const eventKeys: string[] = [];

      // 3. 1H / 4H Trend Flips & EMA50 Crosses
      if (newTrend4h !== item.lastTrend4h && newTrend4h !== "NEUTRAL" && canFireEvent(item, "TREND_4H", COOLDOWN_TREND_MS, now)) {
        events.push(`🧭 *4H Trend o'zgardi:* ${item.lastTrend4h} → *${newTrend4h}*`);
        eventKeys.push("TREND_4H");
        markEventFired(item, "TREND_4H", now);
      }
      if (newTrend1h !== item.lastTrend1h && newTrend1h !== "NEUTRAL" && canFireEvent(item, "TREND_1H", COOLDOWN_TREND_MS, now)) {
        events.push(`🔄 *1H Trend o'zgardi:* ${item.lastTrend1h} → *${newTrend1h}*`);
        eventKeys.push("TREND_1H");
        markEventFired(item, "TREND_1H", now);
      }
      if (newAbove4h !== item.lastAbove4hEma50 && canFireEvent(item, "EMA50_4H", COOLDOWN_TREND_MS, now)) {
        events.push(
          newAbove4h
            ? `📈 *4H EMA50 yuqoriga yorildi* (o'rta muddatli ijobiy zona)`
            : `📉 *4H EMA50 pastga buzildi* (o'rta muddatli bosim zonasi)`
        );
        eventKeys.push("EMA50_4H");
        markEventFired(item, "EMA50_4H", now);
      }

      // 4. 15m Volume Explosion & RSI Extremes
      if (scout.volumeSpikeRatio15m >= 2.0 && canFireEvent(item, "VOL_SPIKE", COOLDOWN_INDICATOR_MS, now)) {
        const candleDir = technician.isBullishCandle ? "yashil (xarid)" : "qizil (sotuv)";
        events.push(
          `🔥 *Kuchli hajm portlashi:* 15m hajm *${scout.volumeSpikeRatio15m}x* (${candleDir} shami, ${scout.momentum15mPct >= 0 ? "+" : ""}${scout.momentum15mPct}%)`
        );
        eventKeys.push("VOL_SPIKE");
        markEventFired(item, "VOL_SPIKE", now);
      }
      if (technician.rsi14 <= 30 && item.lastRsi14 > 30 && canFireEvent(item, "RSI_OS", COOLDOWN_INDICATOR_MS, now)) {
        events.push(`🟢 *RSI haddan tashqari sotilgan (${technician.rsi14} <= 30)* — sakrash (bounce) ehtimoli`);
        eventKeys.push("RSI_OS");
        markEventFired(item, "RSI_OS", now);
      } else if (technician.rsi14 >= 70 && item.lastRsi14 < 70 && canFireEvent(item, "RSI_OB", COOLDOWN_INDICATOR_MS, now)) {
        events.push(`🔴 *RSI haddan tashqari qizigan (${technician.rsi14} >= 70)* — foyda olish / korreksiya xavfi`);
        eventKeys.push("RSI_OB");
        markEventFired(item, "RSI_OB", now);
      }

      // 5. Whale Order-Flow & Futures Open Interest Surge
      if (newObi >= 1.6 && newTaker >= 58 && canFireEvent(item, "WHALE_BUY", COOLDOWN_WHALE_MS, now)) {
        events.push(`🐋 *Kitlar xarid bosimi:* OBI *${newObi}x* | Taker Buy *${newTaker}%*`);
        eventKeys.push("WHALE_BUY");
        markEventFired(item, "WHALE_BUY", now);
      } else if (newObi <= 0.62 && newTaker <= 42 && canFireEvent(item, "WHALE_SELL", COOLDOWN_WHALE_MS, now)) {
        events.push(`🐋 *Kitlar sotuv bosimi:* OBI *${newObi}x* | Taker Buy *${newTaker}%*`);
        eventKeys.push("WHALE_SELL");
        markEventFired(item, "WHALE_SELL", now);
      }
      if (newOi1h !== null && Math.abs(newOi1h) >= 4.0 && canFireEvent(item, "OI_SURGE", COOLDOWN_WHALE_MS, now)) {
        events.push(
          `⚡ *Open Interest keskin o'zgardi:* 1 soatda *${newOi1h >= 0 ? "+" : ""}${newOi1h}%* (yirik pozitsiyalar ${newOi1h > 0 ? "ochilmoqda" : "yopilmoqda"})`
        );
        eventKeys.push("OI_SURGE");
        markEventFired(item, "OI_SURGE", now);
      }

      // 6. Stage 9.1 Dual Precision Ready Entry (MEAN_REV_TREND or CLEAN_BREAKOUT)
      if (
        criticRisk.verdict === "APPROVE" &&
        (criticRisk.strategyType === "MEAN_REV_TREND" ||
          criticRisk.strategyType === "CLEAN_BREAKOUT") &&
        canFireEvent(item, "PRECISION_READY", COOLDOWN_SIGNAL_MS, now)
      ) {
        const stratTag =
          criticRisk.strategyType === "CLEAN_BREAKOUT" ? "PRECISION BREAKOUT" : "PRECISION MEAN-REV";
        events.push(
          `🎯 *${stratTag} TAYYOR KIRISH (${technician.direction === "SHORT" ? "SHORT 1x" : "LONG"}):* Entry \`${technician.entryPrice}\` | TP1 \`${technician.tp1Price}\` | TP2 \`${technician.tp2Price}\` | SL \`${technician.stopLossPrice}\``
        );
        eventKeys.push("PRECISION_READY");
        markEventFired(item, "PRECISION_READY", now);
      }

      const changeFromAnchorPct =
        item.anchorPrice > 0 ? ((newPrice - item.anchorPrice) / item.anchorPrice) * 100 : 0;

      // Update stored baseline snapshot
      item.lastPrice = newPrice;
      item.lastSupport = technician.supportLevel;
      item.lastResistance = technician.resistanceLevel;
      item.lastTrend1h = newTrend1h;
      item.lastTrend4h = newTrend4h;
      item.lastAbove1hEma50 = newAbove1h;
      item.lastAbove4hEma50 = newAbove4h;
      item.lastRsi14 = technician.rsi14;
      item.lastAdx14 = technician.adx14;
      item.lastObiRatio = newObi;
      item.lastTakerBuyPct = newTaker;
      item.lastOiChange1hPct = newOi1h;
      item.lastCheckedAt = new Date(now).toISOString();
      mutated = true;

      if (events.length > 0) {
        item.alertsSentCount += 1;
        item.lastAlertSummary = eventKeys.join("+");

        const aiNote = await generateCoinWatchAiNote({
          symbol: item.symbol,
          price: newPrice,
          changeFromAnchorPct,
          eventsUz: events.map((e) => e.replace(/[*`]/g, "")),
          trend1h: newTrend1h,
          trend4h: newTrend4h,
          rsi14: technician.rsi14,
          adx14: technician.adx14,
          volumeSpike15m: scout.volumeSpikeRatio15m,
          obiRatio: newObi,
          takerBuyPct: newTaker,
          oiChange1hPct: newOi1h,
          btcChange1hPct: macroFlow.btcChange1hPct
        }).catch(() => ({ text: "", usedAi: false }));

        const isPriority = eventKeys.includes("PRECISION_READY");
        const header = isPriority
          ? `🎯👁️ *RADAR PRIORITY SIGNAL: ${item.symbol}*`
          : `👁️📊 *SHAXSIY RADAR TAHLILI: ${item.symbol}*`;
        const oiLine =
          newOi1h !== null ? ` | OI 1s: ${newOi1h >= 0 ? "+" : ""}${newOi1h}%` : "";

        const lines = [
          header,
          ``,
          ...events.map((e) => `• ${e}`),
          ``,
          `💵 *Narx:* \`${newPrice}\` (24s: ${scout.priceChange24hPct >= 0 ? "+" : ""}${scout.priceChange24hPct}%)`,
          `📊 *1H/4H:* ${newTrend1h}/${newTrend4h} | *RSI:* ${technician.rsi14} | *ADX:* ${technician.adx14} | *Hajm:* ${scout.volumeSpikeRatio15m}x`,
          `🐋 *Order-Flow:* OBI ${newObi}x | Taker Buy ${newTaker}%${oiLine}`,
          `🧱 *Darajalar:* Support \`${technician.supportLevel}\` | Resistance \`${technician.resistanceLevel}\``
        ];
        if (aiNote.text) {
          lines.push(``, `🧠 *Tahlilchi xulosasi:* _${aiNote.text}_`);
        }

        alerts.push({
          symbol: item.symbol,
          severity: isPriority ? "SUCCESS" : "ALERT",
          eventKeys,
          summaryLog: `${item.symbol} 15m Radar [${eventKeys.join("+")}] @ ${newPrice}`,
          telegramCaption: lines.join("\n"),
          replyMarkup: buildWatchAlertReplyMarkup(item.symbol, newPrice),
          chartPng: analysis.chartPng
        });
      }
    } catch {
      // Non-fatal: never block other watched coins or main pipeline if 1 coin times out
    }
  }

  if (mutated) saveState();
  return alerts;
}

export function resetCoinWatchForTest(): void {
  watchedCoins = [];
}
