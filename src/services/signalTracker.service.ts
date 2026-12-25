import fs from "fs";
import path from "path";
import { EvaluatedSignalRecord } from "./pipeline.service";
import { CircuitBreakerStatus, getCircuitBreakerStatus } from "./cooldown.service";
import { fetchMexcKlines } from "./mexcClient.service";
import {
  loadKvStateFromDb,
  persistDualState,
  registerDbHydrator,
  upsertTrackedSignalNonBlocking
} from "./persistence.service";
import type { SignalStrategyType } from "../agents/criticRisk.agent";
import { PRECISION_80_CONFIG, PRECISION_BREAKOUT_CONFIG } from "../agents/technician.agent";
import { SPOT_1D_CONFIG } from "../config/spot1d.config";
import type { Spot1dCandidate } from "./spot1d.service";
import { MA200_RETEST_CONFIG } from "../config/ma200Retest.config";
import type { Ma200RetestCandidate } from "./ma200Retest.service";

export type TrackedSignalOutcome =
  | "ACTIVE"
  | "TP1_HIT"
  | "TP2_HIT"
  | "TP3_HIT"
  | "BREAKEVEN"
  | "SL_HIT"
  | "EXPIRED";

export interface CandlePriceRange {
  high: number;
  low: number;
  last: number;
}

export interface TrackedSignalItem {
  id: string;
  symbol: string;
  direction: "LONG" | "SHORT";
  tradeMode: "INTRADAY" | "SWING" | "SPOT_1D";
  strategyType?: SignalStrategyType;
  stars?: number;
  entryPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  stopLossPrice: number;
  initialStopLossPrice: number;
  tp1Hit: boolean;
  tp2Hit: boolean;
  tp3Hit: boolean;
  trailingStep2Active?: boolean;
  status: TrackedSignalOutcome;
  telegramMessageId: number | null;
  recipientMessageIds?: Record<string, number>;
  sentAt: string;
  closedAt: string | null;
  finalPnlPct: number | null;
  runnerPnlPct?: number | null;
  slPostMortemAi?: string | null;
}

export interface StarTierBreakdownItem {
  stars: number;
  total: number;
  tp: number;
  be: number;
  sl: number;
  accuracyPct: number;
  netPnlPct: number;
}

export interface StrategyBreakdownItem {
  strategy: SignalStrategyType;
  total: number;
  tp: number;
  be: number;
  sl: number;
  accuracyPct: number;
  netPnlPct: number;
}

export interface SignalWeeklyReport {
  generatedAt: string;
  total: number;
  tpCount: number;
  beCount: number;
  slCount: number;
  accuracyPct: number;
  netPnlPct: number;
  byStars: StarTierBreakdownItem[];
  byStrategy: StrategyBreakdownItem[];
  byCoin: Coin24hReportItem[];
  statsSummaryForAi: string;
  formattedTelegramText: string;
}

export interface SignalMilestoneAlert {
  signal: TrackedSignalItem;
  eventType: "TP1_HIT" | "TP2_HIT" | "TP3_HIT" | "BREAKEVEN" | "SL_HIT" | "EXPIRED";
  livePrice: number;
  pnlPct: number;
  replyToMessageId: number | null;
  telegramText: string;
}

export interface Coin24hReportItem {
  symbol: string;
  tp: number;
  sl: number;
  be: number;
  netPnlPct: number;
}

export interface CoinAllTimeReportItem extends Coin24hReportItem {
  total: number;
}

export interface Signal24hReport {
  generatedAt: string;
  total: number;
  tpCount: number;
  slCount: number;
  beCount: number;
  accuracyPct: number;
  netPnlPct: number;
  byCoin: Coin24hReportItem[];
  summaryUz: string;
  formattedTelegramText: string;
}

interface ArchivedSignalTotals {
  closedCount: number;
  winsCount: number;
  tpCount: number;
  beCount: number;
  slCount: number;
  expiredCount: number;
  totalNetPnlPct: number;
  totalRunnerPnlPct: number;
  grossWinPct: number;
  grossLossPct: number;
}

export interface SignalTrackerSummary {
  activeCount: number;
  activeLongCount: number;
  activeShortCount: number;
  atRiskActiveCount: number;
  closedCount: number;
  longClosedCount: number;
  shortClosedCount: number;
  winsCount: number;
  tpCount: number;
  beCount: number;
  slCount: number;
  expiredCount: number;
  signalWinRatePct: number;
  accuracyPct: number;
  totalNetPnlPct: number;
  totalRunnerPnlPct: number;
  grossWinPct: number;
  grossLossPct: number;
  profitFactor: number;
  avgPnlPct: number;
  maxDrawdownPct: number;
  bestSignal: { symbol: string; status: TrackedSignalOutcome; finalPnlPct: number; closedAt: string | null } | null;
  worstSignal: { symbol: string; status: TrackedSignalOutcome; finalPnlPct: number; closedAt: string | null } | null;
  byCoinAllTime: CoinAllTimeReportItem[];
  circuitBreaker: CircuitBreakerStatus;
  activeSignals: TrackedSignalItem[];
  recentHistory: TrackedSignalItem[];
}

const DATA_DIR = path.join(process.cwd(), "data");
const TRACKER_FILE = path.join(DATA_DIR, "tracked_signals.json");
const MAX_HOLD_INTRADAY_MS = 24 * 60 * 60 * 1000;
const MAX_HOLD_SWING_MS = 5 * 24 * 60 * 60 * 1000;
const MAX_HOLD_SPOT_1D_MS = SPOT_1D_CONFIG.maxHoldDays * 24 * 60 * 60 * 1000;
const MAX_HOLD_MA200_MS = MA200_RETEST_CONFIG.maxHoldHours * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_HISTORY_RETAINED = 500;
const BRAND_MOTTO = "Tez foyda emas — doimiy xotirjam, aniq savdo";

// Stage 6.1/6.2 Wall Street Asymmetric Partial Take-Profit allocation:
// 60% booked at TP1, remaining 40% booked at TP2
const TP1_WEIGHT = 0.6;
const TP2_WEIGHT = 0.4;

function roundTrackerPrice(price: number): number {
  if (!Number.isFinite(price) || price === 0) return 0;
  const abs = Math.abs(price);
  if (abs >= 100) return Number(price.toFixed(2));
  if (abs >= 1) return Number(price.toFixed(4));
  if (abs >= 0.01) return Number(price.toFixed(5));
  if (abs >= 0.0001) return Number(price.toFixed(7));
  if (abs >= 0.000001) return Number(price.toFixed(9));
  return Number(price.toPrecision(5));
}

interface TrackerState {
  active: TrackedSignalItem[];
  history: TrackedSignalItem[];
  archivedTotals: ArchivedSignalTotals;
}

function emptyArchivedTotals(): ArchivedSignalTotals {
  return {
    closedCount: 0,
    winsCount: 0,
    tpCount: 0,
    beCount: 0,
    slCount: 0,
    expiredCount: 0,
    totalNetPnlPct: 0,
    totalRunnerPnlPct: 0,
    grossWinPct: 0,
    grossLossPct: 0
  };
}

