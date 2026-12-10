import fs from "fs";
import path from "path";

// =============================================================================
// STAGE 8.0 — DUAL-MODE PERSISTENCE ENGINE (PostgreSQL via Prisma + Atomic JSON)
// - Automatically persists all live state to PostgreSQL when DATABASE_URL is set.
// - Falls back seamlessly to atomic local JSON files in ./data/ when DATABASE_URL
//   is absent (local development / automated E2E tests).
// =============================================================================

export interface PrismaLikeClient {
  $connect?: () => Promise<void>;
  $disconnect?: () => Promise<void>;
  appStateKV?: {
    findUnique: (args: { where: { key: string } }) => Promise<{ key: string; valueJson: unknown } | null>;
    upsert: (args: {
      where: { key: string };
      create: { key: string; valueJson: unknown };
      update: { valueJson: unknown };
    }) => Promise<unknown>;
  };
  trackedSignal?: {
    findMany: (args?: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>;
    upsert: (args: {
      where: { id: string };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => Promise<unknown>;
  };
  signal?: {
    create: (args: { data: Record<string, unknown> }) => Promise<unknown>;
  };
}

const DATA_DIR = path.join(process.cwd(), "data");
let prismaSingleton: PrismaLikeClient | null = null;
let prismaInitAttempted = false;
let dbHydrated = false;
let lastDbError: string | null = null;

export function hasPostgresDatabase(): boolean {
  const url = String(process.env.DATABASE_URL || "").trim();
  return (
    (url.startsWith("postgresql://") || url.startsWith("postgres://")) &&
    !url.includes("USER:PASSWORD@HOST")
  );
}

export function getOptionalPrismaClient(): PrismaLikeClient | null {
  if (!hasPostgresDatabase()) return null;
  if (!prismaInitAttempted) {
    prismaInitAttempted = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { PrismaClient } = require("@prisma/client") as {
        PrismaClient: new () => PrismaLikeClient;
      };
      prismaSingleton = new PrismaClient();
      lastDbError = null;
    } catch (err) {
      prismaSingleton = null;
      lastDbError = err instanceof Error ? err.message : "PrismaClient init failed";
    }
  }
  return prismaSingleton;
}

export function getPersistenceStatus() {
  const postgresConfigured = hasPostgresDatabase();
  const prismaReady = Boolean(getOptionalPrismaClient());
  return {
    mode: postgresConfigured && prismaReady ? ("POSTGRES_DUAL" as const) : ("ATOMIC_JSON" as const),
    postgresConfigured,
    prismaReady,
    hydratedFromDb: dbHydrated,
    lastDbError
  };
}

export function readJsonFileSafe<T>(filename: string): T | null {
  try {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function writeJsonAtomic(filename: string, payload: unknown): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const targetPath = path.join(DATA_DIR, filename);
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
    try {
      fs.renameSync(tmpPath, targetPath);
    } catch {
      // Windows rename fallback if file locked transiently
      fs.writeFileSync(targetPath, JSON.stringify(payload, null, 2), "utf-8");
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  } catch {
    // Non-fatal on read-only/ephemeral environments
  }
}

export function syncKvStateToDbNonBlocking(key: string, value: unknown): void {
  const prisma = getOptionalPrismaClient();
  if (!prisma?.appStateKV) return;
  try {
    prisma.appStateKV
      .upsert({
        where: { key },
        create: { key, valueJson: value },
        update: { valueJson: value }
      })
      .then(() => {
        lastDbError = null;
      })
      .catch((err: unknown) => {
        lastDbError = err instanceof Error ? err.message : "KV upsert failed";
      });
  } catch (err) {
    lastDbError = err instanceof Error ? err.message : "KV sync error";
  }
}

export async function loadKvStateFromDb<T>(key: string): Promise<T | null> {
  const prisma = getOptionalPrismaClient();
  if (!prisma?.appStateKV) return null;
  try {
    const row = await prisma.appStateKV.findUnique({ where: { key } });
    if (row && row.valueJson !== undefined && row.valueJson !== null) {
      lastDbError = null;
      return row.valueJson as T;
    }
  } catch (err) {
    lastDbError = err instanceof Error ? err.message : "KV load failed";
  }
  return null;
}

export function persistDualState(key: string, filename: string, value: unknown): void {
  writeJsonAtomic(filename, value);
  syncKvStateToDbNonBlocking(key, value);
}

export function upsertTrackedSignalNonBlocking(sig: {
  id: string;
  symbol: string;
  direction: "LONG" | "SHORT";
  tradeMode: string;
  strategyType?: string;
  stars?: number;
  entryPrice: number;
  tp1Price: number;
  tp2Price: number;
  tp3Price: number;
  stopLossPrice: number;
  initialStopLossPrice: number;
  tp1Hit: boolean;
  tp2Hit: boolean;
  tp3Hit: boolean;
  trailingStep2Active?: boolean;
  status: string;
  telegramMessageId: number | null;
  recipientMessageIds?: Record<string, number>;
  sentAt: string;
  closedAt: string | null;
  finalPnlPct: number | null;
  runnerPnlPct?: number | null;
  slPostMortemAi?: string | null;
}): void {
  const prisma = getOptionalPrismaClient();
  if (!prisma?.trackedSignal) return;

  const strategy =
    sig.strategyType === "MEAN_REV_TREND" ||
    sig.strategyType === "RALLY_REJECTION" ||
    sig.strategyType === "CLEAN_BREAKOUT" ||
    sig.strategyType === "SPOT_1D"
      ? sig.strategyType
      : "PULLBACK_RECLAIM";

  const data: Record<string, unknown> = {
    symbol: sig.symbol,
    direction: sig.direction === "SHORT" ? "SHORT" : "LONG",
    tradeMode: sig.tradeMode,
    strategyType: strategy,
    stars: typeof sig.stars === "number" ? sig.stars : 3,
    entryPrice: sig.entryPrice,
    tp1Price: sig.tp1Price,
    tp2Price: sig.tp2Price,
    tp3Price: sig.tp3Price,
    stopLossPrice: sig.stopLossPrice,
    initialStopLossPrice: sig.initialStopLossPrice,
    tp1Hit: Boolean(sig.tp1Hit),
    tp2Hit: Boolean(sig.tp2Hit),
    tp3Hit: Boolean(sig.tp3Hit),
    trailingStep2Active: Boolean(sig.trailingStep2Active),
    status: sig.status,
    telegramMessageId: sig.telegramMessageId,
    recipientMessagesJson: sig.recipientMessageIds ?? null,
    sentAt: new Date(sig.sentAt),
    closedAt: sig.closedAt ? new Date(sig.closedAt) : null,
    finalPnlPct: sig.finalPnlPct,
    runnerPnlPct: sig.runnerPnlPct ?? null,
    slPostMortemAi: sig.slPostMortemAi ?? null
  };

  try {
    prisma.trackedSignal
      .upsert({
        where: { id: sig.id },
        create: { id: sig.id, ...data },
        update: data
      })
      .then(() => {
        lastDbError = null;
      })
      .catch((err: unknown) => {
        lastDbError = err instanceof Error ? err.message : "TrackedSignal upsert failed";
      });
  } catch (err) {
    lastDbError = err instanceof Error ? err.message : "TrackedSignal sync error";
  }
}

type HydratorFn = () => Promise<void>;
const registeredHydrators: HydratorFn[] = [];

export function registerDbHydrator(fn: HydratorFn): void {
  registeredHydrators.push(fn);
}

export async function hydrateAllStateFromDb(): Promise<boolean> {
  if (!hasPostgresDatabase()) {
    dbHydrated = false;
    return false;
  }
  const prisma = getOptionalPrismaClient();
  if (!prisma) return false;
  try {
    if (prisma.$connect) await prisma.$connect();
    await Promise.all(registeredHydrators.map((fn) => fn().catch(() => {})));
    dbHydrated = true;
    lastDbError = null;
    console.log("[Persistence] Hydrated live state from PostgreSQL successfully.");
    return true;
  } catch (err) {
    lastDbError = err instanceof Error ? err.message : "DB hydration failed";
    console.warn("[Persistence] PostgreSQL hydration skipped (using JSON fallback):", lastDbError);
    return false;
  }
}

export async function disconnectPersistence(): Promise<void> {
  if (prismaSingleton?.$disconnect) {
    try {
      await prismaSingleton.$disconnect();
    } catch {
      // Ignore disconnect errors during shutdown
    }
  }
}
