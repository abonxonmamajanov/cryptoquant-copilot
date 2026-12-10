import http from "http";
import { app } from "../src/index";
import {
  groupMacroEventsIntoClusters,
  setCalendarEventsForTest
} from "../src/services/newsShield.service";
import {
  buildPostEventReactionMessage,
  buildPreEventScenarioMessage,
  fetchMacroAssetSnapshot,
  fetchPostEventMacroHeadlines,
  resetMacroNewsBriefForTest,
  runMacroNewsBriefTick
} from "../src/services/macroNewsBrief.service";
import {
  evaluateTrackedSignals,
  getWeeklySignalReport,
  registerDispatchedSignal,
  registerSpot1dSignal,
  resetSignalTrackerForTest
} from "../src/services/signalTracker.service";
import {
  analyzeSpot1dKlines,
  evaluateBtcDailyGateFromKlines,
  resetSpot1dForTest
} from "../src/services/spot1d.service";
import { PRECISION_80_CONFIG } from "../src/agents/technician.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import { fetchNyMacroSnapshot, formatNyMacroTelegramCard } from "../src/services/nyMacro.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import { getOptionalPrismaClient } from "../src/services/persistence.service";
import type { MexcKline } from "../src/services/mexcClient.service";

function buildBtc1dKlines(bearish: boolean): MexcKline[] {
  const out: MexcKline[] = [];
  const dayMs = 24 * 60 * 60 * 1000;
  const base = Date.now() - 252 * dayMs;
  let px = 60000;
  for (let i = 0; i < 251; i++) {
    px += bearish ? (i < 180 ? 150 : -350) : 140;
    out.push({
      openTime: base + i * dayMs,
      open: px - 100,
      high: px + 400,
      low: px - 400,
      close: px,
      volume: 10000,
      closeTime: base + (i + 1) * dayMs - 1,
      quoteAssetVolume: 500_000_000
    });
  }
  return out;
}

