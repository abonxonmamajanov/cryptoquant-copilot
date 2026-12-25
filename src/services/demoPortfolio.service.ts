import fs from "fs";
import path from "path";
import { EvaluatedSignalRecord } from "./pipeline.service";
import { PRECISION_80_CONFIG, PRECISION_BREAKOUT_CONFIG, TradeMode } from "../agents/technician.agent";
import type { SignalStrategyType } from "../agents/criticRisk.agent";
import { SPOT_1D_CONFIG } from "../config/spot1d.config";
import { MA200_RETEST_CONFIG } from "../config/ma200Retest.config";
import type { Spot1dCandidate } from "./spot1d.service";
import type { RwaStockAnalysisItem } from "./rwaStocks.service";
import {
  getOptionalPrismaClient,
  loadKvStateFromDb,
  persistDualState,
  registerDbHydrator
} from "./persistence.service";

export type DemoTradeStatus =
  | "OPEN"
  | "TP_HIT"
  | "SL_HIT"
  | "BREAKEVEN_EXIT"
  | "EXPIRED"
  | "MANUAL_CLOSE";

export type DemoTradeSource = "AUTO" | "MANUAL";

export interface DemoTradeItem {
  id: string;
  symbol: string;
  direction: "LONG" | "SHORT";
  exchange: "MEXC";
  source: DemoTradeSource;
  tradeMode: TradeMode;
  strategyType?: SignalStrategyType;
  entryPrice: number;
  takeProfitPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  stopLossPrice: number;
  initialStopLossPrice?: number;
  tp1Hit: boolean;
  tp2Hit?: boolean;
  breakevenActive: boolean;
  trailingStep2Active?: boolean;
  convictionMultiplier?: 0.5 | 1.0 | 1.5;
  entryRsi: number;
  entryBtc1hPct: number;
  entrySpreadPct: number;
  slPostMortemReason: string | null;
  riskRewardRatio: number;
  confidenceScore: number;
  positionSizeUsd: number;
  status: DemoTradeStatus;
  exitPrice: number | null;
  pnlUsd: number | null;
  pnlPercent: number | null;
  openedAt: string;
  closedAt: string | null;
}

export interface ModeStats {
  total: number;
  wins: number;
  winRatePct: number;
}

export interface DemoPortfolioState {
  name: string;
  initialBalanceUsd: number;
  currentBalanceUsd: number;
  peakBalanceUsd: number;
  maxDrawdownPct: number;
  openTrades: DemoTradeItem[];
  closedTrades: DemoTradeItem[];
  updatedAt: string;
}

export interface DemoPortfolioSummary {
  name: string;
  initialBalanceUsd: number;
  currentBalanceUsd: number;
  totalPnlUsd: number;
  totalPnlPct: number;
  openTradesCount: number;
  closedTradesCount: number;
  winningTrades: number;
  losingTrades: number;
  winRatePct: number;
  profitFactor: number;
  maxDrawdownPct: number;
  intradayStats: ModeStats;
  swingStats: ModeStats;
  slPostMortemBreakdown: Record<string, number>;
  openTrades: DemoTradeItem[];
  recentClosedTrades: DemoTradeItem[];
  updatedAt: string;
}

export interface ManualTradeActionResult {
  ok: boolean;
  trade?: DemoTradeItem;
  error?: string;
}

const DATA_DIR = path.join(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "demo_portfolio.json");
const MAX_OPEN_TRADES = 5;
const POSITION_ALLOCATION_PCT = 0.1; // 10% base allocation per trade (scaled by 0.5x / 1.0x / 1.5x conviction)
const DEMO_TP1_WEIGHT = 0.6;
const DEMO_TP2_WEIGHT = 0.4;
const MAX_HOLD_INTRADAY_MS = 24 * 60 * 60 * 1000; // 24h expiry for intraday
const MAX_HOLD_SWING_MS = 72 * 60 * 60 * 1000; // 72h expiry for swing
const MAX_HOLD_SPOT_1D_MS = SPOT_1D_CONFIG.maxHoldDays * 24 * 60 * 60 * 1000; // 21d expiry for 1D Spot Pro
const MAX_HOLD_MA200_MS = MA200_RETEST_CONFIG.maxHoldHours * 60 * 60 * 1000; // 240h (10d) expiry for 4H MA200 Retest

