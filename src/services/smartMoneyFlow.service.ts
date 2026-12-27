import axios from "axios";
import { SMART_FLOW_CONFIG } from "../config/smartFlow.config";
import { resilientHttpsAgent } from "./marketHealth.service";
import { getCachedMexcTickers24h } from "./mexcClient.service";
import { isFilteredOutSymbol } from "../agents/scout.agent";
import { pushActivityLog } from "./activityLog.service";

// =============================================================================
// STAGE 9.3 — SMART MONEY FLOW ENGINE (SPOT NET TAKER DELTA + HYPERLIQUID OI
//             + #CEXTrack ANOMAL FLOW + #TopCEXas LEADERBOARD RADAR)
//
// 100% Render US Free Tier safe:
// - Binance Vision Spot klines (data-api.binance.vision): exact takerBuyQuoteAssetVolume
// - Hyperliquid public /info (api.hyperliquid.xyz/info): single batch POST for ~235 perps OI
// =============================================================================

export interface SpotTakerFlowSnapshot {
  symbol: string;
  fetchedAt: string;
  spotBuyPct15m: number; // 0–100% on last CLOSED 15m candle
  spotBuyPct1h: number; // 0–100% across last 4 closed 15m candles (1H)
  spotBuyPct12h: number; // 0–100% across last 48 closed 15m candles (12H)
  spotDelta15mUsd: number; // takerBuy - takerSell (USD) on last closed 15m candle
  spotDelta12hUsd: number; // 12h Spot Net Taker Delta (USD)
  spotVol24hUsd: number; // 24h Binance Spot quote volume (USD)
  spotDelta12hPctVol24: number; // (spotDelta12hUsd / spotVol24hUsd) * 100 (#TopCEXas metric)
  vol15mShare24hPct: number; // (vol15m / spotVol24hUsd) * 100 (#CEXTrack metric)
  isCexTrackAnomaly: boolean;
  anomalyDirection: "BUY" | "SELL" | "NONE";
  lastAnomalyAgoUz: string | null;
  spotFlowBadgeUz: string;
}

export interface HyperliquidAssetOi {
  coin: string;
  symbol: string; // e.g. "BTCUSDT"
  markPx: number;
  oiUsd: number;
  dayNtlVlm: number;
  fundingPct: number;
  oiChange15mPct: number | null;
  oiChange30mPct: number | null;
}

export interface SmartFlowRadarSnapshot {
  scannedAt: string;
  durationMs: number;
  spotScannedCount: number;
  hyperliquidPerpsCount: number;
  topSpotAccumulation: SpotTakerFlowSnapshot[];
  topSpotDistribution: SpotTakerFlowSnapshot[];
  cexTrackAnomalies: SpotTakerFlowSnapshot[];
  topHyperliquidOiSurges: HyperliquidAssetOi[];
}

const spotFlowCache = new Map<string, { data: SpotTakerFlowSnapshot | null; ts: number }>();
const spotFlowTestOverrides = new Map<string, SpotTakerFlowSnapshot | null>();
const anomalyLastSeenTs = new Map<string, number>();

// Rolling 60m Hyperliquid OI ring buffer per coin (zero per-coin API calls!)
const hlOiHistory = new Map<string, Array<{ ts: number; oiUsd: number }>>();
let cachedHlMap: { map: Map<string, HyperliquidAssetOi>; ts: number } | null = null;
let latestRadarSnapshot: SmartFlowRadarSnapshot | null = null;
let radarIntervalHandle: NodeJS.Timeout | null = null;
let radarInitHandle: NodeJS.Timeout | null = null;
let isRadarScanning = false;
let totalRadarScans = 0;

