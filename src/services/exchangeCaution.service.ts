import axios from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";

// =============================================================================
// STAGE 9.3 — MULTI-EXCHANGE CAUTION / MONITORING / DELISTING SHIELD
// Aggregates free official warning feeds across Binance & Upbit (complementing
// MEXC ST/Delist check in fundamental.service.ts):
// 1. Binance Product List -> official "Monitoring" Tag (Caution / Delist Watch)
// 2. Binance CMS Catalog #161 -> explicit recent Delisting announcements (14d)
// 3. Upbit Public Markets API -> official market_warning="CAUTION" / market_event.warning
// 100% graceful fallback on Render US IP (never crashes trading if any single feed fails).
// =============================================================================

export interface ExchangeCautionCheck {
  symbol: string;
  baseAsset: string;
  isDelisting: boolean;
  isMonitoringOrCaution: boolean;
  severity: "HARD_BLOCK" | "SOFT_WARN" | "CLEAN";
  sources: string[];
  reasonUz: string | null;
}

export interface ExchangeCautionSummary {
  lastRefreshedAt: string | null;
  binanceMonitoringCount: number;
  binanceDelistingCount: number;
  upbitCautionCount: number;
  sampleDelistings: string[];
  sampleMonitoring: string[];
  sampleUpbitCautions: string[];
}

const CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const ERROR_BACKOFF_MS = 15 * 60 * 1000; // 15 min retry if all feeds fail
const DELIST_LOOKBACK_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

interface CautionRegistry {
  binanceMonitoring: Set<string>; // base assets e.g. "RVN", "SAGA"
  binanceDelistings: Map<string, string>; // base asset -> announcement title
  upbitCautions: Set<string>; // base assets e.g. "WAVES", "CVC"
  refreshedAt: string;
  ts: number;
}

let cachedRegistry: CautionRegistry | null = null;
let testOverrideRegistry: CautionRegistry | null = null;

function extractBaseAsset(rawSymbol: string): string {
  const s = rawSymbol.toUpperCase().trim().replace(/\/USDT$/, "");
  return s.endsWith("USDT") ? s.slice(0, -4) : s;
}

function parseDelistedTickersFromTitle(title: string): string[] {
  const found: string[] = [];
  // Ignore TradFi / Margin-only / Alpha-only titles if clearly non-spot-delist unless explicit "Will Delist X"
  const upper = title.toUpperCase();
  const isSpotOrPerpDelist =
    /WILL DELIST\b/i.test(title) ||
    /REMOVAL OF SPOT TRADING PAIRS/i.test(title);
  if (!isSpotOrPerpDelist) return found;
  if (/MARGIN WILL DELIST/i.test(title) || /BINANCE ALPHA WILL REMOVE/i.test(title)) {
    return found;
  }

  // Match patterns like "Binance Will Delist PNUT, SAGA, WAXP on ..." or "Will Delist FLEXUSDT"
  const afterDelist = upper.split(/WILL DELIST|TRADING PAIRS/)[1] ?? "";
  const cleaned = afterDelist.split(/\s+ON\s+|\s*\(\d{4}-\d{2}-\d{2}\)/)[0] ?? "";
  const stopWords = new Set([
    "USD", "USDT", "USDC", "BTC", "ETH", "BNB", "SPOT", "FUTURES", "PERPETUAL", "CONTRACT",
    "CONTRACTS", "TRADFI", "USDⓈ-M", "USD-M", "COIN-M", "AND", "THE", "OF", "ALL", "PAIRS",
    "BINANCE", "WILL", "DELIST", "NOTICE", "REMOVAL", "TRADING", "MARGIN"
  ]);
  const tokens = cleaned.match(/\b[A-Z0-9]{2,12}\b/g) ?? [];
  for (const tok of tokens) {
    if (stopWords.has(tok) || /^\d+$/.test(tok)) continue;
    const base = tok.endsWith("USDT") && tok.length > 5 ? tok.slice(0, -4) : tok;
    if (base.length >= 2 && !stopWords.has(base)) {
      found.push(base);
    }
  }
  return found;
}

