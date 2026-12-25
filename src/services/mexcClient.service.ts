import axios, { AxiosError } from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";

const MEXC_MIRRORS = [
  "https://api.mexc.com",
  "https://api.mexc.io",
  "https://api.mexc.co"
];

let activeMirrorIndex = 0;

export interface MexcTicker24h {
  symbol: string;
  lastPrice: number;
  priceChangePercent: number;
  quoteVolume: number;
  volume: number;
  highPrice: number;
  lowPrice: number;
}

export interface MexcKline {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
  quoteAssetVolume: number;
}

export interface MexcOrderBook {
  bids: Array<[number, number]>; // [price, qty]
  asks: Array<[number, number]>; // [price, qty]
}

export function getActiveMexcMirror(): string {
  return MEXC_MIRRORS[activeMirrorIndex];
}

async function fetchWithMirrorFallback<T>(path: string, timeoutMs = 10000): Promise<T> {
  let lastError: unknown = null;

  for (let round = 0; round < 2; round++) {
    let sawRateLimit = false;
    for (let attempt = 0; attempt < MEXC_MIRRORS.length; attempt++) {
      const idx = (activeMirrorIndex + attempt) % MEXC_MIRRORS.length;
      const baseUrl = MEXC_MIRRORS[idx];
      const url = `${baseUrl}${path}`;

      try {
        const response = await axios.get<T>(url, {
          timeout: timeoutMs,
          httpsAgent: resilientHttpsAgent,
          headers: {
            Accept: "application/json",
            "User-Agent": "CryptoQuant-Copilot/0.8"
          }
        });
        activeMirrorIndex = idx;
        return response.data;
      } catch (err) {
        lastError = err;
        const axiosErr = err as AxiosError;
        if (axiosErr.response?.status === 429) {
          sawRateLimit = true;
          await new Promise((r) => setTimeout(r, 800 * (round + 1)));
        }
      }
    }
    if (!sawRateLimit) break;
    await new Promise((r) => setTimeout(r, 1500 * (round + 1)));
  }

  const msg = lastError instanceof Error ? lastError.message : "All MEXC mirrors failed";
  throw new Error(`MEXC request failed for ${path}: ${msg}`);
}

function normalizeMexcPriceChangePct(rawPct: unknown, lastPrice: number, openPrice: unknown): number {
  const open = Number(openPrice || 0);
  if (Number.isFinite(open) && open > 0 && Number.isFinite(lastPrice) && lastPrice > 0) {
    return Number((((lastPrice - open) / open) * 100).toFixed(4));
  }
  const n = Number(rawPct || 0);
  if (!Number.isFinite(n)) return 0;
  // MEXC /api/v3/ticker/24hr returns decimal ratio (e.g. 0.05 = +5%, 2.254 = +225.4%)
  return Number((n * 100).toFixed(4));
}

let latestTickers24hSnapshot: { fetchedAt: number; tickers: MexcTicker24h[] } | null = null;

export async function fetchMexcTickers24h(): Promise<MexcTicker24h[]> {
  const raw = await fetchWithMirrorFallback<Array<Record<string, string>>>("/api/v3/ticker/24hr", 15000);

  const parsed = raw
    .map((item) => {
      const lastPrice = Number(item.lastPrice || 0);
      return {
        symbol: String(item.symbol || ""),
        lastPrice,
        priceChangePercent: normalizeMexcPriceChangePct(item.priceChangePercent, lastPrice, item.openPrice),
        quoteVolume: Number(item.quoteVolume || 0),
        volume: Number(item.volume || 0),
        highPrice: Number(item.highPrice || 0),
        lowPrice: Number(item.lowPrice || 0)
      };
    })
    .filter((t) => t.symbol.length > 0 && Number.isFinite(t.lastPrice) && t.lastPrice > 0);

  latestTickers24hSnapshot = {
    fetchedAt: Date.now(),
    tickers: parsed
  };
  return parsed;
}

/**
 * Reuses the 24h ticker snapshot already fetched by the 60s Crypto Scout cycle
 * (0 extra /api/v3/ticker/24hr API calls when cache is warm).
 */
export async function getCachedMexcTickers24h(maxAgeMs = 180_000): Promise<MexcTicker24h[]> {
  if (latestTickers24hSnapshot && Date.now() - latestTickers24hSnapshot.fetchedAt <= maxAgeMs) {
    return latestTickers24hSnapshot.tickers;
  }
  return fetchMexcTickers24h();
}

export interface MexcFuturesTickerInfo {
  symbol: string; // normalized e.g. BTCUSDT
  fundingRate: number; // decimal ratio e.g. 0.0001 (= 0.01%)
  holdVol: number; // open interest contracts
  amount24Usd: number; // 24h futures quote volume in USD
  lastPrice: number;
}

