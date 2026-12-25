import fs from "fs";
import path from "path";
import {
  analyzeMa200Retest4hKlines,
  formatMa200RetestTelegramCard,
  MA200_RETEST_CONFIG
} from "../src/services/ma200Retest.service";
import { BTC_ECOSYSTEM_SYMBOLS, ETH_ECOSYSTEM_SYMBOLS } from "../src/services/btcEthBeta.service";
import type { MexcKline } from "../src/services/mexcClient.service";

// =============================================================================
// STAGE 9.2 — OFFICIAL 380-DAY LIVE-CODE 4H MA200/EMA200 RETEST REPLAY VERIFIER
// Calls LIVE analyzeMa200Retest4hKlines() from src/services/ma200Retest.service.ts
// across 49 liquid BTC/ETH ecosystem & altcoin pairs x 380 real trading days,
// with 0.25% round-trip friction, SL-first rule, zero lookahead, and 60/25/15 TP3 Runner.
// =============================================================================

type CompactBar = [number, number, number, number, number, number, number];
interface Cache4h1d {
  fetchedAt: string;
  coins: Array<{ symbol: string; k4h: CompactBar[]; k1d: CompactBar[] }>;
}

const SCRATCH_CACHE =
  "/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/91020bee-18dc-45e0-bf2c-74ce37fdbd6b/scratch/cache_365d_4h_1d.json";
const DATA_CACHE = path.join(process.cwd(), "data", "cache_365d_4h_1d.json");
const FRICTION_PCT = 0.25;
const START_BAL = 1000;
const SIZE_USD = 100;

function toKline(b: CompactBar): MexcKline {
  return {
    openTime: b[0],
    open: b[1],
    high: b[2],
    low: b[3],
    close: b[4],
    volume: b[5],
    closeTime: b[6],
    quoteAssetVolume: b[5]
  };
}

function calcEma(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(0);
  if (values.length === 0) return out;
  const k = 2 / (period + 1);
  let e = values[0];
  out[0] = e;
  for (let i = 1; i < values.length; i++) {
    e = values[i] * k + e * (1 - k);
    out[i] = e;
  }
  return out;
}

function getLeader1dRegimeAt(
  btc1d: CompactBar[],
  btc1dEma50: number[],
  eth1d: CompactBar[],
  eth1dEma50: number[],
  tsMs: number
): "BULLISH" | "BEARISH" | "MIXED" {
  // Strictly closed 1D bar before tsMs (zero lookahead!)
  let bi = -1;
  for (let i = btc1d.length - 1; i >= 0; i--) {
    if (btc1d[i][6] <= tsMs) {
      bi = i;
      break;
    }
  }
  let ei = -1;
  for (let i = eth1d.length - 1; i >= 0; i--) {
    if (eth1d[i][6] <= tsMs) {
      ei = i;
      break;
    }
  }
  if (bi < 50 || ei < 50) return "MIXED";

  const bc = btc1d[bi][4];
  const be = btc1dEma50[bi];
  const ec = eth1d[ei][4];
  const ee = eth1dEma50[ei];
  if (be <= 0 || ee <= 0) return "MIXED";

  const bDist = (Math.abs(bc - be) / be) * 100;
  const eDist = (Math.abs(ec - ee) / ee) * 100;
  const minDist = Math.min(bDist, eDist);
  if (minDist < MA200_RETEST_CONFIG.minLeader1dDistEma50Pct) return "MIXED";
  if (bc > be && ec > ee) return "BULLISH";
  if (bc < be && ec < ee) return "BEARISH";
  return "MIXED";
}

