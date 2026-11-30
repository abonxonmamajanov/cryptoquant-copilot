import axios from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";

// =============================================================================
// STAGE 8.0 — AUTOMATIC HIGH-IMPACT USD MACRO NEWS SHIELD
// Fetches weekly economic calendar (ForexFactory public JSON, cached 6h) and
// automatically activates the shield ±30 minutes around major USD events
// (CPI, FOMC, Fed Rate, NFP, PPI, Core PCE, GDP, Powell).
// =============================================================================

export interface MacroNewsEvent {
  title: string;
  country: string;
  impact: string;
  dateIso: string;
  timestampMs: number;
  forecast?: string;
  previous?: string;
}

export interface NewsShieldStatus {
  active: boolean;
  eventTitle: string | null;
  reason: string | null;
  checkedAt: string;
  source?: "MANUAL_OVERRIDE" | "ENV_FLAG" | "AUTO_CALENDAR" | "NONE";
  nextEvent?: MacroNewsEvent | null;
  upcomingCount?: number;
}

const CALENDAR_FEED_URLS = [
  "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
];
const SHIELD_WINDOW_BEFORE_MS = 30 * 60 * 1000; // 30 minutes before release
const SHIELD_WINDOW_AFTER_MS = 30 * 60 * 1000;  // 30 minutes after release
const CALENDAR_TTL_MS = 6 * 60 * 60 * 1000;     // 6 hours
const ERROR_RETRY_MS = 20 * 60 * 1000;          // 20 minutes on fetch error

const CRITICAL_USD_KEYWORDS = [
  "cpi",
  "fomc",
  "federal funds rate",
  "non-farm",
  "nonfarm",
  "nfp",
  "ppi",
  "core pce",
  "pce price",
  "gdp",
  "unemployment rate",
  "powell",
  "fed chair",
  "retail sales",
  "ism manufacturing",
  "ism services"
];

let manualOverride: NewsShieldStatus | null = null;
let calendarEvents: MacroNewsEvent[] = [];
let lastCalendarFetchMs = 0;
let lastCalendarOk = false;
let calendarRefreshTimer: NodeJS.Timeout | null = null;

function isCriticalUsdHighImpactEvent(raw: {
  title?: string;
  country?: string;
  impact?: string;
}): boolean {
  const country = String(raw.country || "").toUpperCase().trim();
  const impact = String(raw.impact || "").toLowerCase().trim();
  if (country !== "USD" || impact !== "high") return false;
  const titleLower = String(raw.title || "").toLowerCase();
  return CRITICAL_USD_KEYWORDS.some((kw) => titleLower.includes(kw));
}

export async function refreshMacroNewsCalendar(force = false): Promise<MacroNewsEvent[]> {
  const now = Date.now();
  const ttl = lastCalendarOk ? CALENDAR_TTL_MS : ERROR_RETRY_MS;
  if (!force && lastCalendarFetchMs > 0 && now - lastCalendarFetchMs < ttl) {
    return calendarEvents;
  }

  for (const url of CALENDAR_FEED_URLS) {
    try {
      const res = await axios.get<
        Array<{
          title?: string;
          country?: string;
          date?: string;
          impact?: string;
          forecast?: string;
          previous?: string;
        }>
      >(url, {
        timeout: 8000,
        httpsAgent: resilientHttpsAgent,
        headers: {
          Accept: "application/json",
          "User-Agent": "CryptoQuant-Copilot/0.8"
        }
      });

      const list = Array.isArray(res.data) ? res.data : [];
      const parsed: MacroNewsEvent[] = [];
      for (const item of list) {
        if (!isCriticalUsdHighImpactEvent(item)) continue;
        const ts = Date.parse(String(item.date || ""));
        if (!Number.isFinite(ts)) continue;
        parsed.push({
          title: String(item.title || "USD High-Impact News").trim(),
          country: "USD",
          impact: "High",
          dateIso: new Date(ts).toISOString(),
          timestampMs: ts,
          forecast: item.forecast ? String(item.forecast) : undefined,
          previous: item.previous ? String(item.previous) : undefined
        });
      }

      parsed.sort((a, b) => a.timestampMs - b.timestampMs);
      calendarEvents = parsed;
      lastCalendarFetchMs = now;
      lastCalendarOk = true;
      return calendarEvents;
    } catch {
      // Try next feed or degrade cleanly
    }
  }

  lastCalendarFetchMs = now;
  lastCalendarOk = false;
  return calendarEvents;
}

