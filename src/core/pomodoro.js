/**
 * Pure Pomodoro scheduling and phase evaluation logic for Lockin.
 * Provides scheduled focus/break intervals where websites are temporarily unblocked
 * during breaks and automatically re-blocked when the next focus round begins.
 * Zero Chrome API dependencies and zero snooze/pause functionality.
 */

export const POMODORO_LIMITS = Object.freeze({
  MIN_WORK_MINUTES: 5,
  MAX_WORK_MINUTES: 90,
  MIN_SHORT_BREAK_MINUTES: 1,
  MAX_SHORT_BREAK_MINUTES: 30,
  MIN_LONG_BREAK_MINUTES: 5,
  MAX_LONG_BREAK_MINUTES: 60,
  MIN_CYCLES: 1,
  MAX_CYCLES: 8,
  MIN_LONG_BREAK_INTERVAL: 2,
  MAX_LONG_BREAK_INTERVAL: 6
});

export const POMODORO_PRESETS = Object.freeze({
  classic: Object.freeze({
    label: '25/5 × 4',
    workMinutes: 25,
    shortBreakMinutes: 5,
    longBreakMinutes: 15,
    cycles: 4,
    longBreakInterval: 4
  }),
  deep: Object.freeze({
    label: '50/10 × 2',
    workMinutes: 50,
    shortBreakMinutes: 10,
    longBreakMinutes: 20,
    cycles: 2,
    longBreakInterval: 4
  }),
  sprint: Object.freeze({
    label: '15/3 × 4',
    workMinutes: 15,
    shortBreakMinutes: 3,
    longBreakMinutes: 10,
    cycles: 4,
    longBreakInterval: 4
  })
});

function validateIntRange(raw, fallback, min, max, label) {
  const num = Number(raw ?? fallback);
  if (!Number.isFinite(num)) {
    throw new Error(`${label} must be a valid number.`);
  }
  const rounded = Math.round(num);
  if (rounded < min || rounded > max) {
    throw new Error(`${label} must be between ${min} and ${max}.`);
  }
  return rounded;
}

/**
 * Validates and normalizes Pomodoro configuration values.
 * @param {object} [rawConfig]
 */
export function normalizePomodoroConfig(rawConfig = {}) {
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  return {
    workMinutes: validateIntRange(
      cfg.workMinutes,
      25,
      POMODORO_LIMITS.MIN_WORK_MINUTES,
      POMODORO_LIMITS.MAX_WORK_MINUTES,
      'Focus interval (minutes)'
    ),
    shortBreakMinutes: validateIntRange(
      cfg.shortBreakMinutes,
      5,
      POMODORO_LIMITS.MIN_SHORT_BREAK_MINUTES,
      POMODORO_LIMITS.MAX_SHORT_BREAK_MINUTES,
      'Short break (minutes)'
    ),
    longBreakMinutes: validateIntRange(
      cfg.longBreakMinutes,
      15,
      POMODORO_LIMITS.MIN_LONG_BREAK_MINUTES,
      POMODORO_LIMITS.MAX_LONG_BREAK_MINUTES,
      'Long break (minutes)'
    ),
    cycles: validateIntRange(
      cfg.cycles,
      4,
      POMODORO_LIMITS.MIN_CYCLES,
      POMODORO_LIMITS.MAX_CYCLES,
      'Focus rounds'
    ),
    longBreakInterval: validateIntRange(
      cfg.longBreakInterval,
      4,
      POMODORO_LIMITS.MIN_LONG_BREAK_INTERVAL,
      POMODORO_LIMITS.MAX_LONG_BREAK_INTERVAL,
      'Long break interval'
    )
  };
}

/**
 * Builds deterministic alternating focus and break phases starting at `startTime`.
 * Breaks occur strictly between focus rounds so the session ends on the final focus round.
 * @param {object} [rawConfig]
 * @param {number} [startTime=Date.now()]
 */
