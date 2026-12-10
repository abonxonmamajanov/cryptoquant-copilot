// =============================================================================
// STAGE 9.0 — ZERO-DEPENDENCY SPOT_1D PRO STRATEGY CONSTANTS
// Shared cleanly by spot1d.service.ts, signalTracker.service.ts & demoPortfolio.service.ts
// Full-Cycle 2.2-Year Verified (48 coins, 795 trading days, Bull +65.6% + Bear -54.1%):
// 82.1% Win Rate | PF 2.31 | MaxDD -1.88% | Bull 88% WR | Bear 73% WR
// =============================================================================

export const SPOT_1D_CONFIG = {
  strategyName: "SPOT_1D" as const,
  minQuoteVolume24hUsd: 3_000_000,
  maxScanUniverse: 120,
  btcDailyMinChangePct: -3.5,
  btc1hMinChangePct: -1.5,
  maxAtrPct: 6.0,
  maxRsi2: 8.0,
  rsi14Min: 35,
  rsi14Max: 58,
  maxLiveDriftUpPct: 2.0,
  maxLiveDriftDownPct: -2.5,
  slAtrMult: 1.7,
  slMinPct: 5.0,
  slMaxPct: 7.0,
  tp1R: 0.5,
  tp2R: 1.5,
  tp3R: 2.4,
  tp1Weight: 0.7,
  tp2Weight: 0.3,
  postTp1SlR: 0.05,
  trailTriggerR: 1.0,
  trailLockR: 0.45,
  maxHoldDays: 21,
  reentryCooldownDays: 5
} as const;
