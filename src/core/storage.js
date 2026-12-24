import {
  DEFAULT_SETTINGS,
  MAX_RECENT_DECISIONS,
  STORAGE_KEYS
} from './constants.js';
import { createInitialBadgesState } from './badges.js';
import { createInitialStreakState } from './streak.js';

const EXTENSION_DEFAULT_SETTINGS = Object.freeze({
  ...DEFAULT_SETTINGS,
  aiProvider: 'openrouter',
  openrouterUseProxy: true
});

function getStorageArea() {
  if (!globalThis.chrome?.storage?.local) {
    throw new Error('chrome.storage.local is unavailable in this environment.');
  }
  return globalThis.chrome.storage.local;
}

function getSyncStorageArea() {
  return globalThis.chrome?.storage?.sync || null;
}

function normalizeOnboardingState(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      completed: false,
      skipped: false,
      completedAt: null,
      source: null,
      addedCount: 0
    };
  }
  const rawCompletedAt = raw.completedAt === null || raw.completedAt === undefined
    ? NaN
    : Number(raw.completedAt);
  const allowedSources = new Set(['history', 'fallback', 'manual']);
  return {
    completed: Boolean(raw.completed),
    skipped: Boolean(raw.skipped),
    completedAt: Number.isFinite(rawCompletedAt) && rawCompletedAt > 0 ? rawCompletedAt : null,
    source: allowedSources.has(raw.source) ? raw.source : null,
    addedCount: Math.max(0, Math.floor(Number(raw.addedCount) || 0))
  };
}

function normalizeLeaderboardState(lb) {
  if (!lb || typeof lb !== 'object') {
    return {
      optedIn: false,
      handle: '',
      historySynced: false,
      lastSyncedAt: null,
      lastSyncError: ''
    };
  }
  const rawLastSynced = lb.lastSyncedAt === null || lb.lastSyncedAt === undefined
    ? NaN
    : Number(lb.lastSyncedAt);
  return {
    optedIn: Boolean(lb.optedIn),
    handle: String(lb.handle || ''),
    historySynced: Boolean(lb.historySynced),
    lastSyncedAt: Number.isFinite(rawLastSynced) && rawLastSynced > 0 ? rawLastSynced : null,
    lastSyncError: String(lb.lastSyncError || '')
  };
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
    STORAGE_KEYS.LEADERBOARD_DEVICE,
    STORAGE_KEYS.LEADERBOARD_QUEUE,
    STORAGE_KEYS.ONBOARDING,
    STORAGE_KEYS.AUTH_SESSION,
    STORAGE_KEYS.ACTIVE_STUDY_ROOM,
    STORAGE_KEYS.ACTIVITY_ANALYSIS
  ]);

  let leaderboard = data[STORAGE_KEYS.LEADERBOARD] ?? null;
  let leaderboardDevice = data[STORAGE_KEYS.LEADERBOARD_DEVICE] ?? null;

  if (!leaderboardDevice?.deviceId || !leaderboardDevice?.privateKeyJwk) {
    const syncStorage = getSyncStorageArea();
    if (syncStorage?.get) {
      try {
        const syncData = await syncStorage.get([
          STORAGE_KEYS.LEADERBOARD,
          STORAGE_KEYS.LEADERBOARD_DEVICE
        ]);
        const syncDevice = syncData?.[STORAGE_KEYS.LEADERBOARD_DEVICE];
        const syncLb = syncData?.[STORAGE_KEYS.LEADERBOARD];
        if (syncDevice?.deviceId && syncDevice?.privateKeyJwk) {
          leaderboardDevice = syncDevice;
          await storage.set({ [STORAGE_KEYS.LEADERBOARD_DEVICE]: syncDevice });
          if (syncLb && !leaderboard?.optedIn) {
            leaderboard = normalizeLeaderboardState(syncLb);
            await storage.set({ [STORAGE_KEYS.LEADERBOARD]: leaderboard });
          }
        }
      } catch {
        // Ignore sync storage unavailability or quota edge cases
      }
    }
  }

  return {
    session: data[STORAGE_KEYS.SESSION] ?? null,
    tasks: Array.isArray(data[STORAGE_KEYS.TASKS]) ? data[STORAGE_KEYS.TASKS] : [],
    streak: data[STORAGE_KEYS.STREAK] ?? createInitialStreakState(),
    settings: {
      ...EXTENSION_DEFAULT_SETTINGS,
      ...(data[STORAGE_KEYS.SETTINGS] || {}),
      preferGeminiNano: true
    },
    recentDecisions: Array.isArray(data[STORAGE_KEYS.RECENT_DECISIONS])
      ? data[STORAGE_KEYS.RECENT_DECISIONS]
      : [],
    badges: data[STORAGE_KEYS.BADGES] ?? createInitialBadgesState(),
    leaderboard: normalizeLeaderboardState(leaderboard),
    leaderboardDevice,
    leaderboardQueue: Array.isArray(data[STORAGE_KEYS.LEADERBOARD_QUEUE])
      ? data[STORAGE_KEYS.LEADERBOARD_QUEUE]
      : [],
    onboarding: normalizeOnboardingState(data[STORAGE_KEYS.ONBOARDING]),
    authSession: data[STORAGE_KEYS.AUTH_SESSION] ?? null,
    activeStudyRoom: data[STORAGE_KEYS.ACTIVE_STUDY_ROOM] ?? null,
    activityAnalysis: data[STORAGE_KEYS.ACTIVITY_ANALYSIS] ?? null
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
  const merged = { ...EXTENSION_DEFAULT_SETTINGS, ...settings, preferGeminiNano: true };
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
  const normalized = normalizeLeaderboardState(lb);
  await getStorageArea().set({ [STORAGE_KEYS.LEADERBOARD]: normalized });

  const syncStorage = getSyncStorageArea();
  if (syncStorage?.set) {
    try {
      await syncStorage.set({
        [STORAGE_KEYS.LEADERBOARD]: {
          optedIn: normalized.optedIn,
          handle: normalized.handle,
          historySynced: normalized.historySynced
        }
      });
    } catch {
      // Ignore sync mirror errors
    }
  }
}

