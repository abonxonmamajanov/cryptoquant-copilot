import fs from "fs";
import path from "path";
import http from "http";
import { app } from "../src/index";
import { runScoutScan, ScoutCandidate } from "../src/agents/scout.agent";
import { runTechnicianAgent, recomputeLevelsForMode } from "../src/agents/technician.agent";
import { runMacroFlowAgent, getOpenInterestSnapshot, MacroFlowResult } from "../src/agents/macroFlow.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import {
  getActiveNewsShield,
  setCalendarEventsForTest,
  setNewsShieldOverrideForTest
} from "../src/services/newsShield.service";
import { analyzeSpot1dKlines, resetSpot1dForTest } from "../src/services/spot1d.service";
import {
  evaluateTrackedSignals,
  getWeeklySignalReport,
  registerDispatchedSignal,
  registerSpot1dSignal,
  resetSignalTrackerForTest
} from "../src/services/signalTracker.service";
import { runBacktestOnKlines } from "../src/services/backtest.service";
import { generateDailyAiSummary, generateSlPostMortemAi, generateWeeklyAiSummary } from "../src/services/aiAnalyst.service";
import { fetchNyMacroSnapshot, formatNyMacroTelegramCard } from "../src/services/nyMacro.service";
import { getUnifiedCircuitBreakerStatus, recordSignalOutcome, resetCircuitBreakerForTest } from "../src/services/circuitBreaker.service";
import { resetCooldownsForTest } from "../src/services/cooldown.service";
import { getOptionalPrismaClient, getPersistenceStatus, persistDualState, readJsonFileSafe } from "../src/services/persistence.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import type { MexcKline } from "../src/services/mexcClient.service";
import type { OrderFlowReport } from "../src/services/orderFlow.service";

function buildBreakoutKlines(direction: "LONG" | "SHORT"): MexcKline[] {
  const klines: MexcKline[] = [];
  const baseTime = Date.now() - 82 * 15 * 60 * 1000;
  let price = 100;
  const sign = direction === "LONG" ? 1 : -1;

  for (let i = 0; i < 78; i++) {
    // 1. Trend phase (bars 0..57) establishes EMA9 > EMA21 > EMA50 (or reverse for SHORT)
    // 2. Consolidation box (bars 58..77) oscillates mildly to cool RSI into 55-63 (LONG) / 37-45 (SHORT)
    if (i < 58) {
      price += sign * (i % 3 === 0 ? -0.15 : 0.32);
    } else {
      price += sign * (i % 2 === 0 ? 0.28 : -0.25);
    }
    const open = price - sign * 0.06;
    const close = price;
    const high = Math.max(open, close) + 0.2;
    const low = Math.min(open, close) - 0.2;
    klines.push({
      openTime: baseTime + i * 15 * 60 * 1000,
      open,
      high,
      low,
      close,
      volume: 1000,
      closeTime: baseTime + (i + 1) * 15 * 60 * 1000 - 1,
      quoteAssetVolume: 100_000
    });
  }

  // Closed breakout candle (index 78): starts above EMA9 and breaks 18-bar box high/low cleanly
  const prev18 = klines.slice(-18);
  const boxEdge =
    direction === "LONG"
      ? Math.max(...prev18.map((k) => k.high))
      : Math.min(...prev18.map((k) => k.low));
  const openB = boxEdge - sign * 0.12;
  const closeB = boxEdge + sign * 0.65;
  klines.push({
    openTime: baseTime + 78 * 15 * 60 * 1000,
    open: openB,
    high: Math.max(openB, closeB) + 0.08,
    low: Math.min(openB, closeB) - 0.08,
    close: closeB,
    volume: 2400,
    closeTime: baseTime + 79 * 15 * 60 * 1000 - 1,
    quoteAssetVolume: 240_000
  });

  // Unfinished open candle (index 79)
  klines.push({
    openTime: baseTime + 79 * 15 * 60 * 1000,
    open: closeB,
    high: closeB + 0.05,
    low: closeB - 0.05,
    close: closeB,
    volume: 300,
    closeTime: baseTime + 80 * 15 * 60 * 1000 - 1,
    quoteAssetVolume: 30_000
  });

  return klines;
}