function formatAgoUz(msAgo: number): string {
  const mins = Math.max(1, Math.round(msAgo / 60_000));
  if (mins < 60) return `${mins} daq oldin`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs} soat oldin`;
  const days = Math.round(hrs / 24);
  return `${days} kun oldin`;
}

export function formatUsdCompact(usd: number): string {
  const sign = usd < 0 ? "-" : "";
  const abs = Math.abs(usd);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

/**
 * Pure deterministic parser from raw Binance Spot 15m kline rows (96 bars = 24h).
 * Strictly uses CLOSED candles (`rows.slice(0, -1)`) for zero lookahead!
 */
export function computeSpotTakerFlowFromBinanceRows(
  rawSymbol: string,
  rows: Array<Array<string | number>>,
  now = Date.now()
): SpotTakerFlowSnapshot | null {
  const symbol = rawSymbol.toUpperCase().trim();
  if (!Array.isArray(rows) || rows.length < 20) return null;

  // Exclude forming candle at index length - 1
  const closed = rows.slice(0, rows.length - 1);
  const n = closed.length;
  const last = closed[n - 1];
  const lastVol = Number(last?.[7] ?? 0);
  const lastTb = Number(last?.[10] ?? 0);
  if (!Number.isFinite(lastVol) || lastVol <= 0) return null;

  const spotBuyPct15m = Number(((lastTb / lastVol) * 100).toFixed(1));
  const spotDelta15mUsd = Math.round(2 * lastTb - lastVol);

  let vol1h = 0;
  let tb1h = 0;
  for (let i = Math.max(0, n - 4); i < n; i++) {
    vol1h += Number(closed[i]?.[7] ?? 0);
    tb1h += Number(closed[i]?.[10] ?? 0);
  }
  const spotBuyPct1h = vol1h > 0 ? Number(((tb1h / vol1h) * 100).toFixed(1)) : 50;

  let vol12h = 0;
  let tb12h = 0;
  for (let i = Math.max(0, n - 48); i < n; i++) {
    vol12h += Number(closed[i]?.[7] ?? 0);
    tb12h += Number(closed[i]?.[10] ?? 0);
  }
  const spotBuyPct12h = vol12h > 0 ? Number(((tb12h / vol12h) * 100).toFixed(1)) : 50;
  const spotDelta12hUsd = Math.round(2 * tb12h - vol12h);

  let vol24h = 0;
  for (let i = Math.max(0, n - 96); i < n; i++) {
    vol24h += Number(closed[i]?.[7] ?? 0);
  }
  const spotVol24hUsd = Math.round(vol24h);
  const spotDelta12hPctVol24 =
    vol24h > 0 ? Number(((spotDelta12hUsd / vol24h) * 100).toFixed(2)) : 0;
  const vol15mShare24hPct = vol24h > 0 ? Number(((lastVol / vol24h) * 100).toFixed(2)) : 0;

  const isBuyAnom =
    vol15mShare24hPct >= SMART_FLOW_CONFIG.cexTrackMin15mShare24hPct &&
    spotBuyPct15m >= SMART_FLOW_CONFIG.cexTrackMinDominancePct;
  const isSellAnom =
    vol15mShare24hPct >= SMART_FLOW_CONFIG.cexTrackMin15mShare24hPct &&
    spotBuyPct15m <= 100 - SMART_FLOW_CONFIG.cexTrackMinDominancePct;
  const isCexTrackAnomaly = isBuyAnom || isSellAnom;
  const anomalyDirection: "BUY" | "SELL" | "NONE" = isBuyAnom ? "BUY" : isSellAnom ? "SELL" : "NONE";

  let lastAnomalyAgoUz: string | null = null;
  if (isCexTrackAnomaly) {
    const prevTs = anomalyLastSeenTs.get(symbol);
    lastAnomalyAgoUz = prevTs ? formatAgoUz(now - prevTs) : "Yangi uyg'onish";
    anomalyLastSeenTs.set(symbol, now);
    if (anomalyLastSeenTs.size > 400) {
      const oldestKey = anomalyLastSeenTs.keys().next().value;
      if (oldestKey) anomalyLastSeenTs.delete(oldestKey);
    }
  }

  let spotFlowBadgeUz = `⚖️ Spot ${spotBuyPct15m}% (12s ${spotDelta12hPctVol24 >= 0 ? "+" : ""}${spotDelta12hPctVol24}%)`;
  if (isBuyAnom) {
    spotFlowBadgeUz = `🟢 Spot Anomal Xarid (${spotBuyPct15m}% | 15m=${vol15mShare24hPct}% Vol24)`;
  } else if (isSellAnom) {
    spotFlowBadgeUz = `🔴 Spot Anomal Sotuv (${spotBuyPct15m}% | 15m=${vol15mShare24hPct}% Vol24)`;
  } else if (spotDelta12hPctVol24 >= 4.0) {
    spotFlowBadgeUz = `🟢 Spot Yig'ish (12s +${spotDelta12hPctVol24}% | 15m ${spotBuyPct15m}%)`;
  } else if (spotDelta12hPctVol24 <= -4.0) {
    spotFlowBadgeUz = `🔴 Spot Tarqatish (12s ${spotDelta12hPctVol24}% | 15m ${spotBuyPct15m}%)`;
  }

  return {
    symbol,
    fetchedAt: new Date(now).toISOString(),
    spotBuyPct15m,
    spotBuyPct1h,
    spotBuyPct12h,
    spotDelta15mUsd,
    spotDelta12hUsd,
    spotVol24hUsd,
    spotDelta12hPctVol24,
    vol15mShare24hPct,
    isCexTrackAnomaly,
    anomalyDirection,
    lastAnomalyAgoUz,
    spotFlowBadgeUz
  };
}

