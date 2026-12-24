import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.4";

const BASELINE_STUN_SERVERS = [
  {
    urls: [
      "stun:stun.l.google.com:19302",
      "stun:stun1.l.google.com:19302",
      "stun:stun.cloudflare.com:3478"
    ]
  }
];

const TTL_SECONDS = 3600;
const TURN_TIMEOUT_MS = 5000;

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

function extractBearerToken(req: Request): string {
  const auth = req.headers.get("authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function fetchCloudflareTurnServers(): Promise<Array<Record<string, unknown>> | null> {
  const tokenId = Deno.env.get("CLOUDFLARE_TURN_TOKEN_ID")?.trim();
  const apiToken = Deno.env.get("CLOUDFLARE_TURN_API_TOKEN")?.trim();
  if (!tokenId || !apiToken) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiToken}`
        },
        signal: controller.signal,
        body: JSON.stringify({ ttl: TTL_SECONDS })
      }
    );
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (Array.isArray(data?.iceServers) && data.iceServers.length > 0) {
      return data.iceServers;
    }
    if (data?.iceServers && typeof data.iceServers === "object") {
      return [data.iceServers];
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function getGenericTurnServer(): Record<string, unknown> | null {
  const rawUrls = Deno.env.get("TURN_URLS")?.trim();
  const username = Deno.env.get("TURN_USERNAME")?.trim();
  const credential = Deno.env.get("TURN_CREDENTIAL")?.trim();
  if (!rawUrls || !username || !credential) return null;

  const urls = rawUrls
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  if (urls.length === 0) return null;

  return { urls, username, credential };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey =
    Deno.env.get("SUPABASE_ANON_KEY") ||
    Deno.env.get("SUPABASE_PUBLISHABLE_KEY") ||
    req.headers.get("apikey") ||
    "";

  if (!supabaseUrl || !anonKey) {
    return jsonResponse({ error: "Server misconfigured." }, 500);
  }

  const token = extractBearerToken(req);
  if (!token) {
    return jsonResponse({ error: "Missing authorization token." }, 401);
  }

  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: userData, error: authErr } = await authClient.auth.getUser(token);
  if (authErr || !userData?.user?.id) {
    return jsonResponse({ error: "Invalid or expired session token." }, 401);
  }

  const iceServers: Array<Record<string, unknown>> = [...BASELINE_STUN_SERVERS];
  let hasTurn = false;

  const cfServers = await fetchCloudflareTurnServers();
  if (cfServers && cfServers.length > 0) {
    iceServers.push(...cfServers);
    hasTurn = true;
  }

  const genericTurn = getGenericTurnServer();
  if (genericTurn) {
    iceServers.push(genericTurn);
    hasTurn = true;
  }

  return jsonResponse({
    ok: true,
    iceServers,
    hasTurn,
    ttlSeconds: TTL_SECONDS
  });
});