function formatTashkentTime(iso: string): string {
  const ms = new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "—";
  const uzt = new Date(ms + 5 * 60 * 60 * 1000);
  const dd = String(uzt.getUTCDate()).padStart(2, "0");
  const mm = String(uzt.getUTCMonth() + 1).padStart(2, "0");
  const hh = String(uzt.getUTCHours()).padStart(2, "0");
  const min = String(uzt.getUTCMinutes()).padStart(2, "0");
  return `${dd}.${mm} ${hh}:${min} (Toshkent)`;
}

function dirPctDiff(direction: "LONG" | "SHORT", entry: number, target: number): number {
  if (!Number.isFinite(entry) || entry <= 0) return 0;
  return direction === "SHORT"
    ? ((entry - target) / entry) * 100
    : ((target - entry) / entry) * 100;
}

function normalizeTrackedItem(raw: Partial<TrackedSignalItem>): TrackedSignalItem {
  const finalPnl = typeof raw.finalPnlPct === "number" ? raw.finalPnlPct : null;
  const direction: "LONG" | "SHORT" = raw.direction === "SHORT" ? "SHORT" : "LONG";
  const tradeMode: TrackedSignalItem["tradeMode"] =
    raw.tradeMode === "SWING"
      ? "SWING"
      : raw.tradeMode === "SPOT_1D"
        ? "SPOT_1D"
        : "INTRADAY";
  const strategyType: SignalStrategyType =
    raw.strategyType === "MEAN_REV_TREND" ||
    raw.strategyType === "RALLY_REJECTION" ||
    raw.strategyType === "CLEAN_BREAKOUT" ||
    raw.strategyType === "SPOT_1D" ||
    raw.strategyType === "MA200_RETEST" ||
    raw.strategyType === "PULLBACK_RECLAIM"
      ? raw.strategyType
      : tradeMode === "SPOT_1D"
        ? "SPOT_1D"
        : direction === "SHORT"
          ? "RALLY_REJECTION"
          : "PULLBACK_RECLAIM";
  const stars =
    typeof raw.stars === "number" && Number.isFinite(raw.stars)
      ? Math.max(1, Math.min(5, Math.round(raw.stars)))
      : tradeMode === "SPOT_1D" || strategyType === "MA200_RETEST"
        ? 5
        : 3;

  return {
    id: String(raw.id ?? `sig_${Date.now()}`),
    symbol: String(raw.symbol ?? ""),
    direction,
    tradeMode,
    strategyType,
    stars,
    entryPrice: Number(raw.entryPrice ?? 0),
    tp1Price: Number(raw.tp1Price ?? 0),
    tp2Price: Number(raw.tp2Price ?? 0),
    tp3Price: Number(raw.tp3Price ?? 0),
    stopLossPrice: Number(raw.stopLossPrice ?? 0),
    initialStopLossPrice: Number(raw.initialStopLossPrice ?? raw.stopLossPrice ?? 0),
    tp1Hit: Boolean(raw.tp1Hit),
    tp2Hit: Boolean(raw.tp2Hit),
    tp3Hit: Boolean(raw.tp3Hit),
    trailingStep2Active: Boolean(raw.trailingStep2Active),
    status: (raw.status as TrackedSignalOutcome) ?? "ACTIVE",
    telegramMessageId: typeof raw.telegramMessageId === "number" ? raw.telegramMessageId : null,
    recipientMessageIds:
      raw.recipientMessageIds && typeof raw.recipientMessageIds === "object"
        ? raw.recipientMessageIds
        : undefined,
    sentAt: String(raw.sentAt ?? new Date().toISOString()),
    closedAt: raw.closedAt ?? null,
    finalPnlPct: finalPnl,
    runnerPnlPct: typeof raw.runnerPnlPct === "number" ? raw.runnerPnlPct : finalPnl,
    slPostMortemAi: raw.slPostMortemAi ?? null
  };
}

let state: TrackerState = loadState();

function loadState(): TrackerState {
  try {
    if (fs.existsSync(TRACKER_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(TRACKER_FILE, "utf-8")) as Partial<TrackerState>;
      if (Array.isArray(parsed.active) && Array.isArray(parsed.history)) {
        return {
          active: parsed.active.map(normalizeTrackedItem),
          history: parsed.history.map(normalizeTrackedItem),
          archivedTotals: {
            ...emptyArchivedTotals(),
            ...(parsed.archivedTotals ?? {})
          }
        };
      }
    }
  } catch {
    // Fallback
  }
  return { active: [], history: [], archivedTotals: emptyArchivedTotals() };
}

function saveState(): void {
  persistDualState("tracked_signals", "tracked_signals.json", state);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Partial<TrackerState>>("tracked_signals");
  if (remote && Array.isArray(remote.active) && Array.isArray(remote.history)) {
    state = {
      active: remote.active.map(normalizeTrackedItem),
      history: remote.history.map(normalizeTrackedItem),
      archivedTotals: {
        ...emptyArchivedTotals(),
        ...(remote.archivedTotals ?? {})
      }
    };
  }
});

function archiveOverflowItem(sig: TrackedSignalItem): void {
  const pnl = sig.finalPnlPct ?? 0;
  const runner = sig.runnerPnlPct ?? pnl;
  const a = state.archivedTotals;
  a.closedCount += 1;
  a.totalNetPnlPct = Number((a.totalNetPnlPct + pnl).toFixed(2));
  a.totalRunnerPnlPct = Number((a.totalRunnerPnlPct + runner).toFixed(2));
  if (pnl > 0) a.grossWinPct = Number((a.grossWinPct + pnl).toFixed(2));
  else if (pnl < 0) a.grossLossPct = Number((a.grossLossPct + Math.abs(pnl)).toFixed(2));

  if (sig.tp1Hit || pnl > 0) a.winsCount += 1;
  if (sig.status === "SL_HIT") a.slCount += 1;
  else if (sig.status === "BREAKEVEN") a.beCount += 1;
  else if (sig.status === "TP1_HIT" || sig.status === "TP2_HIT" || sig.status === "TP3_HIT") a.tpCount += 1;
  else {
    a.expiredCount += 1;
    if (pnl > 0) a.tpCount += 1;
    else if (pnl < 0) a.slCount += 1;
    else a.beCount += 1;
  }
}

export function hasActiveSignal(symbol: string): boolean {
  const sym = symbol.toUpperCase().trim();
  return state.active.some((s) => s.symbol === sym);
}

export function getAtRiskActiveCount(): number {
  return state.active.filter((s) => !s.tp1Hit).length;
}

