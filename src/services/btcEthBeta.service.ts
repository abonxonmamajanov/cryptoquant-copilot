import { fetchMexcKlines, MexcKline, MexcTicker24h } from "./mexcClient.service";
import { calcAdx14 } from "../agents/technician.agent";
import type { TrendRegime } from "../agents/macroFlow.agent";

// =============================================================================
// STAGE 9.2 — DUAL BTC & ETH LEADER ENGINE + AUTOMATIC BETA-COIN CORRELATION
// Tracks BOTH BTC and ETH across 1H / 4H / 1D timeframes and automatically
// identifies related ecosystem & dynamically correlated beta altcoins so all
// 5 Agents evaluate them immediately when BTC or ETH moves strongly.
// =============================================================================

export type LeaderGroup = "BTC_LEADER" | "ETH_LEADER" | "BTC_BETA" | "ETH_BETA" | "GENERAL_ALT";
export type LeaderImpulseType =
  | "DUAL_UP"
  | "DUAL_DOWN"
  | "BTC_UP"
  | "BTC_DOWN"
  | "ETH_UP"
  | "ETH_DOWN"
  | "NONE";

export const ETH_ECOSYSTEM_SYMBOLS = new Set<string>([
  "ARBUSDT", "OPUSDT", "STRKUSDT", "ENAUSDT", "LDOUSDT", "PEPEUSDT",
  "AAVEUSDT", "UNIUSDT", "ENSUSDT", "PENDLEUSDT", "EIGENUSDT", "ETHFIUSDT",
  "LINKUSDT", "CRVUSDT", "ETCUSDT", "SHIBUSDT", "MKRUSDT", "SNXUSDT",
  "COMPUSDT", "SSVUSDT", "RPLUSDT", "METISUSDT", "MANTAUSDT", "ZKUSDT",
  "BLURUSDT", "FXSUSDT", "IMXUSDT", "LRCUSDT", "SUSHIUSDT", "1INCHUSDT"
]);

export const BTC_ECOSYSTEM_SYMBOLS = new Set<string>([
  "STXUSDT", "ORDIUSDT", "RUNEUSDT", "BCHUSDT", "LTCUSDT", "SATSUSDT",
  "1000SATSUSDT", "BSVUSDT", "CKBUSDT", "RIFUSDT", "COREUSDT", "MERLUSDT",
  "BBUSDT", "ICPUSDT", "DOGEUSDT"
]);

export interface LeaderAssetSnapshot {
  symbol: "BTCUSDT" | "ETHUSDT";
  lastPrice: number;
  change1hPct: number;
  change4hPct: number;
  trend1h: TrendRegime;
  trend4h: TrendRegime;
  above1hEma50: boolean;
  below1hEma50: boolean;
  above4hEma50: boolean;
  below4hEma50: boolean;
  adx1h: number;
  adx4h: number;
  above1dEma50: boolean;
  below1dEma50: boolean;
  d1DistFromEma50Pct: number;
  impulseDir1h: TrendRegime;
  recentReturns15m: number[];
  recentReturns4h?: number[];
}

export interface DualLeaderState {
  fetchedAt: string;
  btc: LeaderAssetSnapshot;
  eth: LeaderAssetSnapshot;
  activeLeaderImpulse: LeaderImpulseType;
  dual1dRegime: "BULLISH" | "BEARISH" | "MIXED";
  dual1dMinDistPct: number;
  summaryUz: string;
}

export interface CoinLeaderAffinity {
  symbol: string;
  group: LeaderGroup;
  primaryLeader: "BTC" | "ETH";
  corrBtc: number | null;
  corrEth: number | null;
  isEcosystemStatic: boolean;
  isDynamicCorrelated: boolean;
  badgeUz: string;
}

const LEADER_CACHE_TTL_MS = 90_000;
const LEADER_IMPULSE_1H_THRESHOLD_PCT = 0.8;
const DYNAMIC_CORR_THRESHOLD = 0.65;

let cachedDualLeader: { state: DualLeaderState; ts: number } | null = null;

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

