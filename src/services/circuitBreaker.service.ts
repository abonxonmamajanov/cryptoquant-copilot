import fs from "fs";
import path from "path";
import { getCircuitBreakerStatus as getRollingSlCircuitBreakerStatus } from "./cooldown.service";
import { loadKvStateFromDb, persistDualState, registerDbHydrator } from "./persistence.service";

export type CircuitBreakerOutcome = "WIN" | "BE" | "SL";

export interface WallStreetCircuitBreakerStatus {
  active: boolean;
  consecutiveLosses: number;
  threshold: number;
  remainingMin: number;
  pausedUntil: string | null;
  reasonUz: string | null;
}

export interface RecordOutcomeResult {
  triggeredNow: boolean;
  reasonUz: string | null;
  status: WallStreetCircuitBreakerStatus;
}

interface PersistedCircuitBreakerState {
  consecutiveLosses: number;
  pausedUntilMs: number;
  totalTriggers: number;
  updatedAt: string;
}

const DATA_DIR = path.join(process.cwd(), "data");
const CB_FILE = path.join(DATA_DIR, "circuit_breaker.json");
const CONSECUTIVE_SL_THRESHOLD = 3;
const PAUSE_DURATION_MS = 4 * 60 * 60 * 1000; // 4 hours pause
const TRIGGER_REASON_UZ =
  "🛡️ WALL STREET CIRCUIT BREAKER: Ketma-ket 3 ta SL urildi — bozor tinchiguncha 4 soat yangi signallar pauza qilindi.";

function createDefaultState(): PersistedCircuitBreakerState {
  return {
    consecutiveLosses: 0,
    pausedUntilMs: 0,
    totalTriggers: 0,
    updatedAt: new Date().toISOString()
  };
}

let state: PersistedCircuitBreakerState = loadState();

function loadState(): PersistedCircuitBreakerState {
  try {
    if (fs.existsSync(CB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CB_FILE, "utf-8")) as Partial<PersistedCircuitBreakerState>;
      return {
        consecutiveLosses:
          typeof parsed.consecutiveLosses === "number" && Number.isFinite(parsed.consecutiveLosses)
            ? Math.max(0, Math.floor(parsed.consecutiveLosses))
            : 0,
        pausedUntilMs:
          typeof parsed.pausedUntilMs === "number" && Number.isFinite(parsed.pausedUntilMs)
            ? parsed.pausedUntilMs
            : 0,
        totalTriggers:
          typeof parsed.totalTriggers === "number" && Number.isFinite(parsed.totalTriggers)
            ? parsed.totalTriggers
            : 0,
        updatedAt: String(parsed.updatedAt ?? new Date().toISOString())
      };
    }
  } catch {
    // Fallback to clean state
  }
  return createDefaultState();
}

function saveState(): void {
  state.updatedAt = new Date().toISOString();
  persistDualState("circuit_breaker", "circuit_breaker.json", state);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Partial<PersistedCircuitBreakerState>>("circuit_breaker");
  if (remote && typeof remote === "object") {
    state = {
      consecutiveLosses:
        typeof remote.consecutiveLosses === "number" && Number.isFinite(remote.consecutiveLosses)
          ? Math.max(0, Math.floor(remote.consecutiveLosses))
          : 0,
      pausedUntilMs:
        typeof remote.pausedUntilMs === "number" && Number.isFinite(remote.pausedUntilMs)
          ? remote.pausedUntilMs
          : 0,
      totalTriggers:
        typeof remote.totalTriggers === "number" && Number.isFinite(remote.totalTriggers)
          ? remote.totalTriggers
          : 0,
      updatedAt: String(remote.updatedAt ?? new Date().toISOString())
    };
  }
});

export interface UnifiedCircuitBreakerStatus {
  active: boolean;
  source: "CONSECUTIVE_SL" | "ROLLING_2H_SL" | "BOTH" | "NONE";
  consecutiveLosses: number;
  rolling2hSlCount: number;
  remainingMin: number;
  pausedUntil: string | null;
  reasonUz: string | null;
}

