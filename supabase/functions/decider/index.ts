import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const DECIDER_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
const PINNED_MODEL = "perplexity/pplx-decider-v1.3:free";
const MAX_STATE_CHARS = 4000;
const RATE_LIMIT_MAX = 45;
const RATE_LIMIT_WINDOW_MS = 60_000;
const ALLOWED_QUESTION_KEYS = new Set(["relation", "on_task", "distraction_risk"]);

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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  let body: {
    state?: unknown;
    questions?: unknown;
    accessCode?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const requiredCode = Deno.env.get("DECIDER_ACCESS_CODE")?.trim();
  if (requiredCode) {
    const supplied = String(req.headers.get("x-lockin-code") || body?.accessCode || "").trim();
    if (supplied !== requiredCode) {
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

  const openrouterKey = Deno.env.get("OPENROUTER_API_KEY")?.trim();
  if (!openrouterKey) {
    return jsonResponse({ error: "Decider proxy is not configured on server." }, 503);
  }

  try {
    const upstreamRes = await fetch(DECIDER_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${openrouterKey}`,
        "X-Title": "Lockin"
      },
      body: JSON.stringify({
        model: PINNED_MODEL,
        state,
        questions
      })
    });

    const data = await upstreamRes.json().catch(() => ({}));
    if (!upstreamRes.ok) {
      const errMsg =
        data?.error?.message ||
        data?.message ||
        `Upstream OpenRouter HTTP ${upstreamRes.status}`;
      return jsonResponse({ error: errMsg }, upstreamRes.status);
    }

    return jsonResponse({
      model: data?.model || PINNED_MODEL,
      answers: data?.answers || {},
      usage: data?.usage || null
    });
  } catch (err) {
    return jsonResponse(
      { error: err instanceof Error ? err.message : "Upstream Decider request failed." },
      502
    );
  }
});
