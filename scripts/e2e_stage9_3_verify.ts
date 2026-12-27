import http from "http";
import { app } from "../src/index";
import {
  computeSpotTakerFlowFromBinanceRows,
  fetchSpotTakerFlowSnapshot,
  formatSmartFlowTelegramReport,
  getHyperliquidPerpsMap,
  runSmartFlowRadarScan,
  setSpotFlowForTest
} from "../src/services/smartMoneyFlow.service";
import {
  checkExchangeCaution,
  getExchangeCautionSummary,
  refreshExchangeCautionRegistry,
  setExchangeCautionForTest
} from "../src/services/exchangeCaution.service";
import { runFundamentalShield } from "../src/services/fundamental.service";
import { MacroFlowResult, runMacroFlowAgent } from "../src/agents/macroFlow.agent";
import { ScoutCandidate } from "../src/agents/scout.agent";
import { TechnicianResult } from "../src/agents/technician.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import { resetCircuitBreakerForTest } from "../src/services/circuitBreaker.service";
import { resetCooldownsForTest } from "../src/services/cooldown.service";
import { setCalendarEventsForTest, setNewsShieldOverrideForTest } from "../src/services/newsShield.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import { getOptionalPrismaClient } from "../src/services/persistence.service";

function buildMockScout(symbol = "SOLUSDT", isLong = true): ScoutCandidate {
  return {
    symbol,
    exchange: "MEXC",
    lastPrice: 150,
    priceChange24hPct: isLong ? 4.2 : -4.2,
    quoteVolume24hUsd: 45_000_000,
    globalQuoteVolume24hUsd: 250_000_000,
    volumeSpikeRatio15m: 2.3,
    momentum15mPct: isLong ? 0.85 : -0.85,
    scoutScore: 86,
    isAnomaly: true,
    isNewAlert: true,
    techPrefilterPassed: true,
    leaderGroup: "BTC_BETA",
    leaderImpulseAligned: true,
    reasons: ["Stage 9.3 E2E Test"],
    detectedAt: new Date().toISOString()
  };
}

function buildMockTech(direction: "LONG" | "SHORT", setupType: "MEAN_REV_TREND" | "CLEAN_BREAKOUT" = "MEAN_REV_TREND"): TechnicianResult {
  const isLong = direction === "LONG";
  const isBreakout = setupType === "CLEAN_BREAKOUT";
  return {
    symbol: "SOLUSDT",
    direction,
    setupType,
    isMeanRevTrend: !isBreakout,
    isCleanBreakout: isBreakout,
    isPullbackReclaim: false,
    isRallyRejection: false,
    rsi14: isBreakout ? (isLong ? 58 : 42) : isLong ? 48 : 52,
    ema9: 150,
    ema21: isLong ? 148.5 : 151.5,
    ema50: isLong ? 145 : 155,
    atr14: 1.8,
    adx14: 26,
    entryPrice: 150,
    stopLossPrice: isLong ? 147 : 153,
    tp1Price: isLong ? 151.95 : 148.05,
    tp2Price: isLong ? 154.8 : 145.2,
    riskRewardRatio: 1.6,
    techScore: 84,
    summary: "Stage 9.3 synthetic setup",
    latencyMs: 1
  };
}