export function registerDispatchedSignal(
  record: EvaluatedSignalRecord,
  telegramMessageId: number | null = null,
  recipientMessageIds?: Record<string, number>
): TrackedSignalItem {
  state.active = state.active.filter((s) => s.symbol !== record.scout.symbol);

  const direction: "LONG" | "SHORT" =
    record.technician.direction === "SHORT" || record.criticRisk.direction === "SHORT"
      ? "SHORT"
      : "LONG";
  const entry = record.technician.entryPrice;
  const tp2 = record.technician.tp2Price ?? record.technician.takeProfitPrice;
  const risk = Math.max(Math.abs(entry - record.technician.stopLossPrice), entry * 0.008);
  const tradeMode = record.criticRisk.tradeMode ?? "INTRADAY";
  const signDir = direction === "SHORT" ? -1 : 1;
  const tp1 =
    record.technician.tp1Price ??
    roundTrackerPrice(entry + signDir * risk * (tradeMode === "SWING" ? 2.0 : 1.8));
  const tp3 =
    record.technician.tp3Price ??
    roundTrackerPrice(entry + signDir * risk * (tradeMode === "SWING" ? 4.6 : 4.0));
  const strategyType: SignalStrategyType =
    record.criticRisk.strategyType ??
    (record.technician.isMeanRevTrend || record.technician.setupType === "MEAN_REV_TREND"
      ? "MEAN_REV_TREND"
      : record.technician.isCleanBreakout
        ? "CLEAN_BREAKOUT"
        : direction === "SHORT"
          ? "RALLY_REJECTION"
          : "PULLBACK_RECLAIM");
  const stars = record.criticRisk.longTermStars?.count ?? 3;

  const item: TrackedSignalItem = {
    id: `sig_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    symbol: record.scout.symbol,
    direction,
    tradeMode,
    strategyType,
    stars,
    entryPrice: entry,
    tp1Price: tp1,
    tp2Price: tp2,
    tp3Price: tp3,
    stopLossPrice: record.technician.stopLossPrice,
    initialStopLossPrice: record.technician.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    tp3Hit: false,
    trailingStep2Active: false,
    status: "ACTIVE",
    telegramMessageId: typeof telegramMessageId === "number" ? telegramMessageId : null,
    recipientMessageIds,
    sentAt: new Date().toISOString(),
    closedAt: null,
    finalPnlPct: null,
    runnerPnlPct: null,
    slPostMortemAi: null
  };

  state.active.push(item);
  saveState();
  upsertTrackedSignalNonBlocking(item);
  return item;
}

export function registerSpot1dSignal(
  candidate: Spot1dCandidate,
  telegramMessageId: number | null = null,
  recipientMessageIds?: Record<string, number>
): TrackedSignalItem {
  state.active = state.active.filter((s) => s.symbol !== candidate.symbol);
  const item: TrackedSignalItem = {
    id: `spot1d_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    symbol: candidate.symbol,
    direction: "LONG",
    tradeMode: "SPOT_1D",
    strategyType: "SPOT_1D",
    stars: 5,
    entryPrice: candidate.entryPrice,
    tp1Price: candidate.tp1Price,
    tp2Price: candidate.tp2Price,
    tp3Price: candidate.tp3Price,
    stopLossPrice: candidate.stopLossPrice,
    initialStopLossPrice: candidate.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    tp3Hit: false,
    trailingStep2Active: false,
    status: "ACTIVE",
    telegramMessageId: typeof telegramMessageId === "number" ? telegramMessageId : null,
    recipientMessageIds,
    sentAt: new Date().toISOString(),
    closedAt: null,
    finalPnlPct: null,
    runnerPnlPct: null,
    slPostMortemAi: null
  };
  state.active.push(item);
  saveState();
  upsertTrackedSignalNonBlocking(item);
  return item;
}

