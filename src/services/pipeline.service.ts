import { env } from "../config/env";
import { fetchMexcTickers24h, MexcTicker24h } from "./mexcClient.service";
import {
  runScoutScan,
  ScoutCandidate,
  ScoutScanOptions,
  ScoutScanSnapshot
} from "../agents/scout.agent";
import {
  recomputeLevelsForMode,
  runTechnicianAgent,
  TechnicalAnalysisResult
} from "../agents/technician.agent";
import {
  getBtcMacroState,
  runMacroFlowAgent,
  MacroFlowResult
} from "../agents/macroFlow.agent";
import { getDualLeaderState } from "./btcEthBeta.service";
import { runCriticRiskAgent, CriticRiskResult } from "../agents/criticRisk.agent";
import {
  broadcastToExtraSubscribers,
  ExecutiveDispatchResult,
  formatTp1BreakevenCard,
  formatTradeClosedCard,
  runExecutiveAgent,
  sendTelegramPhotoBuffer,
  sendTelegramTextMessage
} from "../agents/executive.agent";
import {
  getDispatchGuardStatus,
  markSignalDispatched,
  recordSymbolStopLoss
} from "./cooldown.service";
import {
  getUnifiedCircuitBreakerStatus,
  recordSignalOutcome as recordWallStreetOutcome
} from "./circuitBreaker.service";
import { OrderFlowReport, runOrderFlowAnalysis } from "./orderFlow.service";
import {
  DemoPortfolioSummary,
  DemoTradeItem,
  evaluateOpenDemoTrades,
  getDemoPortfolioSummary
} from "./demoPortfolio.service";
import { FundamentalReport, runFundamentalShield } from "./fundamental.service";
import {
  DirectionFilter,
  getActiveDirectionFilter,
  getActiveSignalMode,
  SignalMode
} from "./subscription.service";
import {
  attachSlPostMortemToSignal,
  evaluateTrackedSignalsWithWicks,
  getAtRiskActiveCount,
  getSignalTrackerSummary,
  hasActiveSignal,
  registerDispatchedSignal,
  SignalMilestoneAlert
} from "./signalTracker.service";
import { evaluatePriceAlerts } from "./priceAlert.service";
import { evaluateWatchedCoinsDeep, evaluateWatchedCoinsFast } from "./coinWatch.service";
import { pushActivityLog } from "./activityLog.service";
import { getActiveNewsShield } from "./newsShield.service";
import { generateSlPostMortemAi } from "./aiAnalyst.service";
import { getCurrentTradingSession } from "../utils/tradingSession";

export interface EvaluatedSignalRecord {
  scout: ScoutCandidate;
  technician: TechnicalAnalysisResult;
  macroFlow: MacroFlowResult;
  fundamental?: FundamentalReport;
  orderFlow?: OrderFlowReport;
  criticRisk: CriticRiskResult;
  executive: ExecutiveDispatchResult | null;
}

export interface MarketPulseInfo {
  longCandidates: number;
  shortCandidates: number;
  neutralCandidates: number;
  biasUz: string;
}

export interface PipelineRunSnapshot {
  runAt: string;
  durationMs: number;
  activeSignalMode: SignalMode;
  activeDirectionFilter: DirectionFilter;
  marketPulse: MarketPulseInfo;
  scoutSummary: Omit<ScoutScanSnapshot, "candidates">;
  evaluatedCount: number;
  deepAnalyzedCount?: number;
  approvedCount: number;
  rejectedCount: number;
  tp1BreakevenThisRun: DemoTradeItem[];
  closedTradesThisRun: DemoTradeItem[];
  signalAlertsThisRun: SignalMilestoneAlert[];
  signalTrackerSummary: ReturnType<typeof getSignalTrackerSummary>;
  portfolioSummary: DemoPortfolioSummary;
  records: EvaluatedSignalRecord[];
}

export interface FastMonitorResult {
  checkedAt: string;
  durationMs: number;
  tp1BreakevenThisRun: DemoTradeItem[];
  closedTradesThisRun: DemoTradeItem[];
  signalAlertsThisRun: SignalMilestoneAlert[];
  triggeredPriceAlertsCount: number;
  allTickers: MexcTicker24h[];
}

