import http from "http";
import { app } from "../src/index";
import {
  addWatchedCoin,
  evaluateWatchedCoinsFast,
  isCoinWatched,
  listWatchedCoins,
  removeWatchedCoin,
  resetCoinWatchForTest
} from "../src/services/coinWatch.service";
import { resilientHttpsAgent } from "../src/services/marketHealth.service";
import { getOptionalPrismaClient } from "../src/services/persistence.service";

async function main() {
  console.log("=== Stage 8.2 (Smart Personal Coin Radar — Event-Driven Crypto Watchlist) E2E Started ===");
  resetCoinWatchForTest();

  // 1. Strict crypto-only guard: blocks stablecoins, leveraged ETFs, and RWA stocks
  for (const blocked of ["USDC", "BTC3L", "NVDAONUSDT"]) {
    const r = await addWatchedCoin(blocked, 2);
    if (r.ok) {
      throw new Error(`Expected non-crypto symbol ${blocked} to be rejected by Smart Coin Radar`);
    }
  }
  console.log("[PASS] 1. Strict crypto-only filter verified (USDC, BTC3L, NVDAONUSDT rejected)");

  // 2. Live addWatchedCoin("SOL", 2) builds full 5-Agent baseline + 15m PNG chart + Passport
  const added = await addWatchedCoin("SOL", 2);
  if (
    !added.ok ||
    !added.item ||
    added.item.symbol !== "SOLUSDT" ||
    added.item.moveThresholdPct !== 2 ||
    added.item.lastPrice <= 0 ||
    !added.chartPng ||
    added.chartPng.length < 2500 ||
    !added.passportCaption?.includes("±2%") ||
    !isCoinWatched("SOL")
  ) {
    throw new Error(`Live addWatchedCoin("SOL", 2) failed: ${JSON.stringify({ ok: added.ok, err: added.error, item: added.item })}`);
  }
  const basePx = added.item.anchorPrice;
  const baseRes = added.item.lastResistance;
  console.log(
    `[PASS] 2. Live SOLUSDT added to Radar (±2%): Price=${basePx} | 1H/4H=${added.item.lastTrend1h}/${added.item.lastTrend4h} | RSI=${added.item.lastRsi14} | OBI=${added.item.lastObiRatio}x | Chart=${added.chartPng.length}B`
  );

  // 3. 60s Fast Radar: triggers PRICE_UP (+2.5%) & BREAK_RES, then anti-spam cooldown blocks duplicate
  const t0 = Date.now();
  const quiet = evaluateWatchedCoinsFast(new Map([["SOLUSDT", basePx * 1.005]]), t0);
  if (quiet.length !== 0) {
    throw new Error(`Expected 0 alerts on quiet +0.5% move, got ${quiet.length}`);
  }
  const surgePx = Math.max(basePx * 1.028, baseRes * 1.005);
  const fired = evaluateWatchedCoinsFast(new Map([["SOLUSDT", surgePx]]), t0 + 60_000);
  if (
    fired.length !== 1 ||
    !fired[0].eventKeys.includes("PRICE_UP") ||
    !fired[0].eventKeys.includes("BREAK_RES")
  ) {
    throw new Error(`Expected PRICE_UP + BREAK_RES alert, got ${JSON.stringify(fired)}`);
  }
  // 1 minute later, same move must NOT spam due to cooldown!
  const blockedSpam = evaluateWatchedCoinsFast(new Map([["SOLUSDT", surgePx * 1.03]]), t0 + 120_000);
  if (blockedSpam.length !== 0) {
    throw new Error(`Anti-spam cooldown failed: fired duplicate alert ${JSON.stringify(blockedSpam)}`);
  }
  console.log(
    `[PASS] 3. 60s Fast Radar verified (quiet=0, surge=[${fired[0].eventKeys.join("+")}], duplicate spam blocked=0)`
  );

  // 4. HTTP /health & /api/watch + XSS guard + DELETE
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind port");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const [hRes, listRes, xssRes, delRes] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/api/watch`),
      fetch(`${baseUrl}/api/watch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: "<script>alert(1)</script>" })
      }),
      fetch(`${baseUrl}/api/watch/SOL`, { method: "DELETE" })
    ]);
    const hJson = await hRes.json();
    const listJson = await listRes.json();
    const delJson = await delRes.json();

    if (
      hRes.status !== 200 ||
      hJson.stage8_2 !== "stage-8.2-smart-coin-radar" ||
      listRes.status !== 200 ||
      listJson.count < 1 ||
      xssRes.status !== 400 ||
      delRes.status !== 200 ||
      !delJson.ok ||
      listWatchedCoins().length !== 0
    ) {
      throw new Error(`HTTP /api/watch checks failed: ${JSON.stringify({ hJson, listJson, xssStatus: xssRes.status, delJson })}`);
    }
    console.log(
      `[PASS] 4. HTTP /health (${hJson.stage8_2}), GET/DELETE /api/watch, and XSS guard (400) verified`
    );
  } finally {
    resetCoinWatchForTest();
    removeWatchedCoin("SOLUSDT");
    server.close();
  }

  resilientHttpsAgent.destroy();
  const prisma = getOptionalPrismaClient();
  if (prisma?.$disconnect) {
    await prisma.$disconnect().catch(() => {});
  }
  console.log("=== Stage 8.2 Smart Personal Coin Radar E2E Completed (100% PASS) ===");
}

main().catch((err) => {
  resetCoinWatchForTest();
  resilientHttpsAgent.destroy();
  console.error("[FAIL] Stage 8.2 Verification Error:", err);
  process.exit(1);
});