/**
 * Fetches 15m/1H/12H Spot Net Taker Delta from Render-US safe data-api.binance.vision.
 * Returns null gracefully for MEXC-exclusive coins not listed on Binance Spot.
 */
export async function fetchSpotTakerFlowSnapshot(
  rawSymbol: string,
  forceRefresh = false
): Promise<SpotTakerFlowSnapshot | null> {
  const symbol = rawSymbol.toUpperCase().trim();
  if (spotFlowTestOverrides.has(symbol)) {
    return spotFlowTestOverrides.get(symbol) ?? null;
  }

  const now = Date.now();
  const cached = spotFlowCache.get(symbol);
  if (!forceRefresh && cached && now - cached.ts < SMART_FLOW_CONFIG.symbolFlowCacheTtlMs) {
    return cached.data;
  }

  try {
    const res = await axios.get<Array<Array<string | number>>>(
      "https://data-api.binance.vision/api/v3/klines",
      {
        params: { symbol, interval: "15m", limit: 97 },
        timeout: 5500,
        httpsAgent: resilientHttpsAgent
      }
    );
    const parsed = computeSpotTakerFlowFromBinanceRows(symbol, res.data, now);
    spotFlowCache.set(symbol, { data: parsed, ts: now });
    if (spotFlowCache.size > 350) {
      const firstKey = spotFlowCache.keys().next().value;
      if (firstKey) spotFlowCache.delete(firstKey);
    }
    return parsed;
  } catch {
    spotFlowCache.set(symbol, { data: null, ts: now });
    return null;
  }
}

/**
 * Single-call batch fetch of ALL ~235 Hyperliquid perpetuals' live OI, volume, & funding,
 * maintaining a rolling 60-minute ring buffer for exact 15m and 30m OI % change!
 */