export function startMacroNewsCalendarScheduler(): void {
  if (calendarRefreshTimer) return;
  refreshMacroNewsCalendar().catch(() => {});
  calendarRefreshTimer = setInterval(() => {
    refreshMacroNewsCalendar().catch(() => {});
  }, CALENDAR_TTL_MS);
  calendarRefreshTimer.unref();
}

export function stopMacroNewsCalendarScheduler(): void {
  if (calendarRefreshTimer) {
    clearInterval(calendarRefreshTimer);
    calendarRefreshTimer = null;
  }
}

export function getUpcomingHighImpactNews(now = Date.now(), limit = 8): MacroNewsEvent[] {
  return calendarEvents
    .filter((ev) => ev.timestampMs + SHIELD_WINDOW_AFTER_MS >= now)
    .slice(0, limit);
}

export function getActiveNewsShield(now = Date.now()): NewsShieldStatus {
  const checkedAt = new Date(now).toISOString();
  const upcoming = getUpcomingHighImpactNews(now, 8);
  const nextEvent = upcoming[0] ?? null;

  if (manualOverride) {
    return {
      ...manualOverride,
      source: "MANUAL_OVERRIDE",
      nextEvent,
      upcomingCount: upcoming.length
    };
  }

  const envActive = String(process.env.MACRO_NEWS_SHIELD_ACTIVE || "").toLowerCase() === "true";
  if (envActive) {
    const title = process.env.MACRO_NEWS_EVENT_TITLE || "High-Impact USD Macro News";
    return {
      active: true,
      eventTitle: title,
      reason: `USD Macro News Shield faol (${title})`,
      checkedAt,
      source: "ENV_FLAG",
      nextEvent,
      upcomingCount: upcoming.length
    };
  }

  // Automatic ±30m high-impact USD calendar protection
  for (const ev of calendarEvents) {
    const diffMs = ev.timestampMs - now;
    if (diffMs <= SHIELD_WINDOW_BEFORE_MS && diffMs >= -SHIELD_WINDOW_AFTER_MS) {
      const minStr =
        diffMs >= 0
          ? `${Math.max(1, Math.ceil(diffMs / 60_000))} daq qoldi`
          : `${Math.max(1, Math.floor(-diffMs / 60_000))} daq avval chiqdi`;
      return {
        active: true,
        eventTitle: ev.title,
        reason: `Avto USD Macro News Shield faol: ${ev.title} (${minStr} — ±30 daq himoya)`,
        checkedAt,
        source: "AUTO_CALENDAR",
        nextEvent: ev,
        upcomingCount: upcoming.length
      };
    }
  }

  return {
    active: false,
    eventTitle: null,
    reason: null,
    checkedAt,
    source: "NONE",
    nextEvent,
    upcomingCount: upcoming.length
  };
}

export function formatUpcomingNewsTelegramText(now = Date.now()): string {
  const shield = getActiveNewsShield(now);
  const upcoming = getUpcomingHighImpactNews(now, 6);
  const lines = [
    `🗞️ *USD MACRO NEWS SHIELD (CPI / FOMC / NFP)*`,
    `• *Holat:* ${shield.active ? `🚨 FAOL — ${shield.reason}` : "✅ SOKIN (Yangi signallarga ruxsat)"}`,
    ``
  ];

  if (upcoming.length === 0) {
    lines.push(`• _Yaqin kunlarda yuqori ta'sirli USD makro voqealar topilmadi._`);
  } else {
    lines.push(`📅 *Yaqinlashayotgan muhim USD voqealar (±30 daq avto-himoya):*`);
    for (const ev of upcoming) {
      const uzt = new Date(ev.timestampMs + 5 * 60 * 60 * 1000);
      const dd = String(uzt.getUTCDate()).padStart(2, "0");
      const mm = String(uzt.getUTCMonth() + 1).padStart(2, "0");
      const hh = String(uzt.getUTCHours()).padStart(2, "0");
      const mi = String(uzt.getUTCMinutes()).padStart(2, "0");
      const fc = ev.forecast ? ` | Prognoz: ${ev.forecast}` : "";
      lines.push(`• \`${dd}.${mm} ${hh}:${mi} UZT\` — *${ev.title}*${fc}`);
    }
  }
  return lines.join("\n");
}

export function setNewsShieldOverrideForTest(status: NewsShieldStatus | null): void {
  manualOverride = status;
}

export function setCalendarEventsForTest(events: MacroNewsEvent[]): void {
  calendarEvents = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
  lastCalendarFetchMs = Date.now();
  lastCalendarOk = true;
}