const GLOBAL_VOL_TTL_MS = 5 * 60 * 1000;
const FUTURES_TTL_MS = 3 * 60 * 1000;
const BRIDGE_ERROR_BACKOFF_MS = 60_000;

let cachedBinanceGlobalVolumes: { fetchedAt: number; ok: boolean; map: Map<string, number> } | null = null;
let cachedMexcFutures: { fetchedAt: number; ok: boolean; map: Map<string, MexcFuturesTickerInfo> } | null = null;

/**
 * Stage 9.1 Global Liquidity Bridge (US/Render safe via data-api.binance.vision):
 * Single cached 24h ticker call so Scout & Spot 1D never miss global blue-chips
 * (ARB, ATOM, TIA, ONDO, AAVE, BONK, etc.) when MEXC Spot volume dips on quiet days.
 */
export async function getCachedBinanceGlobalVolumes24h(): Promise<Map<string, number>> {
  const now = Date.now();
  if (cachedBinanceGlobalVolumes) {
    const ttl = cachedBinanceGlobalVolumes.ok ? GLOBAL_VOL_TTL_MS : BRIDGE_ERROR_BACKOFF_MS;
    if (now - cachedBinanceGlobalVolumes.fetchedAt < ttl) {
      return cachedBinanceGlobalVolumes.map;
    }
  }

  const urls = [
    "https://data-api.binance.vision/api/v3/ticker/24hr",
    "https://api.binance.com/api/v3/ticker/24hr"
  ];
  for (const url of urls) {
    try {
      const res = await axios.get<Array<{ symbol?: string; quoteVolume?: string }>>(url, {
        timeout: 10000,
        httpsAgent: resilientHttpsAgent,
        headers: { Accept: "application/json", "User-Agent": "CryptoQuant-Copilot/0.9" }
      });
      if (Array.isArray(res.data) && res.data.length > 0) {
        const map = new Map<string, number>();
        for (const item of res.data) {
          const sym = String(item.symbol || "").toUpperCase();
          const vol = Number(item.quoteVolume || 0);
          if (sym.endsWith("USDT") && Number.isFinite(vol) && vol > 0) {
            map.set(sym, vol);
          }
        }
        cachedBinanceGlobalVolumes = { fetchedAt: now, ok: true, map };
        return map;
      }
    } catch {
      // Try next mirror
    }
  }

  const fallbackMap = cachedBinanceGlobalVolumes?.map ?? new Map<string, number>();
  cachedBinanceGlobalVolumes = { fetchedAt: now, ok: false, map: fallbackMap };
  return fallbackMap;
}

/**
 * Stage 9.1 MEXC Futures Bulk Snapshot (US/Render safe via contract.mexc.com):
 * 1 lightweight call returns funding rates, open interest (holdVol), and 24h futures volume
 * for all 1,100+ MEXC USDT perpetual contracts.
 */
export async function getCachedMexcFuturesMap(): Promise<Map<string, MexcFuturesTickerInfo>> {
  const now = Date.now();
  if (cachedMexcFutures) {
    const ttl = cachedMexcFutures.ok ? FUTURES_TTL_MS : BRIDGE_ERROR_BACKOFF_MS;
    if (now - cachedMexcFutures.fetchedAt < ttl) {
      return cachedMexcFutures.map;
    }
  }

  try {
    const res = await axios.get<{
      data?: Array<{
        symbol?: string;
        fundingRate?: number;
        holdVol?: number;
        amount24?: number;
        lastPrice?: number;
      }>;
    }>("https://contract.mexc.com/api/v1/contract/ticker", {
      timeout: 10000,
      httpsAgent: resilientHttpsAgent,
      headers: { Accept: "application/json", "User-Agent": "CryptoQuant-Copilot/0.9" }
    });
    const rows = Array.isArray(res.data?.data) ? res.data.data : [];
    if (rows.length > 0) {
      const map = new Map<string, MexcFuturesTickerInfo>();
      for (const row of rows) {
        const rawSym = String(row.symbol || "").toUpperCase();
        if (!rawSym.endsWith("_USDT")) continue;
        const sym = rawSym.replace("_", "");
        const fundingRate = Number(row.fundingRate);
        const holdVol = Number(row.holdVol || 0);
        const amount24Usd = Number(row.amount24 || 0);
        const lastPrice = Number(row.lastPrice || 0);
        map.set(sym, {
          symbol: sym,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : 0,
          holdVol: Number.isFinite(holdVol) ? holdVol : 0,
          amount24Usd: Number.isFinite(amount24Usd) ? amount24Usd : 0,
          lastPrice: Number.isFinite(lastPrice) ? lastPrice : 0
        });
      }
      cachedMexcFutures = { fetchedAt: now, ok: true, map };
      return map;
    }
  } catch {
    // Graceful fallback
  }

  const fallbackMap = cachedMexcFutures?.map ?? new Map<string, MexcFuturesTickerInfo>();
  cachedMexcFutures = { fetchedAt: now, ok: false, map: fallbackMap };
  return fallbackMap;
}