function classifyTf(klines: MexcKline[]): {
  regime: TrendRegime;
  aboveEma50: boolean;
  belowEma50: boolean;
  adx14: number;
  distFromEma50Pct: number;
  lastClose: number;
  lastBarChangePct: number;
} {
  if (klines.length < 10) {
    return {
      regime: "NEUTRAL",
      aboveEma50: true,
      belowEma50: false,
      adx14: 20,
      distFromEma50Pct: 0,
      lastClose: 0,
      lastBarChangePct: 0
    };
  }
  const closed = klines.slice(0, klines.length - 1);
  const closes = closed.map((k) => k.close);
  const ema9 = calcEmaSeries(closes, 9);
  const ema21 = calcEmaSeries(closes, 21);
  const ema50 = calcEmaSeries(closes, 50);
  const i = closes.length - 1;
  const last = closes[i];
  const e9 = ema9[i];
  const e21 = ema21[i];
  const e50 = ema50[i];
  const aboveEma50 = closes.length >= 50 ? last > e50 && e21 >= e50 * 0.995 : true;
  const belowEma50 = closes.length >= 50 ? last < e50 && e21 <= e50 * 1.005 : false;
  const distFromEma50Pct = e50 > 0 ? Number((Math.abs((last - e50) / e50) * 100).toFixed(2)) : 0;
  const adx14 = calcAdx14(closed);
  const lastBar = closed[i];
  const lastBarChangePct =
    lastBar && lastBar.open > 0
      ? Number((((lastBar.close - lastBar.open) / lastBar.open) * 100).toFixed(2))
      : 0;

  let regime: TrendRegime = "NEUTRAL";
  if (e9 > e21 * 1.001 && last >= e9 * 0.998) regime = "BULLISH";
  else if (e9 < e21 * 0.999 && last <= e9 * 1.002) regime = "BEARISH";

  return { regime, aboveEma50, belowEma50, adx14, distFromEma50Pct, lastClose: last, lastBarChangePct };
}

function extractReturns(klines: MexcKline[], maxCount = 32): number[] {
  const closed = klines.length > 2 ? klines.slice(0, klines.length - 1) : klines;
  const slice = closed.slice(-Math.min(closed.length, maxCount + 1));
  const out: number[] = [];
  for (let i = 1; i < slice.length; i++) {
    const prev = slice[i - 1].close;
    if (prev > 0) out.push((slice[i].close - prev) / prev);
  }
  return out;
}

export function calcPearsonCorrelation(seriesA: number[], seriesB: number[]): number | null {
  const n = Math.min(seriesA.length, seriesB.length);
  if (n < 12) return null;
  const a = seriesA.slice(seriesA.length - n);
  const b = seriesB.slice(seriesB.length - n);
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const mA = sumA / n;
  const mB = sumB / n;
  let num = 0;
  let dA = 0;
  let dB = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - mA;
    const y = b[i] - mB;
    num += x * y;
    dA += x * x;
    dB += y * y;
  }
  const den = Math.sqrt(dA * dB);
  if (den <= 1e-12) return 0;
  return Number((num / den).toFixed(2));
}

async function fetchLeaderAsset(symbol: "BTCUSDT" | "ETHUSDT"): Promise<LeaderAssetSnapshot> {
  const [k15m, k1h, k4h, k1d] = await Promise.all([
    fetchMexcKlines(symbol, "15m", 40).catch(() => [] as MexcKline[]),
    fetchMexcKlines(symbol, "1h", 120).catch(() => [] as MexcKline[]),
    fetchMexcKlines(symbol, "4h", 120).catch(() => [] as MexcKline[]),
    fetchMexcKlines(symbol, "1d", 100).catch(() => [] as MexcKline[])
  ]);

  const t1h = classifyTf(k1h);
  const t4h = classifyTf(k4h);

  let change1hPct = t1h.lastBarChangePct;
  let lastPrice = t1h.lastClose;
  if (k15m.length >= 6) {
    const closed15 = k15m.slice(0, k15m.length - 1);
    const latest = closed15[closed15.length - 1];
    const prev4 = closed15[Math.max(0, closed15.length - 5)];
    if (latest && prev4 && prev4.close > 0) {
      lastPrice = latest.close;
      change1hPct = Number((((latest.close - prev4.close) / prev4.close) * 100).toFixed(2));
    }
  }

  let above1dEma50 = false;
  let below1dEma50 = false;
  let d1DistFromEma50Pct = 0;
  if (k1d.length >= 52) {
    const closed1d = k1d.slice(0, k1d.length - 1);
    const closes1d = closed1d.map((k) => k.close);
    const ema50s = calcEmaSeries(closes1d, 50);
    const last1d = closes1d[closes1d.length - 1];
    const e50 = ema50s[ema50s.length - 1];
    if (e50 > 0) {
      above1dEma50 = last1d > e50;
      below1dEma50 = last1d < e50;
      d1DistFromEma50Pct = Number((Math.abs((last1d - e50) / e50) * 100).toFixed(2));
    }
  }

  let impulseDir1h: TrendRegime = "NEUTRAL";
  if (change1hPct >= LEADER_IMPULSE_1H_THRESHOLD_PCT && t1h.regime === "BULLISH") {
    impulseDir1h = "BULLISH";
  } else if (change1hPct <= -LEADER_IMPULSE_1H_THRESHOLD_PCT && t1h.regime === "BEARISH") {
    impulseDir1h = "BEARISH";
  }

  return {
    symbol,
    lastPrice,
    change1hPct,
    change4hPct: t4h.lastBarChangePct,
    trend1h: t1h.regime,
    trend4h: t4h.regime,
    above1hEma50: t1h.aboveEma50,
    below1hEma50: t1h.belowEma50,
    above4hEma50: t4h.aboveEma50,
    below4hEma50: t4h.belowEma50,
    adx1h: t1h.adx14,
    adx4h: t4h.adx14,
    above1dEma50,
    below1dEma50,
    d1DistFromEma50Pct,
    impulseDir1h,
    recentReturns15m: extractReturns(k15m, 32),
    recentReturns4h: extractReturns(k4h, 32)
  };
}