function roundDemoPrice(price: number): number {
  if (!Number.isFinite(price) || price === 0) return 0;
  const abs = Math.abs(price);
  if (abs >= 100) return Number(price.toFixed(2));
  if (abs >= 1) return Number(price.toFixed(4));
  if (abs >= 0.01) return Number(price.toFixed(5));
  if (abs >= 0.0001) return Number(price.toFixed(7));
  if (abs >= 0.000001) return Number(price.toFixed(9));
  return Number(price.toPrecision(5));
}

function demoDirPctDiff(direction: "LONG" | "SHORT", entry: number, target: number): number {
  if (!Number.isFinite(entry) || entry <= 0) return 0;
  return direction === "SHORT"
    ? ((entry - target) / entry) * 100
    : ((target - entry) / entry) * 100;
}

function syncSignalToPostgresNonBlocking(
  trade: DemoTradeItem,
  status: "APPROVED" | "TP_HIT" | "SL_HIT" | "EXPIRED"
): void {
  try {
    const prisma = getOptionalPrismaClient();
    if (!prisma?.signal) return;
    prisma.signal
      .create({
        data: {
          symbol: trade.symbol,
          exchange: trade.exchange,
          direction: trade.direction === "SHORT" ? "SHORT" : "LONG",
          status,
          entryPrice: trade.entryPrice,
          takeProfitPrice: trade.takeProfitPrice,
          stopLossPrice: trade.stopLossPrice,
          riskRewardRatio: trade.riskRewardRatio,
          confidenceScore: trade.confidenceScore,
          rejectReason: trade.slPostMortemReason
        }
      })
      .catch(() => {
        // Non-blocking: never crash trading if DB is unreachable
      });
  } catch {
    // Non-fatal
  }
}

function createDefaultState(): DemoPortfolioState {
  return {
    name: "CryptoQuant-Copilot Demo Portfel",
    initialBalanceUsd: 1000,
    currentBalanceUsd: 1000,
    peakBalanceUsd: 1000,
    maxDrawdownPct: 0,
    openTrades: [],
    closedTrades: [],
    updatedAt: new Date().toISOString()
  };
}

let portfolioState: DemoPortfolioState = loadStateFromDisk();

function normalizeLoadedTrade(t: Partial<DemoTradeItem>): DemoTradeItem {
  const entry = Number(t.entryPrice ?? 0);
  const tp = Number(t.takeProfitPrice ?? entry);
  const sl = Number(t.stopLossPrice ?? entry);
  const direction: "LONG" | "SHORT" = t.direction === "SHORT" ? "SHORT" : "LONG";
  const conv = t.convictionMultiplier === 0.5 || t.convictionMultiplier === 1.5 ? t.convictionMultiplier : 1.0;
  return {
    id: String(t.id ?? `demo_${Date.now()}`),
    symbol: String(t.symbol ?? ""),
    direction,
    exchange: "MEXC",
    source: t.source === "MANUAL" ? "MANUAL" : "AUTO",
    tradeMode: t.tradeMode === "SWING" ? "SWING" : "INTRADAY",
    strategyType: t.strategyType,
    entryPrice: entry,
    takeProfitPrice: tp,
    tp1Price: Number(t.tp1Price ?? entry + (tp - entry) * 0.6),
    tp2Price: Number(t.tp2Price ?? tp),
    tp3Price: Number(t.tp3Price ?? entry + (tp - entry) * 1.35),
    stopLossPrice: sl,
    initialStopLossPrice: Number(t.initialStopLossPrice ?? sl),
    tp1Hit: Boolean(t.tp1Hit),
    tp2Hit: Boolean(t.tp2Hit),
    breakevenActive: Boolean(t.breakevenActive),
    trailingStep2Active: Boolean(t.trailingStep2Active),
    convictionMultiplier: conv,
    entryRsi: Number(t.entryRsi ?? 50),
    entryBtc1hPct: Number(t.entryBtc1hPct ?? 0),
    entrySpreadPct: Number(t.entrySpreadPct ?? 0),
    slPostMortemReason: t.slPostMortemReason ?? null,
    riskRewardRatio: Number(t.riskRewardRatio ?? 2),
    confidenceScore: Number(t.confidenceScore ?? 60),
    positionSizeUsd: Number(t.positionSizeUsd ?? 100),
    status: (t.status as DemoTradeStatus) ?? "OPEN",
    exitPrice: t.exitPrice ?? null,
    pnlUsd: t.pnlUsd ?? null,
    pnlPercent: t.pnlPercent ?? null,
    openedAt: String(t.openedAt ?? new Date().toISOString()),
    closedAt: t.closedAt ?? null
  };
}

