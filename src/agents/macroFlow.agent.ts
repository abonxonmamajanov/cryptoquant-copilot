import axios from "axios";
import {
  fetchMexcKlines,
  fetchMexcOrderBook,
  getCachedMexcFuturesMap
} from "../services/mexcClient.service";
import { resilientHttpsAgent } from "../services/marketHealth.service";
import { calcAdx14 } from "./technician.agent";
import { getCachedScoutKlines15m } from "./scout.agent";
import {
  classifyCoinLeaderAffinity,
  getDualLeaderState,
  LeaderGroup
} from "../services/btcEthBeta.service";
import {
  fetchSpotTakerFlowSnapshot,
  getHyperliquidPerpsMap
} from "../services/smartMoneyFlow.service";

export type TrendRegime = "BULLISH" | "NEUTRAL" | "BEARISH";

export interface MacroFlowResult {
  symbol: string;
  btcChange1hPct: number;
  btcTrend1h?: TrendRegime;
  btcTrend4h?: TrendRegime;
  btcAbove1hEma50?: boolean;
  btcBelow1hEma50?: boolean;
  btcAbove4hEma50?: boolean;
  btcBelow4hEma50?: boolean;
  ethChange1hPct?: number;
  ethTrend1h?: TrendRegime;
  ethTrend4h?: TrendRegime;
  ethAbove1hEma50?: boolean;
  ethBelow1hEma50?: boolean;
  ethAbove4hEma50?: boolean;
  ethBelow4hEma50?: boolean;
  leaderGroup?: LeaderGroup;
  leaderBadgeUz?: string;
  leaderImpulseActive?: boolean;
  leaderImpulseDir?: TrendRegime;
  leaderCorr?: number | null;
  above1hEma50?: boolean;
  below1hEma50?: boolean;
  above4hEma50?: boolean;
  below4hEma50?: boolean;
  adx1h?: number;
  adx4h?: number;
  h4DistFromEma50Pct?: number;
  mexcDepthUsd?: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  bidAskRatio: number;
  spreadPct: number;
  regime: TrendRegime;
  trend1h?: TrendRegime;
  trend4h?: TrendRegime;
  fundingRatePct?: number | null;
  fundingRate?: { fundingRatePct?: number | null } | null;
  openInterestUsd?: number | null;
  openInterestChange15mPct?: number | null;
  openInterestChange30mPct?: number | null;
  openInterestChange1hPct?: number | null;
  spotBuyPct15m?: number | null;
  spotBuyPct1h?: number | null;
  spotDelta12hUsd?: number | null;
  spotDelta12hPctVol24?: number | null;
  spotVol15mShare24hPct?: number | null;
  spotFlowBadgeUz?: string | null;
  isCexTrackAnomaly?: boolean;
  exchanges?: string[];
  macroScore: number;
  summary: string;
  latencyMs: number;
}

interface BtcMacroSnapshot {
  change1hPct: number;
  trend1h: TrendRegime;
  trend4h: TrendRegime;
  above1hEma50: boolean;
  below1hEma50: boolean;
  above4hEma50: boolean;
  below4hEma50: boolean;
  ts: number;
}

interface OiCacheEntry {
  oiUsd: number | null;
  change15mPct: number | null;
  change30mPct: number | null;
  change1hPct: number | null;
  ts: number;
}

let cachedBtcMacro: BtcMacroSnapshot | null = null;
const fundingCache = new Map<string, { ratePct: number | null; ts: number }>();
const oiCache = new Map<string, OiCacheEntry>();
const mexcHoldVolHistory = new Map<string, Array<{ ts: number; holdVol: number }>>();