export async function getDualLeaderState(forceRefresh = false): Promise<DualLeaderState> {
  if (!forceRefresh && cachedDualLeader && Date.now() - cachedDualLeader.ts < LEADER_CACHE_TTL_MS) {
    return cachedDualLeader.state;
  }

  const [btc, eth] = await Promise.all([
    fetchLeaderAsset("BTCUSDT"),
    fetchLeaderAsset("ETHUSDT")
  ]);

  let activeLeaderImpulse: LeaderImpulseType = "NONE";
  if (btc.impulseDir1h === "BULLISH" && eth.impulseDir1h === "BULLISH") activeLeaderImpulse = "DUAL_UP";
  else if (btc.impulseDir1h === "BEARISH" && eth.impulseDir1h === "BEARISH") activeLeaderImpulse = "DUAL_DOWN";
  else if (eth.impulseDir1h === "BULLISH") activeLeaderImpulse = "ETH_UP";
  else if (eth.impulseDir1h === "BEARISH") activeLeaderImpulse = "ETH_DOWN";
  else if (btc.impulseDir1h === "BULLISH") activeLeaderImpulse = "BTC_UP";
  else if (btc.impulseDir1h === "BEARISH") activeLeaderImpulse = "BTC_DOWN";

  const dual1dMinDistPct = Number(Math.min(btc.d1DistFromEma50Pct, eth.d1DistFromEma50Pct).toFixed(2));
  let dual1dRegime: "BULLISH" | "BEARISH" | "MIXED" = "MIXED";
  if (btc.above1dEma50 && eth.above1dEma50 && dual1dMinDistPct >= 2.0) {
    dual1dRegime = "BULLISH";
  } else if (btc.below1dEma50 && eth.below1dEma50 && dual1dMinDistPct >= 2.0) {
    dual1dRegime = "BEARISH";
  }

  const summaryUz =
    dual1dRegime === "BULLISH"
      ? `✅ BTC+ETH 1D > EMA50 (ajralish ${dual1dMinDistPct}%) | 1s: BTC ${btc.change1hPct >= 0 ? "+" : ""}${btc.change1hPct}%, ETH ${eth.change1hPct >= 0 ? "+" : ""}${eth.change1hPct}%`
      : dual1dRegime === "BEARISH"
        ? `🔴 BTC+ETH 1D < EMA50 (ajralish ${dual1dMinDistPct}%) | 1s: BTC ${btc.change1hPct >= 0 ? "+" : ""}${btc.change1hPct}%, ETH ${eth.change1hPct >= 0 ? "+" : ""}${eth.change1hPct}%`
        : `⚖️ BTC/ETH 1D aralash zona (ajralish ${dual1dMinDistPct}%) | 1s: BTC ${btc.change1hPct >= 0 ? "+" : ""}${btc.change1hPct}%, ETH ${eth.change1hPct >= 0 ? "+" : ""}${eth.change1hPct}%`;

  const state: DualLeaderState = {
    fetchedAt: new Date().toISOString(),
    btc,
    eth,
    activeLeaderImpulse,
    dual1dRegime,
    dual1dMinDistPct,
    summaryUz
  };
  cachedDualLeader = { state, ts: Date.now() };
  return state;
}

export function getLatestDualLeaderState(): DualLeaderState | null {
  return cachedDualLeader?.state ?? null;
}

export function setDualLeaderStateForTest(state: DualLeaderState | null): void {
  cachedDualLeader = state ? { state, ts: Date.now() } : null;
}