export function registerMa200RetestSignal(
  candidate: Ma200RetestCandidate,
  telegramMessageId: number | null = null,
  recipientMessageIds?: Record<string, number>
): TrackedSignalItem {
  state.active = state.active.filter((s) => s.symbol !== candidate.symbol);
  const item: TrackedSignalItem = {
    id: `ma200_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    symbol: candidate.symbol,
    direction: candidate.direction,
    tradeMode: "SWING",
    strategyType: "MA200_RETEST",
    stars: 5,
    entryPrice: candidate.entryPrice,
    tp1Price: candidate.tp1Price,
    tp2Price: candidate.tp2Price,
    tp3Price: candidate.tp3Price,
    stopLossPrice: candidate.stopLossPrice,
    initialStopLossPrice: candidate.stopLossPrice,
    tp1Hit: false,
    tp2Hit: false,
    tp3Hit: false,
    trailingStep2Active: false,
    status: "ACTIVE",
    telegramMessageId: typeof telegramMessageId === "number" ? telegramMessageId : null,
    recipientMessageIds,
    sentAt: new Date().toISOString(),
    closedAt: null,
    finalPnlPct: null,
    runnerPnlPct: null,
    slPostMortemAi: null
  };
  state.active.push(item);
  saveState();
  upsertTrackedSignalNonBlocking(item);
  return item;
}

export function attachSlPostMortemToSignal(signalId: string, aiReason: string): void {
  const hit = state.history.find((s) => s.id === signalId);
  if (hit) {
    hit.slPostMortemAi = aiReason;
    saveState();
    upsertTrackedSignalNonBlocking(hit);
  }
}

export async function evaluateTrackedSignalsWithWicks(
  priceMap: Map<string, number>,
  now = Date.now()
): Promise<SignalMilestoneAlert[]> {
  if (state.active.length === 0) return [];
  const candleRangeMap = new Map<string, CandlePriceRange>();

  await Promise.all(
    state.active.map(async (sig) => {
      const last = priceMap.get(sig.symbol);
      try {
        const k1m = await fetchMexcKlines(sig.symbol, "1m", 3);
        const sentMs = new Date(sig.sentAt).getTime();
        // Only include 1m candles whose closeTime is after the signal was sent
        const validBars = k1m.filter((k) => k.closeTime >= sentMs);
        if (validBars.length > 0) {
          const high = Math.max(...validBars.map((k) => k.high), last ?? 0);
          const lowCandidates = validBars.map((k) => k.low).filter((v) => v > 0);
          if (last && last > 0) lowCandidates.push(last);
          const low = Math.min(...lowCandidates);
          const current = last && last > 0 ? last : validBars[validBars.length - 1].close;
          candleRangeMap.set(sig.symbol, { high, low, last: current });
        }
      } catch {
        // Fallback to priceMap snapshot
      }
    })
  );

  return evaluateTrackedSignals(priceMap, now, candleRangeMap);
}

export function evaluateTrackedSignals(
  priceMap: Map<string, number>,
  now = Date.now(),
  candleRangeMap?: Map<string, CandlePriceRange>
): SignalMilestoneAlert[] {
  const alerts: SignalMilestoneAlert[] = [];
  const stillActive: TrackedSignalItem[] = [];
  let changed = false;

  for (const sig of state.active) {
    const range = candleRangeMap?.get(sig.symbol);
    const live = range?.last ?? priceMap.get(sig.symbol);
    if (!live || !Number.isFinite(live) || live <= 0) {
      stillActive.push(sig);
      continue;
    }
    const barHigh = range ? Math.max(range.high, live) : live;
    const barLow = range ? Math.min(range.low, live) : live;

    const isShort = sig.direction === "SHORT";
    const isMeanRev = sig.strategyType === "MEAN_REV_TREND";
    const isCleanBreakout = sig.strategyType === "CLEAN_BREAKOUT";
    const isSpot1d = sig.strategyType === "SPOT_1D" || sig.tradeMode === "SPOT_1D";
    const isMa200 = sig.strategyType === "MA200_RETEST";
    const isPrecisionExit = isMeanRev || isCleanBreakout || isSpot1d || isMa200;
    const tp1W = isMa200
      ? MA200_RETEST_CONFIG.tp1Weight
      : isSpot1d
        ? SPOT_1D_CONFIG.tp1Weight
        : isMeanRev
          ? PRECISION_80_CONFIG.tp1Weight
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.tp1Weight
            : TP1_WEIGHT;
    const tp2W = isMa200
      ? MA200_RETEST_CONFIG.tp2Weight
      : isSpot1d
        ? SPOT_1D_CONFIG.tp2Weight
        : isMeanRev
          ? PRECISION_80_CONFIG.tp2Weight
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.tp2Weight
            : TP2_WEIGHT;
    const tp3W = isMa200 ? MA200_RETEST_CONFIG.tp3Weight : 0;
    const remAfterTp1W = isMa200 ? tp2W + tp3W : tp2W;
    const splitLabel = isMa200
      ? "60/25/15"
      : isCleanBreakout
        ? "65/35"
        : isPrecisionExit
          ? "70/30"
          : "60/40";
    const tp1PctLabel = isMa200
      ? "60%"
      : isCleanBreakout
        ? "65%"
        : isPrecisionExit
          ? "70%"
          : "60%";
    const remPctLabel = isMa200
      ? "40%"
      : isCleanBreakout
        ? "35%"
        : isPrecisionExit
          ? "30%"
          : "40%";
    const dirLabel = isShort ? "SHORT 1x" : "LONG";
    const pnlPct = Number(dirPctDiff(sig.direction, sig.entryPrice, live).toFixed(2));
    const tp1Pct = dirPctDiff(sig.direction, sig.entryPrice, sig.tp1Price);
    const tp2Pct = dirPctDiff(sig.direction, sig.entryPrice, sig.tp2Price);
    const tp3Pct = dirPctDiff(sig.direction, sig.entryPrice, sig.tp3Price);
    const risk = Math.max(Math.abs(sig.entryPrice - sig.initialStopLossPrice), sig.entryPrice * 0.008);

    // Stage 9.0/9.1/9.2 verified Precision exit profiles:
    // - MEAN_REV_TREND 70/30, CLEAN_BREAKOUT 65/35, SPOT_1D 70/30
    // - MA200_RETEST 60/25/15 TP3 Runner: TP1 -> BE+0.05R | 1.1R -> +0.5R | TP2 (25%) -> SL=TP1 | TP3 (15%) @ 3.0R
    // Legacy Stage 6.2 profile preserved for Pullback/Rally: 60/40, -0.2R soft SL, 2.3R -> +0.5R trail
    const postTp1Mult = isMa200
      ? MA200_RETEST_CONFIG.postTp1SlR
      : isSpot1d
        ? SPOT_1D_CONFIG.postTp1SlR
        : isCleanBreakout
          ? PRECISION_BREAKOUT_CONFIG.postTp1SlR
          : PRECISION_80_CONFIG.postTp1SlR;
    const softProtectionSl = isPrecisionExit
      ? isShort
        ? roundTrackerPrice(sig.entryPrice - risk * postTp1Mult)
        : roundTrackerPrice(sig.entryPrice + risk * postTp1Mult)
      : isShort
        ? roundTrackerPrice(sig.entryPrice + risk * 0.2)
        : roundTrackerPrice(sig.entryPrice - risk * 0.2);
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
      ? sig.entryPrice - risk * trailTrigMult
      : sig.entryPrice + risk * trailTrigMult;
    const trailStep2Sl = isShort
      ? roundTrackerPrice(sig.entryPrice - risk * trailLockMult)
      : roundTrackerPrice(sig.entryPrice + risk * trailLockMult);

    const hitTp2 = isShort ? barLow <= sig.tp2Price : barHigh >= sig.tp2Price;
    const hitTp3 = isShort ? barLow <= sig.tp3Price : barHigh >= sig.tp3Price;
    const hitTp1 = isShort ? barLow <= sig.tp1Price : barHigh >= sig.tp1Price;
    const hitTrailTrigger = isShort ? barLow <= trailTriggerPrice : barHigh >= trailTriggerPrice;
    const hitSl = isShort ? barHigh >= sig.stopLossPrice : barLow <= sig.stopLossPrice;

    const tashkentSentTime = formatTashkentTime(sig.sentAt);

    // Conservative wick tie-breaker: if a single violent 1m bar hits BOTH initial SL and TP before TP1, count SL first
    const sameBarSlConflict = !sig.tp1Hit && hitSl && (hitTp1 || hitTp2 || hitTp3);

    // 1a. Stage 9.2 MA200_RETEST 3-Tier Runner — TP3 Full Win & Close (60/25/15)
    if (isMa200 && hitTp3 && !sameBarSlConflict) {
      sig.tp1Hit = true;
      sig.tp2Hit = true;
      sig.tp3Hit = true;
      sig.status = "TP3_HIT";
      sig.closedAt = new Date(now).toISOString();
      const weightedPnl = Number((tp1W * tp1Pct + tp2W * tp2Pct + tp3W * tp3Pct).toFixed(2));
      sig.finalPnlPct = weightedPnl;
      sig.runnerPnlPct = Number(tp3Pct.toFixed(2));
      state.history.unshift(sig);
      changed = true;
      alerts.push({
        signal: sig,
        eventType: "TP3_HIT",
        livePrice: live,
        pnlPct: sig.finalPnlPct,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          `🚀 *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — TP3 RUNNER (3.0R) TO'LIQ YOPILDI!*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → TP3: \`${sig.tp3Price}\``,
          `💰 Joriy narx: \`${live}\``,
          `📈 Sof foyda (60/25/15): *+${sig.finalPnlPct}%* (Runner +${sig.runnerPnlPct}% | 4H MA200)`
        ].join("\n")
      });
      continue;
    }

    // 1b. Stage 9.2 MA200_RETEST 3-Tier Runner — TP2 Partial Lock (25%), move SL to TP1, keep 15% open for TP3!
    if (isMa200 && !sig.tp2Hit && hitTp2 && !sameBarSlConflict) {
      sig.tp1Hit = true;
      sig.tp2Hit = true;
      sig.trailingStep2Active = true;
      sig.stopLossPrice = sig.tp1Price;
      sig.status = "TP2_HIT";
      changed = true;
      const tp2Rounded = Number(tp2Pct.toFixed(2));
      alerts.push({
        signal: sig,
        eventType: "TP2_HIT",
        livePrice: live,
        pnlPct: tp2Rounded,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          `🔥 *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — 2-TP (TP2) OLINDI! (4H MA200 Runner)*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → TP2: \`${sig.tp2Price}\``,
          `💰 Joriy narx: \`${live}\``,
          `📈 Foyda: *+${tp2Rounded}%* (60%+25% yopildi) | 🛡️ Qolgan 15% Runner SL TP1 ga (\`${sig.stopLossPrice}\`) ko'tarildi → TP3: \`${sig.tp3Price}\``
        ].join("\n")
      });
      stillActive.push(sig);
      continue;
    }

    // 1c. Check TP2 / TP3 (Full Win & Close for 2-Tier strategies)
    if (!isMa200 && hitTp2 && !sameBarSlConflict) {
      sig.tp1Hit = true;
      sig.tp2Hit = true;
      sig.tp3Hit = hitTp3;
      sig.status = hitTp3 ? "TP3_HIT" : "TP2_HIT";
      sig.closedAt = new Date(now).toISOString();
      const weightedPnl = Number((tp1W * tp1Pct + tp2W * tp2Pct).toFixed(2));
      sig.finalPnlPct = weightedPnl;
      sig.runnerPnlPct = Number((hitTp3 ? tp3Pct : tp2Pct).toFixed(2));
      state.history.unshift(sig);
      changed = true;
      alerts.push({
        signal: sig,
        eventType: hitTp3 ? "TP3_HIT" : "TP2_HIT",
        livePrice: live,
        pnlPct: sig.finalPnlPct,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          hitTp3
            ? `🚀 *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — TP2/TP3 TO'LIQ YOPILDI!*`
            : `✅ *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — TP2 (TO'LIQ FOYDA) URILDI!*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → TP2: \`${sig.tp2Price}\``,
          `💰 Joriy narx: \`${live}\``,
          `📈 Sof foyda (${splitLabel}): *+${sig.finalPnlPct}%* (Runner +${sig.runnerPnlPct}% | ${sig.tradeMode})`
        ].join("\n")
      });
      continue;
    }

    // 2. Check TP1 (Partial Lock + Move remaining SL to BE+ / soft protection)
    if (!sig.tp1Hit && hitTp1 && !sameBarSlConflict) {
      sig.tp1Hit = true;
      if (hitTrailTrigger) {
        sig.trailingStep2Active = true;
        sig.stopLossPrice = trailStep2Sl;
      } else {
        sig.stopLossPrice = softProtectionSl;
      }
      sig.status = "TP1_HIT";
      changed = true;
      const tp1Rounded = Number(tp1Pct.toFixed(2));
      const slModeLabel = sig.trailingStep2Active
        ? `+${trailLockMult}R foyda himoyasiga (\`${sig.stopLossPrice}\`)`
        : isPrecisionExit
          ? `zararsiz+ (+${postTp1Mult}R BE+) himoyaga (\`${sig.stopLossPrice}\`)`
          : `0.2R yumshoq himoyaga (\`${sig.stopLossPrice}\`)`;
      alerts.push({
        signal: sig,
        eventType: "TP1_HIT",
        livePrice: live,
        pnlPct: tp1Rounded,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          `🎯 *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — 1-TP (TP1) OLINDI!*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → TP1: \`${sig.tp1Price}\``,
          `💰 Joriy narx: \`${live}\``,
          `📈 Foyda: *+${tp1Rounded}%* (${tp1PctLabel} yopildi) | 🛡️ Qolgan ${remPctLabel} SL ${slModeLabel} surildi`
        ].join("\n")
      });
      stillActive.push(sig);
      continue;
    }

    // 2b. Once TP1 is hit (and before TP2 locks SL to TP1) and price crosses trail trigger in favor, upgrade remaining SL to profit lock
    if (sig.tp1Hit && !sig.tp2Hit && !sig.trailingStep2Active && hitTrailTrigger) {
      sig.trailingStep2Active = true;
      sig.stopLossPrice = trailStep2Sl;
      changed = true;
      stillActive.push(sig);
      continue;
    }

    // 3. Check SL / BE+ Protection / Trail Exit
    if (hitSl) {
      sig.closedAt = new Date(now).toISOString();
      const rawSlPnl = Number(dirPctDiff(sig.direction, sig.entryPrice, sig.stopLossPrice).toFixed(2));
      sig.runnerPnlPct = rawSlPnl;

      if (isMa200 && sig.tp2Hit) {
        const weightedPnl = Number((tp1W * tp1Pct + tp2W * tp2Pct + tp3W * rawSlPnl).toFixed(2));
        sig.finalPnlPct = weightedPnl;
        sig.status = "TP2_HIT";
        state.history.unshift(sig);
        changed = true;
        const winSign = weightedPnl >= 0 ? "+" : "";
        alerts.push({
          signal: sig,
          eventType: "TP2_HIT",
          livePrice: live,
          pnlPct: sig.finalPnlPct,
          replyToMessageId: sig.telegramMessageId,
          telegramText: [
            `✅ *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — FOYDA BILAN YOPILDI (TP1+TP2 + 15% TP1-SL)*`,
            ``,
            `🕒 Signal vaqti: \`${tashkentSentTime}\``,
            `🎯 Kirish: \`${sig.entryPrice}\` → Runner 15% yopilish: \`${sig.stopLossPrice}\``,
            `💰 Joriy narx: \`${live}\``,
            `📈 Sof foyda (60/25/15): *${winSign}${sig.finalPnlPct}%*`
          ].join("\n")
        });
        continue;
      }

      if (sig.tp1Hit) {
        const weightedPnl = Number((tp1W * tp1Pct + remAfterTp1W * rawSlPnl).toFixed(2));
        sig.finalPnlPct = weightedPnl;
        sig.status = weightedPnl > 0 ? "TP1_HIT" : "BREAKEVEN";
        state.history.unshift(sig);
        changed = true;
        const winSign = weightedPnl >= 0 ? "+" : "";
        const exitDesc = sig.trailingStep2Active
          ? `+${trailLockMult}R TRAILING FOYDA`
          : `TP1 ${tp1PctLabel} FOYDA + ${isPrecisionExit ? "BE+" : "HIMOYA"}`;
        alerts.push({
          signal: sig,
          eventType: sig.status === "TP1_HIT" ? "TP1_HIT" : "BREAKEVEN",
          livePrice: live,
          pnlPct: sig.finalPnlPct,
          replyToMessageId: sig.telegramMessageId,
          telegramText: [
            `✅ *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — FOYDA BILAN YOPILDI (${exitDesc})*`,
            ``,
            `🕒 Signal vaqti: \`${tashkentSentTime}\``,
            `🎯 Kirish: \`${sig.entryPrice}\` → Qolgan ${remPctLabel} yopilish: \`${sig.stopLossPrice}\``,
            `💰 Joriy narx: \`${live}\``,
            `📈 Sof foyda (${splitLabel}): *${winSign}${sig.finalPnlPct}%*`
          ].join("\n")
        });
        continue;
      }

      // Direct Stop-Loss before TP1
      sig.status = "SL_HIT";
      sig.finalPnlPct = rawSlPnl;
      state.history.unshift(sig);
      changed = true;
      alerts.push({
        signal: sig,
        eventType: "SL_HIT",
        livePrice: live,
        pnlPct: sig.finalPnlPct,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          `🛑 *SIGNAL NATIJASI: ${sig.symbol} (${dirLabel}) — STOP-LOSS (SL) OLINDI*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → SL: \`${sig.stopLossPrice}\``,
          `💰 Joriy narx: \`${live}\``,
          `📉 Natija: *${sig.finalPnlPct}%* (${sig.tradeMode})`
        ].join("\n")
      });
      continue;
    }

    // 4. Check Expiry
    const maxHold = isMa200
      ? MAX_HOLD_MA200_MS
      : sig.tradeMode === "SPOT_1D"
        ? MAX_HOLD_SPOT_1D_MS
        : isMeanRev
          ? PRECISION_80_CONFIG.maxHoldHours * 60 * 60 * 1000
          : isCleanBreakout
            ? PRECISION_BREAKOUT_CONFIG.maxHoldHours * 60 * 60 * 1000
            : sig.tradeMode === "SWING"
              ? MAX_HOLD_SWING_MS
              : MAX_HOLD_INTRADAY_MS;
    if (now - new Date(sig.sentAt).getTime() >= maxHold) {
      sig.status = "EXPIRED";
      sig.closedAt = new Date(now).toISOString();
      sig.runnerPnlPct = pnlPct;
      if (isMa200 && sig.tp2Hit) {
        sig.finalPnlPct = Number((tp1W * tp1Pct + tp2W * tp2Pct + tp3W * pnlPct).toFixed(2));
      } else if (sig.tp1Hit) {
        sig.finalPnlPct = Number((tp1W * tp1Pct + remAfterTp1W * pnlPct).toFixed(2));
      } else {
        sig.finalPnlPct = pnlPct;
      }
      state.history.unshift(sig);
      changed = true;
      const expSign = sig.finalPnlPct >= 0 ? "+" : "";
      alerts.push({
        signal: sig,
        eventType: "EXPIRED",
        livePrice: live,
        pnlPct: sig.finalPnlPct,
        replyToMessageId: sig.telegramMessageId,
        telegramText: [
          `⌛ *SIGNAL MUDDATI TUGADI: ${sig.symbol} (${dirLabel})*`,
          ``,
          `🕒 Signal vaqti: \`${tashkentSentTime}\``,
          `🎯 Kirish: \`${sig.entryPrice}\` → Hozirgi: \`${live}\` (${expSign}${sig.finalPnlPct}%)`,
          `💰 Joriy narx: \`${live}\``
        ].join("\n")
      });
      continue;
    }

    stillActive.push(sig);
  }

  state.active = stillActive;
  while (state.history.length > MAX_HISTORY_RETAINED) {
    const oldest = state.history.pop();
    if (oldest) archiveOverflowItem(oldest);
  }
  if (changed) {
    saveState();
    for (const alert of alerts) {
      upsertTrackedSignalNonBlocking(alert.signal);
    }
  }
  return alerts;
}

