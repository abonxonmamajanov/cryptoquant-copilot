import {
  getLatestMa200RetestSnapshot,
  isMa200RetestEnabled,
  Ma200RetestScanSnapshot,
  runMa200RetestScan
} from "./ma200Retest.service";

// =============================================================================
// STAGE 9.2 — ISOLATED 30-MINUTE 4H MA200/EMA200 RETEST SWING SCHEDULER
// Runs independently from 15m Dual Precision, 1D Spot Pro, and RWA schedulers.
// =============================================================================

let ma200IntervalHandle: NodeJS.Timeout | null = null;
let ma200InitDelayHandle: NodeJS.Timeout | null = null;
let isMa200Scanning = false;
let totalMa200Scans = 0;
let lastMa200Error: string | null = null;

export async function triggerMa200RetestScanNow(
  autoDispatch = true
): Promise<Ma200RetestScanSnapshot> {
  if (isMa200Scanning) {
    const cached = getLatestMa200RetestSnapshot();
    if (cached) return cached;
  }
  isMa200Scanning = true;
  try {
    const snap = await runMa200RetestScan(undefined, autoDispatch);
    totalMa200Scans++;
    lastMa200Error = null;
    console.log(
      `[MA200 4H] Scan #${totalMa200Scans} done in ${snap.durationMs}ms | Regime: ${snap.dual1dRegime} | Eligible: ${snap.eligibleCount} | Signals: ${snap.signalsFound} | Dispatched: ${snap.dispatchedCount}`
    );
    return snap;
  } catch (err) {
    lastMa200Error = err instanceof Error ? err.message : "Unknown MA200 4H error";
    console.error("[MA200 4H] Scan failed:", lastMa200Error);
    throw err;
  } finally {
    isMa200Scanning = false;
  }
}

export function getMa200SchedulerStats() {
  const latest = getLatestMa200RetestSnapshot();
  return {
    enabled: isMa200RetestEnabled(),
    isScanning: isMa200Scanning,
    totalScans: totalMa200Scans,
    lastScanAt: latest?.scannedAt ?? null,
    dual1dRegime: latest?.dual1dRegime ?? "MIXED",
    eligibleCount: latest?.eligibleCount ?? 0,
    signalsFound: latest?.signalsFound ?? 0,
    lastError: lastMa200Error
  };
}

export function startMa200RetestScheduler(intervalMs = 30 * 60 * 1000): void {
  if (ma200IntervalHandle || ma200InitDelayHandle) return;
  // Wait 45s after boot so Scout (5s) and Spot 1D (25s) warm ticker/global caches first
  ma200InitDelayHandle = setTimeout(() => {
    ma200InitDelayHandle = null;
    triggerMa200RetestScanNow(true).catch(() => {});
  }, 45_000);
  ma200InitDelayHandle.unref();

  ma200IntervalHandle = setInterval(() => {
    triggerMa200RetestScanNow(true).catch(() => {});
  }, intervalMs);
  ma200IntervalHandle.unref();
}

export function stopMa200RetestScheduler(): void {
  if (ma200InitDelayHandle) {
    clearTimeout(ma200InitDelayHandle);
    ma200InitDelayHandle = null;
  }
  if (ma200IntervalHandle) {
    clearInterval(ma200IntervalHandle);
    ma200IntervalHandle = null;
  }
}