export async function getHyperliquidPerpsMap(
  forceRefresh = false
): Promise<Map<string, HyperliquidAssetOi>> {
  const now = Date.now();
  if (!forceRefresh && cachedHlMap && now - cachedHlMap.ts < SMART_FLOW_CONFIG.hyperliquidCacheTtlMs) {
    return cachedHlMap.map;
  }

  try {
    const res = await axios.post<
      [
        { universe?: Array<{ name?: string }> },
        Array<{ openInterest?: string; markPx?: string; dayNtlVlm?: string; funding?: string }>
      ]
    >(
      "https://api.hyperliquid.xyz/info",
      { type: "metaAndAssetCtxs" },
      { timeout: 7000, httpsAgent: resilientHttpsAgent }
    );
    const universe = res.data?.[0]?.universe ?? [];
    const ctxs = res.data?.[1] ?? [];
    const map = new Map<string, HyperliquidAssetOi>();

    for (let i = 0; i < Math.min(universe.length, ctxs.length); i++) {
      const coin = String(universe[i]?.name || "").toUpperCase();
      if (!coin) continue;
      // Normalize Hyperliquid k-prefixed meme tickers (kPEPE -> PEPEUSDT, kSHIB -> SHIBUSDT)
      const normalizedBase = coin.startsWith("K") && coin.length >= 4 && /^K[A-Z]{3,}$/.test(coin) && ["KPEPE", "KSHIB", "KBONK", "KFLOKI", "KLUNC"].includes(coin)
        ? coin.slice(1)
        : coin;
      const symbol = `${normalizedBase}USDT`;
      const markPx = Number(ctxs[i]?.markPx ?? 0);
      const oiCoins = Number(ctxs[i]?.openInterest ?? 0);
      const dayNtlVlm = Number(ctxs[i]?.dayNtlVlm ?? 0);
      const fundingRaw = Number(ctxs[i]?.funding ?? 0);
      if (!Number.isFinite(markPx) || markPx <= 0 || !Number.isFinite(oiCoins)) continue;

      const oiUsd = Math.round(oiCoins * markPx);
      const hist = (hlOiHistory.get(symbol) ?? []).filter((x) => now - x.ts <= 65 * 60 * 1000);
      hist.push({ ts: now, oiUsd });
      hlOiHistory.set(symbol, hist);

      const anchor15 = hist.find((x) => now - x.ts >= 12 * 60 * 1000 && now - x.ts <= 22 * 60 * 1000);
      const anchor30 = hist.find((x) => now - x.ts >= 25 * 60 * 1000 && now - x.ts <= 40 * 60 * 1000);
      const oiChange15mPct =
        anchor15 && anchor15.oiUsd > 0
          ? Number((((oiUsd - anchor15.oiUsd) / anchor15.oiUsd) * 100).toFixed(2))
          : null;
      const oiChange30mPct =
        anchor30 && anchor30.oiUsd > 0
          ? Number((((oiUsd - anchor30.oiUsd) / anchor30.oiUsd) * 100).toFixed(2))
          : null;

      map.set(symbol, {
        coin,
        symbol,
        markPx,
        oiUsd,
        dayNtlVlm: Math.round(dayNtlVlm),
        fundingPct: Number((fundingRaw * 100).toFixed(4)),
        oiChange15mPct,
        oiChange30mPct
      });
    }

    if (map.size > 0) {
      cachedHlMap = { map, ts: now };
      return map;
    }
  } catch {
    // Graceful degradation
  }
  return cachedHlMap?.map ?? new Map();
}

