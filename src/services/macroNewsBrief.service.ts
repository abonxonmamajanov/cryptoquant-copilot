import axios from "axios";
import { resilientHttpsAgent } from "./marketHealth.service";
import { fetchMexcTicker24h } from "./mexcClient.service";
import {
  formatUztDateTime,
  getAllCriticalMacroEvents,
  getMacroCalendarDiagnostics,
  getTodayCriticalMacroEvents,
  groupMacroEventsIntoClusters,
  MacroEventCategory,
  MacroEventCluster,
  refreshMacroNewsCalendar
} from "./newsShield.service";
import {
  generateMacroDailyPlanAi,
  generateMacroPostEventReactionAi,
  generateMacroPreEventBriefAi
} from "./aiAnalyst.service";
import { broadcastToExtraSubscribers, sendTelegramTextMessage } from "../agents/executive.agent";
import { pushActivityLog } from "./activityLog.service";
import {
  loadKvStateFromDb,
  persistDualState,
  readJsonFileSafe,
  registerDbHydrator
} from "./persistence.service";

// =============================================================================
// STAGE 9.0 — PROACTIVE 3-STAGE MACRO NEWS INTELLIGENCE ENGINE
// 1. 08:30 UZT Morning Plan (only on days with major US macro releases)
// 2. T-60m Pre-Event Scenario Briefing (Forecast vs Previous + Crypto/Gold/DXY)
// 3. T-5m Precision Baseline Anchor (silent live BTC/Gold/DXY/SPX/US10Y snapshot)
// 4. T+15m Post-Event Actuals & Live Market Reaction (Investing/FXStreet/Google
//    News RSS actuals + exact Before->After % reaction + Gemini 3 human Uzbek)
// =============================================================================

export interface MacroAssetSnapshot {
  fetchedAt: string;
  btcPrice: number | null;
  btcChg24hPct: number | null;
  goldPrice: number | null;
  goldChgPct: number | null;
  dxy: number | null;
  dxyChgPct: number | null;
  spx: number | null;
  spxChgPct: number | null;
  us10y: number | null;
  us10yChgPct: number | null;
}

export interface MacroHeadlineItem {
  source: string;
  title: string;
  pubDateMs: number | null;
}

interface MacroBriefState {
  lastMorningDateKey: string;
  preSentIds: Record<string, number>;
  anchorRefreshedIds: Record<string, number>;
  postSentIds: Record<string, number>;
  baselines: Record<string, MacroAssetSnapshot>;
  lastBriefAt: string | null;
  lastBriefType: "MORNING" | "PRE_EVENT" | "POST_EVENT" | null;
  lastBriefTitle: string | null;
}

const STATE_FILE = "macro_news_brief_state.json";
const STATE_KV_KEY = "macro_news_brief_state";
const SCHEDULER_INTERVAL_MS = 60_000;

function defaultState(): MacroBriefState {
  return {
    lastMorningDateKey: "",
    preSentIds: {},
    anchorRefreshedIds: {},
    postSentIds: {},
    baselines: {},
    lastBriefAt: null,
    lastBriefType: null,
    lastBriefTitle: null
  };
}

let briefState: MacroBriefState = loadState();
let briefTimer: NodeJS.Timeout | null = null;
let isTicking = false;

function loadState(): MacroBriefState {
  const loaded = readJsonFileSafe<Partial<MacroBriefState>>(STATE_FILE);
  if (loaded && typeof loaded === "object") {
    return {
      ...defaultState(),
      ...loaded,
      preSentIds: loaded.preSentIds ?? {},
      anchorRefreshedIds: loaded.anchorRefreshedIds ?? {},
      postSentIds: loaded.postSentIds ?? {},
      baselines: loaded.baselines ?? {}
    };
  }
  return defaultState();
}

function pruneAndSaveState(): void {
  const cutoff = Date.now() - 10 * 24 * 60 * 60 * 1000;
  for (const map of [briefState.preSentIds, briefState.anchorRefreshedIds, briefState.postSentIds]) {
    for (const [k, ts] of Object.entries(map)) {
      if (ts < cutoff) delete map[k];
    }
  }
  for (const [k, snap] of Object.entries(briefState.baselines)) {
    const ts = Date.parse(snap.fetchedAt);
    if (!Number.isFinite(ts) || ts < cutoff) delete briefState.baselines[k];
  }
  persistDualState(STATE_KV_KEY, STATE_FILE, briefState);
}

registerDbHydrator(async () => {
  const remote = await loadKvStateFromDb<Partial<MacroBriefState>>(STATE_KV_KEY);
  if (remote && typeof remote === "object") {
    briefState = {
      ...defaultState(),
      ...briefState,
      ...remote,
      preSentIds: { ...briefState.preSentIds, ...(remote.preSentIds ?? {}) },
      anchorRefreshedIds: { ...briefState.anchorRefreshedIds, ...(remote.anchorRefreshedIds ?? {}) },
      postSentIds: { ...briefState.postSentIds, ...(remote.postSentIds ?? {}) },
      baselines: { ...briefState.baselines, ...(remote.baselines ?? {}) }
    };
  }
});

