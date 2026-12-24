import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealtimeClient, flattenPresenceState } from '../src/core/supabase-realtime.js';

class MockWebSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    MockWebSocket.instances.push(this);
  }
  send(raw) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  triggerMessage(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
}

test('supabase-realtime joins channel, tracks presence, merges diffs, and relays broadcasts', () => {
  MockWebSocket.instances = [];
  const rt = createRealtimeClient({
    supabaseUrl: 'https://demo.supabase.co',
    publishableKey: 'sb_pub_test',
    accessToken: 'jwt_123',
    WebSocketImpl: MockWebSocket,
    heartbeatMs: 60_000
  });

  const events = [];
  const ch = rt.channel('study_room:ABCD1234', {
    isPrivate: true,
    presenceKey: 'u1'
  });
  ch.on('subscribed', () => events.push('subscribed'));
  ch.on('presence_sync', (list) => events.push({ presence: list.map((x) => x.username) }));
  ch.on('broadcast:cheer', (p) => events.push({ cheer: p.from }));

  ch.subscribe();
  ch.track({ user_id: 'u1', username: 'alice' });

  const sock = MockWebSocket.instances[0];
  sock.triggerOpen();

  const joinFrame = sock.sent.find((f) => f.event === 'phx_join');
  assert.equal(joinFrame.topic, 'realtime:study_room:ABCD1234');
  assert.equal(joinFrame.payload.config.private, true);
  assert.equal(joinFrame.payload.access_token, 'jwt_123');

  sock.triggerMessage({
    topic: 'realtime:study_room:ABCD1234',
    event: 'phx_reply',
    payload: { status: 'ok', response: {} }
  });
  assert.equal(events[0], 'subscribed');
  assert.ok(sock.sent.some((f) => f.event === 'presence'));

  sock.triggerMessage({
    topic: 'realtime:study_room:ABCD1234',
    event: 'presence_state',
    payload: { u1: { metas: [{ phx_ref: '1', username: 'alice' }] } }
  });
  sock.triggerMessage({
    topic: 'realtime:study_room:ABCD1234',
    event: 'presence_diff',
    payload: {
      joins: { u2: { metas: [{ phx_ref: '2', username: 'bob' }] } },
      leaves: {}
    }
  });
  sock.triggerMessage({
    topic: 'realtime:study_room:ABCD1234',
    event: 'broadcast',
    payload: { event: 'cheer', payload: { from: 'bob' } }
  });

  assert.deepEqual(events[1], { presence: ['alice'] });
  assert.deepEqual(events[2], { presence: ['alice', 'bob'] });
  assert.deepEqual(events[3], { cheer: 'bob' });

  assert.equal(flattenPresenceState({ a: { metas: [{ x: 1 }] } }).length, 1);
  rt.disconnect();
});
