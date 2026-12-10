import axios from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";

// =============================================================================
// STAGE 8.0 / 9.0 — AUTOMATIC HIGH-IMPACT USD MACRO NEWS SHIELD & CALENDAR
// Dual-source economic calendar:
//   1. Primary: TradingView Economic Calendar API (past 4d + next 14d, cloud-IP
//      friendly, returns EXACT structured `actual`, `forecast`, `previous`!)
//   2. Backup / Merge: ForexFactory weekly JSON (adds FOMC Press Conference etc.)
// Exposes:
//   - Automatic trading shield ±30 minutes around major USD macro events
//   - Clean clustered events for Stage 9.0 Proactive 3-Stage Macro Briefings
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
  actual?: string;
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

const FOREX_FACTORY_URLS = [
  "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
];
const TRADINGVIEW_CALENDAR_BASE = "https://economic-calendar.tradingview.com/events";
const SHIELD_WINDOW_BEFORE_MS = 30 * 60 * 1000; // 30 minutes before release
const SHIELD_WINDOW_AFTER_MS = 30 * 60 * 1000;  // 30 minutes after release
const CALENDAR_TTL_MS = 30 * 60 * 1000;         // 30 minutes (fresh actuals + upcoming 14d)
const ERROR_RETRY_MS = 5 * 60 * 1000;           // 5 minutes on fetch error
const UZT_OFFSET_MS = 5 * 60 * 60 * 1000;

