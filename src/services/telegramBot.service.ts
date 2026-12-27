import { Bot, InlineKeyboard, InputFile } from "grammy";
import { env } from "../config/env";
import {
  closeDemoTradeManually,
  getDemoPortfolioSummary,
  openManualDemoTrade,
  openManualRwaDemoTrade,
  openManualSpot1dDemoTrade
} from "./demoPortfolio.service";
import { getLatestPipelineSnapshot } from "./pipeline.service";
import { generatePortfolioPdfBuffer } from "./pdfReport.service";
import { triggerPipelineRunNow } from "./scheduler.service";
import { sendDailySummaryNow, sendWeeklySummaryNow } from "./dailyReport.service";
import { analyzeTokenOnDemand } from "./tokenCheck.service";
import { fetchMexcKlines, fetchMexcTicker24h, fetchMexcTickerPrice } from "./mexcClient.service";
import { generate15mChartPng } from "./chartGenerator.service";
import { runHistoricalBacktest } from "./backtest.service";
import {
  buildTelegramSignalReplyMarkup,
  buildTradingViewMexcUrl
} from "../utils/exchangeLinks";
import {
  DirectionFilter,
  formatDirectionFilterUz,
  getActiveDirectionFilter,
  getActiveSignalMode,
  LEGAL_DISCLAIMER_UZ,
  RiskProfile,
  setActiveDirectionFilter,
  setActiveSignalMode,
  SignalMode,
  SUBSCRIPTION_PLANS,
  updateSubscriberRisk,
  upsertSubscriber
} from "./subscription.service";
import { addPriceAlert, listPriceAlerts, removePriceAlert } from "./priceAlert.service";
import {
  addWatchedCoin,
  isCoinWatched,
  listWatchedCoins,
  removeWatchedCoin
} from "./coinWatch.service";
import { calculatePositionRisk } from "../utils/tradingSession";
import {
  formatUpcomingNewsTelegramText,
  refreshMacroNewsCalendar
} from "./newsShield.service";
import { generateOnDemandMacroBriefPreview } from "./macroNewsBrief.service";
import {
  formatAllTimeTrackerTelegramText,
  get24hSignalReport,
  getWeeklySignalReport
} from "./signalTracker.service";
import { pushActivityLog } from "./activityLog.service";
import {
  analyzeRwaStock,
  getLatestRwaSnapshot,
  getUsIndexBenchmark,
  getUsStockMarketStatus,
  isRwaEnabled,
  setRwaEnabled
} from "./rwaStocks.service";
import { triggerRwaScanNow } from "./rwaScheduler.service";
import { analyzeSpot1dKlines, getLatestSpot1dSnapshot } from "./spot1d.service";
import { triggerSpot1dScanNow } from "./spot1dScheduler.service";
import { fetchNyMacroSnapshot, formatNyMacroTelegramCard } from "./nyMacro.service";
import {
  formatSmartFlowTelegramReport,
  getLatestSmartFlowRadar,
  runSmartFlowRadarScan
} from "./smartMoneyFlow.service";

const BRAND_MOTTO = "Tez foyda emas — doimiy xotirjam, aniq savdo";

let botInstance: Bot | null = null;
let botRunning = false;

function getPublicAppUrl(): string {
  const raw = (process.env.PUBLIC_APP_URL || env.PUBLIC_APP_URL || "https://cryptoquant-copilot.onrender.com").trim();
  return raw || "https://cryptoquant-copilot.onrender.com";
}

function isRealToken(val: string): boolean {
  const s = (val || "").trim().toLowerCase();
  return s.length > 20 && s.includes(":") && s !== "pending" && s !== "none";
}

function buildMainMenu(): InlineKeyboard {
  return new InlineKeyboard()
    .webApp("🖥️ Dashboard (Mini App)", getPublicAppUrl())
    .row()
    .text("📊 Jonli Statistika", "menu_stats")
    .text("📂 Ochiq savdolarim", "menu_positions")
    .row()
    .text("🔍 Oxirgi Signallar", "menu_signals")
    .text("👁️ Kuzatuv (/watch)", "menu_watch")
    .row()
    .text("💰 Pul Oqimi (/flow)", "menu_flow")
    .text("💎 1D Spot (/spot)", "menu_spot")
    .row()
    .text("📈 Aksiyalar (/stocks)", "menu_stocks")
    .text("🗞️ Makro News (/news)", "menu_news")
    .row()
    .text("🌐 Makro Bozor (/macro)", "menu_macro")
    .text("⚖️ Yo'nalish (/direction)", "menu_direction")
    .row()
    .text("🔀 Rejim (/mode)", "menu_mode")
    .text("📄 PDF Hisobot", "menu_pdf")
    .row()
    .text("💎 Tariflar (Free/Pro/VIP)", "menu_plans")
    .text("⚙️ Risk Profili", "menu_risk")
    .row()
    .text("⚠️ Ogohlantirish", "menu_disclaimer");
}

function buildModeKeyboard(current: SignalMode): InlineKeyboard {
  const mark = (m: SignalMode) => (current === m ? "✅ " : "");
  return new InlineKeyboard()
    .text(`${mark("HYBRID")}🔀 HYBRID (Intraday + Swing)`, "mode_HYBRID")
    .row()
    .text(`${mark("INTRADAY")}⚡ INTRADAY (15M)`, "mode_INTRADAY")
    .text(`${mark("SWING")}🏔️ SWING (4H)`, "mode_SWING");
}

function buildDirectionKeyboard(current: DirectionFilter): InlineKeyboard {
  const mark = (d: DirectionFilter) => (current === d ? "✅ " : "");
  return new InlineKeyboard()
    .text(`${mark("BOTH")}⚖️ Ikkalasi (LONG + SHORT)`, "dir_BOTH")
    .row()
    .text(`${mark("LONG")}🟢 Faqat LONG`, "dir_LONG")
    .text(`${mark("SHORT")}🔴 Faqat SHORT (1x)`, "dir_SHORT");
}

function formatStatsText(): string {
  const s = getDemoPortfolioSummary();
  const sign = s.totalPnlUsd >= 0 ? "+" : "";
  return [
    formatAllTimeTrackerTelegramText(),
    ``,
    `📊 *Qo'lda Demo Portfel*`,
    `🔀 *Faol Rejim:* \`${getActiveSignalMode()}\` | *Yo'nalish:* ${formatDirectionFilterUz()}`,
    `💰 *Balans:* $${s.currentBalanceUsd.toFixed(2)} (Boshlang'ich: $${s.initialBalanceUsd})`,
    `📈 *Demo PnL:* ${sign}$${s.totalPnlUsd.toFixed(2)} (${sign}${s.totalPnlPct}%)`,
    `🎯 *Demo Win Rate:* ${s.winRatePct}% (${s.winningTrades} foyda / ${s.losingTrades} zarar)`,
    `📂 *Ochiq:* ${s.openTradesCount} ta | *Yopilgan:* ${s.closedTradesCount} ta | 🛡️ *MaxDD:* ${s.maxDrawdownPct}%`,
    ``,
    `_Yangilangan: ${new Date(s.updatedAt).toLocaleString("uz-UZ")}_`
  ].join("\n");
}

function formatLatestSignalsText(): string {
  const snap = getLatestPipelineSnapshot();
  if (!snap || snap.records.length === 0) {
    return "🔍 Hozircha oxirgi 5-agent skanerlash natijalari shakllanmoqda. Birozdan so'ng qayta tekshiring.";
  }

  const pulseLine = snap.marketPulse?.biasUz ?? "⚖️ Muvozanatli";
  const lines = [
    `🔍 *Oxirgi 5-Agent Tahlili (${snap.evaluatedCount} ta koin | Rejim: ${getActiveSignalMode()})*`,
    `🧭 *Bozor Pulsi:* ${pulseLine}`,
    `⚖️ *Faol yo'nalish:* ${formatDirectionFilterUz(snap.activeDirectionFilter ?? getActiveDirectionFilter())}`,
    `✅ Tasdiqlangan: ${snap.approvedCount} | ❌ Rad etilgan: ${snap.rejectedCount}`,
    ``
  ];

  for (const r of snap.records) {
    const icon = r.criticRisk.verdict === "APPROVE" ? "✅" : "❌";
    const modeTag = r.criticRisk.tradeMode === "SWING" ? "🏔️" : "⚡";
    const dirTag =
      r.technician.direction === "SHORT"
        ? "🔴 SHORT 1x"
        : r.technician.direction === "LONG"
          ? "🟢 LONG"
          : "⚪ SKIP";
    lines.push(
      `${icon}${modeTag} *${r.scout.symbol}* [${dirTag}] — ${r.criticRisk.verdict} (${r.criticRisk.confidenceScore}/100) | RSI: ${r.technician.rsi14} | R:R 1:${r.technician.riskRewardRatio}`
    );
  }
  return lines.join("\n");
}