async function fetchBinanceMonitoringSet(): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const res = await axios.get<{
      data?: Array<{ s?: string; b?: string; tags?: string[] }>;
    }>("https://www.binance.com/bapi/asset/v2/public/asset-service/product/get-products", {
      timeout: 8000,
      headers: { "User-Agent": "CryptoQuant-Copilot/9.3" },
      httpsAgent: resilientHttpsAgent
    });
    for (const item of res.data?.data ?? []) {
      const tags = Array.isArray(item.tags) ? item.tags : [];
      const hasMonitoring = tags.some((t) => /^monitoring$/i.test(String(t)));
      if (!hasMonitoring) continue;
      const base = item.b ? String(item.b).toUpperCase() : extractBaseAsset(String(item.s || ""));
      if (base && base.length >= 2) out.add(base);
    }
  } catch {
    // Graceful degradation on US geo-block / timeout
  }
  return out;
}

async function fetchBinanceRecentDelistings(): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  try {
    const res = await axios.get<{
      data?: { catalogs?: Array<{ articles?: Array<{ title?: string; releaseDate?: number }> }> };
    }>(
      "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=161&pageNo=1&pageSize=12",
      {
        timeout: 8000,
        headers: { "User-Agent": "CryptoQuant-Copilot/9.3" },
        httpsAgent: resilientHttpsAgent
      }
    );
    const articles = res.data?.data?.catalogs?.[0]?.articles ?? [];
    const cutoff = Date.now() - DELIST_LOOKBACK_MS;
    for (const art of articles) {
      const title = String(art.title || "").trim();
      const rel = Number(art.releaseDate || 0);
      if (!title || (rel > 0 && rel < cutoff)) continue;
      const bases = parseDelistedTickersFromTitle(title);
      for (const b of bases) {
        if (!out.has(b)) out.set(b, title);
      }
    }
  } catch {
    // Graceful degradation
  }
  return out;
}

async function fetchUpbitCautionSet(): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const res = await axios.get<
      Array<{
        market?: string;
        market_warning?: string;
        market_event?: { warning?: boolean };
      }>
    >("https://api.upbit.com/v1/market/all?isDetails=true", {
      timeout: 7000,
      headers: { "User-Agent": "CryptoQuant-Copilot/9.3" },
      httpsAgent: resilientHttpsAgent
    });
    for (const m of Array.isArray(res.data) ? res.data : []) {
      const isCaution = m.market_warning === "CAUTION" || m.market_event?.warning === true;
      if (!isCaution) continue;
      const market = String(m.market || "").toUpperCase();
      // Format: "KRW-WAVES", "BTC-INIT", "USDT-0G"
      const parts = market.split("-");
      const base = parts.length === 2 ? parts[1] : "";
      if (base && base.length >= 2) out.add(base);
    }
  } catch {
    // Graceful degradation
  }
  return out;
}

export async function refreshExchangeCautionRegistry(force = false): Promise<CautionRegistry> {
  if (testOverrideRegistry) return testOverrideRegistry;
  const now = Date.now();
  if (!force && cachedRegistry) {
    const hasAnyData =
      cachedRegistry.binanceMonitoring.size > 0 ||
      cachedRegistry.binanceDelistings.size > 0 ||
      cachedRegistry.upbitCautions.size > 0;
    const ttl = hasAnyData ? CACHE_TTL_MS : ERROR_BACKOFF_MS;
    if (now - cachedRegistry.ts < ttl) {
      return cachedRegistry;
    }
  }

  const [binanceMonitoring, binanceDelistings, upbitCautions] = await Promise.all([
    fetchBinanceMonitoringSet(),
    fetchBinanceRecentDelistings(),
    fetchUpbitCautionSet()
  ]);

  const anyFresh = binanceMonitoring.size > 0 || binanceDelistings.size > 0 || upbitCautions.size > 0;
  cachedRegistry = {
    binanceMonitoring: anyFresh ? binanceMonitoring : (cachedRegistry?.binanceMonitoring ?? binanceMonitoring),
    binanceDelistings: anyFresh ? binanceDelistings : (cachedRegistry?.binanceDelistings ?? binanceDelistings),
    upbitCautions: anyFresh ? upbitCautions : (cachedRegistry?.upbitCautions ?? upbitCautions),
    refreshedAt: new Date(now).toISOString(),
    ts: now
  };
  return cachedRegistry;
}

