import { addDaysToKey } from './streak.js';

/**
 * Progressive streak badge catalog (inspired by Duolingo / Apple Fitness awards).
 * Pure module with zero Chrome API dependencies.
 */
export const BADGE_CATALOG = Object.freeze([
  Object.freeze({ id: 'day-1', milestoneDays: 1, label: 'Spark', tier: 'copper' }),
  Object.freeze({ id: 'day-3', milestoneDays: 3, label: 'Stride', tier: 'brass' }),
  Object.freeze({ id: 'day-7', milestoneDays: 7, label: 'Compass', tier: 'pine' }),
  Object.freeze({ id: 'day-14', milestoneDays: 14, label: 'Bastion', tier: 'steel' }),
  Object.freeze({ id: 'day-30', milestoneDays: 30, label: 'Prism', tier: 'gold' }),
  Object.freeze({ id: 'day-100', milestoneDays: 100, label: 'Crown', tier: 'obsidian' })
]);

export function createInitialBadgesState() {
  return {};
}

/**
 * Computes the YYYY-MM-DD start date of the current streak run.
 * @param {object} streakState
 * @returns {string|null}
 */
export function computeStreakRunStartDate(streakState) {
  if (!streakState?.lastCompletedDate || !(streakState.currentStreak >= 1)) {
    return null;
  }
  return addDaysToKey(streakState.lastCompletedDate, -(streakState.currentStreak - 1));
}

/**
 * Awards any newly unlocked or re-earned badges for the current streak run.
 * Deduplicates by `lastRunStartDate` so multiple sessions on the same day or within
 * the same streak run never double-count a badge.
 * @param {object} streakState
 * @param {object} [existingBadges={}]
 * @param {number} [now=Date.now()]
 */
export function awardBadgesForStreak(streakState, existingBadges = {}, now = Date.now()) {
  const prev = existingBadges && typeof existingBadges === 'object' ? { ...existingBadges } : {};
  const runStart = computeStreakRunStartDate(streakState);
  if (!runStart) {
    return { newlyAwarded: [], badgesState: prev };
  }

  const newlyAwarded = [];

  for (const badge of BADGE_CATALOG) {
    if ((streakState.currentStreak || 0) < badge.milestoneDays) {
      continue;
    }

    const existing = prev[badge.id];
    if (!existing) {
      const record = {
        id: badge.id,
        milestoneDays: badge.milestoneDays,
        label: badge.label,
        tier: badge.tier,
        firstUnlockedAt: now,
        firstUnlockedDate: streakState.lastCompletedDate,
        lastEarnedDate: streakState.lastCompletedDate,
        lastRunStartDate: runStart,
        timesEarned: 1,
        focusMinutesAtUnlock: streakState.totalFocusMinutes || 0
      };
      prev[badge.id] = record;
      newlyAwarded.push({ ...record, isFirstUnlock: true });
    } else if (existing.lastRunStartDate !== runStart) {
      const record = {
        ...existing,
        label: badge.label,
        lastEarnedDate: streakState.lastCompletedDate,
        lastRunStartDate: runStart,
        timesEarned: (existing.timesEarned || 1) + 1
      };
      prev[badge.id] = record;
      newlyAwarded.push({ ...record, isFirstUnlock: false });
    }
  }

  return { newlyAwarded, badgesState: prev };
}

/**
 * Builds the 6-badge showcase view model with unlock status, repeat counts, and progress.
 * @param {object} [badgesState={}]
 * @param {object} [effectiveStreak={}]
 */
export function getBadgeShowcase(badgesState = {}, effectiveStreak = {}) {
  const map = badgesState && typeof badgesState === 'object' ? badgesState : {};
  const activeDays = Math.max(0, Number(effectiveStreak?.currentStreak) || 0);

  return BADGE_CATALOG.map((badge) => {
    const earned = map[badge.id] || null;
    const unlocked = Boolean(earned);
    const currentProgressDays = unlocked
      ? badge.milestoneDays
      : Math.min(badge.milestoneDays, activeDays);
    const progressRatio = Math.min(1, currentProgressDays / badge.milestoneDays);
    const remainingDays = unlocked ? 0 : Math.max(0, badge.milestoneDays - currentProgressDays);

    return {
      ...badge,
      unlocked,
      timesEarned: earned?.timesEarned || 0,
      firstUnlockedDate: earned?.firstUnlockedDate || null,
      lastEarnedDate: earned?.lastEarnedDate || null,
      focusMinutesAtUnlock: earned?.focusMinutesAtUnlock ?? null,
      currentProgressDays,
      progressRatio,
      remainingDays
    };
  });
}