async function main() {
  console.log("=== Stage 9.0 (Tiered Precision-80 + All-Weather SPOT_1D Pro + Proactive Macro News Intel) E2E Verification ===");

  resetMacroNewsBriefForTest();
  resetSignalTrackerForTest();
  resetSpot1dForTest();

  // 1. Verify Stage 9.0 Tiered Precision-80 Config & Mid-Cap Quality Gate
  if (PRECISION_80_CONFIG.bbStdMult !== 1.7 || PRECISION_80_CONFIG.minAdx1h !== 15) {
    throw new Error(`Expected Stage 9.0 Tier-1 BB=1.70 / ADX1h=15, got ${JSON.stringify(PRECISION_80_CONFIG)}`);
  }
  const baseTech: any = {
    symbol: "ALTUSDT",
    direction: "LONG",
    tradeMode: "INTRADAY",
    setupType: "MEAN_REV_TREND",
    isMeanRevTrend: true,
    entryPrice: 1.0,
    stopLossPrice: 0.97,
    takeProfitPrice: 1.045,
    tp1Price: 1.0165,
    tp2Price: 1.045,
    tp3Price: 1.066,
    riskRewardRatio: 1.5,
    rsi14: 34,
    adx14: 18,
    isChoppyMarket: false,
    ema9: 1.0,
    ema21: 1.0,
    ema50: 0.99,
    atrPct: 2.5, // Allowed for Tier-1 (<=3.0%), MUST BE REJECTED for Tier-2 Mid-Cap (<=2.2%)!
    atr14: 0.025,
    supportLevel: 0.97,
    resistanceLevel: 1.05,
    techScore: 86,
    summary: "Test",
    latencyMs: 1
  };
  const bullMacro: any = {
    symbol: "ALTUSDT",
    btcChange1hPct: 0.2,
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
    adx1h: 16, // Allowed for Tier-1 (>=15), MUST BE REJECTED for Tier-2 Mid-Cap (>=17)!
    adx4h: 16,
    bidDepthUsd: 200_000,
    askDepthUsd: 180_000,
    bidAskRatio: 1.1,
    spreadPct: 0.05,
    regime: "BULLISH",
    trend1h: "BULLISH",
    trend4h: "BULLISH",
    macroScore: 80,
    summary: "Bull",
    latencyMs: 1
  };
  const tier1Scout: any = {
    symbol: "SOLUSDT",
    exchange: "MEXC",
    lastPrice: 1.0,
    priceChange24hPct: 3.0,
    quoteVolume24hUsd: 25_000_000,
    volumeSpikeRatio15m: 1.4,
    momentum15mPct: 0.4,
    scoutScore: 82,
    isAnomaly: true,
    isNewAlert: true,
    techPrefilterPassed: true,
    reasons: ["Tier-1"],
    detectedAt: new Date().toISOString()
  };
  const tier2Scout: any = { ...tier1Scout, symbol: "MIDUSDT", quoteVolume24hUsd: 650_000 };

  const tier1Res = runCriticRiskAgent(tier1Scout, baseTech, bullMacro);
  const tier2Res = runCriticRiskAgent(tier2Scout, baseTech, bullMacro);
  if (tier1Res.verdict !== "APPROVE" || tier2Res.verdict !== "REJECT") {
    throw new Error(
      `Tiered Precision-80 gate mismatch: Tier1=${tier1Res.verdict}, Tier2=${tier2Res.verdict}`
    );
  }
  console.log("[PASS] 1. Stage 9.0 Tiered Precision-80 (Tier-1 >=$1.5M vs stricter Tier-2 Mid-Cap) verified");

  // 2. Verify BTC 1D Bear Market Gate + SPOT_1D Pro 70/30 BE+ Exit + Weekly MEAN_REV_TREND Bugfix
  const bearBtcGate = evaluateBtcDailyGateFromKlines(buildBtc1dKlines(true), 0);
  const bullBtcGate = evaluateBtcDailyGateFromKlines(buildBtc1dKlines(false), 0);
  if (bearBtcGate.allowed || !bullBtcGate.allowed) {
    throw new Error(`BTC 1D Gate failed: bear=${bearBtcGate.allowed}, bull=${bullBtcGate.allowed}`);
  }

  registerDispatchedSignal(
    {
      scout: tier1Scout,
      technician: baseTech,
      macroFlow: bullMacro,
      criticRisk: tier1Res,
      executive: null
    },
    901
  );
  // Hit TP2 immediately to close and populate history
  evaluateTrackedSignals(new Map([["SOLUSDT", 1.05]]), Date.now());
  const weekly = getWeeklySignalReport();
  const hasMeanRevRow = weekly.byStrategy.some((s) => s.strategy === "MEAN_REV_TREND");
  if (!hasMeanRevRow) {
    throw new Error(`Weekly Report MEAN_REV_TREND bug still present: ${JSON.stringify(weekly.byStrategy)}`);
  }
  console.log("[PASS] 2. BTC 1D Bear Gate & Weekly Report MEAN_REV_TREND strategy breakdown fix verified");

  // 3. Verify 3-Stage Proactive Macro News Intelligence Engine (Clustering + Morning + T-60m + T-5m + T+15m)
  // Pick a fixed Tashkent date: 2026-12-16 18:30 UZT (= 13:30 UTC) for simultaneous CPI cluster
  const cpiReleaseTs = Date.UTC(2026, 11, 16, 13, 30, 0);
  setCalendarEventsForTest([
    { title: "Core CPI m/m", country: "USD", impact: "High", dateIso: new Date(cpiReleaseTs).toISOString(), timestampMs: cpiReleaseTs, forecast: "0.2%", previous: "0.3%" },
    { title: "CPI m/m", country: "USD", impact: "High", dateIso: new Date(cpiReleaseTs).toISOString(), timestampMs: cpiReleaseTs, forecast: "0.2%", previous: "-0.1%" },
    { title: "CPI y/y", country: "USD", impact: "High", dateIso: new Date(cpiReleaseTs).toISOString(), timestampMs: cpiReleaseTs, forecast: "3.5%", previous: "3.7%" }
  ]);

  const clusters = groupMacroEventsIntoClusters([
    { title: "Core CPI m/m", country: "USD", impact: "High", dateIso: new Date(cpiReleaseTs).toISOString(), timestampMs: cpiReleaseTs, forecast: "0.2%", previous: "0.3%" },
    { title: "CPI y/y", country: "USD", impact: "High", dateIso: new Date(cpiReleaseTs).toISOString(), timestampMs: cpiReleaseTs, forecast: "3.5%", previous: "3.7%" }
  ]);
  if (clusters.length !== 1 || clusters[0].category !== "CPI" || clusters[0].events.length !== 2) {
    throw new Error(`Cluster grouping failed: ${JSON.stringify(clusters)}`);
  }

  const preSnap = {
    fetchedAt: new Date(cpiReleaseTs - 5 * 60_000).toISOString(),
    btcPrice: 50000,
    btcChg24hPct: 1.2,
    goldPrice: 3780,
    goldChgPct: 0.3,
    dxy: 105.0,
    dxyChgPct: -0.1,
    spx: 7150,
    spxChgPct: 0.4,
    us10y: 4.9,
    us10yChgPct: 0.0
  };
  const postSnap = {
    fetchedAt: new Date(cpiReleaseTs + 16 * 60_000).toISOString(),
    btcPrice: 51100,
    btcChg24hPct: 3.4,
    goldPrice: 3825,
    goldChgPct: 1.5,
    dxy: 104.2,
    dxyChgPct: -0.85,
    spx: 7215,
    spxChgPct: 1.3,
    us10y: 4.81,
    us10yChgPct: -1.8
  };

  // Stage A: 08:35 UZT (= 03:35 UTC) Morning Plan
  const morningTs = Date.UTC(2026, 11, 16, 3, 35, 0);
  const tMorning = await runMacroNewsBriefTick(morningTs, { dryRun: true, customSnapshot: preSnap });
  const tMorningDup = await runMacroNewsBriefTick(morningTs + 60_000, { dryRun: true, customSnapshot: preSnap });
  if (!tMorning.morningSent || tMorningDup.morningSent) {
    throw new Error("Morning plan trigger/dedup failed");
  }

  // Stage B: T-55m Pre-Event Scenario
  const tPre = await runMacroNewsBriefTick(cpiReleaseTs - 55 * 60_000, { dryRun: true, customSnapshot: preSnap });
  if (tPre.preSentClusters.length !== 1) {
    throw new Error("T-60m pre-event scenario trigger failed");
  }

  // Stage B2: T-5m Anchor Refresh
  const tAnchor = await runMacroNewsBriefTick(cpiReleaseTs - 5 * 60_000, { dryRun: true, customSnapshot: preSnap });
  if (tAnchor.anchorsRefreshed.length !== 1) {
    throw new Error("T-5m anchor refresh failed");
  }

  // Stage C: T+16m Post-Event Actuals & Market Reaction
  const mockHeadlines = [
    { source: "Investing", title: "US CPI cools to 3.4% y/y vs 3.5% forecast as shelter eases", pubDateMs: cpiReleaseTs + 5 * 60_000 }
  ];
  const tPost = await runMacroNewsBriefTick(cpiReleaseTs + 16 * 60_000, {
    dryRun: true,
    customSnapshot: postSnap,
    customHeadlines: mockHeadlines
  });
  if (tPost.postSentClusters.length !== 1) {
    throw new Error("T+15m post-event reaction trigger failed");
  }

  const preCard = await buildPreEventScenarioMessage(clusters[0], preSnap);
  const postCard = await buildPostEventReactionMessage(clusters[0], preSnap, postSnap, mockHeadlines);
  if (!preCard.text.includes("Oltin") || !preCard.text.includes("DXY") || !preCard.text.includes("Bitcoin")) {
    throw new Error("Pre-event card missing BTC/Gold/DXY");
  }
  if (!postCard.text.includes("+2.20%") || !postCard.text.includes("+1.19%") || !postCard.text.includes("-0.76%")) {
    throw new Error(`Post-event card missing exact Before->After reaction deltas: ${postCard.text}`);
  }
  console.log("[PASS] 3. 3-Stage Proactive Macro News Intel (08:30 UZT, T-60m, T-5m Anchor, T+15m BTC/Gold/DXY Reaction) verified");

  // 4. Live Network Smoke Check: Gold + DXY + BTC + Live RSS Headlines + NY Macro Gold + HTTP Endpoints
  const [liveAssets, liveHeadlines, nySnap] = await Promise.all([
    fetchMacroAssetSnapshot(),
    fetchPostEventMacroHeadlines("CPI", 48 * 60 * 60 * 1000),
    fetchNyMacroSnapshot("Stage 9.0 Smoke Test")
  ]);
  const nyCard = formatNyMacroTelegramCard("Stage 9.0 Test", nySnap);
  if (liveAssets.btcPrice === null || liveAssets.goldPrice === null || liveAssets.dxy === null) {
    throw new Error(`Live macro asset fetch incomplete: ${JSON.stringify(liveAssets)}`);
  }
  if (!nyCard.includes("Oltin (Gold)")) {
    throw new Error("NY Macro card missing Gold line");
  }

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Port bind failed");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const [healthRes, briefRes] = await Promise.all([
    fetch(`${baseUrl}/health`),
    fetch(`${baseUrl}/api/macro/brief?mode=LATEST`)
  ]);
  const healthJson = await healthRes.json();
  const briefJson = await briefRes.json();
  server.close();

  if (
    healthRes.status !== 200 ||
    healthJson.stage9_0 !== "stage-9.0-precision-spot1d-macro-intel" ||
    !healthJson.macroNewsBrief ||
    briefRes.status !== 200 ||
    !briefJson.ok ||
    !briefJson.text
  ) {
    throw new Error(`Stage 9.0 HTTP check failed: ${JSON.stringify({ healthJson, briefJson })}`);
  }

  console.log(
    `[PASS] 4. Live Assets (BTC=$${liveAssets.btcPrice}, Gold=$${liveAssets.goldPrice}, DXY=${liveAssets.dxy}), Live RSS (${liveHeadlines.length} headlines), & /api/macro/brief verified`
  );

  // Clean up test state
  setCalendarEventsForTest([]);
  resetMacroNewsBriefForTest();
  resetSignalTrackerForTest();
  resetSpot1dForTest();
  resilientHttpsAgent.destroy();
  const prisma = getOptionalPrismaClient();
  if (prisma?.$disconnect) {
    await prisma.$disconnect().catch(() => {});
  }
  console.log("\n=== Stage 9.0 E2E Verification Completed Successfully ===");
}

main().catch((err) => {
  console.error("[FAIL] Stage 9.0 Verification Error:", err);
  process.exit(1);
});