export function getWeeklySignalReport(now = Date.now()): SignalWeeklyReport {
  const cutoff = now - SEVEN_DAYS_MS;
  const closed7d = state.history.filter((s) => {
    const ts = new Date(s.closedAt || s.sentAt).getTime();
    return Number.isFinite(ts) && ts >= cutoff;
  });

  let tpCount = 0;
  let beCount = 0;
  let slCount = 0;
  let totalPnl = 0;

  const starMap = new Map<number, { tp: number; be: number; sl: number; pnl: number }>();
  const stratMap = new Map<SignalStrategyType, { tp: number; be: number; sl: number; pnl: number }>();
  const coinMap = new Map<string, Coin24hReportItem>();

  for (const s of closed7d) {
    const pnl = s.finalPnlPct ?? 0;
    let bucket: "TP" | "BE" | "SL" = "BE";
    if (s.status === "SL_HIT") {
      bucket = "SL";
      slCount++;
    } else if (s.status === "BREAKEVEN") {
      bucket = "BE";
      beCount++;
    } else if (s.status === "TP1_HIT" || s.status === "TP2_HIT" || s.status === "TP3_HIT") {
      bucket = "TP";
      tpCount++;
    } else if (pnl > 0) {
      bucket = "TP";
      tpCount++;
    } else if (pnl < 0) {
      bucket = "SL";
      slCount++;
    } else {
      bucket = "BE";
      beCount++;
    }

    totalPnl += pnl;

    const st = s.stars ?? 3;
    const starRow = starMap.get(st) ?? { tp: 0, be: 0, sl: 0, pnl: 0 };
    if (bucket === "TP") starRow.tp++;
    else if (bucket === "SL") starRow.sl++;
    else starRow.be++;
    starRow.pnl += pnl;
    starMap.set(st, starRow);

    const strat: SignalStrategyType =
      s.strategyType ??
      (s.tradeMode === "SPOT_1D"
        ? "SPOT_1D"
        : s.direction === "SHORT"
          ? "RALLY_REJECTION"
          : "PULLBACK_RECLAIM");
    const stratRow = stratMap.get(strat) ?? { tp: 0, be: 0, sl: 0, pnl: 0 };
    if (bucket === "TP") stratRow.tp++;
    else if (bucket === "SL") stratRow.sl++;
    else stratRow.be++;
    stratRow.pnl += pnl;
    stratMap.set(strat, stratRow);

    const c = coinMap.get(s.symbol) ?? { symbol: s.symbol, tp: 0, sl: 0, be: 0, netPnlPct: 0 };
    if (bucket === "TP") c.tp++;
    else if (bucket === "SL") c.sl++;
    else c.be++;
    c.netPnlPct = Number((c.netPnlPct + pnl).toFixed(2));
    coinMap.set(s.symbol, c);
  }

  const total = closed7d.length;
  const accuracyPct = total > 0 ? Number((((tpCount + beCount) / total) * 100).toFixed(1)) : 0;
  const netPnlPct = Number(totalPnl.toFixed(2));

  const byStars: StarTierBreakdownItem[] = [5, 4, 3, 2, 1]
    .filter((k) => starMap.has(k))
    .map((k) => {
      const r = starMap.get(k)!;
      const tot = r.tp + r.be + r.sl;
      return {
        stars: k,
        total: tot,
        tp: r.tp,
        be: r.be,
        sl: r.sl,
        accuracyPct: tot > 0 ? Number((((r.tp + r.be) / tot) * 100).toFixed(1)) : 0,
        netPnlPct: Number(r.pnl.toFixed(2))
      };
    });

  const stratOrder: SignalStrategyType[] = [
    "MEAN_REV_TREND",
    "MA200_RETEST",
    "SPOT_1D",
    "PULLBACK_RECLAIM",
    "RALLY_REJECTION",
    "CLEAN_BREAKOUT"
  ];
  const byStrategy: StrategyBreakdownItem[] = stratOrder
    .filter((k) => stratMap.has(k))
    .map((k) => {
      const r = stratMap.get(k)!;
      const tot = r.tp + r.be + r.sl;
      return {
        strategy: k,
        total: tot,
        tp: r.tp,
        be: r.be,
        sl: r.sl,
        accuracyPct: tot > 0 ? Number((((r.tp + r.be) / tot) * 100).toFixed(1)) : 0,
        netPnlPct: Number(r.pnl.toFixed(2))
      };
    });

  const byCoin = Array.from(coinMap.values()).sort((a, b) => b.netPnlPct - a.netPnlPct);

  const starLines =
    byStars.length > 0
      ? byStars.map(
          (st) =>
            `• ${"⭐".repeat(st.stars)} (${st.stars}/5): ${st.total} ta | ✅ ${st.tp} TP | ⚖️ ${st.be} BE | 🛑 ${st.sl} SL | *${st.accuracyPct}%* (${st.netPnlPct >= 0 ? "+" : ""}${st.netPnlPct}%)`
        )
      : ["• _Oxirgi 7 kunda yopilgan signal yo'q._"];

  const stratLabels: Record<SignalStrategyType, string> = {
    MEAN_REV_TREND: "Precision BB Mean-Rev",
    PULLBACK_RECLAIM: "Pullback-Reclaim",
    RALLY_REJECTION: "Rally-Rejection",
    CLEAN_BREAKOUT: "Clean Breakout",
    SPOT_1D: "Spot 1D Investor",
    MA200_RETEST: "4H MA200/EMA200 Retest"
  };
  const stratLines =
    byStrategy.length > 0
      ? byStrategy.map(
          (st) =>
            `• *${stratLabels[st.strategy]}:* ${st.total} ta | ✅ ${st.tp} | 🛑 ${st.sl} | Aniqlik: *${st.accuracyPct}%* (${st.netPnlPct >= 0 ? "+" : ""}${st.netPnlPct}%)`
        )
      : [];

  const statsSummaryForAi = [
    `7 kunlik jami: ${total} ta signal, TP: ${tpCount}, BE: ${beCount}, SL: ${slCount}, Aniqlik: ${accuracyPct}%, Sof PnL: ${netPnlPct >= 0 ? "+" : ""}${netPnlPct}%`,
    ...byStars.map(
      (st) => `${st.stars} yulduz: ${st.total} ta, aniqlik ${st.accuracyPct}%, PnL ${st.netPnlPct}%`
    ),
    ...byStrategy.map(
      (st) =>
        `${stratLabels[st.strategy]}: ${st.total} ta, aniqlik ${st.accuracyPct}%, PnL ${st.netPnlPct}%`
    )
  ].join("\n");

  const netSign = netPnlPct >= 0 ? "+" : "";
  const formattedTelegramText = [
    `📅 *CRYPTOQUANT-COPILOT — HAFTALIK SAVDO HISOBOTI (7 KUN)*`,
    ``,
    `🎯 *Jami yopilgan:* ${total} ta | *Aniqlik (TP+BE):* ${accuracyPct}%`,
    `✅ *TP:* ${tpCount} | ⚖️ *Breakeven:* ${beCount} | 🛑 *SL:* ${slCount}`,
    `💰 *Haftalik Sof PnL:* *${netSign}${netPnlPct}%*`,
    ``,
    `⭐ *Yulduzlar kesimida:*`,
    ...starLines,
    ...(stratLines.length > 0 ? [``, `🧠 *Strategiyalar kesimida:*`, ...stratLines] : []),
    ``,
    `_"${BRAND_MOTTO}"_`
  ].join("\n");

  return {
    generatedAt: new Date(now).toISOString(),
    total,
    tpCount,
    beCount,
    slCount,
    accuracyPct,
    netPnlPct,
    byStars,
    byStrategy,
    byCoin,
    statsSummaryForAi,
    formattedTelegramText
  };
}