export function buildPomodoroPhases(rawConfig = {}, startTime = Date.now()) {
  const config = normalizePomodoroConfig(rawConfig);
  const phases = [];
  let cursor = startTime;
  let totalFocusMinutes = 0;
  let totalBreakMinutes = 0;

  for (let cycle = 1; cycle <= config.cycles; cycle++) {
    const focusMs = config.workMinutes * 60_000;
    phases.push({
      index: phases.length,
      type: 'focus',
      cycle,
      totalCycles: config.cycles,
      durationMinutes: config.workMinutes,
      startsAt: cursor,
      endsAt: cursor + focusMs
    });
    cursor += focusMs;
    totalFocusMinutes += config.workMinutes;

    if (cycle < config.cycles) {
      const isLong = cycle % config.longBreakInterval === 0;
      const breakMinutes = isLong ? config.longBreakMinutes : config.shortBreakMinutes;
      const breakMs = breakMinutes * 60_000;
      phases.push({
        index: phases.length,
        type: isLong ? 'long_break' : 'short_break',
        cycle,
        totalCycles: config.cycles,
        durationMinutes: breakMinutes,
        startsAt: cursor,
        endsAt: cursor + breakMs
      });
      cursor += breakMs;
      totalBreakMinutes += breakMinutes;
    }
  }

  return {
    config,
    phases,
    totalFocusMinutes,
    totalBreakMinutes,
    totalMinutes: totalFocusMinutes + totalBreakMinutes,
    endsAt: cursor
  };
}

/**
 * Returns true if the given phase object is a scheduled break.
 * @param {object|null} phase
 */
export function isBreakPhase(phase) {
  return phase?.type === 'short_break' || phase?.type === 'long_break';
}

/**
 * Resolves the active phase at `now` for either 'single' or 'pomodoro' sessions.
 * Safely synthesizes a single focus phase if a legacy session lacks `phases`.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 */
export function getActivePhase(session, now = Date.now()) {
  if (!session || session.status !== 'active' || now >= session.endsAt) {
    return null;
  }

  const phases = Array.isArray(session.phases) && session.phases.length > 0
    ? session.phases
    : [
        {
          index: 0,
          type: 'focus',
          cycle: 1,
          totalCycles: 1,
          durationMinutes: session.durationMinutes || 25,
          startsAt: session.startedAt,
          endsAt: session.endsAt
        }
      ];

  for (const phase of phases) {
    if (now < phase.endsAt) {
      return phase;
    }
  }

  return null;
}

/**
 * Returns milliseconds remaining in the current phase.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 */
export function getPhaseRemainingMs(session, now = Date.now()) {
  const phase = getActivePhase(session, now);
  if (!phase) return 0;
  return Math.max(0, phase.endsAt - now);
}

/**
 * Returns true ONLY when the session is active and currently in a 'focus' phase.
 * During scheduled Pomodoro breaks, returns false so websites are temporarily unblocked.
 * @param {object|null} session
 * @param {number} [now=Date.now()]
 */
export function isBlockingEnforced(session, now = Date.now()) {
  const phase = getActivePhase(session, now);
  return phase?.type === 'focus';
}

/**
 * Allows the user to end a scheduled Pomodoro break early and immediately resume focus.
 * Strictly throws if called during a focus phase (never acts as a snooze).
 * @param {object} session
 * @param {number} [now=Date.now()]
 */
export function skipCurrentBreak(session, now = Date.now()) {
  if (!session || session.status !== 'active' || session.mode !== 'pomodoro') {
    throw new Error('No active Pomodoro session.');
  }

  const currentPhase = getActivePhase(session, now);
  if (!isBreakPhase(currentPhase)) {
    throw new Error('You can only end a break early during a scheduled Pomodoro break.');
  }

  const delta = Math.max(0, currentPhase.endsAt - now);
  const nextPhases = session.phases.map((phase) => {
    if (phase.index < currentPhase.index) {
      return phase;
    }
    if (phase.index === currentPhase.index) {
      return {
        ...phase,
        endsAt: now
      };
    }
    return {
      ...phase,
      startsAt: phase.startsAt - delta,
      endsAt: phase.endsAt - delta
    };
  });

  const nextFocusIndex = Math.min(currentPhase.index + 1, nextPhases.length - 1);

  return {
    ...session,
    phases: nextPhases,
    endsAt: session.endsAt - delta,
    lastNotifiedPhaseIndex: nextFocusIndex
  };
}
