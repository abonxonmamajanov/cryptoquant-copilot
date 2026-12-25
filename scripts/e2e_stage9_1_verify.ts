import http from "http";
import { app } from "../src/index";
import { runScoutScan, ScoutCandidate } from "../src/agents/scout.agent";
import {
  PRECISION_80_CONFIG,
  PRECISION_BREAKOUT_CONFIG,
  recomputeLevelsForMode,
  runTechnicianAgent
} from "../src/agents/technician.agent";
import { MacroFlowResult, runMacroFlowAgent } from "../src/agents/macroFlow.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import { formatTelegramSignalCard, formatTp1BreakevenCard } from "../src/agents/executive.agent";
import { isDailyRolloverQuietWindow } from "../src/services/pipeline.service";
import {
  evaluateTrackedSignals,
  registerDispatchedSignal,
  resetSignalTrackerForTest
} from "../src/services/signalTracker.service";
import {
  evaluateOpenDemoTrades,
  openDemoTradeFromSignal,
  resetDemoPortfolioForTest
} from "../src/services/demoPortfolio.service";
import { runBacktestOnKlines } from "../src/services/backtest.service";
import { runSpot1dScan, resetSpot1dForTest } from "../src/services/spot1d.service";
import { resetCircuitBreakerForTest } from "../src/services/circuitBreaker.service";
import { resetCooldownsForTest } from "../src/services/cooldown.service";
import { setCalendarEventsForTest, setNewsShieldOverrideForTest } from "../src/services/newsShield.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import { getOptionalPrismaClient } from "../src/services/persistence.service";
import type { MexcKline } from "../src/services/mexcClient.service";

