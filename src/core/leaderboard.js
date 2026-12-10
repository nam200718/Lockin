import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './leaderboard-config.js';

const HANDLE_REGEX = /^[A-Za-z0-9_]{3,24}$/;
const RECOVERY_KEY_PREFIX = 'lockin_key_';
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BACKFILL_SESSION_MINUTES = 240;
const DAILY_CAP_MINUTES = 960;

function getCrypto(cryptoApi = globalThis.crypto) {
  if (!cryptoApi?.subtle) {
    throw new Error('Web Crypto SubtleCrypto API is unavailable.');
  }
  return cryptoApi;
}

function bytesToBase64Url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i++) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(str) {
  const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function deriveDeviceIdFromJwk(publicKeyJwk, cryptoApi = globalThis.crypto) {
  const cryptoRef = getCrypto(cryptoApi);
  const thumbInput = new TextEncoder().encode(`${publicKeyJwk.x}.${publicKeyJwk.y}`);
  const digest = await cryptoRef.subtle.digest('SHA-256', thumbInput);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Validates a public leaderboard handle (3-24 alphanumeric/underscore characters).
 * @param {string} rawHandle
 */
export function validateHandle(rawHandle) {
  const handle = String(rawHandle || '').trim();
  if (!HANDLE_REGEX.test(handle)) {
    return {
      ok: false,
      error: 'Handle must be 3 to 24 letters, numbers, or underscores.'
    };
  }
  return { ok: true, handle };
}

/**
 * Generates an ECDSA P-256 device identity for leaderboard request signing.
 * Private key never leaves chrome.storage.local.
 * @param {Crypto} [cryptoApi=globalThis.crypto]
 */
export async function generateLeaderboardIdentity(cryptoApi = globalThis.crypto) {
  const cryptoRef = getCrypto(cryptoApi);
  const keyPair = await cryptoRef.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );

  const [publicKeyJwk, privateKeyJwk] = await Promise.all([
    cryptoRef.subtle.exportKey('jwk', keyPair.publicKey),
    cryptoRef.subtle.exportKey('jwk', keyPair.privateKey)
  ]);

  const deviceId = await deriveDeviceIdFromJwk(publicKeyJwk, cryptoRef);

  return {
    deviceId,
    publicKeyJwk,
    privateKeyJwk,
    createdAt: Date.now()
  };
}

/**
 * Exports a portable recovery key encoding the user's handle and ECDSA P-256 device identity.
 * @param {object} identity
 * @param {string} handle
 */
export function exportRecoveryKey(identity, handle = '') {
  if (!identity?.deviceId || !identity?.publicKeyJwk || !identity?.privateKeyJwk) {
    throw new Error('Leaderboard device identity is missing.');
  }
  const safeHandle = String(handle || '').trim();
  const payload = {
    v: 1,
    handle: safeHandle,
    deviceId: identity.deviceId,
    publicKeyJwk: identity.publicKeyJwk,
    privateKeyJwk: identity.privateKeyJwk
  };
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${RECOVERY_KEY_PREFIX}${encoded}`;
}

/**
 * Decodes and cryptographically verifies a Lockin leaderboard recovery key.
 * @param {string} rawKey
 * @param {Crypto} [cryptoApi=globalThis.crypto]
 */
export async function parseRecoveryKey(rawKey, cryptoApi = globalThis.crypto) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new Error('Invalid recovery key format.');
  }

  let parsed;
  try {
    const jsonBytes = base64UrlToBytes(trimmed.slice(RECOVERY_KEY_PREFIX.length));
    parsed = JSON.parse(new TextDecoder().decode(jsonBytes));
  } catch {
    throw new Error('Recovery key is corrupted.');
  }

  if (!parsed || parsed.v !== 1) {
    throw new Error('Unsupported recovery key version.');
  }

  const handleCheck = validateHandle(parsed.handle);
  if (!handleCheck.ok) {
    throw new Error('Recovery key contains an invalid handle.');
  }

  const deviceId = String(parsed.deviceId || '');
  const pub = parsed.publicKeyJwk;
  const priv = parsed.privateKeyJwk;
  if (
    !/^[0-9a-f]{16}$/.test(deviceId) ||
    !pub || pub.kty !== 'EC' || pub.crv !== 'P-256' || !pub.x || !pub.y ||
    !priv || priv.kty !== 'EC' || priv.crv !== 'P-256' || !priv.x || !priv.y || !priv.d ||
    pub.x !== priv.x || pub.y !== priv.y
  ) {
    throw new Error('Recovery key cryptographic fields are invalid.');
  }

  const cryptoRef = getCrypto(cryptoApi);
  const derivedId = await deriveDeviceIdFromJwk(pub, cryptoRef);
  if (derivedId !== deviceId) {
    throw new Error('Recovery key verification failed.');
  }

  await cryptoRef.subtle.importKey(
    'jwk',
    priv,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  return {
    handle: handleCheck.handle,
    identity: {
      deviceId,
      publicKeyJwk: pub,
      privateKeyJwk: priv,
      createdAt: Date.now()
    }
  };
}

/**
 * Converts local daily focus history into anonymized sync items (>=5m, capped at 960m/day).
 * Strictly excludes URLs, domains, titles, or tasks.
 * @param {object} streakState
 * @param {string[]|Set<string>} [syncedDates=[]]
 */
export function buildLocalBackfillSessions(streakState, syncedDates = []) {
  const daily = streakState?.dailyHistory;
  if (!daily || typeof daily !== 'object') return [];

  const skipSet = syncedDates instanceof Set ? syncedDates : new Set(syncedDates || []);
  const dateKeys = Object.keys(daily)
    .filter((dk) => DATE_KEY_REGEX.test(dk) && !skipSet.has(dk))
    .sort();

  const items = [];
  for (const dateKey of dateKeys) {
    const rawMins = Math.round(Number(daily[dateKey]?.minutes || 0));
    let remaining = Math.min(DAILY_CAP_MINUTES, rawMins);
    if (!Number.isFinite(remaining) || remaining < 5) continue;

    let part = 1;
    while (remaining >= 5) {
      let chunk;
      if (remaining <= MAX_BACKFILL_SESSION_MINUTES) {
        chunk = remaining;
      } else {
        const leftover = remaining - MAX_BACKFILL_SESSION_MINUTES;
        chunk = leftover < 5 ? remaining - 5 : MAX_BACKFILL_SESSION_MINUTES;
      }
      items.push({
        clientSessionId: part === 1 ? `local_day_${dateKey}` : `local_day_${dateKey}_p${part}`,
        mode: 'single',
        focusMinutes: chunk,
        completedDate: dateKey
      });
      remaining -= chunk;
      part += 1;
    }
  }

  return items;
}

/**
 * Signs a canonical leaderboard API request body using ECDSA P-256 + SHA-256.
 */
export async function signLeaderboardRequest({
  action,
  deviceId,
  privateKeyJwk,
  payload = {},
  timestamp = Date.now(),
  cryptoApi = globalThis.crypto
}) {
  const cryptoRef = getCrypto(cryptoApi);
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const message = `${action}:${deviceId}:${timestamp}:${JSON.stringify(safePayload)}`;
  const msgBytes = new TextEncoder().encode(message);

  const privateKey = await cryptoRef.subtle.importKey(
    'jwk',
    privateKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const signatureBuf = await cryptoRef.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    msgBytes
  );

  return {
    action,
    deviceId,
    timestamp,
    signature: bytesToBase64Url(new Uint8Array(signatureBuf)),
    payload: safePayload
  };
}

/**
 * Creates a privacy-preserving leaderboard client communicating solely with the
 * hardened Supabase Edge Function. Never transmits URLs, domains, titles, or tasks.
 */
export function createLeaderboardClient({
  supabaseUrl = SUPABASE_URL,
  publishableKey = SUPABASE_PUBLISHABLE_KEY,
  fetchFn = globalThis.fetch,
  cryptoApi = globalThis.crypto
} = {}) {
  const endpoint = `${String(supabaseUrl).replace(/\/+$/, '')}/functions/v1/leaderboard`;

  async function callSigned(action, identity, payload = {}) {
    if (!identity?.deviceId || !identity?.privateKeyJwk) {
      throw new Error('Leaderboard device identity is missing.');
    }
    if (typeof fetchFn !== 'function') {
      throw new Error('Fetch API unavailable.');
    }

    const signedBody = await signLeaderboardRequest({
      action,
      deviceId: identity.deviceId,
      privateKeyJwk: identity.privateKeyJwk,
      payload,
      cryptoApi
    });

    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: publishableKey
      },
      body: JSON.stringify(signedBody)
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error || `Leaderboard request failed (${res.status}).`);
    }
    return data;
  }

  return {
    async register(identity, handle) {
      const check = validateHandle(handle);
      if (!check.ok) throw new Error(check.error);
      return await callSigned('register', identity, {
        handle: check.handle,
        publicKeyJwk: identity.publicKeyJwk
      });
    },

    async updateHandle(identity, handle) {
      const check = validateHandle(handle);
      if (!check.ok) throw new Error(check.error);
      return await callSigned('update_handle', identity, {
        handle: check.handle
      });
    },

    async startRemoteSession(identity, { mode, plannedFocusMinutes, clientSessionId }) {
      const safeMode = mode === 'pomodoro' ? 'pomodoro' : 'single';
      const safeMins = Math.round(Number(plannedFocusMinutes));
      const payload = {
        mode: safeMode,
        plannedFocusMinutes: safeMins
      };
      if (clientSessionId) {
        payload.clientSessionId = String(clientSessionId);
      }
      return await callSigned('session_start', identity, payload);
    },

    async completeRemoteSession(identity, { sessionId, clientSessionId, completedDate }) {
      const payload = {
        sessionId: String(sessionId)
      };
      if (clientSessionId) {
        payload.clientSessionId = String(clientSessionId);
      }
      if (completedDate) {
        payload.completedDate = String(completedDate);
      }
      return await callSigned('session_complete', identity, payload);
    },

    async syncCompletedSessions(identity, sessions) {
      const cleanSessions = Array.isArray(sessions)
        ? sessions.map((s) => ({
            clientSessionId: String(s.clientSessionId || ''),
            mode: s.mode === 'pomodoro' ? 'pomodoro' : 'single',
            focusMinutes: Math.round(Number(s.focusMinutes || 0)),
            completedDate: String(s.completedDate || ''),
            ...(Number.isFinite(Number(s.completedAt)) ? { completedAt: Number(s.completedAt) } : {})
          }))
        : [];
      return await callSigned('sync_completed', identity, { sessions: cleanSessions });
    },

    async stopRemoteSession(identity, { sessionId }) {
      return await callSigned('session_stop', identity, {
        sessionId: String(sessionId)
      });
    },

    async fetchLeaderboard(identity, windowName = 'weekly', clientDate = null) {
      const win = windowName === 'daily' || windowName === 'alltime' ? windowName : 'weekly';
      const payload = { window: win };
      if (clientDate) {
        payload.clientDate = String(clientDate);
      }
      return await callSigned('get_board', identity, payload);
    },

    async deleteAccount(identity) {
      return await callSigned('delete_account', identity, {});
    }
  };
}