// Stage 8.0 Broad Funnel Limits:
// - Up to 30 pre-filtered technical setups evaluated by Technician (0 extra API calls via Scout cache)
// - Heavy 5-Agent stack (MacroFlow + OI + Fundamental + OrderFlow/Anti-Spoofing) ONLY runs on non-SKIP setups
// - Max 2 top-ranked signals dispatched per 15m candle close to prevent correlated flooding
const MAX_PREFILTER_TO_TECHNICIAN = 35;
const MAX_DISPLAY_FALLBACK = 6;
const MAX_DISPATCH_PER_CANDLE = 2;
const MAX_AT_RISK_ACTIVE_SIGNALS = 5;
const MAX_TOTAL_ACTIVE_SIGNALS = 8;

let latestPipelineSnapshot: PipelineRunSnapshot | null = null;

export function getLatestPipelineSnapshot(): PipelineRunSnapshot | null {
  return latestPipelineSnapshot;
}

/**
 * Stage 8.0 Fast 60-Second Monitor Loop:
 * Uses 1 ticker call + 1m high/low wicks ONLY for open tracked signals (max 6) + Demo Portfolio + Price Alerts.
 */
export async function runFastMonitorCycle(
  preloadedTickers?: MexcTicker24h[]
): Promise<FastMonitorResult> {
  const started = Date.now();
  const allTickers = preloadedTickers ?? (await fetchMexcTickers24h());

  const priceMap = new Map<string, number>();
  for (const ticker of allTickers) {
    priceMap.set(ticker.symbol, ticker.lastPrice);
  }

  const newsShield = getActiveNewsShield();
  if (newsShield.active) {
    pushActivityLog("NEWS", "ALERT", `Macro News Shield FAOL: ${newsShield.eventTitle || "USD News"}`);
  }

  // 1a. Evaluate user's manually opened Demo Portfolio trades
  const tp1BreakevenThisRun: DemoTradeItem[] = [];
  const closedTradesThisRun = evaluateOpenDemoTrades(priceMap, Date.now(), tp1BreakevenThisRun);

  for (const tp1Trade of tp1BreakevenThisRun) {
    pushActivityLog(
      "EXECUTIVE",
      "SUCCESS",
      `Demo ${tp1Trade.symbol} (${tp1Trade.direction}): TP1 urildi, SL himoyaga surildi`
    );
    await sendTelegramTextMessage(formatTp1BreakevenCard(tp1Trade)).catch(() => {});
  }
  for (const closedTrade of closedTradesThisRun) {
    const isWin = (closedTrade.pnlUsd ?? 0) >= 0;
    pushActivityLog(
      "EXECUTIVE",
      isWin ? "SUCCESS" : "WARN",
      `Demo ${closedTrade.symbol} (${closedTrade.direction}) yopildi (${closedTrade.status}): ${closedTrade.pnlPercent ?? 0}%`
    );
    await sendTelegramTextMessage(formatTradeClosedCard(closedTrade)).catch(() => {});
  }

  // 1b. Evaluate ALL dispatched auto-signals with 1m High/Low Wick Precision
  const signalAlertsThisRun = await evaluateTrackedSignalsWithWicks(priceMap);
  for (const alert of signalAlertsThisRun) {
    const lvl = alert.eventType === "SL_HIT" ? "WARN" : "SUCCESS";
    pushActivityLog(
      "TRACKER",
      lvl,
      `${alert.signal.symbol} (${alert.signal.direction}) → ${alert.eventType} (${alert.pnlPct >= 0 ? "+" : ""}${alert.pnlPct}%) @ ${alert.livePrice}`
    );

    let alertMessage = alert.telegramText;
    if (alert.eventType === "SL_HIT") {
      const cb = recordSymbolStopLoss(alert.signal.symbol);
      if (cb.active && cb.reason) {
        pushActivityLog("CRITIC", "ALERT", cb.reason);
      }
      const wsCb = recordWallStreetOutcome("SL");
      if (wsCb.triggeredNow && wsCb.reasonUz) {
        pushActivityLog("CRITIC", "ALERT", wsCb.reasonUz);
        await sendTelegramTextMessage(wsCb.reasonUz).catch(() => {});
      }

      // Stage 8.0 Automatic AI SL Post-Mortem
      try {
        const btcMacro = await getBtcMacroState();
        const pm = await generateSlPostMortemAi({
          symbol: alert.signal.symbol,
          direction: alert.signal.direction,
          entryPrice: alert.signal.entryPrice,
          stopLossPrice: alert.signal.stopLossPrice,
          pnlPct: alert.pnlPct,
          strategyType: alert.signal.strategyType,
          btcChange1hPct: btcMacro.change1hPct,
          sessionLabelUz: getCurrentTradingSession().labelUz
        });
        attachSlPostMortemToSignal(alert.signal.id, pm.text);
        alertMessage = `${alert.telegramText}\n\n🔎 *AI Post-Mortem:* _${pm.text}_`;
      } catch {
        // Non-fatal
      }
    } else if (
      alert.eventType === "TP3_HIT" ||
      (alert.eventType === "TP2_HIT" && alert.signal.closedAt !== null) ||
      (alert.eventType === "TP1_HIT" && alert.signal.closedAt !== null && alert.pnlPct > 0) ||
      (alert.eventType === "EXPIRED" && alert.pnlPct > 0)
    ) {
      recordWallStreetOutcome("WIN");
    } else if (alert.eventType === "BREAKEVEN") {
      recordWallStreetOutcome("BE");
    }

    await sendTelegramTextMessage(alertMessage, alert.replyToMessageId).catch(() => {});
    if (alert.signal.recipientMessageIds && Object.keys(alert.signal.recipientMessageIds).length > 0) {
      await broadcastToExtraSubscribers(alertMessage, {
        replyToMap: alert.signal.recipientMessageIds
      }).catch(() => {});
    }
  }

  // 1c. Evaluate user's custom Price Alerts
  const triggeredPriceAlerts = evaluatePriceAlerts(priceMap);
  for (const pa of triggeredPriceAlerts) {
    pushActivityLog(
      "ALERT",
      "ALERT",
      `Narx eslatmasi ishga tushdi: ${pa.alert.symbol} ${pa.alert.direction} ${pa.alert.targetPrice} (jonli: ${pa.livePrice})`
    );
    await sendTelegramTextMessage(pa.telegramText).catch(() => {});
  }

  // 1d. Stage 8.2: 60s Fast Smart Coin Radar (0 extra API calls — ±X% move & S/R breakout)
  const fastWatchAlerts = evaluateWatchedCoinsFast(priceMap);
  for (const wa of fastWatchAlerts) {
    pushActivityLog("WATCH", wa.severity, wa.summaryLog);
    await sendTelegramTextMessage(wa.telegramCaption, null, wa.replyMarkup).catch(() => {});
  }

  return {
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    tp1BreakevenThisRun,
    closedTradesThisRun,
    signalAlertsThisRun,
    triggeredPriceAlertsCount: triggeredPriceAlerts.length,
    allTickers
  };
}