async function fetchYahooLiveQuote(
  ticker: string
): Promise<{ price: number | null; chgPct: number | null }> {
  try {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=5m&range=1d`;
    const res = await axios.get<{
      chart?: {
        result?: Array<{
          meta?: { regularMarketPrice?: number; chartPreviousClose?: number };
          indicators?: { quote?: Array<{ close?: Array<number | null> }> };
        }>;
      };
    }>(url, {
      timeout: 6500,
      httpsAgent: resilientHttpsAgent,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; CryptoQuant-Copilot/0.9)" }
    });
    const result = res.data?.chart?.result?.[0];
    const closes = (result?.indicators?.quote?.[0]?.close ?? []).filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0
    );
    const price =
      typeof result?.meta?.regularMarketPrice === "number" && result.meta.regularMarketPrice > 0
        ? result.meta.regularMarketPrice
        : closes.length > 0
          ? closes[closes.length - 1]
          : null;
    const prev =
      typeof result?.meta?.chartPreviousClose === "number" && result.meta.chartPreviousClose > 0
        ? result.meta.chartPreviousClose
        : null;
    const chgPct =
      price !== null && prev !== null && prev > 0
        ? Number((((price - prev) / prev) * 100).toFixed(2))
        : null;
    return {
      price: price !== null ? Number(price.toFixed(ticker === "^TNX" ? 3 : 2)) : null,
      chgPct
    };
  } catch {
    return { price: null, chgPct: null };
  }
}

export async function fetchMacroAssetSnapshot(): Promise<MacroAssetSnapshot> {
  const [btcQ, goldYahoo, paxgQ, dxyQ, spxQ, us10yQ] = await Promise.all([
    fetchMexcTicker24h("BTCUSDT").catch(() => null),
    fetchYahooLiveQuote("GC=F"),
    fetchMexcTicker24h("PAXGUSDT").catch(() => null),
    fetchYahooLiveQuote("DX-Y.NYB"),
    fetchYahooLiveQuote("^GSPC"),
    fetchYahooLiveQuote("^TNX")
  ]);

  const goldPrice = goldYahoo.price ?? (paxgQ ? Number(paxgQ.lastPrice.toFixed(2)) : null);
  const goldChgPct =
    goldYahoo.chgPct ?? (paxgQ ? Number(paxgQ.priceChangePercent.toFixed(2)) : null);

  return {
    fetchedAt: new Date().toISOString(),
    btcPrice: btcQ ? Number(btcQ.lastPrice.toFixed(2)) : null,
    btcChg24hPct: btcQ ? Number(btcQ.priceChangePercent.toFixed(2)) : null,
    goldPrice,
    goldChgPct,
    dxy: dxyQ.price,
    dxyChgPct: dxyQ.chgPct,
    spx: spxQ.price,
    spxChgPct: spxQ.chgPct,
    us10y: us10yQ.price,
    us10yChgPct: us10yQ.chgPct
  };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x2019;|&#8217;/g, "'")
    .replace(/&#x2013;|&#8211;/g, "-")
    .replace(/&#x2014;|&#8212;/g, "—")
    .replace(/\s+/g, " ")
    .trim();
}

function parseRssItems(xml: string, source: string): MacroHeadlineItem[] {
  const out: MacroHeadlineItem[] = [];
  const itemMatches = xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1];
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    if (!titleMatch) continue;
    const title = decodeXmlEntities(titleMatch[1]);
    if (!title || title.length < 12) continue;
    const pubMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);
    const pubDateMs = pubMatch ? Date.parse(decodeXmlEntities(pubMatch[1])) : null;
    out.push({
      source,
      title,
      pubDateMs: pubDateMs && Number.isFinite(pubDateMs) ? pubDateMs : null
    });
  }
  return out;
}

function getCategorySearchTerms(category: MacroEventCategory): {
  googleQuery: string;
  matchKeywords: string[];
} {
  switch (category) {
    case "FOMC":
      return {
        googleQuery: '"Federal Reserve" OR "FOMC" OR "Powell" OR "interest rate" when:1d',
        matchKeywords: ["fed", "fomc", "powell", "rate", "hike", "cut", "hold", "bps", "basis points", "federal reserve"]
      };
    case "CPI":
      return {
        googleQuery: '"US CPI" OR "consumer prices" OR "inflation" when:1d',
        matchKeywords: ["cpi", "consumer price", "inflation", "core cpi"]
      };
    case "PCE":
      return {
        googleQuery: '"Core PCE" OR "PCE inflation" OR "personal consumption" when:1d',
        matchKeywords: ["pce", "personal consumption", "inflation"]
      };
    case "NFP":
      return {
        googleQuery: '"Nonfarm Payrolls" OR "jobs report" OR "US payrolls" when:1d',
        matchKeywords: ["payroll", "nonfarm", "non-farm", "nfp", "jobs", "unemployment"]
      };
    case "PPI":
      return {
        googleQuery: '"US PPI" OR "producer prices" when:1d',
        matchKeywords: ["ppi", "producer price", "wholesale inflation"]
      };
    case "GDP":
      return {
        googleQuery: '"US GDP" OR "gross domestic product" when:1d',
        matchKeywords: ["gdp", "gross domestic product", "economy grew", "economy expanded", "economy contracted"]
      };
    case "UNEMPLOYMENT":
      return {
        googleQuery: '"Jobless Claims" OR "US Unemployment" when:1d',
        matchKeywords: ["jobless", "unemployment", "claims", "labor"]
      };
    default:
      return {
        googleQuery: '"US economy" OR "Federal Reserve" OR "inflation" when:1d',
        matchKeywords: ["us ", "fed", "inflation", "economy", "cpi", "jobs", "dollar", "gold"]
      };
  }
}

export async function fetchPostEventMacroHeadlines(
  category: MacroEventCategory,
  maxAgeMs = 8 * 60 * 60 * 1000
): Promise<MacroHeadlineItem[]> {
  const { googleQuery, matchKeywords } = getCategorySearchTerms(category);
  const feeds: Array<[string, string]> = [
    ["Investing", "https://www.investing.com/rss/news_95.rss"],
    ["FXStreet", "https://www.fxstreet.com/rss/news"],
    [
      "News",
      `https://news.google.com/rss/search?q=${encodeURIComponent(googleQuery)}&hl=en-US&gl=US&ceid=US:en`
    ]
  ];

  const fetched = await Promise.all(
    feeds.map(async ([source, url]) => {
      try {
        const res = await axios.get<string>(url, {
          timeout: 6500,
          httpsAgent: resilientHttpsAgent,
          responseType: "text",
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
          }
        });
        return parseRssItems(String(res.data || ""), source);
      } catch {
        return [] as MacroHeadlineItem[];
      }
    })
  );

  const now = Date.now();
  const seen = new Set<string>();
  const scored: Array<{ item: MacroHeadlineItem; score: number }> = [];

  for (const list of fetched) {
    for (const item of list) {
      if (item.pubDateMs && now - item.pubDateMs > maxAgeMs) continue;
      const lower = item.title.toLowerCase();
      const key = lower.slice(0, 55);
      if (seen.has(key)) continue;

      let kwHits = 0;
      for (const kw of matchKeywords) {
        if (lower.includes(kw)) kwHits++;
      }
      if (kwHits === 0) continue;

      seen.add(key);
      // Prefer headlines mentioning concrete numbers/percentages or US macro indicators
      const hasNumber = /\d+(\.\d+)?%|\d+\s?bps|\d+k/i.test(item.title) ? 3 : 0;
      const hasUs = /\bu\.?s\.?\b|\bamerica|\bfed|\bfomc|\bpowell|\bgold|\bdollar|\bbitcoin/i.test(lower)
        ? 2
        : 0;
      const recencyBonus = item.pubDateMs ? Math.max(0, 3 - (now - item.pubDateMs) / (2 * 60 * 60 * 1000)) : 0;
      scored.push({ item, score: kwHits * 2 + hasNumber + hasUs + recencyBonus });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((s) => s.item);
}

function formatDeltaPct(before: number | null, after: number | null): number | null {
  if (before === null || after === null || before <= 0) return null;
  return Number((((after - before) / before) * 100).toFixed(2));
}

function formatSignedPct(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "—";
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}%`;
}

function formatClusterEventLines(cluster: MacroEventCluster): string {
  return cluster.events
    .map((e) => {
      const parts: string[] = [];
      if (e.actual) parts.push(`Fakt: ${e.actual}`);
      if (e.forecast) parts.push(`Kutilma: ${e.forecast}`);
      if (e.previous) parts.push(`Oldingi: ${e.previous}`);
      return parts.length > 0 ? `• ${e.title} (${parts.join(" | ")})` : `• ${e.title}`;
    })
    .join("\n");
}

function buildDeterministicPreScenarioUz(cluster: MacroEventCluster): string {
  switch (cluster.category) {
    case "FOMC":
      return [
        "1) Bozor nima kutyapti? Investorlar Federal Rezervning foiz stavkasi qarori va Powell nutqidan kelajakda foizlar pasayadimi yoki yuqori saqlanadimi — shuni bilishni kutmoqda.",
        "2) Agar kutilmadan QATTIQ (Hawkish — stavka oshsa yoki Powell qattiq gapirsa): Dollar (DXY) kuchayadi 📈, Oltin va Kripto (BTC/Altkoinlar) bosim ostida tushishi mumkin 📉.",
        "3) Agar kutilmadan YUMSHOQ (Dovish — stavka tushsa yoki yumshatish signali berilsa): Dollar (DXY) zaiflashadi 📉, Oltin 📈 va Kripto (BTC/Altkoinlar) kuchli o'sish impulsiga kirishi mumkin 📈.",
        "4) Treyderga maslahat: Qaror chiqqan ilk daqiqalarda ikki tomonga soxta soyalar (whipsaw) bo'ladi — 15–30 daqiqa kutib, haqiqiy yo'nalish tasdiqlangach harakat qiling."
      ].join("\n");
    case "CPI":
    case "PCE":
    case "PPI":
      return [
        "1) Bozor nima kutyapti? AQShda inflatsiya sekinlashayotganini tasdiqlovchi raqam kutilmoqda — bu Fed foiz stavkalarini belgilashida hal qiluvchi ahamiyatga ega.",
        "2) Agar inflatsiya kutilmadan YUQORI chiqsa (Issiq data): Fed qattiq siyosatni ushlab turadi → Dollar (DXY) ko'tariladi 📈, Oltin va Kripto (BTC/Alt) pastga bosim ko'rishi mumkin 📉.",
        "3) Agar inflatsiya kutilmadan PAST chiqsa (Sovuq data): Bozor yengil nafas oladi → Dollar (DXY) tushadi 📉, Oltin 📈 va Bitcoin/Altkoinlar tez ko'tarilishi kutiladi 📈.",
        "4) Treyderga maslahat: Kutilmaga teng chiqsa dastlab qisqa shovqin bo'ladi, keyin Core (asosiy) ko'rsatkich yo'nalishni hal qiladi. Yangilik atrofida (±30 daq) bot himoyasi faol bo'ladi."
      ].join("\n");
    case "NFP":
    case "UNEMPLOYMENT":
      return [
        "1) Bozor nima kutyapti? AQSh mehnat bozori qanchalik kuchli yoki soviyotgani aniqlanadi — bu Fedning keyingi qarorlariga bevosita ta'sir qiladi.",
        "2) Agar ish o'rinlari kutilmadan ANCHA KO'P (yoki ishsizlik past) chiqsa: Iqtisodiyot qizib turibdi → Dollar (DXY) o'sadi 📈, Oltin va Kripto qisqa muddatda bosim ostida qolishi mumkin 📉.",
        "3) Agar mehnat bozori kutilmadan ZAIF chiqsa: Fed yumshatishga yaqinlashadi → Dollar (DXY) tushadi 📉, Oltin 📈 va Kripto 📈 o'sish ehtimoli kuchayadi (keskin retsessiya vahimasi bo'lmasa).",
        "4) Treyderga maslahat: NFP va ishsizlik raqamlari birinchi 5 daqiqada katta soyalar beradi — yangilikdan 15 daqiqa o'tgach real reaksiya hisobotini kuting."
      ].join("\n");
    default:
      return [
        "1) Bozor nima kutyapti? AQSh iqtisodiyoti o'sish sur'ati va Fed siyosatiga ta'sir qiluvchi yuqori ahamiyatli ko'rsatkich e'lon qilinadi.",
        "2) Agar ma'lumot kutilmadan KUCHLI / QATTIQ chiqsa: Dollar (DXY) mustahkamlanishi 📈, Oltin va Kriptoda qisqa bosim 📉 kuzatilishi mumkin.",
        "3) Agar ma'lumot kutilmadan ZAIF / YUMSHOQ chiqsa: Dollar (DXY) pasayishi 📉, Oltin va Kripto (BTC) uchun qo'llab-quvvatlov 📈 paydo bo'lishi mumkin.",
        "4) Treyderga maslahat: Yangilikdan ±30 daqiqa davomida yuqori volatillik sababli ehtiyot bo'ling va stop-losslarni nazorat qiling."
      ].join("\n");
  }
}

function buildDeterministicPostFallbackUz(
  cluster: MacroEventCluster,
  btcDelta: number | null,
  goldDelta: number | null,
  dxyDelta: number | null,
  headlines: MacroHeadlineItem[]
): string {
  const headlineLine =
    headlines.length > 0
      ? `Xalqaro manbalarda asosiy xabar: "${headlines[0].title}".`
      : "Rasmiy raqamlar e'lon qilindi va bozor ilk reaksiyasini ko'rsatmoqda.";

  const dxyDir =
    dxyDelta !== null && dxyDelta >= 0.12
      ? "Dollar indeksi (DXY) mustahkamlandi (qattiq/hawkish ohang)"
      : dxyDelta !== null && dxyDelta <= -0.12
        ? "Dollar indeksi (DXY) pasaydi (yumshoq/dovish ohang)"
        : "Dollar indeksi (DXY) nisbatan barqaror qoldi";

  const riskDir =
    btcDelta !== null && btcDelta >= 0.35
      ? "Bitcoin va kripto bozori xaridorlar ustunligi bilan ijobiy javob berdi"
      : btcDelta !== null && btcDelta <= -0.35
        ? "Bitcoin va kripto bozori sotuv bosimi ostida pastladi"
        : "Bitcoin hozircha kutish zonasida, ikkinchi to'lqin kutilmoqda";

  const goldDir =
    goldDelta !== null && goldDelta >= 0.2
      ? "Oltin ham o'sish bilan qo'llab-quvvatlandi"
      : goldDelta !== null && goldDelta <= -0.2
        ? "Oltin esa bosim ostida pasaydi"
        : "Oltin sokin muvozanatda qoldi";

  return [
    `1) Yangilik qanday chiqdi? ${cluster.headlineUz} e'lon qilindi. ${headlineLine}`,
    `2) Bozor javobi: ${dxyDir}. Shu fonda ${riskDir}, ${goldDir}.`,
    `3) Xulosa: Ilk 15 daqiqalik impulsdan so'ng bozor 1H sham yopilishida haqiqiy yo'nalishni tasdiqlaydi — 5-agent tizimi himoya oynasi tugagach eng toza nuqtalarni kuzatishda davom etadi.`
  ].join("\n");
}

