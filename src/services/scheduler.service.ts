import { runScoutScan, ScoutScanSnapshot } from "../agents/scout.agent";
import {
  PipelineRunSnapshot,
  runFastMonitorCycle,
  runFiveAgentPipeline
} from "./pipeline.service";

// =============================================================================
// STAGE 8.0 — TWO-LOOP BROAD FUNNEL SCHEDULER
// 1. 60s Fast Monitor Loop: 1 ticker call + 1m high/low wicks for active signals,
//    demo portfolio, and price alerts (zero wasted 15m recalculation!).
// 2. 15m Candle-Close Broad Scan Loop (:00/:15/:30/:45 + boot): runs full
//    TOP 250-300 + 20 Wildcard inverted-pyramid scan once per closed 15m bar.
// =============================================================================

let latestSnapshot: ScoutScanSnapshot | null = null;
let latestPipeline: PipelineRunSnapshot | null = null;
let isScanning = false;
let totalScans = 0;
let totalPipelineRuns = 0;
let totalFastMonitors = 0;
let lastCandleSlotScanned = -1;
let lastError: string | null = null;
let intervalHandle: NodeJS.Timeout | null = null;

function get15mCandleSlot(nowMs = Date.now()): number {
  return Math.floor(nowMs / (15 * 60 * 1000));
}

export async function triggerScoutScanNow(): Promise<ScoutScanSnapshot> {
  if (isScanning && latestSnapshot) {
    return latestSnapshot;
  }
  isScanning = true;
  try {
    const snapshot = await runScoutScan();
    latestSnapshot = snapshot;
    totalScans++;
    lastError = null;
    console.log(
      `[Scout Agent] Broad Scan #${totalScans} done in ${snapshot.durationMs}ms | Scanned: ${snapshot.deepScannedCount} | 15m Setups: ${snapshot.prefilterPassedCount ?? 0} | Mirror: ${snapshot.activeMirror}`
    );
    return snapshot;
  } catch (err) {
    lastError = err instanceof Error ? err.message : "Unknown scan error";
    console.error("[Scout Agent] Scan failed:", lastError);
    throw err;
  } finally {
    isScanning = false;
  }
}

export async function triggerPipelineRunNow(): Promise<PipelineRunSnapshot> {
  if (isScanning && latestPipeline) {
    return latestPipeline;
  }
  isScanning = true;
  try {
    const { scoutSnapshot, pipelineSnapshot } = await runFiveAgentPipeline();
    latestSnapshot = scoutSnapshot;
    latestPipeline = pipelineSnapshot;
    lastCandleSlotScanned = get15mCandleSlot();
    totalScans++;
    totalPipelineRuns++;
    lastError = null;
    console.log(
      `[5-Agent Pipeline] Broad Run #${totalPipelineRuns} done in ${pipelineSnapshot.durationMs}ms | Scanned: ${scoutSnapshot.deepScannedCount} | Deep: ${pipelineSnapshot.deepAnalyzedCount ?? 0} | Approved: ${pipelineSnapshot.approvedCount} | Mirror: ${scoutSnapshot.activeMirror}`
    );
    return pipelineSnapshot;
  } catch (err) {
    lastError = err instanceof Error ? err.message : "Unknown pipeline error";
    console.error("[5-Agent Pipeline] Run failed:", lastError);
    throw err;
  } finally {
    isScanning = false;
  }
}

async function runScheduledTick(): Promise<void> {
  if (isScanning) return;
  const currentSlot = get15mCandleSlot();
  const secIntoBar = Math.floor((Date.now() % (15 * 60 * 1000)) / 1000);

  // Trigger full TOP 250-300 broad scan once per closed 15m candle (after 5s close buffer)
  if (currentSlot !== lastCandleSlotScanned && secIntoBar >= 5) {
    await triggerPipelineRunNow();
    return;
  }

  // Otherwise run ultra-lightweight 60s monitor (TP/SL 1m wicks + demo + alerts)
  isScanning = true;
  try {
    await runFastMonitorCycle();
    totalFastMonitors++;
    lastError = null;
  } catch (err) {
    lastError = err instanceof Error ? err.message : "Fast monitor error";
    console.error("[Fast Monitor] Tick failed:", lastError);
  } finally {
    isScanning = false;
  }
}

export function getLatestScoutSnapshot(): ScoutScanSnapshot | null {
  return latestSnapshot;
}

export function getLatestPipelineSnapshot(): PipelineRunSnapshot | null {
  return latestPipeline;
}

export function getSchedulerStats() {
  return {
    isScanning,
    totalScans,
    totalPipelineRuns,
    totalFastMonitors,
    lastScanAt: latestSnapshot?.scannedAt ?? null,
    lastPipelineRunAt: latestPipeline?.runAt ?? null,
    lastApprovedCount: latestPipeline?.approvedCount ?? 0,
    lastDeepScannedCount: latestSnapshot?.deepScannedCount ?? 0,
    activeMirror: latestSnapshot?.activeMirror ?? null,
    lastError
  };
}

export function startScoutScheduler(intervalMs = 60_000): void {
  if (intervalHandle) return;
  // Fire initial full TOP 250-300 5-agent pipeline cycle in background on boot
  triggerPipelineRunNow().catch(() => {});
  intervalHandle = setInterval(() => {
    runScheduledTick().catch(() => {});
  }, intervalMs);
  intervalHandle.unref();
}

export function stopScoutScheduler(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}
