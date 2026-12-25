import axios from "axios";
import { env } from "../config/env";
import { ScoutCandidate } from "./scout.agent";
import { TechnicalAnalysisResult } from "./technician.agent";
import { MacroFlowResult } from "./macroFlow.agent";
import { CriticRiskResult } from "./criticRisk.agent";
import type { DemoTradeItem } from "../services/demoPortfolio.service";
import type { FundamentalReport } from "../services/fundamental.service";
import { buildTelegramSignalReplyMarkup } from "../utils/exchangeLinks";
import { fetchMexcKlines } from "../services/mexcClient.service";
import { generate15mChartPng } from "../services/chartGenerator.service";
import { getCurrentTradingSession } from "../utils/tradingSession";
import type { OrderFlowReport } from "../services/orderFlow.service";
import { getAllSubscribers } from "../services/subscription.service";

export interface ExecutiveDispatchResult {
  symbol: string;
  mode: "LIVE_TELEGRAM" | "DRY_RUN";
  sent: boolean;
  telegramMessage: string;
  telegramMessageId: number | null;
  recipientMessageIds?: Record<string, number>;
  chartAttached?: boolean;
  error?: string;
}

export interface TelegramSendResult {
  mode: "LIVE_TELEGRAM" | "DRY_RUN";
  sent: boolean;
  telegramMessageId: number | null;
  error?: string;
}

function roundPrice(price: number): number {
  if (!Number.isFinite(price) || price === 0) return 0;
  const abs = Math.abs(price);
  if (abs >= 100) return Number(price.toFixed(2));
  if (abs >= 1) return Number(price.toFixed(4));
  if (abs >= 0.01) return Number(price.toFixed(5));
  if (abs >= 0.0001) return Number(price.toFixed(7));
  if (abs >= 0.000001) return Number(price.toFixed(9));
  return Number(price.toPrecision(5));
}

export function formatEntryZoneRange(entryPrice: number): string {
  const low = roundPrice(entryPrice * 0.997);
  const high = roundPrice(entryPrice * 1.003);
  return `${low} – ${high}`;
}

export function formatThreeLineAgentSummary(
  tech: TechnicalAnalysisResult,
  macro: MacroFlowResult,
  critic: CriticRiskResult,
  fundamental?: FundamentalReport,
  orderFlow?: OrderFlowReport
): string[] {
  const trend1h = macro.trend1h ?? macro.regime;
  const trend4h = macro.trend4h ?? macro.regime;

  let rsiStateUz = "Sog'lom";
  if (tech.rsi14 < 40) rsiStateUz = "Sotilgan";
  else if (tech.rsi14 <= 60) rsiStateUz = "Sog'lom";
  else if (tech.rsi14 <= 70) rsiStateUz = "Faol";
  else rsiStateUz = "Qizigan";

  let buyerStrengthUz = "Muvozanatli";
  if (macro.bidAskRatio >= 1.25) buyerStrengthUz = "Xaridorlar ustun";
  else if (macro.bidAskRatio < 0.9) buyerStrengthUz = "Sotuv bosimi";

  const exchanges = (macro.exchanges && macro.exchanges.length > 0 ? macro.exchanges : ["MEXC"]).join(
    "+"
  );
  const orderFlowProof =
    orderFlow && !orderFlow.degraded
      ? `OBI ${orderFlow.weightedObiRatio}x | Taker Buy ${orderFlow.takerBuyPct}%`
      : `${buyerStrengthUz} (${macro.bidAskRatio}x, ${exchanges})`;
  const fundamentalBadge = fundamental?.badgeUz ?? "✅ Sog'lom";
  const sessionLabelUz = getCurrentTradingSession().labelUz;
  const softWarning = critic.softWarnings?.[0] || "";

  const adxSegment = typeof tech.adx14 === "number" ? ` | ADX: ${Math.round(tech.adx14)}` : "";
  const oiSegment =
    typeof macro.openInterestChange1hPct === "number"
      ? ` | OI: ${macro.openInterestChange1hPct >= 0 ? "+" : ""}${macro.openInterestChange1hPct}%`
      : "";
  const stratSegment =
    critic.strategyType === "MEAN_REV_TREND" || tech.isMeanRevTrend
      ? " [Precision BB Mean-Rev]"
      : critic.strategyType === "CLEAN_BREAKOUT" || tech.isCleanBreakout
        ? " [Precision Breakout]"
        : tech.isPullbackReclaim
          ? " [Pullback]"
          : tech.isRallyRejection
            ? " [Rally-Rejection]"
            : "";

  return [
    `• *Trend:* 15M/${trend1h}/${trend4h}${stratSegment} | RSI: ${Math.round(tech.rsi14)} (${rsiStateUz})${adxSegment}`,
    `• *Bozor:* ${orderFlowProof}${oiSegment} | Fundamental: ${fundamentalBadge}`,
    `• *Eslatma:* ${sessionLabelUz}${softWarning ? " • " + softWarning : ""}`
  ];
}