function loadStateFromDisk(): DemoPortfolioState {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, "utf-8");
      const parsed = JSON.parse(raw) as DemoPortfolioState;
      if (parsed && typeof parsed.currentBalanceUsd === "number") {
        parsed.openTrades = (parsed.openTrades || []).map(normalizeLoadedTrade);
        parsed.closedTrades = (parsed.closedTrades || []).map(normalizeLoadedTrade);
        return parsed;
      }
    }
  } catch {
    // Fallback to clean state
  }
  return createDefaultState();
}

function persistState(): void {
  portfolioState.updatedAt = new Date().toISOString();
  persistDualState("demo_portfolio", "demo_portfolio.json", portfolioState);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<DemoPortfolioState>("demo_portfolio");
  if (remote && typeof remote.currentBalanceUsd === "number") {
    remote.openTrades = (remote.openTrades || []).map(normalizeLoadedTrade);
    remote.closedTrades = (remote.closedTrades || []).map(normalizeLoadedTrade);
    portfolioState = remote;
  }
});

function classifySlPostMortem(trade: DemoTradeItem): string {
  if (trade.direction === "SHORT" && trade.entryRsi < 40) return "RSI pastdan sotilgan edi";
  if (trade.entryRsi > 70) return "RSI yuqori edi";
  if (trade.entrySpreadPct > 0.25) return "Spread keng edi";
  if (trade.direction === "LONG" && trade.entryBtc1hPct < -0.5) return "BTC bosimi";
  if (trade.direction === "SHORT" && trade.entryBtc1hPct > 0.5) return "BTC short squeeze";
  return "Bozor volatilligi / soxta impuls";
}