function buildBreakoutKlines(direction: "LONG" | "SHORT"): MexcKline[] {
  const klines: MexcKline[] = [];
  const baseTime = Date.now() - 102 * 15 * 60 * 1000;
  let price = 100;
  const sign = direction === "LONG" ? 1 : -1;

  for (let i = 0; i < 98; i++) {
    if (i < 78) {
      price += sign * (i % 3 === 0 ? -0.15 : 0.3);
    } else {
      price += sign * (i % 2 === 0 ? 0.25 : -0.24);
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

  const prev18 = klines.slice(-18);
  const boxEdge =
    direction === "LONG"
      ? Math.max(...prev18.map((k) => k.high))
      : Math.min(...prev18.map((k) => k.low));
  const openB = boxEdge - sign * 0.12;
  const closeB = boxEdge + sign * 0.45;
  klines.push({
    openTime: baseTime + 98 * 15 * 60 * 1000,
    open: openB,
    high: Math.max(openB, closeB) + 0.08,
    low: Math.min(openB, closeB) - 0.08,
    close: closeB,
    volume: 2400,
    closeTime: baseTime + 99 * 15 * 60 * 1000 - 1,
    quoteAssetVolume: 240_000
  });

  klines.push({
    openTime: baseTime + 99 * 15 * 60 * 1000,
    open: closeB,
    high: closeB + 0.05,
    low: closeB - 0.05,
    close: closeB,
    volume: 300,
    closeTime: baseTime + 100 * 15 * 60 * 1000 - 1,
    quoteAssetVolume: 30_000
  });

  return klines;
}

async function main() {
  console.log("=== Stage 9.1 (All-Weather Dual Precision + Adaptive Liquidity Funnel + US-Safe MacroFlow) E2E Verification ===");

  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  resetSignalTrackerForTest();
  resetDemoPortfolioForTest();
  resetSpot1dForTest();
  setNewsShieldOverrideForTest(null);
  setCalendarEventsForTest([]);

  // 1. Live Render-US Safe MacroFlow Verification (Binance Vision Orderbook + MEXC/OKX Funding & OI + 4H EMA50 Separation + MEXC Depth)
  const btcMacro = await runMacroFlowAgent("BTCUSDT");
  if (!btcMacro.exchanges.includes("Binance")) {
    throw new Error(`Expected Binance orderbook via data-api.binance.vision, got exchanges=${JSON.stringify(btcMacro.exchanges)}`);
  }
  if (typeof btcMacro.fundingRatePct !== "number") {
    throw new Error(`Expected live non-null fundingRatePct (MEXC/OKX/Binance fallback), got ${btcMacro.fundingRatePct}`);
  }
  if (typeof btcMacro.openInterestUsd !== "number" || btcMacro.openInterestUsd <= 0) {
    throw new Error(`Expected live positive openInterestUsd (OKX/Binance/MEXC fallback), got ${btcMacro.openInterestUsd}`);
  }
  if (typeof btcMacro.h4DistFromEma50Pct !== "number" || typeof btcMacro.mexcDepthUsd !== "number") {
    throw new Error(`Missing Stage 9.1 MacroFlow metrics: h4Dist=${btcMacro.h4DistFromEma50Pct}, mexcDepth=${btcMacro.mexcDepthUsd}`);
  }
  console.log(
    `[PASS] 1. US-Safe MacroFlow BTCUSDT verified (Exchanges=${btcMacro.exchanges.join("+")}, Funding=${btcMacro.fundingRatePct}%, OI=$${Math.round(btcMacro.openInterestUsd / 1_000_000)}M, 4H_Sep=${btcMacro.h4DistFromEma50Pct}%, MEXC_Depth=$${Math.round(btcMacro.mexcDepthUsd).toLocaleString("en-US")})`
  );

  // 2. Critic Real MEXC Order-Book Depth Wall + 4H EMA50 Separation Guard + Precision Breakout 65/35 BE+ Exit
  const boLongKlines = buildBreakoutKlines("LONG");
  const boEntryPx = boLongKlines[boLongKlines.length - 2].close;
  const baseBoScout: ScoutCandidate = {
    symbol: "ARBUSDT",
    exchange: "MEXC",
    lastPrice: boEntryPx,
    priceChange24hPct: 4.1,
    quoteVolume24hUsd: 260_000, // Low MEXC Spot volume (Global Bridge / Adaptive coin!)
    globalQuoteVolume24hUsd: 9_500_000, // Tier-1 global blue-chip on Binance/Futures
    volumeSpikeRatio15m: 2.2,
    momentum15mPct: 0.9,
    scoutScore: 85,
    isAnomaly: true,
    isNewAlert: true,
    isBreakout15m: true,
    breakoutDirection: "LONG",
    techPrefilterPassed: true,
    reasons: ["Stage 9.1 Precision Breakout test"],
    detectedAt: new Date().toISOString()
  };

  const techBo = await runTechnicianAgent(baseBoScout, undefined, boLongKlines);
  if (
    techBo.direction !== "LONG" ||
    !techBo.isCleanBreakout ||
    techBo.setupType !== "CLEAN_BREAKOUT" ||
    techBo.riskRewardRatio < 1.3
  ) {
    throw new Error(`Stage 9.1 Precision Breakout detection failed: ${JSON.stringify(techBo)}`);
  }

  const healthyMacro: MacroFlowResult = {
    symbol: "ARBUSDT",
    btcChange1hPct: 0.25,
    btcTrend1h: "BULLISH",
    btcTrend4h: "BULLISH",
    btcAbove1hEma50: true,
    btcBelow1hEma50: false,
    btcAbove4hEma50: true,
    btcBelow4hEma50: false,
    above1hEma50: true,
    below1hEma50: false,
    above4hEma50: true,
    below4hEma50: false,
    adx1h: 22,
    adx4h: 24,
    h4DistFromEma50Pct: 5.8,
    mexcDepthUsd: 85_000,
    bidDepthUsd: 300_000,
    askDepthUsd: 220_000,
    bidAskRatio: 1.36,
    spreadPct: 0.06,
    regime: "BULLISH",
    trend1h: "BULLISH",
    trend4h: "BULLISH",
    fundingRatePct: 0.01,
    openInterestUsd: 120_000_000,
    openInterestChange1hPct: 2.5,
    exchanges: ["MEXC", "Binance"],
    macroScore: 83,
    summary: "Strong trend",
    latencyMs: 2
  };

  // 2a. Healthy Global-Bridge blue-chip MUST BE APPROVED
  const approveBo = runCriticRiskAgent(baseBoScout, techBo, healthyMacro);
  if (approveBo.verdict !== "APPROVE" || approveBo.strategyType !== "CLEAN_BREAKOUT") {
    throw new Error(`Expected APPROVE for Global-Bridge Precision Breakout, got ${JSON.stringify(approveBo)}`);
  }

  // 2b. Wash-traded thin MEXC book (<$10K depth) MUST BE REJECTED
  const thinBookRes = runCriticRiskAgent(baseBoScout, techBo, { ...healthyMacro, mexcDepthUsd: 1_400 });
  if (thinBookRes.verdict !== "REJECT" || !thinBookRes.reasons.some((r) => r.includes("$10,000"))) {
    throw new Error(`Real MEXC Order-Book Liquidity Wall failed to block $1,400 thin book: ${JSON.stringify(thinBookRes)}`);
  }

  // 2c. 4H EMA50 Chop Zone (<4.0% separation) MUST BE REJECTED
  const chopH4Res = runCriticRiskAgent(baseBoScout, techBo, { ...healthyMacro, h4DistFromEma50Pct: 1.9 });
  if (chopH4Res.verdict !== "REJECT" || !chopH4Res.reasons.some((r) => r.includes("EMA50"))) {
    throw new Error(`4H Trend Separation Guard failed to block 1.9% chop zone: ${JSON.stringify(chopH4Res)}`);
  }

  // 2d. Verify Precision Breakout 65/35 BE+0.03R Tracker, Demo Portfolio, and Telegram Card labels
  const syncedBo = recomputeLevelsForMode(techBo, "INTRADAY", null);
  const cardText = formatTelegramSignalCard(baseBoScout, syncedBo, healthyMacro, approveBo);
  if (!cardText.includes("65% yopish → SL BE+") || !cardText.includes("35% asosiy")) {
    throw new Error(`Telegram card missing 65/35 BE+ split labels for CLEAN_BREAKOUT: ${cardText}`);
  }

  const record = {
    scout: baseBoScout,
    technician: syncedBo,
    macroFlow: healthyMacro,
    criticRisk: approveBo,
    executive: null
  };
  registerDispatchedSignal(record, 9101);
  const demoTrade = openDemoTradeFromSignal(record);
  if (!demoTrade || demoTrade.strategyType !== "CLEAN_BREAKOUT") {
    throw new Error(`Demo portfolio did not open CLEAN_BREAKOUT trade: ${JSON.stringify(demoTrade)}`);
  }
  const tp1Hits = evaluateTrackedSignals(new Map([["ARBUSDT", syncedBo.tp1Price! + 0.05]]), Date.now());
  if (tp1Hits.length !== 1 || tp1Hits[0].eventType !== "TP1_HIT" || !tp1Hits[0].telegramText.includes("65% yopildi") || !tp1Hits[0].telegramText.includes("BE+")) {
    throw new Error(`SignalTracker CLEAN_BREAKOUT TP1 65% BE+ failed: ${JSON.stringify(tp1Hits)}`);
  }
  const tp1DemoEvents: typeof demoTrade[] = [];
  evaluateOpenDemoTrades(new Map([["ARBUSDT", syncedBo.tp1Price! + 0.05]]), Date.now(), tp1DemoEvents);
  if (tp1DemoEvents.length !== 1 || tp1DemoEvents[0].stopLossPrice <= syncedBo.entryPrice) {
    throw new Error(`DemoPortfolio CLEAN_BREAKOUT did not move SL to BE+ above entry: ${JSON.stringify(tp1DemoEvents)}`);
  }
  const tp1Card = formatTp1BreakevenCard(tp1DemoEvents[0]);
  if (!tp1Card.includes("65%") || !tp1Card.includes("35%") || !tp1Card.includes("BE+")) {
    throw new Error(`TP1 Breakeven card missing 65/35 BE+ labels: ${tp1Card}`);
  }
  const tp2Hits = evaluateTrackedSignals(new Map([["ARBUSDT", syncedBo.tp2Price! + 0.1]]), Date.now());
  if (tp2Hits.length !== 1 || tp2Hits[0].eventType !== "TP2_HIT" || !tp2Hits[0].telegramText.includes("65/35")) {
    throw new Error(`SignalTracker CLEAN_BREAKOUT TP2 65/35 close failed: ${JSON.stringify(tp2Hits)}`);
  }

  console.log(
    `[PASS] 2. Real MEXC Depth Wall ($10K), 4H Sep Guard (>=${PRECISION_BREAKOUT_CONFIG.minH4DistFromEma50Pct}%), & Precision Breakout 65/35 BE+ verified`
  );

  // 3. Daily Rollover Liquidity Guard (UTC 22:00-23:59) + Synchronized Backtest Dual-Engine
  const prevAllow = process.env.ALLOW_ROLLOVER_DISPATCH;
  delete process.env.ALLOW_ROLLOVER_DISPATCH;
  const rollover22 = isDailyRolloverQuietWindow(Date.UTC(2026, 11, 25, 22, 15, 0));
  const rollover23 = isDailyRolloverQuietWindow(Date.UTC(2026, 11, 25, 23, 55, 0));
  const normal14 = isDailyRolloverQuietWindow(Date.UTC(2026, 11, 25, 14, 0, 0));
  if (prevAllow !== undefined) process.env.ALLOW_ROLLOVER_DISPATCH = prevAllow;
  if (!rollover22 || !rollover23 || normal14) {
    throw new Error(`Daily Rollover Guard failed: 22=${rollover22}, 23=${rollover23}, 14=${normal14}`);
  }
  const btRes = runBacktestOnKlines("ARBUSDT", [...boLongKlines, ...boLongKlines.slice(-20)]);
  if (typeof btRes.breakoutTrades !== "number" || typeof btRes.meanRevTrades !== "number") {
    throw new Error(`Backtest dual-engine result invalid: ${JSON.stringify(btRes)}`);
  }
  console.log(
    `[PASS] 3. UTC 22:00-23:59 Daily Rollover Guard & Dual-Engine Backtest (BO=${btRes.breakoutTrades}, MR=${btRes.meanRevTrades}) verified`
  );

  // 4. Live Adaptive Multi-Tier Scout Funnel & Spot 1D Global Bridge Expansion
  const [liveScout, liveSpot1d] = await Promise.all([
    runScoutScan(),
    runSpot1dScan(undefined, false)
  ]);
  if (liveScout.deepScannedCount < 100) {
    throw new Error(`Adaptive Funnel failed to expand universe >= 100 coins! Got deepScannedCount=${liveScout.deepScannedCount}`);
  }
  if (liveSpot1d.eligibleCount < 25) {
    throw new Error(`Spot 1D Global Bridge failed to expand eligible universe >= 25 coins! Got eligibleCount=${liveSpot1d.eligibleCount}`);
  }
  console.log(
    `[PASS] 4. Live Adaptive Funnel verified: Scout scanned ${liveScout.deepScannedCount} coins (${liveScout.prefilterPassedCount ?? 0} dual-precision candidates, ${liveScout.wildcardCount ?? 0} wildcards, ${liveScout.durationMs}ms) | Spot 1D eligible=${liveSpot1d.eligibleCount} coins`
  );

  // 5. /health Stage 9.1 Metadata Verification
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Port bind failed");
  const healthRes = await fetch(`http://127.0.0.1:${addr.port}/health`);
  const healthJson = await healthRes.json();
  server.close();

  if (
    healthRes.status !== 200 ||
    healthJson.stage9_1 !== "stage-9.1-allweather-dual-precision-funnel" ||
    PRECISION_80_CONFIG.minH4DistFromEma50Pct !== 4.0
  ) {
    throw new Error(`/health Stage 9.1 check failed: ${JSON.stringify(healthJson)}`);
  }
  console.log(`[PASS] 5. /health Stage 9.1 metadata (${healthJson.stage9_1}) verified`);

  resetSignalTrackerForTest();
  resetDemoPortfolioForTest();
  resetSpot1dForTest();
  resilientHttpsAgent.destroy();
  const prisma = getOptionalPrismaClient();
  if (prisma) await prisma.$disconnect().catch(() => {});

  console.log("=== Stage 9.1 E2E Verification PASSED 100% ===");
  process.exit(0);
}

main().catch((err) => {
  console.error("[FAIL] Stage 9.1 E2E Verification failed:", err);
  resilientHttpsAgent.destroy();
  process.exit(1);
});
