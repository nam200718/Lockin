import test from 'node:test';
import assert from 'node:assert/strict';
import * as pomodoroModule from '../src/core/pomodoro.js';
import * as sessionModule from '../src/core/session.js';

const {
  buildPomodoroPhases,
  getActivePhase,
  getPhaseRemainingMs,
  isBlockingEnforced,
  isBreakPhase,
  normalizePomodoroConfig,
  skipCurrentBreak
} = pomodoroModule;

const { createSession } = sessionModule;

const sampleTasks = [{ id: 't1', text: 'Ship Pomodoro feature', completed: false }];

test('normalizePomodoroConfig validates defaults and rejects out-of-range inputs', () => {
  const defaults = normalizePomodoroConfig({});
  assert.deepEqual(defaults, {
    workMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    cycles: 4,
    longBreakInterval: 4
  });

  assert.throws(() => normalizePomodoroConfig({ workMinutes: 2 }));
  assert.throws(() => normalizePomodoroConfig({ workMinutes: 120 }));
  assert.throws(() => normalizePomodoroConfig({ shortBreakMinutes: 0 }));
  assert.throws(() => normalizePomodoroConfig({ cycles: 10 }));
});

test('buildPomodoroPhases builds alternating focus/break phases and inserts long breaks', () => {
  const start = 1_700_000_000_000;
  // 4 cycles with interval 4 -> F1, B1(short), F2, B2(short), F3, B3(short), F4 (7 phases)
  const fourRound = buildPomodoroPhases(
    { workMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, cycles: 4, longBreakInterval: 4 },
    start
  );
  assert.equal(fourRound.phases.length, 7);
  assert.equal(fourRound.totalFocusMinutes, 100);
  assert.equal(fourRound.totalBreakMinutes, 15);
  assert.equal(fourRound.endsAt, start + 115 * 60_000);
  assert.deepEqual(
    fourRound.phases.map((p) => p.type),
    ['focus', 'short_break', 'focus', 'short_break', 'focus', 'short_break', 'focus']
  );

  // 5 cycles with interval 4 -> break after round 4 is long_break
  const fiveRound = buildPomodoroPhases(
    { workMinutes: 25, shortBreakMinutes: 5, longBreakMinutes: 15, cycles: 5, longBreakInterval: 4 },
    start
  );
  assert.equal(fiveRound.phases.length, 9);
  assert.equal(fiveRound.phases[7].type, 'long_break');
  assert.equal(fiveRound.phases[7].durationMinutes, 15);
  assert.equal(fiveRound.totalFocusMinutes, 125);
  assert.equal(fiveRound.totalBreakMinutes, 30);
});

test('createSession in pomodoro mode enforces mandatory To-Do task requirement', () => {
  assert.throws(() =>
    createSession({
      tasks: [],
      mode: 'pomodoro',
      pomodoroConfig: { workMinutes: 25, shortBreakMinutes: 5, cycles: 2 },
      now: 1000
    })
  );

  const sess = createSession({
    tasks: sampleTasks,
    mode: 'pomodoro',
    pomodoroConfig: { workMinutes: 25, shortBreakMinutes: 5, cycles: 2 },
    now: 1000
  });
  assert.equal(sess.mode, 'pomodoro');
  assert.equal(sess.focusMinutes, 50);
  assert.equal(sess.totalDurationMinutes, 55);
  assert.equal(sess.phases.length, 3);
});

test('isBlockingEnforced temporarily unblocks during Pomodoro break and re-engages on next focus round', () => {
  const start = 1_700_000_000_000;
  const sess = createSession({
    tasks: sampleTasks,
    mode: 'pomodoro',
    pomodoroConfig: { workMinutes: 25, shortBreakMinutes: 5, cycles: 2 },
    now: start
  });

  // Focus Round 1 (0..25m): blocking enforced
  const tFocus1 = start + 10 * 60_000;
  assert.equal(isBlockingEnforced(sess, tFocus1), true);
  assert.equal(getActivePhase(sess, tFocus1).type, 'focus');
  assert.equal(getPhaseRemainingMs(sess, tFocus1), 15 * 60_000);

  // Scheduled Break 1 (25m..30m): temporarily unblocked
  const tBreak1 = start + 26 * 60_000;
  assert.equal(isBlockingEnforced(sess, tBreak1), false);
  const breakPhase = getActivePhase(sess, tBreak1);
  assert.equal(isBreakPhase(breakPhase), true);
  assert.equal(getPhaseRemainingMs(sess, tBreak1), 4 * 60_000);

  // Focus Round 2 (30m..55m): blocking automatically re-engages
  const tFocus2 = start + 31 * 60_000;
  assert.equal(isBlockingEnforced(sess, tFocus2), true);
  assert.equal(getActivePhase(sess, tFocus2).cycle, 2);

  // After session ends (55m+): unblocked
  assert.equal(isBlockingEnforced(sess, start + 55 * 60_000), false);
  assert.equal(getActivePhase(sess, start + 55 * 60_000), null);
});

test('skipCurrentBreak ends scheduled break early, preserves focus duration, and throws during focus', () => {
  const start = 1_700_000_000_000;
  const sess = createSession({
    tasks: sampleTasks,
    mode: 'pomodoro',
    pomodoroConfig: { workMinutes: 25, shortBreakMinutes: 5, cycles: 2 },
    now: start
  });

  // Cannot skip during focus (never acts as a snooze)
  assert.throws(() => skipCurrentBreak(sess, start + 5 * 60_000));

  // Skip after 1 min into the 5-min break (saves 4 mins)
  const skipAt = start + 26 * 60_000;
  const updated = skipCurrentBreak(sess, skipAt);

  assert.equal(isBlockingEnforced(updated, skipAt), true);
  const nextFocus = getActivePhase(updated, skipAt);
  assert.equal(nextFocus.type, 'focus');
  assert.equal(nextFocus.cycle, 2);
  assert.equal(nextFocus.startsAt, skipAt);
  assert.equal(nextFocus.endsAt, skipAt + 25 * 60_000);
  assert.equal(updated.endsAt, sess.endsAt - 4 * 60_000);
});

test('no snooze or pause exists in pomodoro module or pomodoro session state', () => {
  const exportNames = Object.keys(pomodoroModule).map((k) => k.toLowerCase());
  assert.equal(exportNames.some((n) => n.includes('snooze') || n.includes('pause')), false);

  const sess = createSession({
    tasks: sampleTasks,
    mode: 'pomodoro',
    pomodoroConfig: { workMinutes: 25, shortBreakMinutes: 5, cycles: 2 },
    now: 1000
  });
  const keys = Object.keys(sess).map((k) => k.toLowerCase());
  assert.equal(keys.some((k) => k.includes('snooze') || k.includes('pause')), false);
});