export function getUnifiedCircuitBreakerStatus(now = Date.now()): UnifiedCircuitBreakerStatus {
  const ws = getCircuitBreakerStatus(now);
  const rolling = getRollingSlCircuitBreakerStatus(now);
  const active = ws.active || rolling.active;
  const source: UnifiedCircuitBreakerStatus["source"] =
    ws.active && rolling.active
      ? "BOTH"
      : ws.active
        ? "CONSECUTIVE_SL"
        : rolling.active
          ? "ROLLING_2H_SL"
          : "NONE";
  const rollingMin = rolling.active ? Math.ceil(rolling.remainingSec / 60) : 0;
  const remainingMin = Math.max(ws.remainingMin, rollingMin);
  const pausedUntil =
    ws.pausedUntil && rolling.pausedUntil
      ? new Date(ws.pausedUntil).getTime() >= new Date(rolling.pausedUntil).getTime()
        ? ws.pausedUntil
        : rolling.pausedUntil
      : ws.pausedUntil || rolling.pausedUntil || null;
  const reasonUz = ws.reasonUz || rolling.reason || null;

  return {
    active,
    source,
    consecutiveLosses: ws.consecutiveLosses,
    rolling2hSlCount: rolling.recentSlCount,
    remainingMin,
    pausedUntil,
    reasonUz
  };
}

export function getCircuitBreakerStatus(now = Date.now()): WallStreetCircuitBreakerStatus {
  // Automatically reset once the 4-hour cooldown expires
  if (state.pausedUntilMs > 0 && state.pausedUntilMs <= now) {
    state.pausedUntilMs = 0;
    state.consecutiveLosses = 0;
    saveState();
  }

  const active = state.pausedUntilMs > now;
  const remainingMin = active ? Math.max(1, Math.ceil((state.pausedUntilMs - now) / 60_000)) : 0;

  return {
    active,
    consecutiveLosses: state.consecutiveLosses,
    threshold: CONSECUTIVE_SL_THRESHOLD,
    remainingMin,
    pausedUntil: active ? new Date(state.pausedUntilMs).toISOString() : null,
    reasonUz: active
      ? `🛡️ WALL STREET CIRCUIT BREAKER FAOL: Ketma-ket ${state.consecutiveLosses} ta SL — ${remainingMin} daqiqa pauza.`
      : null
  };
}

export function recordSignalOutcome(
  outcome: CircuitBreakerOutcome,
  now = Date.now()
): RecordOutcomeResult {
  // Refresh expiry check before applying new outcome
  if (state.pausedUntilMs > 0 && state.pausedUntilMs <= now) {
    state.pausedUntilMs = 0;
    state.consecutiveLosses = 0;
  }

  if (outcome === "WIN") {
    state.consecutiveLosses = 0;
    state.pausedUntilMs = 0;
    saveState();
    return {
      triggeredNow: false,
      reasonUz: null,
      status: getCircuitBreakerStatus(now)
    };
  }

  if (outcome === "BE") {
    // Breakeven is risk-free (not a loss, does not break or worsen pause)
    saveState();
    return {
      triggeredNow: false,
      reasonUz: null,
      status: getCircuitBreakerStatus(now)
    };
  }

  // outcome === "SL"
  state.consecutiveLosses += 1;
  let triggeredNow = false;
  let reasonUz: string | null = null;

  if (state.consecutiveLosses >= CONSECUTIVE_SL_THRESHOLD) {
    const wasActive = state.pausedUntilMs > now;
    state.pausedUntilMs = now + PAUSE_DURATION_MS;
    if (!wasActive) {
      state.totalTriggers += 1;
      triggeredNow = true;
      reasonUz = TRIGGER_REASON_UZ;
    }
  }

  saveState();
  return {
    triggeredNow,
    reasonUz,
    status: getCircuitBreakerStatus(now)
  };
}

export function resetCircuitBreakerForTest(): void {
  state = createDefaultState();
  saveState();
}