export function formatTelegramSignalCard(
  scout: ScoutCandidate,
  tech: TechnicalAnalysisResult,
  macro: MacroFlowResult,
  critic: CriticRiskResult,
  fundamental?: FundamentalReport,
  orderFlow?: OrderFlowReport
): string {
  const entryZone = formatEntryZoneRange(tech.entryPrice);
  const tradeMode = critic.tradeMode ?? tech.tradeMode ?? "INTRADAY";
  const modeHeader = tradeMode === "SWING" ? "🏔️ SWING (4H)" : "⚡ INTRADAY (15M)";
  const isShort = tech.direction === "SHORT" || critic.direction === "SHORT";
  const dirLabel = isShort
    ? "🔴 *SHORT / SELL (1x — Xavfsiz Hedge / Nol likvidatsiya)*"
    : "🟢 *LONG (SPOT)*";
  const marketVenue = isShort ? "MEXC 1x Hedge" : "MEXC Spot";

  const tp1 =
    tech.tp1Price ??
    roundPrice(tech.entryPrice + (tech.takeProfitPrice - tech.entryPrice) * 0.6);
  const tp2 = tech.tp2Price ?? tech.takeProfitPrice;
  const tp3 =
    tech.tp3Price ??
    roundPrice(tech.entryPrice + (tech.takeProfitPrice - tech.entryPrice) * 1.35);
  const isMeanRev = critic.strategyType === "MEAN_REV_TREND" || tech.isMeanRevTrend;
  const isBreakout =
    !isMeanRev && (critic.strategyType === "CLEAN_BREAKOUT" || tech.isCleanBreakout);
  const tp1SplitLabel = isMeanRev
    ? "70% yopish → SL BE+"
    : isBreakout
      ? "65% yopish → SL BE+"
      : "60% yopish";
  const tp2SplitLabel = isMeanRev
    ? "30% asosiy"
    : isBreakout
      ? "35% asosiy"
      : "40% asosiy";
  const starsText = critic.longTermStars ? ` | ${critic.longTermStars.label}` : "";
  const sizeMult = critic.suggestedSizeMultiplier ?? 1.0;
  const threeLineSummary = formatThreeLineAgentSummary(tech, macro, critic, fundamental, orderFlow);

  const lines = [
    `🚀 *CRYPTOQUANT-COPILOT SIGNAL* | ${modeHeader}`,
    `${dirLabel}`,
    ``,
    `🪙 *Juftlik:* \`${scout.symbol}\` (${marketVenue})`,
    `📊 *Ishonch:* ${critic.confidenceScore}/100${starsText} | 💰 *Tavsiya hajm:* ${sizeMult.toFixed(1)}x`,
    ``,
    `🎯 *Kirish (Entry):* \`${tech.entryPrice}\` (Zona: \`${entryZone}\`)`,
    `✅ *TP1 (${tp1SplitLabel}):* \`${tp1}\``,
    `✅ *TP2 (${tp2SplitLabel}):* \`${tp2}\``,
    `🚀 *TP3 (Max runner):* \`${tp3}\``,
    `🛑 *Stop-Loss (SL):* \`${tech.stopLossPrice}\``,
    `⚖️ *Risk / Foyda (R:R):* 1:${tech.riskRewardRatio}`,
    ``,
    `🧠 *5-Agent tahlili:*`,
    ...threeLineSummary,
    ``,
    `⚠️ _Moliyaviy maslahat emas. Riskni o'zingiz boshqaring._`
  ];

  return lines.join("\n");
}