// Stage 9.0 Focused Major Market-Moving US Macro Releases
const CRITICAL_USD_KEYWORDS = [
  "fomc",
  "federal funds rate",
  "fed chair",
  "powell",
  "cpi",
  "core inflation rate",
  "inflation rate mom",
  "inflation rate yoy",
  "core pce",
  "pce price",
  "non-farm",
  "non farm payroll",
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
let lastCalendarSource: "TRADINGVIEW" | "FOREXFACTORY" | "DUAL" | "NONE" = "NONE";
let lastCalendarError: string | null = null;
let calendarRefreshTimer: NodeJS.Timeout | null = null;

export function classifyMacroCategory(title: string): MacroEventCategory {
  const t = title.toLowerCase();
  if (
    t.includes("fomc") ||
    t.includes("federal funds") ||
    t.includes("interest rate") ||
    t.includes("powell") ||
    t.includes("fed chair")
  ) {
    return "FOMC";
  }
  if (t.includes("cpi") || t.includes("inflation rate")) return "CPI";
  if (t.includes("pce")) return "PCE";
  if (t.includes("non-farm") || t.includes("non farm") || t.includes("nonfarm") || t.includes("nfp")) {
    return "NFP";
  }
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

interface TradingViewCalRaw {
  title?: string;
  indicator?: string;
  date?: string;
  importance?: number;
  actual?: number | null;
  forecast?: number | null;
  previous?: number | null;
  unit?: string | null;
  scale?: string | null;
}

function formatTvValue(
  val: number | null | undefined,
  unit?: string | null,
  scale?: string | null
): string | undefined {
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined;
  const numStr = Number.isInteger(val) ? String(val) : String(Number(val.toFixed(2)));
  const u = (unit || "").trim();
  const s = (scale || "").trim();
  if (u === "%") return `${numStr}%`;
  if (s) return `${numStr}${s}`;
  if (u) return `${numStr}${u}`;
  return numStr;
}

function mapTradingViewEventToCritical(raw: TradingViewCalRaw): MacroNewsEvent | null {
  if (raw.importance !== 1) return null;
  const title = String(raw.title || "").trim();
  const indicator = String(raw.indicator || "").trim();
  const combined = `${title} ${indicator}`.toLowerCase();
  const ts = Date.parse(String(raw.date || ""));
  if (!Number.isFinite(ts)) return null;

  // Exclude regional Fed surveys or secondary balance sheet noise
  if (
    combined.includes("dallas fed") ||
    combined.includes("philly fed") ||
    combined.includes("philadelphia fed") ||
    combined.includes("kansas fed") ||
    combined.includes("richmond fed") ||
    combined.includes("chicago fed") ||
    combined.includes("ny fed") ||
    combined.includes("cleveland fed") ||
    combined.includes("balance sheet")
  ) {
    return null;
  }

  let displayTitle: string | null = null;
  if (combined.includes("fomc") || combined.includes("fed funds") || title.toLowerCase() === "interest rate") {
    displayTitle = "Federal Funds Rate (FOMC)";
  } else if (combined.includes("powell") || combined.includes("fed chair")) {
    displayTitle = title || "Fed Chair Powell Speech";
  } else if (title.toLowerCase() === "core inflation rate mom" || combined.includes("core cpi mm")) {
    displayTitle = "Core CPI m/m";
  } else if (title.toLowerCase() === "core inflation rate yoy" || combined.includes("core cpi yy")) {
    displayTitle = "Core CPI y/y";
  } else if (title.toLowerCase() === "inflation rate mom" || combined.includes("cpi mm, sa")) {
    displayTitle = "CPI m/m";
  } else if (title.toLowerCase() === "inflation rate yoy" || combined.includes("cpi yy, nsa")) {
    displayTitle = "CPI y/y";
  } else if (combined.includes("core pce price index mom") || combined.includes("core pce price index mm")) {
    displayTitle = "Core PCE Price Index m/m";
  } else if (combined.includes("core pce price index yoy") || combined.includes("core pce price index yy")) {
    displayTitle = "Core PCE Price Index y/y";
  } else if (combined.includes("non farm payrolls") || combined.includes("non-farm payrolls")) {
    displayTitle = "Non-Farm Payrolls (NFP)";
  } else if (title.toLowerCase() === "unemployment rate") {
    displayTitle = "Unemployment Rate";
  } else if (title.toLowerCase() === "ppi mom" || combined.includes("ppi final demand mm")) {
    displayTitle = "PPI m/m";
  } else if (title.toLowerCase() === "core ppi mom") {
    displayTitle = "Core PPI m/m";
  } else if (title.toLowerCase() === "ppi yoy") {
    displayTitle = "PPI y/y";
  } else if (combined.includes("gdp growth rate")) {
    displayTitle = title;
  }

  if (!displayTitle) return null;

  return {
    title: displayTitle,
    country: "USD",
    impact: "High",
    dateIso: new Date(ts).toISOString(),
    timestampMs: ts,
    actual: formatTvValue(raw.actual, raw.unit, raw.scale),
    forecast: formatTvValue(raw.forecast, raw.unit, raw.scale),
    previous: formatTvValue(raw.previous, raw.unit, raw.scale)
  };
}

async function fetchTradingViewCalendarEvents(now: number): Promise<MacroNewsEvent[]> {
  const fromIso = new Date(now - 4 * 24 * 60 * 60 * 1000).toISOString();
  const toIso = new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString();
  const url = `${TRADINGVIEW_CALENDAR_BASE}?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&countries=US`;

  const res = await axios.get<{ status?: string; result?: TradingViewCalRaw[] }>(url, {
    timeout: 9000,
    httpsAgent: resilientHttpsAgent,
    headers: {
      Accept: "application/json",
      Origin: "https://www.tradingview.com",
      Referer: "https://www.tradingview.com/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    }
  });

  const rows = Array.isArray(res.data?.result) ? res.data.result : [];
  const parsed: MacroNewsEvent[] = [];
  for (const row of rows) {
    const mapped = mapTradingViewEventToCritical(row);
    if (mapped) parsed.push(mapped);
  }
  return parsed;
}

async function fetchForexFactoryCalendarEvents(): Promise<MacroNewsEvent[]> {
  for (const url of FOREX_FACTORY_URLS) {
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
      timeout: 7000,
      httpsAgent: resilientHttpsAgent,
      headers: {
        Accept: "application/json",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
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
    return parsed;
  }
  return [];
}

function mergeCalendarEvents(
  primaryTv: MacroNewsEvent[],
  secondaryFf: MacroNewsEvent[]
): MacroNewsEvent[] {
  const merged: MacroNewsEvent[] = [...primaryTv];
  for (const ff of secondaryFf) {
    const ffCat = classifyMacroCategory(ff.title);
    const ffLower = ff.title.toLowerCase();
    // Skip duplicate metric already covered by TradingView at the same timestamp
    const duplicate = merged.some((tv) => {
      const sameTime = Math.abs(tv.timestampMs - ff.timestampMs) <= 5 * 60 * 1000;
      if (!sameTime) return false;
      const tvCat = classifyMacroCategory(tv.title);
      if (tvCat !== ffCat) return false;
      // Always allow FOMC Press Conference (different timestamp +30m) or Powell speech
      if (ffLower.includes("press conference") || ffLower.includes("powell")) return false;
      // Same metric (e.g., Core CPI m/m, CPI y/y, Federal Funds Rate)
      return (
        tv.title.toLowerCase() === ffLower ||
        (ffLower.includes("federal funds rate") && tv.title.toLowerCase().includes("federal funds")) ||
        (ffLower.includes("statement") && tv.title.toLowerCase().includes("federal funds")) ||
        (ffLower.includes("projections") && tv.title.toLowerCase().includes("federal funds"))
      );
    });
    if (!duplicate) {
      merged.push(ff);
    }
  }
  merged.sort((a, b) => a.timestampMs - b.timestampMs);
  return merged;
}

export async function refreshMacroNewsCalendar(force = false): Promise<MacroNewsEvent[]> {
  const now = Date.now();
  const ttl = lastCalendarOk ? CALENDAR_TTL_MS : ERROR_RETRY_MS;
  if (!force && lastCalendarFetchMs > 0 && now - lastCalendarFetchMs < ttl) {
    return calendarEvents;
  }

  let tvEvents: MacroNewsEvent[] = [];
  let ffEvents: MacroNewsEvent[] = [];
  let tvOk = false;
  let ffOk = false;
  const errors: string[] = [];

  const [tvRes, ffRes] = await Promise.allSettled([
    fetchTradingViewCalendarEvents(now),
    fetchForexFactoryCalendarEvents()
  ]);

  if (tvRes.status === "fulfilled") {
    tvEvents = tvRes.value;
    tvOk = true;
  } else {
    errors.push(`TV: ${tvRes.reason instanceof Error ? tvRes.reason.message : String(tvRes.reason)}`);
  }

  if (ffRes.status === "fulfilled") {
    ffEvents = ffRes.value;
    ffOk = true;
  } else {
    errors.push(`FF: ${ffRes.reason instanceof Error ? ffRes.reason.message : String(ffRes.reason)}`);
  }

  if (tvOk || ffOk) {
    const merged = mergeCalendarEvents(tvEvents, ffEvents);
    calendarEvents = merged;
    lastCalendarFetchMs = now;
    lastCalendarOk = true;
    lastCalendarSource = tvOk && ffOk ? "DUAL" : tvOk ? "TRADINGVIEW" : "FOREXFACTORY";
    lastCalendarError = errors.length > 0 ? errors.join(" | ") : null;
    return calendarEvents;
  }

  lastCalendarFetchMs = now;
  lastCalendarOk = false;
  lastCalendarSource = "NONE";
  lastCalendarError = errors.join(" | ") || "Calendar fetch failed";
  return calendarEvents;
}

export function getMacroCalendarDiagnostics() {
  return {
    source: lastCalendarSource,
    ok: lastCalendarOk,
    eventCount: calendarEvents.length,
    lastFetchedAt: lastCalendarFetchMs > 0 ? new Date(lastCalendarFetchMs).toISOString() : null,
    lastError: lastCalendarError
  };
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
