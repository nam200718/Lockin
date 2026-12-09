import { STREAK_MILESTONES } from './constants.js';

/**
 * Formats a Date or timestamp into local YYYY-MM-DD calendar date key.
 * @param {Date|number} [input=Date.now()]
 * @returns {string}
 */
export function toLocalDateKey(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Computes signed calendar-day difference (dateKeyB - dateKeyA) safely across DST transitions.
 * @param {string} dateKeyA - YYYY-MM-DD
 * @param {string} dateKeyB - YYYY-MM-DD
 * @returns {number}
 */
export function diffDays(dateKeyA, dateKeyB) {
  const [yA, mA, dA] = dateKeyA.split('-').map(Number);
  const [yB, mB, dB] = dateKeyB.split('-').map(Number);
  const utcA = Date.UTC(yA, mA - 1, dA);
  const utcB = Date.UTC(yB, mB - 1, dB);
  return Math.round((utcB - utcA) / 86_400_000);
}

/**
 * Shifts a local YYYY-MM-DD date key by a signed day delta.
 * @param {string} dateKey
 * @param {number} deltaDays
 * @returns {string}
 */
export function addDaysToKey(dateKey, deltaDays) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Creates a fresh streak state object.
 */
export function createInitialStreakState() {
  return {
    currentStreak: 0,
    longestStreak: 0,
    lastCompletedDate: null,
    totalCompletedSessions: 0,
    totalFocusMinutes: 0,
    totalStoppedEarly: 0,
    dailyHistory: {}
  };
}

function normalizeStreakState(raw) {
  const base = createInitialStreakState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    dailyHistory: raw.dailyHistory && typeof raw.dailyHistory === 'object'
      ? { ...raw.dailyHistory }
      : {}
  };
}

/**
 * Evaluates effective streak status relative to `now`, accounting for missed days.
 * @param {object} streakState
 * @param {Date|number} [now=Date.now()]
 */
export function getEffectiveStreak(streakState, now = Date.now()) {
  const state = normalizeStreakState(streakState);
  const today = toLocalDateKey(now);

  let effectiveCurrent = 0;
  let completedToday = false;
  let atRisk = false;

  if (state.lastCompletedDate) {
    const gap = diffDays(state.lastCompletedDate, today);
    if (gap === 0) {
      effectiveCurrent = state.currentStreak;
      completedToday = true;
    } else if (gap === 1) {
      effectiveCurrent = state.currentStreak;
      atRisk = state.currentStreak > 0;
    } else if (gap < 0) {
      // Clock skew guard: keep stored streak without inflating
      effectiveCurrent = state.currentStreak;
    } else {
      effectiveCurrent = 0;
    }
  }

  const longestStreak = Math.max(state.longestStreak, effectiveCurrent);
  const unlockedMilestones = STREAK_MILESTONES.filter((m) => longestStreak >= m);
  const nextMilestone = STREAK_MILESTONES.find((m) => effectiveCurrent < m) ?? null;

  return {
    currentStreak: effectiveCurrent,
    longestStreak,
    completedToday,
    atRisk,
    nextMilestone,
    unlockedMilestones,
    totalCompletedSessions: state.totalCompletedSessions,
    totalFocusMinutes: state.totalFocusMinutes,
    totalStoppedEarly: state.totalStoppedEarly
  };
}

/**
 * Records a successfully completed focus session. Increments streak on consecutive days.
 * @param {object} streakState
 * @param {{ durationMinutes: number, tasksCompleted?: number }} details
 * @param {Date|number} [now=Date.now()]
 */
export function recordCompletedSession(streakState, details, now = Date.now()) {
  const state = normalizeStreakState(streakState);
  const today = toLocalDateKey(now);
  const durationMinutes = Math.max(0, Math.round(Number(details?.durationMinutes) || 0));

  let nextCurrent = state.currentStreak;
  if (!state.lastCompletedDate) {
    nextCurrent = 1;
  } else {
    const gap = diffDays(state.lastCompletedDate, today);
    if (gap === 0) {
      nextCurrent = Math.max(1, state.currentStreak);
    } else if (gap === 1) {
      nextCurrent = state.currentStreak + 1;
    } else if (gap > 1) {
      nextCurrent = 1;
    }
  }

  const prevDay = state.dailyHistory[today] || { sessions: 0, minutes: 0, stoppedEarly: 0 };
  const nextDaily = {
    ...state.dailyHistory,
    [today]: {
      sessions: prevDay.sessions + 1,
      minutes: prevDay.minutes + durationMinutes,
      stoppedEarly: prevDay.stoppedEarly || 0
    }
  };

  return {
    ...state,
    currentStreak: nextCurrent,
    longestStreak: Math.max(state.longestStreak, nextCurrent),
    lastCompletedDate: state.lastCompletedDate && diffDays(state.lastCompletedDate, today) < 0
      ? state.lastCompletedDate
      : today,
    totalCompletedSessions: state.totalCompletedSessions + 1,
    totalFocusMinutes: state.totalFocusMinutes + durationMinutes,
    dailyHistory: nextDaily
  };
}

/**
 * Records an emergency/complete early stop. Never grants streak credit or updates lastCompletedDate.
 * @param {object} streakState
 * @param {{ elapsedMinutes?: number }} [details]
 * @param {Date|number} [now=Date.now()]
 */
export function recordEarlyStop(streakState, details = {}, now = Date.now()) {
  const state = normalizeStreakState(streakState);
  const today = toLocalDateKey(now);
  const prevDay = state.dailyHistory[today] || { sessions: 0, minutes: 0, stoppedEarly: 0 };

  return {
    ...state,
    totalStoppedEarly: state.totalStoppedEarly + 1,
    dailyHistory: {
      ...state.dailyHistory,
      [today]: {
        sessions: prevDay.sessions || 0,
        minutes: prevDay.minutes || 0,
        stoppedEarly: (prevDay.stoppedEarly || 0) + 1
      }
    }
  };
}

/**
 * Returns an ordered array of the most recent `days` calendar days for UI activity strips.
 * @param {object} streakState
 * @param {number} [days=7]
 * @param {Date|number} [now=Date.now()]
 */
export function getRecentDaysActivity(streakState, days = 7, now = Date.now()) {
  const state = normalizeStreakState(streakState);
  const todayKey = toLocalDateKey(now);
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const result = [];

  for (let offset = -(days - 1); offset <= 0; offset++) {
    const key = addDaysToKey(todayKey, offset);
    const [y, m, d] = key.split('-').map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    const entry = state.dailyHistory[key] || { sessions: 0, minutes: 0, stoppedEarly: 0 };
    result.push({
      dateKey: key,
      label: dayNames[weekday],
      shortDate: `${m}/${d}`,
      sessions: entry.sessions || 0,
      minutes: entry.minutes || 0,
      stoppedEarly: entry.stoppedEarly || 0,
      isToday: offset === 0
    });
  }

  return result;
}