export async function buildMorningMacroPlanMessage(
  todayClusters: MacroEventCluster[],
  snap: MacroAssetSnapshot,
  now = Date.now()
): Promise<{ text: string; usedAi: boolean }> {
  const dateLabelUz = formatUztDateTime(now).dateKey;
  const eventsSummary = todayClusters
    .map((cl) => `${cl.uztTimeLabel} — ${cl.headlineUz}\n${formatClusterEventLines(cl)}`)
    .join("\n\n");

  const ai = await generateMacroDailyPlanAi({
    dateLabelUz,
    eventsSummary,
    btcPrice: snap.btcPrice,
    goldPrice: snap.goldPrice,
    dxy: snap.dxy
  });

  const text = [
    `☀️ *BUGUNGI MUHIM MAKRO YANGILIKLAR REJASI* (${dateLabelUz})`,
    ``,
    `📅 *Bugun kutilayotgan katta AQSh ma'lumotlari:*`,
    ...todayClusters.map(
      (cl) => `• \`${cl.uztTimeLabel}\` — *${cl.headlineUz}*\n${formatClusterEventLines(cl)}`
    ),
    ``,
    `📊 *Ertalabki tayanch darajalar:*`,
    `₿ BTC: \`$${snap.btcPrice ?? "—"}\` | 🥇 Oltin: \`$${snap.goldPrice ?? "—"}\` | 💵 DXY: \`${snap.dxy ?? "—"}\``,
    ``,
    `🧠 *Tahlilchi rejasi:*`,
    ai.text,
    ``,
    `🛡️ _Yangilikdan 1 soat oldin ssenariyni, 15 daqiqa keyin esa fakt va bozor javobini yuboraman._`
  ].join("\n");

  return { text, usedAi: ai.usedAi };
}

