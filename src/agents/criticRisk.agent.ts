import { ScoutCandidate } from "./scout.agent";
import {
  PRECISION_80_CONFIG,
  PRECISION_BREAKOUT_CONFIG,
  SignalDirection,
  TechnicalAnalysisResult,
  TradeMode
} from "./technician.agent";
import { MacroFlowResult } from "./macroFlow.agent";
import { FundamentalReport } from "../services/fundamental.service";
import { getActiveNewsShield } from "../services/newsShield.service";
import type { OrderFlowReport } from "../services/orderFlow.service";
import { SMART_FLOW_CONFIG } from "../config/smartFlow.config";

export interface StarRatingInfo {
  count: number; // 1-5
  label: string;
}

export type ConvictionSizeMultiplier = 0.5 | 1.0 | 1.5;
export type SignalStrategyType =
  | "MEAN_REV_TREND"
  | "PULLBACK_RECLAIM"
  | "RALLY_REJECTION"
  | "CLEAN_BREAKOUT"
  | "MA200_RETEST"
  | "SPOT_1D";

export interface CriticRiskResult {
  symbol: string;
  direction: SignalDirection;
  verdict: "APPROVE" | "REJECT";
  tradeMode?: TradeMode;
  strategyType?: SignalStrategyType;
  confidenceScore: number;
  longTermStars?: StarRatingInfo;
  suggestedSizeMultiplier: ConvictionSizeMultiplier;
  softWarnings?: string[];
  reasons: string[];
  latencyMs: number;
}

export function computeConvictionSizeMultiplier(starCount: number): ConvictionSizeMultiplier {
  if (starCount >= 5) return 1.5;
  if (starCount === 4) return 1.0;
  return 0.5;
}

