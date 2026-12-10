import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BADGE_CATALOG,
  awardBadgesForStreak,
  computeStreakRunStartDate,
  createInitialBadgesState,
  getBadgeShowcase
} from '../src/core/badges.js';
import { createInitialStreakState, recordCompletedSession } from '../src/core/streak.js';

function localDate(year, month, day, hour = 12) {
  return new Date(year, month - 1, day, hour, 0, 0, 0);
}

test('BADGE_CATALOG defines 6 progressive milestones from 1 to 100 days', () => {
  assert.equal(BADGE_CATALOG.length, 6);
  assert.deepEqual(
    BADGE_CATALOG.map((b) => b.milestoneDays),
    [1, 3, 7, 14, 30, 100]
  );
  assert.deepEqual(
    BADGE_CATALOG.map((b) => b.label),
    ['Spark', 'Stride', 'Compass', 'Bastion', 'Prism', 'Crown']
  );
});

test('awardBadgesForStreak unlocks badges once per run and increments timesEarned on new runs', () => {
  let streak = createInitialStreakState();
  let badges = createInitialBadgesState();

  // Day 1 session 1 -> unlocks 1-day
  const d1 = localDate(2026, 7, 1, 9);
  streak = recordCompletedSession(streak, { durationMinutes: 25 }, d1);
  let res = awardBadgesForStreak(streak, badges, d1.getTime());
  badges = res.badgesState;
  assert.equal(res.newlyAwarded.length, 1);
  assert.equal(res.newlyAwarded[0].id, 'day-1');
  assert.equal(res.newlyAwarded[0].isFirstUnlock, true);
  assert.equal(badges['day-1'].timesEarned, 1);
  assert.equal(computeStreakRunStartDate(streak), '2026-07-01');

  // Day 1 session 2 -> does NOT double-count
  const d1b = localDate(2026, 7, 1, 15);
  streak = recordCompletedSession(streak, { durationMinutes: 45 }, d1b);
  res = awardBadgesForStreak(streak, badges, d1b.getTime());
  badges = res.badgesState;
  assert.equal(res.newlyAwarded.length, 0);
  assert.equal(badges['day-1'].timesEarned, 1);

  // Day 2 -> no new badge yet
  const d2 = localDate(2026, 7, 2, 10);
  streak = recordCompletedSession(streak, { durationMinutes: 25 }, d2);
  res = awardBadgesForStreak(streak, badges, d2.getTime());
  badges = res.badgesState;
  assert.equal(res.newlyAwarded.length, 0);

  // Day 3 -> unlocks 3-day badge, keeps 1-day at timesEarned 1
  const d3 = localDate(2026, 7, 3, 10);
  streak = recordCompletedSession(streak, { durationMinutes: 25 }, d3);
  res = awardBadgesForStreak(streak, badges, d3.getTime());
  badges = res.badgesState;
  assert.equal(res.newlyAwarded.length, 1);
  assert.equal(res.newlyAwarded[0].id, 'day-3');
  assert.equal(badges['day-1'].timesEarned, 1);
  assert.equal(badges['day-3'].timesEarned, 1);

  // Gap of 2 days (July 6) starts a new streak run -> re-earns 1-day (timesEarned: 2)
  const d6 = localDate(2026, 7, 6, 11);
  streak = recordCompletedSession(streak, { durationMinutes: 25 }, d6);
  res = awardBadgesForStreak(streak, badges, d6.getTime());
  badges = res.badgesState;
  assert.equal(res.newlyAwarded.length, 1);
  assert.equal(res.newlyAwarded[0].id, 'day-1');
  assert.equal(res.newlyAwarded[0].isFirstUnlock, false);
  assert.equal(badges['day-1'].timesEarned, 2);
  assert.equal(badges['day-3'].timesEarned, 1);
});

test('getBadgeShowcase computes unlock status and progress ratios accurately', () => {
  const d1 = localDate(2026, 7, 1, 9);
  const d2 = localDate(2026, 7, 2, 9);
  let streak = recordCompletedSession(createInitialStreakState(), { durationMinutes: 25 }, d1);
  const { badgesState } = awardBadgesForStreak(streak, {}, d1.getTime());
  streak = recordCompletedSession(streak, { durationMinutes: 25 }, d2);

  const showcase = getBadgeShowcase(badgesState, { currentStreak: streak.currentStreak });
  assert.equal(showcase.length, 6);

  const b1 = showcase.find((b) => b.id === 'day-1');
  assert.equal(b1.unlocked, true);
  assert.equal(b1.progressRatio, 1);
  assert.equal(b1.remainingDays, 0);

  const b3 = showcase.find((b) => b.id === 'day-3');
  assert.equal(b3.unlocked, false);
  assert.equal(b3.currentProgressDays, 2);
  assert.equal(b3.remainingDays, 1);
  assert.ok(Math.abs(b3.progressRatio - 2 / 3) < 1e-6);
});
