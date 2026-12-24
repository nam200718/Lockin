import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const USERNAME_REGEX = /^[A-Za-z0-9_]{3,24}$/;
const SYNTHETIC_DOMAIN = "users.lockin.app";
const SHORT_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ALLOWED_CONTACT_TYPES = new Set([
  "phone",
  "zalo",
  "messenger",
  "facebook",
  "email",
  "telegram",
  "discord",
  "instagram",
  "other"
]);
const PLACEHOLDER_CONTACTS = new Set([
  "none",
  "n/a",
  "na",
  "null",
  "test",
  "testing",
  "asdf",
  "1234",
  "12345",
  "123456",
  "xxx",
  "no",
  "unknown"
]);
const MAX_BODY_BYTES = 16_384;
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization"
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
      if (fresh.length === 0) ipRequestLog.delete(k);
      else ipRequestLog.set(k, fresh);
    }
  }
  return { ok: true };
}

function generateShortCode(): string {
  const randomBytes = new Uint8Array(6);
  crypto.getRandomValues(randomBytes);
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += SHORT_CODE_CHARS[randomBytes[i] % SHORT_CODE_CHARS.length];
  }
  return `LK${suffix}`;
}

function sanitizeContact(rawHandle: unknown, rawType: unknown): {
  ok: boolean;
  empty?: boolean;
  handle?: string;
  type?: string;
  error?: string;
} {
  const handle = String(rawHandle ?? "").trim();
  if (!handle) return { ok: true, empty: true };
  if (handle.length < 3 || handle.length > 200) {
    return { ok: false, error: "Contact handle must be between 3 and 200 characters." };
  }
  if (/^(javascript|data|vbscript|file):/i.test(handle)) {
    return { ok: false, error: "Unsupported contact handle scheme." };
  }
  if (PLACEHOLDER_CONTACTS.has(handle.toLowerCase())) {
    return { ok: false, error: "Please provide a real contact handle." };
  }
  const typeCandidate = String(rawType ?? "other").trim().toLowerCase();
  const type = ALLOWED_CONTACT_TYPES.has(typeCandidate) ? typeCandidate : "other";
  return { ok: true, empty: false, handle, type };
}

function syntheticEmailForUsername(username: string): string {
  return `${username.toLowerCase()}@${SYNTHETIC_DOMAIN}`;
}

