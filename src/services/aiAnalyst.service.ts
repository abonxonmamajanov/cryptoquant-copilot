import axios from "axios";
import { env } from "../config/env";
import { resilientHttpsAgent } from "./marketHealth.service";

// =============================================================================
// STAGE 8.0 — GEMINI AI ANALYST SERVICE
// Powers Daily/Weekly trader conclusions, SL Post-Mortem diagnostics, and
// NY Open/Close SPX-DXY-US10Y macro reports with automatic model fallback and
// deterministic Uzbek fallback when GEMINI_API_KEY is not configured.
// =============================================================================

const FALLBACK_MODELS = [
  "gemini-3-flash-preview",
  "gemini-2.5-flash",
  "gemini-2.0-flash",
  "gemini-2.0-flash-lite"
];

export function isGeminiConfigured(): boolean {
  const key = (process.env.GEMINI_API_KEY || env.GEMINI_API_KEY || "").trim();
  const lower = key.toLowerCase();
  return key.length > 10 && lower !== "pending" && lower !== "none";
}

function getModelCandidates(): string[] {
  const primary = (process.env.GEMINI_MODEL || env.GEMINI_MODEL || "gemini-3-flash-preview").trim();
  const list = [primary, ...FALLBACK_MODELS];
  return Array.from(new Set(list.filter(Boolean)));
}

function buildGeminiEndpoints(model: string, apiKey: string): string[] {
  const m = encodeURIComponent(model);
  const k = encodeURIComponent(apiKey);
  const aiStudioUrl = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${k}`;
  const vertexExpressUrl = `https://aiplatform.googleapis.com/v1/publishers/google/models/${m}:generateContent?key=${k}`;
  // Vertex Express API keys start with "AQ." -> prefer Vertex Express endpoint first, then AI Studio fallback
  return apiKey.startsWith("AQ.")
    ? [vertexExpressUrl, aiStudioUrl]
    : [aiStudioUrl, vertexExpressUrl];
}

export async function callGeminiText(
  prompt: string,
  fallbackText: string,
  maxOutputTokens = 1536
): Promise<{ text: string; usedAi: boolean; model: string | null }> {
  if (!isGeminiConfigured()) {
    return { text: fallbackText, usedAi: false, model: null };
  }

  const apiKey = (process.env.GEMINI_API_KEY || env.GEMINI_API_KEY).trim();
  const models = getModelCandidates();

  for (const model of models) {
    const endpoints = buildGeminiEndpoints(model, apiKey);
    // Gemini 3 thinking models consume thinking tokens inside maxOutputTokens; use >=4096 floor so replies never truncate
    const effectiveMaxTokens = Math.max(4096, maxOutputTokens);
    for (const url of endpoints) {
      try {
        const res = await axios.post<{
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string; thought?: boolean }> };
          }>;
        }>(
          url,
          {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.45,
              maxOutputTokens: effectiveMaxTokens
            }
          },
          {
            timeout: 15_000,
            httpsAgent: resilientHttpsAgent,
            headers: { "Content-Type": "application/json" }
          }
        );

        const parts = res.data?.candidates?.[0]?.content?.parts ?? [];
        const text = parts
          .filter((p) => !p.thought)
          .map((p) => p.text || "")
          .join("")
          .trim();

        if (text.length > 0) {
          return { text, usedAi: true, model };
        }
      } catch {
        // Try next endpoint / fallback model silently
      }
    }
  }

  return { text: fallbackText, usedAi: false, model: null };
}

