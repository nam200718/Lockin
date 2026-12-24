import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ROOM_PARTICIPANTS,
  TALKY_PREFIX,
  buildLockinRoomUrl,
  buildTalkyUrl,
  computeFocusProgress,
  normalizeRoomCode
} from '../src/core/study-room.js';
import { createSession } from '../src/core/session.js';

test('normalizeRoomCode parses raw code, Lockin- prefix, and full Talky URL', () => {
  assert.equal(MAX_ROOM_PARTICIPANTS, 6);
  assert.equal(normalizeRoomCode('abcdefgh').roomCode, 'ABCDEFGH');
  assert.equal(normalizeRoomCode('Lockin-ab23cd45').roomCode, 'AB23CD45');
  assert.equal(normalizeRoomCode('https://talky.io/Lockin-XYZ98765').roomCode, 'XYZ98765');
  assert.equal(normalizeRoomCode('http://talky.io/Lockin-ABCD1234?foo=bar').roomCode, 'ABCD1234');
  assert.equal(normalizeRoomCode('chrome-extension://id/src/room/room.html?room=WXYZ5678').roomCode, 'WXYZ5678');
  assert.equal(normalizeRoomCode('bad').ok, false);
  assert.equal(normalizeRoomCode('ABCD_123').ok, false);
});

test('buildTalkyUrl and buildLockinRoomUrl construct room links', () => {
  assert.equal(buildTalkyUrl('abcd1234'), `${TALKY_PREFIX}ABCD1234`);
  assert.equal(buildLockinRoomUrl('abcd1234'), 'src/room/room.html?room=ABCD1234');
  assert.equal(buildLockinRoomUrl('abcd1234', 'chrome-extension://ext/src/room/room.html'), 'chrome-extension://ext/src/room/room.html?room=ABCD1234');
  assert.throws(() => buildTalkyUrl('!@#'));
  assert.throws(() => buildLockinRoomUrl('!@#'));
});

test('computeFocusProgress reports idle, focusing progress, and break status accurately', () => {
  assert.deepEqual(computeFocusProgress(null), {
    status: 'idle',
    progressPct: 0,
    endsAt: null,
    mode: null
  });

  const now = 1_700_000_000_000;
  const session = createSession({
    tasks: [{ id: 't1', text: 'Study algorithms', completed: false }],
    mode: 'single',
    durationMinutes: 20,
    now
  });
  const mid = computeFocusProgress(session, now + 10 * 60_000);
  assert.equal(mid.status, 'focusing');
  assert.equal(mid.progressPct, 50);
  assert.equal(mid.mode, 'single');
});