function buildMockMacro(
  direction: "LONG" | "SHORT",
  overrides: Partial<MacroFlowResult> = {}
): MacroFlowResult {
  const isLong = direction === "LONG";
  const reg = isLong ? "BULLISH" : "BEARISH";
  return {
    symbol: "SOLUSDT",
    btcChange1hPct: isLong ? 0.6 : -0.6,
    btcTrend1h: reg,
    btcTrend4h: reg,
    btcAbove1hEma50: isLong,
    btcBelow1hEma50: !isLong,
    btcAbove4hEma50: isLong,
    btcBelow4hEma50: !isLong,
    ethChange1hPct: isLong ? 0.7 : -0.7,
    ethTrend1h: reg,
    ethTrend4h: reg,
    ethAbove1hEma50: isLong,
    ethBelow1hEma50: !isLong,
    ethAbove4hEma50: isLong,
    ethBelow4hEma50: !isLong,
    leaderGroup: "BTC_BETA",
    leaderImpulseActive: true,
    leaderImpulseDir: reg,
    leaderBadgeUz: "₿ BTC-Beta",
    above1hEma50: isLong,
    below1hEma50: !isLong,
    above4hEma50: isLong,
    below4hEma50: !isLong,
    adx1h: 25,
    adx4h: 26,
    h4DistFromEma50Pct: 5.5,
    mexcDepthUsd: 180_000,
    bidDepthUsd: 250_000,
    askDepthUsd: 250_000,
    bidAskRatio: isLong ? 1.2 : 0.85,
    spreadPct: 0.04,
    regime: reg,
    trend1h: reg,
    trend4h: reg,
    fundingRatePct: 0.005,
    openInterestChange15mPct: 0.3,
    openInterestChange30mPct: 0.5,
    openInterestChange1hPct: 0.8,
    spotBuyPct15m: isLong ? 56 : 44,
    spotBuyPct1h: isLong ? 55 : 45,
    spotBuyPct12h: isLong ? 54 : 46,
    spotDelta15mUsd: isLong ? 120_000 : -120_000,
    spotDelta12hUsd: isLong ? 2_500_000 : -2_500_000,
    spotVol24hUsd: 80_000_000,
    spotDelta12hPctVol24: isLong ? 3.1 : -3.1,
    spotFlowBadgeUz: isLong ? "💰 Spot +3.1% Vol24 (15m Buy 56%)" : "🔻 Spot -3.1% Vol24 (15m Buy 44%)",
    exchanges: ["MEXC", "Binance"],
    macroScore: 82,
    summary: "Stage 9.3 mock macro",
    latencyMs: 1,
    ...overrides
  };
}