export async function buildPreEventScenarioMessage(
  cluster: MacroEventCluster,
  snap: MacroAssetSnapshot
): Promise<{ text: string; usedAi: boolean }> {
  const eventsDetails = formatClusterEventLines(cluster);
  const detScenario = buildDeterministicPreScenarioUz(cluster);

  const ai = await generateMacroPreEventBriefAi({
    category: cluster.category,
    headlineUz: cluster.headlineUz,
    uztTimeLabel: cluster.uztTimeLabel,
    eventsDetails,
    btcPrice: snap.btcPrice,
    goldPrice: snap.goldPrice,
    dxy: snap.dxy,
    us10y: snap.us10y,
    deterministicScenarioUz: detScenario
  });

  const minsLeft = Math.round((cluster.timestampMs - Date.now()) / 60_000);
  const headerTitle =
    minsLeft > 0 && minsLeft <= 90
      ? `⏳ *YANGILIKKA ~${Math.max(1, minsLeft)} DAQIQA QOLDI — MAKRO SSENARIY*`
      : `🔮 *YAQINLASHAYOTGAN MAKRO YANGILIK — SSENARIY*`;

  const text = [
    headerTitle,
    `🏛️ *${cluster.headlineUz}* | 🕒 \`${cluster.uztTimeLabel}\``,
    ``,
    `📋 *Kutilmalar (Forecast vs Oldingi):*`,
    eventsDetails,
    ``,
    `📌 *Hozirgi jonli tayanch narxlar:*`,
    `• ₿ *Bitcoin (BTC):* \`$${snap.btcPrice ?? "—"}\` (24s: ${formatSignedPct(snap.btcChg24hPct)})`,
    `• 🥇 *Oltin (Gold):* \`$${snap.goldPrice ?? "—"}\` (${formatSignedPct(snap.goldChgPct)})`,
    `• 💵 *Dollar Indeksi (DXY):* \`${snap.dxy ?? "—"}\` (${formatSignedPct(snap.dxyChgPct)})`,
    `• 🏦 *US10Y:* \`${snap.us10y ?? "—"}%\``,
    ``,
    `🧠 *Kripto, Oltin va DXY uchun ssenariy:*`,
    ai.text,
    ``,
    `🛡️ *News Shield:* _Yangilikdan 30 daqiqa oldin va 30 daqiqa keyin yangi avtomatik signallar vaqtincha bloklanadi. Yangilikdan 15 daqiqa o'tgach real natija va bozor reaksiyasini yuboraman._`,
    `_${ai.usedAi ? "🤖 Gemini AI Makro Eksperti" : "📊 CryptoQuant Makro Tahlil"}_`
  ].join("\n");

  return { text, usedAi: ai.usedAi };
}