export function get24hSignalReport(now = Date.now()): Signal24hReport {
  const cutoff = now - ONE_DAY_MS;
  const closed24h = state.history.filter((s) => {
    const ts = new Date(s.closedAt || s.sentAt).getTime();
    return Number.isFinite(ts) && ts >= cutoff;
  });
  const activeTp24h = state.active.filter((s) => {
    const ts = new Date(s.sentAt).getTime();
    return s.tp1Hit && Number.isFinite(ts) && ts >= cutoff;
  });

  const combined = [...closed24h, ...activeTp24h];
  let tpCount = 0;
  let slCount = 0;
  let beCount = 0;
  let totalPnl = 0;

  const coinMap = new Map<string, Coin24hReportItem>();

  for (const s of combined) {
    let pnl = s.finalPnlPct ?? 0;
    let bucket: "TP" | "SL" | "BE" = "BE";

    if (s.status === "BREAKEVEN") {
      bucket = "BE";
      beCount++;
      pnl = s.finalPnlPct ?? 0;
    } else if (s.status === "SL_HIT") {
      bucket = "SL";
      slCount++;
      pnl = s.finalPnlPct ?? 0;
    } else if (s.status === "TP3_HIT" || s.status === "TP2_HIT" || s.status === "TP1_HIT") {
      bucket = "TP";
      tpCount++;
      if (s.finalPnlPct !== null) {
        pnl = s.finalPnlPct;
      } else {
        const tp1P = dirPctDiff(s.direction, s.entryPrice, s.tp1Price);
        const tp2P = dirPctDiff(s.direction, s.entryPrice, s.tp2Price);
        pnl = Number((s.tp2Hit ? TP1_WEIGHT * tp1P + TP2_WEIGHT * tp2P : TP1_WEIGHT * tp1P).toFixed(2));
      }
    } else {
      if (pnl > 0) {
        bucket = "TP";
        tpCount++;
      } else if (pnl < 0) {
        bucket = "SL";
        slCount++;
      } else {
        bucket = "BE";
        beCount++;
      }
    }

    totalPnl += pnl;
    const entry = coinMap.get(s.symbol) ?? {
      symbol: s.symbol,
      tp: 0,
      sl: 0,
      be: 0,
      netPnlPct: 0
    };
    if (bucket === "TP") entry.tp += 1;
    else if (bucket === "SL") entry.sl += 1;
    else entry.be += 1;
    entry.netPnlPct = Number((entry.netPnlPct + pnl).toFixed(2));
    coinMap.set(s.symbol, entry);
  }

  const total = combined.length;
  const accuracyPct = total > 0 ? Number((((tpCount + beCount) / total) * 100).toFixed(1)) : 0;
  const netPnlPct = Number(totalPnl.toFixed(2));
  const byCoin = Array.from(coinMap.values()).sort((a, b) => b.netPnlPct - a.netPnlPct);

  const allTime = getSignalTrackerSummary(now);
  const allTimeSign = allTime.totalNetPnlPct >= 0 ? "+" : "";

  let summaryUz: string;
  if (total === 0) {
    summaryUz =
      "So'nggi 24 soatda yopilgan yoki TP1 ga yetgan signallar qayd etilmadi. 5-agent tizimi bozorni faol kuzatmoqda.";
  } else {
    const leader = byCoin[0];
    const leaderSign = leader.netPnlPct >= 0 ? "+" : "";
    summaryUz = `So'nggi 24 soatda ${total} ta signal natijasi qayd etildi: ${tpCount} TP, ${beCount} BE va ${slCount} SL (${accuracyPct}% aniqlik). Eng yaxshi ko'rsatkich ${leader.symbol} (${leaderSign}${leader.netPnlPct}%) juftligida kuzatildi.`;
  }

  const netSign = netPnlPct >= 0 ? "+" : "";
  const coinLines =
    byCoin.length > 0
      ? byCoin
          .slice(0, 12)
          .map((c) => {
            const s = c.netPnlPct >= 0 ? "+" : "";
            return `• \`${c.symbol}\`: ✅ ${c.tp} TP | ⚖️ ${c.be} BE | 🛑 ${c.sl} SL (*${s}${c.netPnlPct}%*)`;
          })
      : ["• _So'nggi 24 soatda yopilgan signal yo'q._"];

  const formattedTelegramText = [
    `📊 *CRYPTOQUANT-COPILOT — 24 SOATLIK SIGNAL HISOBOTI*`,
    ``,
    `🎯 *24s signallar:* ${total} ta | *Aniqlik:* ${accuracyPct}%`,
    `✅ *TP:* ${tpCount} | ⚖️ *Breakeven:* ${beCount} | 🛑 *SL:* ${slCount}`,
    `💰 *24s sof natija:* ${netSign}${netPnlPct}%`,
    `🏆 *Umumiy (barcha vaqt):* ${allTime.closedCount} signal | *Sof PnL:* ${allTimeSign}${allTime.totalNetPnlPct}% | *PF:* ${allTime.profitFactor}`,
    ``,
    `🪙 *Koinlar kesimida (24s):*`,
    ...coinLines,
    ``,
    `📝 *Xulosa:* ${summaryUz}`,
    ``,
    `_"${BRAND_MOTTO}"_`
  ].join("\n");

  return {
    generatedAt: new Date(now).toISOString(),
    total,
    tpCount,
    slCount,
    beCount,
    accuracyPct,
    netPnlPct,
    byCoin,
    summaryUz,
    formattedTelegramText
  };
}

