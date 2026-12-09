import test from 'node:test';
import assert from 'node:assert/strict';
import * as sessionModule from '../src/core/session.js';

const {
  canStartSession,
  completeSession,
  createSession,
  getActiveTasks,
  getRemainingMs,
  isSessionActive,
  stopSessionEarly
} = sessionModule;

test('canStartSession enforces at least one incomplete task before starting', () => {
  assert.equal(canStartSession([]).ok, false);
  assert.equal(canStartSession([{ id: '1', text: 'Done', completed: true }]).ok, false);
  assert.equal(canStartSession([{ id: '1', text: '   ', completed: false }]).ok, false);

  const okCheck = canStartSession([
    { id: '1', text: 'Done task', completed: true },
    { id: '2', text: 'Write API tests', completed: false }
  ]);
  assert.equal(okCheck.ok, true);
  assert.equal(getActiveTasks([{ id: '2', text: 'Write API tests', completed: false }]).length, 1);
});

test('createSession rejects empty tasks and invalid durations', () => {
  assert.throws(() => createSession({ tasks: [], durationMinutes: 25, now: 1000 }));
  assert.throws(() =>
    createSession({
      tasks: [{ id: '1', text: 'Study', completed: false }],
      durationMinutes: 2,
      now: 1000
    })
  );
  assert.throws(() =>
    createSession({
      tasks: [{ id: '1', text: 'Study', completed: false }],
      durationMinutes: 500,
      now: 1000
    })
  );
});

test('session lifecycle: active -> completeSession and active -> stopSessionEarly', () => {
  const now = 1_700_000_000_000;
  const session = createSession({
    tasks: [{ id: '1', text: 'Implement classifier', completed: false }],
    durationMinutes: 25,
    now
  });

  assert.equal(session.status, 'active');
  assert.equal(isSessionActive(session, now + 60_000), true);
  assert.equal(getRemainingMs(session, now + 60_000), 24 * 60_000);
  assert.equal(isSessionActive(session, session.endsAt), false);

  const completed = completeSession(session, session.endsAt + 5000);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.endedAt, session.endsAt);

  const stopped = stopSessionEarly(session, now + 10 * 60_000);
  assert.equal(stopped.status, 'stopped_early');
  assert.equal(stopped.elapsedMinutes, 10);
});

test('no snooze or pause functionality exists on session module or session state', () => {
  const exportNames = Object.keys(sessionModule).map((k) => k.toLowerCase());
  assert.equal(exportNames.some((n) => n.includes('snooze') || n.includes('pause')), false);

  const session = createSession({
    tasks: [{ id: '1', text: 'Focus', completed: false }],
    durationMinutes: 25,
    now: 1000
  });
  const keys = Object.keys(session).map((k) => k.toLowerCase());
  assert.equal(keys.some((k) => k.includes('snooze') || k.includes('pause')), false);
});
