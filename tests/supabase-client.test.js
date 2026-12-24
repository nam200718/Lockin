import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupabaseClient } from '../src/core/supabase-client.js';

test('supabase-client handles username signup, login, auto token refresh, and signed proof URL', async () => {
  let stored = null;
  const calls = [];

  const fetchFn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
    if (url.includes('/functions/v1/auth-username')) {
      return new Response(
        JSON.stringify({
          ok: true,
          session: {
            access_token: 'tok_initial',
            refresh_token: 'ref_initial',
            expires_at: Math.floor(Date.now() / 1000) + 10
          },
          profile: { id: 'u1', username: 'alice', short_code: 'LK123456' },
          contact: { contact_handle: '0912345678', contact_type: 'phone' }
        }),
        { status: 200 }
      );
    }
    if (url.includes('/auth/v1/token?grant_type=refresh_token')) {
      return new Response(
        JSON.stringify({
          access_token: 'tok_refreshed',
          refresh_token: 'ref_next',
          expires_at: Math.floor(Date.now() / 1000) + 3600
        }),
        { status: 200 }
      );
    }
    if (url.includes('/rest/v1/rpc/create_study_room')) {
      return new Response(
        JSON.stringify({ id: 'r1', room_code: 'ABCD1234', topic: 'Exam Prep' }),
        { status: 200 }
      );
    }
    if (url.includes('/storage/v1/object/sign/study-proofs/')) {
      return new Response(
        JSON.stringify({ signedURL: '/object/sign/study-proofs/ABCD1234/u1/p.jpg?token=xyz' }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  const client = createSupabaseClient({
    supabaseUrl: 'https://demo.supabase.co',
    publishableKey: 'sb_publishable_demo',
    fetchFn,
    getSession: async () => stored,
    setSession: async (s) => { stored = s; }
  });

  const sess = await client.signup({ username: 'alice', password: 'password123', contactHandle: '0912345678', contactType: 'phone' });
  assert.equal(sess.profile.username, 'alice');
  assert.equal(stored.access_token, 'tok_initial');

  // Expiring token triggers refresh before RPC call
  const room = await client.createStudyRoom('Exam Prep', 'friends');
  assert.equal(room.room_code, 'ABCD1234');
  assert.equal(stored.access_token, 'tok_refreshed');
  const rpcCall = calls.find((c) => c.url.includes('/rpc/create_study_room'));
  assert.equal(rpcCall.headers.Authorization, 'Bearer tok_refreshed');

  const signed = await client.createSignedProofUrl('ABCD1234/u1/p.jpg', 900);
  assert.equal(signed, 'https://demo.supabase.co/storage/v1/object/sign/study-proofs/ABCD1234/u1/p.jpg?token=xyz');
});