export async function checkExchangeCaution(rawSymbol: string): Promise<ExchangeCautionCheck> {
  const symbol = rawSymbol.toUpperCase().trim();
  const baseAsset = extractBaseAsset(symbol);
  const reg = await refreshExchangeCautionRegistry(false);

  const sources: string[] = [];
  const delistTitle = reg.binanceDelistings.get(baseAsset);
  const isBinanceMonitoring = reg.binanceMonitoring.has(baseAsset);
  const isUpbitCaution = reg.upbitCautions.has(baseAsset);

  if (delistTitle) sources.push("Binance Delisting");
  if (isBinanceMonitoring) sources.push("Binance Monitoring Tag");
  if (isUpbitCaution) sources.push("Upbit CAUTION");

  if (delistTitle) {
    return {
      symbol,
      baseAsset,
      isDelisting: true,
      isMonitoringOrCaution: true,
      severity: "HARD_BLOCK",
      sources,
      reasonUz: `Binance Delisting xavfi (${baseAsset}): yaqin delisting e'loni aniqlandi`
    };
  }

  if (isBinanceMonitoring || isUpbitCaution) {
    return {
      symbol,
      baseAsset,
      isDelisting: false,
      isMonitoringOrCaution: true,
      severity: "HARD_BLOCK",
      sources,
      reasonUz: `${sources.join(" + ")} ogohlantirishi (${baseAsset}) — keskin qulash/delisting xavfi`
    };
  }

  return {
    symbol,
    baseAsset,
    isDelisting: false,
    isMonitoringOrCaution: false,
    severity: "CLEAN",
    sources: [],
    reasonUz: null
  };
}

export function getExchangeCautionSummary(): ExchangeCautionSummary {
  const reg = testOverrideRegistry ?? cachedRegistry;
  if (!reg) {
    return {
      lastRefreshedAt: null,
      binanceMonitoringCount: 0,
      binanceDelistingCount: 0,
      upbitCautionCount: 0,
      sampleDelistings: [],
      sampleMonitoring: [],
      sampleUpbitCautions: []
    };
  }
  return {
    lastRefreshedAt: reg.refreshedAt,
    binanceMonitoringCount: reg.binanceMonitoring.size,
    binanceDelistingCount: reg.binanceDelistings.size,
    upbitCautionCount: reg.upbitCautions.size,
    sampleDelistings: Array.from(reg.binanceDelistings.keys()).slice(0, 15),
    sampleMonitoring: Array.from(reg.binanceMonitoring).slice(0, 20),
    sampleUpbitCautions: Array.from(reg.upbitCautions).slice(0, 15)
  };
}

export function setExchangeCautionForTest(
  override: {
    binanceMonitoring?: string[];
    binanceDelistings?: Record<string, string>;
    upbitCautions?: string[];
  } | null
): void {
  if (!override) {
    testOverrideRegistry = null;
    return;
  }
  testOverrideRegistry = {
    binanceMonitoring: new Set((override.binanceMonitoring ?? []).map((s) => s.toUpperCase())),
    binanceDelistings: new Map(
      Object.entries(override.binanceDelistings ?? {}).map(([k, v]) => [k.toUpperCase(), v])
    ),
    upbitCautions: new Set((override.upbitCautions ?? []).map((s) => s.toUpperCase())),
    refreshedAt: new Date().toISOString(),
    ts: Date.now()
  };
}