export async function generateDailyAiSummary(statsText: string): Promise<{
  text: string;
  usedAi: boolean;
}> {
  const fallback =
    "Tavakkalchilikni me'yorda ushlab, faqat 4–5 yulduzli va katta trendga mos signallarda intizom bilan savdo qilish tavsiya etiladi.";
  const prompt = [
    "Sen professional kriptovalyuta quant-tahlilchisisan.",
    "Oxirgi 24 soatlik savdo statistikasi:",
    statsText,
    "Shu natijaga qarab o'zbek tilida 2 ta qisqa, amaliy va lo'nda gap bilan treyderga xulosa yoz. Ortiqcha Markdown belgilar (*, _, #) ishlatma."
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 220);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateWeeklyAiSummary(statsText: string): Promise<{
  text: string;
  usedAi: boolean;
}> {
  const fallback =
    "Haftalik natijalar tahlili shuni ko'rsatadiki, 4–5 yulduzli signallarda risk-intizomni saqlash va TP1 dan keyin himoyani yoqish uzoq muddatda eng barqaror foydani beradi.";
  const prompt = [
    "Sen institutsional kripto-quant strateg va risk menejerisan.",
    "Oxirgi 7 kunlik signal statistikasi (yulduzlar va strategiyalar kesimida):",
    statsText,
    "O'zbek tilida 2–3 ta aniq gap bilan qaysi strategiya/reyting yaxshi ishlagani va kelasi hafta nimaga e'tibor berish kerakligini yoz. Ortiqcha Markdown belgilar (*, _, #) ishlatma."
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 280);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateSlPostMortemAi(ctx: {
  symbol: string;
  direction: "LONG" | "SHORT";
  entryPrice: number;
  stopLossPrice: number;
  pnlPct: number;
  strategyType?: string;
  btcChange1hPct?: number | null;
  fundingRatePct?: number | null;
  openInterestChange1hPct?: number | null;
  sessionLabelUz?: string;
}): Promise<{ text: string; usedAi: boolean }> {
  const btcNote =
    typeof ctx.btcChange1hPct === "number"
      ? `BTC 1s harakati ${ctx.btcChange1hPct >= 0 ? "+" : ""}${ctx.btcChange1hPct}%`
      : "bozor volatilligi";
  const fallback =
    ctx.direction === "LONG" && typeof ctx.btcChange1hPct === "number" && ctx.btcChange1hPct <= -0.4
      ? `BTC bosimi (${ctx.btcChange1hPct}%) fonida likvidlik yig'ish soyasi SL ni urdi — risk chegarasi kapitalni himoya qildi.`
      : `Qisqa muddatli ${btcNote} va stakan tebranishi sababli SL ishladi; belgilangan risk qoidasi kapitalni asrab qoldi.`;

  const prompt = [
    "Sen kripto treyding risk-auditorisan. Quyidagi Stop-Loss urilgan signal bo'yicha 1–2 ta qisqa o'zbekcha gapda sabab va xulosa yoz (Markdown belgilarisiz):",
    `Koin: ${ctx.symbol} (${ctx.direction}, strategiya: ${ctx.strategyType || "PULLBACK_RECLAIM"})`,
    `Entry: ${ctx.entryPrice}, SL: ${ctx.stopLossPrice}, Natija: ${ctx.pnlPct}%`,
    `BTC 1s: ${ctx.btcChange1hPct ?? "noma'lum"}% | Funding: ${ctx.fundingRatePct ?? "noma'lum"}% | OI 1s: ${ctx.openInterestChange1hPct ?? "noma'lum"}%`,
    `Sessiya: ${ctx.sessionLabelUz || "—"}`
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 180);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateNyMacroAiReport(data: {
  eventName: string;
  spx: number | null;
  spxChgPct: number | null;
  dxy: number | null;
  dxyChgPct: number | null;
  us10y: number | null;
  us10yChgPct: number | null;
  goldPrice?: number | null;
  goldChgPct?: number | null;
  btcPrice: number | null;
  btcChg24hPct: number | null;
}): Promise<{ text: string; usedAi: boolean }> {
  const dxyUp = typeof data.dxyChgPct === "number" && data.dxyChgPct > 0.25;
  const spxUp = typeof data.spxChgPct === "number" && data.spxChgPct > 0.2;
  const flowBias =
    spxUp && !dxyUp
      ? "Risk-On (SPX kuchli, DXY bosim ostida — kripto va oltin uchun ijobiy fon)"
      : dxyUp && !spxUp
        ? "Risk-Off (Dollar indeksi o'smoqda — kripto va oltinda ehtiyotkorlik talab etiladi)"
        : "Aralash / Kutish (Aniq makroiqtisodiy impuls shakllanmoqda)";

  const goldPart =
    typeof data.goldPrice === "number"
      ? `, Oltin $${data.goldPrice} (${formatSigned(data.goldChgPct ?? null)}%)`
      : "";

  const fallback = [
    `📊 Makro holat: SPX ${data.spx ?? "—"} (${formatSigned(data.spxChgPct)}%), DXY ${data.dxy ?? "—"} (${formatSigned(data.dxyChgPct)}%), US10Y ${data.us10y ?? "—"}%${goldPart}.`,
    `🌊 Kapital oqimi: ${flowBias}.`,
    `🎯 Yakuniy xulosa: BTC ($${data.btcPrice ?? "—"}, ${formatSigned(data.btcChg24hPct)}%) harakatini kuzatgan holda faqat yuqori reytingli signallarda riskni nazorat qiling.`
  ].join("\n");

  const prompt = [
    "Sen tajribali moliyaviy tahlilchisan. Bozor holatini sodda, tushunarli, xuddi odamlarga tushuntirgandek o'zbek tilida yoz.",
    `Hodisa: ${data.eventName}`,
    `SPX (S&P 500): ${data.spx ?? "N/A"} (${formatSigned(data.spxChgPct)}%)`,
    `DXY (Dollar indeksi): ${data.dxy ?? "N/A"} (${formatSigned(data.dxyChgPct)}%)`,
    `Oltin (Gold GC=F): $${data.goldPrice ?? "N/A"} (${formatSigned(data.goldChgPct ?? null)}%)`,
    `US10Y (10 yillik obligatsiya): ${data.us10y ?? "N/A"}% (${formatSigned(data.us10yChgPct)}%)`,
    `BTC/USDT: $${data.btcPrice ?? "N/A"} (24s: ${formatSigned(data.btcChg24hPct)}%)`,
    "",
    "O'zbek tilida juda lo'nda (maksimal 130 so'z, ortiqcha Markdown belgilarisiz) quyidagi 3 qator formatda yoz:",
    "📊 Makro holat: ...",
    "🌊 Kapital oqimi: [Risk-On / Risk-Off / Aralash] — ...",
    "🎯 Kripto va Oltin xulosa: [Bullish / Bearish / Kutish] — ..."
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 340);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateMacroDailyPlanAi(ctx: {
  dateLabelUz: string;
  eventsSummary: string;
  btcPrice: number | null;
  goldPrice: number | null;
  dxy: number | null;
}): Promise<{ text: string; usedAi: boolean }> {
  const fallback =
    "Bugun AQShdan bozorni keskin qimirlatadigan muhim iqtisodiy ma'lumotlar chiqadi. Yangilikdan 1 soat oldin to'liq ssenariyni, chiqqanidan 15 daqiqa keyin esa real fakt va BTC/Oltin/DXY javobini yuboraman. Yangilik atrofida (±30 daqiqa) bot avtomatik savdo himoyasini yoqadi — katta yelka bilan shoshilmang.";

  const prompt = [
    "Sen jonli moliyaviy bozor sharhlovchisisan (treyderning shaxsiy yordamchisi). Sodda, insoniy, do'stona va aniq moliyaviy o'zbek tilida gapir — robotdek emas, tirik ekspertdek.",
    `Bugungi sana: ${ctx.dateLabelUz}`,
    `Bugungi muhim AQSh iqtisodiy voqealari:\n${ctx.eventsSummary}`,
    `Ertalabki jonli narxlar: BTC $${ctx.btcPrice ?? "N/A"}, Oltin $${ctx.goldPrice ?? "N/A"}, DXY ${ctx.dxy ?? "N/A"}`,
    "",
    "3–4 ta lo'nda gap bilan bugun bozor nimani kutayotgani, qaysi soatda keskin tebranish bo'lishi va treyder o'zini qanday tutishi kerakligini tushuntir. Ortiqcha Markdown belgilar (*, _, #) ishlatma."
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 320);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateMacroPreEventBriefAi(ctx: {
  category: string;
  headlineUz: string;
  uztTimeLabel: string;
  eventsDetails: string;
  btcPrice: number | null;
  goldPrice: number | null;
  dxy: number | null;
  us10y: number | null;
  deterministicScenarioUz: string;
}): Promise<{ text: string; usedAi: boolean }> {
  const prompt = [
    "Sen professional makroiqtisodchi va kripto/oltin/valyuta tahlilchisisan.",
    "Treyderga yaqinlashayotgan katta AQSh yangiligini xuddi tirik insondek, sodda, tushunarli moliyaviy o'zbek tilida tushuntirib ber.",
    `Hodisa: ${ctx.headlineUz} (kategoriya: ${ctx.category})`,
    `Chiqish vaqti: ${ctx.uztTimeLabel} (taxminan 1 soat qoldi)`,
    `Rasmiy raqamlar (Kutilma vs Oldingi):\n${ctx.eventsDetails}`,
    `Hozirgi jonli tayanch narxlar: Bitcoin $${ctx.btcPrice ?? "N/A"}, Oltin (Gold) $${ctx.goldPrice ?? "N/A"}, Dollar Indeksi (DXY) ${ctx.dxy ?? "N/A"}, US10Y ${ctx.us10y ?? "N/A"}%`,
    "",
    "Quyidagi 4 qismni aniq, sodda, insoniy tilda yoz (jami 170–220 so'z, ortiqcha *, _, # ishlatma):",
    "1) Bozor nima kutyapti? (1–2 gap — raqamlarni oddiy tilga o'gir)",
    "2) Agar kutilmadan QATTIQ / YUQORI chiqsa: DXY, Oltin va Kripto (BTC/Altkoinlar) qayoqqa yuradi va nega?",
    "3) Agar kutilmadan YUMSHOQ / PAST chiqsa: DXY, Oltin va Kripto (BTC/Altkoinlar) qayoqqa yuradi va nega?",
    "4) Treyderga maslahat: Kutilmaga teng chiqsa nima bo'lishi va hozir qanday ehtiyot choralari kerak."
  ].join("\n");

  const res = await callGeminiText(prompt, ctx.deterministicScenarioUz, 520);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateMacroPostEventReactionAi(ctx: {
  category: string;
  headlineUz: string;
  eventsDetails: string;
  headlinesText: string;
  reactionMetricsText: string;
  deterministicFallbackUz: string;
}): Promise<{ text: string; usedAi: boolean }> {
  const prompt = [
    "Sen professional makroiqtisodchi va jonli bozor sharhlovchisisan.",
    "AQSh muhim iqtisodiy ma'lumoti hozirgina e'lon qilindi (~15 daqiqa o'tdi). Treyderga nima chiqqanini va bozor qanday javob berganini xuddi tirik odamdek sodda, aniq moliyaviy o'zbek tilida tushuntirib ber.",
    `Hodisa: ${ctx.headlineUz} (${ctx.category})`,
    `Yangilikdan oldingi kutilmalar:\n${ctx.eventsDetails}`,
    `Yangilik chiqqandan keyingi jonli xalqaro sarlavhalar (Investing/FXStreet/Reuters):\n${ctx.headlinesText}`,
    `Bozorning yangilikdan keyingi real harakati (Before -> After):\n${ctx.reactionMetricsText}`,
    "",
    "Muhim qoida: FAQAT yuqoridagi sarlavhalar va bozor raqamlariga tayan — hech qachon yo'q raqamni o'zingdan to'qima! Agar aniq raqam sarlavhada bo'lsa keltir, bo'lmasa sarlavhadagi umumiy natija va bozor reaksiyasini tushuntir.",
    "Quyidagi 3 qismda yoz (jami 160–220 so'z, ortiqcha *, _, # ishlatma):",
    "1) Yangilik qanday chiqdi? (Kutilmaga nisbatan qattiqmi, yumshoqmi yoki kutilgandekmi)",
    "2) Bozor qanday javob berdi? (DXY, Oltin va Bitcoin/Kripto harakatini bir-biriga bog'lab sodda tushuntir)",
    "3) Endi nima kutish kerak? (Keyingi soatlar uchun amaliy treyder xulosasi)"
  ].join("\n");

  const res = await callGeminiText(prompt, ctx.deterministicFallbackUz, 520);
  return { text: res.text, usedAi: res.usedAi };
}

export async function generateCoinWatchAiNote(ctx: {
  symbol: string;
  price: number;
  changeFromAnchorPct: number;
  eventsUz: string[];
  trend1h: string;
  trend4h: string;
  rsi14: number;
  adx14: number;
  volumeSpike15m: number;
  obiRatio: number;
  takerBuyPct: number;
  oiChange1hPct: number | null;
  btcChange1hPct: number;
}): Promise<{ text: string; usedAi: boolean }> {
  const dirUz =
    ctx.changeFromAnchorPct > 0.3 || (ctx.takerBuyPct >= 55 && ctx.obiRatio >= 1.2)
      ? "o'sish (xaridorlar ustun)"
      : ctx.changeFromAnchorPct < -0.3 || (ctx.takerBuyPct <= 45 && ctx.obiRatio <= 0.85)
        ? "tushish (sotuv bosimi ustun)"
        : "o'tish / muvozanat";
  const oiNote =
    typeof ctx.oiChange1hPct === "number"
      ? `, OI 1s ${ctx.oiChange1hPct >= 0 ? "+" : ""}${ctx.oiChange1hPct}%`
      : "";
  const fallback = `${ctx.symbol} da ${dirUz} impulsi kuzatilmoqda (1H/4H: ${ctx.trend1h}/${ctx.trend4h}, RSI ${Math.round(ctx.rsi14)}, OBI ${ctx.obiRatio}x, Taker ${ctx.takerBuyPct}%${oiNote}). Katta timeframe va BTC (${ctx.btcChange1hPct >= 0 ? "+" : ""}${ctx.btcChange1hPct}%) tasdig'isiz shoshilinch kirishdan saqlaning.`;

  const prompt = [
    "Sen kriptovalyuta quant-tahlilchisisan. Foydalanuvchi kuzatuvga olgan koin bo'yicha yangi muhim o'zgarish aniqlandi:",
    `Koin: ${ctx.symbol} | Narx: ${ctx.price} (tayanchdan: ${ctx.changeFromAnchorPct >= 0 ? "+" : ""}${ctx.changeFromAnchorPct.toFixed(2)}%)`,
    `Hodisalar: ${ctx.eventsUz.join("; ")}`,
    `Texnik: 1H=${ctx.trend1h}, 4H=${ctx.trend4h}, RSI15m=${ctx.rsi14}, ADX=${ctx.adx14}, Hajm=${ctx.volumeSpike15m}x`,
    `Order-Flow: OBI=${ctx.obiRatio}x, TakerBuy=${ctx.takerBuyPct}%, OI_1h=${ctx.oiChange1hPct ?? "N/A"}%, BTC_1h=${ctx.btcChange1hPct}%`,
    "O'zbek tilida juda lo'nda 2 ta gap bilan (Markdown belgilarisiz) nega narx o'sayotgani/tushayotgani va treyder nimaga e'tibor berishi kerakligini tushuntir."
  ].join("\n");

  const res = await callGeminiText(prompt, fallback, 220);
  return { text: res.text, usedAi: res.usedAi };
}

function formatSigned(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "0.00";
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}`;
}
