import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createLeaderboardClient,
  generateLeaderboardIdentity,
  signLeaderboardRequest,
  validateHandle
} from '../src/core/leaderboard.js';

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
  await client.startRemoteSession(identity, { mode: 'pomodoro', plannedFocusMinutes: 50 });
  await client.completeRemoteSession(identity, { sessionId: 'sess-uuid-1' });
  await client.fetchLeaderboard(identity, 'daily');
  await client.deleteAccount(identity);

  assert.equal(capturedBodies.length, 5);
  const serialized = JSON.stringify(capturedBodies).toLowerCase();
  for (const forbiddenKey of ['url', 'hostname', 'domain', 'title', 'tasks', 'tasksnapshot']) {
    assert.equal(serialized.includes(`"${forbiddenKey}"`), false);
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