export async function buildPostEventReactionMessage(
  cluster: MacroEventCluster,
  preSnap: MacroAssetSnapshot | null,
  postSnap: MacroAssetSnapshot,
  headlines: MacroHeadlineItem[]
): Promise<{ text: string; usedAi: boolean }> {
  const btcDelta = preSnap ? formatDeltaPct(preSnap.btcPrice, postSnap.btcPrice) : postSnap.btcChg24hPct;
  const goldDelta = preSnap ? formatDeltaPct(preSnap.goldPrice, postSnap.goldPrice) : postSnap.goldChgPct;
  const dxyDelta = preSnap ? formatDeltaPct(preSnap.dxy, postSnap.dxy) : postSnap.dxyChgPct;
  const spxDelta = preSnap ? formatDeltaPct(preSnap.spx, postSnap.spx) : postSnap.spxChgPct;

  const deltaScopeLabel = preSnap ? "yangilikdan keyingi reaksiya" : "kunlik o'zgarish";
  const eventsDetails = formatClusterEventLines(cluster);
  const headlinesText =
    headlines.length > 0
      ? headlines.slice(0, 4).map((h) => `• [${h.source}] ${h.title}`).join("\n")
      : "• Rasmiy sarlavhalar yuklanmoqda — bozor narx reaksiyasiga tayanilmoqda.";

  const reactionMetricsText = [
    `BTC: ${preSnap?.btcPrice ? `$${preSnap.btcPrice} -> ` : ""}$${postSnap.btcPrice ?? "—"} (${formatSignedPct(btcDelta)})`,
    `Oltin (Gold): ${preSnap?.goldPrice ? `$${preSnap.goldPrice} -> ` : ""}$${postSnap.goldPrice ?? "—"} (${formatSignedPct(goldDelta)})`,
    `DXY (Dollar): ${preSnap?.dxy ? `${preSnap.dxy} -> ` : ""}${postSnap.dxy ?? "—"} (${formatSignedPct(dxyDelta)})`,
    `S&P 500: ${preSnap?.spx ? `${preSnap.spx} -> ` : ""}${postSnap.spx ?? "—"} (${formatSignedPct(spxDelta)})`,
    `US10Y: ${postSnap?.us10y ?? "—"}%`
  ].join("\n");

  const detFallback = buildDeterministicPostFallbackUz(
    cluster,
    btcDelta,
    goldDelta,
    dxyDelta,
    headlines
  );

  const ai = await generateMacroPostEventReactionAi({
    category: cluster.category,
    headlineUz: cluster.headlineUz,
    eventsDetails,
    headlinesText,
    reactionMetricsText,
    deterministicFallbackUz: detFallback
  });

  const arrow = (d: number | null) =>
    d === null ? "⚪" : d >= 0.15 ? "🟢" : d <= -0.15 ? "🔴" : "🟡";

  const hasStructuredStats = cluster.events.some((e) => Boolean(e.actual || e.forecast || e.previous));
  const text = [
    `⚡ *YANGILIK E'LON QILINDI — REAL NATIJA VA BOZOR REAKSIYASI*`,
    `🏛️ *${cluster.headlineUz}* | 🕒 \`${cluster.uztTimeLabel}\``,
    ...(hasStructuredStats
      ? [``, `📋 *Rasmiy raqamlar (Fakt vs Kutilma):*`, eventsDetails]
      : []),
    ``,
    `📊 *Bozor javobi (${deltaScopeLabel}):*`,
    `• ${arrow(btcDelta)} ₿ *Bitcoin (BTC):* \`$${postSnap.btcPrice ?? "—"}\` (*${formatSignedPct(btcDelta)}*)`,
    `• ${arrow(goldDelta)} 🥇 *Oltin (Gold):* \`$${postSnap.goldPrice ?? "—"}\` (*${formatSignedPct(goldDelta)}*)`,
    `• ${arrow(dxyDelta)} 💵 *Dollar Indeksi (DXY):* \`${postSnap.dxy ?? "—"}\` (*${formatSignedPct(dxyDelta)}*)`,
    `• ${arrow(spxDelta)} 🇺🇸 *S&P 500:* \`${postSnap.spx ?? "—"}\` (*${formatSignedPct(spxDelta)}*) | 🏦 US10Y: \`${postSnap.us10y ?? "—"}%\``,
    ...(headlines.length > 0
      ? [
          ``,
          `📰 *Jonli xalqaro sarlavhalar:*`,
          ...headlines.slice(0, 3).map((h) => `• _${h.title}_`)
        ]
      : []),
    ``,
    `🧠 *Sodda moliyaviy tahlil:*`,
    ai.text,
    ``,
    `_${ai.usedAi ? "🤖 Gemini AI Makro Eksperti" : "📊 CryptoQuant Makro Tahlil"}_`
  ].join("\n");

  return { text, usedAi: ai.usedAi };
}