function buildSpot1dGoldenKlines(): MexcKline[] {
  const klines: MexcKline[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  const baseTime = Date.now() - 252 * dayMs;
  let price = 50;

  for (let i = 0; i < 246; i++) {
    // Secular uptrend (Close > EMA200, ATR ~1.9%) with realistic oscillation
    if (i < 210) {
      price += i % 3 === 0 ? -0.3 : 0.65;
    } else {
      price += i % 2 === 0 ? 1.5 : -1.1;
    }
    const open = price - 0.1;
    const close = price;
    klines.push({
      openTime: baseTime + i * dayMs,
      open,
      high: Math.max(open, close) + 1.0,
      low: Math.min(open, close) - 1.0,
      close,
      volume: 100_000,
      closeTime: baseTime + (i + 1) * dayMs - 1,
      quoteAssetVolume: 10_000_000
    });
  }

  // Crisp 3-day institutional RSI(2) <= 8 dip (RSI(2)=3.28, RSI(14)=40.45, Close >> EMA200)
  for (let d = 0; d < 3; d++) {
    const prev = klines[klines.length - 1].close;
    const next = prev - 2.0;
    klines.push({
      openTime: baseTime + (246 + d) * dayMs,
      open: prev,
      high: prev + 0.3,
      low: next - 0.3,
      close: next,
      volume: 140_000,
      closeTime: baseTime + (247 + d) * dayMs - 1,
      quoteAssetVolume: 14_000_000
    });
  }

  // Unfinished today bar
  const lastClosed = klines[klines.length - 1].close;
  klines.push({
    openTime: baseTime + 249 * dayMs,
    open: lastClosed,
    high: lastClosed + 0.6,
    low: lastClosed - 0.4,
    close: lastClosed + 0.3,
    volume: 40_000,
    closeTime: baseTime + 250 * dayMs - 1,
    quoteAssetVolume: 4_000_000
  });

  return klines;
}

async function main() {
  console.log("=== Stage 8.0 (Variant B — Full Production Quant Engine) E2E Verification Started ===");

  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  resetSignalTrackerForTest();
  resetSpot1dForTest();
  setNewsShieldOverrideForTest(null);

  // 1. Clean Breakout LONG & SHORT detection + Critic approval
  const longKlines = buildBreakoutKlines("LONG");
  const lastLongPrice = longKlines[longKlines.length - 2].close;
  const mockLongScout: ScoutCandidate = {
    symbol: "ETHUSDT",
    exchange: "MEXC",
    lastPrice: lastLongPrice,
    priceChange24hPct: 4.2,
    quoteVolume24hUsd: 80_000_000,
    volumeSpikeRatio15m: 2.4,
    momentum15mPct: 1.0,
    scoutScore: 86,
    isAnomaly: true,
    isNewAlert: true,
    isBreakout15m: true,
    breakoutDirection: "LONG",
    techPrefilterPassed: true,
    reasons: ["Stage 8.0 Clean Breakout LONG test"],
    detectedAt: new Date().toISOString()
  };

  const techLong = await runTechnicianAgent(mockLongScout, undefined, longKlines);
  if (techLong.direction !== "LONG" || !techLong.isCleanBreakout || techLong.setupType !== "CLEAN_BREAKOUT") {
    throw new Error(`Clean Breakout LONG failed: ${JSON.stringify(techLong)}`);
  }
  const bullMacro: MacroFlowResult = {
    symbol: "ETHUSDT",
    btcChange1hPct: 0.4,
    btcTrend1h: "BULLISH",
    btcTrend4h: "BULLISH",
    btcAbove4hEma50: true,
    above1hEma50: true,
    above4hEma50: true,
    below4hEma50: false,
    bidDepthUsd: 400_000,
    askDepthUsd: 250_000,
    bidAskRatio: 1.6,
    spreadPct: 0.03,
    regime: "BULLISH",
    trend1h: "BULLISH",
    trend4h: "BULLISH",
    fundingRatePct: 0.01,
    openInterestUsd: 500_000_000,
    openInterestChange1hPct: 3.1,
    exchanges: ["MEXC", "Binance"],
    macroScore: 84,
    summary: "Bullish macro + OI inflow",
    latencyMs: 3
  };
  const bullOrderFlow: OrderFlowReport = {
    symbol: "ETHUSDT",
    midPrice: lastLongPrice,
    weightedObiRatio: 1.55,
    weightedBidsUsd: 350_000,
    weightedAsksUsd: 225_000,
    takerBuyUsd: 310_000,
    takerSellUsd: 190_000,
    takerBuyPct: 62,
    cvdUsd: 120_000,
    majorBidWallPrice: lastLongPrice * 0.98,
    majorBidWallUsd: 180_000,
    majorAskWallPrice: lastLongPrice * 1.045,
    majorAskWallUsd: 160_000,
    isSpoofingDetected: false,
    spoofReasonUz: null,
    spoofChecked: true,
    degraded: false,
    latencyMs: 2500
  };
  const criticLong = runCriticRiskAgent(mockLongScout, techLong, bullMacro, undefined, bullOrderFlow);
  if (criticLong.verdict !== "APPROVE" || criticLong.strategyType !== "CLEAN_BREAKOUT") {
    throw new Error(`Critic failed to approve Clean Breakout LONG: ${JSON.stringify(criticLong)}`);
  }

  // SHORT Clean Breakdown check
  const shortKlines = buildBreakoutKlines("SHORT");
  const lastShortPrice = shortKlines[shortKlines.length - 2].close;
  const mockShortScout: ScoutCandidate = {
    ...mockLongScout,
    symbol: "AVAXUSDT",
    lastPrice: lastShortPrice,
    priceChange24hPct: -4.5,
    momentum15mPct: -1.1,
    breakoutDirection: "SHORT"
  };
  const techShort = await runTechnicianAgent(mockShortScout, undefined, shortKlines);
  if (techShort.direction !== "SHORT" || !techShort.isCleanBreakout) {
    throw new Error(`Clean Breakdown SHORT failed: ${JSON.stringify(techShort)}`);
  }
  console.log(
    `[PASS] 1. Clean Breakout LONG (${techLong.rsi14} RSI, score ${criticLong.confidenceScore}/100) & SHORT Breakdown verified`
  );

  // 2. Live MacroFlow 1H/4H limit=120 & Binance Futures Open Interest (OI)
  const btcMacroFlow = await runMacroFlowAgent("BTCUSDT");
  const oiSnap = await getOpenInterestSnapshot("BTCUSDT");
  if (typeof btcMacroFlow.above1hEma50 !== "boolean" || typeof btcMacroFlow.above4hEma50 !== "boolean") {
    throw new Error(`MacroFlow EMA50 flags missing: ${JSON.stringify(btcMacroFlow)}`);
  }
  console.log(
    `[PASS] 2. Live BTCUSDT MacroFlow (1H/4H: ${btcMacroFlow.trend1h}/${btcMacroFlow.trend4h}, above1hEma50=${btcMacroFlow.above1hEma50}, OI=${oiSnap.oiUsd ?? "N/A"}, OI_1h=${oiSnap.change1hPct ?? "N/A"}%) verified`
  );

  // 3. Automatic Macro News Shield ±30m calendar blocking
  const now = Date.now();
  setCalendarEventsForTest([
    {
      title: "US CPI m/m",
      country: "USD",
      impact: "High",
      dateIso: new Date(now + 15 * 60 * 1000).toISOString(),
      timestampMs: now + 15 * 60 * 1000,
      forecast: "0.3%"
    }
  ]);
  const activeShield = getActiveNewsShield(now);
  if (!activeShield.active || activeShield.source !== "AUTO_CALENDAR" || !activeShield.eventTitle?.includes("CPI")) {
    throw new Error(`Auto News Shield failed to activate within ±30m: ${JSON.stringify(activeShield)}`);
  }
  const blockedDuringNews = runCriticRiskAgent(mockLongScout, techLong, bullMacro, undefined, bullOrderFlow);
  if (blockedDuringNews.verdict !== "REJECT") {
    throw new Error("Critic failed to block signal during active Auto News Shield");
  }
  // Clear calendar event
  setCalendarEventsForTest([]);
  const quietShield = getActiveNewsShield(now);
  if (quietShield.active) {
    throw new Error("Auto News Shield did not clear after event removed");
  }
  console.log(`[PASS] 3. Automatic USD Macro News Shield (±30m CPI gate) verified`);

  // 4. 1D Spot Investor Pro Analyzer (Stage 9.0 All-Weather RSI(2) Pullback)
  const spotKlines = buildSpot1dGoldenKlines();
  const spotLivePrice = spotKlines[spotKlines.length - 1].close;
  const spotCandidate = analyzeSpot1dKlines("LINKUSDT", spotKlines, 42_000_000, "✅ Sog'lom", spotLivePrice);
  if (
    !spotCandidate ||
    spotCandidate.entryPrice <= spotCandidate.ema200 ||
    spotCandidate.rsi2 > 8 ||
    spotCandidate.stopLossPct < 5 ||
    spotCandidate.stopLossPct > 7.1
  ) {
    throw new Error(`1D Spot Investor Pro analyzer failed: ${JSON.stringify(spotCandidate)}`);
  }
  registerSpot1dSignal(spotCandidate, 501);
  console.log(
    `[PASS] 4. 1D Spot Investor Pro Scanner verified (${spotCandidate.symbol} Entry=${spotCandidate.entryPrice} > EMA200=${spotCandidate.ema200}, RSI2=${spotCandidate.rsi2}, SL=-${spotCandidate.stopLossPct}%)`
  );

  // 5. 1m High/Low Wick Detection in Signal Tracker + Weekly Star/Strategy Breakdown
  const syncedLong = recomputeLevelsForMode(techLong, "INTRADAY", null);
  registerDispatchedSignal(
    {
      scout: mockLongScout,
      technician: syncedLong,
      macroFlow: bullMacro,
      criticRisk: criticLong,
      executive: null
    },
    502
  );
  // Last price is below TP1, BUT 1m candle high wicked above TP1!
  const wickRange = new Map([
    [
      "ETHUSDT",
      {
        high: (syncedLong.tp1Price ?? syncedLong.entryPrice * 1.05) + 0.2,
        low: syncedLong.entryPrice,
        last: syncedLong.entryPrice + 0.1
      }
    ]
  ]);
  const wickAlerts = evaluateTrackedSignals(new Map([["ETHUSDT", syncedLong.entryPrice + 0.1]]), Date.now(), wickRange);
  if (wickAlerts.length !== 1 || wickAlerts[0].eventType !== "TP1_HIT") {
    throw new Error(`1m Wick TP1 detection failed: ${JSON.stringify(wickAlerts)}`);
  }
  // Next bar hits TP2 via wick
  const tp2Wick = new Map([
    [
      "ETHUSDT",
      {
        high: (syncedLong.tp2Price ?? syncedLong.entryPrice * 1.1) + 0.2,
        low: syncedLong.entryPrice + 0.2,
        last: syncedLong.entryPrice + 0.5
      }
    ]
  ]);
  const tp2Alerts = evaluateTrackedSignals(new Map([["ETHUSDT", syncedLong.entryPrice + 0.5]]), Date.now(), tp2Wick);
  if (tp2Alerts.length !== 1 || tp2Alerts[0].eventType !== "TP2_HIT") {
    throw new Error(`1m Wick TP2 detection failed: ${JSON.stringify(tp2Alerts)}`);
  }
  const weeklyReport = getWeeklySignalReport();
  if (weeklyReport.total < 1 || weeklyReport.byStars.length === 0 || weeklyReport.byStrategy.length === 0) {
    throw new Error(`Weekly Star/Strategy report incomplete: ${JSON.stringify(weeklyReport)}`);
  }
  console.log(
    `[PASS] 5. 1m High/Low Wick Tracker + Weekly Stars/Strategy Report verified (${weeklyReport.byStrategy[0].strategy}, ${weeklyReport.byStars[0].stars}★)`
  );

  // 6. Synchronized Backtest (Stage 6.2/8.0 Dual-Direction + ADX + 60/40)
  const btRes = runBacktestOnKlines("ETHUSDT", [...longKlines, ...longKlines.slice(-20)]);
  if (typeof btRes.longTrades !== "number" || typeof btRes.shortTrades !== "number" || typeof btRes.breakoutTrades !== "number") {
    throw new Error(`Synchronized backtest shape mismatch: ${JSON.stringify(btRes)}`);
  }
  console.log(
    `[PASS] 6. Synchronized Backtest Engine verified (Candles=${btRes.candlesAnalyzed}, Total=${btRes.totalTrades}, Breakout=${btRes.breakoutTrades})`
  );

  // 7. Unified Circuit Breaker + Dual-Mode Persistence + Gemini AI Graceful Fallback
  recordSignalOutcome("SL");
  recordSignalOutcome("SL");
  recordSignalOutcome("SL");
  const uCb = getUnifiedCircuitBreakerStatus();
  if (!uCb.active || uCb.consecutiveLosses < 3) {
    throw new Error(`Unified Circuit Breaker failed to activate: ${JSON.stringify(uCb)}`);
  }
  resetCircuitBreakerForTest();

  persistDualState("stage8_test_probe", "stage8_test_probe.json", { ok: true, ts: now });
  const readBack = readJsonFileSafe<{ ok: boolean; ts: number }>("stage8_test_probe.json");
  if (!readBack?.ok) {
    throw new Error("Atomic JSON dual persistence round-trip failed");
  }
  const pStatus = getPersistenceStatus();
  const [dailyAi, weeklyAi, slAi] = await Promise.all([
    generateDailyAiSummary("24s: 3 TP, 1 SL"),
    generateWeeklyAiSummary("7d: 5★ 85%"),
    generateSlPostMortemAi({
      symbol: "ETHUSDT",
      direction: "LONG",
      entryPrice: 3000,
      stopLossPrice: 2940,
      pnlPct: -2.0,
      btcChange1hPct: -0.7
    })
  ]);
  if (!dailyAi.text || !weeklyAi.text || !slAi.text) {
    throw new Error("AI Analyst summaries returned empty text");
  }
  console.log(
    `[PASS] 7. Unified Circuit Breaker, Dual Persistence (${pStatus.mode}), & AI Analyst verified`
  );

  // 8. Broad TOP-300 Scout Funnel (sampled live check with maxPrimary=40 for fast E2E) + NY Macro + HTTP Endpoints
  const broadSample = await runScoutScan(undefined, { maxPrimary: 40, wildcardSlots: 5 });
  if (broadSample.deepScannedCount < 25) {
    throw new Error(`Broad Scout sample too small: ${broadSample.deepScannedCount}`);
  }
  const nySnap = await fetchNyMacroSnapshot("Stage 8.0 Test Macro");
  const nyCard = formatNyMacroTelegramCard("Stage 8.0 Test", nySnap);
  if (!nyCard.includes("S&P 500") || !nyCard.includes("DXY")) {
    throw new Error("NY Macro card formatting invalid");
  }

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const [healthRes, weeklyRes, newsRes] = await Promise.all([
    fetch(`${baseUrl}/health`),
    fetch(`${baseUrl}/api/signals/weekly`),
    fetch(`${baseUrl}/api/macro/news`)
  ]);
  const healthJson = await healthRes.json();
  const weeklyJson = await weeklyRes.json();
  const newsJson = await newsRes.json();
  server.close();

  if (
    healthRes.status !== 200 ||
    healthJson.stage8 !== "stage-8.0-production-quant-engine" ||
    !healthJson.persistence ||
    !healthJson.unifiedCircuitBreaker ||
    !healthJson.spot1dModule ||
    weeklyRes.status !== 200 ||
    typeof weeklyJson.accuracyPct !== "number" ||
    newsRes.status !== 200 ||
    !Array.isArray(newsJson.upcomingEvents)
  ) {
    throw new Error(`Stage 8.0 HTTP endpoints check failed: ${JSON.stringify({ healthJson, weeklyJson, newsJson })}`);
  }

  console.log(
    `[PASS] 8. Broad Scout (${broadSample.deepScannedCount} scanned in ${broadSample.durationMs}ms), NY Macro (SPX=${nySnap.spx ?? "N/A"}, DXY=${nySnap.dxy ?? "N/A"}), & Stage 8.0 APIs verified`
  );

  // Clean up test state
  resetSignalTrackerForTest();
  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  const probeFile = path.join(process.cwd(), "data", "stage8_test_probe.json");
  if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
  resilientHttpsAgent.destroy();
  const prisma = getOptionalPrismaClient();
  if (prisma?.$disconnect) {
    await prisma.$disconnect().catch(() => {});
  }
  console.log("=== Stage 8.0 E2E Verification Completed Successfully ===");
}

main().catch((err) => {
  console.error("[FAIL] Stage 8.0 Verification Error:", err);
  process.exit(1);
});
