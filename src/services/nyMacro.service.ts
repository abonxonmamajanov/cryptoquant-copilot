import axios from "axios";
import { env } from "../config/env";
import { resilientHttpsAgent } from "./marketHealth.service";
import { fetchMexcTicker24h } from "./mexcClient.service";
import { generateNyMacroAiReport } from "./aiAnalyst.service";
import { sendTelegramTextMessage } from "../agents/executive.agent";
import { pushActivityLog } from "./activityLog.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";

// =============================================================================
// STAGE 8.0 — NY OPEN / NY CLOSE INSTITUTIONAL MACRO ENGINE (SPX, DXY, US10Y)
// Ported from CryptoHajmBot (watcherbot) into pure Node.js/TypeScript:
// - Fetches live S&P 500 (^GSPC), US Dollar Index (DX-Y.NYB), 10Y Yield (^TNX)
//   from Yahoo Finance public v8 chart API + live BTC/USDT from MEXC.
// - Fires Mon-Fri at 18:30 UZT (NY Open) & Tue-Sat 01:00 UZT (NY Close).
// - Uses Gemini AI Analyst with graceful deterministic fallback.
// =============================================================================

export interface NyMacroSnapshot {
  fetchedAt: string;
  spx: number | null;
  spxChgPct: number | null;
  dxy: number | null;
  dxyChgPct: number | null;
  us10y: number | null;
  us10yChgPct: number | null;
  goldPrice: number | null;
  goldChgPct: number | null;
  btcPrice: number | null;
  btcChg24hPct: number | null;
  analysisText?: string;
  usedAi?: boolean;
}

interface NyMacroCursorState {
  lastSentSlot: string;
  updatedAt: string;
}

const NY_CURSOR_FILE = "ny_macro_state.json";
let nyMacroEnabled =
  (process.env.NY_MACRO_ENABLED ?? env.NY_MACRO_ENABLED ?? "true").toLowerCase() !== "false";
let nyCursor: NyMacroCursorState =
  readJsonFileSafe<NyMacroCursorState>(NY_CURSOR_FILE) ?? {
    lastSentSlot: "",
    updatedAt: new Date().toISOString()
  };
let latestNyMacroSnapshot: NyMacroSnapshot | null = null;
let nyMacroTimer: NodeJS.Timeout | null = null;

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<NyMacroCursorState>("ny_macro_state");
  if (remote?.lastSentSlot) {
    nyCursor = remote;
  }
});

function saveCursor(): void {
  nyCursor.updatedAt = new Date().toISOString();
  persistDualState("ny_macro_state", NY_CURSOR_FILE, nyCursor);
}

async function fetchYahooQuote(
  ticker: string
): Promise<{ price: number | null; chgPct: number | null }> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=1d&range=5d`;
    const res = await axios.get<{
      chart?: {
        result?: Array<{
          meta?: { regularMarketPrice?: number; chartPreviousClose?: number };
          indicators?: { quote?: Array<{ close?: Array<number | null> }> };
        }>;
      };
    }>(url, {
      timeout: 7000,
      httpsAgent: resilientHttpsAgent,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; CryptoQuant-Copilot/0.8)"
      }
    });

    const result = res.data?.chart?.result?.[0];
    const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0
    );
    const price =
      typeof result?.meta?.regularMarketPrice === "number" && result.meta.regularMarketPrice > 0
        ? result.meta.regularMarketPrice
        : closes.length > 0
          ? closes[closes.length - 1]
          : null;
    const prev =
      closes.length >= 2
        ? closes[closes.length - 2]
        : typeof result?.meta?.chartPreviousClose === "number" &&
            result.meta.chartPreviousClose > 0
          ? result.meta.chartPreviousClose
          : null;

    const chgPct =
      price !== null && prev !== null && prev > 0
        ? Number((((price - prev) / prev) * 100).toFixed(2))
        : null;

    return {
      price: price !== null ? Number(price.toFixed(ticker === "^TNX" ? 3 : 2)) : null,
      chgPct
    };
  } catch {
    return { price: null, chgPct: null };
  }
}

export async function fetchNyMacroSnapshot(
  eventName = "Global Makro Tahlil"
): Promise<NyMacroSnapshot> {
  const [spxQ, dxyQ, us10yQ, goldYahoo, paxgQ, btcQ] = await Promise.all([
    fetchYahooQuote("^GSPC"),
    fetchYahooQuote("DX-Y.NYB"),
    fetchYahooQuote("^TNX"),
    fetchYahooQuote("GC=F"),
    fetchMexcTicker24h("PAXGUSDT").catch(() => null),
    fetchMexcTicker24h("BTCUSDT").catch(() => null)
  ]);

  const goldPrice =
    goldYahoo.price ?? (paxgQ ? Number(paxgQ.lastPrice.toFixed(2)) : null);
  const goldChgPct =
    goldYahoo.chgPct ?? (paxgQ ? Number(paxgQ.priceChangePercent.toFixed(2)) : null);

  const ai = await generateNyMacroAiReport({
    eventName,
    spx: spxQ.price,
    spxChgPct: spxQ.chgPct,
    dxy: dxyQ.price,
    dxyChgPct: dxyQ.chgPct,
    us10y: us10yQ.price,
    us10yChgPct: us10yQ.chgPct,
    goldPrice,
    goldChgPct,
    btcPrice: btcQ ? Number(btcQ.lastPrice.toFixed(2)) : null,
    btcChg24hPct: btcQ ? Number(btcQ.priceChangePercent.toFixed(2)) : null
  });

  const snap: NyMacroSnapshot = {
    fetchedAt: new Date().toISOString(),
    spx: spxQ.price,
    spxChgPct: spxQ.chgPct,
    dxy: dxyQ.price,
    dxyChgPct: dxyQ.chgPct,
    us10y: us10yQ.price,
    us10yChgPct: us10yQ.chgPct,
    goldPrice,
    goldChgPct,
    btcPrice: btcQ ? Number(btcQ.lastPrice.toFixed(2)) : null,
    btcChg24hPct: btcQ ? Number(btcQ.priceChangePercent.toFixed(2)) : null,
    analysisText: ai.text,
    usedAi: ai.usedAi
  };
  latestNyMacroSnapshot = snap;
  return snap;
}

export function formatNyMacroTelegramCard(eventName: string, snap: NyMacroSnapshot): string {
  const fmt = (v: number | null) =>
    v === null ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
  return [
    `🔔 *${eventName} — MAKRO TAHLIL*`,
    ``,
    `🇺🇸 *S&P 500 (SPX):* \`${snap.spx ?? "—"}\` (${fmt(snap.spxChgPct)})`,
    `💵 *Dollar Indeksi (DXY):* \`${snap.dxy ?? "—"}\` (${fmt(snap.dxyChgPct)})`,
    `🥇 *Oltin (Gold):* \`$${snap.goldPrice ?? "—"}\` (${fmt(snap.goldChgPct)})`,
    `🏦 *US10Y Obligatsiya:* \`${snap.us10y ?? "—"}%\` (${fmt(snap.us10yChgPct)})`,
    `₿ *Bitcoin (BTC):* \`$${snap.btcPrice ?? "—"}\` (${fmt(snap.btcChg24hPct)})`,
    ``,
    snap.analysisText || "Makro ma'lumotlar tahlil qilinmoqda.",
    ``,
    `_${snap.usedAi ? "🤖 Gemini AI Makro Tahlilchisi" : "📊 CryptoQuant Makro Tahlil"}_`
  ].join("\n");
}