function buildDemoTradeItem(
  record: EvaluatedSignalRecord,
  positionSizeUsd: number,
  source: DemoTradeSource
): DemoTradeItem {
  const direction: "LONG" | "SHORT" =
    record.technician.direction === "SHORT" || record.criticRisk.direction === "SHORT"
      ? "SHORT"
      : "LONG";
  const entry = record.technician.entryPrice;
  const tp2 = record.technician.tp2Price ?? record.technician.takeProfitPrice;
  const risk = Math.max(Math.abs(entry - record.technician.stopLossPrice), entry * 0.008);
  const tradeMode: TradeMode =
    record.criticRisk.tradeMode ?? record.technician.tradeMode ?? "INTRADAY";
  const signDir = direction === "SHORT" ? -1 : 1;
  const tp1 =
    record.technician.tp1Price ??
    roundDemoPrice(entry + signDir * risk * (tradeMode === "SWING" ? 2.0 : 1.8));
  const tp3 =
    record.technician.tp3Price ??
    roundDemoPrice(entry + signDir * risk * (tradeMode === "SWING" ? 4.6 : 4.0));
  const convictionMultiplier = record.criticRisk.suggestedSizeMultiplier ?? 1.0;
  const strategyType: SignalStrategyType | undefined =
    record.criticRisk.strategyType ??
    (record.technician.isMeanRevTrend || record.technician.setupType === "MEAN_REV_TREND"
      ? "MEAN_REV_TREND"
      : record.technician.isCleanBreakout || record.technician.setupType === "CLEAN_BREAKOUT"
        ? "CLEAN_BREAKOUT"
        : undefined);

  return {
    id: `demo_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    symbol: record.scout.symbol,
    direction,
    exchange: "MEXC",
    source,
    tradeMode,
    strategyType,
    entryPrice: entry,
    takeProfitPrice: tp2,
    tp1Price: tp1,
    tp2Price: tp2,
    tp3Price: tp3,
    stopLossPrice: record.technician.stopLossPrice,
    initialStopLossPrice: record.technician.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    breakevenActive: false,
    trailingStep2Active: false,
    convictionMultiplier,
    entryRsi: record.technician.rsi14,
    entryBtc1hPct: record.macroFlow.btcChange1hPct,
    entrySpreadPct: record.macroFlow.spreadPct,
    slPostMortemReason: null,
    riskRewardRatio: record.technician.riskRewardRatio,
    confidenceScore: record.criticRisk.confidenceScore,
    positionSizeUsd,
    status: "OPEN",
    exitPrice: null,
    pnlUsd: null,
    pnlPercent: null,
    openedAt: new Date().toISOString(),
    closedAt: null
  };
}

function applyClosedTradePnl(
  trade: DemoTradeItem,
  exitPrice: number,
  status: DemoTradeStatus,
  now = Date.now()
): void {
  // Stage 9.0/9.1/9.2 MEAN_REV_TREND (70/30), CLEAN_BREAKOUT (65/35), SPOT_1D (70/30), MA200_RETEST (60/25/15) partial exit math:
  const isMeanRev = trade.strategyType === "MEAN_REV_TREND";
  const isCleanBreakout = trade.strategyType === "CLEAN_BREAKOUT";
  const isSpot1d = trade.strategyType === "SPOT_1D";
  const isMa200 = trade.strategyType === "MA200_RETEST";
  const tp1W = isMa200
    ? MA200_RETEST_CONFIG.tp1Weight
    : isSpot1d
      ? SPOT_1D_CONFIG.tp1Weight
      : isMeanRev
        ? PRECISION_80_CONFIG.tp1Weight
        : isCleanBreakout
          ? PRECISION_BREAKOUT_CONFIG.tp1Weight
          : DEMO_TP1_WEIGHT;
  const tp2W = isMa200
    ? MA200_RETEST_CONFIG.tp2Weight
    : isSpot1d
      ? SPOT_1D_CONFIG.tp2Weight
      : isMeanRev
        ? PRECISION_80_CONFIG.tp2Weight
        : isCleanBreakout
          ? PRECISION_BREAKOUT_CONFIG.tp2Weight
          : DEMO_TP2_WEIGHT;
  const tp3W = isMa200 ? MA200_RETEST_CONFIG.tp3Weight : 0;
  let pnlPercent: number;
  if (isMa200 && trade.tp2Hit) {
    const tp1Pct = demoDirPctDiff(trade.direction, trade.entryPrice, trade.tp1Price);
    const tp2Pct = demoDirPctDiff(trade.direction, trade.entryPrice, trade.tp2Price);
    const remPct = demoDirPctDiff(trade.direction, trade.entryPrice, exitPrice);
    pnlPercent = Number((tp1W * tp1Pct + tp2W * tp2Pct + tp3W * remPct).toFixed(2));
  } else if (trade.tp1Hit) {
    const tp1Pct = demoDirPctDiff(trade.direction, trade.entryPrice, trade.tp1Price);
    const remPct = demoDirPctDiff(trade.direction, trade.entryPrice, exitPrice);
    const remW = isMa200 ? tp2W + tp3W : tp2W;
    pnlPercent = Number((tp1W * tp1Pct + remW * remPct).toFixed(2));
  } else {
    pnlPercent = Number(demoDirPctDiff(trade.direction, trade.entryPrice, exitPrice).toFixed(2));
  }
  const pnlUsd = Number(((trade.positionSizeUsd * pnlPercent) / 100).toFixed(2));

  trade.status = status;
  trade.exitPrice = exitPrice;
  trade.pnlPercent = pnlPercent;
  trade.pnlUsd = pnlUsd;
  trade.closedAt = new Date(now).toISOString();

  portfolioState.currentBalanceUsd = Number((portfolioState.currentBalanceUsd + pnlUsd).toFixed(2));
  if (portfolioState.currentBalanceUsd > portfolioState.peakBalanceUsd) {
    portfolioState.peakBalanceUsd = portfolioState.currentBalanceUsd;
  }
  const dd =
    portfolioState.peakBalanceUsd > 0
      ? ((portfolioState.peakBalanceUsd - portfolioState.currentBalanceUsd) /
          portfolioState.peakBalanceUsd) *
        100
      : 0;
  if (dd > portfolioState.maxDrawdownPct) {
    portfolioState.maxDrawdownPct = Number(dd.toFixed(2));
  }

  portfolioState.closedTrades.unshift(trade);
}

export function openDemoTradeFromSignal(record: EvaluatedSignalRecord): DemoTradeItem | null {
  if (record.criticRisk.verdict !== "APPROVE") return null;

  const alreadyOpen = portfolioState.openTrades.some((t) => t.symbol === record.scout.symbol);
  if (alreadyOpen) return null;
  if (portfolioState.openTrades.length >= MAX_OPEN_TRADES) return null;

  const convictionMult = record.criticRisk.suggestedSizeMultiplier ?? 1.0;
  const rawSize = portfolioState.currentBalanceUsd * POSITION_ALLOCATION_PCT * convictionMult;
  const positionSizeUsd = Number(
    Math.max(25, Math.min(portfolioState.currentBalanceUsd * 0.25, rawSize)).toFixed(2)
  );

  const trade = buildDemoTradeItem(record, positionSizeUsd, "AUTO");
  portfolioState.openTrades.push(trade);
  persistState();
  syncSignalToPostgresNonBlocking(trade, "APPROVED");
  return trade;
}

export function openManualDemoTrade(
  record: EvaluatedSignalRecord,
  customSizeUsd?: number
): ManualTradeActionResult {
  const symbol = record.scout.symbol.toUpperCase().trim();
  const alreadyOpen = portfolioState.openTrades.some((t) => t.symbol === symbol);
  if (alreadyOpen) {
    return {
      ok: false,
      error: "Bu koin allaqachon ochiq pozitsiyada bor"
    };
  }

  if (portfolioState.currentBalanceUsd < 10) {
    return {
      ok: false,
      error: `Demo balans yetarli emas ($${portfolioState.currentBalanceUsd.toFixed(2)} < $10)`
    };
  }

  let positionSizeUsd: number;
  if (customSizeUsd !== undefined && customSizeUsd !== null) {
    const parsed = Number(customSizeUsd);
    if (!Number.isFinite(parsed) || parsed < 10 || parsed > portfolioState.currentBalanceUsd) {
      return {
        ok: false,
        error: `Pozitsiya hajmi $10 dan $${portfolioState.currentBalanceUsd.toFixed(2)} gacha bo'lishi kerak`
      };
    }
    positionSizeUsd = Number(parsed.toFixed(2));
  } else {
    // Stage 6.1/6.2 Star-Rating Conviction Sizing default (3★=$50, 4★=$100, 5★=$150)
    const convictionMult = record.criticRisk.suggestedSizeMultiplier ?? 1.0;
    positionSizeUsd = Number(
      Math.max(10, Math.min(portfolioState.currentBalanceUsd, 100 * convictionMult)).toFixed(2)
    );
  }

  const trade = buildDemoTradeItem(record, positionSizeUsd, "MANUAL");
  portfolioState.openTrades.push(trade);
  persistState();
  syncSignalToPostgresNonBlocking(trade, "APPROVED");
  return { ok: true, trade };
}