export async function saveLeaderboardDevice(device) {
  await getStorageArea().set({ [STORAGE_KEYS.LEADERBOARD_DEVICE]: device });

  const syncStorage = getSyncStorageArea();
  if (syncStorage?.set) {
    try {
      await syncStorage.set({ [STORAGE_KEYS.LEADERBOARD_DEVICE]: device });
    } catch {
      // Ignore sync mirror errors
    }
  }
}

export async function saveLeaderboardQueue(queue) {
  const safeQueue = Array.isArray(queue) ? queue : [];
  await getStorageArea().set({ [STORAGE_KEYS.LEADERBOARD_QUEUE]: safeQueue });
}

export async function saveOnboardingState(onboarding) {
  const normalized = normalizeOnboardingState(onboarding);
  await getStorageArea().set({ [STORAGE_KEYS.ONBOARDING]: normalized });
  return normalized;
}

export async function saveAuthSession(authSession) {
  if (!authSession) {
    await getStorageArea().remove(STORAGE_KEYS.AUTH_SESSION);
    return null;
  }
  await getStorageArea().set({ [STORAGE_KEYS.AUTH_SESSION]: authSession });
  return authSession;
}

export async function clearAuthSession() {
  await getStorageArea().remove(STORAGE_KEYS.AUTH_SESSION);
}

export async function saveActiveStudyRoom(room) {
  if (!room) {
    await getStorageArea().remove(STORAGE_KEYS.ACTIVE_STUDY_ROOM);
    return null;
  }
  await getStorageArea().set({ [STORAGE_KEYS.ACTIVE_STUDY_ROOM]: room });
  return room;
}

export async function saveActivityAnalysis(analysis) {
  if (!analysis) {
    await getStorageArea().remove(STORAGE_KEYS.ACTIVITY_ANALYSIS);
    return null;
  }
  await getStorageArea().set({ [STORAGE_KEYS.ACTIVITY_ANALYSIS]: analysis });
  return analysis;
}
