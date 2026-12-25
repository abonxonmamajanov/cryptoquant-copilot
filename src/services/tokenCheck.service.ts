import {
  fetchMexcKlines,
  fetchMexcTicker24h,
  getCachedBinanceGlobalVolumes24h,
  getCachedMexcFuturesMap
} from "./mexcClient.service";
import { isFilteredOutSymbol, ScoutCandidate } from "../agents/scout.agent";
import { recomputeLevelsForMode, runTechnicianAgent } from "../agents/technician.agent";
import { runMacroFlowAgent } from "../agents/macroFlow.agent";
import { runCriticRiskAgent } from "../agents/criticRisk.agent";
import { formatEntryZoneRange, formatThreeLineAgentSummary } from "../agents/executive.agent";
import { EvaluatedSignalRecord } from "./pipeline.service";
import { generate15mChartPng } from "./chartGenerator.service";
import { runFundamentalShield } from "./fundamental.service";
import { runOrderFlowAnalysis } from "./orderFlow.service";

export interface TokenCheckResult {
  symbol: string;
  record: EvaluatedSignalRecord;
  caption: string;
  chartPng: Buffer;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function normalizeMexcSymbol(rawInput: string): string {
  const cleaned = rawInput
    .trim()
    .toUpperCase()
    .replace(/^\$/, "")
    .replace(/[\/\-_\s]+/g, "");
  if (!cleaned) {
    throw new Error("Koin nomi bo'sh bo'lishi mumkin emas.");
  }
  return cleaned.endsWith("USDT") ? cleaned : `${cleaned}USDT`;
}

const TOKEN_CHECK_CACHE_MS = 10_000;
const tokenCheckInFlight = new Map<string, { promise: Promise<TokenCheckResult>; expiresAt: number }>();

export async function analyzeTokenOnDemand(rawInput: string): Promise<TokenCheckResult> {
  const symbol = normalizeMexcSymbol(rawInput);
  if (isFilteredOutSymbol(symbol)) {
    throw new Error(
      `${symbol} tahlil qilinmaydi (stablecoin, leveraged ETF token yoki USDT bo'lmagan juftlik).`
    );
  }

  const now = Date.now();
  const cached = tokenCheckInFlight.get(symbol);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const promise = computeTokenOnDemand(symbol).catch((err) => {
    tokenCheckInFlight.delete(symbol);
    throw err;
  });
  tokenCheckInFlight.set(symbol, { promise, expiresAt: now + TOKEN_CHECK_CACHE_MS });
  return promise;
}

async function computeTokenOnDemand(symbol: string): Promise<TokenCheckResult> {
  const [ticker, klines15m, binVolMap, mexcFutMap] = await Promise.all([
    fetchMexcTicker24h(symbol),
    fetchMexcKlines(symbol, "15m", 100),
    getCachedBinanceGlobalVolumes24h().catch(() => new Map<string, number>()),
    getCachedMexcFuturesMap().catch(() => new Map<string, { amount24Usd: number }>())
  ]);

  if (klines15m.length < 15) {
    throw new Error(`${symbol} uchun yetarli 15m shamlar topilmadi.`);
  }

  const latestClosed = klines15m[klines15m.length - 2];
  const history = klines15m.slice(Math.max(0, klines15m.length - 20), klines15m.length - 2);
  const avgQuoteVol =
    history.reduce((sum, k) => sum + k.quoteAssetVolume, 0) / Math.max(history.length, 1);

  const volumeSpikeRatio15m =
    avgQuoteVol > 0 ? Number((latestClosed.quoteAssetVolume / avgQuoteVol).toFixed(2)) : 0;

  const momentum15mPct =
    latestClosed.open > 0
      ? Number((((latestClosed.close - latestClosed.open) / latestClosed.open) * 100).toFixed(2))
      : 0;

  const binVol = binVolMap.get(symbol) ?? 0;
  const futVol = mexcFutMap.get(symbol)?.amount24Usd ?? 0;
  const globalQuoteVolume24hUsd = Math.round(Math.max(ticker.quoteVolume, binVol, futVol * 0.5));

  const priceChange24hPct = Number(ticker.priceChangePercent.toFixed(2));
  const volPoints = clamp((volumeSpikeRatio15m - 1) * 20, 0, 50);
  const momPoints = clamp(Math.abs(momentum15mPct) * 10, 0, 30);
  const liqPoints = clamp((Math.log10(Math.max(globalQuoteVolume24hUsd, 10)) - 6) * 10, 0, 20);
  const scoutScore = Math.round(clamp(volPoints + momPoints + liqPoints, 0, 100));

  const reasons: string[] = [];
  if (volumeSpikeRatio15m >= 1.6) reasons.push(`15m hajm kengayishi ${volumeSpikeRatio15m}x`);
  if (Math.abs(momentum15mPct) >= 1.2) {
    reasons.push(`15m impuls ${momentum15mPct > 0 ? "+" : ""}${momentum15mPct}%`);
  }
  if (Math.abs(priceChange24hPct) >= 1.5) {
    reasons.push(`24s harakat ${priceChange24hPct > 0 ? "+" : ""}${priceChange24hPct}%`);
  }
  if (reasons.length === 0) reasons.push("On-demand tekshiruv");

  const scout: ScoutCandidate = {
    symbol,
    exchange: "MEXC",
    lastPrice: ticker.lastPrice,
    priceChange24hPct,
    quoteVolume24hUsd: Math.round(ticker.quoteVolume),
    globalQuoteVolume24hUsd,
    volumeSpikeRatio15m,
    momentum15mPct,
    scoutScore,
    isAnomaly: volumeSpikeRatio15m >= 1.6 || Math.abs(momentum15mPct) >= 1.5 || scoutScore >= 60,
    isNewAlert: false,
    reasons,
    detectedAt: new Date().toISOString()
  };

  const [rawTechnician, macroFlow, fundamental, orderFlow] = await Promise.all([
    runTechnicianAgent(scout, undefined, klines15m),
    runMacroFlowAgent(symbol),
    runFundamentalShield(symbol),
    runOrderFlowAnalysis(symbol, false)
  ]);

  const criticRisk = runCriticRiskAgent(scout, rawTechnician, macroFlow, fundamental, orderFlow);
  const tradeMode = criticRisk.tradeMode ?? rawTechnician.tradeMode ?? "INTRADAY";
  const isShort = rawTechnician.direction === "SHORT" || criticRisk.direction === "SHORT";
  const targetWall = orderFlow.degraded
    ? null
    : isShort
      ? orderFlow.majorBidWallPrice
      : orderFlow.majorAskWallPrice;
  const technician = recomputeLevelsForMode(rawTechnician, tradeMode, targetWall);

  const record: EvaluatedSignalRecord = {
    scout,
    technician,
    macroFlow,
    fundamental,
    orderFlow,
    criticRisk,
    executive: null
  };

  const chartPng = generate15mChartPng(klines15m.slice(-60), {
    symbol,
    direction: technician.direction,
    entryPrice: technician.entryPrice,
    takeProfitPrice: technician.takeProfitPrice,
    stopLossPrice: technician.stopLossPrice,
    verdict: criticRisk.verdict,
    timeframeLabel: "15M"
  });

  const verdictBadge =
    criticRisk.verdict === "APPROVE" ? "✅ TASDIQLANDI (APPROVE)" : "❌ RAD ETILDI (REJECT)";
  const modeHeader = tradeMode === "SWING" ? "🏔️ SWING (4H)" : "⚡ INTRADAY (15M)";
  const dirBanner = isShort
    ? "🔴 SHORT / SELL (1x — Xavfsiz Hedge / Nol likvidatsiya)"
    : technician.direction === "LONG"
      ? "🟢 LONG (SPOT)"
      : "⚪ KUTISH (SKIP — Aniq trend kutilmoqda)";
  const entryZone = formatEntryZoneRange(technician.entryPrice);
  const threeLineSummary = formatThreeLineAgentSummary(
    technician,
    macroFlow,
    criticRisk,
    fundamental,
    orderFlow
  );

  const isMeanRev = criticRisk.strategyType === "MEAN_REV_TREND" || technician.isMeanRevTrend;
  const isBreakout =
    !isMeanRev && (criticRisk.strategyType === "CLEAN_BREAKOUT" || technician.isCleanBreakout);
  const tp1Split = isMeanRev
    ? "70% yopish → SL BE+"
    : isBreakout
      ? "65% yopish → SL BE+"
      : "60% yopish";
  const tp2Split = isMeanRev
    ? "30% asosiy"
    : isBreakout
      ? "35% asosiy"
      : "40% asosiy";
  const sizeMult = criticRisk.suggestedSizeMultiplier ?? 1.0;
  const caption = [
    `🔎 *CRYPTOQUANT-COPILOT* | ${modeHeader}`,
    `${dirBanner}`,
    ``,
    `🪙 *Juftlik:* \`${symbol}\` (${isShort ? "MEXC 1x Hedge" : "MEXC Spot"})`,
    `📊 *Qaror:* ${verdictBadge} | *Ishonch:* ${criticRisk.confidenceScore}/100${criticRisk.longTermStars ? ` | ${criticRisk.longTermStars.label}` : ""}`,
    `💰 *Tavsiya hajm:* ${sizeMult.toFixed(1)}x`,
    ``,
    `🎯 *Kirish (Entry):* \`${technician.entryPrice}\` (Zona: \`${entryZone}\`)`,
    `✅ *TP1 (${tp1Split}):* \`${technician.tp1Price ?? technician.takeProfitPrice}\``,
    `✅ *TP2 (${tp2Split}):* \`${technician.tp2Price ?? technician.takeProfitPrice}\``,
    `🚀 *TP3 (Max runner):* \`${technician.tp3Price ?? technician.takeProfitPrice}\``,
    `🛑 *Stop-Loss (SL):* \`${technician.stopLossPrice}\``,
    `⚖️ *Risk / Foyda (R:R):* 1:${technician.riskRewardRatio}`,
    ``,
    `🧠 *5-Agent tahlili:*`,
    ...threeLineSummary,
    ``,
    `⚠️ _Moliyaviy maslahat emas. Riskni o'zingiz boshqaring._`
  ].join("\n");

  return {
    symbol,
    record,
    caption,
    chartPng
  };
}