export function getSignalTrackerSummary(now = Date.now()): SignalTrackerSummary {
  const closed = state.history;
  const a = state.archivedTotals;

  let tpCount = a.tpCount;
  let beCount = a.beCount;
  let slCount = a.slCount;
  let expiredCount = a.expiredCount;
  let winsCount = a.winsCount;
  let totalNet = a.totalNetPnlPct;
  let totalRunner = a.totalRunnerPnlPct;
  let grossWin = a.grossWinPct;
  let grossLoss = a.grossLossPct;

  let bestSignal: SignalTrackerSummary["bestSignal"] = null;
  let worstSignal: SignalTrackerSummary["worstSignal"] = null;
  const coinMap = new Map<string, CoinAllTimeReportItem>();

  for (const s of closed) {
    const pnl = s.finalPnlPct ?? 0;
    const runner = s.runnerPnlPct ?? pnl;
    totalNet += pnl;
    totalRunner += runner;
    if (pnl > 0) grossWin += pnl;
    else if (pnl < 0) grossLoss += Math.abs(pnl);

    if (s.tp1Hit || pnl > 0) winsCount += 1;

    let bucket: "TP" | "BE" | "SL" = "BE";
    if (s.status === "SL_HIT") {
      slCount += 1;
      bucket = "SL";
    } else if (s.status === "BREAKEVEN") {
      beCount += 1;
      bucket = "BE";
    } else if (s.status === "TP1_HIT" || s.status === "TP2_HIT" || s.status === "TP3_HIT") {
      tpCount += 1;
      bucket = "TP";
    } else {
      expiredCount += 1;
      if (pnl > 0) {
        tpCount += 1;
        bucket = "TP";
      } else if (pnl < 0) {
        slCount += 1;
        bucket = "SL";
      } else {
        beCount += 1;
        bucket = "BE";
      }
    }

    if (!bestSignal || pnl > bestSignal.finalPnlPct) {
      bestSignal = { symbol: s.symbol, status: s.status, finalPnlPct: pnl, closedAt: s.closedAt };
    }
    if (!worstSignal || pnl < worstSignal.finalPnlPct) {
      worstSignal = { symbol: s.symbol, status: s.status, finalPnlPct: pnl, closedAt: s.closedAt };
    }

    const coin = coinMap.get(s.symbol) ?? { symbol: s.symbol, total: 0, tp: 0, be: 0, sl: 0, netPnlPct: 0 };
    coin.total += 1;
    if (bucket === "TP") coin.tp += 1;
    else if (bucket === "SL") coin.sl += 1;
    else coin.be += 1;
    coin.netPnlPct = Number((coin.netPnlPct + pnl).toFixed(2));
    coinMap.set(s.symbol, coin);
  }

  // Compute max cumulative drawdown chronologically (oldest -> newest)
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (let i = closed.length - 1; i >= 0; i--) {
    equity += closed[i].finalPnlPct ?? 0;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
  }

  const activeLongCount = state.active.filter((s) => s.direction !== "SHORT").length;
  const activeShortCount = state.active.filter((s) => s.direction === "SHORT").length;
  const longClosedCount = closed.filter((s) => s.direction !== "SHORT").length;
  const shortClosedCount = closed.filter((s) => s.direction === "SHORT").length;

  const closedCount = closed.length + a.closedCount;
  const signalWinRatePct = closedCount > 0 ? Number(((winsCount / closedCount) * 100).toFixed(1)) : 0;
  const accuracyPct = closedCount > 0 ? Number((((tpCount + beCount) / closedCount) * 100).toFixed(1)) : 0;
  const totalNetPnlPct = Number(totalNet.toFixed(2));
  const totalRunnerPnlPct = Number(totalRunner.toFixed(2));
  const grossWinPct = Number(grossWin.toFixed(2));
  const grossLossPct = Number(grossLoss.toFixed(2));
  const profitFactor =
    grossLossPct > 0 ? Number((grossWinPct / grossLossPct).toFixed(2)) : grossWinPct > 0 ? 99 : 0;
  const avgPnlPct = closedCount > 0 ? Number((totalNetPnlPct / closedCount).toFixed(2)) : 0;
  const byCoinAllTime = Array.from(coinMap.values()).sort((a1, b1) => b1.netPnlPct - a1.netPnlPct);

  return {
    activeCount: state.active.length,
    activeLongCount,
    activeShortCount,
    atRiskActiveCount: getAtRiskActiveCount(),
    closedCount,
    longClosedCount,
    shortClosedCount,
    winsCount,
    tpCount,
    beCount,
    slCount,
    expiredCount,
    signalWinRatePct,
    accuracyPct,
    totalNetPnlPct,
    totalRunnerPnlPct,
    grossWinPct,
    grossLossPct,
    profitFactor,
    avgPnlPct,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    bestSignal,
    worstSignal,
    byCoinAllTime,
    circuitBreaker: getCircuitBreakerStatus(now),
    activeSignals: state.active,
    recentHistory: closed.slice(0, 20)
  };
}