export function openManualSpot1dDemoTrade(
  candidate: Spot1dCandidate,
  customSizeUsd = 100
): ManualTradeActionResult {
  const symbol = candidate.symbol.toUpperCase().trim();
  if (portfolioState.openTrades.some((t) => t.symbol === symbol)) {
    return { ok: false, error: "Bu koin allaqachon ochiq pozitsiyada bor" };
  }
  if (portfolioState.currentBalanceUsd < 10) {
    return {
      ok: false,
      error: `Demo balans yetarli emas ($${portfolioState.currentBalanceUsd.toFixed(2)} < $10)`
    };
  }
  const parsed = Number(customSizeUsd);
  if (!Number.isFinite(parsed) || parsed < 10 || parsed > portfolioState.currentBalanceUsd) {
    return {
      ok: false,
      error: `Pozitsiya hajmi $10 dan $${portfolioState.currentBalanceUsd.toFixed(2)} gacha bo'lishi kerak`
    };
  }
  const positionSizeUsd = Number(parsed.toFixed(2));
  const trade: DemoTradeItem = {
    id: `demo1d_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    symbol,
    direction: "LONG",
    exchange: "MEXC",
    source: "MANUAL",
    tradeMode: "SWING",
    strategyType: "SPOT_1D",
    entryPrice: candidate.entryPrice,
    takeProfitPrice: candidate.tp2Price,
    tp1Price: candidate.tp1Price,
    tp2Price: candidate.tp2Price,
    tp3Price: candidate.tp3Price,
    stopLossPrice: candidate.stopLossPrice,
    initialStopLossPrice: candidate.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    breakevenActive: false,
    trailingStep2Active: false,
    convictionMultiplier: 1.5,
    entryRsi: candidate.rsi14,
    entryBtc1hPct: 0,
    entrySpreadPct: 0.05,
    slPostMortemReason: null,
    riskRewardRatio: candidate.riskRewardRatio,
    confidenceScore: 90,
    positionSizeUsd,
    status: "OPEN",
    exitPrice: null,
    pnlUsd: null,
    pnlPercent: null,
    openedAt: new Date().toISOString(),
    closedAt: null
  };
  portfolioState.openTrades.push(trade);
  persistState();
  syncSignalToPostgresNonBlocking(trade, "APPROVED");
  return { ok: true, trade };
}

export function openManualRwaDemoTrade(
  item: RwaStockAnalysisItem,
  customSizeUsd = 100
): ManualTradeActionResult {
  const symbol = item.mexcSymbol.toUpperCase().trim();
  if (portfolioState.openTrades.some((t) => t.symbol === symbol)) {
    return { ok: false, error: "Bu token-aksiya allaqachon ochiq pozitsiyada bor" };
  }
  if (portfolioState.currentBalanceUsd < 10) {
    return {
      ok: false,
      error: `Demo balans yetarli emas ($${portfolioState.currentBalanceUsd.toFixed(2)} < $10)`
    };
  }
  const parsed = Number(customSizeUsd);
  if (!Number.isFinite(parsed) || parsed < 10 || parsed > portfolioState.currentBalanceUsd) {
    return {
      ok: false,
      error: `Pozitsiya hajmi $10 dan $${portfolioState.currentBalanceUsd.toFixed(2)} gacha bo'lishi kerak`
    };
  }
  const positionSizeUsd = Number(parsed.toFixed(2));
  const direction: "LONG" | "SHORT" = item.direction === "SHORT" ? "SHORT" : "LONG";
  const trade: DemoTradeItem = {
    id: `demorwa_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    symbol,
    direction,
    exchange: "MEXC",
    source: "MANUAL",
    tradeMode: "INTRADAY",
    entryPrice: item.entryPrice,
    takeProfitPrice: item.tp2Price,
    tp1Price: item.tp1Price,
    tp2Price: item.tp2Price,
    tp3Price: item.tp3Price,
    stopLossPrice: item.stopLossPrice,
    initialStopLossPrice: item.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    breakevenActive: false,
    trailingStep2Active: false,
    convictionMultiplier: 1.0,
    entryRsi: item.rsi14,
    entryBtc1hPct: 0,
    entrySpreadPct: item.spreadPct,
    slPostMortemReason: null,
    riskRewardRatio: item.riskRewardRatio,
    confidenceScore: item.confidenceScore,
    positionSizeUsd,
    status: "OPEN",
    exitPrice: null,
    pnlUsd: null,
    pnlPercent: null,
    openedAt: new Date().toISOString(),
    closedAt: null
  };
  portfolioState.openTrades.push(trade);
  persistState();
  syncSignalToPostgresNonBlocking(trade, "APPROVED");
  return { ok: true, trade };
}

export function closeDemoTradeManually(
  tradeIdOrSymbol: string,
  livePrice: number
): ManualTradeActionResult {
  if (!Number.isFinite(livePrice) || livePrice <= 0) {
    return { ok: false, error: "Jonli narx noto'g'ri" };
  }

  const key = tradeIdOrSymbol.trim();
  const upperKey = key.toUpperCase();
  const normalizedSym = upperKey.endsWith("USDT") ? upperKey : `${upperKey}USDT`;

  const idx = portfolioState.openTrades.findIndex(
    (t) => t.id === key || t.symbol === upperKey || t.symbol === normalizedSym
  );

  if (idx === -1) {
    return {
      ok: false,
      error: `Ochiq demo pozitsiya topilmadi: ${upperKey}`
    };
  }

  const [trade] = portfolioState.openTrades.splice(idx, 1);
  applyClosedTradePnl(trade, livePrice, "MANUAL_CLOSE");
  persistState();
  syncSignalToPostgresNonBlocking(trade, (trade.pnlUsd ?? 0) >= 0 ? "TP_HIT" : "SL_HIT");

  return { ok: true, trade };
}

export function evaluateOpenDemoTrades(
  priceMap: Map<string, number>,
  now = Date.now(),
  tp1EventsOut?: DemoTradeItem[]
): DemoTradeItem[] {
  const newlyClosed: DemoTradeItem[] = [];
  const stillOpen: DemoTradeItem[] = [];
  let mutated = false;

  for (const trade of portfolioState.openTrades) {
    const livePrice = priceMap.get(trade.symbol);
    if (!livePrice || !Number.isFinite(livePrice) || livePrice <= 0) {
      stillOpen.push(trade);
      continue;
    }

    const isShort = trade.direction === "SHORT";
    const isMeanRev = trade.strategyType === "MEAN_REV_TREND";
    const isCleanBreakout = trade.strategyType === "CLEAN_BREAKOUT";
    const isSpot1d = trade.strategyType === "SPOT_1D";
    const isMa200 = trade.strategyType === "MA200_RETEST";
    const isPrecisionExit = isMeanRev || isCleanBreakout || isSpot1d || isMa200;
    const baseSl = trade.initialStopLossPrice ?? trade.stopLossPrice;
    const risk = Math.max(Math.abs(trade.entryPrice - baseSl), trade.entryPrice * 0.008);

    const postTp1Mult = isMa200
      ? MA200_RETEST_CONFIG.postTp1SlR
      : isSpot1d
        ? SPOT_1D_CONFIG.postTp1SlR
        : isCleanBreakout
          ? PRECISION_BREAKOUT_CONFIG.postTp1SlR
          : PRECISION_80_CONFIG.postTp1SlR;
    const softProtectionSl = isPrecisionExit
      ? isShort
        ? roundDemoPrice(trade.entryPrice - risk * postTp1Mult)
        : roundDemoPrice(trade.entryPrice + risk * postTp1Mult)
      : isShort
        ? roundDemoPrice(trade.entryPrice + risk * 0.2)
        : roundDemoPrice(trade.entryPrice - risk * 0.2);
    const trailTrigMult = isMa200
      ? MA200_RETEST_CONFIG.trailTriggerR
      : isSpot1d
        ? SPOT_1D_CONFIG.trailTriggerR
        : isMeanRev
          ? PRECISION_80_CONFIG.trailTriggerR
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.trailTriggerR
            : 2.3;
    const trailLockMult = isMa200
      ? MA200_RETEST_CONFIG.trailLockR
      : isSpot1d
        ? SPOT_1D_CONFIG.trailLockR
        : isMeanRev
          ? PRECISION_80_CONFIG.trailLockR
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.trailLockR
            : 0.5;
    const trailTriggerPrice = isShort
      ? trade.entryPrice - risk * trailTrigMult
      : trade.entryPrice + risk * trailTrigMult;
    const trailStep2Sl = isShort
      ? roundDemoPrice(trade.entryPrice - risk * trailLockMult)
      : roundDemoPrice(trade.entryPrice + risk * trailLockMult);

    const hitTp1Zone = isShort
      ? livePrice <= trade.tp1Price && livePrice > trade.takeProfitPrice
      : livePrice >= trade.tp1Price && livePrice < trade.takeProfitPrice;
    const hitTrailZone = isShort
      ? livePrice <= trailTriggerPrice && livePrice > trade.takeProfitPrice
      : livePrice >= trailTriggerPrice && livePrice < trade.takeProfitPrice;
    const hitTp2 = isShort ? livePrice <= trade.takeProfitPrice : livePrice >= trade.takeProfitPrice;
    const hitTp3 = isShort ? livePrice <= trade.tp3Price : livePrice >= trade.tp3Price;
    const hitSl = isShort ? livePrice >= trade.stopLossPrice : livePrice <= trade.stopLossPrice;

    // 1. Check TP1 Partial Exit + BE+ / Soft 0.2R SL protection
    if (!trade.tp1Hit && hitTp1Zone) {
      trade.tp1Hit = true;
      trade.breakevenActive = true;
      if (hitTrailZone) {
        trade.trailingStep2Active = true;
        trade.stopLossPrice = trailStep2Sl;
      } else {
        trade.stopLossPrice = softProtectionSl;
      }
      mutated = true;
      if (tp1EventsOut) tp1EventsOut.push({ ...trade });
      stillOpen.push(trade);
      continue;
    }

    // 1b. Upgrade remaining SL to profit lock once price crosses trail trigger (before TP2)
    if (trade.tp1Hit && !trade.tp2Hit && !trade.trailingStep2Active && hitTrailZone) {
      trade.trailingStep2Active = true;
      trade.stopLossPrice = trailStep2Sl;
      mutated = true;
      stillOpen.push(trade);
      continue;
    }

    // 1c. Stage 9.2 MA200_RETEST: TP2 locks 25%, moves SL to TP1, keeps 15% open for TP3
    if (isMa200 && !trade.tp2Hit && hitTp2 && !hitTp3) {
      trade.tp1Hit = true;
      trade.tp2Hit = true;
      trade.breakevenActive = true;
      trade.trailingStep2Active = true;
      trade.stopLossPrice = trade.tp1Price;
      mutated = true;
      stillOpen.push(trade);
      continue;
    }

    let closeStatus: DemoTradeStatus | null = null;
    let exitPrice = livePrice;
    const maxHoldMs = isMa200
      ? MAX_HOLD_MA200_MS
      : trade.strategyType === "SPOT_1D"
        ? MAX_HOLD_SPOT_1D_MS
        : isMeanRev
          ? PRECISION_80_CONFIG.maxHoldHours * 60 * 60 * 1000
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.maxHoldHours * 60 * 60 * 1000
            : trade.tradeMode === "SWING"
              ? MAX_HOLD_SWING_MS
              : MAX_HOLD_INTRADAY_MS;

    if (isMa200 && hitTp3) {
      trade.tp1Hit = true;
      trade.tp2Hit = true;
      closeStatus = "TP_HIT";
      exitPrice = trade.tp3Price;
    } else if (!isMa200 && hitTp2) {
      trade.tp1Hit = true;
      closeStatus = "TP_HIT";
      exitPrice = trade.takeProfitPrice;
    } else if (hitSl) {
      if (trade.tp1Hit) {
        closeStatus = trade.trailingStep2Active || trade.tp2Hit ? "TP_HIT" : "BREAKEVEN_EXIT";
        exitPrice = trade.stopLossPrice;
      } else {
        closeStatus = "SL_HIT";
        exitPrice = trade.stopLossPrice;
        trade.slPostMortemReason = classifySlPostMortem(trade);
      }
    } else if (now - new Date(trade.openedAt).getTime() >= maxHoldMs) {
      closeStatus = "EXPIRED";
      exitPrice = livePrice;
    }

    if (!closeStatus) {
      stillOpen.push(trade);
      continue;
    }

    applyClosedTradePnl(trade, exitPrice, closeStatus, now);
    newlyClosed.push(trade);
    mutated = true;

    const prismaStatus =
      closeStatus === "TP_HIT" ? "TP_HIT" : closeStatus === "SL_HIT" ? "SL_HIT" : "EXPIRED";
    syncSignalToPostgresNonBlocking(trade, prismaStatus);
  }

  portfolioState.openTrades = stillOpen;
  if (mutated) {
    persistState();
  }
  return newlyClosed;
}

function calcModeStats(trades: DemoTradeItem[], mode: TradeMode): ModeStats {
  const filtered = trades.filter((t) => (t.tradeMode ?? "INTRADAY") === mode);
  const wins = filtered.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  const winRatePct = filtered.length > 0 ? Number(((wins / filtered.length) * 100).toFixed(1)) : 0;
  return { total: filtered.length, wins, winRatePct };
}

export function getDemoPortfolioSummary(): DemoPortfolioSummary {
  const closed = portfolioState.closedTrades;
  const winningTrades = closed.filter((t) => (t.pnlUsd ?? 0) > 0).length;
  const losingTrades = closed.filter((t) => (t.pnlUsd ?? 0) < 0).length;
  const winRatePct = closed.length > 0 ? Number(((winningTrades / closed.length) * 100).toFixed(1)) : 0;

  const grossProfit = closed.reduce((sum, t) => sum + Math.max(0, t.pnlUsd ?? 0), 0);
  const grossLoss = closed.reduce((sum, t) => sum + Math.abs(Math.min(0, t.pnlUsd ?? 0)), 0);
  const profitFactor =
    grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(2)) : grossProfit > 0 ? 99 : 0;

  const totalPnlUsd = Number(
    (portfolioState.currentBalanceUsd - portfolioState.initialBalanceUsd).toFixed(2)
  );
  const totalPnlPct = Number(
    ((totalPnlUsd / portfolioState.initialBalanceUsd) * 100).toFixed(2)
  );

  const slPostMortemBreakdown: Record<string, number> = {};
  for (const t of closed) {
    if (t.status === "SL_HIT" && t.slPostMortemReason) {
      slPostMortemBreakdown[t.slPostMortemReason] =
        (slPostMortemBreakdown[t.slPostMortemReason] ?? 0) + 1;
    }
  }

  return {
    name: portfolioState.name,
    initialBalanceUsd: portfolioState.initialBalanceUsd,
    currentBalanceUsd: portfolioState.currentBalanceUsd,
    totalPnlUsd,
    totalPnlPct,
    openTradesCount: portfolioState.openTrades.length,
    closedTradesCount: closed.length,
    winningTrades,
    losingTrades,
    winRatePct,
    profitFactor,
    maxDrawdownPct: portfolioState.maxDrawdownPct,
    intradayStats: calcModeStats(closed, "INTRADAY"),
    swingStats: calcModeStats(closed, "SWING"),
    slPostMortemBreakdown,
    openTrades: portfolioState.openTrades,
    recentClosedTrades: closed.slice(0, 20),
    updatedAt: portfolioState.updatedAt
  };
}

export function resetDemoPortfolioForTest(): void {
  portfolioState = createDefaultState();
}