function stripSession(session: {
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
  expires_in?: number;
  token_type?: string;
} | null) {
  if (!session?.access_token || !session?.refresh_token) return null;
  return {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at ?? Math.floor(Date.now() / 1000) + (session.expires_in ?? 3600),
    expires_in: session.expires_in ?? 3600,
    token_type: session.token_type || "bearer"
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const anonKey =
    Deno.env.get("SUPABASE_ANON_KEY") ||
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ||
    req.headers.get("apikey") ||
    "";

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    return jsonResponse({ error: "Auth server misconfigured." }, 500);
  }

  const contentLength = Number(req.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return jsonResponse({ error: "Request body too large." }, 413);
  }

  let body: {
    action?: unknown;
    username?: unknown;
    password?: unknown;
    contactHandle?: unknown;
    contactType?: unknown;
  };
  try {
    const rawText = await req.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large." }, 413);
    }
    body = JSON.parse(rawText);
  } catch {
    return jsonResponse({ error: "Invalid JSON body." }, 400);
  }

  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.ok) {
    return jsonResponse(
      { error: "Too many auth attempts. Please wait a moment." },
      429,
      { "Retry-After": String(limit.retryAfterSec || 60) }
    );
  }

  const action = String(body?.action || "").trim().toLowerCase();
  const username = String(body?.username || "").trim();
  const password = String(body?.password || "");

  if (!USERNAME_REGEX.test(username)) {
    return jsonResponse(
      { error: "Username must be 3 to 24 letters, numbers, or underscores." },
      400
    );
  }
  if (password.length < 8 || password.length > 72) {
    return jsonResponse(
      { error: "Password must be between 8 and 72 characters." },
      400
    );
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  const email = syntheticEmailForUsername(username);

  if (action === "signup") {
    const contactCheck = sanitizeContact(body?.contactHandle, body?.contactType);
    if (!contactCheck.ok) {
      return jsonResponse({ error: contactCheck.error || "Invalid contact handle." }, 400);
    }

    const { data: existing } = await admin
      .from("profiles")
      .select("id")
      .eq("username_lower", username.toLowerCase())
      .maybeSingle();

    if (existing) {
      return jsonResponse({ error: "Username is already taken." }, 409);
    }

    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true
    });

    if (createErr || !created?.user?.id) {
      const msg = String(createErr?.message || "").toLowerCase();
      if (msg.includes("already") || msg.includes("exists") || msg.includes("registered")) {
        return jsonResponse({ error: "Username is already taken." }, 409);
      }
      return jsonResponse({ error: "Could not create account." }, 400);
    }

    const userId = created.user.id;
    let profile: Record<string, unknown> | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const shortCode = generateShortCode();
      const { data: inserted, error: profErr } = await admin
        .from("profiles")
        .insert({
          id: userId,
          username,
          short_code: shortCode,
          presence_status: "online",
          last_seen_at: new Date().toISOString()
        })
        .select("id, username, short_code, presence_status, current_focus_started_at, current_focus_ends_at, current_focus_mode, leaderboard_device_id, last_seen_at")
        .single();

      if (!profErr && inserted) {
        profile = inserted;
        break;
      }
      if (profErr?.code === "23505" && String(profErr?.message || "").includes("short_code")) {
        continue;
      }
      await admin.auth.admin.deleteUser(userId).catch(() => {});
      if (profErr?.code === "23505") {
        return jsonResponse({ error: "Username is already taken." }, 409);
      }
      return jsonResponse({ error: "Failed to initialize profile." }, 500);
    }

    if (!profile) {
      await admin.auth.admin.deleteUser(userId).catch(() => {});
      return jsonResponse({ error: "Failed to allocate Friend ID." }, 500);
    }

    let contact: { contact_handle: string; contact_type: string } | null = null;
    if (!contactCheck.empty && contactCheck.handle) {
      const { data: insertedContact } = await admin
        .from("user_contacts")
        .upsert({
          user_id: userId,
          contact_handle: contactCheck.handle,
          contact_type: contactCheck.type || "other",
          updated_at: new Date().toISOString()
        })
        .select("contact_handle, contact_type")
        .single();
      contact = insertedContact || null;
    }

    const { data: signedIn, error: signErr } = await authClient.auth.signInWithPassword({
      email,
      password
    });

    const session = stripSession(signedIn?.session ?? null);
    if (signErr || !session) {
      return jsonResponse({ error: "Account created, please sign in." }, 201);
    }

    return jsonResponse({
      ok: true,
      session,
      profile,
      contact
    });
  }

  if (action === "login") {
    const { data: signedIn, error: signErr } = await authClient.auth.signInWithPassword({
      email,
      password
    });

    const session = stripSession(signedIn?.session ?? null);
    if (signErr || !session || !signedIn?.user?.id) {
      return jsonResponse({ error: "Invalid username or password." }, 401);
    }

    const userId = signedIn.user.id;
    const { data: profile } = await admin
      .from("profiles")
      .update({
        presence_status: "online",
        last_seen_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      })
      .eq("id", userId)
      .select("id, username, short_code, presence_status, current_focus_started_at, current_focus_ends_at, current_focus_mode, leaderboard_device_id, last_seen_at")
      .single();

    if (!profile) {
      return jsonResponse({ error: "Account profile is missing." }, 404);
    }

    const { data: contact } = await admin
      .from("user_contacts")
      .select("contact_handle, contact_type")
      .eq("user_id", userId)
      .maybeSingle();

    return jsonResponse({
      ok: true,
      session,
      profile,
      contact: contact || null
    });
  }

  return jsonResponse({ error: "Unsupported auth action." }, 400);
});