function computeShortMacroScore(macro: MacroFlowResult): number {
  let score = 50;
  if (macro.bidAskRatio <= 0.95) score += 16;
  else if (macro.bidAskRatio > 1.35) score -= 20;

  if (macro.spreadPct <= 0.15) score += 10;
  else if (macro.spreadPct > 0.35) score -= 20;

  if (macro.btcChange1hPct <= -0.2) score += 10;
  else if (macro.btcChange1hPct >= 0.6) score -= 22;

  if (macro.btcTrend1h === "BEARISH" && macro.btcTrend4h === "BEARISH") score += 8;
  else if (macro.btcTrend1h === "BULLISH" && macro.btcTrend4h === "BULLISH") score -= 18;

  if (macro.trend1h === "BEARISH") score += 7;
  else if (macro.trend1h === "BULLISH") score -= 12;

  if (macro.trend4h === "BEARISH") score += 7;
  else if (macro.trend4h === "BULLISH") score -= 12;

  if (macro.below4hEma50 === true || macro.above4hEma50 === false) score += 4;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function runCriticRiskAgent(
  scout: ScoutCandidate,
  tech: TechnicalAnalysisResult,
  macro: MacroFlowResult,
  fundamental?: FundamentalReport,
  orderFlow?: OrderFlowReport
): CriticRiskResult {
  const started = Date.now();
  const rejectReasons: string[] = [];
  const softWarnings: string[] = [];
  const fundingPct =
    typeof macro.fundingRatePct === "number"
      ? macro.fundingRatePct
      : typeof macro.fundingRate?.fundingRatePct === "number"
        ? macro.fundingRate.fundingRatePct
        : null;

  // Stage 9.1 Tiered Effective Liquidity + Real MEXC Order-Book Liquidity Wall:
  // Blue-chips via Global Bridge ($50K-$500K MEXC Spot, $5M+ Binance/Futures) pass cleanly with $50K-$900K MEXC book depth,
  // while wash-traded micro-cap junk ($300-$2K real book depth) is strictly blocked!
  const effectiveLiquidityUsd = Math.max(
    scout.quoteVolume24hUsd,
    (scout.globalQuoteVolume24hUsd ?? 0) * 0.5
  );
  const isTier1Liquid = effectiveLiquidityUsd >= PRECISION_80_CONFIG.midcapLiquidityFloorUsd;

  const applyMexcDepthLiquidityWall = (): void => {
    if (scout.quoteVolume24hUsd < PRECISION_80_CONFIG.midcapLiquidityFloorUsd) {
      if (
        typeof macro.mexcDepthUsd === "number" &&
        macro.mexcDepthUsd > 0 &&
        macro.mexcDepthUsd < 10_000
      ) {
        rejectReasons.push(
          `MEXC order-book likvidligi juda past ($${Math.round(macro.mexcDepthUsd).toLocaleString("en-US")} < $10,000) — yupqa/soxta kitob bloklandi`
        );
      }
      if (macro.spreadPct > 0.28) {
        rejectReasons.push(
          `Mid-cap spread juda keng (${macro.spreadPct}% > 0.28%) — sirpanish xavfi`
        );
      }
    }
  };

  // Stage 9.2 ETH Leader Guard for ETH-Ecosystem & ETH-Correlated Beta Coins
  const isEthBetaCoin =
    macro.leaderGroup === "ETH_BETA" || scout.leaderGroup === "ETH_BETA";
  const applyEthBetaLeaderGuard = (dir: "LONG" | "SHORT", isBreakout: boolean): void => {
    if (!isEthBetaCoin || typeof macro.ethChange1hPct !== "number") return;
    const ethThreshold = isBreakout ? 0.4 : 0.6;
    if (dir === "LONG") {
      if (macro.ethChange1hPct <= -ethThreshold) {
        rejectReasons.push(
          `ETH-Beta Guard: ETH 1s bosim ostida (${macro.ethChange1hPct}% <= -${ethThreshold}%) — ETH ekotizim LONG bloklandi`
        );
      }
      if (macro.ethTrend1h === "BEARISH" && macro.ethTrend4h === "BEARISH") {
        rejectReasons.push("ETH-Beta Guard: ETH 1H va 4H BEARISH — ETH ekotizim LONG bloklandi");
      }
      if (macro.ethBelow1hEma50 === true && macro.ethBelow4hEma50 === true) {
        rejectReasons.push("ETH-Beta Guard: ETH 1H/4H EMA50 ostida — ETH ekotizim LONG bloklandi");
      }
    } else {
      if (macro.ethChange1hPct >= ethThreshold) {
        rejectReasons.push(
          `ETH-Beta Guard: ETH 1s kuchli o'smoqda (+${macro.ethChange1hPct}% >= +${ethThreshold}%) — ETH ekotizim SHORT bloklandi`
        );
      }
      if (macro.ethTrend1h === "BULLISH" && macro.ethTrend4h === "BULLISH") {
        rejectReasons.push("ETH-Beta Guard: ETH 1H va 4H BULLISH — ETH ekotizim SHORT bloklandi");
      }
      if (macro.ethAbove1hEma50 === true && macro.ethAbove4hEma50 === true) {
        rejectReasons.push("ETH-Beta Guard: ETH 1H/4H EMA50 ustida — ETH ekotizim SHORT bloklandi");
      }
    }
  };

  const getLeaderImpulseAligned = (dir: "LONG" | "SHORT"): boolean => {
    if (scout.leaderImpulseAligned === true) return true;
    if (macro.leaderImpulseActive === true) {
      return dir === "LONG"
        ? macro.leaderImpulseDir === "BULLISH"
        : macro.leaderImpulseDir === "BEARISH";
    }
    return false;
  };

  // Stage 9.3 Verified Spot Net Taker Delta Guard (180d Walk-Forward Proven: +56% Net, -34% MaxDD!)
  const applySpotSmartFlowGuard = (dir: "LONG" | "SHORT"): void => {
    const bp15 = typeof macro.spotBuyPct15m === "number" ? macro.spotBuyPct15m : null;
    const d12 = typeof macro.spotDelta12hPctVol24 === "number" ? macro.spotDelta12hPctVol24 : null;
    if (dir === "LONG") {
      if (bp15 !== null && bp15 < SMART_FLOW_CONFIG.minAlignedSpotBuy15mPct) {
        rejectReasons.push(
          `Spot Smart Flow Guard: 15m Spot Taker sotuv bosimi kuchli (${bp15}% < ${SMART_FLOW_CONFIG.minAlignedSpotBuy15mPct}%) — LONG bloklandi`
        );
      }
      if (d12 !== null && d12 < -SMART_FLOW_CONFIG.maxOppositeSpotDelta12hPctVol24) {
        rejectReasons.push(
          `Spot Smart Flow Guard: 12s Spot tarqatish (${d12}% < -${SMART_FLOW_CONFIG.maxOppositeSpotDelta12hPctVol24}% Vol24) — LONG bloklandi`
        );
      }
    } else {
      const maxShortBuy = 100 - SMART_FLOW_CONFIG.minAlignedSpotBuy15mPct;
      if (bp15 !== null && bp15 > maxShortBuy) {
        rejectReasons.push(
          `Spot Smart Flow Guard: 15m Spot Taker xarid bosimi kuchli (${bp15}% > ${maxShortBuy}%) — SHORT bloklandi`
        );
      }
      if (d12 !== null && d12 > SMART_FLOW_CONFIG.maxOppositeSpotDelta12hPctVol24) {
        rejectReasons.push(
          `Spot Smart Flow Guard: 12s Spot yig'ish (+${d12}% > +${SMART_FLOW_CONFIG.maxOppositeSpotDelta12hPctVol24}% Vol24) — SHORT bloklandi`
        );
      }
    }
  };

  // Stage 9.3 Fast 15m/30m Open Interest Surge (#OIAlerts) + Spot Flow Confluence
  const computeSmartFlowOiAdjust = (dir: "LONG" | "SHORT", isBreakout: boolean): number => {
    const oi15 = typeof macro.openInterestChange15mPct === "number" ? macro.openInterestChange15mPct : null;
    const oi30 = typeof macro.openInterestChange30mPct === "number" ? macro.openInterestChange30mPct : null;
    const bp15 = typeof macro.spotBuyPct15m === "number" ? macro.spotBuyPct15m : null;
    const spotAligned = bp15 === null ? true : dir === "LONG" ? bp15 >= 50 : bp15 <= 50;
    if (
      ((oi15 !== null && oi15 >= SMART_FLOW_CONFIG.oiSurge15mPct) ||
        (oi30 !== null && oi30 >= SMART_FLOW_CONFIG.oiSurge30mPct)) &&
      spotAligned
    ) {
      return 4;
    }
    if (isBreakout && oi15 !== null && oi15 <= SMART_FLOW_CONFIG.oiDump15mPct) {
      softWarnings.push(`Tezkor 15m Open Interest pasaymoqda (${oi15}%) — pozitsiyalar yopilmoqda`);
      return -3;
    }
    return 0;
  };

  // =========================================================================
  // BRANCH 0: STAGE 9.0/9.1/9.3 VERIFIED PRECISION MEAN-REVERSION-IN-TREND
  // 180-Day Bull/Bear Walk-Forward Proven (0.25% friction, SL-first):
  // BB(20, 1.70/1.85) + 15m Reversal Candle + Strict 1H/4H Trend & EMA50 + 4H Sep>=4% + BTC/ETH + Spot Flow Guard
  // =========================================================================
  if (
    (tech.isMeanRevTrend || tech.setupType === "MEAN_REV_TREND") &&
    (tech.direction === "LONG" || tech.direction === "SHORT")
  ) {
    const isShort = tech.direction === "SHORT";
    const oiChange1h =
      typeof macro.openInterestChange1hPct === "number" ? macro.openInterestChange1hPct : null;
    const reqAdx1h = isTier1Liquid
      ? PRECISION_80_CONFIG.minAdx1h
      : PRECISION_80_CONFIG.midcapMinAdx1h;
    const reqAdx4h = isTier1Liquid
      ? PRECISION_80_CONFIG.minAdx4h
      : PRECISION_80_CONFIG.midcapMinAdx4h;
    const reqMaxAtrPct = isTier1Liquid
      ? PRECISION_80_CONFIG.maxAtrPct
      : PRECISION_80_CONFIG.midcapMaxAtrPct;

    applyMexcDepthLiquidityWall();
    applyEthBetaLeaderGuard(isShort ? "SHORT" : "LONG", false);
    applySpotSmartFlowGuard(isShort ? "SHORT" : "LONG");

    if (tech.riskRewardRatio < 1.25) {
      rejectReasons.push(`Precision-80 R:R past (1:${tech.riskRewardRatio} < 1:1.25)`);
    }
    if (typeof tech.adx14 === "number" && tech.adx14 < PRECISION_80_CONFIG.minAdx15m) {
      rejectReasons.push(
        `15m trend kuchi past (ADX ${tech.adx14} < ${PRECISION_80_CONFIG.minAdx15m})`
      );
    }
    if (typeof macro.adx1h === "number" && macro.adx1h < reqAdx1h) {
      rejectReasons.push(
        `1H trend kuchi past (1H ADX ${macro.adx1h} < ${reqAdx1h})`
      );
    }
    if (typeof macro.adx4h === "number" && macro.adx4h < reqAdx4h) {
      rejectReasons.push(
        `4H trend kuchi past (4H ADX ${macro.adx4h} < ${reqAdx4h})`
      );
    }
    if (
      typeof macro.h4DistFromEma50Pct === "number" &&
      macro.h4DistFromEma50Pct < PRECISION_80_CONFIG.minH4DistFromEma50Pct
    ) {
      rejectReasons.push(
        `4H trend EMA50 atrofida yonlama/chop (${macro.h4DistFromEma50Pct}% < ${PRECISION_80_CONFIG.minH4DistFromEma50Pct}%)`
      );
    }
    if (scout.volumeSpikeRatio15m < PRECISION_80_CONFIG.minVolSpike15m) {
      rejectReasons.push(
        `15m savdo hajmi past (${scout.volumeSpikeRatio15m}x < ${PRECISION_80_CONFIG.minVolSpike15m.toFixed(1)}x)`
      );
    }
    if (Math.abs(scout.priceChange24hPct) > PRECISION_80_CONFIG.max24hChangeAbsPct) {
      rejectReasons.push(
        `24s harakat haddan tashqari cho'zilgan (${scout.priceChange24hPct}% > ±${PRECISION_80_CONFIG.max24hChangeAbsPct}%)`
      );
    }
    if (typeof tech.atrPct === "number" && tech.atrPct > reqMaxAtrPct) {
      rejectReasons.push(
        `Haddan tashqari 15m volatillik (ATR ${tech.atrPct}% > ${reqMaxAtrPct}%)`
      );
    }
    if (fundamental?.hardBlockReason) {
      rejectReasons.push(`Fundamental Shield blokladi: ${fundamental.hardBlockReason}`);
    }
    const newsShield = getActiveNewsShield();
    if (newsShield.active) {
      rejectReasons.push(newsShield.reason || "Faol USD Macro News Shield — kirish to'xtatildi");
    }

    if (isShort) {
      if (
        tech.rsi14 < PRECISION_80_CONFIG.shortRsiMin ||
        tech.rsi14 > PRECISION_80_CONFIG.shortRsiMax
      ) {
        rejectReasons.push(
          `Precision SHORT RSI zonadan tashqarida (${tech.rsi14}, talab: ${PRECISION_80_CONFIG.shortRsiMin}–${PRECISION_80_CONFIG.shortRsiMax})`
        );
      }
      if (macro.trend1h !== "BEARISH" || macro.trend4h !== "BEARISH") {
        rejectReasons.push(
          `Strict 1H/4H BEARISH trend talab qilinadi (hozir 1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"})`
        );
      }
      if (macro.below1hEma50 === false || macro.above1hEma50 === true) {
        rejectReasons.push("Narx 1H EMA50 dan pastda emas — SHORT bloklandi");
      }
      if (macro.below4hEma50 === false || macro.above4hEma50 === true) {
        rejectReasons.push("Narx 4H EMA50 dan pastda emas — SHORT bloklandi");
      }
      if (macro.btcChange1hPct >= 0.6) {
        rejectReasons.push(`BTC 1s kuchli o'smoqda (+${macro.btcChange1hPct}% >= +0.6%) — SHORT to'xtatildi`);
      }
      if (macro.btcTrend1h === "BULLISH" && macro.btcTrend4h === "BULLISH") {
        rejectReasons.push("BTC 1H va 4H ikkalasi ham BULLISH — SHORT bloklandi");
      }
      if (macro.btcAbove1hEma50 === true && macro.btcAbove4hEma50 === true) {
        rejectReasons.push("BTC EMA50 Guard: BTC 1H va 4H EMA50 dan yuqorida — SHORT bloklandi");
      }
      if (typeof fundingPct === "number" && fundingPct <= -0.04) {
        rejectReasons.push(`Short Squeeze xavfi! Manfiy Funding Rate (${fundingPct}% <= -0.04%)`);
      }
      if (
        oiChange1h !== null &&
        oiChange1h >= 6.0 &&
        typeof fundingPct === "number" &&
        fundingPct <= -0.025
      ) {
        rejectReasons.push(
          `Open Interest (+${oiChange1h}%) va manfiy Funding (${fundingPct}%) — Short Squeeze xavfi`
        );
      }
      if (macro.bidAskRatio > 1.55) {
        rejectReasons.push(`Kuchli xaridor devori (Bid/Ask ${macro.bidAskRatio}x > 1.55x)`);
      }
      if (orderFlow && !orderFlow.degraded) {
        if (orderFlow.isSpoofingDetected) {
          rejectReasons.push(orderFlow.spoofReasonUz || "Soxta sotuvchi devori (Spoofing) aniqlandi");
        }
        if (orderFlow.takerBuyPct > 58 && orderFlow.weightedObiRatio > 1.25) {
          rejectReasons.push(
            `Order-Flow xaridorlar yutib olmoqda: Taker Buy ${orderFlow.takerBuyPct}% va OBI ${orderFlow.weightedObiRatio}x`
          );
        }
      }
    } else {
      if (
        tech.rsi14 < PRECISION_80_CONFIG.longRsiMin ||
        tech.rsi14 > PRECISION_80_CONFIG.longRsiMax
      ) {
        rejectReasons.push(
          `Precision LONG RSI zonadan tashqarida (${tech.rsi14}, talab: ${PRECISION_80_CONFIG.longRsiMin}–${PRECISION_80_CONFIG.longRsiMax})`
        );
      }
      if (macro.trend1h !== "BULLISH" || macro.trend4h !== "BULLISH") {
        rejectReasons.push(
          `Strict 1H/4H BULLISH trend talab qilinadi (hozir 1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"})`
        );
      }
      if (macro.above1hEma50 === false) {
        rejectReasons.push("Narx 1H EMA50 dan yuqorida emas — LONG bloklandi");
      }
      if (macro.above4hEma50 === false) {
        rejectReasons.push("Narx 4H EMA50 dan yuqorida emas — LONG bloklandi");
      }
      if (macro.btcChange1hPct <= -0.6) {
        rejectReasons.push(`BTC 1s bosim ostida (${macro.btcChange1hPct}% <= -0.6%) — LONG to'xtatildi`);
      }
      if (macro.btcTrend1h === "BEARISH" && macro.btcTrend4h === "BEARISH") {
        rejectReasons.push("BTC 1H va 4H ikkalasi ham BEARISH — LONG bloklandi");
      }
      if (macro.btcBelow1hEma50 === true && macro.btcBelow4hEma50 === true) {
        rejectReasons.push("BTC EMA50 Guard: BTC 1H va 4H EMA50 dan pastda — LONG bloklandi");
      }
      if (macro.bidAskRatio < 0.65) {
        rejectReasons.push(`Kuchli sotuv devori (Bid/Ask ${macro.bidAskRatio}x < 0.65x)`);
      }
      if (orderFlow && !orderFlow.degraded) {
        if (orderFlow.isSpoofingDetected) {
          rejectReasons.push(orderFlow.spoofReasonUz || "Soxta xaridor devori (Spoofing) aniqlandi");
        }
        if (orderFlow.takerBuyPct < 42 && orderFlow.weightedObiRatio < 0.8) {
          rejectReasons.push(
            `Order-Flow sotuv bosimi kuchli: Taker Buy ${orderFlow.takerBuyPct}% va OBI ${orderFlow.weightedObiRatio}x`
          );
        }
      }
    }

    if (macro.spreadPct > 0.35) {
      rejectReasons.push(`Order book spread juda keng (${macro.spreadPct}% > 0.35%)`);
    }

    let starPenalty = 0;
    if (fundamental) {
      for (const w of fundamental.softWarnings) {
        softWarnings.push(w);
        starPenalty += 1;
      }
    }
    if (macro.spreadPct > 0.2 && macro.spreadPct <= 0.35) {
      softWarnings.push(`Spread biroz keng (${macro.spreadPct}%) — limit buyurtma tavsiya etiladi`);
      starPenalty += 1;
    }

    const dirMacroScore = isShort ? computeShortMacroScore(macro) : macro.macroScore;
    const htfAdxBonus =
      (typeof macro.adx1h === "number" && macro.adx1h >= 21 ? 4 : 0) +
      (typeof macro.adx4h === "number" && macro.adx4h >= 21 ? 4 : 0);
    const leaderBetaBoost = getLeaderImpulseAligned(isShort ? "SHORT" : "LONG") ? 6 : 0;
    const smartFlowOiAdj = computeSmartFlowOiAdjust(isShort ? "SHORT" : "LONG", false);
    const fundamentalBoost = fundamental ? fundamental.fundamentalScore * 0.1 : 8;
    const confidenceScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          scout.scoutScore * 0.18 +
            tech.techScore * 0.46 +
            dirMacroScore * 0.26 +
            fundamentalBoost +
            htfAdxBonus +
            leaderBetaBoost +
            smartFlowOiAdj -
            Math.min(starPenalty * 2, 6)
        )
      )
    );

    if (confidenceScore < 65) {
      rejectReasons.push(`Umumiy ishonch balli past (${confidenceScore}/100 < 65)`);
    }

    let baseStars = 4;
    if (confidenceScore >= 80) baseStars = 5;
    else if (confidenceScore < 70) baseStars = 3;
    const starCount = Math.max(1, Math.min(5, baseStars - Math.min(starPenalty, 2)));
    const longTermStars: StarRatingInfo = {
      count: starCount,
      label: `${"⭐".repeat(starCount)}${"☆".repeat(5 - starCount)} (${starCount}/5)`
    };
    const suggestedSizeMultiplier = computeConvictionSizeMultiplier(starCount);

    const orderFlowTag =
      orderFlow && !orderFlow.degraded
        ? ` | OBI ${orderFlow.weightedObiRatio}x, Taker ${orderFlow.takerBuyPct}%`
        : "";
    const leaderTag = macro.leaderBadgeUz ? ` | ${macro.leaderBadgeUz}` : "";
    const spotTag = macro.spotFlowBadgeUz ? ` | ${macro.spotFlowBadgeUz}` : "";
    const verdict: "APPROVE" | "REJECT" = rejectReasons.length === 0 ? "APPROVE" : "REJECT";
    const reasons =
      verdict === "APPROVE"
        ? [
            `Precision BB Mean-Rev (${tech.direction === "SHORT" ? "SHORT 1x" : "LONG"}) | TP1 70% @ 0.55R → BE+ | TP2 30% @ 1.5R | Hajm: ${suggestedSizeMultiplier.toFixed(1)}x`,
            `Reyting: ${longTermStars.label} | RSI ${tech.rsi14} | ADX 15m/1H/4H: ${Math.round(tech.adx14)}/${Math.round(macro.adx1h ?? 20)}/${Math.round(macro.adx4h ?? 20)}${leaderTag}${spotTag}`,
            `1H/4H: ${macro.trend1h}/${macro.trend4h} (EMA50 ✅) | BTC: ${macro.btcChange1hPct >= 0 ? "+" : ""}${macro.btcChange1hPct}%${orderFlowTag}`
          ]
        : rejectReasons;

    return {
      symbol: scout.symbol,
      direction: tech.direction,
      verdict,
      tradeMode: "INTRADAY",
      strategyType: "MEAN_REV_TREND",
      confidenceScore,
      longTermStars,
      suggestedSizeMultiplier,
      softWarnings,
      reasons,
      latencyMs: Date.now() - started
    };
  }

  // =========================================================================
  // BRANCH A: STAGE 6.2/8.0/9.1 STRICT 1x SHORT (PRECISION BREAKDOWN & RALLY)
  // =========================================================================
  if (tech.direction === "SHORT") {
    const isBreakoutShort = Boolean(tech.isCleanBreakout || tech.setupType === "CLEAN_BREAKOUT");
    const strategyType: SignalStrategyType = isBreakoutShort ? "CLEAN_BREAKOUT" : "RALLY_REJECTION";
    const oiChange1h =
      typeof macro.openInterestChange1hPct === "number" ? macro.openInterestChange1hPct : null;

    applyMexcDepthLiquidityWall();
    applyEthBetaLeaderGuard("SHORT", isBreakoutShort);
    applySpotSmartFlowGuard("SHORT");
    const shortLeaderAligned = getLeaderImpulseAligned("SHORT");

    const minShortRr = isBreakoutShort ? 1.3 : 2.0;
    if (tech.riskRewardRatio < minShortRr) {
      rejectReasons.push(`Risk/Foyda nisbati past (1:${tech.riskRewardRatio} < 1:${minShortRr.toFixed(1)})`);
    }
    const minShortRsi = isBreakoutShort ? PRECISION_BREAKOUT_CONFIG.shortRsiMin : 40;
    const maxShortRsi = isBreakoutShort ? PRECISION_BREAKOUT_CONFIG.shortRsiMax : 58;
    if (tech.rsi14 < minShortRsi || tech.rsi14 > maxShortRsi) {
      rejectReasons.push(
        `SHORT uchun RSI xavfli zonada (${tech.rsi14}, talab: ${minShortRsi}–${maxShortRsi} — tubdan sotish taqiqlangan)`
      );
    }
    if (typeof tech.adx14 === "number" && tech.adx14 < 20) {
      rejectReasons.push("Bozor yonlama/tinch (ADX < 20) — sovuqqon kutish rejimi");
    }
    const minShortVol = isBreakoutShort
      ? isTier1Liquid
        ? shortLeaderAligned
          ? 1.5
          : PRECISION_BREAKOUT_CONFIG.minVolSpike15m
        : PRECISION_BREAKOUT_CONFIG.midcapMinVolSpike15m
      : 1.0;
    if (scout.volumeSpikeRatio15m < minShortVol) {
      rejectReasons.push(
        `15m savdo hajmi past (${scout.volumeSpikeRatio15m}x < ${minShortVol.toFixed(1)}x) — bo'sh likvidlikda SHORT bloklandi`
      );
    }
    if (fundamental?.hardBlockReason) {
      rejectReasons.push(`Fundamental Shield blokladi: ${fundamental.hardBlockReason}`);
    }
    const newsShield = getActiveNewsShield();
    if (newsShield.active) {
      rejectReasons.push(newsShield.reason || "Faol USD Macro News Shield — kirish to'xtatildi");
    }

    if (isBreakoutShort) {
      const reqBoAdx1h = isTier1Liquid
        ? PRECISION_BREAKOUT_CONFIG.minAdx1h
        : PRECISION_BREAKOUT_CONFIG.midcapMinAdx1h;
      const reqBoAdx4h = isTier1Liquid
        ? PRECISION_BREAKOUT_CONFIG.minAdx4h
        : PRECISION_BREAKOUT_CONFIG.midcapMinAdx4h;
      if (typeof macro.adx1h === "number" && macro.adx1h < reqBoAdx1h) {
        rejectReasons.push(`1H trend kuchi past (1H ADX ${macro.adx1h} < ${reqBoAdx1h})`);
      }
      if (typeof macro.adx4h === "number" && macro.adx4h < reqBoAdx4h) {
        rejectReasons.push(`4H trend kuchi past (4H ADX ${macro.adx4h} < ${reqBoAdx4h})`);
      }
      if (
        typeof macro.h4DistFromEma50Pct === "number" &&
        macro.h4DistFromEma50Pct < PRECISION_BREAKOUT_CONFIG.minH4DistFromEma50Pct
      ) {
        rejectReasons.push(
          `4H trend EMA50 atrofida yonlama/chop (${macro.h4DistFromEma50Pct}% < ${PRECISION_BREAKOUT_CONFIG.minH4DistFromEma50Pct}%)`
        );
      }
      if (macro.trend1h !== "BEARISH" || macro.trend4h !== "BEARISH") {
        rejectReasons.push(
          `Precision Breakdown uchun Strict 1H/4H BEARISH talab qilinadi (hozir 1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"})`
        );
      }
      if (macro.below1hEma50 === false || macro.above1hEma50 === true) {
        rejectReasons.push("Narx 1H EMA50 dan pastda emas — Precision SHORT bloklandi");
      }
      if (macro.below4hEma50 === false || macro.above4hEma50 === true) {
        rejectReasons.push("Narx 4H EMA50 dan pastda emas — Precision SHORT bloklandi");
      }
      if (macro.btcAbove1hEma50 === true && macro.btcAbove4hEma50 === true) {
        rejectReasons.push("BTC EMA50 Guard: BTC 1H va 4H EMA50 dan yuqorida — SHORT bloklandi");
      }
    } else if (macro.trend1h === "BULLISH" || macro.trend4h === "BULLISH") {
      rejectReasons.push(
        `Katta timeframe o'suvchi (1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"}) — o'suvchi trendga qarshi SHORT taqiqlangan`
      );
    }

    const btcShortBlockPct = isBreakoutShort ? 0.4 : 0.6;
    if (macro.btcChange1hPct >= btcShortBlockPct) {
      rejectReasons.push(
        `BTC 1s kuchli o'smoqda (+${macro.btcChange1hPct}% >= +${btcShortBlockPct}%) — altcoin SHORT to'xtatildi`
      );
    }
    if (macro.btcTrend1h === "BULLISH" && macro.btcTrend4h === "BULLISH") {
      rejectReasons.push("BTC 1H va 4H trendlari ikkalasi ham BULLISH — short squeeze himoyasi faol");
    }
    if (macro.btcTrend4h === "BULLISH" && macro.trend4h !== "BEARISH") {
      rejectReasons.push(
        `BTC 4H BULLISH — faqat aniq 4H BEARISH autsayderlarga ruxsat (bu koin 4H: ${macro.trend4h ?? "NEUTRAL"})`
      );
    }
    if (typeof fundingPct === "number" && fundingPct <= -0.04) {
      rejectReasons.push(
        `Short Squeeze xavfi! Manfiy Funding Rate (${fundingPct}% <= -0.04%) — olomon shortda`
      );
    }

    const stretchBelowEma21Pct =
      typeof tech.stretchBelowEma21Pct === "number"
        ? tech.stretchBelowEma21Pct
        : tech.ema21 > 0
          ? Number((((tech.ema21 - tech.entryPrice) / tech.ema21) * 100).toFixed(2))
          : 0;

    const maxShort24hDrop = isBreakoutShort ? PRECISION_BREAKOUT_CONFIG.max24hChangeAbsPct : 20;
    if (scout.priceChange24hPct < -maxShort24hDrop) {
      rejectReasons.push(
        `Kechki vahima tushishini quvish (24s ${scout.priceChange24hPct}% < -${maxShort24hDrop}%) — keskin sakrash xavfi`
      );
    }
    const maxShortStretch = isBreakoutShort ? PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct : 2.5;
    if (stretchBelowEma21Pct > maxShortStretch) {
      rejectReasons.push(
        `Narx EMA21 dan -${stretchBelowEma21Pct.toFixed(1)}% cho'zilgan (>${maxShortStretch}%) — tepaga qaytish kutiladi`
      );
    }
    if (!isBreakoutShort && tech.isRallyRejection === false) {
      rejectReasons.push("EMA9/21 rally-rejection tasdig'i yo'q — qizil shamni quvish bloklandi");
    }
    if (
      oiChange1h !== null &&
      oiChange1h >= 6.0 &&
      typeof fundingPct === "number" &&
      fundingPct <= -0.025
    ) {
      rejectReasons.push(
        `Open Interest (+${oiChange1h}%) va manfiy Funding (${fundingPct}%) keskin oshdi — Short Squeeze xavfi`
      );
    }
    if (macro.bidAskRatio > 1.45) {
      rejectReasons.push(`Kuchli xaridor devori (Bid/Ask ${macro.bidAskRatio}x > 1.45x)`);
    }
    if (macro.spreadPct > 0.35) {
      rejectReasons.push(`Order book spread juda keng (${macro.spreadPct}% > 0.35%)`);
    }
    const maxShortAtr = isBreakoutShort
      ? isTier1Liquid
        ? PRECISION_BREAKOUT_CONFIG.maxAtrPct
        : PRECISION_BREAKOUT_CONFIG.midcapMaxAtrPct
      : 3.2;
    if (typeof tech.atrPct === "number" && tech.atrPct > maxShortAtr) {
      rejectReasons.push(
        `Haddan tashqari 15m volatillik (ATR ${tech.atrPct}% > ${maxShortAtr}%) — whipsaw riski`
      );
    }
    if (orderFlow && !orderFlow.degraded) {
      if (orderFlow.isSpoofingDetected) {
        rejectReasons.push(orderFlow.spoofReasonUz || "Soxta sotuvchi devori (Spoofing) aniqlandi");
      }
      if (orderFlow.takerBuyPct > 55 && orderFlow.weightedObiRatio > 1.15) {
        rejectReasons.push(
          `Order-Flow xaridorlar yutib olmoqda: Taker Buy ${orderFlow.takerBuyPct}% (>55%) va OBI ${orderFlow.weightedObiRatio}x (>1.15x)`
        );
      }
    }

    let starPenalty = 0;
    if (fundamental) {
      for (const w of fundamental.softWarnings) {
        softWarnings.push(w);
        starPenalty += 1;
      }
    }
    if (typeof fundingPct === "number" && fundingPct <= -0.02 && fundingPct > -0.04) {
      softWarnings.push(`Manfiy Funding Rate (${fundingPct}%) — short squeeze ehtiyoti`);
      starPenalty += 1;
    }
    if (macro.btcTrend4h === "BULLISH") {
      softWarnings.push("BTC 4H BULLISH — faqat 1x ehtiyotkor hedge kirish");
      starPenalty += 1;
    }
    if (stretchBelowEma21Pct > 1.8 && stretchBelowEma21Pct <= 2.5) {
      softWarnings.push(
        `Narx EMA21 dan -${stretchBelowEma21Pct.toFixed(1)}% pastda — limit buyurtma ma'qul`
      );
      starPenalty += 1;
    }
    if (macro.bidAskRatio > 1.1 && macro.bidAskRatio <= 1.45) {
      softWarnings.push(`Xaridor qarshiligi bor (${macro.bidAskRatio}x) — ehtiyotkor 1x kirish`);
      starPenalty += 1;
    }
    if (macro.spreadPct > 0.2 && macro.spreadPct <= 0.35) {
      softWarnings.push(`Spread biroz keng (${macro.spreadPct}%) — limit buyurtma tavsiya etiladi`);
      starPenalty += 1;
    }

    let orderFlowAdjust = 0;
    if (orderFlow && !orderFlow.degraded) {
      if (orderFlow.weightedObiRatio <= 0.75 && orderFlow.takerBuyPct <= 45) {
        orderFlowAdjust = 4;
      } else if (orderFlow.takerBuyPct > 52 || orderFlow.weightedObiRatio > 1.1) {
        softWarnings.push(
          `Order-Flow sotuv bosimi kuchsizroq (OBI ${orderFlow.weightedObiRatio}x | Taker Buy ${orderFlow.takerBuyPct}%)`
        );
        orderFlowAdjust = -3;
      }
    }

    let oiAdjust = 0;
    if (oiChange1h !== null) {
      if (oiChange1h >= 2.0 && (fundingPct === null || fundingPct > -0.015)) {
        oiAdjust = 3;
      } else if (oiChange1h <= -3.5) {
        softWarnings.push(`Open Interest pasaymoqda (${oiChange1h}%) — pozitsiyalar yopilmoqda`);
        oiAdjust = -2;
      }
    }

    const shortMacroScore = computeShortMacroScore(macro);
    const fundamentalBoost = fundamental ? fundamental.fundamentalScore * 0.1 : 8;
    const shortLeaderBoost = shortLeaderAligned ? 6 : 0;
    const shortFlowOiAdj = computeSmartFlowOiAdjust("SHORT", isBreakoutShort);
    const confidenceScore = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          scout.scoutScore * 0.2 +
            tech.techScore * 0.44 +
            shortMacroScore * 0.26 +
            fundamentalBoost +
            orderFlowAdjust +
            oiAdjust +
            shortLeaderBoost +
            shortFlowOiAdj -
            Math.min(starPenalty * 2, 8)
        )
      )
    );

    if (confidenceScore < 65) {
      rejectReasons.push(`Umumiy ishonch balli past (${confidenceScore}/100 < 65)`);
    }

    let baseStars = 3;
    if (confidenceScore >= 78) baseStars = 5;
    else if (confidenceScore >= 68) baseStars = 4;
    else if (confidenceScore < 55) baseStars = 2;

    if (macro.trend1h === "BEARISH" && macro.trend4h === "BEARISH") {
      baseStars = Math.min(5, baseStars + 1);
    }
    const starCount = Math.max(1, Math.min(5, baseStars - Math.min(starPenalty, 2)));
    const longTermStars: StarRatingInfo = {
      count: starCount,
      label: `${"⭐".repeat(starCount)}${"☆".repeat(5 - starCount)} (${starCount}/5)`
    };
    const suggestedSizeMultiplier = computeConvictionSizeMultiplier(starCount);

    const tradeMode: TradeMode = isBreakoutShort
      ? "INTRADAY"
      : macro.trend1h === "BEARISH" &&
          macro.trend4h === "BEARISH" &&
          macro.btcTrend4h !== "BULLISH" &&
          macro.above4hEma50 === false &&
          longTermStars.count >= 4
        ? "SWING"
        : "INTRADAY";

    const orderFlowTag =
      orderFlow && !orderFlow.degraded
        ? ` | OBI ${orderFlow.weightedObiRatio}x, Taker ${orderFlow.takerBuyPct}%`
        : "";
    const adxTag = typeof tech.adx14 === "number" ? ` | ADX ${tech.adx14}` : "";
    const shortLeaderTag = macro.leaderBadgeUz ? ` | ${macro.leaderBadgeUz}` : "";
    const shortSpotTag = macro.spotFlowBadgeUz ? ` | ${macro.spotFlowBadgeUz}` : "";

    const verdict: "APPROVE" | "REJECT" = rejectReasons.length === 0 ? "APPROVE" : "REJECT";
    const reasons =
      verdict === "APPROVE"
        ? isBreakoutShort
          ? [
              `Precision Clean Breakdown (SHORT 1x) | TP1 65% @ 0.65R → BE+ | TP2 35% @ 1.6R | Hajm: ${suggestedSizeMultiplier.toFixed(1)}x`,
              `Reyting: ${longTermStars.label} | RSI ${tech.rsi14}${adxTag} | Vol ${scout.volumeSpikeRatio15m}x${shortLeaderTag}${shortSpotTag}`,
              `1H/4H: ${macro.trend1h ?? macro.regime}/${macro.trend4h ?? macro.regime} (EMA50 ✅) | BTC: ${macro.btcChange1hPct >= 0 ? "+" : ""}${macro.btcChange1hPct}%${orderFlowTag}`
            ]
          : [
              `SHORT (1x) R:R 1:${tech.riskRewardRatio} (${tradeMode}) | Tavsiya hajm: ${suggestedSizeMultiplier.toFixed(1)}x`,
              `Reyting: ${longTermStars.label} | RSI ${tech.rsi14}${adxTag}${tech.isRallyRejection ? " | Rally-Rejection ✅" : ""}${shortLeaderTag}${shortSpotTag}`,
              `1H/4H: ${macro.trend1h ?? macro.regime}/${macro.trend4h ?? macro.regime} | BTC: ${macro.btcChange1hPct >= 0 ? "+" : ""}${macro.btcChange1hPct}%${orderFlowTag}`
            ]
        : rejectReasons;

    return {
      symbol: scout.symbol,
      direction: "SHORT",
      verdict,
      tradeMode,
      strategyType,
      confidenceScore,
      longTermStars,
      suggestedSizeMultiplier,
      softWarnings,
      reasons,
      latencyMs: Date.now() - started
    };
  }

  // =========================================================================
  // BRANCH B: STAGE 6.1/6.2/8.0/9.1 PRECISION LONG (BREAKOUT OR PULLBACK)
  // =========================================================================
  const isBreakoutLong = Boolean(tech.isCleanBreakout || tech.setupType === "CLEAN_BREAKOUT");
  const longStrategyType: SignalStrategyType = isBreakoutLong ? "CLEAN_BREAKOUT" : "PULLBACK_RECLAIM";
  const longOiChange1h =
    typeof macro.openInterestChange1hPct === "number" ? macro.openInterestChange1hPct : null;

  applyMexcDepthLiquidityWall();
  applyEthBetaLeaderGuard("LONG", isBreakoutLong);
  applySpotSmartFlowGuard("LONG");
  const longLeaderAligned = getLeaderImpulseAligned("LONG");

  if (tech.direction !== "LONG") {
    rejectReasons.push("Technician Agent aniq LONG yoki 1x SHORT tuzilmasini tasdiqlamadi");
  }
  const minLongRr = isBreakoutLong ? 1.3 : 2.0;
  if (tech.riskRewardRatio < minLongRr) {
    rejectReasons.push(`Risk/Foyda nisbati past (1:${tech.riskRewardRatio} < 1:${minLongRr.toFixed(1)})`);
  }

  // (1b) Stage 6.1 ADX(14) Chop / Flat-Market Gate ("Cash is a position")
  if (typeof tech.adx14 === "number" && tech.adx14 < 20) {
    rejectReasons.push("Bozor yonlama/tinch (ADX < 20) — sovuqqon kutish rejimi");
  }

  // (2) MEXC ST / Delist / Spot Halted Fundamental Shield
  if (fundamental?.hardBlockReason) {
    rejectReasons.push(`Fundamental Shield blokladi: ${fundamental.hardBlockReason}`);
  }

  // (3) Active High-Impact USD Macro News Shield
  const newsShield = getActiveNewsShield();
  if (newsShield.active) {
    rejectReasons.push(newsShield.reason || "Faol USD Macro News Shield — kirish to'xtatildi");
  }

  // (4) Strict Higher-Timeframe Alignment
  if (isBreakoutLong) {
    const reqBoAdx1h = isTier1Liquid
      ? PRECISION_BREAKOUT_CONFIG.minAdx1h
      : PRECISION_BREAKOUT_CONFIG.midcapMinAdx1h;
    const reqBoAdx4h = isTier1Liquid
      ? PRECISION_BREAKOUT_CONFIG.minAdx4h
      : PRECISION_BREAKOUT_CONFIG.midcapMinAdx4h;
    if (typeof macro.adx1h === "number" && macro.adx1h < reqBoAdx1h) {
      rejectReasons.push(`1H trend kuchi past (1H ADX ${macro.adx1h} < ${reqBoAdx1h})`);
    }
    if (typeof macro.adx4h === "number" && macro.adx4h < reqBoAdx4h) {
      rejectReasons.push(`4H trend kuchi past (4H ADX ${macro.adx4h} < ${reqBoAdx4h})`);
    }
    if (
      typeof macro.h4DistFromEma50Pct === "number" &&
      macro.h4DistFromEma50Pct < PRECISION_BREAKOUT_CONFIG.minH4DistFromEma50Pct
    ) {
      rejectReasons.push(
        `4H trend EMA50 atrofida yonlama/chop (${macro.h4DistFromEma50Pct}% < ${PRECISION_BREAKOUT_CONFIG.minH4DistFromEma50Pct}%)`
      );
    }
    if (macro.trend1h !== "BULLISH" || macro.trend4h !== "BULLISH") {
      rejectReasons.push(
        `Precision Breakout uchun Strict 1H/4H BULLISH talab qilinadi (hozir 1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"})`
      );
    }
    if (macro.above1hEma50 === false) {
      rejectReasons.push("Narx 1H EMA50 dan yuqorida emas — Precision LONG bloklandi");
    }
    if (macro.above4hEma50 === false) {
      rejectReasons.push("Narx 4H EMA50 dan yuqorida emas — Precision LONG bloklandi");
    }
    if (macro.btcBelow1hEma50 === true && macro.btcBelow4hEma50 === true) {
      rejectReasons.push("BTC EMA50 Guard: BTC 1H va 4H EMA50 dan pastda — LONG bloklandi");
    }
  } else if (macro.trend1h === "BEARISH" || macro.trend4h === "BEARISH") {
    rejectReasons.push(
      `Katta timeframe qarshi (1H: ${macro.trend1h ?? "—"}, 4H: ${macro.trend4h ?? "—"}) — pasayuvchi trendda LONG taqiqlangan`
    );
  }

  // (5) BTC Macro Regime Shield + Stage 6.0 BTC 4H Bearish Relative-Strength Rule
  const btcLongBlockPct = isBreakoutLong ? -0.4 : -0.6;
  if (macro.btcChange1hPct <= btcLongBlockPct) {
    rejectReasons.push(
      `BTC 1s bosim ostida (${macro.btcChange1hPct}% <= ${btcLongBlockPct}%) — altcoin LONG to'xtatildi`
    );
  }
  if (macro.btcTrend1h === "BEARISH" && macro.btcTrend4h === "BEARISH") {
    rejectReasons.push("BTC 1H va 4H trendlari ikkalasi ham BEARISH — makro himoya faol");
  }
  if (macro.btcTrend4h === "BEARISH" && macro.trend4h !== "BULLISH") {
    rejectReasons.push(
      `BTC 4H BEARISH — faqat 4H BULLISH liderlarga ruxsat (bu koin 4H: ${macro.trend4h ?? "NEUTRAL"})`
    );
  }

  // (6) Stage 6.0/9.1 Precision Entry Discipline
  const stretchAboveEma21Pct =
    typeof tech.stretchAboveEma21Pct === "number"
      ? tech.stretchAboveEma21Pct
      : tech.ema21 > 0
        ? Number((((tech.entryPrice - tech.ema21) / tech.ema21) * 100).toFixed(2))
        : 0;

  const maxLong24hGain = isBreakoutLong ? PRECISION_BREAKOUT_CONFIG.max24hChangeAbsPct : 20;
  if (scout.priceChange24hPct > maxLong24hGain || (scout.priceChange24hPct > 28 && tech.rsi14 > 72)) {
    rejectReasons.push(
      `Kechki FOMO quvish (24s +${scout.priceChange24hPct}% > +${maxLong24hGain}%, RSI ${tech.rsi14}) — rad etildi`
    );
  }
  const minLongRsi = isBreakoutLong ? PRECISION_BREAKOUT_CONFIG.longRsiMin : 42;
  const maxLongRsi = isBreakoutLong ? PRECISION_BREAKOUT_CONFIG.longRsiMax : 60;
  if (tech.rsi14 > maxLongRsi || tech.rsi14 < minLongRsi) {
    rejectReasons.push(
      `RSI aniq kirish zonasidan tashqarida (${tech.rsi14}, talab: ${minLongRsi}–${maxLongRsi})`
    );
  }
  const minLongVol = isBreakoutLong
    ? isTier1Liquid
      ? longLeaderAligned
        ? 1.5
        : PRECISION_BREAKOUT_CONFIG.minVolSpike15m
      : PRECISION_BREAKOUT_CONFIG.midcapMinVolSpike15m
    : 1.0;
  if (scout.volumeSpikeRatio15m < minLongVol) {
    rejectReasons.push(
      `15m savdo hajmi past (${scout.volumeSpikeRatio15m}x < ${minLongVol.toFixed(1)}x) — bo'sh likvidlikda kirish bloklandi`
    );
  }
  const maxLongStretch = isBreakoutLong ? PRECISION_BREAKOUT_CONFIG.maxStretchFromEma21Pct : 2.5;
  if (stretchAboveEma21Pct > maxLongStretch) {
    rejectReasons.push(
      `Narx EMA21 dan +${stretchAboveEma21Pct.toFixed(1)}% cho'zilgan (>${maxLongStretch}%) — pullback kutiladi`
    );
  }
  if (!isBreakoutLong && tech.isPullbackReclaim === false) {
    rejectReasons.push("EMA9/21 pullback-reclaim tasdig'i yo'q — yashil shamni quvish bloklandi");
  }

  // (7) Order-Book Seller Wall, Spread & Extreme Volatility Whipsaw Guard
  if (macro.bidAskRatio < 0.7) {
    rejectReasons.push(`Kuchli sotuv devori (Bid/Ask ${macro.bidAskRatio}x < 0.70x)`);
  }
  if (macro.spreadPct > 0.35) {
    rejectReasons.push(`Order book spread juda keng (${macro.spreadPct}% > 0.35%)`);
  }
  const maxLongAtr = isBreakoutLong
    ? isTier1Liquid
      ? PRECISION_BREAKOUT_CONFIG.maxAtrPct
      : PRECISION_BREAKOUT_CONFIG.midcapMaxAtrPct
    : 3.2;
  if (typeof tech.atrPct === "number" && tech.atrPct > maxLongAtr) {
    rejectReasons.push(
      `Haddan tashqari 15m volatillik (ATR ${tech.atrPct}% > ${maxLongAtr}%) — whipsaw riski`
    );
  }

  // (8) Stage 6.0 Institutional Order-Flow Hard Gate (Anti-Spoofing + Taker CVD + Weighted OBI)
  if (orderFlow && !orderFlow.degraded) {
    if (orderFlow.isSpoofingDetected) {
      rejectReasons.push(orderFlow.spoofReasonUz || "Soxta xaridor devori (Spoofing) aniqlandi");
    }
    if (orderFlow.takerBuyPct < 45 && orderFlow.weightedObiRatio < 0.85) {
      rejectReasons.push(
        `Order-Flow sotuv bosimi: Taker Buy ${orderFlow.takerBuyPct}% (<45%) va OBI ${orderFlow.weightedObiRatio}x (<0.85x)`
      );
    }
  }

  // === SOFT WARNINGS (adjust 1–5 Star Rating ⭐) ===
  let starPenalty = 0;

  if (fundamental) {
    for (const w of fundamental.softWarnings) {
      softWarnings.push(w);
      starPenalty += 1;
    }
  }

  if (typeof fundingPct === "number" && fundingPct >= 0.05) {
    softWarnings.push(`Yuqori Funding Rate (+${fundingPct}%) — long squeeze ehtiyoti`);
    starPenalty += 1;
  }

  if (macro.btcTrend4h === "BEARISH") {
    softWarnings.push("BTC 4H BEARISH — faqat kuchli 4H lider sifatida ehtiyotkor kirish");
    starPenalty += 1;
  }

  if (stretchAboveEma21Pct > 1.8 && stretchAboveEma21Pct <= 2.5) {
    softWarnings.push(
      `Narx EMA21 dan +${stretchAboveEma21Pct.toFixed(1)}% yuqorida — limit buyurtma ma'qul`
    );
    starPenalty += 1;
  }

  if (macro.bidAskRatio >= 0.7 && macro.bidAskRatio < 0.95) {
    softWarnings.push(`Order book sotuv bosimi bor (${macro.bidAskRatio}x) — ehtiyotkor kirish`);
    starPenalty += 1;
  }

  if (macro.spreadPct > 0.2 && macro.spreadPct <= 0.35) {
    softWarnings.push(`Spread biroz keng (${macro.spreadPct}%) — limit buyurtma tavsiya etiladi`);
    starPenalty += 1;
  }

  let orderFlowAdjust = 0;
  if (orderFlow && !orderFlow.degraded) {
    if (orderFlow.weightedObiRatio >= 1.4 && orderFlow.takerBuyPct >= 55) {
      orderFlowAdjust = 4;
    } else if (orderFlow.takerBuyPct < 48 || orderFlow.weightedObiRatio < 0.9) {
      softWarnings.push(
        `Order-Flow zaifroq (OBI ${orderFlow.weightedObiRatio}x | Taker Buy ${orderFlow.takerBuyPct}%)`
      );
      orderFlowAdjust = -3;
    }
  }

  let longOiAdjust = 0;
  if (longOiChange1h !== null) {
    if (longOiChange1h >= 2.0 && (fundingPct === null || fundingPct < 0.04)) {
      longOiAdjust = 3;
    } else if (longOiChange1h <= -3.0 && scout.priceChange24hPct > 4) {
      softWarnings.push(
        `Open Interest tushmoqda (${longOiChange1h}%) — short-covering pump ehtimoli`
      );
      longOiAdjust = -3;
      starPenalty += 1;
    }
  }

  const fundamentalBoost = fundamental ? fundamental.fundamentalScore * 0.1 : 8;
  const longLeaderBoost = longLeaderAligned ? 6 : 0;
  const longFlowOiAdj = computeSmartFlowOiAdjust("LONG", isBreakoutLong);
  const confidenceScore = Math.max(
    0,
    Math.min(
      100,
      Math.round(
        scout.scoutScore * 0.2 +
          tech.techScore * 0.44 +
          macro.macroScore * 0.26 +
          fundamentalBoost +
          orderFlowAdjust +
          longOiAdjust +
          longLeaderBoost +
          longFlowOiAdj -
          Math.min(starPenalty * 2, 8)
      )
    )
  );

  // (9) Minimum Quality Confidence Gate
  if (confidenceScore < 65) {
    rejectReasons.push(`Umumiy ishonch balli past (${confidenceScore}/100 < 65)`);
  }

  // Compute 1–5 Star Rating (⭐) & Stage 6.1 Star-Rating Conviction Sizing
  let baseStars = 3;
  if (confidenceScore >= 78) baseStars = 5;
  else if (confidenceScore >= 68) baseStars = 4;
  else if (confidenceScore < 55) baseStars = 2;

  if (macro.trend1h === "BULLISH" && macro.trend4h === "BULLISH") {
    baseStars = Math.min(5, baseStars + 1);
  }
  const starCount = Math.max(1, Math.min(5, baseStars - Math.min(starPenalty, 2)));
  const longTermStars: StarRatingInfo = {
    count: starCount,
    label: `${"⭐".repeat(starCount)}${"☆".repeat(5 - starCount)} (${starCount}/5)`
  };
  const suggestedSizeMultiplier = computeConvictionSizeMultiplier(starCount);

  // Hybrid Trade Mode classification: Precision Breakout uses INTRADAY (72h max hold, BE+ exit)
  const tradeMode: TradeMode = isBreakoutLong
    ? "INTRADAY"
    : macro.trend1h === "BULLISH" &&
        macro.trend4h === "BULLISH" &&
        macro.btcTrend4h !== "BEARISH" &&
        macro.above4hEma50 !== false &&
        longTermStars.count >= 4
      ? "SWING"
      : "INTRADAY";

  const orderFlowTag =
    orderFlow && !orderFlow.degraded
      ? ` | OBI ${orderFlow.weightedObiRatio}x, Taker ${orderFlow.takerBuyPct}%`
      : "";
  const adxTag = typeof tech.adx14 === "number" ? ` | ADX ${tech.adx14}` : "";
  const longLeaderTag = macro.leaderBadgeUz ? ` | ${macro.leaderBadgeUz}` : "";
  const longSpotTag = macro.spotFlowBadgeUz ? ` | ${macro.spotFlowBadgeUz}` : "";

  const verdict: "APPROVE" | "REJECT" = rejectReasons.length === 0 ? "APPROVE" : "REJECT";
  const reasons =
    verdict === "APPROVE"
      ? isBreakoutLong
        ? [
            `Precision Clean Breakout (LONG) | TP1 65% @ 0.65R → BE+ | TP2 35% @ 1.6R | Hajm: ${suggestedSizeMultiplier.toFixed(1)}x`,
            `Reyting: ${longTermStars.label} | RSI ${tech.rsi14}${adxTag} | Vol ${scout.volumeSpikeRatio15m}x${longLeaderTag}${longSpotTag}`,
            `1H/4H: ${macro.trend1h ?? macro.regime}/${macro.trend4h ?? macro.regime} (EMA50 ✅) | BTC: ${macro.btcChange1hPct >= 0 ? "+" : ""}${macro.btcChange1hPct}%${orderFlowTag}`
          ]
        : [
            `R:R 1:${tech.riskRewardRatio} talabga mos (${tradeMode}) | Tavsiya hajm: ${suggestedSizeMultiplier.toFixed(1)}x`,
            `Reyting: ${longTermStars.label} | RSI ${tech.rsi14}${adxTag}${tech.isPullbackReclaim ? " | Pullback-Reclaim ✅" : ""}${longLeaderTag}${longSpotTag}`,
            `1H/4H: ${macro.trend1h ?? macro.regime}/${macro.trend4h ?? macro.regime} | BTC: ${macro.btcChange1hPct >= 0 ? "+" : ""}${macro.btcChange1hPct}%${orderFlowTag}`
          ]
      : rejectReasons;

  return {
    symbol: scout.symbol,
    direction: tech.direction,
    verdict,
    tradeMode,
    strategyType: longStrategyType,
    confidenceScore,
    longTermStars,
    suggestedSizeMultiplier,
    softWarnings,
    reasons,
    latencyMs: Date.now() - started
  };
}
