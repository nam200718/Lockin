import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const DECIDER_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const PINNED_MODEL = "perplexity/pplx-decider-v1.3:free";
const MAX_STATE_CHARS = 4000;
const MAX_BODY_BYTES = 16_384;
const UPSTREAM_TIMEOUT_MS = 10_000;
const RATE_LIMIT_MAX = 45;
const RATE_LIMIT_WINDOW_MS = 60_000;
const ALLOWED_QUESTION_KEYS = new Set(["relation", "on_task", "distraction_risk"]);

const PINNED_QUESTIONS = {
  relation: {
    type: "choice",
    instructions: "Classify how this webpage relates to the active user tasks.",
    criteria: {
      directly_supports:
        "Directly teaches, explains, documents, or runs one of the active user tasks (including social, media, or gaming sites when explicitly named in a task)",
      reference_or_tool:
        "Work, school, LMS, portal, documentation, editor, dashboard, or tool supporting the active tasks",
      neutral_utility:
        "Search engine, login, or neutral navigation utility without entertainment distraction",
      unrelated_topic:
        "Informational or non-entertainment content clearly unrelated to all active tasks",
      entertainment_or_feed:
        "Social feed, short-form videos, memes, gaming streams, comics, shopping, or leisure entertainment unrelated to active tasks"
    }
  },
  on_task: {
    type: "noul",
    instructions:
      "Does this webpage help the user make progress on an active task or serve as a needed work/study portal/tool or neutral navigation step?",
    criteria: {
      true: "Directly supports an active task, is a needed work/study portal/tool/doc, or is a neutral search/navigation step",
      false: "Off-task leisure, entertainment feed, or unrelated subject matter that distracts from the active tasks"
    }
  },
  distraction_risk: {
    type: "score",
    instructions: "Rate the distraction risk of this webpage during the user focus session.",
    criteria: [
      "Low risk: work, study, reference, or neutral utility",
      "Medium risk: tangential, mixed, or ambiguous content",
      "High risk: clear entertainment, feed, game, or off-task distraction"
    ]
  }
};

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-lockin-code"
};

const ipRequestLog = new Map<string, number[]>();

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
  if (ipRequestLog.size > 500) {
    for (const [k, list] of ipRequestLog.entries()) {
      const fresh = list.filter((ts) => ts > cutoff);
      if (fresh.length === 0) {
        ipRequestLog.delete(k);
      } else {
        ipRequestLog.set(k, fresh);
      }
    }
  }
  return { ok: true };
}

function timingSafeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const aBytes = encoder.encode(a);
  const bBytes = encoder.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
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

  let body: {
    state?: unknown;
    questions?: unknown;
    accessCode?: unknown;
  };
  try {
    const rawText = await req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large." }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const requiredCode = Deno.env.get("DECIDER_ACCESS_CODE")?.trim();
  if (requiredCode) {
    const supplied = String(req.headers.get("x-lockin-code") || body?.accessCode || "").trim();
    if (!timingSafeEqual(supplied, requiredCode)) {
      return jsonResponse({ error: "Invalid tester access code." }, 401);
    }
  }

  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.ok) {
    return jsonResponse(
      { error: "Rate limit exceeded. Try again shortly." },
      429,
      { "Retry-After": String(limit.retryAfterSec || 15) }
    );
  }

  const state = typeof body?.state === "string" ? body.state.trim() : "";
  if (!state || state.length > MAX_STATE_CHARS) {
    return jsonResponse(
      { error: `Invalid state: must be 1 to ${MAX_STATE_CHARS} characters.` },
      400
    );
  }

  const questions = body?.questions;
  if (questions !== undefined) {
    if (!questions || typeof questions !== "object" || Array.isArray(questions)) {
      return jsonResponse({ error: "Invalid questions object." }, 400);
    }
    const questionKeys = Object.keys(questions);
    if (
      questionKeys.length === 0 ||
      questionKeys.some((k) => !ALLOWED_QUESTION_KEYS.has(k))
    ) {
      return jsonResponse({ error: "Unsupported question keys." }, 400);
    }
  }

  const openrouterKey = Deno.env.get("OPENROUTER_API_KEY")?.trim();
  if (!openrouterKey) {
    return jsonResponse({ error: "Decider proxy is not configured on server." }, 503);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstreamRes = await fetch(DECIDER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openrouterKey}`,
        "X-Title": "Lockin"
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: PINNED_MODEL,
        state,
        questions: PINNED_QUESTIONS
      })
    });

    const data = await upstreamRes.json().catch(() => ({}));
    if (!upstreamRes.ok) {
      const rawErr =
        data?.error?.message ||
        data?.message ||
        `Upstream OpenRouter HTTP ${upstreamRes.status}`;
      const errMsg = String(rawErr).slice(0, 240);
      return jsonResponse({ error: errMsg }, upstreamRes.status);
    }

    return jsonResponse({
      model: data?.model || PINNED_MODEL,
      answers: data?.answers || {},
      usage: data?.usage || null
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      return jsonResponse({ error: "Upstream Decider request timed out." }, 504);
    }
    return jsonResponse(
      { error: "Upstream Decider request failed." },
      502
    );
  } finally {
    clearTimeout(timer);
  }
});
