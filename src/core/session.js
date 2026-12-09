import {
  DEFAULT_DURATION_MINUTES,
  MAX_DURATION_MINUTES,
  MIN_DURATION_MINUTES
} from './constants.js';

/**
 * Returns tasks that are not yet completed.
 * @param {Array} tasks
 */
export function getActiveTasks(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((task) => task && !task.completed && String(task.text || '').trim().length > 0);
}

/**
 * Enforces the mandatory pre-session To-Do requirement:
 * At least one uncompleted task must be defined before starting a focus session.
 * @param {Array} tasks
 * @returns {{ ok: boolean, reason?: string }}
 */
export function canStartSession(tasks) {
  const active = getActiveTasks(tasks);
  if (active.length === 0) {
    return {
      ok: false,
      reason: 'Define at least one active To-Do task before starting a focus session.'
    };
  }
  return { ok: true };
}

/**
 * Normalizes and validates session duration in minutes.
 * @param {number} durationMinutes
 */
export function normalizeDuration(durationMinutes) {
  const num = Number(durationMinutes ?? DEFAULT_DURATION_MINUTES);
  if (!Number.isFinite(num)) {
    throw new Error('Session duration must be a valid number of minutes.');
  }
  const rounded = Math.round(num);
  if (rounded < MIN_DURATION_MINUTES || rounded > MAX_DURATION_MINUTES) {
    throw new Error(
      `Session duration must be between ${MIN_DURATION_MINUTES} and ${MAX_DURATION_MINUTES} minutes.`
    );
  }
  return rounded;
}

/**
 * Creates a new active focus session object.
 * Deliberately provides NO snooze or pause state.
 * @param {{ tasks: Array, durationMinutes?: number, now?: number }} params
 */
export function createSession({ tasks, durationMinutes = DEFAULT_DURATION_MINUTES, now = Date.now() }) {
  const check = canStartSession(tasks);
  if (!check.ok) {
    throw new Error(check.reason);
  }

  const validMinutes = normalizeDuration(durationMinutes);
  const activeTasks = getActiveTasks(tasks);

  return {
    id: `sess_${now}_${Math.random().toString(36).slice(2, 8)}`,
    status: 'active',
    startedAt: now,
    endsAt: now + validMinutes * 60_000,
    durationMinutes: validMinutes,
    taskSnapshot: activeTasks.map((t) => ({ id: t.id, text: String(t.text).trim() })),
    sessionAllowedDomains: [],
    blockedCount: 0,
    allowedCount: 0
  };
}

/**
 * Checks whether a session is currently active and has not reached its end time.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 */
export function isSessionActive(session, now = Date.now()) {
  if (!session || session.status !== 'active') return false;
  return now < session.endsAt;
}

/**
 * Returns remaining milliseconds for an active session.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 */
export function getRemainingMs(session, now = Date.now()) {
  if (!session || session.status !== 'active') return 0;
  return Math.max(0, session.endsAt - now);
}

/**
 * Marks a session as successfully completed.
 * @param {object} session
 * @param {number} [now=Date.now()]
 */
export function completeSession(session, now = Date.now()) {
  if (!session) throw new Error('No session to complete.');
  return {
    ...session,
    status: 'completed',
    endedAt: Math.min(now, session.endsAt)
  };
}

/**
 * Marks a session as permanently stopped early (emergency complete stop — no snooze).
 * @param {object} session
 * @param {number} [now=Date.now()]
 */
export function stopSessionEarly(session, now = Date.now()) {
  if (!session) throw new Error('No session to stop.');
  const elapsedMs = Math.max(0, now - session.startedAt);
  return {
    ...session,
    status: 'stopped_early',
    endedAt: now,
    elapsedMinutes: Math.round(elapsedMs / 60_000)
  };
}