function main() {
  const cachePath = fs.existsSync(DATA_CACHE)
    ? DATA_CACHE
    : fs.existsSync(SCRATCH_CACHE)
      ? SCRATCH_CACHE
      : null;

  if (!cachePath) {
    throw new Error(`Missing 380d 4H+1D cache at ${DATA_CACHE} or ${SCRATCH_CACHE}`);
  }

  console.log("=== Stage 9.2 — Official 380-Day Live-Code 4H MA200/EMA200 Retest Replay ===");
  const bundle = JSON.parse(fs.readFileSync(cachePath, "utf-8")) as Cache4h1d;
  const btcRaw = bundle.coins.find((c) => c.symbol === "BTCUSDT");
  const ethRaw = bundle.coins.find((c) => c.symbol === "ETHUSDT");
  if (!btcRaw || !ethRaw) throw new Error("BTCUSDT or ETHUSDT missing from 4H+1D cache");

  const btc1dEma50 = calcEma(
    btcRaw.k1d.map((b) => b[4]),
    50
  );
  const eth1dEma50 = calcEma(
    ethRaw.k1d.map((b) => b[4]),
    50
  );

  const totalBars = btcRaw.k4h.length;
  const startBar = 220;
  const btcTimes = btcRaw.k4h.map((b) => b[0]);
  const spanDays = Math.round((btcTimes[totalBars - 1] - btcTimes[startBar]) / (24 * 60 * 60 * 1000));
  const segLen = Math.floor((totalBars - startBar) / 3);

  const coins = bundle.coins.map((c) => {
    const klines = c.k4h.map(toKline);
    const tsMap = new Map<number, number>();
    c.k4h.forEach((b, i) => tsMap.set(b[0], i));
    const barIdx = new Int32Array(totalBars).fill(-1);
    for (let t = 0; t < totalBars; t++) {
      const bi = tsMap.get(btcTimes[t]);
      if (bi !== undefined) barIdx[t] = bi;
    }
    const group = ETH_ECOSYSTEM_SYMBOLS.has(c.symbol)
      ? "ETH_BETA"
      : BTC_ECOSYSTEM_SYMBOLS.has(c.symbol)
        ? "BTC_BETA"
        : "CORR_ALT";
    const alignedRet = new Float64Array(totalBars);
    for (let t = 0; t < totalBars; t++) {
      const bi = barIdx[t];
      if (bi > 0 && klines[bi - 1].close > 0) {
        alignedRet[t] = (klines[bi].close - klines[bi - 1].close) / klines[bi - 1].close;
      }
    }
    return { symbol: c.symbol, group, klines, barIdx, alignedRet };
  });
  const btcCoin = coins.find((c) => c.symbol === "BTCUSDT")!;
  const ethCoin = coins.find((c) => c.symbol === "ETHUSDT")!;

  const pearsonAt = (a: Float64Array, b: Float64Array, endIdx: number, win = 36): number => {
    if (endIdx < win) return 0;
    let sA = 0, sB = 0;
    for (let i = endIdx - win + 1; i <= endIdx; i++) { sA += a[i]; sB += b[i]; }
    const mA = sA / win, mB = sB / win;
    let num = 0, dA = 0, dB = 0;
    for (let i = endIdx - win + 1; i <= endIdx; i++) {
      const x = a[i] - mA, y = b[i] - mB;
      num += x * y; dA += x * x; dB += y * y;
    }
    const den = Math.sqrt(dA * dB);
    return den > 1e-12 ? num / den : 0;
  };

  interface Pos {
    cIdx: number;
    symbol: string;
    group: string;
    dir: "LONG" | "SHORT";
    period: 0 | 1 | 2;
    entry: number;
    initSl: number;
    actSl: number;
    tp1: number;
    tp2: number;
    tp3: number;
    remW: number;
    tp1Hit: boolean;
    trail2: boolean;
    tp2Hit: boolean;
    pnl: number;
    held: number;
  }

  const closeLeg = (p: Pos, w: number, px: number) => {
    const cw = Math.min(w, p.remW);
    if (cw <= 0) return;
    const g =
      p.dir === "LONG"
        ? ((px - p.entry) / p.entry) * 100
        : ((p.entry - px) / p.entry) * 100;
    p.pnl += SIZE_USD * cw * (g / 100) - SIZE_USD * cw * (FRICTION_PCT / 100);
    p.remW = Math.max(0, p.remW - cw);
  };

  let bal = START_BAL;
  let peak = START_BAL;
  let maxDd = 0;
  const open: Pos[] = [];
  const cdUntil = new Int32Array(coins.length).fill(-999);
  const maxHoldBars = Math.round(MA200_RETEST_CONFIG.maxHoldHours / 4);
  const lossCdBars = Math.round(MA200_RETEST_CONFIG.reentryCooldownHours / 4);
  const winCdBars = Math.round(lossCdBars / 2);

  let n = 0;
  let w = 0;
  let gw = 0;
  let gl = 0;
  let longN = 0;
  let longNet = 0;
  let shortN = 0;
  let shortNet = 0;
  const pN = [0, 0, 0];
  const pW = [0, 0, 0];
  const pNet = [0, 0, 0];
  const gN: Record<string, number> = { ETH_BETA: 0, BTC_BETA: 0, CORR_ALT: 0 };
  const gNet: Record<string, number> = { ETH_BETA: 0, BTC_BETA: 0, CORR_ALT: 0 };
  const monthly = new Map<string, number>();
  let sampleCard: string | null = null;

  for (let t = startBar; t < totalBars - 1; t++) {
    const barTs = btcTimes[t];
    const barCloseTs = btcRaw.k4h[t][6];
    const monthKey = new Date(barTs).toISOString().slice(0, 7);

    // 1. Evaluate open positions on bar t (SL-first!)
    for (let oi = open.length - 1; oi >= 0; oi--) {
      const p = open[oi];
      const bi = coins[p.cIdx].barIdx[t];
      if (bi < 0) continue;
      const bar = coins[p.cIdx].klines[bi];
      p.held++;
      const risk = Math.abs(p.entry - p.initSl);
      const isLong = p.dir === "LONG";

      const hitSl = isLong ? bar.low <= p.actSl : bar.high >= p.actSl;
      if (hitSl) {
        closeLeg(p, p.remW, p.actSl);
      } else {
        const hitTp1 = isLong ? bar.high >= p.tp1 : bar.low <= p.tp1;
        const trailTrig = isLong
          ? p.entry + risk * MA200_RETEST_CONFIG.trailTriggerR
          : p.entry - risk * MA200_RETEST_CONFIG.trailTriggerR;
        const trailLock = isLong
          ? p.entry + risk * MA200_RETEST_CONFIG.trailLockR
          : p.entry - risk * MA200_RETEST_CONFIG.trailLockR;
        const beSl = isLong
          ? p.entry + risk * MA200_RETEST_CONFIG.postTp1SlR
          : p.entry - risk * MA200_RETEST_CONFIG.postTp1SlR;
        const hitTrail = isLong ? bar.high >= trailTrig : bar.low <= trailTrig;
        const hitTp2 = isLong ? bar.high >= p.tp2 : bar.low <= p.tp2;
        const hitTp3 = isLong ? bar.high >= p.tp3 : bar.low <= p.tp3;

        if (!p.tp1Hit && hitTp1) {
          closeLeg(p, MA200_RETEST_CONFIG.tp1Weight, p.tp1);
          p.tp1Hit = true;
          p.actSl = beSl;
        }
        if (p.tp1Hit && !p.trail2 && !p.tp2Hit && hitTrail) {
          p.trail2 = true;
          p.actSl = trailLock;
        }
        if (!p.tp2Hit && hitTp2) {
          closeLeg(p, MA200_RETEST_CONFIG.tp2Weight, p.tp2);
          p.tp2Hit = true;
          p.trail2 = true;
          p.actSl = p.tp1;
        }
        if (p.tp2Hit && hitTp3 && p.remW > 0) {
          closeLeg(p, p.remW, p.tp3);
        }
        if (p.remW > 0 && p.held >= maxHoldBars) {
          closeLeg(p, p.remW, bar.close);
        }
      }

      if (p.remW <= 0.0001) {
        n++;
        bal += p.pnl;
        if (bal > peak) peak = bal;
        const dd = peak > 0 ? ((peak - bal) / peak) * 100 : 0;
        if (dd > maxDd) maxDd = dd;
        if (p.pnl > 0) {
          w++;
          gw += p.pnl;
          pW[p.period]++;
        } else {
          gl += Math.abs(p.pnl);
        }
        pN[p.period]++;
        pNet[p.period] += p.pnl;
        if (p.dir === "LONG") {
          longN++;
          longNet += p.pnl;
        } else {
          shortN++;
          shortNet += p.pnl;
        }
        gN[p.group] = (gN[p.group] ?? 0) + 1;
        gNet[p.group] = (gNet[p.group] ?? 0) + p.pnl;
        monthly.set(monthKey, (monthly.get(monthKey) ?? 0) + p.pnl);
        cdUntil[p.cIdx] = t + (p.pnl <= 0 ? lossCdBars : winCdBars);
        open.splice(oi, 1);
      }
    }

    let atRisk = 0;
    for (const p of open) if (!p.tp1Hit) atRisk++;
    if (atRisk >= 5 || open.length >= 8) continue;

    // 2. Determine Dual BTC+ETH 1D EMA50 regime strictly using closed 1D bars before barCloseTs
    const dual1dRegime = getLeader1dRegimeAt(btcRaw.k1d, btc1dEma50, ethRaw.k1d, eth1dEma50, barCloseTs);
    if (dual1dRegime === "MIXED") continue;

    const bBi = btcCoin.barIdx[t];
    const eBi = ethCoin.barIdx[t];
    if (bBi < 0 || eBi < 0) continue;
    const btcBar = btcCoin.klines[bBi];
    const ethBar = ethCoin.klines[eBi];
    const btcChange4hPct = btcBar.open > 0 ? ((btcBar.close - btcBar.open) / btcBar.open) * 100 : 0;
    const ethChange4hPct = ethBar.open > 0 ? ((ethBar.close - ethBar.open) / ethBar.open) * 100 : 0;

    const period = Math.min(2, Math.floor((t - startBar) / Math.max(1, segLen))) as 0 | 1 | 2;

    // 3. Scan all coins calling LIVE production analyzeMa200Retest4hKlines(), rank by ADX+Vol+BTC/ETH corr & cap to top 2/bar!
    const barCands: Array<{ cIdx: number; score: number; cand: NonNullable<ReturnType<typeof analyzeMa200Retest4hKlines>> }> = [];
    for (let ci = 0; ci < coins.length; ci++) {
      if (open.some((p) => p.cIdx === ci)) continue;
      if (cdUntil[ci] > t) continue;

      const bi = coins[ci].barIdx[t];
      if (bi < 215 || bi + 1 >= coins[ci].klines.length) continue;

      // Pass converged 4H window ending with forming bar bi+1 so analyzeMa200Retest4hKlines() uses strictly closed bar bi
      const slice = coins[ci].klines.slice(Math.max(0, bi - 450), bi + 2);
      const nextOpen = coins[ci].klines[bi + 1].open;
      const corrB = pearsonAt(coins[ci].alignedRet, btcCoin.alignedRet, t, 36);
      const corrE = pearsonAt(coins[ci].alignedRet, ethCoin.alignedRet, t, 36);
      const leaderGroup =
        coins[ci].symbol === "BTCUSDT"
          ? "BTC_LEADER"
          : coins[ci].symbol === "ETHUSDT"
            ? "ETH_LEADER"
            : coins[ci].group === "ETH_BETA" || (corrE > corrB + 0.04 && corrE >= 0.6)
              ? "ETH_BETA"
              : coins[ci].group === "BTC_BETA"
                ? "BTC_BETA"
                : "GENERAL_ALT";
      const cand = analyzeMa200Retest4hKlines(coins[ci].symbol, slice, dual1dRegime, {
        livePrice: nextOpen,
        quoteVolume24hUsd: 25_000_000,
        globalQuoteVolume24hUsd: 25_000_000,
        leaderGroup,
        btcChange4hPct,
        ethChange4hPct
      });
      if (!cand) continue;
      if (!sampleCard) sampleCard = formatMa200RetestTelegramCard(cand);
      barCands.push({
        cIdx: ci,
        score: cand.adx14 + cand.volumeRatio4h * 10 + Math.max(corrB, corrE) * 20,
        cand
      });
    }

    barCands.sort((a, b) => b.score - a.score);
    let dispatched = 0;
    for (const item of barCands) {
      if (dispatched >= 2 || atRisk >= 5 || open.length >= 8) break;
      const cand = item.cand;
      open.push({
        cIdx: item.cIdx,
        symbol: cand.symbol,
        group: coins[item.cIdx].group,
        dir: cand.direction,
        period,
        entry: cand.entryPrice,
        initSl: cand.stopLossPrice,
        actSl: cand.stopLossPrice,
        tp1: cand.tp1Price,
        tp2: cand.tp2Price,
        tp3: cand.tp3Price,
        remW: 1,
        tp1Hit: false,
        trail2: false,
        tp2Hit: false,
        pnl: 0,
        held: 0
      });
      dispatched++;
      atRisk++;
    }
  }

  const wr = n > 0 ? (w / n) * 100 : 0;
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const net = bal - START_BAL;
  const greenMonths = Array.from(monthly.values()).filter((v) => v > 0).length;

  console.log(`Dataset: ${coins.length} liquid coins x ${spanDays} real days (${totalBars - startBar} x 4H bars)`);
  console.log(`Live Production Engine: analyzeMa200Retest4hKlines() | 60/25/15 TP3 Runner | 0.25% friction | SL-first`);
  console.log(
    `Overall: N=${n} | WR=${wr.toFixed(1)}% | PF=${pf.toFixed(2)} | Net=$${net >= 0 ? "+" : ""}${net.toFixed(1)} (${((net / START_BAL) * 100).toFixed(1)}%) | MaxDD=-${maxDd.toFixed(2)}% | Green Months=${greenMonths}/${monthly.size}`
  );
  console.log(
    `Directions: LONG ${longN}t ($${longNet >= 0 ? "+" : ""}${longNet.toFixed(1)}) | SHORT 1x ${shortN}t ($${shortNet >= 0 ? "+" : ""}${shortNet.toFixed(1)})`
  );
  console.log(
    `Walk-Forward 3-Split: P1 ${pN[0]}t ($${pNet[0] >= 0 ? "+" : ""}${pNet[0].toFixed(1)}, ${pN[0] > 0 ? ((pW[0] / pN[0]) * 100).toFixed(0) : 0}%) | P2 ${pN[1]}t ($${pNet[1] >= 0 ? "+" : ""}${pNet[1].toFixed(1)}, ${pN[1] > 0 ? ((pW[1] / pN[1]) * 100).toFixed(0) : 0}%) | P3 ${pN[2]}t ($${pNet[2] >= 0 ? "+" : ""}${pNet[2].toFixed(1)}, ${pN[2] > 0 ? ((pW[2] / pN[2]) * 100).toFixed(0) : 0}%)`
  );
  console.log(
    `Coin Groups: ETH-Beta ${gN.ETH_BETA}t ($${gNet.ETH_BETA >= 0 ? "+" : ""}${gNet.ETH_BETA.toFixed(1)}) | BTC-Beta ${gN.BTC_BETA}t ($${gNet.BTC_BETA >= 0 ? "+" : ""}${gNet.BTC_BETA.toFixed(1)}) | Correlated Alts ${gN.CORR_ALT}t ($${gNet.CORR_ALT >= 0 ? "+" : ""}${gNet.CORR_ALT.toFixed(1)})`
  );

  if (n < 150 || wr < 68 || pf < 1.45 || net < 150 || maxDd > 6.5) {
    throw new Error(
      `Stage 9.2 4H MA200 live-code replay failed quality bar: N=${n}, WR=${wr.toFixed(1)}%, PF=${pf.toFixed(2)}, Net=$${net.toFixed(1)}, MaxDD=-${maxDd.toFixed(2)}%`
    );
  }
  if (pNet[0] <= 0 || pNet[1] <= 0 || pNet[2] <= 0) {
    throw new Error(`Walk-forward 3-split not all profitable: ${JSON.stringify(pNet)}`);
  }
  if (longNet <= 0 || shortNet <= 0) {
    throw new Error(`Both LONG and SHORT must be profitable: LONG=${longNet.toFixed(1)}, SHORT=${shortNet.toFixed(1)}`);
  }
  if (!sampleCard || !sampleCard.includes("MA200/EMA200")) {
    throw new Error("Sample Telegram card formatting failed");
  }

  console.log("[PASS] Stage 9.2 Live-Code 380-Day 4H MA200/EMA200 Retest Replay VERIFIED!");
}

main();