export async function fetchMexcTicker24h(symbol: string): Promise<MexcTicker24h> {
  const item = await fetchWithMirrorFallback<Record<string, string>>(
    `/api/v3/ticker/24hr?symbol=${encodeURIComponent(symbol.toUpperCase().trim())}`,
    10000
  );
  const lastPrice = Number(item.lastPrice || 0);
  if (!item.symbol || !Number.isFinite(lastPrice) || lastPrice <= 0) {
    throw new Error(`Ticker not found on MEXC Spot: ${symbol}`);
  }
  return {
    symbol: String(item.symbol),
    lastPrice,
    priceChangePercent: normalizeMexcPriceChangePct(item.priceChangePercent, lastPrice, item.openPrice),
    quoteVolume: Number(item.quoteVolume || 0),
    volume: Number(item.volume || 0),
    highPrice: Number(item.highPrice || 0),
    lowPrice: Number(item.lowPrice || 0)
  };
}

export async function fetchMexcTickerPrice(symbol: string): Promise<number> {
  const data = await fetchWithMirrorFallback<{ symbol: string; price: string }>(
    `/api/v3/ticker/price?symbol=${encodeURIComponent(symbol.toUpperCase().trim())}`,
    8000
  );
  const price = Number(data.price || 0);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid live price for ${symbol}`);
  }
  return price;
}

export type MexcKlineInterval = "1m" | "5m" | "15m" | "1h" | "60m" | "4h" | "1d";

export async function fetchMexcKlines(
  symbol: string,
  interval: MexcKlineInterval = "15m",
  limit = 60
): Promise<MexcKline[]> {
  const mexcInterval = interval === "1h" ? "60m" : interval;
  const raw = await fetchWithMirrorFallback<Array<Array<string | number>>>(
    `/api/v3/klines?symbol=${encodeURIComponent(symbol)}&interval=${mexcInterval}&limit=${limit}`,
    10000
  );

  return raw.map((k) => ({
    openTime: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: Number(k[6]),
    quoteAssetVolume: Number(k[7])
  }));
}

export async function fetchMexcKlines15m(symbol: string, limit = 22): Promise<MexcKline[]> {
  return fetchMexcKlines(symbol, "15m", limit);
}

export interface MexcRecentTrade {
  id: string;
  price: number;
  qty: number;
  quoteQty: number;
  time: number;
  isBuyerMaker: boolean;
}

export async function fetchMexcOrderBook(symbol: string, limit = 20): Promise<MexcOrderBook> {
  const raw = await fetchWithMirrorFallback<{
    bids: Array<[string, string]>;
    asks: Array<[string, string]>;
  }>(`/api/v3/depth?symbol=${encodeURIComponent(symbol.toUpperCase().trim())}&limit=${limit}`, 10000);

  return {
    bids: (raw.bids || []).map(([p, q]) => [Number(p), Number(q)]),
    asks: (raw.asks || []).map(([p, q]) => [Number(p), Number(q)])
  };
}

export async function fetchMexcRecentTrades(
  symbol: string,
  limit = 500
): Promise<MexcRecentTrade[]> {
  const safeLimit = Math.max(10, Math.min(1000, Math.floor(limit)));
  const raw = await fetchWithMirrorFallback<
    Array<{
      id?: string | number;
      price?: string | number;
      qty?: string | number;
      quoteQty?: string | number;
      time?: number;
      isBuyerMaker?: boolean;
    }>
  >(`/api/v3/trades?symbol=${encodeURIComponent(symbol.toUpperCase().trim())}&limit=${safeLimit}`, 10000);

  return (raw || [])
    .map((t) => {
      const price = Number(t.price || 0);
      const qty = Number(t.qty || 0);
      const quoteQty = Number(t.quoteQty || price * qty);
      return {
        id: String(t.id ?? ""),
        price,
        qty,
        quoteQty: Number.isFinite(quoteQty) ? quoteQty : price * qty,
        time: Number(t.time || 0),
        isBuyerMaker: Boolean(t.isBuyerMaker)
      };
    })
    .filter((t) => Number.isFinite(t.price) && t.price > 0 && Number.isFinite(t.qty) && t.qty > 0);
}
