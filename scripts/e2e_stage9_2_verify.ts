import http from "http";
import { app } from "../src/index";
import {
  classifyCoinLeaderAffinity,
  DualLeaderState,
  getDualLeaderState,
  selectEcosystemPrioritySymbols,
  setDualLeaderStateForTest
} from "../src/services/btcEthBeta.service";
import {
  analyzeMa200Retest4hKlines,
  formatMa200RetestTelegramCard,
  MA200_RETEST_CONFIG,
  resetMa200RetestForTest,
  runMa200RetestScan
} from "../src/services/ma200Retest.service";
import { ScoutCandidate } from "../src/agents/scout.agent";
import { PRECISION_BREAKOUT_CONFIG, TechnicianResult } from "../src/agents/technician.agent";
import { MacroFlowResult } from "../src/agents/macroFlow.agent";
import { runCriticRiskAgent } from "../src/agents/criticRisk.agent";
import {
  evaluateTrackedSignals,
  getSignalTrackerSummary,
  registerMa200RetestSignal,
  resetSignalTrackerForTest
} from "../src/services/signalTracker.service";
import { resetCircuitBreakerForTest } from "../src/services/circuitBreaker.service";
import { resetCooldownsForTest } from "../src/services/cooldown.service";
import { setCalendarEventsForTest, setNewsShieldOverrideForTest } from "../src/services/newsShield.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import { getOptionalPrismaClient } from "../src/services/persistence.service";
import type { MexcKline } from "../src/services/mexcClient.service";

function buildSynthetic4hMa200RetestKlines(direction: "LONG" | "SHORT"): MexcKline[] {
  const klines: MexcKline[] = [];
  const barMs = 4 * 60 * 60 * 1000;
  const baseTime = Date.now() - 245 * barMs;
  const sign = direction === "LONG" ? 1 : -1;

  // Phase 1 (0..180): steady base around 100
  // Phase 2 (180..226): clean trend away from MA200 so EMA50 & ADX establish strong trend (~110 or ~90)
  // Phase 3 (226..237): gentle controlled pullback right back to MA200/EMA200 band (keeps RSI ~48-55)
  let px = 100;
  for (let i = 0; i < 238; i++) {
    if (i < 180) {
      px = 100 + Math.sin(i * 0.25) * 0.6;
    } else if (i < 226) {
      px += sign * (i % 5 === 0 ? -0.12 : 0.26);
    } else {
      // Gentle pullback toward band (~101.2 for LONG, ~98.8 for SHORT) with alternating pauses so RSI stays ~48
      const step = i % 3 === 0 ? 0.15 : -0.75;
      px += sign * step;
    }
    const open = px - sign * 0.1;
    const close = px;
    const high = Math.max(open, close) + 0.35;
    const low = Math.min(open, close) - 0.35;
    klines.push({
      openTime: baseTime + i * barMs,
      open,
      high,
      low,
      close,
      volume: 1000,
      closeTime: baseTime + (i + 1) * barMs - 1,
      quoteAssetVolume: 1_000_000
    });
  }

  // Smoothly pull bars 230..237 back near ~100.3 (LONG) or ~99.7 (SHORT) so there is no artificial jump
  const roughTarget = direction === "LONG" ? 100.6 : 99.4;
  const startPx = klines[229].close;
  for (let j = 1; j <= 8; j++) {
    const idx = 229 + j;
    const interp = startPx + ((roughTarget - startPx) * j) / 8;
    const o = j % 2 === 0 ? interp - sign * 0.08 : interp + sign * 0.1;
    klines[idx] = {
      ...klines[idx],
      open: o,
      close: interp,
      high: Math.max(o, interp) + 0.25,
      low: Math.min(o, interp) - 0.25
    };
  }

  // Now compute EXACT MA200 & EMA200 across bars 0..237 + approximate bar 238
  const closesPre = klines.map((k) => k.close);
  const ma200Pre = closesPre.slice(-200).reduce((s, v) => s + v, 0) / 200;
  const kAlpha = 2 / 201;
  let ema200Pre = closesPre[0];
  for (let i = 1; i < closesPre.length; i++) ema200Pre = closesPre[i] * kAlpha + ema200Pre * (1 - kAlpha);
  const bandHi = Math.max(ma200Pre, ema200Pre);
  const bandLo = Math.min(ma200Pre, ema200Pre);

  // Align bar 237 right above/below band so low/high touches cleanly
  const b237Close = direction === "LONG" ? bandHi * 1.003 : bandLo * 0.997;
  klines[237] = {
    ...klines[237],
    open: b237Close + sign * 0.15,
    close: b237Close,
    high: direction === "LONG" ? b237Close + 0.3 : bandHi * 1.001,
    low: direction === "LONG" ? bandLo * 0.999 : b237Close - 0.3
  };

  // Closed bar 238: Strict-band retest candle!
  const sigOpen = direction === "LONG" ? bandHi * 1.001 : bandLo * 0.999;
  const sigClose = direction === "LONG" ? bandHi * 1.016 : bandLo * 0.984;
  const sigLow = direction === "LONG" ? bandHi * 0.996 : sigClose - 0.25;
  const sigHigh = direction === "LONG" ? sigClose + 0.25 : bandLo * 1.004;
  klines.push({
    openTime: baseTime + 238 * barMs,
    open: sigOpen,
    high: sigHigh,
    low: sigLow,
    close: sigClose,
    volume: 1500,
    closeTime: baseTime + 239 * barMs - 1,
    quoteAssetVolume: 1_500_000
  });

  // Forming bar 239 (ignored by zero-lookahead logic)
  klines.push({
    openTime: baseTime + 239 * barMs,
    open: sigClose,
    high: sigClose + 0.15,
    low: sigClose - 0.15,
    close: sigClose,
    volume: 300,
    closeTime: baseTime + 240 * barMs - 1,
    quoteAssetVolume: 300_000
  });

  return klines;
}