async function dispatchMacroBriefText(text: string): Promise<boolean> {
  const res = await sendTelegramTextMessage(text);
  await broadcastToExtraSubscribers(text).catch(() => {});
  return res.sent;
}

export interface MacroBriefTickResult {
  morningSent: boolean;
  preSentClusters: string[];
  anchorsRefreshed: string[];
  postSentClusters: string[];
}

/**
 * Deterministic 60-second Macro News Intelligence tick (unit/E2E testable with custom now & dryRun).
 */
export async function runMacroNewsBriefTick(
  now = Date.now(),
  options: {
    dryRun?: boolean;
    customSnapshot?: MacroAssetSnapshot;
    customHeadlines?: MacroHeadlineItem[];
  } = {}
): Promise<MacroBriefTickResult> {
  const res: MacroBriefTickResult = {
    morningSent: false,
    preSentClusters: [],
    anchorsRefreshed: [],
    postSentClusters: []
  };

  const allEvents = getAllCriticalMacroEvents();
  if (allEvents.length === 0) return res;

  const uzt = formatUztDateTime(now);
  const nowUztDate = new Date(now + 5 * 60 * 60 * 1000);
  const uztHour = nowUztDate.getUTCHours();
  const uztMin = nowUztDate.getUTCMinutes();

  // 1. Stage A: 08:30–08:50 UZT Morning Daily Macro Plan (only if today has critical USD events!)
  const isMorningWindow = uztHour === 8 && uztMin >= 30 && uztMin <= 50;
  if (isMorningWindow && briefState.lastMorningDateKey !== uzt.dateKey) {
    const todayEvents = getTodayCriticalMacroEvents(now);
    const todayClusters = groupMacroEventsIntoClusters(todayEvents);
    if (todayClusters.length > 0) {
      briefState.lastMorningDateKey = uzt.dateKey;
      const snap = options.customSnapshot ?? (await fetchMacroAssetSnapshot());
      const { text } = await buildMorningMacroPlanMessage(todayClusters, snap, now);
      briefState.lastBriefAt = new Date(now).toISOString();
      briefState.lastBriefType = "MORNING";
      briefState.lastBriefTitle = `Kunlik Makro Reja (${todayClusters.length} hodisa)`;
      if (!options.dryRun) {
        await dispatchMacroBriefText(text);
        pruneAndSaveState();
      }
      pushActivityLog("NEWS", "INFO", `☀️ Ertalabki makro reja yuborildi (${todayClusters.length} ta muhim AQSh voqeasi)`);
      res.morningSent = true;
    }
  }

  // Group all week events into clean release clusters
  const clusters = groupMacroEventsIntoClusters(allEvents);

  for (const cl of clusters) {
    const msUntil = cl.timestampMs - now;
    const minUntil = msUntil / 60_000;

    // 2. Stage B: T-65m .. T-40m Pre-Event Scenario Briefing
    if (minUntil <= 65 && minUntil >= 40 && !briefState.preSentIds[cl.clusterId]) {
      briefState.preSentIds[cl.clusterId] = now;
      const snap = options.customSnapshot ?? (await fetchMacroAssetSnapshot());
      briefState.baselines[cl.clusterId] = snap;
      const { text } = await buildPreEventScenarioMessage(cl, snap);
      briefState.lastBriefAt = new Date(now).toISOString();
      briefState.lastBriefType = "PRE_EVENT";
      briefState.lastBriefTitle = cl.headlineUz;
      if (!options.dryRun) {
        await dispatchMacroBriefText(text);
        pruneAndSaveState();
      }
      pushActivityLog("NEWS", "ALERT", `⏳ 1 soat oldingi makro ssenariy yuborildi: ${cl.headlineUz}`);
      res.preSentClusters.push(cl.clusterId);
    }

    // 3. Stage B2 (Silent T-10m .. T-1m Precision Pre-Release Baseline Refresh)
    if (minUntil <= 10 && minUntil >= 1 && !briefState.anchorRefreshedIds[cl.clusterId]) {
      briefState.anchorRefreshedIds[cl.clusterId] = now;
      const snap = options.customSnapshot ?? (await fetchMacroAssetSnapshot());
      briefState.baselines[cl.clusterId] = snap;
      if (!options.dryRun) pruneAndSaveState();
      res.anchorsRefreshed.push(cl.clusterId);
    }

    // 4. Stage C: T+14m .. T+45m Post-Event Actuals & Live Market Reaction
    const minAfter = -minUntil;
    if (minAfter >= 14 && minAfter <= 45 && !briefState.postSentIds[cl.clusterId]) {
      briefState.postSentIds[cl.clusterId] = now;
      let targetCluster = cl;
      if (!options.dryRun && !cl.events.some((e) => Boolean(e.actual))) {
        await refreshMacroNewsCalendar(true).catch(() => {});
        const refreshed = groupMacroEventsIntoClusters(getAllCriticalMacroEvents()).find(
          (c) => c.clusterId === cl.clusterId
        );
        if (refreshed) targetCluster = refreshed;
      }
      const [postSnap, headlines] = await Promise.all([
        options.customSnapshot ? Promise.resolve(options.customSnapshot) : fetchMacroAssetSnapshot(),
        options.customHeadlines
          ? Promise.resolve(options.customHeadlines)
          : fetchPostEventMacroHeadlines(targetCluster.category)
      ]);
      const preSnap = briefState.baselines[targetCluster.clusterId] ?? null;
      const { text } = await buildPostEventReactionMessage(targetCluster, preSnap, postSnap, headlines);
      briefState.lastBriefAt = new Date(now).toISOString();
      briefState.lastBriefType = "POST_EVENT";
      briefState.lastBriefTitle = targetCluster.headlineUz;
      if (!options.dryRun) {
        await dispatchMacroBriefText(text);
        pruneAndSaveState();
      }
      pushActivityLog(
        "NEWS",
        "SUCCESS",
        `⚡ Yangilikdan keyingi reaksiya hisoboti yuborildi: ${targetCluster.headlineUz} (${headlines.length} ta manba)`
      );
      res.postSentClusters.push(targetCluster.clusterId);
    }
  }

  return res;
}