async function main() {
  console.log("=== Stage 9.3 (Smart Money Flow + Multi-Exchange Caution Shield) E2E Verification ===");

  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  setNewsShieldOverrideForTest(null);
  setCalendarEventsForTest([]);
  setExchangeCautionForTest(null);
  setSpotFlowForTest(null);

  // 1. Pure Zero-Lookahead Spot Taker Flow & #CEXTrack Anomaly Unit Check + Live Binance Vision BTCUSDT
  const syntheticRows: unknown[][] = [];
  const barMs = 15 * 60 * 1000;
  const t0 = Date.now() - 97 * barMs;
  for (let i = 0; i < 96; i++) {
    const isLastClosed = i === 95;
    const qVol = isLastClosed ? 6_000_000 : 1_000_000;
    const tbVol = isLastClosed ? 4_500_000 : 520_000; // 75% buyer dominance + ~5.9% of 24h Vol -> #CEXTrack BUY!
    syntheticRows.push([t0 + i * barMs, "100", "102", "99", "101", "10000", t0 + (i + 1) * barMs - 1, String(qVol), 100, "5000", String(tbVol)]);
  }
  // Forming 97th candle with opposite extreme (MUST be ignored by zero-lookahead!)
  syntheticRows.push([t0 + 96 * barMs, "101", "101", "95", "96", "50000", t0 + 97 * barMs - 1, "50000000", 500, "1000", "100000"]);

  const pureFlow = computeSpotTakerFlowFromBinanceRows("TESTUSDT", syntheticRows);
  if (!pureFlow || pureFlow.spotBuyPct15m !== 75 || !pureFlow.isCexTrackAnomaly || pureFlow.anomalyDirection !== "BUY") {
    throw new Error(`Zero-lookahead Spot Taker Flow unit test failed: ${JSON.stringify(pureFlow)}`);
  }

  const liveBtcFlow = await fetchSpotTakerFlowSnapshot("BTCUSDT", true);
  if (
    !liveBtcFlow ||
    liveBtcFlow.spotVol24hUsd < 10_000_000 ||
    liveBtcFlow.spotBuyPct15m < 0 ||
    liveBtcFlow.spotBuyPct15m > 100 ||
    !Number.isFinite(liveBtcFlow.spotDelta12hPctVol24)
  ) {
    throw new Error(`Live BTCUSDT Spot Taker Flow failed: ${JSON.stringify(liveBtcFlow)}`);
  }
  console.log(
    `[PASS] 1. Spot Net Taker Flow verified (Zero-lookahead #CEXTrack OK | Live BTCUSDT: 15m Buy ${liveBtcFlow.spotBuyPct15m}%, 12h Delta ${liveBtcFlow.spotDelta12hPctVol24}% Vol24, 24h Vol $${(liveBtcFlow.spotVol24hUsd / 1e6).toFixed(1)}M)`
  );

  // 2. Live Hyperliquid Perps Batch OI (single-call 200+ coins)
  const hlMap = await getHyperliquidPerpsMap(true);
  const hlBtc = hlMap.get("BTCUSDT");
  if (hlMap.size < 100 || !hlBtc || hlBtc.oiUsd < 100_000_000 || hlBtc.markPx < 1000) {
    throw new Error(`Hyperliquid batch OI failed: size=${hlMap.size}, BTC=${JSON.stringify(hlBtc)}`);
  }
  console.log(
    `[PASS] 2. Live Hyperliquid Perps OI verified (${hlMap.size} perps | BTC OI $${(hlBtc.oiUsd / 1e9).toFixed(2)}B @ $${hlBtc.markPx.toFixed(0)})`
  );

  // 3. Live runMacroFlowAgent("BTCUSDT") includes Stage 9.3 Spot Flow + Fast 15m/30m OI
  const liveMacro = await runMacroFlowAgent("BTCUSDT");
  if (
    typeof liveMacro.spotBuyPct15m !== "number" ||
    typeof liveMacro.spotDelta12hPctVol24 !== "number" ||
    !liveMacro.spotFlowBadgeUz
  ) {
    throw new Error(`Live runMacroFlowAgent missing Stage 9.3 Spot Flow fields: ${JSON.stringify(liveMacro)}`);
  }
  console.log(
    `[PASS] 3. Live MacroFlowAgent verified (BTC Spot15m=${liveMacro.spotBuyPct15m}%, 12hDelta=${liveMacro.spotDelta12hPctVol24}%, OI 15m/30m/1h=${liveMacro.openInterestChange15mPct ?? "n/a"}%/${liveMacro.openInterestChange30mPct ?? "n/a"}%/${liveMacro.openInterestChange1hPct ?? "n/a"}%)`
  );

  // 4. CriticRisk Stage 9.3 Spot Smart Flow Guard + Fast 15m/30m OI Confluence
  const scoutLong = buildMockScout("SOLUSDT", true);
  const techLongMr = buildMockTech("LONG", "MEAN_REV_TREND");
  const scoutShort = buildMockScout("SOLUSDT", false);
  const techShortMr = buildMockTech("SHORT", "MEAN_REV_TREND");
  const techLongBo = buildMockTech("LONG", "CLEAN_BREAKOUT");

  const rLongDump15m = runCriticRiskAgent(scoutLong, techLongMr, buildMockMacro("LONG", { spotBuyPct15m: 36 }));
  if (rLongDump15m.verdict !== "REJECT" || !rLongDump15m.reasons.some((r) => r.includes("Spot Smart Flow Guard"))) {
    throw new Error(`Expected LONG blocked on 15m Spot dump (36%), got: ${JSON.stringify(rLongDump15m)}`);
  }

  const rLongDist12h = runCriticRiskAgent(
    scoutLong,
    techLongMr,
    buildMockMacro("LONG", { spotBuyPct15m: 52, spotDelta12hPctVol24: -6.5 })
  );
  if (rLongDist12h.verdict !== "REJECT" || !rLongDist12h.reasons.some((r) => r.includes("Spot Smart Flow Guard"))) {
    throw new Error(`Expected LONG blocked on 12h Spot distribution (-6.5%), got: ${JSON.stringify(rLongDist12h)}`);
  }

  const rShortPump15m = runCriticRiskAgent(scoutShort, techShortMr, buildMockMacro("SHORT", { spotBuyPct15m: 64 }));
  if (rShortPump15m.verdict !== "REJECT" || !rShortPump15m.reasons.some((r) => r.includes("Spot Smart Flow Guard"))) {
    throw new Error(`Expected SHORT blocked on 15m Spot pump (64%), got: ${JSON.stringify(rShortPump15m)}`);
  }

  const rShortAccum12h = runCriticRiskAgent(
    scoutShort,
    techShortMr,
    buildMockMacro("SHORT", { spotBuyPct15m: 47, spotDelta12hPctVol24: 6.2 })
  );
  if (rShortAccum12h.verdict !== "REJECT" || !rShortAccum12h.reasons.some((r) => r.includes("Spot Smart Flow Guard"))) {
    throw new Error(`Expected SHORT blocked on 12h Spot accumulation (+6.2%), got: ${JSON.stringify(rShortAccum12h)}`);
  }

  const rLongBase = runCriticRiskAgent(
    scoutLong,
    techLongBo,
    buildMockMacro("LONG", { spotBuyPct15m: 56, spotDelta12hPctVol24: 2.5, openInterestChange15mPct: 0.2, openInterestChange30mPct: 0.4 })
  );
  const rLongSurge = runCriticRiskAgent(
    scoutLong,
    techLongBo,
    buildMockMacro("LONG", { spotBuyPct15m: 56, spotDelta12hPctVol24: 2.5, openInterestChange15mPct: 3.2, openInterestChange30mPct: 3.5 })
  );
  if (rLongBase.verdict !== "APPROVE" || rLongSurge.verdict !== "APPROVE") {
    throw new Error(`Expected aligned LONG breakout approved: base=${rLongBase.verdict}, surge=${rLongSurge.verdict}`);
  }
  if (rLongSurge.confidenceScore !== Math.min(100, rLongBase.confidenceScore + 4)) {
    throw new Error(`Expected +4 fast 15m OI surge boost: base=${rLongBase.confidenceScore}, surge=${rLongSurge.confidenceScore}`);
  }
  if (!rLongSurge.reasons.some((r) => r.includes("Spot"))) {
    throw new Error(`Expected Spot Flow badge in approval reasons: ${JSON.stringify(rLongSurge.reasons)}`);
  }

  const rLongOiDump = runCriticRiskAgent(
    scoutLong,
    techLongBo,
    buildMockMacro("LONG", { spotBuyPct15m: 54, spotDelta12hPctVol24: 1.0, openInterestChange15mPct: -4.2, openInterestChange30mPct: -4.5 })
  );
  if (!rLongOiDump.softWarnings.some((w) => w.includes("Tezkor 15m Open Interest"))) {
    throw new Error(`Expected fast 15m OI dump soft warning on breakout: ${JSON.stringify(rLongOiDump.softWarnings)}`);
  }
  console.log(
    `[PASS] 4. CriticRisk Spot Smart Flow Guard & Fast 15m OI verified (4/4 opposite flow blocks + aligned boost ${rLongBase.confidenceScore}->${rLongSurge.confidenceScore} + OI dump warning)`
  );

  // 5. Multi-Exchange Caution / Monitoring / Delisting Shield (Live + Synthetic Hard Block)
  await refreshExchangeCautionRegistry(true);
  const cautionSummary = getExchangeCautionSummary();
  const totalLiveFlagged =
    cautionSummary.binanceMonitoringCount +
    cautionSummary.binanceDelistingCount +
    cautionSummary.upbitCautionCount;
  if (totalLiveFlagged < 1) {
    throw new Error(`Expected live Multi-Exchange Caution Shield to flag >= 1 coin, got: ${JSON.stringify(cautionSummary)}`);
  }

  setExchangeCautionForTest({
    binanceMonitoring: ["SCAM"],
    upbitCautions: ["SCAM"]
  });
  const cautionCheck = await checkExchangeCaution("SCAMUSDT");
  const fundScam = await runFundamentalShield("SCAMUSDT");
  if (!cautionCheck || cautionCheck.severity !== "HARD_BLOCK" || !fundScam.isCautionRisk || !fundScam.hardBlockReason) {
    throw new Error(`Expected Caution Shield hard block on SCAMUSDT, got: ${JSON.stringify(fundScam)}`);
  }
  const rScamCritic = runCriticRiskAgent(
    buildMockScout("SCAMUSDT", true),
    { ...techLongMr, symbol: "SCAMUSDT" },
    buildMockMacro("LONG", { symbol: "SCAMUSDT" }),
    undefined,
    fundScam
  );
  if (rScamCritic.verdict !== "REJECT") {
    throw new Error(`Expected CriticRisk to REJECT Caution-flagged SCAMUSDT, got APPROVE`);
  }
  setExchangeCautionForTest(null);
  console.log(
    `[PASS] 5. Multi-Exchange Caution Shield verified (Live flagged=${totalLiveFlagged}: Binance Monitoring=${cautionSummary.binanceMonitoringCount}, Delist=${cautionSummary.binanceDelistingCount}, Upbit=${cautionSummary.upbitCautionCount} | Synthetic HARD_BLOCK -> CriticRisk REJECT)`
  );

  // 6. Live Smart Money Flow Radar (#TopCEXas / #CEXTrack / Hyperliquid OI) + Telegram Report
  const radarSnap = await runSmartFlowRadarScan();
  if (radarSnap.spotScannedCount < 10 || radarSnap.hyperliquidPerpsCount < 100) {
    throw new Error(`Live Smart Flow Radar scan incomplete: ${JSON.stringify(radarSnap)}`);
  }
  const tgReport = formatSmartFlowTelegramReport(radarSnap);
  if (
    !tgReport.includes("SMART MONEY FLOW") ||
    !tgReport.includes("Top Spot Yig'ish") ||
    !tgReport.includes("#CEXTrack") ||
    !tgReport.includes("Hyperliquid Perp OI")
  ) {
    throw new Error(`Telegram Smart Flow report missing expected sections:\n${tgReport}`);
  }
  console.log(
    `[PASS] 6. Live Smart Money Flow Radar verified (Spot=${radarSnap.spotScannedCount} coins, HL=${radarSnap.hyperliquidPerpsCount} perps, TopAccum=${radarSnap.topSpotAccumulation.length}, TopDist=${radarSnap.topSpotDistribution.length}, CEXTrack=${radarSnap.cexTrackAnomalies.length})`
  );

  // 7. Express HTTP Endpoints Verification (/health, /api/flow/radar, /api/caution/list, /)
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthJson = (await healthRes.json()) as {
      stage9_3?: string;
      smartFlowModule?: { totalScans: number };
      cautionShield?: { binanceMonitoringCount: number; binanceDelistingCount: number; upbitCautionCount: number };
    };
    if (
      healthRes.status !== 200 ||
      healthJson.stage9_3 !== "stage-9.3-smart-money-flow-caution-shield" ||
      !healthJson.smartFlowModule ||
      !healthJson.cautionShield
    ) {
      throw new Error(`/health missing stage9_3 fields: ${JSON.stringify(healthJson)}`);
    }

    const flowRes = await fetch(`${baseUrl}/api/flow/radar`);
    const flowJson = (await flowRes.json()) as { ok: boolean; snapshot?: { spotScannedCount: number } };
    if (flowRes.status !== 200 || !flowJson.ok || !flowJson.snapshot || flowJson.snapshot.spotScannedCount < 10) {
      throw new Error(`/api/flow/radar failed: ${JSON.stringify(flowJson)}`);
    }

    const cautRes = await fetch(`${baseUrl}/api/caution/list`);
    const cautJson = (await cautRes.json()) as {
      ok: boolean;
      cautionShield?: { binanceMonitoringCount: number; binanceDelistingCount: number; upbitCautionCount: number };
    };
    const apiCautionTotal =
      (cautJson.cautionShield?.binanceMonitoringCount ?? 0) +
      (cautJson.cautionShield?.binanceDelistingCount ?? 0) +
      (cautJson.cautionShield?.upbitCautionCount ?? 0);
    if (cautRes.status !== 200 || !cautJson.ok || apiCautionTotal < 1) {
      throw new Error(`/api/caution/list failed: ${JSON.stringify(cautJson)}`);
    }

    const dashRes = await fetch(`${baseUrl}/`);
    const dashHtml = await dashRes.text();
    if (!dashHtml.includes("PRO 9.3")) {
      throw new Error("Dashboard HTML missing PRO 9.3 badge");
    }
    console.log(
      `[PASS] 7. HTTP Endpoints verified (/health stage9_3=${healthJson.stage9_3}, /api/flow/radar OK, /api/caution/list flagged=${apiCautionTotal}, Dashboard PRO 9.3 OK)`
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    setExchangeCautionForTest(null);
    setSpotFlowForTest(null);
    resilientHttpsAgent.destroy();
    const prisma = getOptionalPrismaClient();
    if (prisma) await prisma.$disconnect().catch(() => {});
  }

  console.log("=== ALL STAGE 9.3 VERIFICATION CHECKS PASSED! ===");
}

main().catch((err) => {
  console.error("STAGE 9.3 VERIFICATION FAILED:", err);
  process.exit(1);
});