async function mapWithLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Runs a full Top Spot Accumulation/Distribution (#TopCEXas) + Anomal Flow (#CEXTrack)
 * + Hyperliquid Perp OI Surge (#TopCEXfh / #OIAlerts) radar scan across top liquid coins.
 */
export async function runSmartFlowRadarScan(): Promise<SmartFlowRadarSnapshot> {
  if (isRadarScanning && latestRadarSnapshot) {
    return latestRadarSnapshot;
  }
  isRadarScanning = true;
  const started = Date.now();
  try {
    const [tickers, hlMap] = await Promise.all([
      getCachedMexcTickers24h().catch(() => []),
      getHyperliquidPerpsMap(true)
    ]);

    const coreList = [
      "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "DOGEUSDT", "ADAUSDT", "AVAXUSDT",
      "LINKUSDT", "SUIUSDT", "TRXUSDT", "LTCUSDT", "UNIUSDT", "AAVEUSDT", "NEARUSDT", "ARBUSDT",
      "OPUSDT", "INJUSDT", "STXUSDT", "LDOUSDT", "ENAUSDT", "PEPEUSDT", "SHIBUSDT", "WIFUSDT",
      "PENDLEUSDT", "ENSUSDT", "CRVUSDT", "ZECUSDT", "TAOUSDT", "FETUSDT"
    ];
    const dynamicTop = tickers
      .filter((t) => t.symbol.endsWith("USDT") && !isFilteredOutSymbol(t.symbol) && t.quoteVolume >= 1_500_000)
      .sort((a, b) => b.quoteVolume - a.quoteVolume)
      .slice(0, 15)
      .map((t) => t.symbol);

    const universe = Array.from(new Set([...coreList, ...dynamicTop])).slice(
      0,
      SMART_FLOW_CONFIG.radarScanUniverse
    );

    const flows = (
      await mapWithLimit(universe, 7, (sym) => fetchSpotTakerFlowSnapshot(sym, true))
    ).filter((x): x is SpotTakerFlowSnapshot => x !== null && x.spotVol24hUsd >= 2_000_000);

    const topSpotAccumulation = flows
      .filter((f) => f.spotDelta12hPctVol24 > 0.5)
      .sort((a, b) => b.spotDelta12hPctVol24 - a.spotDelta12hPctVol24)
      .slice(0, 8);

    const topSpotDistribution = flows
      .filter((f) => f.spotDelta12hPctVol24 < -0.5)
      .sort((a, b) => a.spotDelta12hPctVol24 - b.spotDelta12hPctVol24)
      .slice(0, 8);

    const cexTrackAnomalies = flows
      .filter((f) => f.isCexTrackAnomaly)
      .sort((a, b) => b.vol15mShare24hPct - a.vol15mShare24hPct)
      .slice(0, 8);

    const hlArray = Array.from(hlMap.values()).filter((x) => x.oiUsd >= 5_000_000 && x.dayNtlVlm >= 5_000_000);
    const topHyperliquidOiSurges = hlArray
      .sort((a, b) => {
        const aChg = Math.abs(a.oiChange15mPct ?? a.oiChange30mPct ?? 0);
        const bChg = Math.abs(b.oiChange15mPct ?? b.oiChange30mPct ?? 0);
        if (aChg !== bChg) return bChg - aChg;
        return b.dayNtlVlm - a.dayNtlVlm;
      })
      .slice(0, 8);

    const snapshot: SmartFlowRadarSnapshot = {
      scannedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
      spotScannedCount: flows.length,
      hyperliquidPerpsCount: hlMap.size,
      topSpotAccumulation,
      topSpotDistribution,
      cexTrackAnomalies,
      topHyperliquidOiSurges
    };
    latestRadarSnapshot = snapshot;
    totalRadarScans++;

    if (cexTrackAnomalies.length > 0) {
      const top = cexTrackAnomalies[0];
      pushActivityLog(
        "FLOW",
        "INFO",
        `Spot Anomal Oqim: ${top.symbol} (${top.anomalyDirection}, 15m ${top.spotBuyPct15m}%, ${top.vol15mShare24hPct}% Vol24)`
      );
    }

    return snapshot;
  } finally {
    isRadarScanning = false;
  }
}

export function getLatestSmartFlowRadar(): SmartFlowRadarSnapshot | null {
  return latestRadarSnapshot;
}

export function getSmartFlowSchedulerStats() {
  return {
    enabled: true,
    isScanning: isRadarScanning,
    totalScans: totalRadarScans,
    lastScanAt: latestRadarSnapshot?.scannedAt ?? null,
    spotScannedCount: latestRadarSnapshot?.spotScannedCount ?? 0,
    hyperliquidPerpsCount: latestRadarSnapshot?.hyperliquidPerpsCount ?? 0,
    anomaliesCount: latestRadarSnapshot?.cexTrackAnomalies.length ?? 0
  };
}

export function startSmartFlowRadarScheduler(
  intervalMs = SMART_FLOW_CONFIG.radarRefreshIntervalMs
): void {
  if (radarIntervalHandle || radarInitHandle) return;
  // Delay 65s on boot so Scout (5s), Spot 1D (25s), and MA200 4H (45s) finish first
  radarInitHandle = setTimeout(() => {
    radarInitHandle = null;
    runSmartFlowRadarScan().catch(() => {});
  }, 65_000);
  radarInitHandle.unref();

  radarIntervalHandle = setInterval(() => {
    runSmartFlowRadarScan().catch(() => {});
  }, intervalMs);
  radarIntervalHandle.unref();
}

export function stopSmartFlowRadarScheduler(): void {
  if (radarInitHandle) {
    clearTimeout(radarInitHandle);
    radarInitHandle = null;
  }
  if (radarIntervalHandle) {
    clearInterval(radarIntervalHandle);
    radarIntervalHandle = null;
  }
}

export function formatSmartFlowTelegramReport(snap: SmartFlowRadarSnapshot): string {
  const accLines =
    snap.topSpotAccumulation.length > 0
      ? snap.topSpotAccumulation
          .slice(0, 5)
          .map(
            (f, i) =>
              `${i + 1}. \`${f.symbol.replace("USDT", "")}\` | 12s Delta: *+${formatUsdCompact(f.spotDelta12hUsd)}* (*+${f.spotDelta12hPctVol24}%* Vol24) | 15m Buy: ${f.spotBuyPct15m}%`
          )
      : ["_Kuchli spot yig'ish hozircha aniqlanmadi._"];

  const distLines =
    snap.topSpotDistribution.length > 0
      ? snap.topSpotDistribution
          .slice(0, 5)
          .map(
            (f, i) =>
              `${i + 1}. \`${f.symbol.replace("USDT", "")}\` | 12s Delta: *${formatUsdCompact(f.spotDelta12hUsd)}* (*${f.spotDelta12hPctVol24}%* Vol24) | 15m Buy: ${f.spotBuyPct15m}%`
          )
      : ["_Kuchli spot sotuv bosimi hozircha yo'q._"];

  const anomLines =
    snap.cexTrackAnomalies.length > 0
      ? snap.cexTrackAnomalies
          .slice(0, 4)
          .map(
            (f) =>
              `• ${f.anomalyDirection === "BUY" ? "🔫" : "🧨"} \`${f.symbol}\` — 15m hajm *${f.vol15mShare24hPct}%* Vol24 | Buy ${f.spotBuyPct15m}% (${f.lastAnomalyAgoUz ?? "Yangi"})`
          )
      : ["• _Hozircha 15m anomal hajm portlashi yo'q._"];

  const hlLines =
    snap.topHyperliquidOiSurges.length > 0
      ? snap.topHyperliquidOiSurges
          .slice(0, 4)
          .map((h) => {
            const chg =
              h.oiChange15mPct !== null
                ? `15m OI: ${h.oiChange15mPct >= 0 ? "+" : ""}${h.oiChange15mPct}%`
                : `24s Vol: ${formatUsdCompact(h.dayNtlVlm)}`;
            return `• \`${h.coin}\` | OI: ${formatUsdCompact(h.oiUsd)} | ${chg} | Fund: ${h.fundingPct}%`;
          })
      : ["• _Hyperliquid OI ma'lumoti yuklanmoqda._"];

  return [
    `💰 *SMART MONEY FLOW RADARI (Stage 9.3)*`,
    `_Spot Net Taker Delta (Binance) + Hyperliquid Perp OI (${snap.spotScannedCount} spot / ${snap.hyperliquidPerpsCount} perp)_`,
    ``,
    `🟢 *Top Spot Yig'ish (12s Accumulation):*`,
    ...accLines,
    ``,
    `🔴 *Top Spot Sotish (12s Distribution):*`,
    ...distLines,
    ``,
    `⚡ *15m Anomal Taker Oqimi (#CEXTrack):*`,
    ...anomLines,
    ``,
    `🌊 *Hyperliquid Perp OI & Funding:*`,
    ...hlLines
  ].join("\n");
}

export function setSpotFlowForTest(symbol: string | null, data?: SpotTakerFlowSnapshot | null): void {
  if (symbol === null) {
    spotFlowTestOverrides.clear();
    return;
  }
  spotFlowTestOverrides.set(symbol.toUpperCase().trim(), data ?? null);
}