export function formatAllTimeTrackerTelegramText(now = Date.now()): string {
  const s = getSignalTrackerSummary(now);
  const sign = s.totalNetPnlPct >= 0 ? "+" : "";
  const avgSign = s.avgPnlPct >= 0 ? "+" : "";
  const cbText = s.circuitBreaker.active
    ? `🚨 FAOL (${Math.ceil(s.circuitBreaker.remainingSec / 60)} daq pauza)`
    : `✅ SOKIN (${s.circuitBreaker.recentSlCount}/${s.circuitBreaker.threshold} SL / 2s)`;

  const lines = [
    `🏆 *UMUMIY SIGNAL TRACKER NATIJALARI (BARCHA VAQT)*`,
    `• *Jami yopilgan:* ${s.closedCount} ta (🟢 ${s.longClosedCount} LONG / 🔴 ${s.shortClosedCount} SHORT 1x) | *Faol:* ${s.activeCount} ta`,
    `• *Taqsimot:* ✅ ${s.tpCount} TP | ⚖️ ${s.beCount} BE | 🛑 ${s.slCount} SL`,
    `• *Aniqlik (TP+BE):* ${s.accuracyPct}% | *Profit Factor:* ${s.profitFactor}`,
    `• *Umumiy Sof Natija:* *${sign}${s.totalNetPnlPct}%* (O'rtacha: ${avgSign}${s.avgPnlPct}% | MaxDD: -${s.maxDrawdownPct}%)`,
    `• *SL Circuit Breaker:* ${cbText}`
  ];

  if (s.bestSignal) {
    const bs = s.bestSignal.finalPnlPct >= 0 ? "+" : "";
    lines.push(`• *Eng yaxshi signal:* \`${s.bestSignal.symbol}\` (*${bs}${s.bestSignal.finalPnlPct}%*)`);
  }

  return lines.join("\n");
}

export function resetSignalTrackerForTest(): void {
  state = { active: [], history: [], archivedTotals: emptyArchivedTotals() };
  saveState();
}
