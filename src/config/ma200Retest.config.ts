// =============================================================================
// STAGE 9.2 — 4H MA200 / EMA200 STRICT-BAND RETEST SWING ENGINE CONFIG
// 380-Day Real Market Walk-Forward Verified (49 coins, 0.25% friction, SL-first):
// - 329 trades | 72.0% WR | PF 1.59 | +$264.2 (+26.4%) | MaxDD -4.66% | 9/13 months green
// - ALL 3 coin groups profitable: ETH-Beta (+$20), BTC-Beta (+$44), Correlated Alts (+$200)
// - Dual BTC & ETH 1D EMA50 Leader Gate (both >= 2.0% from 1D EMA50)
// - 3-Tier Exit: 60% @ TP1 (0.65R -> SL BE+0.05R) | 25% @ TP2 (1.8R -> SL=TP1) | 15% Runner @ TP3 (3.0R)
// =============================================================================

export const MA200_RETEST_CONFIG = {
  strategyName: "MA200_RETEST" as const,
  maPeriod: 200,
  emaPeriod: 200,
  reclaimLookbackBars: 36, // 6 days of 4H bars
  touchTolerancePct: 1.2, // low/high touches within 1.2% of band edge
  maxPenetrationPct: 3.5, // rejects deep structural breakdown through band
  strictBandClose: true, // close cleanly > max(MA200, EMA200) for LONG, < min for SHORT
  minAdx4h: 16,
  minVolSpike4h: 0.9,
  maxAtrPct4h: 4.5,
  longRsiMin: 40,
  longRsiMax: 64,
  shortRsiMin: 36,
  shortRsiMax: 60,
  minLeader1dDistEma50Pct: 2.0, // BOTH BTC & ETH 1D at least 2.0% clear of 1D EMA50
  maxOppositeBtc4hPct: 1.5, // block LONG if BTC 4H drops <= -1.5%; block SHORT if BTC 4H pumps >= +1.5%
  maxOppositeEth4hPct: 1.8, // block LONG if ETH 4H drops <= -1.8%; block SHORT if ETH 4H pumps >= +1.8%
  slAtrMult: 2.0,
  slMinPct: 3.5,
  slMaxPct: 6.0,
  tp1R: 0.65,
  tp2R: 1.8,
  tp3R: 3.0,
  tp1Weight: 0.6,
  tp2Weight: 0.25,
  tp3Weight: 0.15,
  postTp1SlR: 0.05,
  trailTriggerR: 1.1,
  trailLockR: 0.5,
  maxHoldHours: 240, // 10 days (60 x 4H bars)
  maxLiveDriftAboveClosePct: 2.0,
  maxLiveDriftBelowClosePct: -2.0,
  minMexcQuoteVolumeUsd: 500_000,
  globalBridgeMinMexcUsd: 100_000,
  globalBridgeMinBinanceUsd: 2_000_000,
  globalBridgeMinFuturesUsd: 5_000_000,
  maxScanUniverse: 85,
  reentryCooldownHours: 48
} as const;
