import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const DOMAIN_REGEX = /^(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,24}$/;
const MAX_BODY_BYTES = 24_576;
const UPSTREAM_TIMEOUT_MS = 18_000;
const RATE_LIMIT_MAX = 12;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization"
};

const ipRequestLog = new Map<string, number[]>();

interface DomainSummary {
  domain: string;
  category: string;
  prior: "distraction" | "dual-use" | "work" | "neutral";
  visits: number;
  activeDays: number;
  peakHours: number[];
}

interface HourSummary {
  hour: number;
  totalVisits: number;
  distractionVisits: number;
  dualUseVisits: number;
  workVisits: number;
  topDomains: string[];
}

interface NormalizedPayload {
  windowDays: number;
  totalVisits: number;
  timezoneOffsetMinutes: number;
  alreadyBlockedDomains: string[];
  topDomains: DomainSummary[];
  hourlyProfile: HourSummary[];
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {}
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders
    }
  });
}

function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

function checkRateLimit(ip: string, now = Date.now()): { ok: boolean; retryAfterSec?: number } {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const existing = (ipRequestLog.get(ip) || []).filter((ts) => ts > cutoff);
  if (existing.length >= RATE_LIMIT_MAX) {
    const oldest = existing[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_LIMIT_WINDOW_MS - now) / 1000));
    ipRequestLog.set(ip, existing);
    return { ok: false, retryAfterSec };
  }
  existing.push(now);
  ipRequestLog.set(ip, existing);
  return { ok: true };
}

function formatHour(h: number): string {
  return `${String(((h % 24) + 24) % 24).padStart(2, "0")}:00`;
}

function containsUnsafeUrlOrPii(str: string): boolean {
  if (/https?:\/\//i.test(str)) return true;
  if (/[/?#=&]/.test(str)) return true;
  if (/\S+@\S+\.\S+/.test(str)) return true;
  return false;
}

function sanitizeRootDomain(raw: unknown): string | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s.length > 100) return null;
  if (containsUnsafeUrlOrPii(s)) return null;
  if (!DOMAIN_REGEX.test(s)) return null;
  return s;
}

function validateAndNormalizePayload(raw: unknown): { ok: true; data: NormalizedPayload } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const windowDays = Math.floor(Number(obj.windowDays));
  const totalVisits = Math.floor(Number(obj.totalVisits));
  const tz = Number.isFinite(Number(obj.timezoneOffsetMinutes))
    ? Math.max(-840, Math.min(840, Math.floor(Number(obj.timezoneOffsetMinutes))))
    : 0;

  if (!Number.isFinite(windowDays) || windowDays < 1 || windowDays > 90) {
    return { ok: false, error: "windowDays must be between 1 and 90." };
  }
  if (!Number.isFinite(totalVisits) || totalVisits < 0 || totalVisits > 500_000) {
    return { ok: false, error: "Invalid totalVisits." };
  }

  const alreadyBlockedDomains: string[] = [];
  if (Array.isArray(obj.alreadyBlockedDomains)) {
    for (const item of obj.alreadyBlockedDomains.slice(0, 200)) {
      const d = sanitizeRootDomain(item);
      if (d) alreadyBlockedDomains.push(d);
    }
  }

  if (!Array.isArray(obj.topDomains)) {
    return { ok: false, error: "topDomains must be an array." };
  }

  const allowedPriors = new Set(["distraction", "dual-use", "work", "neutral"]);
  const topDomains: DomainSummary[] = [];
  for (const item of obj.topDomains.slice(0, 30)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawDomain = String(rec.domain ?? "");
    if (containsUnsafeUrlOrPii(rawDomain)) {
      return { ok: false, error: "Anonymized summary must contain root domains only, never URLs or PII." };
    }
    const domain = sanitizeRootDomain(rawDomain);
    if (!domain) {
      return { ok: false, error: `Invalid root domain entry: ${rawDomain.slice(0, 32)}` };
    }
    const rawPrior = String(rec.prior || "neutral");
    const prior = (allowedPriors.has(rawPrior) ? rawPrior : "neutral") as DomainSummary["prior"];
    const visits = Math.max(0, Math.min(50_000, Math.floor(Number(rec.visits) || 0)));
    const activeDays = Math.max(0, Math.min(windowDays, Math.floor(Number(rec.activeDays) || 0)));
    const category = String(rec.category || "General").replace(/[<>]/g, "").slice(0, 32);
    const peakHours = Array.isArray(rec.peakHours)
      ? rec.peakHours
          .map((h) => Math.floor(Number(h)))
          .filter((h) => Number.isFinite(h) && h >= 0 && h <= 23)
          .slice(0, 4)
      : [];
    topDomains.push({ domain, category, prior, visits, activeDays, peakHours });
  }

  if (!Array.isArray(obj.hourlyProfile)) {
    return { ok: false, error: "hourlyProfile must be an array." };
  }

  const hourlyProfile: HourSummary[] = [];
  for (const item of obj.hourlyProfile.slice(0, 24)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const hour = Math.floor(Number(rec.hour));
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) continue;
    const rowDomains: string[] = [];
    if (Array.isArray(rec.topDomains)) {
      for (const rd of rec.topDomains.slice(0, 5)) {
        const rawD = String(rd ?? "");
        if (containsUnsafeUrlOrPii(rawD)) {
          return { ok: false, error: "hourlyProfile.topDomains must contain root domains only." };
        }
        const clean = sanitizeRootDomain(rawD);
        if (clean) rowDomains.push(clean);
      }
    }
    hourlyProfile.push({
      hour,
      totalVisits: Math.max(0, Math.floor(Number(rec.totalVisits) || 0)),
      distractionVisits: Math.max(0, Math.floor(Number(rec.distractionVisits) || 0)),
      dualUseVisits: Math.max(0, Math.floor(Number(rec.dualUseVisits) || 0)),
      workVisits: Math.max(0, Math.floor(Number(rec.workVisits) || 0)),
      topDomains: rowDomains
    });
  }

  hourlyProfile.sort((a, b) => a.hour - b.hour);

  return {
    ok: true,
    data: {
      windowDays,
      totalVisits,
      timezoneOffsetMinutes: tz,
      alreadyBlockedDomains,
      topDomains,
      hourlyProfile
    }
  };
}

