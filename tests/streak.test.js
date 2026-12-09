import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialStreakState,
  diffDays,
  getEffectiveStreak,
  getRecentDaysActivity,
  recordCompletedSession,
  recordEarlyStop,
  toLocalDateKey
} from '../src/core/streak.js';

function localDate(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour, 0, 0, 0);
}

test('initial streak state starts at zero', () => {
  const state = createInitialStreakState();
  const eff = getEffectiveStreak(state, localDate(2026, 5, 1));
  assert.equal(eff.currentStreak, 0);
  assert.equal(eff.longestStreak, 0);
  assert.equal(eff.completedToday, false);
  assert.equal(eff.atRisk, false);
  assert.equal(eff.nextMilestone, 1);
});

test('completing first session sets streak to 1 and increments same-day totals without inflating streak', () => {
  const day1 = localDate(2026, 5, 1, 10);
  let state = createInitialStreakState();

  state = recordCompletedSession(state, { durationMinutes: 25 }, day1);
  assert.equal(state.currentStreak, 1);
  assert.equal(state.longestStreak, 1);
  assert.equal(state.lastCompletedDate, toLocalDateKey(day1));
  assert.equal(state.totalCompletedSessions, 1);
  assert.equal(state.totalFocusMinutes, 25);

  // Second session same day keeps streak at 1
  state = recordCompletedSession(state, { durationMinutes: 45 }, localDate(2026, 5, 1, 16));
  assert.equal(state.currentStreak, 1);
  assert.equal(state.totalCompletedSessions, 2);
  assert.equal(state.totalFocusMinutes, 70);
});

test('consecutive day completion increments streak; gap of 2+ days resets streak', () => {
  let state = createInitialStreakState();
  state = recordCompletedSession(state, { durationMinutes: 25 }, localDate(2026, 5, 1));
  assert.equal(state.currentStreak, 1);

  // Next day before completing: atRisk should be true and effective streak still 1
  const effDay2Before = getEffectiveStreak(state, localDate(2026, 5, 2, 9));
  assert.equal(effDay2Before.currentStreak, 1);
  assert.equal(effDay2Before.atRisk, true);
  assert.equal(effDay2Before.completedToday, false);

  // Complete on day 2 -> streak 2
  state = recordCompletedSession(state, { durationMinutes: 30 }, localDate(2026, 5, 2, 14));
  assert.equal(state.currentStreak, 2);
  assert.equal(state.longestStreak, 2);

  // Skip day 3, check on day 4 -> effective streak drops to 0
  const effDay4 = getEffectiveStreak(state, localDate(2026, 5, 4, 10));
  assert.equal(effDay4.currentStreak, 0);
  assert.equal(effDay4.longestStreak, 2);
  assert.equal(effDay4.atRisk, false);

  // Complete on day 4 -> restarts at 1, longest stays 2
  state = recordCompletedSession(state, { durationMinutes: 25 }, localDate(2026, 5, 4, 11));
  assert.equal(state.currentStreak, 1);
  assert.equal(state.longestStreak, 2);
});

test('recordEarlyStop never grants streak credit or updates lastCompletedDate', () => {
  let state = createInitialStreakState();
  state = recordEarlyStop(state, { elapsedMinutes: 7 }, localDate(2026, 5, 1));
  assert.equal(state.currentStreak, 0);
  assert.equal(state.lastCompletedDate, null);
  assert.equal(state.totalStoppedEarly, 1);
  assert.equal(state.totalCompletedSessions, 0);
});

test('diffDays handles DST spring-forward and fall-back dates accurately', () => {
  assert.equal(diffDays('2026-03-07', '2026-03-08'), 1);
  assert.equal(diffDays('2026-03-08', '2026-03-09'), 1);
  assert.equal(diffDays('2026-11-01', '2026-11-02'), 1);
});

test('milestones and 7-day activity array reflect history accurately', () => {
  let state = createInitialStreakState();
  state = recordCompletedSession(state, { durationMinutes: 25 }, localDate(2026, 5, 1));
  state = recordCompletedSession(state, { durationMinutes: 25 }, localDate(2026, 5, 2));
  state = recordCompletedSession(state, { durationMinutes: 25 }, localDate(2026, 5, 3));

  const eff = getEffectiveStreak(state, localDate(2026, 5, 3));
  assert.deepEqual(eff.unlockedMilestones, [1, 3]);
  assert.equal(eff.nextMilestone, 7);

  const week = getRecentDaysActivity(state, 7, localDate(2026, 5, 3));
  assert.equal(week.length, 7);
  assert.equal(week[6].isToday, true);
  assert.equal(week[6].sessions, 1);
  assert.equal(week[4].sessions, 1);
  assert.equal(week[0].sessions, 0);
});
