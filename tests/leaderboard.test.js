import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLocalBackfillSessions,
  createLeaderboardClient,
  exportRecoveryKey,
  generateLeaderboardIdentity,
  parseRecoveryKey,
  signLeaderboardRequest,
  validateHandle
} from '../src/core/leaderboard.js';
import { getAllState, saveLeaderboardDevice, saveLeaderboardState } from '../src/core/storage.js';
import { STORAGE_KEYS } from '../src/core/constants.js';

test('validateHandle enforces 3 to 24 alphanumeric/underscore characters', () => {
  assert.equal(validateHandle('ab').ok, false);
  assert.equal(validateHandle('user name').ok, false);
  assert.equal(validateHandle('user@name').ok, false);
  assert.equal(validateHandle('a'.repeat(25)).ok, false);

  const valid = validateHandle('  Khanh_Nam_01  ');
  assert.equal(valid.ok, true);
  assert.equal(valid.handle, 'Khanh_Nam_01');
});

test('generateLeaderboardIdentity and signLeaderboardRequest produce valid ECDSA P-256 signatures', async () => {
  const id = await generateLeaderboardIdentity();
  assert.match(id.deviceId, /^[0-9a-f]{16}$/);
  assert.equal(id.publicKeyJwk.kty, 'EC');
  assert.equal(id.publicKeyJwk.crv, 'P-256');

  const signed = await signLeaderboardRequest({
    action: 'get_board',
    deviceId: id.deviceId,
    privateKeyJwk: id.privateKeyJwk,
    payload: { window: 'weekly' },
    timestamp: 1_700_000_000_000
  });

  const normalized = signed.signature.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const sigBytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) sigBytes[i] = binary.charCodeAt(i);

  const pubKey = await crypto.subtle.importKey(
    'jwk',
    id.publicKeyJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );

  const msg = new TextEncoder().encode(
    `get_board:${id.deviceId}:1700000000000:${JSON.stringify({ window: 'weekly' })}`
  );
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pubKey, sigBytes, msg);
  assert.equal(ok, true);
});

test('leaderboard client never sends URLs, domains, page titles, or To-Do tasks', async () => {
  const identity = await generateLeaderboardIdentity();
  const capturedBodies = [];

  const mockFetch = async (_url, opts) => {
    const parsed = JSON.parse(opts.body);
    capturedBodies.push(parsed);
    if (parsed.action === 'session_start') {
      return { ok: true, json: async () => ({ ok: true, sessionId: 'sess-uuid-1' }) };
    }
    return {
      ok: true,
      json: async () => ({ ok: true, handle: 'FocusUser', rows: [], self: null })
    };
  };

  const client = createLeaderboardClient({
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'sb_publishable_test',
    fetchFn: mockFetch
  });

  await client.register(identity, 'FocusUser');
  await client.startRemoteSession(identity, {
    mode: 'pomodoro',
    plannedFocusMinutes: 50,
    clientSessionId: 'sess_1'
  });
  await client.completeRemoteSession(identity, {
    sessionId: 'sess-uuid-1',
    clientSessionId: 'sess_1',
    completedDate: '2026-12-10'
  });
  await client.syncCompletedSessions(identity, [
    { clientSessionId: 'local_day_2026-12-09', mode: 'single', focusMinutes: 25, completedDate: '2026-12-09' }
  ]);
  await client.fetchLeaderboard(identity, 'daily', '2026-12-10');
  await client.deleteAccount(identity);

  assert.equal(capturedBodies.length, 6);
  const serialized = JSON.stringify(capturedBodies).toLowerCase();
  for (const forbiddenKey of ['url', 'hostname', 'domain', 'title', 'tasks', 'tasksnapshot']) {
    assert.equal(serialized.includes(`"${forbiddenKey}"`), false);
  }
});