function formatPlansText(currentTier: string): string {
  const lines = [`💎 *Obuna Tariflari* (Joriy tarifingiz: *${currentTier}*)`, ``];
  for (const p of SUBSCRIPTION_PLANS) {
    const price =
      p.priceStars === 0
        ? "Bepul ($0)"
        : `${p.priceStars} Telegram Stars (~$${p.priceUsdApprox}/${p.billingCycleUz})`;
    lines.push(`*${p.titleUz}* — ${price}`);
    for (const f of p.featuresUz) {
      lines.push(`  • ${f}`);
    }
    lines.push(``);
  }
  lines.push(`_To'lov va VIP ulanish tez orada Telegram Stars orqali avtomatik yoqiladi._`);
  return lines.join("\n");
}

async function buildOpenPositionsPayload(): Promise<{
  text: string;
  keyboard: InlineKeyboard;
}> {
  const summary = getDemoPortfolioSummary();
  if (summary.openTrades.length === 0) {
    return {
      text: "📂 *Ochiq demo pozitsiyalar yo'q.*\n\nIstalgan koinni `/buy SOL` orqali yoki signal ostidagi `🛒 Demoda sotib olish ($100)` tugmasi bilan ochishingiz mumkin.",
      keyboard: buildMainMenu()
    };
  }

  const livePrices = await Promise.all(
    summary.openTrades.map(async (t) => {
      try {
        return await fetchMexcTickerPrice(t.symbol);
      } catch {
        return t.entryPrice;
      }
    })
  );

  const lines = [
    `📂 *Ochiq Demo Savdolarim (${summary.openTrades.length} ta)*`,
    `💰 *Demo Balans:* $${summary.currentBalanceUsd.toFixed(2)}`,
    ``
  ];

  const kb = new InlineKeyboard();

  summary.openTrades.forEach((t, idx) => {
    const live = livePrices[idx] ?? t.entryPrice;
    const rawPct =
      t.direction === "SHORT"
        ? ((t.entryPrice - live) / t.entryPrice) * 100
        : ((live - t.entryPrice) / t.entryPrice) * 100;
    const pnlPct = Number(rawPct.toFixed(2));
    const pnlUsd = Number(((t.positionSizeUsd * pnlPct) / 100).toFixed(2));
    const sign = pnlUsd >= 0 ? "+" : "";
    const pnlIcon = pnlUsd >= 0 ? "🟢" : "🔴";
    const dirTag = t.direction === "SHORT" ? "SHORT 1x" : "LONG";
    const beTag = t.breakevenActive ? " | 🛡️ Himoya faol" : "";
    const srcTag = t.source === "MANUAL" ? "Qo'lda" : "Avto";

    lines.push(
      `${pnlIcon} *${t.symbol}* (${dirTag} • ${t.tradeMode} • ${srcTag}${beTag})`,
      `  • Entry: \`${t.entryPrice}\` → Jonli: \`${live}\` | *${sign}${pnlPct}% (${sign}$${pnlUsd})*`,
      `  • TP1: \`${t.tp1Price}\` | TP2: \`${t.tp2Price}\` | SL: \`${t.stopLossPrice}\` | Hajm: $${t.positionSizeUsd}`,
      ``
    );

    kb.text(`🔴 Yopish: ${t.symbol}`, `demo_close:${t.symbol}`).row();
  });

  kb.webApp("🖥️ Dashboard (Mini App)", getPublicAppUrl());

  return { text: lines.join("\n"), keyboard: kb };
}

export function isTelegramBotRunning(): boolean {
  return botRunning;
}