function buildCorrelated15mKlines(returns: number[]): MexcKline[] {
  const out: MexcKline[] = [];
  const barMs = 15 * 60 * 1000;
  const start = Date.now() - (returns.length + 2) * barMs;
  let px = 50;
  out.push({
    openTime: start,
    open: px,
    high: px * 1.002,
    low: px * 0.998,
    close: px,
    volume: 1000,
    closeTime: start + barMs - 1,
    quoteAssetVolume: 50_000
  });
  for (let i = 0; i < returns.length; i++) {
    const next = px * (1 + returns[i] * 1.35);
    out.push({
      openTime: start + (i + 1) * barMs,
      open: px,
      high: Math.max(px, next) * 1.001,
      low: Math.min(px, next) * 0.999,
      close: next,
      volume: 1000,
      closeTime: start + (i + 2) * barMs - 1,
      quoteAssetVolume: 50_000
    });
    px = next;
  }
  // Forming bar
  out.push({
    openTime: start + (returns.length + 1) * barMs,
    open: px,
    high: px,
    low: px,
    close: px,
    volume: 200,
    closeTime: start + (returns.length + 2) * barMs - 1,
    quoteAssetVolume: 10_000
  });
  return out;
}

async function main() {
  console.log("=== Stage 9.2 (4H MA200/EMA200 Retest + Auto BTC/ETH Beta Leader) E2E Verification ===");

  resetCircuitBreakerForTest();
  resetCooldownsForTest();
  resetSignalTrackerForTest();
  resetMa200RetestForTest();
  setNewsShieldOverrideForTest(null);
  setCalendarEventsForTest([]);
  setDualLeaderStateForTest(null);

  // 1. Live Dual Leader State (BTC + ETH across 15m/1H/4H/1D)
  const dualLeader = await getDualLeaderState(true);
  if (dualLeader.btc.lastPrice <= 0 || dualLeader.eth.lastPrice <= 0) {
    throw new Error(`Invalid live DualLeader prices: BTC=${dualLeader.btc.lastPrice}, ETH=${dualLeader.eth.lastPrice}`);
  }
  if (dualLeader.btc.recentReturns15m.length < 15 || dualLeader.eth.recentReturns15m.length < 15) {
    throw new Error("Missing 15m returns on live DualLeader");
  }
  if (!dualLeader.btc.recentReturns4h || dualLeader.btc.recentReturns4h.length < 15) {
    throw new Error("Missing 4h returns on live DualLeader");
  }
  console.log(
    `[PASS] 1. Live DualLeader BTC ($${dualLeader.btc.lastPrice}, 1H ${dualLeader.btc.change1hPct}%) & ETH ($${dualLeader.eth.lastPrice}, 1H ${dualLeader.eth.change1hPct}%) | 1D Regime=${dualLeader.dual1dRegime} | Impulse=${dualLeader.activeLeaderImpulse}`
  );

  // 2. Static + Dynamic Pearson Auto-Discovery & Impulse Priority Selection
  const staticEth = classifyCoinLeaderAffinity("AAVEUSDT", null, dualLeader);
  const staticBtc = classifyCoinLeaderAffinity("STXUSDT", null, dualLeader);
  if (staticEth.group !== "ETH_BETA" || staticBtc.group !== "BTC_BETA") {
    throw new Error(`Static ecosystem classification failed: AAVE=${staticEth.group}, STX=${staticBtc.group}`);
  }

  const syntheticDual: DualLeaderState = {
    ...dualLeader,
    activeLeaderImpulse: "ETH_UP",
    btc: {
      ...dualLeader.btc,
      recentReturns15m: Array.from({ length: 24 }, (_, i) => (i % 2 === 0 ? 0.002 : -0.002))
    },
    eth: {
      ...dualLeader.eth,
      recentReturns15m: Array.from({ length: 24 }, (_, i) => Math.sin(i * 0.7) * 0.01)
    }
  };
  const customEthKlines = buildCorrelated15mKlines(syntheticDual.eth.recentReturns15m);
  const dynamicEth = classifyCoinLeaderAffinity("NEWDEFIUSDT", customEthKlines, syntheticDual);
  if (dynamicEth.group !== "ETH_BETA" || !dynamicEth.isDynamicCorrelated || (dynamicEth.corrEth ?? 0) < 0.9) {
    throw new Error(`Dynamic ETH correlation auto-discovery failed: ${JSON.stringify(dynamicEth)}`);
  }

  const mockTickers = ["BTCUSDT", "ETHUSDT", "AAVEUSDT", "UNIUSDT", "STXUSDT", "ORDIUSDT", "SOLUSDT"].map(
    (symbol, idx) => ({
      symbol,
      lastPrice: 100,
      priceChangePercent: 2.5,
      volume: 500_000,
      quoteVolume: 20_000_000 - idx * 1_000_000
    })
  );
  const ethPriority = selectEcosystemPrioritySymbols(mockTickers, "ETH", 10);
  if (!ethPriority.includes("AAVEUSDT") || !ethPriority.includes("UNIUSDT") || ethPriority.includes("STXUSDT")) {
    throw new Error(`ETH impulse auto-selection failed: ${JSON.stringify(ethPriority)}`);
  }
  const btcPriority = selectEcosystemPrioritySymbols(mockTickers, "BTC", 10);
  if (!btcPriority.includes("STXUSDT") || !btcPriority.includes("ORDIUSDT") || btcPriority.includes("AAVEUSDT")) {
    throw new Error(`BTC impulse auto-selection failed: ${JSON.stringify(btcPriority)}`);
  }
  console.log(
    `[PASS] 2. Auto BTC/ETH Ecosystem & Dynamic Correlation verified (NEWDEFIUSDT -> ${dynamicEth.badgeUz}, ETH_UP priority=${ethPriority.join(",")})`
  );

  // 3. CriticRisk ETH Leader Guard + BTC/ETH 1H Impulse Beta Boost
  const baseScout: ScoutCandidate = {
    symbol: "AAVEUSDT",
    lastPrice: 180,
    priceChange24hPct: 4.5,
    quoteVolume24hUsd: 55_000_000,
    globalQuoteVolume24hUsd: 80_000_000,
    volumeSpikeRatio15m: 1.55, // Below normal 1.8x breakout vol, passes ONLY when leader-impulse-aligned (1.5x)!
    liquidityTier: "TIER1_LIQUID",
    leaderGroup: "ETH_BETA",
    leaderBadgeUz: "⚡ ETH-Beta (r=0.88)",
    leaderImpulseAligned: true,
    scoutScore: 76,
    reason: "ETH impulse aligned Tier-1 breakout"
  };
  const baseTech: TechnicianResult = {
    symbol: "AAVEUSDT",
    direction: "LONG",
    tradeMode: "INTRADAY",
    setupType: "CLEAN_BREAKOUT",
    isCleanBreakout: true,
    isMeanRevTrend: false,
    isPullbackReclaim: true,
    ema9: 179.4,
    ema21: 178.5,
    rsi14: 61,
    adx14: 26,
    atr14: 1.4,
    atrPct: 0.78,
    stretchAboveEma21Pct: 0.84,
    support: 177.2,
    resistance: 184.5,
    entryPrice: 180,
    takeProfitPrice: 184.2,
    tp1Price: 181.7,
    tp2Price: 184.2,
    tp3Price: 186.5,
    stopLossPrice: 177.4,
    riskRewardRatio: 1.62,
    techScore: 80,
    reasons: ["Clean 15m breakout"],
    latencyMs: 5
  };
  const bullishMacro: MacroFlowResult = {
    symbol: "AAVEUSDT",
    regime: "BULLISH",
    btcChange1hPct: 0.4,
    btcTrend1h: "BULLISH",
    btcTrend4h: "BULLISH",
    btcAbove1hEma50: true,
    btcBelow1hEma50: false,
    btcAbove4hEma50: true,
    btcBelow4hEma50: false,
    ethChange1hPct: 1.25,
    ethTrend1h: "BULLISH",
    ethTrend4h: "BULLISH",
    ethAbove1hEma50: true,
    ethBelow1hEma50: false,
    ethAbove4hEma50: true,
    ethBelow4hEma50: false,
    leaderGroup: "ETH_BETA",
    leaderBadgeUz: "⚡ ETH-Beta (r=0.88)",
    leaderImpulseActive: true,
    leaderImpulseDir: "BULLISH",
    leaderCorr: 0.88,
    trend1h: "BULLISH",
    trend4h: "BULLISH",
    adx1h: 26,
    adx4h: 25,
    above1hEma50: true,
    below1hEma50: false,
    above4hEma50: true,
    below4hEma50: false,
    h4DistFromEma50Pct: 4.8,
    mexcDepthUsd: 85_000,
    bidAskRatio: 1.25,
    spreadPct: 0.05,
    fundingRatePct: 0.01,
    openInterestChange1hPct: 2.8,
    exchanges: ["MEXC", "Binance"],
    macroScore: 82,
    reasons: ["ETH impulse bullish"],
    latencyMs: 10
  };

  const approvedAligned = runCriticRiskAgent(baseScout, baseTech, bullishMacro);
  if (approvedAligned.verdict !== "APPROVE") {
    throw new Error(`Expected ETH-impulse-aligned breakout to APPROVE with 1.55x vol, got REJECT: ${approvedAligned.reasons.join("; ")}`);
  }

  // Same setup when ETH drops (-0.85%) -> MUST REJECT via ETH-Beta Guard!
  const ethBearMacro: MacroFlowResult = {
    ...bullishMacro,
    ethChange1hPct: -0.85,
    ethTrend1h: "BEARISH",
    ethTrend4h: "BEARISH",
    ethAbove1hEma50: false,
    ethBelow1hEma50: true,
    ethAbove4hEma50: false,
    ethBelow4hEma50: true,
    leaderImpulseActive: false,
    leaderImpulseDir: "BEARISH"
  };
  const blockedByEthGuard = runCriticRiskAgent(
    { ...baseScout, volumeSpikeRatio15m: PRECISION_BREAKOUT_CONFIG.minVolSpike15m + 0.3, leaderImpulseAligned: false },
    baseTech,
    ethBearMacro
  );
  if (
    blockedByEthGuard.verdict !== "REJECT" ||
    !blockedByEthGuard.reasons.some((r) => r.includes("ETH-Beta Guard"))
  ) {
    throw new Error(`Expected ETH-Beta Guard to block AAVE LONG when ETH is bearish, got ${blockedByEthGuard.verdict}: ${blockedByEthGuard.reasons.join("; ")}`);
  }
  console.log(
    `[PASS] 3. CriticRisk ETH-Beta Guard + Leader Impulse Boost verified (Aligned 1.55x vol APPROVE=${approvedAligned.confidenceScore}/100 | Bearish ETH BLOCKED)`
  );

  // 4. 4H MA200/EMA200 Strict-Band Retest Engine (Synthetic LONG + SHORT + MIXED block + Live dry-run)
  const kLong = buildSynthetic4hMa200RetestKlines("LONG");
  const candLong = analyzeMa200Retest4hKlines("ETHUSDT", kLong, "BULLISH", {
    quoteVolume24hUsd: 50_000_000,
    leaderGroup: "ETH_LEADER",
    leaderBadgeUz: "⚡ ETH Asosiy Etalon"
  });
  if (!candLong || candLong.direction !== "LONG" || candLong.stopLossPct < 3.49 || candLong.stopLossPct > 6.01) {
    throw new Error(`Synthetic 4H MA200 LONG retest failed: ${JSON.stringify(candLong)}`);
  }
  const cardLong = formatMa200RetestTelegramCard(candLong);
  if (!cardLong.includes("4H MA200/EMA200") || !cardLong.includes("TP3 (15% Runner)")) {
    throw new Error("MA200 Telegram card missing required 3-tier TP3 Runner fields");
  }

  const kShort = buildSynthetic4hMa200RetestKlines("SHORT");
  const candShort = analyzeMa200Retest4hKlines("OPUSDT", kShort, "BEARISH", {
    quoteVolume24hUsd: 35_000_000,
    leaderGroup: "ETH_BETA",
    leaderBadgeUz: "⚡ ETH-Beta"
  });
  if (!candShort || candShort.direction !== "SHORT") {
    throw new Error(`Synthetic 4H MA200 SHORT retest failed: ${JSON.stringify(candShort)}`);
  }

  const blockedMixed = analyzeMa200Retest4hKlines("ETHUSDT", kLong, "MIXED", {
    quoteVolume24hUsd: 50_000_000
  });
  if (blockedMixed !== null) {
    throw new Error("Expected MIXED dual 1D regime to return null");
  }

  const liveMa200Snap = await runMa200RetestScan(undefined, false);
  console.log(
    `[PASS] 4. 4H MA200/EMA200 Retest verified (Synthetic LONG/SHORT PASS, MIXED blocked, Live Dry-Run: regime=${liveMa200Snap.dual1dRegime}, eligible=${liveMa200Snap.eligibleCount}, scanned=${liveMa200Snap.scannedCount}, signals=${liveMa200Snap.signalsFound})`
  );

  // 5. SignalTracker 3-Tier 60/25/15 TP3 Runner Verification
  resetSignalTrackerForTest();
  const tracked1 = registerMa200RetestSignal(candLong, 9901);
  const risk1 = candLong.entryPrice - candLong.stopLossPrice;

  // Step A: Hit TP1 -> stays active, SL moves to BE+0.05R
  const aTp1 = evaluateTrackedSignals(new Map([[candLong.symbol, candLong.tp1Price + risk1 * 0.02]]));
  if (aTp1.length !== 1 || aTp1[0].eventType !== "TP1_HIT") {
    throw new Error(`Expected TP1_HIT alert, got ${JSON.stringify(aTp1.map((a) => a.eventType))}`);
  }
  const afterTp1 = getSignalTrackerSummary().activeSignals.find((s) => s.id === tracked1.id);
  if (!afterTp1 || !afterTp1.tp1Hit || afterTp1.stopLossPrice <= candLong.entryPrice) {
    throw new Error(`Expected MA200 signal active with BE+ SL after TP1, got ${JSON.stringify(afterTp1)}`);
  }

  // Step B: Hit TP2 -> MUST STAY ACTIVE with tp2Hit=true & SL locked at tp1Price!
  const aTp2 = evaluateTrackedSignals(new Map([[candLong.symbol, candLong.tp2Price + risk1 * 0.02]]));
  if (aTp2.length !== 1 || aTp2[0].eventType !== "TP2_HIT") {
    throw new Error(`Expected TP2_HIT partial alert, got ${JSON.stringify(aTp2.map((a) => a.eventType))}`);
  }
  const afterTp2 = getSignalTrackerSummary().activeSignals.find((s) => s.id === tracked1.id);
  if (!afterTp2 || !afterTp2.tp2Hit || afterTp2.stopLossPrice !== candLong.tp1Price) {
    throw new Error(
      `Expected MA200 signal to STAY ACTIVE after TP2 with SL=tp1Price (${candLong.tp1Price}), got ${JSON.stringify(afterTp2)}`
    );
  }

  // Step C: Hit TP3 -> Full close with exact 60/25/15 weighted PnL!
  const aTp3 = evaluateTrackedSignals(new Map([[candLong.symbol, candLong.tp3Price + risk1 * 0.05]]));
  if (aTp3.length !== 1 || aTp3[0].eventType !== "TP3_HIT") {
    throw new Error(`Expected TP3_HIT full close alert, got ${JSON.stringify(aTp3.map((a) => a.eventType))}`);
  }
  const expectedPnl = Number(
    (
      MA200_RETEST_CONFIG.tp1Weight * (((candLong.tp1Price - candLong.entryPrice) / candLong.entryPrice) * 100) +
      MA200_RETEST_CONFIG.tp2Weight * (((candLong.tp2Price - candLong.entryPrice) / candLong.entryPrice) * 100) +
      MA200_RETEST_CONFIG.tp3Weight * (((candLong.tp3Price - candLong.entryPrice) / candLong.entryPrice) * 100)
    ).toFixed(2)
  );
  if (Math.abs((aTp3[0].pnlPct ?? 0) - expectedPnl) > 0.05) {
    throw new Error(`Expected 60/25/15 PnL=${expectedPnl}%, got ${aTp3[0].pnlPct}%`);
  }

  // Step D: Second trade hits TP2 (SL=TP1), then retraces to TP1 -> closes profitably as TP2_HIT!
  const tracked2 = registerMa200RetestSignal(candShort, 9902);
  evaluateTrackedSignals(new Map([[candShort.symbol, candShort.tp2Price]]));
  const aTp2Sl = evaluateTrackedSignals(new Map([[candShort.symbol, candShort.tp1Price]]));
  if (aTp2Sl.length !== 1 || aTp2Sl[0].eventType !== "TP2_HIT" || aTp2Sl[0].pnlPct <= 0) {
    throw new Error(`Expected SHORT MA200 post-TP2 SL-at-TP1 profitable close, got ${JSON.stringify(aTp2Sl)}`);
  }
  if (getSignalTrackerSummary().activeSignals.some((s) => s.id === tracked2.id)) {
    throw new Error("Expected second MA200 signal to be closed after hitting TP1-SL");
  }
  console.log(
    `[PASS] 5. SignalTracker 3-Tier 60/25/15 TP3 Runner verified (LONG TP1->TP2[SL=TP1]->TP3 +${aTp3[0].pnlPct}% | SHORT TP2->TP1-SL +${aTp2Sl[0].pnlPct}%)`
  );

  // 6. Express HTTP Endpoints Verification (/health, /api/leaders/beta, /api/ma200/latest, /)
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const healthRes = await fetch(`${baseUrl}/health`);
    const healthJson = (await healthRes.json()) as {
      stage9_2?: string;
      ma200Module?: { enabled: boolean };
      dualLeader?: { dual1dRegime: string } | null;
    };
    if (healthRes.status !== 200 || healthJson.stage9_2 !== "stage-9.2-ma200-retest-btc-eth-beta") {
      throw new Error(`/health missing stage9_2: ${JSON.stringify(healthJson)}`);
    }

    const leadersRes = await fetch(`${baseUrl}/api/leaders/beta`);
    const leadersJson = (await leadersRes.json()) as {
      ok: boolean;
      dualLeader?: { btc: { lastPrice: number }; eth: { lastPrice: number } };
    };
    if (!leadersJson.ok || !leadersJson.dualLeader?.btc.lastPrice || !leadersJson.dualLeader?.eth.lastPrice) {
      throw new Error(`/api/leaders/beta failed: ${JSON.stringify(leadersJson)}`);
    }

    const ma200Res = await fetch(`${baseUrl}/api/ma200/latest`);
    const ma200Json = (await ma200Res.json()) as { ok: boolean; scheduler?: { enabled: boolean } };
    if (!ma200Json.ok || !ma200Json.scheduler) {
      throw new Error(`/api/ma200/latest failed: ${JSON.stringify(ma200Json)}`);
    }

    const dashRes = await fetch(`${baseUrl}/`);
    const dashHtml = await dashRes.text();
    if (!/PRO 9\.[2-9]/.test(dashHtml)) {
      throw new Error("Dashboard HTML missing PRO 9.2+ badge");
    }
    console.log(
      `[PASS] 6. HTTP Endpoints verified (/health stage9_2=${healthJson.stage9_2}, /api/leaders/beta OK, /api/ma200/latest OK, Dashboard PRO 9.2+ OK)`
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetSignalTrackerForTest();
    resetMa200RetestForTest();
    setDualLeaderStateForTest(null);
    resilientHttpsAgent.destroy();
    const prisma = getOptionalPrismaClient();
    if (prisma) await prisma.$disconnect().catch(() => {});
  }

  console.log("=== ALL STAGE 9.2 VERIFICATION CHECKS PASSED! ===");
}

main().catch((err) => {
  console.error("STAGE 9.2 VERIFICATION FAILED:", err);
  process.exit(1);
});