/**
 * On-demand preview for /news buttons & /api/macro/brief (works even right after FOMC/CPI!).
 */
export async function generateOnDemandMacroBriefPreview(
  mode: "NEXT" | "LATEST" = "NEXT",
  now = Date.now()
): Promise<{ kind: "PRE_EVENT" | "POST_EVENT" | "QUIET"; cluster: MacroEventCluster | null; text: string }> {
  await refreshMacroNewsCalendar().catch(() => {});
  const allEvents = getAllCriticalMacroEvents();
  const clusters = groupMacroEventsIntoClusters(allEvents);

  if (mode === "NEXT") {
    const nextCluster = clusters.find((cl) => cl.timestampMs > now) ?? null;
    if (nextCluster) {
      const snap = await fetchMacroAssetSnapshot();
      const { text } = await buildPreEventScenarioMessage(nextCluster, snap);
      return { kind: "PRE_EVENT", cluster: nextCluster, text };
    }
  }

  // Fallback or LATEST: show the most recent passed cluster with live actuals + headlines + market reaction!
  const passed = clusters.filter((cl) => cl.timestampMs <= now);
  let latestPassed = passed.length > 0 ? passed[passed.length - 1] : null;
  if (latestPassed && !latestPassed.events.some((e) => Boolean(e.actual))) {
    await refreshMacroNewsCalendar(true).catch(() => {});
    const refreshedPassed = groupMacroEventsIntoClusters(getAllCriticalMacroEvents()).filter(
      (cl) => cl.timestampMs <= now
    );
    if (refreshedPassed.length > 0) {
      latestPassed = refreshedPassed[refreshedPassed.length - 1];
    }
  }
  if (latestPassed) {
    const [postSnap, headlines] = await Promise.all([
      fetchMacroAssetSnapshot(),
      fetchPostEventMacroHeadlines(latestPassed.category, 36 * 60 * 60 * 1000)
    ]);
    const preSnap = briefState.baselines[latestPassed.clusterId] ?? null;
    const { text } = await buildPostEventReactionMessage(latestPassed, preSnap, postSnap, headlines);
    return { kind: "POST_EVENT", cluster: latestPassed, text };
  }

  const snap = await fetchMacroAssetSnapshot();
  return {
    kind: "QUIET",
    cluster: null,
    text: [
      `🌍 *MAKRO BOZOR HOLATI — SOKIN HAFTA*`,
      ``,
      `• ₿ *Bitcoin (BTC):* \`$${snap.btcPrice ?? "—"}\` (${formatSignedPct(snap.btcChg24hPct)})`,
      `• 🥇 *Oltin (Gold):* \`$${snap.goldPrice ?? "—"}\` (${formatSignedPct(snap.goldChgPct)})`,
      `• 💵 *Dollar Indeksi (DXY):* \`${snap.dxy ?? "—"}\` (${formatSignedPct(snap.dxyChgPct)})`,
      `• 🇺🇸 *S&P 500:* \`${snap.spx ?? "—"}\` (${formatSignedPct(snap.spxChgPct)}) | 🏦 US10Y: \`${snap.us10y ?? "—"}%\``,
      ``,
      `_Joriy haftada katta AQSh (FOMC/CPI/NFP/PPI/PCE/GDP) voqealari topilmadi. Yangi hafta kalendari ochilishi bilan avto-brifing faollashadi._`
    ].join("\n")
  };
}

