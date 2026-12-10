import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const BADGE_MILESTONES = [1, 3, 7, 14, 30, 100];
const HANDLE_REGEX = /^[A-Za-z0-9_]{3,24}$/;
const REPLAY_WINDOW_MS = 300_000;
const DAILY_CAP_MINUTES = 960;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, apikey, authorization"
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
}

function base64UrlToBytes(str: string): Uint8Array {
  const normalized = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveDeviceId(publicKeyJwk: JsonWebKey): Promise<string> {
  const thumbInput = new TextEncoder().encode(`${publicKeyJwk.x}.${publicKeyJwk.y}`);
  const digest = await crypto.subtle.digest("SHA-256", thumbInput);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function verifyRequestSignature(params: {
  action: string;
  deviceId: string;
  timestamp: number;
  signature: string;
  payload: unknown;
  publicKeyJwk: JsonWebKey;
}): Promise<boolean> {
  try {
    const now = Date.now();
    if (!Number.isFinite(params.timestamp) || Math.abs(now - params.timestamp) > REPLAY_WINDOW_MS) {
      return false;
    }

    const message = `${params.action}:${params.deviceId}:${params.timestamp}:${JSON.stringify(params.payload ?? {})}`;
    const msgBytes = new TextEncoder().encode(message);
    const sigBytes = base64UrlToBytes(params.signature);

    const key = await crypto.subtle.importKey(
      "jwk",
      params.publicKeyJwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );

    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      sigBytes,
      msgBytes
    );
  } catch {
    return false;
  }
}

function toUtcDateKey(ms = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function addUtcDays(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function diffUtcDays(a: string, b: string): number {
  const [yA, mA, dA] = a.split("-").map(Number);
  const [yB, mB, dB] = b.split("-").map(Number);
  return Math.round((Date.UTC(yB, mB - 1, dB) - Date.UTC(yA, mA - 1, dA)) / 86_400_000);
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
  if (!supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Server misconfigured" }, 500);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });

  let body: {
    action?: string;
    deviceId?: string;
    timestamp?: number;
    signature?: string;
    payload?: Record<string, unknown>;
  };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }

  const action = String(body?.action || "");
  const deviceId = String(body?.deviceId || "");
  const timestamp = Number(body?.timestamp);
  const signature = String(body?.signature || "");
  const payload = (body?.payload && typeof body.payload === "object") ? body.payload : {};

  if (!action || !/^[0-9a-f]{16}$/.test(deviceId) || !signature) {
    return jsonResponse({ error: "Missing authentication parameters" }, 400);
  }

  // --- REGISTER ---
  if (action === "register") {
    const handle = String(payload.handle || "").trim();
    const publicKeyJwk = payload.publicKeyJwk as JsonWebKey | undefined;
    if (!HANDLE_REGEX.test(handle)) {
      return jsonResponse({ error: "Handle must be 3 to 24 letters, numbers, or underscores." }, 400);
    }
    if (!publicKeyJwk || publicKeyJwk.kty !== "EC" || publicKeyJwk.crv !== "P-256" || !publicKeyJwk.x || !publicKeyJwk.y) {
      return jsonResponse({ error: "Invalid public key." }, 400);
    }

    const derivedId = await deriveDeviceId(publicKeyJwk);
    if (derivedId !== deviceId) {
      return jsonResponse({ error: "Device ID mismatch." }, 401);
    }

    // Never trust private key fields if accidentally supplied
    const sanitizedJwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: String(publicKeyJwk.x),
      y: String(publicKeyJwk.y),
      ext: true
    };

    const sigOk = await verifyRequestSignature({
      action,
      deviceId,
      timestamp,
      signature,
      payload,
      publicKeyJwk: sanitizedJwk
    });
    if (!sigOk) {
      return jsonResponse({ error: "Invalid signature." }, 401);
    }

    const { data: existing } = await admin
      .from("leaderboard_profiles")
      .select("id, handle")
      .eq("device_id", deviceId)
      .maybeSingle();

    if (existing) {
      const { error: updErr } = await admin
        .from("leaderboard_profiles")
        .update({ handle, updated_at: new Date().toISOString() })
        .eq("id", existing.id);
      if (updErr) {
        if (updErr.code === "23505") {
          return jsonResponse({ error: "Handle is already taken." }, 409);
        }
        return jsonResponse({ error: "Failed to update handle." }, 500);
      }
      return jsonResponse({ ok: true, handle });
    }

    const { error: insErr } = await admin.from("leaderboard_profiles").insert({
      device_id: deviceId,
      public_key_jwk: sanitizedJwk,
      handle
    });
    if (insErr) {
      if (insErr.code === "23505") {
        return jsonResponse({ error: "Handle is already taken." }, 409);
      }
      return jsonResponse({ error: "Failed to register profile." }, 500);
    }

    return jsonResponse({ ok: true, handle });
  }

  // --- ALL OTHER ACTIONS REQUIRE REGISTERED DEVICE + VALID SIGNATURE ---
  const { data: profile, error: profErr } = await admin
    .from("leaderboard_profiles")
    .select("id, device_id, public_key_jwk, handle, total_focus_minutes, current_streak, longest_streak, badge_count, last_completed_date")
    .eq("device_id", deviceId)
    .maybeSingle();

  if (profErr || !profile) {
    return jsonResponse({ error: "Device not registered." }, 401);
  }

  const sigOk = await verifyRequestSignature({
    action,
    deviceId,
    timestamp,
    signature,
    payload,
    publicKeyJwk: profile.public_key_jwk as JsonWebKey
  });
  if (!sigOk) {
    return jsonResponse({ error: "Invalid signature." }, 401);
  }

  // --- UPDATE HANDLE ---
  if (action === "update_handle") {
    const handle = String(payload.handle || "").trim();
    if (!HANDLE_REGEX.test(handle)) {
      return jsonResponse({ error: "Handle must be 3 to 24 letters, numbers, or underscores." }, 400);
    }
    const { error: updErr } = await admin
      .from("leaderboard_profiles")
      .update({ handle, updated_at: new Date().toISOString() })
      .eq("id", profile.id);
    if (updErr) {
      if (updErr.code === "23505") {
        return jsonResponse({ error: "Handle is already taken." }, 409);
      }
      return jsonResponse({ error: "Failed to update handle." }, 500);
    }
    return jsonResponse({ ok: true, handle });
  }

  // --- SESSION START ---
  if (action === "session_start") {
    const mode = payload.mode === "pomodoro" ? "pomodoro" : payload.mode === "single" ? "single" : null;
    const planned = Math.round(Number(payload.plannedFocusMinutes));
    if (!mode || !Number.isFinite(planned) || planned < 5 || planned > 720) {
      return jsonResponse({ error: "Invalid session parameters." }, 400);
    }

    // Abandon any leftover active session for this device
    await admin
      .from("leaderboard_sessions")
      .update({ status: "abandoned" })
      .eq("profile_id", profile.id)
      .eq("status", "active");

    const { data: created, error: createErr } = await admin
      .from("leaderboard_sessions")
      .insert({
        profile_id: profile.id,
        mode,
        planned_focus_minutes: planned,
        status: "active"
      })
      .select("id")
      .single();

    if (createErr || !created) {
      return jsonResponse({ error: "Failed to start remote session." }, 500);
    }

    return jsonResponse({ ok: true, sessionId: created.id });
  }

  // --- SESSION COMPLETE (ANTI-CHEAT WALL-CLOCK CHECK) ---
  if (action === "session_complete") {
    const sessionId = String(payload.sessionId || "");
    if (!sessionId) {
      return jsonResponse({ error: "Missing sessionId." }, 400);
    }

    const { data: sess, error: sessErr } = await admin
      .from("leaderboard_sessions")
      .select("id, profile_id, planned_focus_minutes, status, started_at")
      .eq("id", sessionId)
      .eq("profile_id", profile.id)
      .maybeSingle();

    if (sessErr || !sess) {
      return jsonResponse({ error: "Session not found." }, 404);
    }
    if (sess.status !== "active") {
      return jsonResponse({ error: "Session is not active." }, 400);
    }

    const nowMs = Date.now();
    const startedMs = Date.parse(sess.started_at);
    const minRequiredMs = sess.planned_focus_minutes * 60_000 * 0.85;
    if (!Number.isFinite(startedMs) || nowMs - startedMs < minRequiredMs) {
      return jsonResponse({ error: "Elapsed wall-clock time is below required focus duration." }, 400);
    }

    const todayUtc = toUtcDateKey(nowMs);
    const { data: todayRows } = await admin
      .from("leaderboard_sessions")
      .select("verified_focus_minutes")
      .eq("profile_id", profile.id)
      .eq("status", "completed")
      .eq("completed_date", todayUtc);

    const todayTotal = (todayRows || []).reduce(
      (sum, r) => sum + Number(r.verified_focus_minutes || 0),
      0
    );
    if (todayTotal + sess.planned_focus_minutes > DAILY_CAP_MINUTES) {
      return jsonResponse({ error: "Daily focus minute cap reached." }, 429);
    }

    const { error: completeErr } = await admin
      .from("leaderboard_sessions")
      .update({
        status: "completed",
        verified_focus_minutes: sess.planned_focus_minutes,
        completed_at: new Date(nowMs).toISOString(),
        completed_date: todayUtc
      })
      .eq("id", sess.id)
      .eq("status", "active");

    if (completeErr) {
      return jsonResponse({ error: "Failed to complete session." }, 500);
    }

    let nextStreak = profile.current_streak || 0;
    if (!profile.last_completed_date) {
      nextStreak = 1;
    } else {
      const gap = diffUtcDays(String(profile.last_completed_date), todayUtc);
      if (gap === 0) {
        nextStreak = Math.max(1, nextStreak);
      } else if (gap === 1) {
        nextStreak = nextStreak + 1;
      } else if (gap > 1) {
        nextStreak = 1;
      }
    }

    const nextLongest = Math.max(profile.longest_streak || 0, nextStreak);
    const nextBadgeCount = BADGE_MILESTONES.filter((m) => nextLongest >= m).length;
    const nextTotalMinutes = (profile.total_focus_minutes || 0) + sess.planned_focus_minutes;

    await admin
      .from("leaderboard_profiles")
      .update({
        total_focus_minutes: nextTotalMinutes,
        current_streak: nextStreak,
        longest_streak: nextLongest,
        badge_count: nextBadgeCount,
        last_completed_date: todayUtc,
        updated_at: new Date(nowMs).toISOString()
      })
      .eq("id", profile.id);

    return jsonResponse({
      ok: true,
      creditedMinutes: sess.planned_focus_minutes,
      totalFocusMinutes: nextTotalMinutes,
      currentStreak: nextStreak,
      badgeCount: nextBadgeCount
    });
  }

  // --- SESSION STOP ---
  if (action === "session_stop") {
    const sessionId = String(payload.sessionId || "");
    if (!sessionId) {
      return jsonResponse({ error: "Missing sessionId." }, 400);
    }

    await admin
      .from("leaderboard_sessions")
      .update({
        status: "stopped_early",
        completed_at: new Date().toISOString()
      })
      .eq("id", sessionId)
      .eq("profile_id", profile.id)
      .eq("status", "active");

    return jsonResponse({ ok: true });
  }

  // --- GET BOARD (STRICT ZERO-LEAK PUBLIC PROJECTION) ---
  if (action === "get_board") {
    const win = payload.window === "daily" || payload.window === "weekly" ? payload.window : "alltime";
    const todayUtc = toUtcDateKey();

    const { data: profiles, error: listErr } = await admin
      .from("leaderboard_profiles")
      .select("id, handle, total_focus_minutes, current_streak, badge_count, last_completed_date");

    if (listErr) {
      return jsonResponse({ error: "Failed to load leaderboard." }, 500);
    }

    const minuteByProfile = new Map<string, number>();

    if (win === "daily" || win === "weekly") {
      const startKey = win === "daily" ? todayUtc : addUtcDays(todayUtc, -6);
      const { data: sessRows, error: sessListErr } = await admin
        .from("leaderboard_sessions")
        .select("profile_id, verified_focus_minutes")
        .eq("status", "completed")
        .gte("completed_date", startKey);

      if (sessListErr) {
        return jsonResponse({ error: "Failed to load session rankings." }, 500);
      }

      for (const r of sessRows || []) {
        const pid = String(r.profile_id);
        minuteByProfile.set(pid, (minuteByProfile.get(pid) || 0) + Number(r.verified_focus_minutes || 0));
      }
    }

    // Effective streak resets display to 0 if last_completed_date is older than yesterday
    const ranked = (profiles || [])
      .map((p) => {
        const focusMinutes = win === "alltime"
          ? Number(p.total_focus_minutes || 0)
          : (minuteByProfile.get(p.id) || 0);
        const gap = p.last_completed_date ? diffUtcDays(String(p.last_completed_date), todayUtc) : 999;
        const effectiveStreak = gap <= 1 ? Number(p.current_streak || 0) : 0;
        return {
          _id: p.id,
          handle: String(p.handle),
          focusMinutes,
          currentStreak: effectiveStreak,
          badgeCount: Number(p.badge_count || 0),
          isSelf: p.id === profile.id
        };
      })
      .sort((a, b) =>
        b.focusMinutes - a.focusMinutes ||
        b.currentStreak - a.currentStreak ||
        a.handle.localeCompare(b.handle)
      );

    // Strip _id completely before returning to client
    const sanitized = ranked.map((entry, idx) => ({
      rank: idx + 1,
      handle: entry.handle,
      focusMinutes: entry.focusMinutes,
      currentStreak: entry.currentStreak,
      badgeCount: entry.badgeCount,
      isSelf: entry.isSelf
    }));

    const selfEntry = sanitized.find((e) => e.isSelf) || null;
    const topRows = sanitized.slice(0, 50);

    return jsonResponse({
      window: win,
      rows: topRows,
      self: selfEntry
    });
  }

  // --- DELETE ACCOUNT ---
  if (action === "delete_account") {
    const { error: delErr } = await admin
      .from("leaderboard_profiles")
      .delete()
      .eq("id", profile.id);

    if (delErr) {
      return jsonResponse({ error: "Failed to delete leaderboard account." }, 500);
    }
    return jsonResponse({ ok: true, deleted: true });
  }

  return jsonResponse({ error: "Unsupported action." }, 400);
});