export function formatTp1BreakevenCard(trade: DemoTradeItem): string {
  const dirTag = trade.direction === "SHORT" ? "🔴 SHORT 1x" : "🟢 LONG";
  const isMeanRev = trade.strategyType === "MEAN_REV_TREND";
  const isBreakout = trade.strategyType === "CLEAN_BREAKOUT";
  const isPrecisionExit = isMeanRev || isBreakout;
  const tp1Pct = isMeanRev ? "70%" : isBreakout ? "65%" : "60%";
  const remPct = isMeanRev ? "30%" : isBreakout ? "35%" : "40%";
  const slModeUz = isPrecisionExit ? "zararsiz+ (BE+) himoyaga" : "yumshoq himoyaga";
  const trailNote = isPrecisionExit
    ? trade.direction === "SHORT"
      ? "-1.0R da -0.45R foyda himoyasiga tushadi"
      : "1.0R da +0.45R ga ko'tariladi"
    : trade.direction === "SHORT"
      ? "-2.3R da -0.5R foyda himoyasiga tushadi"
      : "2.3R da +0.5R ga ko'tariladi";
  return [
    `🎯 *TP1 URILDI (${trade.symbol} | ${dirTag})* — ${tp1Pct} foyda olindi! Qolgan ${remPct} SL \`${trade.stopLossPrice}\` ${slModeUz} surildi!`,
    ``,
    `🪙 *Juftlik:* \`${trade.symbol}\` (${trade.tradeMode} • ${dirTag})`,
    `✅ *TP1 (${tp1Pct}):* \`${trade.tp1Price}\` | 🎯 *TP2 (${remPct}):* \`${trade.tp2Price}\` | 🚀 *TP3:* \`${trade.tp3Price}\``,
    `🛡️ *Yangi Stop-Loss:* \`${trade.stopLossPrice}\` (${trailNote})`
  ].join("\n");
}

export function formatTradeClosedCard(trade: DemoTradeItem): string {
  const icon =
    trade.status === "TP_HIT"
      ? "✅"
      : trade.status === "BREAKEVEN_EXIT"
        ? "🛡️"
        : trade.status === "MANUAL_CLOSE"
          ? "🔴"
          : trade.status === "SL_HIT"
            ? "🛑"
            : "⏱️";
  const label =
    trade.status === "TP_HIT"
      ? "TAKE-PROFIT URILDI (TP_HIT)"
      : trade.status === "BREAKEVEN_EXIT"
        ? "TP1 HIMOYA YOPILDI"
        : trade.status === "MANUAL_CLOSE"
          ? "QO'LDA YOPILDI (MANUAL_CLOSE)"
          : trade.status === "SL_HIT"
            ? "STOP-LOSS URILDI (SL_HIT)"
            : "MUDDAT TUGADI (EXPIRED)";
  const pnlPct = trade.pnlPercent ?? 0;
  const pnlUsd = trade.pnlUsd ?? 0;
  const sign = pnlUsd >= 0 ? "+" : "";
  const dirTag = trade.direction === "SHORT" ? "SHORT 1x" : "LONG Spot";

  const lines = [
    `${icon} *DEMO SAVDO YOPILDI — ${label}*`,
    ``,
    `🪙 *Juftlik:* \`${trade.symbol}\` (${dirTag} | ${trade.tradeMode})`,
    `🎯 *Entry:* \`${trade.entryPrice}\` → *Exit:* \`${trade.exitPrice ?? "-"}\``,
    `💰 *Natija:* ${sign}${pnlPct}% (${sign}$${pnlUsd})`,
    `📦 *Pozitsiya hajmi:* $${trade.positionSizeUsd}`
  ];

  if (trade.slPostMortemReason) {
    lines.push(`🔎 *Post-Mortem sabab:* ${trade.slPostMortemReason}`);
  }
  lines.push(``, `⚠️ _Virtual demo portfel hisoboti._`);
  return lines.join("\n");
}

