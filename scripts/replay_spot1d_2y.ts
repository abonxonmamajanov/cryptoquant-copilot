import fs from "fs";
import path from "path";
import {
  analyzeSpot1dKlines,
  evaluateBtcDailyGateFromKlines,
  formatSpot1dTelegramCard,
  SPOT_1D_CONFIG
} from "../src/services/spot1d.service";
import type { MexcKline } from "../src/services/mexcClient.service";

// =============================================================================
// STAGE 9.0 — OFFICIAL 2.2-YEAR (BULL + BEAR) LIVE-CODE SPOT_1D VERIFIER
// Calls LIVE analyzeSpot1dKlines() & evaluateBtcDailyGateFromKlines() from src/
// across 48 liquid coins x 795 real trading days (Bull +65.6% + Bear -54.1%),
// with 0.25% round-trip friction, SL-first rule, and zero lookahead.
// =============================================================================

type CompactBar = [number, number, number, number, number, number, number];
interface Cache2Y {
  coins: Array<{ symbol: string; k1d: CompactBar[] }>;
}

const CACHE_PATH = path.join(process.cwd(), "data", "cache_2y_1d.json");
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

function main() {
  if (!fs.existsSync(CACHE_PATH)) {
    throw new Error(`Missing 2Y 1D cache at ${CACHE_PATH}`);
  }
  const bundle = JSON.parse(fs.readFileSync(CACHE_PATH, "utf-8")) as Cache2Y;
  const btcRaw = bundle.coins.find((c) => c.symbol === "BTCUSDT");
  if (!btcRaw) throw new Error("BTCUSDT missing from 1D cache");

  const totalDays = btcRaw.k1d.length;
  const startDay = 205;
  const splitDay = totalDays - 395;
  const btcTimes = btcRaw.k1d.map((b) => b[0]);

  const coins = bundle.coins.map((c) => {
    const klines = c.k1d.map(toKline);
    const tsMap = new Map<number, number>();
    c.k1d.forEach((b, i) => tsMap.set(b[0], i));
    const dayIdx = new Int32Array(totalDays).fill(-1);
    for (let t = 0; t < totalDays; t++) {
      const bi = tsMap.get(btcTimes[t]);
      if (bi !== undefined) dayIdx[t] = bi;
    }
    return { symbol: c.symbol, klines, dayIdx };
  });
  const btc = coins.find((c) => c.symbol === "BTCUSDT")!;

  interface Pos {
    cIdx: number;
    period: 0 | 1;
    entry: number;
    initSl: number;
    actSl: number;
    tp1: number;
    tp2: number;
    remW: number;
    tp1Hit: boolean;
    trail2: boolean;
    pnl: number;
    held: number;
  }

  const closeLeg = (p: Pos, w: number, px: number) => {
    const cw = Math.min(w, p.remW);
    if (cw <= 0) return;
    const g = ((px - p.entry) / p.entry) * 100;
    p.pnl += SIZE_USD * cw * (g / 100) - SIZE_USD * cw * (FRICTION_PCT / 100);
    p.remW = Math.max(0, p.remW - cw);
  };

  let bal = START_BAL;
  let peak = START_BAL;
  let maxDd = 0;
  const open: Pos[] = [];
  const lastEntry = new Int32Array(coins.length).fill(-999);
  let n = 0, w = 0, gw = 0, gl = 0;
  const pN = [0, 0], pW = [0, 0], pNet = [0, 0];
  const coinSet = new Set<string>();
  let sampleCandidate: ReturnType<typeof analyzeSpot1dKlines> = null;
  let sampleSlice: MexcKline[] | null = null;

  for (let t = startDay; t < totalDays; t++) {
    const isFinal = t === totalDays - 1;
    const period: 0 | 1 = t < splitDay ? 0 : 1;

    // 1. Evaluate open positions on day t (worst-case SL first)
    for (let i = open.length - 1; i >= 0; i--) {
      const p = open[i];
      const c = coins[p.cIdx];
      const bi = c.dayIdx[t];
      if (bi < 0) continue;
      const bar = c.klines[bi];
      p.held++;
      const risk = Math.max(p.entry - p.initSl, p.entry * 0.02);
      let done = false;

      if (bar.low <= p.actSl) {
        closeLeg(p, p.remW, p.actSl);
        done = true;
      } else {
        if (!p.tp1Hit && bar.high >= p.tp1) {
          closeLeg(p, SPOT_1D_CONFIG.tp1Weight, p.tp1);
          p.tp1Hit = true;
          p.actSl = p.entry + risk * SPOT_1D_CONFIG.postTp1SlR;
        }
        if (p.tp1Hit && !p.trail2 && bar.high >= p.entry + risk * SPOT_1D_CONFIG.trailTriggerR) {
          p.trail2 = true;
          p.actSl = p.entry + risk * SPOT_1D_CONFIG.trailLockR;
        }
        if (bar.high >= p.tp2 && p.remW > 0) {
          closeLeg(p, p.remW, p.tp2);
          done = true;
        } else if (p.held >= SPOT_1D_CONFIG.maxHoldDays || isFinal) {
          closeLeg(p, p.remW, bar.close);
          done = true;
        }
      }

      if (done) {
        bal += p.pnl;
        if (bal > peak) peak = bal;
        const dd = ((peak - bal) / peak) * 100;
        if (dd > maxDd) maxDd = dd;
        n++;
        pN[p.period]++;
        pNet[p.period] += p.pnl;
        coinSet.add(c.symbol);
        if (p.pnl > 0) {
          w++;
          gw += p.pnl;
          pW[p.period]++;
        } else {
          gl += -p.pnl;
        }
        open.splice(i, 1);
      }
    }

    if (isFinal || open.length >= 6) continue;

    // 2. LIVE evaluateBtcDailyGateFromKlines (pass dummy forming bar at end so slice(0,-1) ends at day t)
    const bbi = btc.dayIdx[t];
    if (bbi < 201) continue;
    const btcSlice = [...btc.klines.slice(Math.max(0, bbi - 249), bbi + 1), btc.klines[bbi]];
    const gate = evaluateBtcDailyGateFromKlines(btcSlice, 0);
    if (!gate.allowed) continue;

    const cands: Array<{ cIdx: number; cand: NonNullable<ReturnType<typeof analyzeSpot1dKlines>> }> = [];
    for (let cIdx = 0; cIdx < coins.length; cIdx++) {
      const c = coins[cIdx];
      const bi = c.dayIdx[t];
      if (
        bi < 201 ||
        t - lastEntry[cIdx] < SPOT_1D_CONFIG.reentryCooldownDays ||
        open.some((o) => o.cIdx === cIdx)
      ) {
        continue;
      }
      const slice = [...c.klines.slice(Math.max(0, bi - 249), bi + 1), c.klines[bi]];
      const cand = analyzeSpot1dKlines(
        c.symbol,
        slice,
        25_000_000,
        "✅ Sog'lom",
        c.klines[bi].close,
        gate.reasonUz
      );
      if (!cand) continue;
      if (!sampleCandidate) {
        sampleCandidate = cand;
        sampleSlice = slice;
      }
      cands.push({ cIdx, cand });
    }

    cands.sort((a, b) => a.cand.rsi2 - b.cand.rsi2);
    for (const item of cands.slice(0, 2)) {
      if (open.length >= 6) break;
      open.push({
        cIdx: item.cIdx,
        period,
        entry: item.cand.entryPrice,
        initSl: item.cand.stopLossPrice,
        actSl: item.cand.stopLossPrice,
        tp1: item.cand.tp1Price,
        tp2: item.cand.tp2Price,
        remW: 1,
        tp1Hit: false,
        trail2: false,
        pnl: 0,
        held: 0
      });
      lastEntry[item.cIdx] = t;
    }
  }

  const wr = n > 0 ? Number(((w / n) * 100).toFixed(1)) : 0;
  const pf = gl > 0 ? Number((gw / gl).toFixed(2)) : 99;
  const net = Number((gw - gl).toFixed(2));
  const bullWr = pN[0] > 0 ? Number(((pW[0] / pN[0]) * 100).toFixed(1)) : 0;
  const bearWr = pN[1] > 0 ? Number(((pW[1] / pN[1]) * 100).toFixed(1)) : 0;

  console.log("=======================================================================");
  console.log("  STAGE 9.0 — LIVE-CODE 2.2-YEAR SPOT_1D PRO VERIFICATION REPORT");
  console.log("=======================================================================");
  console.log(`Window: ${new Date(btcTimes[startDay]).toISOString().slice(0, 10)} -> ${new Date(btcRaw.k1d[totalDays - 1][6]).toISOString().slice(0, 10)} (${totalDays - startDay} real days, ${coins.length} coins)`);
  console.log(`Trades: ${n} (${coinSet.size} coins) | Wins: ${w} | Losses: ${n - w}`);
  console.log(`Win Rate: ${wr}% | Profit Factor: ${pf} | Net PnL: ${net >= 0 ? "+" : ""}$${net} | MaxDD: -${maxDd.toFixed(2)}%`);
  console.log(`  BULL (+65.6% BTC): ${pN[0]} trades | ${bullWr}% WR | ${pNet[0] >= 0 ? "+" : ""}$${pNet[0].toFixed(2)}`);
  console.log(`  BEAR (-54.1% BTC): ${pN[1]} trades | ${bearWr}% WR | ${pNet[1] >= 0 ? "+" : ""}$${pNet[1].toFixed(2)}`);

  // Verify live-price anti-chase guard & card formatting
  if (!sampleCandidate || !sampleSlice) {
    throw new Error("Expected at least one live SPOT_1D candidate during 2.2y replay");
  }
  const chasedRes = analyzeSpot1dKlines(
    sampleCandidate.symbol,
    sampleSlice,
    25_000_000,
    "✅ Sog'lom",
    sampleCandidate.closedBarClose * 1.035 // +3.5% chased live price -> MUST reject!
  );
  if (chasedRes !== null) {
    throw new Error("Anti-chase guard FAILED: accepted +3.5% drifted live price!");
  }
  const freshLive = sampleCandidate.closedBarClose * 1.005;
  const freshRes = analyzeSpot1dKlines(
    sampleCandidate.symbol,
    sampleSlice,
    25_000_000,
    "✅ Sog'lom",
    freshLive
  );
  if (!freshRes || Math.abs(freshRes.entryPrice - freshLive) / freshLive > 0.005) {
    throw new Error("Live entry price guard FAILED: entryPrice did not use live price!");
  }
  if (freshRes.stopLossPct < 4.9 || freshRes.stopLossPct > 7.1) {
    throw new Error(`SL bounds check FAILED: ${freshRes.stopLossPct}% not in 5-7% range`);
  }
  const card = formatSpot1dTelegramCard(freshRes);
  if (!card.includes("RSI(2)") || !card.includes("70%")) {
    throw new Error("Telegram card formatting check FAILED");
  }

  console.log(`Anti-Chase & Live Entry Guard: PASS (SL=-${freshRes.stopLossPct}%, liveEntry=${freshRes.entryPrice})`);

  if (wr < 78 || pf < 1.8 || net <= 0 || maxDd > 4.0) {
    throw new Error(`SPOT_1D Pro quality gates FAILED: WR=${wr}%, PF=${pf}, Net=${net}, MaxDD=${maxDd}%`);
  }
  console.log("\n✅ STAGE 9.0 SPOT_1D PRO LIVE-CODE VERIFICATION PASSED ALL GATES!");
}

main();