export function startMacroNewsBriefScheduler(): void {
  if (briefTimer) return;
  // Wait 12s after boot so ForexFactory calendar finishes initial fetch first
  const initTimer = setTimeout(() => {
    runMacroNewsBriefTick().catch((err) => {
      console.error("[MacroBrief] Initial tick failed:", err instanceof Error ? err.message : err);
    });
  }, 12_000);
  initTimer.unref();

  briefTimer = setInterval(() => {
    if (isTicking) return;
    isTicking = true;
    runMacroNewsBriefTick()
      .catch((err) => {
        console.error("[MacroBrief] Tick failed:", err instanceof Error ? err.message : err);
      })
      .finally(() => {
        isTicking = false;
      });
  }, SCHEDULER_INTERVAL_MS);
  briefTimer.unref();
}

export function stopMacroNewsBriefScheduler(): void {
  if (briefTimer) {
    clearInterval(briefTimer);
    briefTimer = null;
  }
}

export function getMacroNewsBriefStatus() {
  const allClusters = groupMacroEventsIntoClusters(getAllCriticalMacroEvents());
  const now = Date.now();
  const nextCluster = allClusters.find((c) => c.timestampMs > now) ?? null;
  const passed = allClusters.filter((c) => c.timestampMs <= now);
  const latestPassedCluster = passed.length > 0 ? passed[passed.length - 1] : null;
  return {
    active: briefTimer !== null,
    scheduleUz: "08:30 UZT reja | T-60m ssenariy | T+15m fakt + BTC/Oltin/DXY reaksiya",
    calendar: getMacroCalendarDiagnostics(),
    lastMorningDateKey: briefState.lastMorningDateKey || null,
    lastBriefAt: briefState.lastBriefAt,
    lastBriefType: briefState.lastBriefType,
    lastBriefTitle: briefState.lastBriefTitle,
    preSentCount: Object.keys(briefState.preSentIds).length,
    postSentCount: Object.keys(briefState.postSentIds).length,
    nextCluster: nextCluster
      ? { id: nextCluster.clusterId, headlineUz: nextCluster.headlineUz, uztTimeLabel: nextCluster.uztTimeLabel }
      : null,
    latestPassedCluster: latestPassedCluster
      ? {
          id: latestPassedCluster.clusterId,
          headlineUz: latestPassedCluster.headlineUz,
          uztTimeLabel: latestPassedCluster.uztTimeLabel
        }
      : null
  };
}

export function resetMacroNewsBriefForTest(): void {
  briefState = defaultState();
}