function isConfiguredSecret(val: string): boolean {
  const cleaned = (val || "").trim().toLowerCase();
  return cleaned.length > 5 && cleaned !== "pending" && cleaned !== "none";
}

function hasTelegramCredentials(): boolean {
  return (
    isConfiguredSecret(env.TELEGRAM_BOT_TOKEN) && isConfiguredSecret(env.TELEGRAM_CHANNEL_ID)
  );
}

export async function sendTelegramTextMessage(
  text: string,
  replyToMessageId?: number | null,
  replyMarkup?: Record<string, unknown>,
  targetChatId?: string
): Promise<TelegramSendResult> {
  const chatId = (targetChatId || env.TELEGRAM_CHANNEL_ID || "").trim();
  if (!isConfiguredSecret(env.TELEGRAM_BOT_TOKEN) || !isConfiguredSecret(chatId)) {
    return {
      mode: "DRY_RUN",
      sent: false,
      telegramMessageId: null
    };
  }

  const sendPayload = async (useMarkdown: boolean): Promise<TelegramSendResult> => {
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text: useMarkdown ? text : text.replace(/[*_`]/g, "")
    };
    if (useMarkdown) {
      payload.parse_mode = "Markdown";
    }
    if (typeof replyToMessageId === "number" && Number.isFinite(replyToMessageId) && replyToMessageId > 0) {
      payload.reply_to_message_id = replyToMessageId;
      payload.allow_sending_without_reply = true;
    }
    if (replyMarkup) {
      payload.reply_markup = replyMarkup;
    }

    const res = await axios.post<{ ok?: boolean; result?: { message_id?: number } }>(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
      payload,
      { timeout: 10000 }
    );
    const msgId =
      typeof res.data?.result?.message_id === "number" ? res.data.result.message_id : null;
    return {
      mode: "LIVE_TELEGRAM",
      sent: true,
      telegramMessageId: msgId
    };
  };

  try {
    return await sendPayload(true);
  } catch (err) {
    // Stage 8.0 Markdown Resilience: if Telegram rejects Markdown syntax (HTTP 400), retry cleanly as plain text
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 400) {
      try {
        return await sendPayload(false);
      } catch (plainErr) {
        return {
          mode: "LIVE_TELEGRAM",
          sent: false,
          telegramMessageId: null,
          error: plainErr instanceof Error ? plainErr.message : "Telegram plain-text fallback failed"
        };
      }
    }
    return {
      mode: "LIVE_TELEGRAM",
      sent: false,
      telegramMessageId: null,
      error: err instanceof Error ? err.message : "Telegram dispatch error"
    };
  }
}

export async function broadcastToExtraSubscribers(
  text: string,
  options: {
    direction?: "LONG" | "SHORT";
    tradeMode?: "INTRADAY" | "SWING" | "SPOT_1D";
    replyMarkup?: Record<string, unknown>;
    replyToMap?: Record<string, number>;
  } = {}
): Promise<Record<string, number>> {
  const sentMap: Record<string, number> = {};
  const ownerOnly = (process.env.OWNER_ONLY_MODE ?? env.OWNER_ONLY_MODE ?? "true").toLowerCase() !== "false";
  if (ownerOnly || !isConfiguredSecret(env.TELEGRAM_BOT_TOKEN)) return sentMap;

  const primaryChat = (env.TELEGRAM_CHANNEL_ID || "").trim();
  const subs = getAllSubscribers();
  for (const sub of subs) {
    if (!sub.telegramUserId || sub.telegramUserId === primaryChat) continue;
    if (sub.tier === "FREE") continue;
    if (
      options.direction &&
      sub.directionFilter &&
      sub.directionFilter !== "BOTH" &&
      sub.directionFilter !== options.direction
    ) {
      continue;
    }
    if (
      options.tradeMode &&
      options.tradeMode !== "SPOT_1D" &&
      sub.signalMode &&
      sub.signalMode !== "HYBRID" &&
      sub.signalMode !== options.tradeMode
    ) {
      continue;
    }
    const replyTo = options.replyToMap?.[sub.telegramUserId] ?? null;
    const res = await sendTelegramTextMessage(
      text,
      replyTo,
      options.replyMarkup,
      sub.telegramUserId
    ).catch(() => ({ sent: false, telegramMessageId: null }));
    if (res.sent && res.telegramMessageId) {
      sentMap[sub.telegramUserId] = res.telegramMessageId;
    }
  }
  return sentMap;
}

export async function sendTelegramPdfReport(
  pdfBuffer: Buffer,
  filename: string,
  caption: string
): Promise<TelegramSendResult> {
  if (!hasTelegramCredentials()) {
    return {
      mode: "DRY_RUN",
      sent: false,
      telegramMessageId: null
    };
  }

  try {
    const form = new FormData();
    form.append("chat_id", env.TELEGRAM_CHANNEL_ID);
    form.append("caption", caption);
    form.append(
      "document",
      new Blob([new Uint8Array(pdfBuffer)], { type: "application/pdf" }),
      filename
    );

    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(15000)
      }
    );

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      return {
        mode: "LIVE_TELEGRAM",
        sent: false,
        telegramMessageId: null,
        error: `Telegram sendDocument HTTP ${response.status}: ${bodyText}`
      };
    }

    let msgId: number | null = null;
    try {
      const json = (await response.json()) as { result?: { message_id?: number } };
      if (typeof json?.result?.message_id === "number") msgId = json.result.message_id;
    } catch {
      // Non-fatal
    }

    return {
      mode: "LIVE_TELEGRAM",
      sent: true,
      telegramMessageId: msgId
    };
  } catch (err) {
    return {
      mode: "LIVE_TELEGRAM",
      sent: false,
      telegramMessageId: null,
      error: err instanceof Error ? err.message : "Telegram PDF dispatch error"
    };
  }
}

export async function sendTelegramPhotoBuffer(
  photoPng: Buffer,
  filename: string,
  caption: string,
  replyMarkup?: Record<string, unknown>,
  targetChatId?: string
): Promise<TelegramSendResult> {
  const chatId = (targetChatId || env.TELEGRAM_CHANNEL_ID || "").trim();
  if (!isConfiguredSecret(env.TELEGRAM_BOT_TOKEN) || !isConfiguredSecret(chatId)) {
    return {
      mode: "DRY_RUN",
      sent: false,
      telegramMessageId: null
    };
  }

  const attemptPhoto = async (useMarkdown: boolean): Promise<TelegramSendResult | null> => {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", useMarkdown ? caption : caption.replace(/[*_`]/g, ""));
    if (useMarkdown) form.append("parse_mode", "Markdown");
    if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
    form.append(
      "photo",
      new Blob([new Uint8Array(photoPng)], { type: "image/png" }),
      filename
    );

    const response = await fetch(
      `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
      {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(15000)
      }
    );
    if (!response.ok) return null;
    let msgId: number | null = null;
    try {
      const json = (await response.json()) as { result?: { message_id?: number } };
      if (typeof json?.result?.message_id === "number") msgId = json.result.message_id;
    } catch {
      // Non-fatal
    }
    return { mode: "LIVE_TELEGRAM", sent: true, telegramMessageId: msgId };
  };

  try {
    const mdRes = await attemptPhoto(true);
    if (mdRes) return mdRes;
    const plainRes = await attemptPhoto(false);
    if (plainRes) return plainRes;
  } catch {
    // Fallback to text below
  }

  return sendTelegramTextMessage(caption, null, replyMarkup, chatId);
}

export async function runExecutiveAgent(
  scout: ScoutCandidate,
  tech: TechnicalAnalysisResult,
  macro: MacroFlowResult,
  critic: CriticRiskResult,
  fundamental?: FundamentalReport,
  orderFlow?: OrderFlowReport
): Promise<ExecutiveDispatchResult> {
  const telegramMessage = formatTelegramSignalCard(scout, tech, macro, critic, fundamental, orderFlow);
  const replyMarkup = buildTelegramSignalReplyMarkup(scout.symbol, tech.entryPrice);

  let chartPng: Buffer | null = null;
  try {
    const klines = await fetchMexcKlines(scout.symbol, "15m", 60);
    chartPng = generate15mChartPng(klines, {
      symbol: scout.symbol,
      direction: tech.direction,
      entryPrice: tech.entryPrice,
      takeProfitPrice: tech.takeProfitPrice,
      stopLossPrice: tech.stopLossPrice,
      verdict: critic.verdict,
      timeframeLabel: "15M"
    });
  } catch {
    chartPng = null;
  }

  if (!hasTelegramCredentials()) {
    return {
      symbol: scout.symbol,
      mode: "DRY_RUN",
      sent: false,
      telegramMessage,
      telegramMessageId: null,
      chartAttached: Boolean(chartPng)
    };
  }

  if (chartPng) {
    try {
      const form = new FormData();
      form.append("chat_id", env.TELEGRAM_CHANNEL_ID);
      form.append("caption", telegramMessage);
      form.append("parse_mode", "Markdown");
      form.append("reply_markup", JSON.stringify(replyMarkup));
      form.append(
        "photo",
        new Blob([new Uint8Array(chartPng)], { type: "image/png" }),
        `${scout.symbol}-15m.png`
      );

      const response = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`,
        {
          method: "POST",
          body: form,
          signal: AbortSignal.timeout(15000)
        }
      );

      if (response.ok) {
        let msgId: number | null = null;
        try {
          const json = (await response.json()) as { result?: { message_id?: number } };
          if (typeof json?.result?.message_id === "number") msgId = json.result.message_id;
        } catch {
          // Non-fatal
        }
        const extraIds = await broadcastToExtraSubscribers(telegramMessage, {
          direction: tech.direction === "SHORT" ? "SHORT" : "LONG",
          tradeMode: critic.tradeMode ?? tech.tradeMode ?? "INTRADAY",
          replyMarkup
        });
        return {
          symbol: scout.symbol,
          mode: "LIVE_TELEGRAM",
          sent: true,
          telegramMessage,
          telegramMessageId: msgId,
          recipientMessageIds: extraIds,
          chartAttached: true
        };
      }
    } catch {
      // Fall back to text sendMessage with reply_markup below
    }
  }

  const res = await sendTelegramTextMessage(telegramMessage, null, replyMarkup);
  const extraIds = await broadcastToExtraSubscribers(telegramMessage, {
    direction: tech.direction === "SHORT" ? "SHORT" : "LONG",
    tradeMode: critic.tradeMode ?? tech.tradeMode ?? "INTRADAY",
    replyMarkup
  });

  return {
    symbol: scout.symbol,
    mode: res.mode,
    sent: res.sent,
    telegramMessage,
    telegramMessageId: res.telegramMessageId,
    recipientMessageIds: extraIds,
    chartAttached: false,
    ...(res.error ? { error: res.error } : {})
  };
}