test('exportRecoveryKey and parseRecoveryKey round-trip and reject tampering', async () => {
  const identity = await generateLeaderboardIdentity();
  const key = exportRecoveryKey(identity, 'Focus_User_9');
  assert.match(key, /^lockin_key_[A-Za-z0-9_-]+$/);

  const restored = await parseRecoveryKey(key);
  assert.equal(restored.handle, 'Focus_User_9');
  assert.equal(restored.identity.deviceId, identity.deviceId);
  assert.equal(restored.identity.publicKeyJwk.x, identity.publicKeyJwk.x);
  assert.equal(restored.identity.privateKeyJwk.d, identity.privateKeyJwk.d);

  // Tamper with a character inside payload
  const tampered = `${key.slice(0, -3)}${key.endsWith('A') ? 'B' : 'A'}==`;
  await assert.rejects(() => parseRecoveryKey(tampered));
  await assert.rejects(() => parseRecoveryKey('invalid_prefix_abc'), /Invalid recovery key format/);
});

test('buildLocalBackfillSessions filters <5m, caps at 960m/day, splits >240m cleanly, and leaks nothing', () => {
  const streak = {
    dailyHistory: {
      '2026-12-01': { sessions: 1, minutes: 3 },       // skipped (<5m)
      '2026-12-02': { sessions: 1, minutes: 242 },     // split into 237 + 5
      '2026-12-03': { sessions: 5, minutes: 1100 },    // capped at 960 -> 4 * 240
      '2026-12-04': { sessions: 1, minutes: 45 }       // skipped via syncedDates
    }
  };

  const items = buildLocalBackfillSessions(streak, ['2026-12-04']);
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((x) => [x.clientSessionId, x.completedDate, x.focusMinutes]),
    [
      ['local_day_2026-12-02', '2026-12-02', 237],
      ['local_day_2026-12-02_p2', '2026-12-02', 5],
      ['local_day_2026-12-03', '2026-12-03', 240],
      ['local_day_2026-12-03_p2', '2026-12-03', 240],
      ['local_day_2026-12-03_p3', '2026-12-03', 240],
      ['local_day_2026-12-03_p4', '2026-12-03', 240]
    ]
  );

  const serialized = JSON.stringify(items).toLowerCase();
  for (const forbiddenKey of ['url', 'hostname', 'domain', 'title', 'tasks']) {
    assert.equal(serialized.includes(`"${forbiddenKey}"`), false);
  }
});

test('getAllState restores leaderboard identity from chrome.storage.sync when local storage is empty', async () => {
  const prevChrome = globalThis.chrome;
  const localBacking = {};
  const syncBacking = {};

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of keys) out[k] = localBacking[k];
          return out;
        },
        async set(obj) {
          Object.assign(localBacking, obj);
        }
      },
      sync: {
        async get(keys) {
          const out = {};
          for (const k of keys) out[k] = syncBacking[k];
          return out;
        },
        async set(obj) {
          Object.assign(syncBacking, obj);
        }
      }
    }
  };

  try {
    const identity = await generateLeaderboardIdentity();
    await saveLeaderboardDevice(identity);
    await saveLeaderboardState({ optedIn: true, handle: 'SyncedUser', historySynced: true });

    // Simulate local storage wiped on extension reload while sync storage survives
    delete localBacking[STORAGE_KEYS.LEADERBOARD_DEVICE];
    delete localBacking[STORAGE_KEYS.LEADERBOARD];

    const restored = await getAllState();
    assert.equal(restored.leaderboard.optedIn, true);
    assert.equal(restored.leaderboard.handle, 'SyncedUser');
    assert.equal(restored.leaderboardDevice.deviceId, identity.deviceId);
    assert.equal(localBacking[STORAGE_KEYS.LEADERBOARD_DEVICE].deviceId, identity.deviceId);
  } finally {
    globalThis.chrome = prevChrome;
  }
});

test('leaderboard client surfaces server error messages cleanly', async () => {
  const identity = await generateLeaderboardIdentity();
  const mockFetch = async () => ({
    ok: false,
    status: 409,
    json: async () => ({ error: 'Handle is already taken.' })
  });

  const client = createLeaderboardClient({
    supabaseUrl: 'https://example.supabase.co',
    publishableKey: 'sb_publishable_test',
    fetchFn: mockFetch
  });

  await assert.rejects(
    () => client.register(identity, 'TakenHandle'),
    /Handle is already taken\./
  );
});
