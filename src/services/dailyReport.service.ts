import { getDemoPortfolioSummary } from "./demoPortfolio.service";
import { generatePortfolioPdfBuffer } from "./pdfReport.service";
import { sendTelegramPdfReport, sendTelegramTextMessage } from "../agents/executive.agent";
import { get24hSignalReport, getWeeklySignalReport } from "./signalTracker.service";
import { pushActivityLog } from "./activityLog.service";
import { generateDailyAiSummary, generateWeeklyAiSummary } from "./aiAnalyst.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";

// =============================================================================
// STAGE 8.0 — DAILY (21:00 UZT) & WEEKLY (SUN 23:00 UZT) AI REPORT SCHEDULER
// - Persists sent cursors to PostgreSQL/JSON so Render restarts never duplicate.
// - Enhances both reports with Gemini AI analyst summaries (graceful fallback).
// =============================================================================

interface ReportCursorState {
  lastDailyDateUzt: string;
  lastWeeklyDateUzt: string;
  updatedAt: string;
}

const CURSOR_FILE = "report_cursors.json";
let cursors: ReportCursorState =
  readJsonFileSafe<ReportCursorState>(CURSOR_FILE) ?? {
    lastDailyDateUzt: "",
    lastWeeklyDateUzt: "",
    updatedAt: new Date().toISOString()
  };

let dailyInterval: NodeJS.Timeout | null = null;

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Partial<ReportCursorState>>("report_cursors");
  if (remote && typeof remote === "object") {
    cursors = {
      lastDailyDateUzt: String(remote.lastDailyDateUzt || cursors.lastDailyDateUzt),
      lastWeeklyDateUzt: String(remote.lastWeeklyDateUzt || cursors.lastWeeklyDateUzt),
      updatedAt: String(remote.updatedAt || new Date().toISOString())
    };
  }
});

function saveCursors(): void {
  cursors.updatedAt = new Date().toISOString();
  persistDualState("report_cursors", CURSOR_FILE, cursors);
}

export async function sendDailySummaryNow(): Promise<{
  sentText: boolean;
  sentPdf: boolean;
  usedAi: boolean;
  mode: "LIVE_TELEGRAM" | "DRY_RUN";
}> {
  const s = getDemoPortfolioSummary();
  const report24h = get24hSignalReport();

  const statsPromptText = [
    `24s jami: ${report24h.total} ta | TP: ${report24h.tpCount} | BE: ${report24h.beCount} | SL: ${report24h.slCount}`,
    `Aniqlik: ${report24h.accuracyPct}% | 24s Sof PnL: ${report24h.netPnlPct}%`,
    `Top koinlar: ${report24h.byCoin
      .slice(0, 5)
      .map((c) => `${c.symbol} (${c.netPnlPct >= 0 ? "+" : ""}${c.netPnlPct}%)`)
      .join(", ") || "yo'q"}`
  ].join("\n");

  const ai = await generateDailyAiSummary(statsPromptText);
  const fullText = `${report24h.formattedTelegramText}\n\n🤖 *AI Xulosasi:*\n_${ai.text}_`;

  const textRes = await sendTelegramTextMessage(fullText);
  const pdfBuf = await generatePortfolioPdfBuffer(s);
  const dateTag = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const pdfRes = await sendTelegramPdfReport(
    pdfBuf,
    `cryptoquant-daily-${dateTag}.pdf`,
    `📊 Kunlik hisobot (${dateTag}) | Demo Balans: $${s.currentBalanceUsd.toFixed(2)}`
  );

  pushActivityLog(
    "EXECUTIVE",
    "INFO",
    `24s kunlik hisobot yuborildi (${report24h.total} ta signal, aniqlik ${report24h.accuracyPct}%, AI: ${ai.usedAi ? "Gemini" : "Fallback"})`
  );

  return {
    sentText: textRes.sent,
    sentPdf: pdfRes.sent,
    usedAi: ai.usedAi,
    mode: textRes.mode
  };
}

export async function sendWeeklySummaryNow(): Promise<{
  sentText: boolean;
  usedAi: boolean;
  mode: "LIVE_TELEGRAM" | "DRY_RUN";
  formattedText: string;
}> {
  const weekly = getWeeklySignalReport();
  const ai = await generateWeeklyAiSummary(weekly.statsSummaryForAi);
  const fullText = `${weekly.formattedTelegramText}\n\n🤖 *Haftalik AI Murabbiy Xulosasi:*\n_${ai.text}_`;
  const textRes = await sendTelegramTextMessage(fullText);

  pushActivityLog(
    "EXECUTIVE",
    "INFO",
    `Haftalik hisobot yuborildi (${weekly.total} ta signal, aniqlik ${weekly.accuracyPct}%, AI: ${ai.usedAi ? "Gemini" : "Fallback"})`
  );

  return {
    sentText: textRes.sent,
    usedAi: ai.usedAi,
    mode: textRes.mode,
    formattedText: fullText
  };
}

export function startDailyReportScheduler(): void {
  if (dailyInterval) return;
  // Check every 60s in Tashkent time (UTC+5):
  // - Daily report: every day at 21:00–21:09 UZT (16:00 UTC)
  // - Weekly report: every Sunday at 23:00–23:09 UZT (18:00 UTC)
  dailyInterval = setInterval(() => {
    const nowUzt = new Date(Date.now() + 5 * 60 * 60 * 1000);
    const uztDay = nowUzt.getUTCDay(); // 0 = Sunday
    const uztHour = nowUzt.getUTCHours();
    const uztMin = nowUzt.getUTCMinutes();
    const todayKey = nowUzt.toISOString().slice(0, 10);

    if (uztHour === 21 && uztMin <= 9 && cursors.lastDailyDateUzt !== todayKey) {
      cursors.lastDailyDateUzt = todayKey;
      saveCursors();
      sendDailySummaryNow().catch((err) => {
        console.error("[Daily Report] Failed:", err instanceof Error ? err.message : err);
      });
    }

    if (uztDay === 0 && uztHour === 23 && uztMin <= 9 && cursors.lastWeeklyDateUzt !== todayKey) {
      cursors.lastWeeklyDateUzt = todayKey;
      saveCursors();
      sendWeeklySummaryNow().catch((err) => {
        console.error("[Weekly Report] Failed:", err instanceof Error ? err.message : err);
      });
    }
  }, 60_000);
  dailyInterval.unref();
}

export function stopDailyReportScheduler(): void {
  if (dailyInterval) {
    clearInterval(dailyInterval);
    dailyInterval = null;
  }
}