function calcEma(values: number[], period: number): number {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

async function detectTimeframeTrend(
  symbol: string,
  interval: "1h" | "4h"
): Promise<{
  regime: TrendRegime;
  aboveEma50: boolean;
  belowEma50: boolean;
  adx14: number;
  distFromEma50Pct: number;
}> {
  try {
    // Stage 8.0/9.1: fetch 120 candles for both 1h and 4h so EMA(50) & Wilder ADX(14) are fully warmed up
    const limit = 120;
    const klines = await fetchMexcKlines(symbol, interval, limit);
    if (klines.length < 10) {
      return { regime: "NEUTRAL", aboveEma50: true, belowEma50: false, adx14: 20, distFromEma50Pct: 0 };
    }
    const closed = klines.slice(0, klines.length - 1);
    const closes = closed.map((k) => k.close);
    const ema9 = calcEma(closes, 9);
    const ema21 = calcEma(closes, 21);
    const ema50 = calcEma(closes, 50);
    const last = closes[closes.length - 1];
    const aboveEma50 = closes.length >= 50 ? last > ema50 && ema21 >= ema50 * 0.995 : true;
    const belowEma50 = closes.length >= 50 ? last < ema50 && ema21 <= ema50 * 1.005 : false;
    const adx14 = calcAdx14(closed);
    const distFromEma50Pct =
      ema50 > 0 && Number.isFinite(last) ? Number((Math.abs((last - ema50) / ema50) * 100).toFixed(2)) : 0;

    if (ema9 > ema21 * 1.001 && last >= ema9 * 0.998) {
      return { regime: "BULLISH", aboveEma50, belowEma50, adx14, distFromEma50Pct };
    }
    if (ema9 < ema21 * 0.999 && last <= ema9 * 1.002) {
      return { regime: "BEARISH", aboveEma50, belowEma50, adx14, distFromEma50Pct };
    }
    return { regime: "NEUTRAL", aboveEma50, belowEma50, adx14, distFromEma50Pct };
  } catch {
    return { regime: "NEUTRAL", aboveEma50: true, belowEma50: false, adx14: 20, distFromEma50Pct: 0 };
  }
}

async function fetchBinanceOrderBookDepth(
  symbol: string
): Promise<{ bidUsd: number; askUsd: number; bestBid: number; bestAsk: number } | null> {
  // Stage 9.1: Try data-api.binance.vision FIRST (Render/US geo-block immune!), then api.binance.com
  const hosts = ["https://data-api.binance.vision", "https://api.binance.com"];
  for (const host of hosts) {
    try {
      const res = await axios.get<{
        bids?: Array<[string, string]>;
        asks?: Array<[string, string]>;
      }>(`${host}/api/v3/depth?symbol=${encodeURIComponent(symbol)}&limit=20`, {
        timeout: 4500,
        httpsAgent: resilientHttpsAgent
      });
      const bids = res.data?.bids ?? [];
      const asks = res.data?.asks ?? [];
      if (bids.length === 0 || asks.length === 0) continue;
      const bidUsd = bids.reduce((sum, [p, q]) => sum + Number(p) * Number(q), 0);
      const askUsd = asks.reduce((sum, [p, q]) => sum + Number(p) * Number(q), 0);
      const bestBid = Number(bids[0]?.[0] ?? 0);
      const bestAsk = Number(asks[0]?.[0] ?? 0);
      if (!Number.isFinite(bidUsd) || !Number.isFinite(askUsd)) continue;
      return { bidUsd, askUsd, bestBid, bestAsk };
    } catch {
      // Try next mirror
    }
  }
  return null;
}

async function getFundingRatePct(symbol: string): Promise<number | null> {
  const sym = symbol.toUpperCase().trim();
  const now = Date.now();
  const hit = fundingCache.get(sym);
  if (hit && now - hit.ts < 5 * 60 * 1000) {
    return hit.ratePct;
  }

  // 1. Primary (US/Render safe, 0 extra per-coin API calls): Cached MEXC Futures Contract Ticker
  try {
    const futMap = await getCachedMexcFuturesMap();
    const fut = futMap.get(sym);
    if (fut && Number.isFinite(fut.fundingRate)) {
      const ratePct = Number((fut.fundingRate * 100).toFixed(4));
      fundingCache.set(sym, { ratePct, ts: now });
      return ratePct;
    }
  } catch {
    // Fall through
  }

  // 2. OKX Public Perpetual Swap Funding Rate (US/Render safe)
  const base = sym.endsWith("USDT") ? sym.slice(0, -4) : sym;
  try {
    const res = await axios.get<{ code?: string; data?: Array<{ fundingRate?: string }> }>(
      `https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(base)}-USDT-SWAP`,
      { timeout: 3500, httpsAgent: resilientHttpsAgent }
    );
    const raw = Number(res.data?.data?.[0]?.fundingRate);
    if (res.data?.code === "0" && Number.isFinite(raw)) {
      const ratePct = Number((raw * 100).toFixed(4));
      fundingCache.set(sym, { ratePct, ts: now });
      return ratePct;
    }
  } catch {
    // Fall through
  }

  // 3. Binance Futures fallback (non-US hosts)
  try {
    const res = await axios.get<{ lastFundingRate?: string }>(
      `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(sym)}`,
      { timeout: 3000, httpsAgent: resilientHttpsAgent }
    );
    const raw = Number(res.data?.lastFundingRate);
    const ratePct = Number.isFinite(raw) ? Number((raw * 100).toFixed(4)) : null;
    fundingCache.set(sym, { ratePct, ts: now });
    return ratePct;
  } catch {
    fundingCache.set(sym, { ratePct: null, ts: now });
    return null;
  }
}

/**
 * Stage 9.1/9.3: US/Render-Safe Futures Open Interest (OI) 15m, 30m, & 1-hour deltas (#OIAlerts)
 * Priority: OKX public 15m OI history -> Hyperliquid batch OI -> Binance Futures -> Bybit -> MEXC rolling holdVol.
 */
export async function getOpenInterestSnapshot(
  symbol: string
): Promise<{
  oiUsd: number | null;
  change15mPct: number | null;
  change30mPct: number | null;
  change1hPct: number | null;
}> {
  const sym = symbol.toUpperCase().trim();
  const base = sym.endsWith("USDT") ? sym.slice(0, -4) : sym;
  const now = Date.now();
  const hit = oiCache.get(sym);
  if (hit && now - hit.ts < 5 * 60 * 1000) {
    return {
      oiUsd: hit.oiUsd,
      change15mPct: hit.change15mPct,
      change30mPct: hit.change30mPct,
      change1hPct: hit.change1hPct
    };
  }

  const pctDiff = (cur: number, prev: number): number | null =>
    Number.isFinite(cur) && cur > 0 && Number.isFinite(prev) && prev > 0
      ? Number((((cur - prev) / prev) * 100).toFixed(2))
      : null;

  // 1. OKX Public 15m Open Interest History (US/Render safe, newest-first: [ts, oiContracts, oiCcy, oiUsd])
  // Single call yields 15m (rows[1]), 30m (rows[2]), and 1h (rows[4]) OI deltas!
  try {
    const res = await axios.get<{ code?: string; data?: Array<[string, string, string, string]> }>(
      `https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${encodeURIComponent(base)}-USDT-SWAP&period=15m&limit=5`,
      { timeout: 4500, httpsAgent: resilientHttpsAgent }
    );
    const rows = res.data?.code === "0" && Array.isArray(res.data.data) ? res.data.data : [];
    if (rows.length >= 2) {
      const latest = Number(rows[0]?.[3] || 0);
      const prev15 = Number(rows[1]?.[3] || 0);
      const prev30 = Number(rows[Math.min(2, rows.length - 1)]?.[3] || 0);
      const oldest = Number(rows[rows.length - 1]?.[3] || 0);
      if (Number.isFinite(latest) && latest > 0) {
        const entry: OiCacheEntry = {
          oiUsd: Math.round(latest),
          change15mPct: pctDiff(latest, prev15),
          change30mPct: rows.length >= 3 ? pctDiff(latest, prev30) : pctDiff(latest, prev15),
          change1hPct: pctDiff(latest, oldest),
          ts: now
        };
        oiCache.set(sym, entry);
        return {
          oiUsd: entry.oiUsd,
          change15mPct: entry.change15mPct,
          change30mPct: entry.change30mPct,
          change1hPct: entry.change1hPct
        };
      }
    }
  } catch {
    // Fallback below
  }

  // 2. Hyperliquid Batch Perpetuals OI (US/Render safe, 0 extra per-coin API calls!)
  try {
    const hlMap = await getHyperliquidPerpsMap(false);
    const hl = hlMap.get(sym);
    if (hl && hl.oiUsd > 0) {
      const entry: OiCacheEntry = {
        oiUsd: hl.oiUsd,
        change15mPct: hl.oiChange15mPct,
        change30mPct: hl.oiChange30mPct,
        change1hPct: hl.oiChange30mPct ?? hl.oiChange15mPct,
        ts: now
      };
      oiCache.set(sym, entry);
      return {
        oiUsd: entry.oiUsd,
        change15mPct: entry.change15mPct,
        change30mPct: entry.change30mPct,
        change1hPct: entry.change1hPct
      };
    }
  } catch {
    // Fallback below
  }

  // 3. Binance Futures public openInterestHist (oldest-first)
  try {
    const res = await axios.get<
      Array<{ sumOpenInterest?: string; sumOpenInterestValue?: string; timestamp?: number }>
    >(
      `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(sym)}&period=15m&limit=5`,
      { timeout: 4000, httpsAgent: resilientHttpsAgent }
    );
    const rows = Array.isArray(res.data) ? res.data : [];
    if (rows.length >= 2) {
      const oldest = Number(rows[0]?.sumOpenInterestValue || 0);
      const latest = Number(rows[rows.length - 1]?.sumOpenInterestValue || 0);
      const prev15 = Number(rows[rows.length - 2]?.sumOpenInterestValue || 0);
      const prev30 = Number(rows[Math.max(0, rows.length - 3)]?.sumOpenInterestValue || 0);
      if (Number.isFinite(latest) && latest > 0) {
        const entry: OiCacheEntry = {
          oiUsd: Math.round(latest),
          change15mPct: pctDiff(latest, prev15),
          change30mPct: pctDiff(latest, prev30),
          change1hPct: pctDiff(latest, oldest),
          ts: now
        };
        oiCache.set(sym, entry);
        return {
          oiUsd: entry.oiUsd,
          change15mPct: entry.change15mPct,
          change30mPct: entry.change30mPct,
          change1hPct: entry.change1hPct
        };
      }
    }
  } catch {
    // Fallback below
  }

  // 4. Bybit v5 Linear public open-interest fallback
  try {
    const res = await axios.get<{
      result?: { list?: Array<{ openInterest?: string; timestamp?: string }> };
    }>(
      `https://api.bybit.com/v5/market/open-interest?category=linear&symbol=${encodeURIComponent(sym)}&intervalTime=15min&limit=5`,
      { timeout: 4000, httpsAgent: resilientHttpsAgent }
    );
    const rows = res.data?.result?.list ?? [];
    if (rows.length >= 2) {
      const latest = Number(rows[0]?.openInterest || 0);
      const prev15 = Number(rows[1]?.openInterest || 0);
      const prev30 = Number(rows[Math.min(2, rows.length - 1)]?.openInterest || 0);
      const oldest = Number(rows[rows.length - 1]?.openInterest || 0);
      if (Number.isFinite(latest) && latest > 0) {
        const entry: OiCacheEntry = {
          oiUsd: Math.round(latest),
          change15mPct: pctDiff(latest, prev15),
          change30mPct: pctDiff(latest, prev30),
          change1hPct: pctDiff(latest, oldest),
          ts: now
        };
        oiCache.set(sym, entry);
        return {
          oiUsd: entry.oiUsd,
          change15mPct: entry.change15mPct,
          change30mPct: entry.change30mPct,
          change1hPct: entry.change1hPct
        };
      }
    }
  } catch {
    // Fallback below
  }

  // 5. MEXC Futures rolling holdVol tracker (works for MEXC-exclusive futures coins)
  try {
    const futMap = await getCachedMexcFuturesMap();
    const fut = futMap.get(sym);
    if (fut && fut.holdVol > 0) {
      const hist = (mexcHoldVolHistory.get(sym) ?? []).filter((x) => now - x.ts <= 90 * 60 * 1000);
      hist.push({ ts: now, holdVol: fut.holdVol });
      mexcHoldVolHistory.set(sym, hist);
      if (mexcHoldVolHistory.size > 300) {
        const firstKey = mexcHoldVolHistory.keys().next().value;
        if (firstKey) mexcHoldVolHistory.delete(firstKey);
      }
      const anchor15 = hist.find((x) => now - x.ts >= 12 * 60 * 1000 && now - x.ts <= 22 * 60 * 1000);
      const anchor30 = hist.find((x) => now - x.ts >= 25 * 60 * 1000);
      const change15mPct = anchor15 ? pctDiff(fut.holdVol, anchor15.holdVol) : null;
      const change30mPct = anchor30 ? pctDiff(fut.holdVol, anchor30.holdVol) : null;
      const oiUsd = fut.lastPrice > 0 ? Math.round(fut.holdVol * fut.lastPrice) : null;
      const entry: OiCacheEntry = {
        oiUsd,
        change15mPct,
        change30mPct,
        change1hPct: change30mPct,
        ts: now
      };
      oiCache.set(sym, entry);
      return { oiUsd, change15mPct, change30mPct, change1hPct: change30mPct };
    }
  } catch {
    // Graceful degradation
  }

  oiCache.set(sym, { oiUsd: null, change15mPct: null, change30mPct: null, change1hPct: null, ts: now });
  return { oiUsd: null, change15mPct: null, change30mPct: null, change1hPct: null };
}

export async function getBtcMacroState(): Promise<BtcMacroSnapshot> {
  const now = Date.now();
  if (cachedBtcMacro && now - cachedBtcMacro.ts < 60_000) {
    return cachedBtcMacro;
  }
  try {
    const [k15, t1h, t4h] = await Promise.all([
      fetchMexcKlines("BTCUSDT", "15m", 6),
      detectTimeframeTrend("BTCUSDT", "1h"),
      detectTimeframeTrend("BTCUSDT", "4h")
    ]);
    let change1hPct = 0;
    if (k15.length >= 5) {
      const latestClose = k15[k15.length - 1].close;
      const hourAgoClose = k15[k15.length - 5].close;
      if (hourAgoClose > 0) {
        change1hPct = Number((((latestClose - hourAgoClose) / hourAgoClose) * 100).toFixed(2));
      }
    }
    cachedBtcMacro = {
      change1hPct,
      trend1h: t1h.regime,
      trend4h: t4h.regime,
      above1hEma50: t1h.aboveEma50,
      below1hEma50: t1h.belowEma50,
      above4hEma50: t4h.aboveEma50,
      below4hEma50: t4h.belowEma50,
      ts: now
    };
    return cachedBtcMacro;
  } catch {
    return (
      cachedBtcMacro ?? {
        change1hPct: 0,
        trend1h: "NEUTRAL",
        trend4h: "NEUTRAL",
        above1hEma50: true,
        below1hEma50: false,
        above4hEma50: true,
        below4hEma50: false,
        ts: now
      }
    );
  }
}

export async function runMacroFlowAgent(symbol: string): Promise<MacroFlowResult> {
  const started = Date.now();
  const [
    book,
    binanceBook,
    btcMacro,
    trend1hInfo,
    trend4hInfo,
    fundingRatePct,
    oiSnap,
    dualLeader,
    spotFlow
  ] = await Promise.all([
    fetchMexcOrderBook(symbol, 20).catch(() => null),
    fetchBinanceOrderBookDepth(symbol),
    getBtcMacroState(),
    detectTimeframeTrend(symbol, "1h"),
    detectTimeframeTrend(symbol, "4h"),
    getFundingRatePct(symbol),
    getOpenInterestSnapshot(symbol),
    getDualLeaderState().catch(() => null),
    fetchSpotTakerFlowSnapshot(symbol).catch(() => null)
  ]);

  const affinity = classifyCoinLeaderAffinity(symbol, getCachedScoutKlines15m(symbol), dualLeader);
  const ethSnap = dualLeader?.eth ?? null;
  const primaryLeaderSnap =
    affinity.primaryLeader === "ETH" && ethSnap ? ethSnap : dualLeader?.btc ?? null;
  const leaderImpulseDir: TrendRegime = primaryLeaderSnap?.impulseDir1h ?? "NEUTRAL";
  const leaderImpulseActive = leaderImpulseDir !== "NEUTRAL";
  const leaderCorr = affinity.primaryLeader === "ETH" ? affinity.corrEth : affinity.corrBtc;

  const trend1h = trend1hInfo.regime;
  const trend4h = trend4hInfo.regime;
  const above1hEma50 = trend1hInfo.aboveEma50;
  const below1hEma50 = trend1hInfo.belowEma50;
  const above4hEma50 = trend4hInfo.aboveEma50;
  const below4hEma50 = trend4hInfo.belowEma50;
  const adx1h = trend1hInfo.adx14;
  const adx4h = trend4hInfo.adx14;
  const h4DistFromEma50Pct = trend4hInfo.distFromEma50Pct;
  const btcChange1hPct = btcMacro.change1hPct;

  const mexcBidUsd = book ? book.bids.reduce((sum, [p, q]) => sum + p * q, 0) : 0;
  const mexcAskUsd = book ? book.asks.reduce((sum, [p, q]) => sum + p * q, 0) : 0;
  const mexcDepthUsd = Math.round(mexcBidUsd + mexcAskUsd);

  const exchanges: string[] = [];
  if (book && (mexcBidUsd > 0 || mexcAskUsd > 0)) exchanges.push("MEXC");
  let totalBidUsd = mexcBidUsd;
  let totalAskUsd = mexcAskUsd;
  if (binanceBook) {
    exchanges.push("Binance");
    totalBidUsd += binanceBook.bidUsd;
    totalAskUsd += binanceBook.askUsd;
  }
  if (exchanges.length === 0) exchanges.push("MEXC");

  const bidDepthUsd = Math.round(totalBidUsd);
  const askDepthUsd = Math.round(totalAskUsd);
  const bidAskRatio = askDepthUsd > 0 ? Number((bidDepthUsd / askDepthUsd).toFixed(2)) : 1;

  const bestBid = book?.bids[0]?.[0] ?? binanceBook?.bestBid ?? 0;
  const bestAsk = book?.asks[0]?.[0] ?? binanceBook?.bestAsk ?? 0;
  const spreadPct =
    bestBid > 0 && bestAsk > 0 ? Number((((bestAsk - bestBid) / bestBid) * 100).toFixed(3)) : 0;

  let macroScore = 50;
  if (bidAskRatio >= 1.15) macroScore += 16;
  else if (bidAskRatio < 0.75) macroScore -= 20;

  if (spreadPct <= 0.15) macroScore += 10;
  else if (spreadPct > 0.35) macroScore -= 20;

  if (btcChange1hPct >= 0.2) macroScore += 10;
  else if (btcChange1hPct <= -0.6) macroScore -= 22;

  if (btcMacro.trend1h === "BEARISH" && btcMacro.trend4h === "BEARISH") {
    macroScore -= 18;
  } else if (btcMacro.trend1h === "BULLISH" && btcMacro.trend4h === "BULLISH") {
    macroScore += 8;
  }

  if (trend1h === "BULLISH") macroScore += 7;
  else if (trend1h === "BEARISH") macroScore -= 12;

  if (trend4h === "BULLISH") macroScore += 7;
  else if (trend4h === "BEARISH") macroScore -= 12;

  if (above4hEma50) macroScore += 4;
  if (typeof oiSnap.change1hPct === "number" && oiSnap.change1hPct >= 1.5) macroScore += 3;
  if (typeof oiSnap.change15mPct === "number" && oiSnap.change15mPct >= 2.0) macroScore += 3;
  if (spotFlow && spotFlow.spotBuyPct15m >= 54 && spotFlow.spotDelta12hPctVol24 >= 0) macroScore += 3;

  macroScore = Math.max(0, Math.min(100, Math.round(macroScore)));

  let regime: TrendRegime = "NEUTRAL";
  if (
    btcChange1hPct <= -0.6 ||
    (btcMacro.trend1h === "BEARISH" && btcMacro.trend4h === "BEARISH") ||
    trend1h === "BEARISH" ||
    trend4h === "BEARISH" ||
    macroScore < 42
  ) {
    regime = "BEARISH";
  } else if (macroScore >= 65) {
    regime = "BULLISH";
  }

  const oiTag =
    typeof oiSnap.change15mPct === "number"
      ? `, OI 15m/1s: ${oiSnap.change15mPct >= 0 ? "+" : ""}${oiSnap.change15mPct}%/${oiSnap.change1hPct !== null ? `${oiSnap.change1hPct >= 0 ? "+" : ""}${oiSnap.change1hPct}%` : "—"}`
      : typeof oiSnap.change1hPct === "number"
        ? `, OI 1s: ${oiSnap.change1hPct >= 0 ? "+" : ""}${oiSnap.change1hPct}%`
        : "";
  const spotTag = spotFlow
    ? `, Spot 15m: ${spotFlow.spotBuyPct15m}% (12s ${spotFlow.spotDelta12hPctVol24 >= 0 ? "+" : ""}${spotFlow.spotDelta12hPctVol24}%)`
    : "";
  const ethTag =
    ethSnap && affinity.group === "ETH_BETA"
      ? `, ETH 1s: ${ethSnap.change1hPct >= 0 ? "+" : ""}${ethSnap.change1hPct}%`
      : "";
  const summary = `BTC 1s: ${btcChange1hPct >= 0 ? "+" : ""}${btcChange1hPct}% (${btcMacro.trend1h}/${btcMacro.trend4h})${ethTag}, 1H/4H: ${trend1h}/${trend4h}, Bid/Ask: ${bidAskRatio}x (${exchanges.join("+")}), Spread: ${spreadPct}%${oiTag}${spotTag}`;

  return {
    symbol,
    btcChange1hPct,
    btcTrend1h: btcMacro.trend1h,
    btcTrend4h: btcMacro.trend4h,
    btcAbove1hEma50: btcMacro.above1hEma50,
    btcBelow1hEma50: btcMacro.below1hEma50,
    btcAbove4hEma50: btcMacro.above4hEma50,
    btcBelow4hEma50: btcMacro.below4hEma50,
    ethChange1hPct: ethSnap?.change1hPct,
    ethTrend1h: ethSnap?.trend1h,
    ethTrend4h: ethSnap?.trend4h,
    ethAbove1hEma50: ethSnap?.above1hEma50,
    ethBelow1hEma50: ethSnap?.below1hEma50,
    ethAbove4hEma50: ethSnap?.above4hEma50,
    ethBelow4hEma50: ethSnap?.below4hEma50,
    leaderGroup: affinity.group,
    leaderBadgeUz: affinity.badgeUz,
    leaderImpulseActive,
    leaderImpulseDir,
    leaderCorr,
    above1hEma50,
    below1hEma50,
    above4hEma50,
    below4hEma50,
    adx1h,
    adx4h,
    h4DistFromEma50Pct,
    mexcDepthUsd,
    bidDepthUsd,
    askDepthUsd,
    bidAskRatio,
    spreadPct,
    regime,
    trend1h,
    trend4h,
    fundingRatePct,
    openInterestUsd: oiSnap.oiUsd,
    openInterestChange15mPct: oiSnap.change15mPct,
    openInterestChange30mPct: oiSnap.change30mPct,
    openInterestChange1hPct: oiSnap.change1hPct,
    spotBuyPct15m: spotFlow?.spotBuyPct15m ?? null,
    spotBuyPct1h: spotFlow?.spotBuyPct1h ?? null,
    spotDelta12hUsd: spotFlow?.spotDelta12hUsd ?? null,
    spotDelta12hPctVol24: spotFlow?.spotDelta12hPctVol24 ?? null,
    spotVol15mShare24hPct: spotFlow?.vol15mShare24hPct ?? null,
    spotFlowBadgeUz: spotFlow?.spotFlowBadgeUz ?? null,
    isCexTrackAnomaly: spotFlow?.isCexTrackAnomaly ?? false,
    exchanges,
    macroScore,
    summary,
    latencyMs: Date.now() - started
  };
}