export async function sendNyMacroReportNow(
  eventName = "Global Makro Tahlil"
): Promise<{ sent: boolean; snapshot: NyMacroSnapshot }> {
  const snap = await fetchNyMacroSnapshot(eventName);
  const text = formatNyMacroTelegramCard(eventName, snap);
  const res = await sendTelegramTextMessage(text);
  pushActivityLog(
    "MACRO",
    "INFO",
    `${eventName} hisoboti tayyorlandi (SPX: ${snap.spx ?? "—"}, DXY: ${snap.dxy ?? "—"}, US10Y: ${snap.us10y ?? "—"}%)`
  );
  return { sent: res.sent, snapshot: snap };
}

export function getLatestNyMacroSnapshot(): NyMacroSnapshot | null {
  return latestNyMacroSnapshot;
}

export function isNyMacroEnabled(): boolean {
  return nyMacroEnabled;
}

export function setNyMacroEnabled(enabled: boolean): boolean {
  nyMacroEnabled = enabled;
  return nyMacroEnabled;
}

export function startNyMacroScheduler(): void {
  if (nyMacroTimer) return;
  nyMacroTimer = setInterval(() => {
    if (!nyMacroEnabled) return;
    // Compute Tashkent local time (UTC+5)
    const nowUzt = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const day = nowUzt.getUTCDay(); // 0=Sun, 1=Mon ... 5=Fri, 6=Sat
    const hour = nowUzt.getUTCHours();
    const min = nowUzt.getUTCMinutes();
    const dateKey = nowUzt.toISOString().slice(0, 10);

    const isNyOpen = day >= 1 && day <= 5 && hour === 18 && min >= 30 && min <= 39;
    const isNyClose = day >= 2 && day <= 6 && hour === 1 && min >= 0 && min <= 9;

    if (isNyOpen || isNyClose) {
      const slot = `${dateKey}_${isNyOpen ? "NY_OPEN" : "NY_CLOSE"}`;
      if (nyCursor.lastSentSlot !== slot) {
        nyCursor.lastSentSlot = slot;
        saveCursor();
        const label = isNyOpen ? "New York OPEN 🗽 (18:30 UZT)" : "New York CLOSE 🌃 (01:00 UZT)";
        sendNyMacroReportNow(label).catch((err) => {
          console.error("[NY Macro] Report failed:", err instanceof Error ? err.message : err);
        });
      }
    }
  }, 60_000);
  nyMacroTimer.unref();
}

export function stopNyMacroScheduler(): void {
  if (nyMacroTimer) {
    clearInterval(nyMacroTimer);
    nyMacroTimer = null;
  }
}