export function startTelegramBot(): void {
  if (botRunning || !isRealToken(env.TELEGRAM_BOT_TOKEN)) {
    console.log("[Telegram Bot] Token not configured yet — running in headless API/Dashboard mode.");
    return;
  }

  try {
    const bot = new Bot(env.TELEGRAM_BOT_TOKEN);

    // Stage 5.8 Personal Owner Guard (set OWNER_ONLY_MODE=false to unlock public access)
    bot.use(async (ctx, next) => {
      const ownerOnly = (process.env.OWNER_ONLY_MODE ?? "true").toLowerCase() !== "false";
      const configuredId = (env.TELEGRAM_CHANNEL_ID || "").trim();
      if (ownerOnly && /^\d{5,15}$/.test(configuredId)) {
        const senderId = String(ctx.from?.id || "");
        if (senderId !== configuredId) {
          if (ctx.callbackQuery) {
            await ctx
              .answerCallbackQuery({
                text: "🔒 Ushbu bot hozircha yopiq sinov rejimida.",
                show_alert: true
              })
              .catch(() => {});
          } else if (ctx.message) {
            await ctx.reply("🔒 Ushbu bot hozircha yopiq sinov rejimida.").catch(() => {});
          }
          return;
        }
      }
      await next();
    });

    const handleTokenCheck = async (
      ctx: {
        reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
        replyWithPhoto: (photo: InputFile, other?: Record<string, unknown>) => Promise<unknown>;
      },
      rawSymbol: string
    ) => {
      try {
        const result = await analyzeTokenOnDemand(rawSymbol);
        const baseMarkup = buildTelegramSignalReplyMarkup(
          result.record.scout.symbol,
          result.record.technician.entryPrice
        );
        const alreadyWatched = isCoinWatched(result.record.scout.symbol);
        const replyMarkup = {
          inline_keyboard: [
            ...baseMarkup.inline_keyboard,
            [
              alreadyWatched
                ? {
                    text: `🔕 Kuzatuvdan olish (${result.record.scout.symbol})`,
                    callback_data: `watch_remove:${result.record.scout.symbol}`
                  }
                : {
                    text: `👁️ 24/7 Kuzatuvga olish (${result.record.scout.symbol})`,
                    callback_data: `watch_add:${result.record.scout.symbol}`
                  }
            ]
          ]
        };
        await ctx.replyWithPhoto(new InputFile(result.chartPng, `${result.symbol}-15m.png`), {
          caption: result.caption,
          parse_mode: "Markdown",
          reply_markup: replyMarkup
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Koin topilmadi";
        await ctx.reply(`❌ *${rawSymbol.toUpperCase()}* tekshiruvida xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    };

    const handleManualBuy = async (
      ctx: {
        reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
      },
      rawSymbol: string,
      amountUsd?: number
    ) => {
      try {
        const analysis = await analyzeTokenOnDemand(rawSymbol);
        const res = openManualDemoTrade(analysis.record, amountUsd);
        if (!res.ok || !res.trade) {
          await ctx.reply(`⚠️ Sotib olib bo'lmadi: ${res.error || "Xatolik"}`, {
            parse_mode: "Markdown"
          });
          return;
        }
        const t = res.trade;
        const summary = getDemoPortfolioSummary();
        const kb = new InlineKeyboard()
          .text("📂 Ochiq savdolarim", "menu_positions")
          .text(`🔴 Yopish: ${t.symbol}`, `demo_close:${t.symbol}`)
          .row()
          .webApp("🖥️ Dashboard (Mini App)", getPublicAppUrl());

        await ctx.reply(
          [
            `✅ *DEMO POZITSIYA OCHILDI (QO'LDA)*`,
            ``,
            `🪙 *Juftlik:* \`${t.symbol}\` (${t.tradeMode})`,
            `💵 *Tikilgan hajm:* $${t.positionSizeUsd} | *Joriy balans:* $${summary.currentBalanceUsd.toFixed(2)}`,
            `🎯 *Kirish (Entry):* \`${t.entryPrice}\``,
            `✅ *TP1 (Breakeven):* \`${t.tp1Price}\``,
            `✅ *TP2 (Asosiy):* \`${t.tp2Price}\``,
            `🚀 *TP3 (Max):* \`${t.tp3Price}\``,
            `🛑 *Stop-Loss (SL):* \`${t.stopLossPrice}\``,
            ``,
            `_TP1/TP2/SL har 60 soniyada avtomatik kuzatiladi._`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Demo xarid xatosi";
        await ctx.reply(`❌ *${rawSymbol.toUpperCase()}* demo xaridida xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    };

    const handleManualSpot1dBuy = async (
      ctx: {
        reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
      },
      rawSymbol: string,
      amountUsd = 100
    ) => {
      const symbol = rawSymbol.toUpperCase().trim().endsWith("USDT")
        ? rawSymbol.toUpperCase().trim()
        : `${rawSymbol.toUpperCase().trim()}USDT`;
      try {
        let candidate = getLatestSpot1dSnapshot()?.candidates.find((c) => c.symbol === symbol) ?? null;
        if (!candidate) {
          const [ticker, klines1d] = await Promise.all([
            fetchMexcTicker24h(symbol),
            fetchMexcKlines(symbol, "1d", 250)
          ]);
          candidate = analyzeSpot1dKlines(
            symbol,
            klines1d,
            ticker.quoteVolume,
            "✅ Sog'lom",
            ticker.lastPrice
          );
        }
        if (!candidate) {
          // Graceful fallback to standard 15m/on-demand demo buy so user can always open their demo position
          await handleManualBuy(ctx, symbol, amountUsd);
          return;
        }
        const res = openManualSpot1dDemoTrade(candidate, amountUsd);
        if (!res.ok || !res.trade) {
          await ctx.reply(`⚠️ 1D Spot demo ochib bo'lmadi: ${res.error || "Xatolik"}`, {
            parse_mode: "Markdown"
          });
          return;
        }
        const t = res.trade;
        const summary = getDemoPortfolioSummary();
        const kb = new InlineKeyboard()
          .text("📂 Ochiq savdolarim", "menu_positions")
          .text(`🔴 Yopish: ${t.symbol}`, `demo_close:${t.symbol}`)
          .row()
          .webApp("🖥️ Dashboard (Mini App)", getPublicAppUrl());

        await ctx.reply(
          [
            `✅ *1D SPOT DEMO POZITSIYA OCHILDI*`,
            ``,
            `🪙 *Juftlik:* \`${t.symbol}\` (SPOT 1D Investor)`,
            `💵 *Tikilgan hajm:* $${t.positionSizeUsd} | *Joriy balans:* $${summary.currentBalanceUsd.toFixed(2)}`,
            `🎯 *Jonli Kirish (Entry):* \`${t.entryPrice}\``,
            `✅ *TP1 (70% → BE+):* \`${t.tp1Price}\``,
            `✅ *TP2 (30% Asosiy):* \`${t.tp2Price}\``,
            `🚀 *TP3 (Runner):* \`${t.tp3Price}\``,
            `🛑 *Stop-Loss (SL):* \`${t.stopLossPrice}\``,
            ``,
            `_1D Spot Pro demo pozitsiya har 60 soniyada avtomatik kuzatiladi (21 kun muddat)._`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "1D Spot demo xatosi";
        await ctx.reply(`❌ *${symbol}* 1D demo xaridida xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    };

    const handleManualRwaBuy = async (
      ctx: {
        reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
      },
      tickerRaw: string,
      amountUsd = 100
    ) => {
      const clean = tickerRaw.trim().toUpperCase();
      try {
        const analysis = await analyzeRwaStock(clean);
        const res = openManualRwaDemoTrade(analysis, amountUsd);
        if (!res.ok || !res.trade) {
          await ctx.reply(`⚠️ RWA demo ochib bo'lmadi: ${res.error || "Xatolik"}`, {
            parse_mode: "Markdown"
          });
          return;
        }
        const t = res.trade;
        const summary = getDemoPortfolioSummary();
        const kb = new InlineKeyboard()
          .text("📂 Ochiq savdolarim", "menu_positions")
          .text(`🔴 Yopish: ${t.symbol}`, `demo_close:${t.symbol}`)
          .row()
          .webApp("🖥️ Dashboard (Mini App)", getPublicAppUrl());

        await ctx.reply(
          [
            `✅ *RWA TOKEN-AKSIYA DEMO POZITSIYA OCHILDI*`,
            ``,
            `🏛️ *Aksiya:* *${analysis.canonicalTicker}* (\`${t.symbol}\` • ${t.direction === "SHORT" ? "SHORT 1x" : "LONG"})`,
            `💵 *Tikilgan hajm:* $${t.positionSizeUsd} | *Joriy balans:* $${summary.currentBalanceUsd.toFixed(2)}`,
            `🎯 *Kirish (Entry):* \`${t.entryPrice}\``,
            `✅ *TP1:* \`${t.tp1Price}\` | ✅ *TP2:* \`${t.tp2Price}\` | 🚀 *TP3:* \`${t.tp3Price}\``,
            `🛑 *Stop-Loss (SL):* \`${t.stopLossPrice}\``,
            ``,
            `_TP1/TP2/SL har 60 soniyada avtomatik kuzatiladi._`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "RWA demo xatosi";
        await ctx.reply(`❌ *${clean}* RWA demo ochishda xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    };

    bot.command("start", async (ctx) => {
      const uid = String(ctx.from?.id ?? "unknown");
      const user = upsertSubscriber(uid, ctx.from?.username ?? null, ctx.from?.first_name ?? null);
      await ctx.reply(
        `Assalomu alaykum, *${user.firstName || "Treyder"}*! 👋\n\n*CryptoQuant-Copilot* — 5 ta mustaqil agentdan iborat MEXC Spot kripto-signal tizimiga xush kelibsiz.\n_"${BRAND_MOTTO}"_\n\n📌 Tarif: *${user.tier}* | Risk: *${user.riskProfile}* | Rejim: *${getActiveSignalMode()}*\n🔎 Koin tekshirish: \`SOL\`, \`BTC\` yoki \`/check HYPE\`\n👁️ 24/7 Shaxsiy Radar: \`/watch PEPE\` yoki \`/watch SOL 2\` | \`/watchlist\`\n🛒 Demo xarid: \`/buy SOL 100\` | 📂 Ochiq savdolar: \`/positions\`\n🔔 Narx eslatma: \`/alert BTC 95000\` | 🧮 Risk kalkulyator: \`/calc 500 2 100 96\``,
        { parse_mode: "Markdown", reply_markup: buildMainMenu() }
      );
    });

    const sendWatchlistOverview = async (ctx: {
      reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
    }) => {
      const items = listWatchedCoins();
      if (items.length === 0) {
        await ctx.reply(
          [
            `👁️ *SHAXSIY KOIN RADARI BO'SH*`,
            ``,
            `Istalgan MEXC kriptosini 24/7 kuzatuvga qo'shish:`,
            `• \`/watch SOL\` — standart *±2.5%* sezgirlik bilan`,
            `• \`/watch PEPE 2\` — har *±2%* harakatda darhol xabar`,
            ``,
            `_Bot 60s da keskin harakat va Support/Resistance buzilishini, har 15m da esa 1H/4H trend, RSI 30/70, 2x hajm, Kitlar OBI/OI va Precision-80 kirish shartini kuzatadi._`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: buildMainMenu() }
        );
        return;
      }

      const kb = new InlineKeyboard();
      const lines = [
        `👁️ *SHAXSIY KOIN RADARI (${items.length}/8 ta faol)*`,
        ``
      ];
      for (const w of items) {
        const diff =
          w.anchorPrice > 0 ? ((w.lastPrice - w.anchorPrice) / w.anchorPrice) * 100 : 0;
        const sign = diff >= 0 ? "+" : "";
        const icon = diff >= 0 ? "🟢" : "🔴";
        lines.push(
          `${icon} *${w.symbol}* — \`${w.lastPrice}\` (${sign}${diff.toFixed(2)}% | chegara ±${w.moveThresholdPct}%)`,
          `  • 1H/4H: ${w.lastTrend1h}/${w.lastTrend4h} | RSI: ${w.lastRsi14} | OBI: ${w.lastObiRatio}x | S/R: \`${w.lastSupport}\`/\`${w.lastResistance}\``,
          ``
        );
        kb.text(`🔎 ${w.symbol}`, `watch_check:${w.symbol}`)
          .text(`🛒 $100`, `demo_buy:${w.symbol}:100`)
          .text(`🔕`, `watch_remove:${w.symbol}`)
          .row();
      }
      kb.text("📂 Ochiq savdolarim", "menu_positions")
        .webApp("🖥️ Dashboard", getPublicAppUrl());

      await ctx.reply(lines.join("\n"), { parse_mode: "Markdown", reply_markup: kb });
    };

    const handleAddWatch = async (
      ctx: {
        reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
        replyWithPhoto: (photo: InputFile, other?: Record<string, unknown>) => Promise<unknown>;
      },
      rawSym: string,
      thresholdPct?: number
    ) => {
      try {
        await ctx.reply(`👁️ *${rawSym.toUpperCase()}* 5-Agent tahlili va 24/7 radarga ulanmoqda...`, {
          parse_mode: "Markdown"
        });
        const res = await addWatchedCoin(rawSym, thresholdPct);
        if (!res.ok || !res.item || !res.passportCaption) {
          await ctx.reply(`❌ ${res.error || "Koin kuzatuvga qo'shilmadi."}`, {
            parse_mode: "Markdown"
          });
          return;
        }
        pushActivityLog(
          "WATCH",
          "INFO",
          `Yangi koin radarga qo'shildi: ${res.item.symbol} (±${res.item.moveThresholdPct}%) @ ${res.item.lastPrice}`
        );
        if (res.chartPng) {
          await ctx.replyWithPhoto(new InputFile(res.chartPng, `${res.item.symbol}-watch-15m.png`), {
            caption: res.passportCaption,
            parse_mode: "Markdown",
            reply_markup: res.replyMarkup
          });
        } else {
          await ctx.reply(res.passportCaption, {
            parse_mode: "Markdown",
            reply_markup: res.replyMarkup
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Koin topilmadi";
        await ctx.reply(`❌ *${rawSym.toUpperCase()}* kuzatuvga qo'shishda xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    };

    bot.command("watch", async (ctx) => {
      const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
      if (parts.length === 0) {
        await sendWatchlistOverview(ctx);
        return;
      }
      const rawSym = parts[0];
      const pct = parts[1] ? Number(parts[1]) : undefined;
      if (parts[1] && (!Number.isFinite(pct) || (pct ?? 0) <= 0)) {
        await ctx.reply("❌ Foiz sezgirligi musbat son bo'lishi kerak. Masalan: `/watch PEPE 2`", {
          parse_mode: "Markdown"
        });
        return;
      }
      await handleAddWatch(ctx, rawSym, pct);
    });

    bot.command("watchlist", async (ctx) => {
      await sendWatchlistOverview(ctx);
    });

    bot.command("unwatch", async (ctx) => {
      const rawSym = (ctx.match || "").trim();
      if (!rawSym) {
        await ctx.reply("🔕 Foydalanish: `/unwatch PEPE` (yoki `/watchlist` orqali tugmadan o'chiring)", {
          parse_mode: "Markdown"
        });
        return;
      }
      const res = removeWatchedCoin(rawSym);
      if (!res.ok) {
        await ctx.reply(`⚠️ ${res.error || "Koin topilmadi"}`, { parse_mode: "Markdown" });
        return;
      }
      pushActivityLog("WATCH", "INFO", `Koin radardan olib tashlandi: ${res.symbol}`);
      await ctx.reply(`🔕 *${res.symbol}* 24/7 kuzatuv radaridan olib tashlandi.`, {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    bot.command("buy", async (ctx) => {
      const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
      if (parts.length === 0) {
        await ctx.reply("🛒 Foydalanish: `/buy SOL` yoki `/buy SOL 200`", {
          parse_mode: "Markdown"
        });
        return;
      }
      const rawSym = parts[0];
      const amount = parts[1] ? Number(parts[1]) : undefined;
      await handleManualBuy(ctx, rawSym, amount);
    });

    bot.command("positions", async (ctx) => {
      const { text, keyboard } = await buildOpenPositionsPayload();
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: keyboard });
    });

    bot.command("mode", async (ctx) => {
      const arg = (ctx.match || "").trim().toUpperCase();
      if (arg === "HYBRID" || arg === "INTRADAY" || arg === "SWING") {
        const updated = setActiveSignalMode(arg, String(ctx.from?.id ?? "unknown"));
        await ctx.reply(`✅ Signal rejimi *${updated}* ga o'zgartirildi.`, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
        return;
      }
      const current = getActiveSignalMode();
      await ctx.reply(
        `🔀 *Signal Rejimini Tanlang* (Hozirgi: *${current}*)\n\n• *HYBRID:* Intraday (15M) + Swing (4H) signallari\n• *INTRADAY:* Faqat tezkor 15M signallar\n• *SWING:* Faqat kuchli 1H/4H trenddagi Swing signallar`,
        { parse_mode: "Markdown", reply_markup: buildModeKeyboard(current) }
      );
    });

    bot.command("direction", async (ctx) => {
      const arg = (ctx.match || "").trim().toUpperCase();
      if (arg === "BOTH" || arg === "LONG" || arg === "SHORT") {
        const updated = setActiveDirectionFilter(arg as DirectionFilter, String(ctx.from?.id ?? "unknown"));
        await ctx.reply(`✅ Yo'nalish filtri *${formatDirectionFilterUz(updated)}* ga o'zgartirildi.`, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
        return;
      }
      const current = getActiveDirectionFilter();
      await ctx.reply(
        `⚖️ *Signal Yo'nalishini Tanlang* (Hozirgi: *${formatDirectionFilterUz(current)}*)\n\n• *⚖️ Ikkalasi:* Bozor o'sganda 🟢 LONG (Spot), tushganda 🔴 SHORT (qat'iy 1x Hedge)\n• *🟢 Faqat LONG:* Faqat Spot o'sish signallari\n• *🔴 Faqat SHORT (1x):* Faqat kredit yelkasiz 1x pasayish/hedge signallari`,
        { parse_mode: "Markdown", reply_markup: buildDirectionKeyboard(current) }
      );
    });

    const sendNewsOverview = async (ctx: {
      reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
    }) => {
      await refreshMacroNewsCalendar().catch(() => {});
      const kb = new InlineKeyboard()
        .text("🔮 Keyingi Yangilik Ssenariysi", "macro_brief_next")
        .row()
        .text("⚡ Oxirgi Fakt & BTC·Oltin·DXY Reaksiya", "macro_brief_latest")
        .row()
        .text("🌐 Global Makro (/macro)", "menu_macro")
        .webApp("🖥️ Dashboard", getPublicAppUrl());
      await ctx.reply(formatUpcomingNewsTelegramText(), {
        parse_mode: "Markdown",
        reply_markup: kb
      });
    };

    bot.command("news", async (ctx) => {
      await sendNewsOverview(ctx);
    });

    bot.callbackQuery("menu_news", async (ctx) => {
      await ctx.answerCallbackQuery("Makro kalendar yuklanmoqda...");
      await sendNewsOverview(ctx);
    });

    const sendSmartFlowOverview = async (ctx: {
      reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
    }) => {
      try {
        let snap = getLatestSmartFlowRadar();
        if (!snap) {
          await ctx.reply("💰 *Smart Money Flow Radar* (#TopCEXas / #CEXTrack / Hyperliquid OI) yuklanmoqda...", {
            parse_mode: "Markdown"
          });
          snap = await runSmartFlowRadarScan();
        }
        await ctx.reply(formatSmartFlowTelegramReport(snap), {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Smart Flow radar xatosi";
        await ctx.reply(`❌ Pul oqimi hisoboti yuklanmadi: ${msg}`);
      }
    };

    bot.command("flow", async (ctx) => {
      await sendSmartFlowOverview(ctx);
    });

    bot.callbackQuery("menu_flow", async (ctx) => {
      await ctx.answerCallbackQuery("Pul oqimi radari yuklanmoqda...");
      await sendSmartFlowOverview(ctx);
    });

    bot.callbackQuery("menu_macro", async (ctx) => {
      await ctx.answerCallbackQuery("Global makro yuklanmoqda...");
      try {
        const snap = await fetchNyMacroSnapshot("On-Demand Makro Tahlil");
        await ctx.reply(formatNyMacroTelegramCard("Global Makro Tahlil 🌐", snap), {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Makro tahlil xatosi";
        await ctx.reply(`❌ Makro tahlil olinmadi: ${msg}`);
      }
    });

    bot.callbackQuery("macro_brief_next", async (ctx) => {
      await ctx.answerCallbackQuery("Ssenariy tayyorlanmoqda...");
      try {
        await ctx.reply("⏳ *Keyingi katta AQSh yangiligi ssenariysi* (BTC, Oltin, DXY) tayyorlanmoqda...", {
          parse_mode: "Markdown"
        });
        const preview = await generateOnDemandMacroBriefPreview("NEXT");
        await ctx.reply(preview.text, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Brifing xatosi";
        await ctx.reply(`❌ Makro ssenariy tayyorlanmadi: ${msg}`);
      }
    });

    bot.callbackQuery("macro_brief_latest", async (ctx) => {
      await ctx.answerCallbackQuery("Oxirgi reaksiya tahlil qilinmoqda...");
      try {
        await ctx.reply("⚡ *Oxirgi AQSh makro yangiligi natijasi va BTC/Oltin/DXY reaksiyasi* yuklanmoqda...", {
          parse_mode: "Markdown"
        });
        const preview = await generateOnDemandMacroBriefPreview("LATEST");
        await ctx.reply(preview.text, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Reaksiya xatosi";
        await ctx.reply(`❌ Reaksiya tahlili yuklanmadi: ${msg}`);
      }
    });

    const sendSpot1dOverview = async (ctx: {
      reply: (text: string, other?: Record<string, unknown>) => Promise<unknown>;
    }) => {
      try {
        await ctx.reply("🔭 *1D Spot Investor* skaneri tekshirilmoqda...", { parse_mode: "Markdown" });
        let snap = getLatestSpot1dSnapshot();
        if (!snap) {
          snap = await triggerSpot1dScanNow(false);
        }
        const btcGateLine = snap.btcDailyGate
          ? `🛡️ *BTC 1D Makro:* ${snap.btcDailyGate.reasonUz}`
          : snap.btcCrashBlocked
            ? `🛡️ *BTC 1D Makro:* Ayiq himoyasi faol (LONG bloklangan)`
            : `🛡️ *BTC 1D Makro:* ✅ Sog'lom`;
        const lines = [
          `💎 *CRYPTOQUANT — 1D SPOT PRO (ALL-WEATHER • 80% 2Y WR)*`,
          `📊 *Tekshirilgan:* ${snap.scannedCount} ta ($3M+ likvid) | *Topilgan:* ${snap.signalsFound} ta`,
          btcGateLine,
          ``
        ];
        const kb = new InlineKeyboard();
        if (snap.candidates.length === 0) {
          lines.push(
            `_Hozircha 1D Pro (Narx > EMA200, RSI(2) ≤ 8, RSI(14) 35–58, ATR ≤ 6%, SL 5–7%) shartiga mos sara koin topilmadi._`
          );
        } else {
          for (const c of snap.candidates.slice(0, 6)) {
            lines.push(
              `• *${c.symbol}* — Entry: \`${c.entryPrice}\` | TP1: \`${c.tp1Price}\` | TP2: \`${c.tp2Price}\` | SL: \`${c.stopLossPrice}\` (-${c.stopLossPct}%) | RSI(2) ${c.rsi2}`
            );
            kb.text(`🛒 Demo $100: ${c.symbol}`, `demo_buy_spot1d:${c.symbol}:100`)
              .text(`💵 $50`, `demo_buy_spot1d:${c.symbol}:50`)
              .row();
          }
        }
        kb.text("📂 Ochiq savdolarim", "menu_positions")
          .webApp("🖥️ Dashboard", getPublicAppUrl());
        await ctx.reply(lines.join("\n"), { parse_mode: "Markdown", reply_markup: kb });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Spot 1D xatosi";
        await ctx.reply(`❌ Spot 1D tekshiruvda xatolik: ${msg}`);
      }
    };

    bot.command("spot", async (ctx) => {
      await sendSpot1dOverview(ctx);
    });

    bot.command("weekly", async (ctx) => {
      try {
        const res = await sendWeeklySummaryNow();
        await ctx.reply(res.formattedText, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch {
        const weekly = getWeeklySignalReport();
        await ctx.reply(weekly.formattedTelegramText, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      }
    });

    bot.command("macro", async (ctx) => {
      try {
        await ctx.reply("🌐 *SPX, DXY, US10Y va BTC* jonli makro tahlili tayyorlanmoqda...", {
          parse_mode: "Markdown"
        });
        const snap = await fetchNyMacroSnapshot("On-Demand Makro Tahlil");
        await ctx.reply(formatNyMacroTelegramCard("Global Makro Tahlil 🌐", snap), {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Makro tahlil xatosi";
        await ctx.reply(`❌ Makro tahlil olinmadi: ${msg}`);
      }
    });

    bot.command("alert", async (ctx) => {
      const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
      if (parts.length < 2) {
        await ctx.reply("🔔 Foydalanish: `/alert BTC 95000` yoki `/alert SOL 180.5`", {
          parse_mode: "Markdown"
        });
        return;
      }
      const rawSym = parts[0];
      const targetPrice = Number(parts[1]);
      if (!Number.isFinite(targetPrice) || targetPrice <= 0) {
        await ctx.reply("❌ Maqsadli narx musbat son bo'lishi kerak. Masalan: `/alert SOL 180`", {
          parse_mode: "Markdown"
        });
        return;
      }
      try {
        const cleanSym = rawSym.toUpperCase().replace("/USDT", "");
        const fullSym = cleanSym.endsWith("USDT") ? cleanSym : `${cleanSym}USDT`;
        const currentPrice = await fetchMexcTickerPrice(fullSym);
        const res = addPriceAlert(fullSym, targetPrice, currentPrice);
        if (!res.ok || !res.alert) {
          await ctx.reply(`❌ ${res.error || "Narx eslatmasini qo'shib bo'lmadi."}`);
          return;
        }
        pushActivityLog(
          "ALERT",
          "INFO",
          `Yangi narx eslatma: ${res.alert.symbol} ${res.alert.direction} ${res.alert.targetPrice}`
        );
        const dirUz = res.alert.direction === "ABOVE" ? "yuqoriga o'tganda 📈" : "pastga tushganda 📉";
        await ctx.reply(
          `🔔 *Narx eslatmasi saqlandi!*\n\n🪙 Juftlik: \`${res.alert.symbol}\`\n🎯 Maqsad: \`${res.alert.targetPrice}\` (${dirUz})\n💰 Hozirgi narx: \`${currentPrice}\`\n\nBarcha eslatmalar: \`/alerts\``,
          { parse_mode: "Markdown" }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Koin narxi olinmadi";
        await ctx.reply(`❌ Eslatma qo'shishda xatolik: ${msg}`);
      }
    });

    bot.command("alerts", async (ctx) => {
      const items = listPriceAlerts();
      if (items.length === 0) {
        await ctx.reply(
          "🔔 *Faol narx eslatmalari yo'q.*\n\nYangi qo'shish: `/alert BTC 95000`",
          { parse_mode: "Markdown" }
        );
        return;
      }
      const kb = new InlineKeyboard();
      const lines = [`🔔 *Faol Shaxsiy Narx Eslatmalari (${items.length} ta)*`, ``];
      for (const a of items.slice(0, 10)) {
        const arrow = a.direction === "ABOVE" ? "📈 >=" : "📉 <=";
        lines.push(`• \`${a.symbol}\` ${arrow} \`${a.targetPrice}\``);
        kb.text(`🗑️ ${a.symbol} (${a.targetPrice})`, `del_alert:${a.id}`).row();
      }
      await ctx.reply(lines.join("\n"), { parse_mode: "Markdown", reply_markup: kb });
    });

    bot.callbackQuery(/^del_alert:(.+)$/, async (ctx) => {
      const id = ctx.match[1];
      const removed = removePriceAlert(id);
      await ctx.answerCallbackQuery(removed ? "Eslatma o'chirildi" : "Topilmadi");
      if (removed) {
        await ctx.reply("🗑️ Narx eslatmasi o'chirildi.");
      }
    });

    bot.command("calc", async (ctx) => {
      const parts = (ctx.match || "").trim().split(/\s+/).filter(Boolean);
      if (parts.length < 4) {
        await ctx.reply(
          "🧮 Foydalanish: `/calc <DEPOSIT> <RISK_PCT> <ENTRY> <SL>`\nMasalan: `/calc 500 2 100 96`",
          { parse_mode: "Markdown" }
        );
        return;
      }
      const [deposit, riskPct, entry, sl] = parts.map(Number);
      if (
        !Number.isFinite(deposit) ||
        !Number.isFinite(riskPct) ||
        !Number.isFinite(entry) ||
        !Number.isFinite(sl) ||
        deposit <= 0 ||
        riskPct <= 0 ||
        entry <= 0 ||
        sl <= 0 ||
        entry === sl
      ) {
        await ctx.reply("❌ Barcha qiymatlar musbat son bo'lishi va Entry ≠ SL bo'lishi kerak.");
        return;
      }
      const calc = calculatePositionRisk(deposit, riskPct, entry, sl);
      await ctx.reply(
        [
          `🧮 *POZITSIYA VA RISK KALKULYATORI*`,
          ``,
          `💰 *Depozit:* $${calc.depositUsd} | *Risk:* ${calc.riskPct}%`,
          `🎯 *Entry:* \`${entry}\` | 🛑 *SL:* \`${sl}\` (Masofa: *${calc.stopDistPct}%*)`,
          `🛡️ *Maksimal ruxsat etilgan zarar:* *$${calc.maxLossUsd}*`,
          `📦 *Tavsiya etilgan pozitsiya hajmi:* *$${calc.positionSizeUsd}*`,
          `🪙 *Koin miqdori:* \`${calc.coinQty}\``
        ].join("\n"),
        { parse_mode: "Markdown" }
      );
    });

    bot.command("check", async (ctx) => {
      const arg = (ctx.match || "").trim();
      if (!arg) {
        await ctx.reply("🔎 Foydalanish: `/check SOL` yoki shunchaki `BTC` deb yozing.", {
          parse_mode: "Markdown"
        });
        return;
      }
      await handleTokenCheck(ctx, arg);
    });

    const handleRwaStockList = async (ctx: {
      reply: (text: string, opts?: Record<string, unknown>) => Promise<unknown>;
    }) => {
      try {
        let snap = getLatestRwaSnapshot();
        if (!snap || snap.stocks.length === 0) {
          snap = await triggerRwaScanNow();
        }
        const market = getUsStockMarketStatus();
        const bm = snap?.benchmark ?? (await getUsIndexBenchmark());
        const enabledText = isRwaEnabled() ? "✅ YOQILGAN (ON)" : "⏸️ O'CHIRILGAN (OFF)";

        const lines = [
          `🏛️ *AQSh TOKEN-AKSIYALARI (MEXC ONDO & xSTOCKS — RWA)*`,
          `🕒 *AQSh Bozor:* ${market.sessionLabelUz}`,
          `📊 *Wall Street 4H:* SPY *${bm.spyTrend4h}* | QQQ *${bm.qqqTrend4h}* → *${bm.usIndexRegime}*`,
          `🔔 *RWA Avto-Signal:* ${enabledText}`,
          ``
        ];

        const topStocks = (snap?.stocks ?? []).slice(0, 8);
        if (topStocks.length === 0) {
          lines.push("Hozircha faol token-aksiyalar yuklanmoqda. Birozdan so'ng qayta urinib ko'ring.");
        } else {
          lines.push(`*Top ${topStocks.length} faol MEXC Ondo / xStocks:*`);
          for (const s of topStocks) {
            const chgSign = s.priceChange24hPct >= 0 ? "+" : "";
            const vIcon = s.verdict === "APPROVE" ? "✅" : "⚪";
            const dIcon = s.direction === "SHORT" ? "🔴1x" : "🟢";
            lines.push(
              `${vIcon}${dIcon} *${s.canonicalTicker}* (\`${s.mexcSymbol}\`) — \`$${s.lastPrice}\` (${chgSign}${s.priceChange24hPct}%) | Spread: ${s.spreadPct}%`
            );
          }
        }
        lines.push(
          ``,
          `🔎 Batafsil 15M grafik + NASDAQ Peg: \`/stock NVDA\`, \`/stock AAPL\`, \`/stock TSLA\``,
          `⚙️ Avto-signallarni boshqarish: \`/rwa on\` yoki \`/rwa off\``
        );

        const kb = new InlineKeyboard()
          .text("📈 NVDA", "rwa_check:NVDA")
          .text("📈 AAPL", "rwa_check:AAPL")
          .text("📈 TSLA", "rwa_check:TSLA")
          .row()
          .text(
            isRwaEnabled() ? "⏸️ RWA Avto: O'chirish" : "✅ RWA Avto: Yoqish",
            isRwaEnabled() ? "rwa_toggle_off" : "rwa_toggle_on"
          )
          .row()
          .webApp("🖥️ RWA Dashboard", getPublicAppUrl());

        await ctx.reply(lines.join("\n"), { parse_mode: "Markdown", reply_markup: kb });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "RWA ro'yxatini yuklashda xatolik";
        await ctx.reply(`❌ Token-aksiyalar yuklanmadi: ${msg}`);
      }
    };

    const handleRwaStockCheck = async (
      ctx: {
        reply: (text: string, opts?: Record<string, unknown>) => Promise<unknown>;
        replyWithPhoto: (photo: InputFile, opts?: Record<string, unknown>) => Promise<unknown>;
      },
      tickerRaw: string
    ) => {
      const clean = tickerRaw.trim().toUpperCase();
      if (!clean) {
        await ctx.reply("📈 Foydalanish: `/stock NVDA`, `/stock AAPL`, `/stock TSLA`", {
          parse_mode: "Markdown"
        });
        return;
      }
      try {
        await ctx.reply(`🏛️ *${clean}* token-aksiyasi (MEXC Ondo + Real NASDAQ Peg) tahlil qilinmoqda...`, {
          parse_mode: "Markdown"
        });
        const analysis = await analyzeRwaStock(clean);
        const kb = new InlineKeyboard()
          .url("📈 TradingView (NASDAQ 15M)", analysis.tradingViewUrl)
          .text("🔄 Jonli narx", `sig_refresh:${analysis.mexcSymbol}:${analysis.entryPrice}`)
          .row()
          .text("🛒 Demoda ochish ($100)", `demo_buy_rwa:${analysis.canonicalTicker}:100`)
          .text("💵 $50", `demo_buy_rwa:${analysis.canonicalTicker}:50`)
          .row()
          .text("📂 Ochiq savdolar", "menu_positions")
          .text("📋 Aksiyalar", "menu_stocks");

        await ctx.replyWithPhoto(
          new InputFile(analysis.chartPng, `${analysis.canonicalTicker}-rwa-15m.png`),
          {
            caption: analysis.caption,
            parse_mode: "Markdown",
            reply_markup: kb
          }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Aksiya tahlilida xatolik";
        await ctx.reply(`❌ \`${clean}\` tekshiruvda xatolik: ${msg}`, { parse_mode: "Markdown" });
      }
    };

    bot.command("stocks", async (ctx) => {
      await handleRwaStockList(ctx);
    });

    bot.command("stock", async (ctx) => {
      const arg = (ctx.match || "").trim();
      await handleRwaStockCheck(ctx, arg);
    });

    bot.command("rwa", async (ctx) => {
      const arg = (ctx.match || "").trim().toLowerCase();
      if (arg === "on") {
        setRwaEnabled(true);
        await ctx.reply(
          "✅ *RWA Token-Aksiyalar avto-signallari YOQILDI (ON).* (Faqat AQSh bozori ochiq soatlarida ishlaydi, kripto moduliga ta'sir qilmaydi.)",
          { parse_mode: "Markdown", reply_markup: buildMainMenu() }
        );
        return;
      }
      if (arg === "off") {
        setRwaEnabled(false);
        await ctx.reply(
          "⏸️ *RWA Token-Aksiyalar avto-signallari O'CHIRILDI (OFF).* Kripto signallari odatdagidek davom etadi.",
          { parse_mode: "Markdown", reply_markup: buildMainMenu() }
        );
        return;
      }
      const status = isRwaEnabled() ? "✅ YOQILGAN (ON)" : "⏸️ O'CHIRILGAN (OFF)";
      const market = getUsStockMarketStatus();
      const kb = new InlineKeyboard()
        .text("✅ Yoqish (/rwa on)", "rwa_toggle_on")
        .text("⏸️ O'chirish (/rwa off)", "rwa_toggle_off");
      await ctx.reply(
        `🏛️ *RWA Avto-Signal Holati:* ${status}\n🕒 *AQSh Bozor:* ${market.sessionLabelUz}\n\nBoshqarish: \`/rwa on\` yoki \`/rwa off\``,
        { parse_mode: "Markdown", reply_markup: kb }
      );
    });

    bot.callbackQuery("menu_stocks", async (ctx) => {
      await ctx.answerCallbackQuery("Aksiyalar yuklanmoqda...");
      await handleRwaStockList(ctx);
    });

    bot.callbackQuery(/^rwa_check:([A-Z0-9]{1,12})$/, async (ctx) => {
      const ticker = ctx.match[1];
      await ctx.answerCallbackQuery(`${ticker} tahlil qilinmoqda...`);
      await handleRwaStockCheck(ctx, ticker);
    });

    bot.callbackQuery("rwa_toggle_on", async (ctx) => {
      setRwaEnabled(true);
      await ctx.answerCallbackQuery("RWA Yoqildi!");
      await ctx.reply("✅ *RWA Token-Aksiyalar avto-signallari YOQILDI (ON).*", {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    bot.callbackQuery("rwa_toggle_off", async (ctx) => {
      setRwaEnabled(false);
      await ctx.answerCallbackQuery("RWA O'chirildi!");
      await ctx.reply("⏸️ *RWA Token-Aksiyalar avto-signallari O'CHIRILDI (OFF).*", {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    bot.command("stats", async (ctx) => {
      await ctx.reply(formatStatsText(), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.command("signals", async (ctx) => {
      await ctx.reply(formatLatestSignalsText(), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.command("scan", async (ctx) => {
      await ctx.reply("🔍 *5-agent jonli skanerlash boshlandi...* Biroz kuting.", { parse_mode: "Markdown" });
      try {
        const snap = await triggerPipelineRunNow();
        const lines = [
          `✅ *Jonli 5-Agent Skanerlash Tugadi* (${snap.durationMs}ms | Rejim: ${snap.activeSignalMode})`,
          `📊 Tahlil: ${snap.evaluatedCount} | ✅ Tasdiqlangan: ${snap.approvedCount} | ❌ Rad etilgan: ${snap.rejectedCount}`,
          ``
        ];
        for (const r of snap.records) {
          const icon = r.criticRisk.verdict === "APPROVE" ? "✅" : "❌";
          const modeTag = r.criticRisk.tradeMode === "SWING" ? "🏔️" : "⚡";
          lines.push(
            `${icon}${modeTag} *${r.scout.symbol}* — ${r.criticRisk.verdict} (${r.criticRisk.confidenceScore}/100) | RSI: ${r.technician.rsi14} | R:R 1:${r.technician.riskRewardRatio}`
          );
        }
        await ctx.reply(lines.join("\n"), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Skanerlash xatosi";
        await ctx.reply(`❌ Skanerlashda xatolik yuz berdi: ${msg}`);
      }
    });

    bot.command("summary", async (ctx) => {
      try {
        const res = await sendDailySummaryNow();
        const sameChat = String(ctx.chat?.id ?? "") === String(env.TELEGRAM_CHANNEL_ID || "").trim();
        if (sameChat && res.sentText && res.sentPdf) {
          return;
        }
        const report24h = get24hSignalReport();
        const summary = getDemoPortfolioSummary();
        const buf = await generatePortfolioPdfBuffer(summary);
        await ctx.reply(report24h.formattedTelegramText, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
        await ctx.replyWithDocument(new InputFile(buf, "cryptoquant-summary.pdf"), {
          caption: `📄 CryptoQuant-Copilot Kunlik Xulosa | Balans: $${summary.currentBalanceUsd.toFixed(2)} | Win Rate: ${summary.winRatePct}%`
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Xulosa xatosi";
        await ctx.reply(`❌ Kunlik xulosani tayyorlashda xatolik: ${msg}`);
      }
    });

    bot.command("plans", async (ctx) => {
      const user = upsertSubscriber(String(ctx.from?.id ?? "unknown"));
      await ctx.reply(formatPlansText(user.tier), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.command("disclaimer", async (ctx) => {
      await ctx.reply(LEGAL_DISCLAIMER_UZ);
    });

    bot.command("pdf", async (ctx) => {
      const summary = getDemoPortfolioSummary();
      const buf = await generatePortfolioPdfBuffer(summary);
      await ctx.replyWithDocument(new InputFile(buf, "cryptoquant-report.pdf"), {
        caption: `📄 CryptoQuant-Copilot jonli PDF hisoboti | Balans: $${summary.currentBalanceUsd.toFixed(2)} | Win Rate: ${summary.winRatePct}%`
      });
    });

    // Positions & Manual Demo Buy/Close callbacks
    bot.callbackQuery("menu_positions", async (ctx) => {
      await ctx.answerCallbackQuery("Ochiq savdolar yuklanmoqda...");
      const { text, keyboard } = await buildOpenPositionsPayload();
      await ctx.reply(text, { parse_mode: "Markdown", reply_markup: keyboard });
    });

    bot.callbackQuery("menu_watch", async (ctx) => {
      await ctx.answerCallbackQuery("Kuzatuv radari yuklanmoqda...");
      await sendWatchlistOverview(ctx);
    });

    bot.callbackQuery(/^watch_add:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      await ctx.answerCallbackQuery(`${symbol} 24/7 radarga qo'shilmoqda...`);
      await handleAddWatch(ctx, symbol);
    });

    bot.callbackQuery(/^watch_remove:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      const res = removeWatchedCoin(symbol);
      await ctx.answerCallbackQuery(res.ok ? `${symbol} radardan olindi` : "Ro'yxatda topilmadi");
      if (res.ok) {
        pushActivityLog("WATCH", "INFO", `Koin radardan olib tashlandi: ${symbol}`);
        await ctx.reply(`🔕 *${symbol}* 24/7 kuzatuv radaridan olib tashlandi.`, {
          parse_mode: "Markdown",
          reply_markup: buildMainMenu()
        });
      }
    });

    bot.callbackQuery(/^watch_check:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      await ctx.answerCallbackQuery(`${symbol} jonli 5-Agent tahlili...`);
      await handleTokenCheck(ctx, symbol);
    });

    bot.callbackQuery("menu_spot", async (ctx) => {
      await ctx.answerCallbackQuery("1D Spot signallari yuklanmoqda...");
      await sendSpot1dOverview(ctx);
    });

    bot.callbackQuery(/^demo_buy:([A-Z0-9]+):([0-9.]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      const amount = Number(ctx.match[2]) || 100;
      await ctx.answerCallbackQuery(`${symbol} demoda sotib olinmoqda...`);
      await handleManualBuy(ctx, symbol, amount);
    });

    bot.callbackQuery(/^demo_buy_spot1d:([A-Z0-9]+):([0-9.]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      const amount = Number(ctx.match[2]) || 100;
      await ctx.answerCallbackQuery(`${symbol} 1D Spot demoda ochilmoqda...`);
      await handleManualSpot1dBuy(ctx, symbol, amount);
    });

    bot.callbackQuery(/^demo_buy_rwa:([A-Z0-9]{1,12}):([0-9.]+)$/, async (ctx) => {
      const ticker = ctx.match[1];
      const amount = Number(ctx.match[2]) || 100;
      await ctx.answerCallbackQuery(`${ticker} RWA demoda ochilmoqda...`);
      await handleManualRwaBuy(ctx, ticker, amount);
    });

    bot.callbackQuery(/^demo_close:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      await ctx.answerCallbackQuery(`${symbol} yopilmoqda...`);
      try {
        const livePrice = await fetchMexcTickerPrice(symbol);
        const res = closeDemoTradeManually(symbol, livePrice);
        if (!res.ok || !res.trade) {
          await ctx.reply(`⚠️ Yopib bo'lmadi: ${res.error || "Ochiq pozitsiya topilmadi"}`);
          return;
        }
        const t = res.trade;
        const summary = getDemoPortfolioSummary();
        const pnlUsd = t.pnlUsd ?? 0;
        const pnlPct = t.pnlPercent ?? 0;
        const sign = pnlUsd >= 0 ? "+" : "";
        const icon = pnlUsd >= 0 ? "🟢" : "🔴";

        await ctx.reply(
          [
            `${icon} *DEMO POZITSIYA QO'LDA YOPILDI*`,
            ``,
            `🪙 *Juftlik:* \`${t.symbol}\``,
            `🎯 *Entry:* \`${t.entryPrice}\` → *Exit:* \`${t.exitPrice}\``,
            `💰 *Realizatsiya PnL:* *${sign}${pnlPct}% (${sign}$${pnlUsd})*`,
            `🏦 *Yangilangan Demo Balans:* $${summary.currentBalanceUsd.toFixed(2)}`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: buildMainMenu() }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Yopish xatosi";
        await ctx.reply(`❌ \`${symbol}\` pozitsiyasini yopishda xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    });

    // Mode & Direction switcher callbacks
    bot.callbackQuery("menu_mode", async (ctx) => {
      await ctx.answerCallbackQuery();
      const current = getActiveSignalMode();
      await ctx.reply(
        `🔀 *Signal Rejimini Tanlang* (Hozirgi: *${current}*)\n\n• *HYBRID:* Intraday (15M) + Swing (4H)\n• *INTRADAY:* Faqat 15M signallar\n• *SWING:* Faqat 1H/4H Swing signallar`,
        { parse_mode: "Markdown", reply_markup: buildModeKeyboard(current) }
      );
    });

    bot.callbackQuery(/^mode_(HYBRID|INTRADAY|SWING)$/, async (ctx) => {
      const chosen = ctx.match[1] as SignalMode;
      setActiveSignalMode(chosen, String(ctx.from?.id ?? "unknown"));
      await ctx.answerCallbackQuery(`Rejim: ${chosen}`);
      await ctx.reply(`✅ Signal rejimi *${chosen}* ga o'zgartirildi.`, {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    bot.callbackQuery("menu_direction", async (ctx) => {
      await ctx.answerCallbackQuery();
      const current = getActiveDirectionFilter();
      await ctx.reply(
        `⚖️ *Signal Yo'nalishini Tanlang* (Hozirgi: *${formatDirectionFilterUz(current)}*)\n\n• *⚖️ Ikkalasi:* Bozor o'sganda 🟢 LONG (Spot), tushganda 🔴 SHORT (qat'iy 1x Hedge)\n• *🟢 Faqat LONG:* Faqat Spot o'sish signallari\n• *🔴 Faqat SHORT (1x):* Faqat kredit yelkasiz 1x pasayish/hedge signallari`,
        { parse_mode: "Markdown", reply_markup: buildDirectionKeyboard(current) }
      );
    });

    bot.callbackQuery(/^dir_(BOTH|LONG|SHORT)$/, async (ctx) => {
      const chosen = ctx.match[1] as DirectionFilter;
      setActiveDirectionFilter(chosen, String(ctx.from?.id ?? "unknown"));
      await ctx.answerCallbackQuery(`Yo'nalish: ${chosen}`);
      await ctx.reply(`✅ Yo'nalish filtri *${formatDirectionFilterUz(chosen)}* ga o'zgartirildi.`, {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    // Interactive 2x2 signal button callbacks
    bot.callbackQuery(/^sig_refresh:([A-Z0-9]+):([0-9.]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      const entry = Number(ctx.match[2]);
      await ctx.answerCallbackQuery("Jonli narx tekshirilmoqda...");
      try {
        const livePrice = await fetchMexcTickerPrice(symbol);
        const diffPct = entry > 0 ? Number((((livePrice - entry) / entry) * 100).toFixed(2)) : 0;
        let statusLine: string;
        if (Math.abs(diffPct) <= 0.6) {
          statusLine = `✅ Kirish zonasida (ulgurasiz)`;
        } else if (diffPct > 0.6) {
          statusLine = `⚠️ Narx +${diffPct}% yuqorilab ketgan (quvmang)`;
        } else {
          statusLine = `📉 Narx ${diffPct}% pastlagan (SL darajasini tekshiring)`;
        }

        const sign = diffPct >= 0 ? "+" : "";
        const kb = new InlineKeyboard().url(
          "📈 TradingView (MEXC 15M)",
          buildTradingViewMexcUrl(symbol, "15")
        );
        await ctx.reply(
          [
            `🔄 *Jonli Narx Yangilandi — ${symbol}*`,
            ``,
            `💵 *Joriy narx:* \`${livePrice}\``,
            `🎯 *Signal Entry:* \`${entry}\` (${sign}${diffPct}%)`,
            `${statusLine}`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Narx olinmadi";
        await ctx.reply(`❌ \`${symbol}\` jonli narxini olishda xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    });

    bot.callbackQuery(/^sig_1h:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      await ctx.answerCallbackQuery("1H grafik chizilmoqda...");
      try {
        const [analysis, klines1h] = await Promise.all([
          analyzeTokenOnDemand(symbol),
          fetchMexcKlines(symbol, "1h", 60)
        ]);
        const tech = analysis.record.technician;
        const critic = analysis.record.criticRisk;
        const png1h = generate15mChartPng(klines1h, {
          symbol,
          direction: tech.direction,
          entryPrice: tech.entryPrice,
          takeProfitPrice: tech.takeProfitPrice,
          stopLossPrice: tech.stopLossPrice,
          verdict: critic.verdict,
          timeframeLabel: "1H"
        });
        const kb = new InlineKeyboard().url(
          "📈 TradingView (MEXC 1H)",
          buildTradingViewMexcUrl(symbol, "60")
        );
        await ctx.replyWithPhoto(new InputFile(png1h, `${symbol}-1h.png`), {
          caption: [
            `📊 *${symbol} — 1H Grafik (${tech.direction === "SHORT" ? "MEXC 1x Hedge" : "MEXC Spot"})*`,
            `🎯 Entry: \`${tech.entryPrice}\` | ✅ TP1: \`${tech.tp1Price ?? tech.takeProfitPrice}\` | TP2: \`${tech.takeProfitPrice}\` | 🚀 TP3: \`${tech.tp3Price ?? tech.takeProfitPrice}\` | 🛑 SL: \`${tech.stopLossPrice}\``,
            `⚖️ R:R: 1:${tech.riskRewardRatio} | Joriy jonli holat: *${critic.verdict}* (${critic.confidenceScore}/100)`
          ].join("\n"),
          parse_mode: "Markdown",
          reply_markup: kb
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "1H grafik xatosi";
        await ctx.reply(`❌ \`${symbol}\` 1H grafigini chizishda xatolik: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    });

    bot.callbackQuery(/^sig_bt:([A-Z0-9]+)$/, async (ctx) => {
      const symbol = ctx.match[1];
      await ctx.answerCallbackQuery("Tarixiy backtest hisoblanmoqda...");
      try {
        const bt = await runHistoricalBacktest(symbol, 240);
        const sign = bt.netPnlPct >= 0 ? "+" : "";
        const kb = new InlineKeyboard().url(
          "📈 TradingView (MEXC 15M)",
          buildTradingViewMexcUrl(symbol, "15")
        );
        await ctx.reply(
          [
            `🧪 *Tarixiy Backtest — ${bt.symbol} (15M)*`,
            ``,
            `🕯️ *Tahlil qilingan shamlar:* ${bt.candlesAnalyzed} ta`,
            `📊 *Jami savdolar:* ${bt.totalTrades} ta (✅ ${bt.wins} foyda / 🛑 ${bt.losses} zarar)`,
            `🎯 *Win Rate:* ${bt.winRatePct}%`,
            `💰 *Sof PnL:* ${sign}${bt.netPnlPct}%`,
            `🛡️ *Max Drawdown:* ${bt.maxDrawdownPct}%`,
            ``,
            `_Tarixiy natijalar kelajakdagi foydani kafolatlamaydi._`
          ].join("\n"),
          { parse_mode: "Markdown", reply_markup: kb }
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Backtest xatosi";
        await ctx.reply(`❌ \`${symbol}\` backtest xatosi: ${msg}`, {
          parse_mode: "Markdown"
        });
      }
    });

    bot.callbackQuery("menu_stats", async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(formatStatsText(), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.callbackQuery("menu_signals", async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(formatLatestSignalsText(), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.callbackQuery("menu_plans", async (ctx) => {
      await ctx.answerCallbackQuery();
      const user = upsertSubscriber(String(ctx.from?.id ?? "unknown"));
      await ctx.reply(formatPlansText(user.tier), { parse_mode: "Markdown", reply_markup: buildMainMenu() });
    });

    bot.callbackQuery("menu_pdf", async (ctx) => {
      await ctx.answerCallbackQuery("PDF tayyorlanmoqda...");
      const summary = getDemoPortfolioSummary();
      const buf = await generatePortfolioPdfBuffer(summary);
      await ctx.replyWithDocument(new InputFile(buf, "cryptoquant-report.pdf"), {
        caption: `📄 CryptoQuant-Copilot Demo Portfel Hisoboti`
      });
    });

    bot.callbackQuery("menu_risk", async (ctx) => {
      await ctx.answerCallbackQuery();
      const kb = new InlineKeyboard()
        .text("🛡️ Konservativ", "risk_CONSERVATIVE")
        .text("⚖️ O'rtacha", "risk_MODERATE")
        .text("🔥 Faol", "risk_AGGRESSIVE");
      await ctx.reply("⚙️ *Risk profilingizni tanlang:*", { parse_mode: "Markdown", reply_markup: kb });
    });

    bot.callbackQuery(/^risk_(CONSERVATIVE|MODERATE|AGGRESSIVE)$/, async (ctx) => {
      const chosen = ctx.match[1] as RiskProfile;
      const uid = String(ctx.from?.id ?? "unknown");
      updateSubscriberRisk(uid, chosen);
      await ctx.answerCallbackQuery("Saqlandi!");
      await ctx.reply(`✅ Risk profilingiz *${chosen}* ga yangilandi.`, {
        parse_mode: "Markdown",
        reply_markup: buildMainMenu()
      });
    });

    bot.callbackQuery("menu_disclaimer", async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(LEGAL_DISCLAIMER_UZ);
    });

    // Direct ticker text search (e.g., "SOL", "HYPE", "BTC", "$ETH")
    bot.on("message:text", async (ctx) => {
      const text = (ctx.message.text || "").trim();
      if (!text || text.startsWith("/")) return;
      if (!/^\$?[A-Za-z0-9]{2,12}(\/?USDT)?$/i.test(text)) return;
      await handleTokenCheck(ctx, text);
    });

    bot.catch((err) => {
      console.error("[Telegram Bot] Runtime error:", err.message);
    });

    const appUrl = getPublicAppUrl();
    bot.api
      .setChatMenuButton({
        menu_button: {
          type: "web_app",
          text: "🖥️ Dashboard",
          web_app: { url: appUrl }
        }
      })
      .catch(() => {});

    bot.api
      .setMyCommands([
        { command: "start", description: "Bosh menyu va Dashboard" },
        { command: "watch", description: "Koinni 24/7 radarga qo'shish (/watch SOL 2)" },
        { command: "watchlist", description: "Kuzatilayotgan koinlar ro'yxati" },
        { command: "unwatch", description: "Koinni radardan olib tashlash (/unwatch SOL)" },
        { command: "scan", description: "5-agent jonli skanerlash" },
        { command: "stocks", description: "AQSh Token-Aksiyalar (MEXC Ondo/RWA)" },
        { command: "stock", description: "Aksiya tahlili (/stock NVDA)" },
        { command: "rwa", description: "RWA avto-signallarni yoqish/o'chirish" },
        { command: "direction", description: "Yo'nalish (LONG / SHORT 1x / Ikkalasi)" },
        { command: "mode", description: "Rejim tanlash (Hybrid/Intraday/Swing)" },
        { command: "buy", description: "Demoda sotib olish (/buy SOL 100)" },
        { command: "positions", description: "Ochiq demo savdolarim" },
        { command: "spot", description: "1D Spot Investor signallari" },
        { command: "flow", description: "Smart Money Flow (#TopCEXas / #CEXTrack / OI)" },
        { command: "macro", description: "SPX / DXY / US10Y jonli makro tahlil" },
        { command: "news", description: "USD Macro News Shield (CPI/FOMC/NFP)" },
        { command: "summary", description: "24 soatlik signal hisoboti (AI)" },
        { command: "weekly", description: "7 kunlik yulduzlar va strategiyalar hisoboti" },
        { command: "pdf", description: "PDF demo portfel hisoboti" },
        { command: "alert", description: "Shaxsiy narx eslatma (/alert BTC 95000)" },
        { command: "calc", description: "Pozitsiya & risk kalkulyatori" }
      ])
      .catch(() => {});

    botInstance = bot;
    botRunning = true;
    bot.start().catch((err) => {
      botRunning = false;
      console.error("[Telegram Bot] Polling stopped:", err instanceof Error ? err.message : err);
    });
    console.log("[Telegram Bot] Interactive grammY bot started.");
  } catch (err) {
    botRunning = false;
    console.error("[Telegram Bot] Init failed:", err instanceof Error ? err.message : err);
  }
}

export async function stopTelegramBot(): Promise<void> {
  if (botInstance && botRunning) {
    await botInstance.stop();
    botRunning = false;
  }
}