function buildFallbackAnalysis(data: NormalizedPayload) {
  const blockedSet = new Set(data.alreadyBlockedDomains);
  const scoredHours = data.hourlyProfile
    .map((h) => ({
      ...h,
      riskScore: h.distractionVisits * 2 + h.dualUseVisits
    }))
    .filter((h) => h.riskScore > 0)
    .sort((a, b) => b.riskScore - a.riskScore);

  const vulnerableWindows: Array<{
    label: string;
    startHour: number;
    endHour: number;
    riskLevel: "high" | "medium" | "low";
    reason: string;
    topDomains: string[];
  }> = [];

  const usedHours = new Set<number>();
  for (const h of scoredHours) {
    if (usedHours.has(h.hour)) continue;
    const startHour = h.hour;
    let endHour = Math.min(23, h.hour + 1);
    const next = data.hourlyProfile.find((x) => x.hour === h.hour + 1);
    if (next && next.distractionVisits + next.dualUseVisits > 0) {
      endHour = (h.hour + 2) % 24;
      usedHours.add(h.hour + 1);
    } else {
      endHour = (h.hour + 1) % 24;
    }
    usedHours.add(h.hour);
    const label =
      startHour >= 5 && startHour < 12
        ? "Morning drift"
        : startHour >= 12 && startHour < 18
          ? "Afternoon slump"
          : startHour >= 18 && startHour < 23
            ? "Evening wind-down"
            : "Late-night scroll";
    const riskLevel = h.distractionVisits >= 10 || h.riskScore >= 20 ? "high" : h.riskScore >= 8 ? "medium" : "low";
    vulnerableWindows.push({
      label,
      startHour,
      endHour,
      riskLevel,
      reason: `${h.distractionVisits} distraction and ${h.dualUseVisits} dual-use visits around ${formatHour(startHour)}-${formatHour(endHour)}.`,
      topDomains: h.topDomains.slice(0, 3)
    });
    if (vulnerableWindows.length >= 3) break;
  }

  const blocklistSuggestions = data.topDomains
    .filter((d) => (d.prior === "distraction" || d.prior === "dual-use") && !blockedSet.has(d.domain))
    .sort((a, b) => {
      const aw = a.prior === "distraction" ? 1.5 : 1;
      const bw = b.prior === "distraction" ? 1.5 : 1;
      return b.visits * bw - a.visits * aw;
    })
    .slice(0, 6)
    .map((d) => ({
      domain: d.domain,
      priority: d.prior === "distraction" && d.visits >= 10 ? "high" : d.prior === "distraction" ? "medium" : "low",
      reason: `${d.visits} visits across ${d.activeDays || 1} day(s) (${d.category}).`,
      peakWindow: d.peakHours.length > 0 ? `${formatHour(d.peakHours[0])}-${formatHour((d.peakHours[0] + 1) % 24)}` : "Varied"
    }));

  const distractionTotal = data.hourlyProfile.reduce((s, h) => s + h.distractionVisits, 0);
  const peakWindowText = vulnerableWindows[0]
    ? `${formatHour(vulnerableWindows[0].startHour)}-${formatHour(vulnerableWindows[0].endHour)}`
    : "varied hours";

  const summary =
    distractionTotal > 0
      ? `Across the last ${data.windowDays} days (${data.totalVisits} visits), distractions peaked around ${peakWindowText}. Blocking the top suggested domains during focus sessions can reclaim substantial study momentum.`
      : `Across the last ${data.windowDays} days (${data.totalVisits} visits), your browsing was relatively focused. Consider keeping dual-use sites moderated during peak study hours.`;

  const habitTips = [
    vulnerableWindows[0]
      ? `Schedule a Lockin focus block right before ${formatHour(vulnerableWindows[0].startHour)} to pre-empt your peak distraction window.`
      : "Start every study block with one clear task in your To-Do list before opening browser tabs.",
    "Use Pomodoro breaks instead of opening social feeds mid-task so focus momentum stays intact.",
    "Pair high-risk hours with a Study Together room for lightweight social accountability."
  ];

  return {
    summary,
    vulnerableWindows,
    blocklistSuggestions,
    habitTips
  };
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sanitizeAiOutput(parsed: Record<string, unknown>, data: NormalizedPayload) {
  const allowedDomains = new Set(data.topDomains.map((d) => d.domain));
  const blockedSet = new Set(data.alreadyBlockedDomains);
  const allowedRisks = new Set(["high", "medium", "low"]);

  const summary = String(parsed.summary || "").trim().slice(0, 420);
  if (!summary) return null;

  const vulnerableWindows = Array.isArray(parsed.vulnerableWindows)
    ? parsed.vulnerableWindows
        .slice(0, 4)
        .map((w) => {
          if (!w || typeof w !== "object") return null;
          const rec = w as Record<string, unknown>;
          const startHour = Math.max(0, Math.min(23, Math.floor(Number(rec.startHour) || 0)));
          const endHour = Math.max(0, Math.min(23, Math.floor(Number(rec.endHour) || (startHour + 1) % 24)));
          const riskRaw = String(rec.riskLevel || "medium").toLowerCase();
          return {
            label: String(rec.label || "Focus risk window").trim().slice(0, 48),
            startHour,
            endHour,
            riskLevel: allowedRisks.has(riskRaw) ? riskRaw : "medium",
            reason: String(rec.reason || "").trim().slice(0, 180),
            topDomains: Array.isArray(rec.topDomains)
              ? rec.topDomains
                  .map((d) => String(d || "").trim().toLowerCase())
                  .filter((d) => allowedDomains.has(d))
                  .slice(0, 4)
              : []
          };
        })
        .filter(Boolean)
    : [];

  const seenSuggestions = new Set<string>();
  const blocklistSuggestions = Array.isArray(parsed.blocklistSuggestions)
    ? parsed.blocklistSuggestions
        .slice(0, 8)
        .map((s) => {
          if (!s || typeof s !== "object") return null;
          const rec = s as Record<string, unknown>;
          const domain = String(rec.domain || "").trim().toLowerCase();
          if (!allowedDomains.has(domain) || blockedSet.has(domain) || seenSuggestions.has(domain)) {
            return null;
          }
          seenSuggestions.add(domain);
          const priorityRaw = String(rec.priority || "medium").toLowerCase();
          return {
            domain,
            priority: allowedRisks.has(priorityRaw) ? priorityRaw : "medium",
            reason: String(rec.reason || "Frequent distraction visits.").trim().slice(0, 160),
            peakWindow: String(rec.peakWindow || "Varied").trim().slice(0, 32)
          };
        })
        .filter(Boolean)
    : [];

  const habitTips = Array.isArray(parsed.habitTips)
    ? parsed.habitTips
        .map((t) => String(t || "").trim().slice(0, 180))
        .filter(Boolean)
        .slice(0, 4)
    : [];

  return {
    summary,
    vulnerableWindows,
    blocklistSuggestions,
    habitTips
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ error: "Request body too large." }, 413);
  }

  let rawBody: unknown;
  try {
    const rawText = await req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large." }, 413);
    }
    rawBody = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.ok) {
    return jsonResponse(
      { error: "Rate limit exceeded. Please try again in a few minutes." },
      429,
      { "Retry-After": String(limit.retryAfterSec || 60) }
    );
  }

  const validated = validateAndNormalizePayload(rawBody);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }
  const data = validated.data;

  const openrouterKey = Deno.env.get("OPENROUTER_API_KEY")?.trim();
  if (!openrouterKey) {
    return jsonResponse({
      ok: true,
      source: "heuristic-fallback",
      model: null,
      analysis: buildFallbackAnalysis(data)
    });
  }

  const models = [
    Deno.env.get("ACTIVITY_ANALYSIS_MODEL")?.trim(),
    "openrouter/free",
    "meta-llama/llama-3.3-70b-instruct:free",
    "google/gemini-2.0-flash-exp:free",
    "google/gemini-2.5-flash"
  ].filter(Boolean) as string[];

  const systemPrompt = [
    "You are Lockin's privacy-first focus habit analyst.",
    "You receive ONLY anonymized root-domain visit counts and hour-of-day histograms (0-23 local time).",
    "Respond in clear, concise English with STRICT JSON ONLY (no markdown fences) matching this exact schema:",
    "{",
    '  "summary": "2 concise sentences summarizing focus vs distraction patterns",',
    '  "vulnerableWindows": [{ "label": "Short name", "startHour": 14, "endHour": 16, "riskLevel": "high|medium|low", "reason": "1 concise sentence", "topDomains": ["example.com"] }],',
    '  "blocklistSuggestions": [{ "domain": "exact-domain-from-input", "priority": "high|medium|low", "reason": "1 concise sentence", "peakWindow": "21:00-23:00" }],',
    '  "habitTips": ["Up to 3 practical focus tips"]',
    "}",
    "Rules:",
    "- ONLY suggest domains in topDomains that are NOT in alreadyBlockedDomains.",
    "- Prefer 'distraction' and high-visit 'dual-use' domains; never suggest 'work' domains.",
    "- Keep vulnerableWindows to at most 3 windows and blocklistSuggestions to at most 6 domains."
  ].join("\n");

  const userPrompt = JSON.stringify({
    windowDays: data.windowDays,
    totalVisits: data.totalVisits,
    alreadyBlockedDomains: data.alreadyBlockedDomains,
    topDomains: data.topDomains,
    hourlyProfile: data.hourlyProfile.filter((h) => h.totalVisits > 0)
  });

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(OPENROUTER_CHAT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openrouterKey}`,
          "X-Title": "Lockin Activity Analysis"
        },
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 700,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt }
          ]
        })
      });
      if (!res.ok) continue;
      const json = await res.json().catch(() => null);
      const content = String(json?.choices?.[0]?.message?.content || "");
      const parsed = extractJsonObject(content);
      if (!parsed) continue;
      const sanitized = sanitizeAiOutput(parsed, data);
      if (!sanitized) continue;

      return jsonResponse({
        ok: true,
        source: "ai",
        model: String(json?.model || model),
        analysis: sanitized
      });
    } catch {
      // Try next fallback model
    } finally {
      clearTimeout(timer);
    }
  }

  return jsonResponse({
    ok: true,
    source: "heuristic-fallback",
    model: null,
    analysis: buildFallbackAnalysis(data)
  });
});
