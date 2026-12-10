import axios from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";

// =============================================================================
// STAGE 8.0 / 9.0 — AUTOMATIC HIGH-IMPACT USD MACRO NEWS SHIELD & CALENDAR
// Fetches weekly economic calendar (ForexFactory public JSON, cached 6h) and:
// 1. Automatically activates the trading shield ±30 minutes around major USD events
//    (FOMC / Fed Rate / Powell, CPI, Core PCE, NFP, PPI, GDP, Unemployment).
// 2. Exposes structured event clusters (grouping simultaneous releases like
//    Core CPI + CPI m/m + CPI y/y or Federal Funds Rate + FOMC Statement) for
//    Stage 9.0 Proactive 3-Stage Macro News Briefings (08:30 UZT, T-60m, T+15m).
// =============================================================================

export type MacroEventCategory =
  | "FOMC"
  | "CPI"
  | "PCE"
  | "NFP"
  | "PPI"
  | "GDP"
  | "UNEMPLOYMENT"
  | "MACRO";

export interface MacroNewsEvent {
  title: string;
  country: string;
  impact: string;
  dateIso: string;
  timestampMs: number;
  forecast?: string;
  previous?: string;
}

export interface MacroEventCluster {
  clusterId: string;
  category: MacroEventCategory;
  headlineUz: string;
  primaryTitle: string;
  timestampMs: number;
  dateIso: string;
  uztTimeLabel: string;
  uztDateKey: string;
  events: MacroNewsEvent[];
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
const UZT_OFFSET_MS = 5 * 60 * 60 * 1000;

// Stage 9.0 Focused Major Market-Moving US Macro Releases
const CRITICAL_USD_KEYWORDS = [
  "fomc",
  "federal funds rate",
  "fed chair",
  "powell",
  "cpi",
  "core pce",
  "pce price",
  "non-farm",
  "nonfarm",
  "nfp",
  "ppi",
  "gdp",
  "unemployment rate",
  "unemployment claims",
  "initial jobless",
  "jobless claims"
];

let manualOverride: NewsShieldStatus | null = null;
let calendarEvents: MacroNewsEvent[] = [];
let lastCalendarFetchMs = 0;
let lastCalendarOk = false;
let calendarRefreshTimer: NodeJS.Timeout | null = null;

export function classifyMacroCategory(title: string): MacroEventCategory {
  const t = title.toLowerCase();
  if (
    t.includes("fomc") ||
    t.includes("federal funds") ||
    t.includes("powell") ||
    t.includes("fed chair")
  ) {
    return "FOMC";
  }
  if (t.includes("cpi")) return "CPI";
  if (t.includes("pce")) return "PCE";
  if (t.includes("non-farm") || t.includes("nonfarm") || t.includes("nfp")) return "NFP";
  if (t.includes("ppi")) return "PPI";
  if (t.includes("gdp")) return "GDP";
  if (t.includes("unemployment") || t.includes("jobless")) return "UNEMPLOYMENT";
  return "MACRO";
}

export function getCategoryHeadlineUz(category: MacroEventCategory, primaryTitle: string): string {
  switch (category) {
    case "FOMC":
      return "AQSh Federal Rezerv (FOMC / Foiz Stavkasi)";
    case "CPI":
      return "AQSh CPI Inflatsiya Hisoboti";
    case "PCE":
      return "AQSh Core PCE Inflatsiya (Fed sevimli ko'rsatkichi)";
    case "NFP":
      return "AQSh NFP (Yangi Ish O'rinlari Hisoboti)";
    case "PPI":
      return "AQSh PPI (Ishlab Chiqaruvchilar Inflatsiyasi)";
    case "GDP":
      return "AQSh YaIM (GDP) O'sish Hisoboti";
    case "UNEMPLOYMENT":
      return "AQSh Ishsizlik Ma'lumotlari";
    default:
      return `AQSh Makro Yangilik (${primaryTitle})`;
  }
}

export function formatUztDateTime(tsMs: number): { dateKey: string; timeLabel: string; fullLabel: string } {
  const uzt = new Date(tsMs + UZT_OFFSET_MS);
  const yyyy = uzt.getUTCFullYear();
  const mm = String(uzt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(uzt.getUTCDate()).padStart(2, "0");
  const hh = String(uzt.getUTCHours()).padStart(2, "0");
  const mi = String(uzt.getUTCMinutes()).padStart(2, "0");
  return {
    dateKey: `${yyyy}-${mm}-${dd}`,
    timeLabel: `${hh}:${mi} UZT`,
    fullLabel: `${dd}.${mm} ${hh}:${mi} UZT`
  };
}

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
          "User-Agent": "CryptoQuant-Copilot/0.9"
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
          forecast: item.forecast ? String(item.forecast).trim() : undefined,
          previous: item.previous ? String(item.previous).trim() : undefined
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

export function getAllCriticalMacroEvents(): MacroNewsEvent[] {
  return [...calendarEvents];
}

export function getTodayCriticalMacroEvents(now = Date.now()): MacroNewsEvent[] {
  const todayKey = formatUztDateTime(now).dateKey;
  return calendarEvents.filter((ev) => formatUztDateTime(ev.timestampMs).dateKey === todayKey);
}

/**
 * Groups simultaneous ForexFactory releases within ±15 min (e.g., Core CPI + CPI m/m + CPI y/y,
 * or Federal Funds Rate + FOMC Statement + Projections) into clean single clusters so the user
 * receives ONE executive briefing instead of 4 duplicate alerts.
 */
export function groupMacroEventsIntoClusters(events: MacroNewsEvent[]): MacroEventCluster[] {
  if (events.length === 0) return [];
  const sorted = [...events].sort((a, b) => a.timestampMs - b.timestampMs);
  const clusters: MacroEventCluster[] = [];
  const CLUSTER_GAP_MS = 15 * 60 * 1000;

  let currentGroup: MacroNewsEvent[] = [sorted[0]];
  const flushGroup = (group: MacroNewsEvent[]) => {
    const anchorTs = group[0].timestampMs;
    const priorityOrder: MacroEventCategory[] = [
      "FOMC",
      "CPI",
      "PCE",
      "NFP",
      "PPI",
      "GDP",
      "UNEMPLOYMENT",
      "MACRO"
    ];
    let bestCat: MacroEventCategory = "MACRO";
    let bestRank = priorityOrder.length;
    let primaryTitle = group[0].title;
    for (const ev of group) {
      const cat = classifyMacroCategory(ev.title);
      const rank = priorityOrder.indexOf(cat);
      if (rank >= 0 && rank < bestRank) {
        bestRank = rank;
        bestCat = cat;
        primaryTitle = ev.title;
      }
    }
    const uzt = formatUztDateTime(anchorTs);
    const slotKey = Math.floor(anchorTs / (15 * 60 * 1000));
    clusters.push({
      clusterId: `${bestCat}_${slotKey}`,
      category: bestCat,
      headlineUz: getCategoryHeadlineUz(bestCat, primaryTitle),
      primaryTitle,
      timestampMs: anchorTs,
      dateIso: new Date(anchorTs).toISOString(),
      uztTimeLabel: uzt.fullLabel,
      uztDateKey: uzt.dateKey,
      events: group
    });
  };

  for (let i = 1; i < sorted.length; i++) {
    const ev = sorted[i];
    if (ev.timestampMs - currentGroup[0].timestampMs <= CLUSTER_GAP_MS) {
      currentGroup.push(ev);
    } else {
      flushGroup(currentGroup);
      currentGroup = [ev];
    }
  }
  flushGroup(currentGroup);
  return clusters;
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
  const upcoming = getUpcomingHighImpactNews(now, 8);
  const clusters = groupMacroEventsIntoClusters(upcoming);
  const lines = [
    `🗞️ *USD MACRO NEWS SHIELD & PROAKTIV BRIFING*`,
    `• *Savdo himoyasi:* ${shield.active ? `🚨 FAOL — ${shield.reason}` : "✅ SOKIN (Yangi signallarga ruxsat)"}`,
    `• *Avto-xabarlar:* ☀️ 08:30 UZT reja • ⏳ 1 soat oldin ssenariy • ⚡ 15 daq keyin fakt + BTC/Oltin/DXY reaksiya`,
    ``
  ];

  if (clusters.length === 0) {
    lines.push(`• _Haftaning qolgan qismida katta AQSh (FOMC/CPI/NFP/PPI/PCE/GDP) voqealari topilmadi._`);
  } else {
    lines.push(`📅 *Yaqinlashayotgan asosiy AQSh voqealari (±30 daq himoya):*`);
    for (const cl of clusters.slice(0, 5)) {
      const subDetails = cl.events
        .slice(0, 3)
        .map((e) => {
          const fc = e.forecast ? `kutilma: ${e.forecast}` : "";
          const pr = e.previous ? `oldingi: ${e.previous}` : "";
          const meta = [fc, pr].filter(Boolean).join(", ");
          return meta ? `${e.title} (${meta})` : e.title;
        })
        .join(" • ");
      lines.push(`• \`${cl.uztTimeLabel}\` — *${cl.headlineUz}*`);
      lines.push(`  _${subDetails}_`);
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