export function classifyCoinLeaderAffinity(
  rawSymbol: string,
  coinKlines?: MexcKline[] | null,
  dualLeader?: DualLeaderState | null,
  timeframe: "15m" | "4h" = "15m"
): CoinLeaderAffinity {
  const symbol = rawSymbol.toUpperCase().trim();
  if (symbol === "BTCUSDT") {
    return {
      symbol,
      group: "BTC_LEADER",
      primaryLeader: "BTC",
      corrBtc: 1,
      corrEth: null,
      isEcosystemStatic: true,
      isDynamicCorrelated: true,
      badgeUz: "₿ BTC Asosiy Etalon"
    };
  }
  if (symbol === "ETHUSDT") {
    return {
      symbol,
      group: "ETH_LEADER",
      primaryLeader: "ETH",
      corrBtc: null,
      corrEth: 1,
      isEcosystemStatic: true,
      isDynamicCorrelated: true,
      badgeUz: "⚡ ETH Asosiy Etalon"
    };
  }

  const isEthStatic = ETH_ECOSYSTEM_SYMBOLS.has(symbol);
  const isBtcStatic = BTC_ECOSYSTEM_SYMBOLS.has(symbol);

  let corrBtc: number | null = null;
  let corrEth: number | null = null;
  if (coinKlines && coinKlines.length >= 16 && dualLeader) {
    const coinRets = extractReturns(coinKlines, 32);
    const btcRets =
      timeframe === "4h"
        ? (dualLeader.btc.recentReturns4h ?? [])
        : dualLeader.btc.recentReturns15m;
    const ethRets =
      timeframe === "4h"
        ? (dualLeader.eth.recentReturns4h ?? [])
        : dualLeader.eth.recentReturns15m;
    if (btcRets.length >= 12) {
      corrBtc = calcPearsonCorrelation(coinRets, btcRets);
    }
    if (ethRets.length >= 12) {
      corrEth = calcPearsonCorrelation(coinRets, ethRets);
    }
  }

  const maxCorr = Math.max(corrBtc ?? -1, corrEth ?? -1);
  const isDynamicCorrelated = maxCorr >= DYNAMIC_CORR_THRESHOLD;

  if (isEthStatic) {
    return {
      symbol,
      group: "ETH_BETA",
      primaryLeader: "ETH",
      corrBtc,
      corrEth,
      isEcosystemStatic: true,
      isDynamicCorrelated,
      badgeUz: corrEth !== null ? `⚡ ETH-Beta (r=${corrEth})` : "⚡ ETH-Ekotizim"
    };
  }
  if (isBtcStatic) {
    return {
      symbol,
      group: "BTC_BETA",
      primaryLeader: "BTC",
      corrBtc,
      corrEth,
      isEcosystemStatic: true,
      isDynamicCorrelated,
      badgeUz: corrBtc !== null ? `₿ BTC-Beta (r=${corrBtc})` : "₿ BTC-Ekotizim"
    };
  }

  // Dynamic correlation auto-discovery: coins not in static list still link to BTC or ETH!
  if (corrEth !== null && corrEth >= DYNAMIC_CORR_THRESHOLD && (corrBtc === null || corrEth >= corrBtc + 0.04)) {
    return {
      symbol,
      group: "ETH_BETA",
      primaryLeader: "ETH",
      corrBtc,
      corrEth,
      isEcosystemStatic: false,
      isDynamicCorrelated: true,
      badgeUz: `⚡ ETH Dinamik Beta (r=${corrEth})`
    };
  }
  if (corrBtc !== null && corrBtc >= DYNAMIC_CORR_THRESHOLD) {
    return {
      symbol,
      group: "BTC_BETA",
      primaryLeader: "BTC",
      corrBtc,
      corrEth,
      isEcosystemStatic: false,
      isDynamicCorrelated: true,
      badgeUz: `₿ BTC Dinamik Beta (r=${corrBtc})`
    };
  }

  return {
    symbol,
    group: "GENERAL_ALT",
    primaryLeader: "BTC",
    corrBtc,
    corrEth,
    isEcosystemStatic: false,
    isDynamicCorrelated: false,
    badgeUz: "🌐 Altkoin"
  };
}

/**
 * Selects related BTC/ETH beta symbols from a ticker list whenever BTC or ETH moves,
 * prioritizing static ecosystem coins + highest-volume active movers.
 */
export function selectEcosystemPrioritySymbols(
  tickers: MexcTicker24h[],
  leader: "BTC" | "ETH" | "BOTH",
  maxCount = 24
): string[] {
  const targetSet =
    leader === "ETH"
      ? ETH_ECOSYSTEM_SYMBOLS
      : leader === "BTC"
        ? BTC_ECOSYSTEM_SYMBOLS
        : new Set([...ETH_ECOSYSTEM_SYMBOLS, ...BTC_ECOSYSTEM_SYMBOLS]);

  return tickers
    .filter((t) => targetSet.has(t.symbol) && t.quoteVolume >= 80_000)
    .sort((a, b) => b.quoteVolume - a.quoteVolume)
    .slice(0, maxCount)
    .map((t) => t.symbol);
}