function buildLightweightSkippedMacro(
  symbol: string,
  btcMacro: Awaited<ReturnType<typeof getBtcMacroState>>
): MacroFlowResult {
  return {
    symbol,
    btcChange1hPct: btcMacro.change1hPct,
    btcTrend1h: btcMacro.trend1h,
    btcTrend4h: btcMacro.trend4h,
    btcAbove4hEma50: btcMacro.above4hEma50,
    above4hEma50: true,
    bidDepthUsd: 0,
    askDepthUsd: 0,
    bidAskRatio: 1,
    spreadPct: 0,
    regime: "NEUTRAL",
    trend1h: "NEUTRAL",
    trend4h: "NEUTRAL",
    exchanges: ["MEXC"],
    macroScore: 50,
    summary: "15m texnik shart bajarilmadi — og'ir API tejaldi",
    latencyMs: 0
  };
}

export function isDailyRolloverQuietWindow(now = Date.now()): boolean {
  if ((process.env.ALLOW_ROLLOVER_DISPATCH ?? "false").toLowerCase() === "true") {
    return false;
  }
  const utcHour = new Date(now).getUTCHours();
  return utcHour >= 22;
}

export async function runFiveAgentPipeline(scoutOptions?: ScoutScanOptions): Promise<{
  scoutSnapshot: ScoutScanSnapshot;
  pipelineSnapshot: PipelineRunSnapshot;
}> {
  const started = Date.now();

  // 1. Run fast monitor pass (1m wick TP/SL, Demo Portfolio, Price Alerts) and reuse tickers
  const monitorRes = await runFastMonitorCycle();
  const { allTickers, tp1BreakevenThisRun, closedTradesThisRun, signalAlertsThisRun } = monitorRes;

  // 2. Stage 9.1/9.2 Adaptive Multi-Tier Scout Scan + Dual BTC/ETH Leader State
  const [scoutSnapshot, dualLeader] = await Promise.all([
    runScoutScan(allTickers, scoutOptions),
    getDualLeaderState().catch(() => null)
  ]);
  pushActivityLog(
    "SCOUT",
    "INFO",
    `Adaptiv voronka tugadi: ${scoutSnapshot.deepScannedCount} ta koin skanerlandi (${scoutSnapshot.prefilterPassedCount ?? 0} ta 15m nomzod, ${scoutSnapshot.durationMs}ms)`
  );

  if (dualLeader && dualLeader.activeLeaderImpulse !== "NONE") {
    const betaHits = scoutSnapshot.candidates.filter((c) => c.leaderImpulseAligned).length;
    pushActivityLog(
      "BETA",
      "INFO",
      `⚡ BTC/ETH impuls (${dualLeader.activeLeaderImpulse}): BTC ${dualLeader.btc.change1hPct >= 0 ? "+" : ""}${dualLeader.btc.change1hPct}% | ETH ${dualLeader.eth.change1hPct >= 0 ? "+" : ""}${dualLeader.eth.change1hPct}% → ${betaHits} ta aloqador beta-nomzod 5-Agentga ustuvor uzatildi`
    );
  }

  // Select all pre-filtered technical setups (prioritizing BTC/ETH impulse-aligned beta coins first), plus top 6 fallback
  const prefiltered = scoutSnapshot.candidates
    .filter((c) => c.techPrefilterPassed)
    .sort((a, b) => {
      const aBeta = a.leaderImpulseAligned ? 1 : 0;
      const bBeta = b.leaderImpulseAligned ? 1 : 0;
      if (aBeta !== bBeta) return bBeta - aBeta;
      return b.scoutScore - a.scoutScore;
    });
  const evaluationPool: ScoutCandidate[] = [
    ...prefiltered.slice(0, MAX_PREFILTER_TO_TECHNICIAN)
  ];
  const poolSet = new Set(evaluationPool.map((c) => c.symbol));
  for (const c of scoutSnapshot.candidates) {
    if (evaluationPool.length >= Math.max(MAX_DISPLAY_FALLBACK, prefiltered.length)) break;
    if (!poolSet.has(c.symbol)) {
      evaluationPool.push(c);
      poolSet.add(c.symbol);
    }
  }

  const activeSignalMode = getActiveSignalMode();
  const activeDirectionFilter = getActiveDirectionFilter();
  const btcMacroCached = await getBtcMacroState();

  const records: EvaluatedSignalRecord[] = [];
  let deepAnalyzedCount = 0;

  // 3. Stage 8.0/9.1 Lazy Inverted Pyramid Execution:
  //    Run Technician FIRST (0 extra API calls from Scout cache).
  //    SKIP coins NEVER waste MacroFlow, Fundamental, or 2.5s Anti-Spoofing OrderFlow API calls!
  for (const candidate of evaluationPool) {
    const rawTechnician = await runTechnicianAgent(candidate);
    const isPrecisionSetup =
      rawTechnician.isMeanRevTrend === true ||
      rawTechnician.setupType === "MEAN_REV_TREND" ||
      rawTechnician.isCleanBreakout === true ||
      rawTechnician.setupType === "CLEAN_BREAKOUT";

    if (
      rawTechnician.direction === "SKIP" ||
      (env.LIVE_STRATEGY_PROFILE === "PRECISION_80" && !isPrecisionSetup)
    ) {
      // Only include up to MAX_DISPLAY_FALLBACK skipped records for Dashboard telemetry
      if (records.length < MAX_DISPLAY_FALLBACK) {
        const lightMacro = buildLightweightSkippedMacro(candidate.symbol, btcMacroCached);
        const criticRisk = runCriticRiskAgent(candidate, rawTechnician, lightMacro);
        if (rawTechnician.direction !== "SKIP") {
          criticRisk.verdict = "REJECT";
          criticRisk.reasons = [
            "Stage 9.1 Dual Precision filtri: faqat 180 kunlik tasdiqlangan MEAN_REV_TREND va PRECISION CLEAN_BREAKOUT signallari yuboriladi"
          ];
        }
        records.push({
          scout: candidate,
          technician: rawTechnician,
          macroFlow: lightMacro,
          criticRisk,
          executive: null
        });
      }
      continue;
    }

    // Direction filter early skip before burning heavy Macro/OrderFlow/Anti-Spoofing calls
    if (
      activeDirectionFilter !== "BOTH" &&
      activeDirectionFilter !== rawTechnician.direction
    ) {
      if (records.length < MAX_DISPLAY_FALLBACK + 4) {
        const lightMacro = buildLightweightSkippedMacro(candidate.symbol, btcMacroCached);
        const criticRisk = runCriticRiskAgent(candidate, rawTechnician, lightMacro);
        criticRisk.verdict = "REJECT";
        criticRisk.reasons = [
          `Faol yo'nalish filtri ${activeDirectionFilter} — ${rawTechnician.direction} o'tkazib yuborildi`
        ];
        records.push({
          scout: candidate,
          technician: rawTechnician,
          macroFlow: lightMacro,
          criticRisk,
          executive: null
        });
      }
      continue;
    }

    deepAnalyzedCount++;

    // Full heavy stack ONLY for real LONG / SHORT setups!
    const [macroFlow, fundamental] = await Promise.all([
      runMacroFlowAgent(candidate.symbol),
      runFundamentalShield(candidate.symbol)
    ]);

    const isLiveSetup =
      rawTechnician.isMeanRevTrend === true ||
      (rawTechnician.direction === "LONG" &&
        (rawTechnician.isPullbackReclaim !== false || rawTechnician.isCleanBreakout === true)) ||
      (rawTechnician.direction === "SHORT" &&
        (rawTechnician.isRallyRejection !== false || rawTechnician.isCleanBreakout === true));
    const dirHint = rawTechnician.direction === "SHORT" ? "SHORT" : "LONG";

    const orderFlow = await runOrderFlowAnalysis(candidate.symbol, isLiveSetup, dirHint);

    const criticRisk = runCriticRiskAgent(
      candidate,
      rawTechnician,
      macroFlow,
      fundamental,
      orderFlow
    );

    const finalTradeMode = criticRisk.tradeMode ?? rawTechnician.tradeMode ?? "INTRADAY";
    const targetWall = orderFlow.degraded
      ? null
      : rawTechnician.direction === "SHORT"
        ? orderFlow.majorBidWallPrice
        : orderFlow.majorAskWallPrice;
    const technician = recomputeLevelsForMode(rawTechnician, finalTradeMode, targetWall);

    pushActivityLog(
      "TECHNICIAN",
      "INFO",
      `${candidate.symbol} [${technician.direction}/${criticRisk.strategyType ?? "SETUP"}]: RSI ${technician.rsi14}, ADX ${technician.adx14}, R:R 1:${technician.riskRewardRatio}, rejim ${finalTradeMode}`
    );
    pushActivityLog(
      "MACRO",
      macroFlow.regime === "BEARISH" || orderFlow.isSpoofingDetected ? "WARN" : "INFO",
      `${candidate.symbol}: 1H/4H ${macroFlow.trend1h}/${macroFlow.trend4h}, BTC ${macroFlow.btcChange1hPct >= 0 ? "+" : ""}${macroFlow.btcChange1hPct}%, OBI ${orderFlow.weightedObiRatio}x | Taker ${orderFlow.takerBuyPct}%${typeof macroFlow.openInterestChange1hPct === "number" ? ` | OI ${macroFlow.openInterestChange1hPct >= 0 ? "+" : ""}${macroFlow.openInterestChange1hPct}%` : ""}${orderFlow.isSpoofingDetected ? " [SPOOFING!]" : ""}`
    );
    pushActivityLog(
      "CRITIC",
      criticRisk.verdict === "APPROVE" ? "SUCCESS" : "WARN",
      `${candidate.symbol} (${technician.direction}): ${criticRisk.verdict} (${criticRisk.confidenceScore}/100) ${criticRisk.longTermStars?.label ?? ""} | Hajm ${criticRisk.suggestedSizeMultiplier.toFixed(1)}x`
    );

    records.push({
      scout: candidate,
      technician,
      macroFlow,
      fundamental,
      orderFlow,
      criticRisk,
      executive: null
    });
  }

  // 4. Rank APPROVED setups by confidenceScore (and stars) and dispatch Top 1–2 per candle
  const approvedRecords = records
    .filter((r) => r.criticRisk.verdict === "APPROVE")
    .sort((a, b) => {
      const scoreDiff = b.criticRisk.confidenceScore - a.criticRisk.confidenceScore;
      if (scoreDiff !== 0) return scoreDiff;
      return (b.criticRisk.longTermStars?.count ?? 0) - (a.criticRisk.longTermStars?.count ?? 0);
    });

  const rolloverQuiet = isDailyRolloverQuietWindow();
  let dispatchedThisCandle = 0;
  for (const record of approvedRecords) {
    const { scout: candidate, technician, macroFlow, fundamental, orderFlow, criticRisk } = record;
    const finalTradeMode = criticRisk.tradeMode ?? technician.tradeMode ?? "INTRADAY";
    const modeAllowed = activeSignalMode === "HYBRID" || activeSignalMode === finalTradeMode;
    const directionAllowed =
      activeDirectionFilter === "BOTH" || activeDirectionFilter === technician.direction;
    const trackerNow = getSignalTrackerSummary();
    const atRiskCount = getAtRiskActiveCount();
    const guard = getDispatchGuardStatus(candidate.symbol);
    const unifiedCb = getUnifiedCircuitBreakerStatus();

    if (unifiedCb.active) {
      criticRisk.reasons.push(
        unifiedCb.reasonUz || "Circuit Breaker faol — yangi signallar pauzada"
      );
    } else if (rolloverQuiet) {
      criticRisk.reasons.push(
        "UTC 22:00–23:59 kunlik yopilish (Daily Rollover) himoyasi faol — bu soatda likvidlik siyrak"
      );
      pushActivityLog(
        "CRITIC",
        "WARN",
        `${candidate.symbol} (${technician.direction}): UTC 22:00–23:59 Daily Rollover himoyasi sabab avto-yuborish to'xtatildi`
      );
    } else if (dispatchedThisCandle >= MAX_DISPATCH_PER_CANDLE) {
      criticRisk.reasons.push(
        `Bitta 15m shamda maksimal ${MAX_DISPATCH_PER_CANDLE} ta eng kuchli signal yuboriladi — korrelyatsiya himoyasi`
      );
    } else if (!directionAllowed) {
      criticRisk.reasons.push(
        `Faol yo'nalish filtri ${activeDirectionFilter} — ${technician.direction} signali o'tkazib yuborildi`
      );
    } else if (!modeAllowed) {
      criticRisk.reasons.push(`Faol rejim ${activeSignalMode} — ${finalTradeMode} signali o'tkazib yuborildi`);
    } else if (hasActiveSignal(candidate.symbol)) {
      criticRisk.reasons.push("Ushbu juftlikda faol signal allaqachon ochiq — dublikat bloklandi");
    } else if (
      atRiskCount >= MAX_AT_RISK_ACTIVE_SIGNALS ||
      trackerNow.activeCount >= MAX_TOTAL_ACTIVE_SIGNALS
    ) {
      criticRisk.reasons.push(
        `Portfel risk limiti to'lgan (${atRiskCount}/${MAX_AT_RISK_ACTIVE_SIGNALS} risk ostida, ${trackerNow.activeCount}/${MAX_TOTAL_ACTIVE_SIGNALS} jami faol)`
      );
    } else if (!guard.allowed) {
      criticRisk.reasons.push(guard.reason || "Cooldown / Circuit Breaker faol — yuborilmadi");
    } else {
      const executive = await runExecutiveAgent(
        candidate,
        technician,
        macroFlow,
        criticRisk,
        fundamental,
        orderFlow
      );
      record.executive = executive;
      dispatchedThisCandle++;
      markSignalDispatched(candidate.symbol);
      registerDispatchedSignal(
        record,
        executive.telegramMessageId,
        executive.recipientMessageIds
      );
      pushActivityLog(
        "EXECUTIVE",
        "SUCCESS",
        `Signal yuborildi: ${candidate.symbol} (${technician.direction === "SHORT" ? "SHORT 1x" : "LONG"} • ${criticRisk.strategyType ?? finalTradeMode}) | Entry ${technician.entryPrice} | SL ${technician.stopLossPrice} | msgId=${executive.telegramMessageId ?? "DRY"}`
      );
    }
  }

  // 4b. Stage 8.2: 15m Deep 5-Agent Smart Coin Radar (only runs if user has watched coins)
  try {
    const deepWatchAlerts = await evaluateWatchedCoinsDeep();
    for (const wa of deepWatchAlerts) {
      pushActivityLog("WATCH", wa.severity, wa.summaryLog);
      if (wa.chartPng) {
        await sendTelegramPhotoBuffer(
          wa.chartPng,
          `${wa.symbol}-watch-15m.png`,
          wa.telegramCaption,
          wa.replyMarkup
        ).catch(() => {});
      } else {
        await sendTelegramTextMessage(wa.telegramCaption, null, wa.replyMarkup).catch(() => {});
      }
    }
  } catch {
    // Non-fatal: never interrupt core 5-Agent pipeline
  }

  const longCandidates = records.filter(
    (r) =>
      r.technician.direction === "LONG" ||
      (r.technician.ema9 > r.technician.ema21 && r.macroFlow.trend1h === "BULLISH")
  ).length;
  const shortCandidates = records.filter(
    (r) =>
      r.technician.direction === "SHORT" ||
      (r.technician.ema9 < r.technician.ema21 && r.macroFlow.trend1h === "BEARISH")
  ).length;
  const neutralCandidates = Math.max(0, records.length - longCandidates - shortCandidates);
  const biasUz =
    longCandidates > shortCandidates
      ? `🟢 LONG ustun (${longCandidates} LONG vs ${shortCandidates} SHORT)`
      : shortCandidates > longCandidates
        ? `🔴 SHORT 1x ustun (${shortCandidates} SHORT vs ${longCandidates} LONG)`
        : `⚖️ Muvozanatli (${longCandidates} LONG / ${shortCandidates} SHORT)`;

  const { candidates: _omit, ...scoutSummary } = scoutSnapshot;
  const approvedCount = approvedRecords.length;
  const rejectedCount = records.length - approvedCount;

  const pipelineSnapshot: PipelineRunSnapshot = {
    runAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    activeSignalMode,
    activeDirectionFilter,
    marketPulse: {
      longCandidates,
      shortCandidates,
      neutralCandidates,
      biasUz
    },
    scoutSummary,
    evaluatedCount: records.length,
    deepAnalyzedCount,
    approvedCount,
    rejectedCount,
    tp1BreakevenThisRun,
    closedTradesThisRun,
    signalAlertsThisRun,
    signalTrackerSummary: getSignalTrackerSummary(),
    portfolioSummary: getDemoPortfolioSummary(),
    records
  };
  latestPipelineSnapshot = pipelineSnapshot;

  return {
    scoutSnapshot,
    pipelineSnapshot
  };
}
