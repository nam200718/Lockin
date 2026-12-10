import {
  DEFAULT_SETTINGS,
  MAX_RECENT_DECISIONS,
  STORAGE_KEYS
} from './constants.js';
import { createInitialBadgesState } from './badges.js';
import { createInitialStreakState } from './streak.js';

function getStorageArea() {
  if (!globalThis.chrome?.storage?.local) {
    throw new Error('chrome.storage.local is unavailable in this environment.');
  }
  return globalThis.chrome.storage.local;
}

export async function getAllState() {
  const storage = getStorageArea();
  const data = await storage.get([
    STORAGE_KEYS.SESSION,
    STORAGE_KEYS.TASKS,
    STORAGE_KEYS.STREAK,
    STORAGE_KEYS.SETTINGS,
    STORAGE_KEYS.RECENT_DECISIONS,
    STORAGE_KEYS.BADGES,
    STORAGE_KEYS.LEADERBOARD,
    STORAGE_KEYS.LEADERBOARD_DEVICE
  ]);

  return {
    session: data[STORAGE_KEYS.SESSION] ?? null,
    tasks: Array.isArray(data[STORAGE_KEYS.TASKS]) ? data[STORAGE_KEYS.TASKS] : [],
    streak: data[STORAGE_KEYS.STREAK] ?? createInitialStreakState(),
    settings: {
      ...DEFAULT_SETTINGS,
      ...(data[STORAGE_KEYS.SETTINGS] || {})
    },
    recentDecisions: Array.isArray(data[STORAGE_KEYS.RECENT_DECISIONS])
      ? data[STORAGE_KEYS.RECENT_DECISIONS]
      : [],
    badges: data[STORAGE_KEYS.BADGES] ?? createInitialBadgesState(),
    leaderboard: data[STORAGE_KEYS.LEADERBOARD] ?? { optedIn: false, handle: '' },
    leaderboardDevice: data[STORAGE_KEYS.LEADERBOARD_DEVICE] ?? null
  };
}

export async function saveSession(session) {
  await getStorageArea().set({ [STORAGE_KEYS.SESSION]: session });
}

export async function saveTasks(tasks) {
  await getStorageArea().set({ [STORAGE_KEYS.TASKS]: tasks });
}

export async function saveStreak(streak) {
  await getStorageArea().set({ [STORAGE_KEYS.STREAK]: streak });
}

export async function saveSettings(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...settings };
  await getStorageArea().set({ [STORAGE_KEYS.SETTINGS]: merged });
  return merged;
}

export async function appendDecision(decision) {
  const storage = getStorageArea();
  const data = await storage.get([STORAGE_KEYS.RECENT_DECISIONS]);
  const existing = Array.isArray(data[STORAGE_KEYS.RECENT_DECISIONS])
    ? data[STORAGE_KEYS.RECENT_DECISIONS]
    : [];
  const next = [decision, ...existing].slice(0, MAX_RECENT_DECISIONS);
  await storage.set({ [STORAGE_KEYS.RECENT_DECISIONS]: next });
  return next;
}

export async function clearRecentDecisions() {
  await getStorageArea().set({ [STORAGE_KEYS.RECENT_DECISIONS]: [] });
}

export async function saveBadges(badges) {
  await getStorageArea().set({
    [STORAGE_KEYS.BADGES]: badges && typeof badges === 'object' ? badges : {}
  });
}

export async function saveLeaderboardState(lb) {
  await getStorageArea().set({
    [STORAGE_KEYS.LEADERBOARD]: lb && typeof lb === 'object'
      ? { optedIn: Boolean(lb.optedIn), handle: String(lb.handle || '') }
      : { optedIn: false, handle: '' }
  });
}

export async function saveLeaderboardDevice(device) {
  await getStorageArea().set({ [STORAGE_KEYS.LEADERBOARD_DEVICE]: device });
}
