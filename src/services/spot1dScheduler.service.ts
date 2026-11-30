import {
  getLatestSpot1dSnapshot,
  isSpot1dEnabled,
  runSpot1dScan,
  Spot1dScanSnapshot
} from "./spot1d.service";

// =============================================================================
// STAGE 8.0 — ISOLATED 30-MINUTE 1D SPOT INVESTOR SCHEDULER
// Runs independently from 15m Sniper/Pullback and RWA schedulers.
// =============================================================================

let spotIntervalHandle: NodeJS.Timeout | null = null;
let spotInitDelayHandle: NodeJS.Timeout | null = null;
let isSpotScanning = false;
let totalSpotScans = 0;
let lastSpotError: string | null = null;

export async function triggerSpot1dScanNow(autoDispatch = true): Promise<Spot1dScanSnapshot> {
  if (isSpotScanning) {
    const cached = getLatestSpot1dSnapshot();
    if (cached) return cached;
  }
  isSpotScanning = true;
  try {
    const snap = await runSpot1dScan(undefined, autoDispatch);
    totalSpotScans++;
    lastSpotError = null;
    console.log(
      `[Spot 1D] Scan #${totalSpotScans} done in ${snap.durationMs}ms | Eligible: ${snap.eligibleCount} | Signals: ${snap.signalsFound} | Dispatched: ${snap.dispatchedCount}`
    );
    return snap;
  } catch (err) {
    lastSpotError = err instanceof Error ? err.message : "Unknown Spot 1D error";
    console.error("[Spot 1D] Scan failed:", lastSpotError);
    throw err;
  } finally {
    isSpotScanning = false;
  }
}

export function getSpot1dSchedulerStats() {
  const latest = getLatestSpot1dSnapshot();
  return {
    enabled: isSpot1dEnabled(),
    isScanning: isSpotScanning,
    totalScans: totalSpotScans,
    lastScanAt: latest?.scannedAt ?? null,
    eligibleCount: latest?.eligibleCount ?? 0,
    signalsFound: latest?.signalsFound ?? 0,
    lastError: lastSpotError
  };
}

export function startSpot1dScheduler(intervalMs = 30 * 60 * 1000): void {
  if (spotIntervalHandle || spotInitDelayHandle) return;
  // Wait 25s after boot so Scout warms 24h ticker cache first
  spotInitDelayHandle = setTimeout(() => {
    spotInitDelayHandle = null;
    triggerSpot1dScanNow(true).catch(() => {});
  }, 25_000);
  spotInitDelayHandle.unref();

  spotIntervalHandle = setInterval(() => {
    triggerSpot1dScanNow(true).catch(() => {});
  }, intervalMs);
  spotIntervalHandle.unref();
}

export function stopSpot1dScheduler(): void {
  if (spotInitDelayHandle) {
    clearTimeout(spotInitDelayHandle);
    spotInitDelayHandle = null;
  }
  if (spotIntervalHandle) {
    clearInterval(spotIntervalHandle);
    spotIntervalHandle = null;
  }
}
