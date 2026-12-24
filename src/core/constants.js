/**
 * Shared constants, storage keys, and default configurations for Lockin.
 * Pure module with no Chrome API dependencies.
 */

export const STORAGE_KEYS = Object.freeze({
  SESSION: 'lockin_session',
  TASKS: 'lockin_tasks',
  STREAK: 'lockin_streak',
  SETTINGS: 'lockin_settings',
  RECENT_DECISIONS: 'lockin_recent_decisions',
  BADGES: 'lockin_badges',
  LEADERBOARD: 'lockin_leaderboard',
  LEADERBOARD_DEVICE: 'lockin_leaderboard_device',
  LEADERBOARD_QUEUE: 'lockin_leaderboard_queue',
  ONBOARDING: 'lockin_onboarding',
  AUTH_SESSION: 'lockin_auth_session',
  ACTIVE_STUDY_ROOM: 'lockin_active_study_room',
  ACTIVITY_ANALYSIS: 'lockin_activity_analysis'
});

export const ALARMS = Object.freeze({
  SESSION_END: 'focus-session-end',
  PHASE_CHANGE: 'focus-phase-change',
  BADGE_TICK: 'focus-badge-tick',
  LEADERBOARD_SYNC: 'leaderboard-sync-retry',
  PRESENCE_HEARTBEAT: 'lockin-presence-heartbeat'
});

export const DURATION_PRESETS = Object.freeze([25, 45, 60, 90]);
export const MIN_DURATION_MINUTES = 5;
export const MAX_DURATION_MINUTES = 240;
export const DEFAULT_DURATION_MINUTES = 25;

export const MAX_RECENT_DECISIONS = 30;
export const STREAK_MILESTONES = Object.freeze([1, 3, 7, 14, 30, 100]);

export const DEFAULT_SETTINGS = Object.freeze({
  strictness: 'balanced', // 'strict' | 'balanced' | 'relaxed'
  aiProvider: '', // '' (auto) | 'openrouter' | 'gemini-nano'
  preferGeminiNano: true,
  openrouterApiKey: '',
  openrouterUseProxy: false,
  openrouterModel: 'perplexity/pplx-decider-v1.3:free',
  ollamaEnabled: false,
  ollamaUrl: 'http://localhost:11434',
  ollamaModel: 'llama3.2:1b',
  alwaysAllowDomains: [],
  alwaysBlockDomains: [],
  defaultMode: 'single', // 'single' | 'pomodoro'
  pomodoroWorkMinutes: 25,
  pomodoroShortBreakMinutes: 5,
  pomodoroLongBreakMinutes: 15,
  pomodoroCycles: 4,
  pomodoroLongBreakInterval: 4
});
