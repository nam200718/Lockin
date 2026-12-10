import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './leaderboard-config.js';

const HANDLE_REGEX = /^[A-Za-z0-9_]{3,24}$/;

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

  const thumbInput = new TextEncoder().encode(`${publicKeyJwk.x}.${publicKeyJwk.y}`);
  const digest = await cryptoRef.subtle.digest('SHA-256', thumbInput);
  const deviceId = Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  return {
    deviceId,
    publicKeyJwk,
    privateKeyJwk,
    createdAt: Date.now()
  };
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

    async startRemoteSession(identity, { mode, plannedFocusMinutes }) {
      const safeMode = mode === 'pomodoro' ? 'pomodoro' : 'single';
      const safeMins = Math.round(Number(plannedFocusMinutes));
      return await callSigned('session_start', identity, {
        mode: safeMode,
        plannedFocusMinutes: safeMins
      });
    },

    async completeRemoteSession(identity, { sessionId }) {
      return await callSigned('session_complete', identity, {
        sessionId: String(sessionId)
      });
    },

    async stopRemoteSession(identity, { sessionId }) {
      return await callSigned('session_stop', identity, {
        sessionId: String(sessionId)
      });
    },

    async fetchLeaderboard(identity, windowName = 'weekly') {
      const win = windowName === 'daily' || windowName === 'alltime' ? windowName : 'weekly';
      return await callSigned('get_board', identity, { window: win });
    },

    async deleteAccount(identity) {
      return await callSigned('delete_account', identity, {});
    }
  };
}
