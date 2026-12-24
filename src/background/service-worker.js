import { ALARMS } from '../core/constants.js';
import {
  canStartSession,
  completeSession,
  createSession,
  getActivePhase,
  getPhaseRemainingMs,
  isBlockingEnforced,
  isBreakPhase,
  isSessionActive,
  skipCurrentBreak,
  stopSessionEarly
} from '../core/session.js';
import {
  createInitialStreakState,
  getEffectiveStreak,
  getRecentDaysActivity,
  recordCompletedSession,
  recordEarlyStop,
  toLocalDateKey
} from '../core/streak.js';
import {
  appendDecision,
  clearRecentDecisions,
  clearAuthSession,
  getAllState,
  saveActiveStudyRoom,
  saveActivityAnalysis,
  saveAuthSession,
  saveBadges,
  saveLeaderboardDevice,
  saveLeaderboardQueue,
  saveLeaderboardState,
  saveOnboardingState,
  saveSession,
  saveSettings,
  saveStreak,
  saveTasks
} from '../core/storage.js';
import {
  DEFAULT_HISTORY_WINDOW_DAYS,
  DEFAULT_TOP_K,
  buildFallbackSuggestions,
  computeTopKDistractions,
  mergeBlockedDomains
} from '../core/distraction-suggestions.js';
import { buildDynamicBlockRules } from '../core/dnr-rules.js';
import {
  awardBadgesForStreak,
  createInitialBadgesState,
  getBadgeShowcase
} from '../core/badges.js';
import {
  buildLocalBackfillSessions,
  createLeaderboardClient,
  exportRecoveryKey,
  generateLeaderboardIdentity,
  parseRecoveryKey
} from '../core/leaderboard.js';
import { validateContactHandle } from '../core/contact-validator.js';
import { computeFocusProgress, normalizeRoomCode } from '../core/study-room.js';
import { aggregateChromeActivity, buildFallbackActivityAnalysis } from '../core/activity-analyzer.js';
import { createSupabaseClient } from '../core/supabase-client.js';
import {
  getDomainPrior,
  isSystemOrInternalUrl,
  normalizeHostname,
  sanitizeHttpUrl
} from '../classifier/domain-rules.js';
import { classifyLocally } from '../classifier/local-scorer.js';
import {
  checkGeminiNanoStatus,
  checkOllamaStatus,
  resetGeminiNanoSessions,
  testGeminiNanoInference,
  warmGeminiNanoSession
} from '../classifier/local-ai.js';
import { testOpenRouterDecider } from '../classifier/openrouter-decider.js';
import { createClassifierPipeline } from '../classifier/pipeline.js';

const SESSION_CACHE_KEY = 'lockin_classifier_cache';
const sessionCacheStorage = {
  async get() {
    if (!chrome?.storage?.session?.get) return null;
    const data = await chrome.storage.session.get(SESSION_CACHE_KEY);
    return data?.[SESSION_CACHE_KEY] || null;
  },
  async set(value) {
    if (!chrome?.storage?.session?.set) return;
    await chrome.storage.session.set({ [SESSION_CACHE_KEY]: value });
  },
  async remove() {
    if (!chrome?.storage?.session?.remove) return;
    await chrome.storage.session.remove(SESSION_CACHE_KEY);
  }
};

const pipeline = createClassifierPipeline({ storage: sessionCacheStorage });
const leaderboardClient = createLeaderboardClient();
const supabaseClient = createSupabaseClient({
  getSession: async () => (await getAllState()).authSession,
  setSession: async (session) => {
    if (session) await saveAuthSession(session);
    else await clearAuthSession();
  }
});

async function syncPresenceAndRoomProgress(now = Date.now()) {
  try {
    const state = await getAllState();
    const auth = state.authSession;
    if (!auth?.access_token || !auth?.profile?.id) return;

    const activeRoom = state.activeStudyRoom;
    const progress = computeFocusProgress(state.session, now);
    const presenceStatus = activeRoom?.id
      ? 'in_room'
      : progress.status === 'focusing' || progress.status === 'break'
        ? 'focusing'
        : 'online';

    await supabaseClient.updatePresence({
      userId: auth.profile.id,
      status: presenceStatus,
      focusStartedAt: state.session?.startedAt && isSessionActive(state.session, now)
        ? new Date(state.session.startedAt).toISOString()
        : null,
      focusEndsAt: progress.endsAt ? new Date(progress.endsAt).toISOString() : null,
      focusMode: progress.mode,
      leaderboardDeviceId: state.leaderboardDevice?.deviceId || undefined
    });

    if (activeRoom?.id) {
      await supabaseClient.syncRoomProgress({
        roomId: activeRoom.id,
        userId: auth.profile.id,
        focusStatus: progress.status,
        focusProgressPct: progress.progressPct
      });
    }
  } catch {
    // Presence sync is best-effort and never blocks local focus enforcement
  }
}

async function ensurePresenceHeartbeatAlarm(enabled) {
  if (!globalThis.chrome?.alarms) return;
  if (enabled) {
    await chrome.alarms.create(ALARMS.PRESENCE_HEARTBEAT, { periodInMinutes: 2 });
  } else {
    await chrome.alarms.clear(ALARMS.PRESENCE_HEARTBEAT);
  }
}

async function autoLinkLeaderboardWithUsername(username) {
  try {
    const state = await getAllState();
    const identity = await ensureLeaderboardDevice(state.leaderboardDevice);
    if (state.leaderboard?.optedIn) {
      if (String(state.leaderboard.handle || '').toLowerCase() !== String(username || '').toLowerCase()) {
        await leaderboardClient.updateHandle(identity, username);
        await saveLeaderboardState({
          ...state.leaderboard,
          optedIn: true,
          handle: username,
          lastSyncedAt: Date.now(),
          lastSyncError: ''
        });
      }
      return { linked: true, handle: username };
    }
    const res = await leaderboardClient.register(identity, username);
    await saveLeaderboardState({
      optedIn: true,
      handle: res.handle || username,
      historySynced: false,
      lastSyncedAt: Date.now(),
      lastSyncError: ''
    });
    await syncBackfillIfNeeded();
    return { linked: true, handle: res.handle || username };
  } catch {
    // Never block account login/signup if leaderboard handle is already taken by another device
    return { linked: false, handle: null };
  }
}

function base64ToUint8Array(base64Str) {
  const clean = String(base64Str || '').replace(/^data:[^;]+;base64,/, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
const inFlightTabs = new Map();
const lastEvaluatedKeyByTab = new Map();
const pendingReevalTabs = new Set();
const recentlyBlockedByTab = new Map();
let lifecycleSyncPromise = null;
let flushQueuePromise = null;
let cachedLocalState = null;
let dnrSyncChain = Promise.resolve();

function getCachedLocalState() {
  return cachedLocalState;
}

function invalidateCachedLocalState() {
  cachedLocalState = null;
}

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((_changes, areaName) => {
    if (areaName === 'local') {
      invalidateCachedLocalState();
    }
  });
}

function canUseCachedActiveState(state, now = Date.now()) {
  if (!state || !state.session || state.session.status !== 'active') return false;
  if (now >= state.session.endsAt) return false;
  const phase = getActivePhase(state.session, now);
  if (!phase) return false;
  if (phase.index !== state.session.lastNotifiedPhaseIndex) return false;
  if (now >= phase.endsAt) return false;
  return true;
}

async function syncDynamicBlockRules(state, now = Date.now()) {
  if (!globalThis.chrome?.declarativeNetRequest?.updateDynamicRules) return;
  const job = async () => {
    try {
      const targetState = state || (await getAllState());
      const session = targetState?.session || null;
      const enforced = isBlockingEnforced(session, now);
      const blockedPageBaseUrl = chrome.runtime.getURL('src/blocked/blocked.html');
      const addRules = buildDynamicBlockRules({
        blockingEnforced: enforced,
        tasks: targetState?.tasks || [],
        settings: targetState?.settings || {},
        sessionAllowedDomains: session?.sessionAllowedDomains || [],
        blockedPageBaseUrl
      });
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      const removeRuleIds = existing.map((r) => r.id);
      if (removeRuleIds.length === 0 && addRules.length === 0) return;
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds,
        addRules
      });
    } catch {
      // Ignore DNR sync errors on restricted or unsupported contexts
    }
  };
  dnrSyncChain = dnrSyncChain.then(job, job);
  await dnrSyncChain;
}

function getEffectiveAiProvider(settings) {
  if (settings?.aiProvider === 'openrouter') return 'openrouter';
  if (settings?.aiProvider === 'gemini-nano') return 'gemini-nano';
  const hasOpenRouter =
    Boolean(String(settings?.openrouterApiKey || '').trim()) || Boolean(settings?.openrouterUseProxy);
  return hasOpenRouter ? 'openrouter' : 'gemini-nano';
}

const DUAL_USE_PLACEHOLDER_TITLES = new Set([
  'youtube',
  'reddit',
  'reddit - dive into anything',
  'x',
  'twitter',
  'discord',
  'medium',
  'linkedin',
  'quora',
  'twitch',
  'vimeo'
]);

function isPlaceholderTitle(title, url) {
  const cleanTitle = String(title || '').trim().toLowerCase();
  if (!cleanTitle || cleanTitle.length < 3) return true;
  const host = normalizeHostname(url);
  const normTitle = cleanTitle.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '');
  const normUrl = String(url || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/+$/, '');
  if (host && (normTitle === host || normTitle.startsWith(`${host}/`))) return true;
  if (normUrl && normTitle === normUrl) return true;
  if (getDomainPrior(host) === 'dual-use' && DUAL_USE_PLACEHOLDER_TITLES.has(cleanTitle)) {
    try {
      const parsed = new URL(url);
      if (parsed.pathname && parsed.pathname !== '/') return true;
    } catch {
      // Ignore URL parse error
    }
  }
  return false;
}

function getBlockedPageUrl(details) {
  const base = chrome.runtime.getURL('src/blocked/blocked.html');
  const params = new URLSearchParams({
    url: details.url || ''
  });
  return `${base}?${params.toString()}`;
}

async function updateBadge(session, now = Date.now()) {
  if (!isSessionActive(session, now)) {
    await chrome.action.setBadgeText({ text: '' });
    return;
  }
  const phase = getActivePhase(session, now);
  const mins = Math.max(1, Math.ceil(getPhaseRemainingMs(session, now) / 60_000));
  if (isBreakPhase(phase)) {
    await chrome.action.setBadgeBackgroundColor({ color: '#d66b96' });
    await chrome.action.setBadgeText({ text: `B${mins}m` });
  } else {
    await chrome.action.setBadgeBackgroundColor({ color: '#b82962' });
    await chrome.action.setBadgeText({ text: `${mins}m` });
  }
}

async function syncAlarmsForSession(session, now = Date.now()) {
  await chrome.alarms.clear(ALARMS.SESSION_END);
  await chrome.alarms.clear(ALARMS.PHASE_CHANGE);
  await chrome.alarms.clear(ALARMS.BADGE_TICK);
  if (session && isSessionActive(session, now)) {
    await chrome.alarms.create(ALARMS.SESSION_END, { when: session.endsAt });
    await chrome.alarms.create(ALARMS.BADGE_TICK, { periodInMinutes: 1 });
    const phase = getActivePhase(session, now);
    if (phase && phase.endsAt < session.endsAt) {
      await chrome.alarms.create(ALARMS.PHASE_CHANGE, { when: phase.endsAt });
    }
  }
}

async function notifyUser(id, title, message) {
  try {
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
      title,
      message
    });
  } catch {
    // Ignore notification permission edge cases
  }
}

async function ensureLeaderboardDevice(existing) {
  if (existing?.deviceId && existing?.publicKeyJwk && existing?.privateKeyJwk) {
    return existing;
  }
  const fresh = await generateLeaderboardIdentity();
  await saveLeaderboardDevice(fresh);
  return fresh;
}

const PERMANENT_SESSION_COMPLETE_ERROR_RE =
  /Session not found|Elapsed wall-clock time|Session is not active/i;

async function enqueueLeaderboardItem(item) {
  const state = await getAllState();
  const existing = Array.isArray(state.leaderboardQueue) ? state.leaderboardQueue : [];
  if (
    item.clientSessionId &&
    existing.some((q) => q.type === item.type && q.clientSessionId === item.clientSessionId)
  ) {
    return existing;
  }
  const next = [...existing, item];
  await saveLeaderboardQueue(next);
  return next;
}

async function runFlushLeaderboardQueue() {
  const state = await getAllState();
  const { leaderboard, leaderboardDevice, leaderboardQueue } = state;
  if (!leaderboard?.optedIn || !leaderboardDevice) {
    return state;
  }

  const queue = Array.isArray(leaderboardQueue) ? leaderboardQueue : [];
  if (queue.length === 0) {
    return state;
  }

  const remaining = [];
  let lastError = '';
  let syncedAny = false;

  for (const item of queue) {
    try {
      if (item?.type === 'complete') {
        const syncRecord = {
          clientSessionId: String(item.clientSessionId || ''),
          mode: item.mode === 'pomodoro' ? 'pomodoro' : 'single',
          focusMinutes: Math.max(5, Math.min(720, Math.round(Number(item.focusMinutes) || 0))),
          completedDate: item.completedDate,
          completedAt: item.completedAt
        };
        if (item.remoteSessionId) {
          try {
            await leaderboardClient.completeRemoteSession(leaderboardDevice, {
              sessionId: item.remoteSessionId,
              clientSessionId: syncRecord.clientSessionId,
              completedDate: syncRecord.completedDate
            });
          } catch (err) {
            if (PERMANENT_SESSION_COMPLETE_ERROR_RE.test(String(err?.message || ''))) {
              await leaderboardClient.syncCompletedSessions(leaderboardDevice, [syncRecord]);
            } else {
              throw err;
            }
          }
        } else {
          await leaderboardClient.syncCompletedSessions(leaderboardDevice, [syncRecord]);
        }
        syncedAny = true;
      } else if (item?.type === 'backfill') {
        const list = Array.isArray(item.sessions) ? item.sessions : [];
        for (let i = 0; i < list.length; i += 30) {
          await leaderboardClient.syncCompletedSessions(leaderboardDevice, list.slice(i, i + 30));
        }
        syncedAny = true;
      }
    } catch (err) {
      remaining.push(item);
      lastError = err?.message || 'Leaderboard sync pending';
    }
  }

  await saveLeaderboardQueue(remaining);
  await saveLeaderboardState({
    ...leaderboard,
    ...(syncedAny ? { lastSyncedAt: Date.now() } : {}),
    lastSyncError: remaining.length > 0 ? lastError : ''
  });

  if (remaining.length > 0) {
    await chrome.alarms.create(ALARMS.LEADERBOARD_SYNC, { delayInMinutes: 2 });
  } else {
    await chrome.alarms.clear(ALARMS.LEADERBOARD_SYNC);
  }

  return await getAllState();
}

async function flushLeaderboardQueue() {
  if (flushQueuePromise) {
    return await flushQueuePromise;
  }
  flushQueuePromise = runFlushLeaderboardQueue();
  try {
    return await flushQueuePromise;
  } finally {
    flushQueuePromise = null;
  }
}

async function syncBackfillIfNeeded() {
  const state = await getAllState();
  const { leaderboard, leaderboardDevice, streak } = state;
  if (!leaderboard?.optedIn || !leaderboardDevice || leaderboard.historySynced) {
    return;
  }

  const items = buildLocalBackfillSessions(streak);
  if (items.length === 0) {
    await saveLeaderboardState({
      ...leaderboard,
      historySynced: true
    });
    return;
  }

  try {
    for (let i = 0; i < items.length; i += 30) {
      await leaderboardClient.syncCompletedSessions(leaderboardDevice, items.slice(i, i + 30));
    }
    await saveLeaderboardState({
      ...leaderboard,
      historySynced: true,
      lastSyncedAt: Date.now(),
      lastSyncError: ''
    });
  } catch (err) {
    const existing = Array.isArray(state.leaderboardQueue) ? state.leaderboardQueue : [];
    const hasBackfill = existing.some((q) => q.type === 'backfill');
    if (!hasBackfill) {
      await saveLeaderboardQueue([
        ...existing,
        { type: 'backfill', sessions: items, createdAt: Date.now() }
      ]);
    }
    await saveLeaderboardState({
      ...leaderboard,
      historySynced: true,
      lastSyncError: err?.message || 'Backfill sync pending'
    });
    await chrome.alarms.create(ALARMS.LEADERBOARD_SYNC, { delayInMinutes: 2 });
  }
}

/**
 * Synchronizes active session lifecycle: handles completion + streak credit on expiry,
 * as well as Pomodoro phase transitions (Focus <-> Break temporary unblocking).
 */
async function runSyncSessionLifecycle(now = Date.now()) {
  const state = await getAllState();
  cachedLocalState = state;
  const { session, tasks, streak } = state;

  if (!session || session.status !== 'active') {
    return state;
  }

  if (now >= session.endsAt) {
    const completed = completeSession(session, now);
    const completedTasksCount = tasks.filter((t) => t.completed).length;
    const focusMins = session.focusMinutes ?? session.durationMinutes;
    const nextStreak = recordCompletedSession(
      streak,
      {
        durationMinutes: focusMins,
        tasksCompleted: completedTasksCount
      },
      now
    );

    const { newlyAwarded, badgesState } = awardBadgesForStreak(
      nextStreak,
      state.badges,
      now
    );

    await saveSession(completed);
    await saveStreak(nextStreak);
    if (newlyAwarded.length > 0) {
      await saveBadges(badgesState);
    }
    await syncAlarmsForSession(null, now);
    await updateBadge(null, now);
    lastEvaluatedKeyByTab.clear();
    const completedState = {
      ...state,
      session: completed,
      streak: nextStreak,
      badges: badgesState
    };
    cachedLocalState = completedState;
    await syncDynamicBlockRules(completedState, now);

    if (state.leaderboard?.optedIn && state.leaderboardDevice) {
      await enqueueLeaderboardItem({
        type: 'complete',
        clientSessionId: session.id,
        remoteSessionId: session.remoteSessionId || null,
        mode: session.mode === 'pomodoro' ? 'pomodoro' : 'single',
        focusMinutes: focusMins,
        completedDate: toLocalDateKey(now),
        completedAt: now
      });
      await flushLeaderboardQueue().catch(() => {});
    }

    const effective = getEffectiveStreak(nextStreak, now);
    const roundsMsg = session.mode === 'pomodoro' && session.pomodoroConfig
      ? `Completed all ${session.pomodoroConfig.cycles} Pomodoro rounds (${focusMins}m focus).`
      : `You stayed focused for ${focusMins} min.`;
    let badgeMsg = '';
    if (newlyAwarded.length > 0) {
      const topBadge = newlyAwarded[newlyAwarded.length - 1];
      badgeMsg = topBadge.isFirstUnlock
        ? ` Unlocked ${topBadge.label} badge.`
        : ` Earned ${topBadge.label} badge (×${topBadge.timesEarned}).`;
    }
    await notifyUser(
      `focus-complete-${completed.id}`,
      'Focus Session Complete!',
      `${roundsMsg} Current streak: ${effective.currentStreak} day${effective.currentStreak === 1 ? '' : 's'}.${badgeMsg}`
    );

    return {
      ...state,
      session: completed,
      streak: nextStreak,
      badges: badgesState
    };
  }

  const phase = getActivePhase(session, now);
  if (phase && phase.index !== session.lastNotifiedPhaseIndex) {
    const updatedSession = {
      ...session,
      lastNotifiedPhaseIndex: phase.index
    };
    await saveSession(updatedSession);
    await syncAlarmsForSession(updatedSession, now);
    await updateBadge(updatedSession, now);
    lastEvaluatedKeyByTab.clear();
    const updatedPhaseState = { ...state, session: updatedSession };
    cachedLocalState = updatedPhaseState;
    await syncDynamicBlockRules(updatedPhaseState, now);

    if (isBreakPhase(phase)) {
      const breakLabel = phase.type === 'long_break' ? 'Long break' : 'Short break';
      await notifyUser(
        `pomodoro-phase-${session.id}-${phase.index}`,
        `Pomodoro ${breakLabel.toLowerCase()} started`,
        `Sites are unblocked for ${phase.durationMinutes} min. Blocking resumes for Round ${phase.cycle + 1}/${phase.totalCycles}.`
      );
    } else if (phase.type === 'focus') {
      await notifyUser(
        `pomodoro-phase-${session.id}-${phase.index}`,
        'Break over, focus resumed',
        `Round ${phase.cycle}/${phase.totalCycles} (${phase.durationMinutes} min) started. Distracting sites are blocked.`
      );
      await evaluateAllOpenTabs();
    }

    return { ...state, session: updatedSession };
  }

  return state;
}

async function syncSessionLifecycle(now = Date.now()) {
  const cached = getCachedLocalState();
  if (canUseCachedActiveState(cached, now)) {
    return cached;
  }
  if (lifecycleSyncPromise) {
    return await lifecycleSyncPromise;
  }
  lifecycleSyncPromise = runSyncSessionLifecycle(now);
  try {
    return await lifecycleSyncPromise;
  } finally {
    lifecycleSyncPromise = null;
  }
}

async function extractPageMetadata(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const readMeta = (selector) =>
          (document.querySelector(selector)?.getAttribute('content') || '').trim();

        const title = document.title || '';
        const ogTitle = readMeta('meta[property="og:title"]');
        const siteName = readMeta('meta[property="og:site_name"]');
        const ogType = readMeta('meta[property="og:type"]');
        const isSensitivePage = Boolean(
          document.querySelector(
            'input[type="password"], input[autocomplete^="cc-"], input[autocomplete="one-time-code"], input[name*="cardnumber" i], input[name*="cvv" i], input[name*="ssn" i]'
          )
        );
        const author = isSensitivePage
          ? ''
          : readMeta('meta[name="author"]') ||
            readMeta('meta[property="article:author"]') ||
            (document.querySelector('#owner-name')?.innerText || '').trim();
        const keywords = isSensitivePage ? '' : readMeta('meta[name="keywords"]');
        const metaDesc = isSensitivePage
          ? ''
          : readMeta('meta[name="description"]') ||
            readMeta('meta[property="og:description"]');

        const headings = [];
        if (!isSensitivePage) {
          const headingEls = document.querySelectorAll(
            'main h1, main h2, article h1, article h2, h1, h2'
          );
          const headingSet = new Set();
          for (const el of headingEls) {
            const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (text && !headingSet.has(text)) {
              headingSet.add(text);
              if (headingSet.size >= 5) break;
            }
          }
          headings.push(...headingSet);
        }

        let snippet = '';
        if (!isSensitivePage) {
          const contentRoot =
            document.querySelector('main, article, [role="main"], #primary-inner, .post-content') ||
            document.body;
          let rawBody = '';
          if (contentRoot) {
            const skipSelector =
              'nav, header, footer, aside, script, style, noscript, [role="dialog"], [aria-modal="true"], [hidden], [aria-hidden="true"]';
            const blockTexts = [];
            const blocks = contentRoot.querySelectorAll('h1, h2, h3, p, li');
            let totalLen = 0;
            let inspectedCount = 0;
            for (const el of blocks) {
              if (inspectedCount >= 45 || totalLen >= 520) break;
              inspectedCount += 1;
              const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim();
              if (!rawText) continue;
              if (el.closest(skipSelector)) continue;
              const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(el) : null;
              if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
              const text = (el.innerText || rawText).replace(/\s+/g, ' ').trim();
              if (text) {
                blockTexts.push(text);
                totalLen += text.length + 1;
              }
            }
            rawBody = blockTexts.join(' ');
            if (rawBody.length < 40) {
              rawBody = contentRoot.innerText || '';
            }
          }
          snippet = rawBody.replace(/\s+/g, ' ').trim().slice(0, 420);
        }

        const schemaSet = new Set();
        const collectSchemaTypes = (node) => {
          if (!node || schemaSet.size >= 4) return;
          if (Array.isArray(node)) {
            for (const item of node) collectSchemaTypes(item);
            return;
          }
          if (typeof node !== 'object') return;
          const rawType = node['@type'];
          if (typeof rawType === 'string' && rawType.trim()) {
            schemaSet.add(rawType.trim().slice(0, 40));
          } else if (Array.isArray(rawType)) {
            for (const t of rawType) {
              if (typeof t === 'string' && t.trim()) schemaSet.add(t.trim().slice(0, 40));
            }
          }
          if (Array.isArray(node['@graph'])) {
            collectSchemaTypes(node['@graph']);
          }
        };
        for (const scriptEl of document.querySelectorAll('script[type="application/ld+json"]')) {
          try {
            const rawJson = scriptEl.textContent || '';
            if (rawJson.trim()) collectSchemaTypes(JSON.parse(rawJson));
          } catch {
            // Ignore malformed JSON-LD blocks
          }
          if (schemaSet.size >= 4) break;
        }
        const schemaTypes = Array.from(schemaSet);

        const domCues = [];
        if (document.querySelector('pre code, .monaco-editor, .CodeMirror')) domCues.push('code');
        if (document.querySelector('video, iframe[src*="youtube"], iframe[src*="vimeo"], iframe[src*="twitch"]')) domCues.push('video');
        if (document.querySelector('[itemtype*="Product"], [data-price], .add-to-cart, #add-to-cart-button, button[name*="cart" i]')) domCues.push('shop');
        if (document.querySelector('[contenteditable="true"], textarea')) domCues.push('editor');

        return {
          title,
          ogTitle,
          siteName,
          ogType,
          author,
          keywords,
          description: metaDesc,
          headings,
          snippet,
          schemaTypes,
          domCues,
          isSensitivePage
        };
      }
    });
    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

async function evaluateTab(tab, options = {}) {
  if (!tab || typeof tab.id !== 'number' || !tab.url) return;
  if (isSystemOrInternalUrl(tab.url)) return;

  const state = await syncSessionLifecycle();
  const { session, settings } = state;
  if (!isBlockingEnforced(session)) return;

  const hostname = normalizeHostname(tab.url);
  if (!hostname) return;

  const recentBlock = recentlyBlockedByTab.get(tab.id);
  if (recentBlock && recentBlock.url === tab.url && Date.now() - recentBlock.at < 2000) {
    return;
  }

  const phase = options.phase || 'complete';
  const evalTier = phase === 'dom-ready' || phase === 'complete' ? 'dom' : phase;

  // Deduplicate repeated events for the exact same tab state
  const evalSignature = `${tab.url}::${tab.title || ''}::${evalTier}`;
  if (!options.force && lastEvaluatedKeyByTab.get(tab.id) === evalSignature) {
    return;
  }

  const isEarlyNavPhase = phase === 'before-navigate' || phase === 'loading';
  if (inFlightTabs.has(tab.id)) {
    if (!isEarlyNavPhase) {
      pendingReevalTabs.add(tab.id);
    }
    return;
  }
  inFlightTabs.set(tab.id, true);

  try {
    const prior = getDomainPrior(hostname);
    const isAllowlisted =
      settings.alwaysAllowDomains.some(
        (d) => hostname === normalizeHostname(d) || hostname.endsWith(`.${normalizeHostname(d)}`)
      ) ||
      (session.sessionAllowedDomains || []).some(
        (d) => hostname === normalizeHostname(d) || hostname.endsWith(`.${normalizeHostname(d)}`)
      );

    // During 'before-navigate' or 'loading', fast-allow allowlists, hit cached blocks,
    // or fast-block clear distractions / custom blocks / high-confidence URL distractions.
    if (isEarlyNavPhase) {
      if (isAllowlisted) {
        return;
      }

      const cachedEarly = await pipeline.peekCache(
        { url: tab.url, hostname, title: '' },
        { tasks: state.tasks, settings }
      );
      const hasCachedBlock = cachedEarly?.verdict === 'block';

      if (!hasCachedBlock) {
        const isCustomBlock = settings.alwaysBlockDomains.some(
          (d) => hostname === normalizeHostname(d) || hostname.endsWith(`.${normalizeHostname(d)}`)
        );
        if (prior !== 'distraction' && !isCustomBlock) {
          const fastUrlDecision = classifyLocally(
            { url: tab.url, hostname, title: '' },
            state.tasks,
            { strictness: settings.strictness }
          );
          if (!(fastUrlDecision.verdict === 'block' && fastUrlDecision.confidence >= 0.75)) {
            return;
          }
        }
      }
    }

    let pageContext = {
      url: tab.url,
      hostname,
      title: tab.title || '',
      ogTitle: '',
      siteName: '',
      ogType: '',
      author: '',
      keywords: '',
      description: '',
      headings: [],
      snippet: '',
      schemaTypes: [],
      domCues: []
    };

    const needsDomExtract = !isEarlyNavPhase && phase !== 'early-title';
    if (needsDomExtract) {
      const domMeta = await extractPageMetadata(tab.id);
      if (domMeta) {
        pageContext = {
          ...pageContext,
          title: domMeta.title || pageContext.title,
          ogTitle: domMeta.ogTitle || '',
          siteName: domMeta.siteName || '',
          ogType: domMeta.ogType || '',
          author: domMeta.author || '',
          keywords: domMeta.keywords || '',
          description: domMeta.description || '',
          headings: domMeta.headings || [],
          snippet: domMeta.snippet || '',
          schemaTypes: Array.isArray(domMeta.schemaTypes) ? domMeta.schemaTypes : [],
          domCues: Array.isArray(domMeta.domCues) ? domMeta.domCues : [],
          isSensitivePage: Boolean(domMeta.isSensitivePage)
        };
      }
    }

    // Re-check blocking is still enforced after async DOM metadata read; skip extra read on fast phases
    const freshState = needsDomExtract ? await getAllState() : state;
    if (needsDomExtract) {
      cachedLocalState = freshState;
    }
    if (!isBlockingEnforced(freshState.session)) return;

    const decision = await pipeline.classifyPage(pageContext, {
      tasks: freshState.tasks,
      settings: freshState.settings,
      sessionAllowedDomains: freshState.session.sessionAllowedDomains || [],
      fast: true
    });

    if (decision.verdict === 'block') {
      lastEvaluatedKeyByTab.delete(tab.id);
      pendingReevalTabs.delete(tab.id);
      recentlyBlockedByTab.set(tab.id, { url: tab.url, at: Date.now() });
      const blockedUrl = getBlockedPageUrl({
        url: tab.url,
        title: pageContext.title || hostname,
        reason: decision.reason,
        engine: decision.engine,
        category: decision.category
      });
      await chrome.tabs.update(tab.id, { url: blockedUrl });
    } else {
      lastEvaluatedKeyByTab.set(tab.id, evalSignature);
    }

    await appendDecision({
      url: tab.url,
      hostname,
      title: pageContext.title || hostname,
      verdict: decision.verdict,
      confidence: decision.confidence,
      reason: decision.reason,
      category: decision.category,
      engine: decision.engine,
      ...(decision.pageTopic ? { pageTopic: decision.pageTopic } : {}),
      ...(decision.matchedTask ? { matchedTask: decision.matchedTask } : {}),
      ...(decision.relation ? { relation: decision.relation } : {}),
      ...(decision.reconciled ? { reconciled: decision.reconciled } : {}),
      ...(decision.aiError ? { aiError: decision.aiError } : {}),
      timestamp: decision.timestamp
    });

    const latestState = await getAllState();
    if (
      latestState.session &&
      latestState.session.id === freshState.session.id &&
      latestState.session.status === 'active'
    ) {
      const latestSession = {
        ...latestState.session,
        blockedCount: (latestState.session.blockedCount || 0) + (decision.verdict === 'block' ? 1 : 0),
        allowedCount: (latestState.session.allowedCount || 0) + (decision.verdict === 'allow' ? 1 : 0)
      };
      await saveSession(latestSession);
    }
  } catch {
    // Tab may have closed mid-evaluation
  } finally {
    inFlightTabs.delete(tab.id);
    if (pendingReevalTabs.has(tab.id)) {
      pendingReevalTabs.delete(tab.id);
      try {
        const latestTab = await chrome.tabs.get(tab.id);
        if (latestTab && latestTab.url && !isSystemOrInternalUrl(latestTab.url)) {
          await evaluateTab(latestTab, { phase: 'complete' });
        }
      } catch {
        // Tab closed before queued re-evaluation
      }
    }
  }
}

async function evaluateAllOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    for (const tab of tabs) {
      if (tab.url && !isSystemOrInternalUrl(tab.url)) {
        await evaluateTab(tab, { phase: 'complete', force: true });
      }
    }
  } catch {
    // Ignore tab query errors
  }
}

async function buildUiPayload() {
  const now = Date.now();
  const state = await syncSessionLifecycle(now);
  const aiNano = await checkGeminiNanoStatus();
  const effectiveStreak = getEffectiveStreak(state.streak, now);
  const recentDays = getRecentDaysActivity(state.streak, 7, now);
  const history14Days = getRecentDaysActivity(state.streak, 14, now);
  const activeSession = isSessionActive(state.session, now) ? state.session : null;
  const badges = getBadgeShowcase(state.badges, effectiveStreak);
  const unlockedBadgeCount = badges.filter((b) => b.unlocked).length;

  return {
    session: activeSession,
    activePhase: activeSession ? getActivePhase(activeSession, now) : null,
    blockingEnforced: isBlockingEnforced(activeSession, now),
    lastSession: state.session,
    tasks: state.tasks,
    streak: state.streak,
    effectiveStreak,
    recentDays,
    history14Days,
    badges,
    unlockedBadgeCount,
    leaderboard: {
      optedIn: Boolean(state.leaderboard?.optedIn),
      handle: String(state.leaderboard?.handle || ''),
      pendingSyncCount: Array.isArray(state.leaderboardQueue) ? state.leaderboardQueue.length : 0,
      lastSyncedAt: state.leaderboard?.lastSyncedAt || null,
      lastSyncError: String(state.leaderboard?.lastSyncError || '')
    },
    settings: state.settings,
    onboarding: state.onboarding,
    recentDecisions: state.recentDecisions,
    auth: state.authSession?.profile
      ? {
          signedIn: true,
          profile: state.authSession.profile,
          contact: state.authSession.contact || null
        }
      : { signedIn: false, profile: null, contact: null },
    activeStudyRoom: state.activeStudyRoom || null,
    activityAnalysis: state.activityAnalysis || null,
    aiNano,
    now
  };
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(async (details) => {
  const state = await syncSessionLifecycle();
  await syncDynamicBlockRules(state);
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
  }
  if (state.leaderboard?.optedIn && (state.leaderboardQueue || []).length > 0) {
    flushLeaderboardQueue().catch(() => {});
  }
  if (
    details?.reason === 'install' &&
    !state.onboarding?.completed &&
    !state.onboarding?.skipped
  ) {
    try {
      await chrome.tabs.create({ url: chrome.runtime.getURL('src/onboarding/onboarding.html') });
    } catch {
      // Ignore tab creation errors on restricted startup contexts
    }
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await syncSessionLifecycle();
  await syncDynamicBlockRules(state);
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
  }
  if (state.leaderboard?.optedIn && (state.leaderboardQueue || []).length > 0) {
    flushLeaderboardQueue().catch(() => {});
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (
    alarm.name === ALARMS.SESSION_END ||
    alarm.name === ALARMS.PHASE_CHANGE ||
    alarm.name === ALARMS.BADGE_TICK
  ) {
    const state = await syncSessionLifecycle();
    await updateBadge(state.session);
    if (
      alarm.name === ALARMS.BADGE_TICK &&
      state.leaderboard?.optedIn &&
      (state.leaderboardQueue || []).length > 0
    ) {
      flushLeaderboardQueue().catch(() => {});
    }
  } else if (alarm.name === ALARMS.LEADERBOARD_SYNC) {
    await flushLeaderboardQueue().catch(() => {});
  } else if (alarm.name === ALARMS.PRESENCE_HEARTBEAT) {
    await syncPresenceAndRoomProgress();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab || !tab.url) return;
  if (isSystemOrInternalUrl(tab.url)) {
    lastEvaluatedKeyByTab.delete(tabId);
    return;
  }

  if (changeInfo.status === 'loading' || tab.status === 'loading') {
    const prior = getDomainPrior(normalizeHostname(tab.url));
    const supportsEarlyTitle = prior === 'dual-use' || prior === 'unknown';
    if (supportsEarlyTitle && changeInfo.title && !isPlaceholderTitle(changeInfo.title, tab.url)) {
      evaluateTab(tab, { phase: 'early-title' });
    } else {
      evaluateTab(tab, { phase: 'loading' });
    }
  } else if (
    changeInfo.status === 'complete' ||
    (tab.status === 'complete' && (changeInfo.title || changeInfo.url))
  ) {
    evaluateTab(tab, { phase: 'complete' });
  }
});

if (globalThis.chrome?.webNavigation) {
  chrome.webNavigation.onBeforeNavigate.addListener((details) => {
    if (details.frameId !== 0 || !details.url || isSystemOrInternalUrl(details.url)) return;
    evaluateTab({ id: details.tabId, url: details.url, title: '' }, { phase: 'before-navigate' });
  });

  chrome.webNavigation.onCommitted.addListener((details) => {
    if (details.frameId !== 0 || !details.url || isSystemOrInternalUrl(details.url)) return;
    evaluateTab({ id: details.tabId, url: details.url, title: '' }, { phase: 'loading' });
  });

  chrome.webNavigation.onDOMContentLoaded.addListener(async (details) => {
    if (details.frameId !== 0 || !details.url || isSystemOrInternalUrl(details.url)) return;
    let tab = { id: details.tabId, url: details.url, title: '' };
    try {
      const liveTab = await chrome.tabs.get(details.tabId);
      if (liveTab && liveTab.url) tab = liveTab;
    } catch {
      // Fallback to navigation details
    }
    evaluateTab(tab, { phase: 'dom-ready' });
  });

  chrome.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
    if (details.frameId !== 0 || !details.url || isSystemOrInternalUrl(details.url)) return;
    let tab = { id: details.tabId, url: details.url, title: '' };
    try {
      const liveTab = await chrome.tabs.get(details.tabId);
      if (liveTab && liveTab.url) tab = liveTab;
    } catch {
      // Fallback to navigation details
    }
    evaluateTab(tab, { phase: 'dom-ready' });
  });
}

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    if (tab && tab.url && !isSystemOrInternalUrl(tab.url)) {
      await evaluateTab(tab, { phase: 'complete' });
    }
  } catch {
    // Tab closed before lookup
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  inFlightTabs.delete(tabId);
  lastEvaluatedKeyByTab.delete(tabId);
  pendingReevalTabs.delete(tabId);
  recentlyBlockedByTab.delete(tabId);
});

// --- Message API for Popup, Blocked Page, and Options ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const runtimeId = globalThis.chrome?.runtime?.id;
  if (!runtimeId || sender?.id !== runtimeId) {
    sendResponse({ ok: false, error: 'Unauthorized sender.' });
    return false;
  }
  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err?.message || 'Unknown error' }));
  return true;
});

async function handleMessage(message) {
  const { type, payload = {} } = message || {};

  switch (type) {
    case 'GET_STATE': {
      return await buildUiPayload();
    }

    case 'ADD_TASK': {
      const text = String(payload.text || '').trim();
      if (!text) throw new Error('Task cannot be empty.');
      const state = await getAllState();
      const newTask = {
        id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        text: text.slice(0, 160),
        completed: false,
        createdAt: Date.now()
      };
      const nextTasks = [...state.tasks, newTask];
      await saveTasks(nextTasks);
      invalidateCachedLocalState();
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (getEffectiveAiProvider(state.settings) === 'gemini-nano' && state.settings.preferGeminiNano) {
        pipeline.warmRubric(nextTasks, state.settings).catch(() => {});
      }
      if (isBlockingEnforced(state.session)) {
        await syncDynamicBlockRules({ ...state, tasks: nextTasks });
        await evaluateAllOpenTabs();
      }
      return await buildUiPayload();
    }

    case 'TOGGLE_TASK': {
      const state = await getAllState();
      const nextTasks = state.tasks.map((t) =>
        t.id === payload.taskId ? { ...t, completed: !t.completed } : t
      );
      await saveTasks(nextTasks);
      invalidateCachedLocalState();
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (getEffectiveAiProvider(state.settings) === 'gemini-nano' && state.settings.preferGeminiNano) {
        pipeline.warmRubric(nextTasks, state.settings).catch(() => {});
      }
      if (isBlockingEnforced(state.session)) {
        await syncDynamicBlockRules({ ...state, tasks: nextTasks });
        await evaluateAllOpenTabs();
      }
      return await buildUiPayload();
    }

    case 'DELETE_TASK': {
      const state = await getAllState();
      if (isSessionActive(state.session)) {
        const remainingActive = state.tasks.filter(
          (t) => t.id !== payload.taskId && !t.completed
        );
        if (remainingActive.length === 0) {
          throw new Error('Keep at least one active task while a focus session is running.');
        }
      }
      const nextTasks = state.tasks.filter((t) => t.id !== payload.taskId);
      await saveTasks(nextTasks);
      invalidateCachedLocalState();
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (getEffectiveAiProvider(state.settings) === 'gemini-nano' && state.settings.preferGeminiNano) {
        pipeline.warmRubric(nextTasks, state.settings).catch(() => {});
      }
      if (isBlockingEnforced(state.session)) {
        await syncDynamicBlockRules({ ...state, tasks: nextTasks });
        await evaluateAllOpenTabs();
      }
      return await buildUiPayload();
    }

    case 'CLEAR_COMPLETED_TASKS': {
      const state = await getAllState();
      const nextTasks = state.tasks.filter((t) => !t.completed);
      await saveTasks(nextTasks);
      return await buildUiPayload();
    }

    case 'START_SESSION': {
      const now = Date.now();
      const state = await syncSessionLifecycle(now);
      if (isSessionActive(state.session, now)) {
        throw new Error('A focus session is already active.');
      }

      const check = canStartSession(state.tasks);
      if (!check.ok) {
        throw new Error(check.reason);
      }

      let newSession = createSession({
        tasks: state.tasks,
        mode: payload.mode || 'single',
        durationMinutes: payload.durationMinutes,
        pomodoroConfig: payload.pomodoroConfig,
        now
      });

      if (state.leaderboard?.optedIn && state.leaderboardDevice) {
        try {
          const remote = await leaderboardClient.startRemoteSession(state.leaderboardDevice, {
            mode: newSession.mode,
            plannedFocusMinutes: newSession.focusMinutes,
            clientSessionId: newSession.id
          });
          if (remote?.sessionId) {
            newSession = { ...newSession, remoteSessionId: remote.sessionId };
          }
        } catch {
          // Non-blocking: offline focus sessions still proceed and sync on completion
        }
        if ((state.leaderboardQueue || []).length > 0) {
          flushLeaderboardQueue().catch(() => {});
        }
      }

      await clearRecentDecisions();
      await saveSession(newSession);
      cachedLocalState = { ...state, session: newSession };
      await syncAlarmsForSession(newSession, now);
      await updateBadge(newSession, now);
      await syncDynamicBlockRules({ ...state, session: newSession }, now);
      pipeline.clearCache();
      resetGeminiNanoSessions();
      lastEvaluatedKeyByTab.clear();

      if (getEffectiveAiProvider(state.settings) === 'gemini-nano' && state.settings.preferGeminiNano) {
        warmGeminiNanoSession(state.settings.strictness, { fast: true }).catch(() => {});
        pipeline.warmRubric(state.tasks, state.settings).catch(() => {});
      }

      // Evaluate active tab immediately; background tabs evaluate lazily on activation
      await evaluateAllOpenTabs();
      syncPresenceAndRoomProgress(now).catch(() => {});

      return await buildUiPayload();
    }

    case 'SKIP_BREAK': {
      const now = Date.now();
      const state = await syncSessionLifecycle(now);
      if (!isSessionActive(state.session, now)) {
        throw new Error('No active session.');
      }

      const updatedSession = skipCurrentBreak(state.session, now);
      await saveSession(updatedSession);
      cachedLocalState = { ...state, session: updatedSession };
      await syncAlarmsForSession(updatedSession, now);
      await updateBadge(updatedSession, now);
      await syncDynamicBlockRules({ ...state, session: updatedSession }, now);
      lastEvaluatedKeyByTab.clear();

      await evaluateAllOpenTabs();
      syncPresenceAndRoomProgress(now).catch(() => {});
      return await buildUiPayload();
    }

    case 'STOP_SESSION_EARLY': {
      const now = Date.now();
      const state = await syncSessionLifecycle(now);
      if (!isSessionActive(state.session, now)) {
        throw new Error('No active focus session to stop.');
      }

      const stopped = stopSessionEarly(state.session, now);
      const nextStreak = recordEarlyStop(
        state.streak,
        { elapsedMinutes: stopped.elapsedMinutes },
        now
      );

      await saveSession(stopped);
      await saveStreak(nextStreak);
      cachedLocalState = { ...state, session: stopped, streak: nextStreak };
      await syncAlarmsForSession(null, now);
      await updateBadge(null, now);
      await syncDynamicBlockRules({ ...state, session: stopped }, now);
      lastEvaluatedKeyByTab.clear();

      if (state.leaderboard?.optedIn && state.leaderboardDevice && state.session.remoteSessionId) {
        try {
          await leaderboardClient.stopRemoteSession(state.leaderboardDevice, {
            sessionId: state.session.remoteSessionId
          });
        } catch {
          // Ignore network errors on stop
        }
      }

      syncPresenceAndRoomProgress(now).catch(() => {});

      return await buildUiPayload();
    }

    case 'ALLOW_SITE_FOR_SESSION': {
      const state = await syncSessionLifecycle();
      if (!isSessionActive(state.session)) {
        throw new Error('No active focus session.');
      }
      const host = normalizeHostname(payload.hostname || payload.url || '');
      if (!host) throw new Error('Invalid hostname.');

      const existing = Array.isArray(state.session.sessionAllowedDomains)
        ? state.session.sessionAllowedDomains
        : [];
      if (!existing.includes(host)) {
        const updatedSession = {
          ...state.session,
          sessionAllowedDomains: [...existing, host]
        };
        await saveSession(updatedSession);
        cachedLocalState = { ...state, session: updatedSession };
        await syncDynamicBlockRules({ ...state, session: updatedSession });
        pipeline.clearCache();
        lastEvaluatedKeyByTab.clear();
      }
      return await buildUiPayload();
    }

    case 'ALWAYS_ALLOW_DOMAIN': {
      const state = await getAllState();
      const host = normalizeHostname(payload.hostname || payload.url || '');
      if (!host) throw new Error('Invalid hostname.');

      const existing = Array.isArray(state.settings.alwaysAllowDomains)
        ? state.settings.alwaysAllowDomains
        : [];
      if (!existing.some((entry) => normalizeHostname(entry) === host)) {
        const nextSettings = await saveSettings({
          ...state.settings,
          alwaysAllowDomains: [...existing, host]
        });
        cachedLocalState = { ...state, settings: nextSettings };
        await syncDynamicBlockRules({ ...state, settings: nextSettings });
        pipeline.clearCache();
        lastEvaluatedKeyByTab.clear();
      }
      return await buildUiPayload();
    }

    case 'UPDATE_SETTINGS': {
      const state = await getAllState();
      const allowedKeys = new Set([
        'aiProvider',
        'openrouterApiKey',
        'openrouterModel',
        'openrouterUseProxy',
        'strictness',
        'defaultMode',
        'pomodoroCycles',
        'pomodoroWorkMinutes',
        'pomodoroShortBreakMinutes',
        'pomodoroLongBreakMinutes',
        'alwaysAllowDomains',
        'alwaysBlockDomains',
        'ollamaEnabled',
        'ollamaUrl',
        'ollamaModel',
        'preferGeminiNano'
      ]);
      const sanitizedPatch = {};
      for (const [k, v] of Object.entries(payload || {})) {
        if (allowedKeys.has(k)) {
          sanitizedPatch[k] = v;
        }
      }
      if ('aiProvider' in sanitizedPatch) {
        sanitizedPatch.aiProvider =
          sanitizedPatch.aiProvider === 'gemini-nano' ? 'gemini-nano' : 'openrouter';
      }
      if ('strictness' in sanitizedPatch) {
        const validStrictness = new Set(['relaxed', 'balanced', 'strict']);
        sanitizedPatch.strictness = validStrictness.has(sanitizedPatch.strictness)
          ? sanitizedPatch.strictness
          : state.settings.strictness;
      }
      if ('defaultMode' in sanitizedPatch) {
        sanitizedPatch.defaultMode =
          sanitizedPatch.defaultMode === 'pomodoro' ? 'pomodoro' : 'single';
      }
      for (const listKey of ['alwaysAllowDomains', 'alwaysBlockDomains']) {
        if (listKey in sanitizedPatch) {
          const seen = new Set();
          const cleaned = [];
          for (const raw of Array.isArray(sanitizedPatch[listKey]) ? sanitizedPatch[listKey] : []) {
            const host = normalizeHostname(String(raw || ''));
            if (host && !seen.has(host)) {
              seen.add(host);
              cleaned.push(host);
              if (cleaned.length >= 200) break;
            }
          }
          sanitizedPatch[listKey] = cleaned;
        }
      }
      const nextSettings = await saveSettings({
        ...state.settings,
        ...sanitizedPatch
      });
      cachedLocalState = { ...state, settings: nextSettings };
      await syncDynamicBlockRules({ ...state, settings: nextSettings });
      pipeline.clearCache();
      resetGeminiNanoSessions();
      lastEvaluatedKeyByTab.clear();
      if (isSessionActive(state.session)) {
        await evaluateAllOpenTabs();
      }
      return {
        ...(await buildUiPayload()),
        settings: nextSettings
      };
    }

    case 'GET_AI_STATUS': {
      const state = await getAllState();
      const aiNano = await checkGeminiNanoStatus();
      const ollama = state.settings.ollamaEnabled
        ? await checkOllamaStatus(state.settings.ollamaUrl, state.settings.ollamaModel)
        : { reachable: false, hasModel: false, disabled: true };
      const key = String(state.settings.openrouterApiKey || '').trim();
      const openrouter = {
        configured: Boolean(key) || Boolean(state.settings.openrouterUseProxy),
        mode: key ? 'direct' : state.settings.openrouterUseProxy ? 'proxy' : 'none',
        model: state.settings.openrouterModel
      };
      return {
        activeProvider: getEffectiveAiProvider(state.settings),
        aiNano,
        ollama,
        openrouter
      };
    }

    case 'TEST_OPENROUTER': {
      const state = await getAllState();
      const key = payload.apiKey !== undefined ? payload.apiKey : state.settings.openrouterApiKey;
      const useProxy =
        payload.useProxy !== undefined
          ? Boolean(payload.useProxy)
          : !String(key || '').trim() && Boolean(state.settings.openrouterUseProxy);
      return await testOpenRouterDecider(key, {
        useProxy,
        model: state.settings.openrouterModel
      });
    }

    case 'TEST_NANO': {
      return await testGeminiNanoInference();
    }

    case 'TEST_OLLAMA': {
      return await checkOllamaStatus(
        payload.ollamaUrl,
        payload.ollamaModel,
        globalThis.fetch,
        { probeInference: true }
      );
    }

    case 'LEADERBOARD_JOIN': {
      const state = await getAllState();
      const identity = await ensureLeaderboardDevice(state.leaderboardDevice);
      const res = await leaderboardClient.register(identity, payload.handle);
      await saveLeaderboardState({
        optedIn: true,
        handle: res.handle,
        historySynced: false,
        lastSyncedAt: Date.now(),
        lastSyncError: ''
      });

      await syncBackfillIfNeeded();

      if (isSessionActive(state.session) && !state.session.remoteSessionId) {
        try {
          const remote = await leaderboardClient.startRemoteSession(identity, {
            mode: state.session.mode,
            plannedFocusMinutes: state.session.focusMinutes ?? state.session.durationMinutes,
            clientSessionId: state.session.id
          });
          if (remote?.sessionId) {
            const latest = await getAllState();
            if (
              latest.session &&
              latest.session.id === state.session.id &&
              latest.session.status === 'active'
            ) {
              await saveSession({ ...latest.session, remoteSessionId: remote.sessionId });
            }
          }
        } catch {
          // Completion queue will sync via clientSessionId even without remoteSessionId
        }
      }

      await flushLeaderboardQueue().catch(() => {});
      const board = await leaderboardClient.fetchLeaderboard(
        identity,
        payload.window || 'weekly',
        toLocalDateKey(Date.now())
      );
      return { uiState: await buildUiPayload(), board };
    }

    case 'LEADERBOARD_UPDATE_HANDLE': {
      const state = await getAllState();
      if (!state.leaderboard?.optedIn || !state.leaderboardDevice) {
        throw new Error('Join the leaderboard first.');
      }
      const res = await leaderboardClient.updateHandle(state.leaderboardDevice, payload.handle);
      await saveLeaderboardState({
        ...state.leaderboard,
        optedIn: true,
        handle: res.handle
      });
      return await buildUiPayload();
    }

    case 'LEADERBOARD_FETCH': {
      await flushLeaderboardQueue().catch(() => {});
      let state = await getAllState();
      if (!state.leaderboard?.optedIn || !state.leaderboardDevice) {
        throw new Error('Join the leaderboard first.');
      }
      if (!state.leaderboard.historySynced && (state.streak?.totalFocusMinutes || 0) > 0) {
        await syncBackfillIfNeeded();
        await flushLeaderboardQueue().catch(() => {});
        state = await getAllState();
      }
      return await leaderboardClient.fetchLeaderboard(
        state.leaderboardDevice,
        payload.window || 'weekly',
        toLocalDateKey(Date.now())
      );
    }

    case 'LEADERBOARD_EXPORT_KEY': {
      const state = await getAllState();
      if (!state.leaderboard?.optedIn || !state.leaderboardDevice) {
        throw new Error('Join the leaderboard first.');
      }
      return {
        key: exportRecoveryKey(state.leaderboardDevice, state.leaderboard.handle)
      };
    }

    case 'LEADERBOARD_RESTORE_KEY': {
      const parsed = await parseRecoveryKey(payload.key);
      const board = await leaderboardClient.fetchLeaderboard(
        parsed.identity,
        payload.window || 'weekly',
        toLocalDateKey(Date.now())
      );
      await saveLeaderboardDevice(parsed.identity);
      await saveLeaderboardQueue([]);
      await chrome.alarms.clear(ALARMS.LEADERBOARD_SYNC);
      await saveLeaderboardState({
        optedIn: true,
        handle: board.self?.handle || parsed.handle,
        historySynced: true,
        lastSyncedAt: Date.now(),
        lastSyncError: ''
      });
      return { uiState: await buildUiPayload(), board };
    }

    case 'LEADERBOARD_LEAVE': {
      const state = await getAllState();
      if (state.leaderboardDevice) {
        try {
          await leaderboardClient.deleteAccount(state.leaderboardDevice);
        } catch (err) {
          // Allow local opt-out if device was already removed on server
          if (!String(err?.message || '').includes('not registered')) {
            throw err;
          }
        }
      }
      await saveLeaderboardQueue([]);
      await chrome.alarms.clear(ALARMS.LEADERBOARD_SYNC);
      await saveLeaderboardState({
        optedIn: false,
        handle: '',
        historySynced: false,
        lastSyncedAt: null,
        lastSyncError: ''
      });
      return await buildUiPayload();
    }

    case 'RESET_STATS': {
      const fresh = createInitialStreakState();
      await saveStreak(fresh);
      await saveBadges(createInitialBadgesState());
      await clearRecentDecisions();
      return await buildUiPayload();
    }

    case 'GET_DISTRACTION_SUGGESTIONS': {
      const now = Date.now();
      const state = await getAllState();
      const topK = payload.topK ?? DEFAULT_TOP_K;
      const windowDays = payload.windowDays ?? DEFAULT_HISTORY_WINDOW_DAYS;
      const useHistory = payload.useHistory !== false;

      let hasHistoryPermission = false;
      try {
        hasHistoryPermission = Boolean(
          await chrome.permissions?.contains?.({ permissions: ['history'] })
        );
      } catch {
        hasHistoryPermission = false;
      }

      if (useHistory && hasHistoryPermission && chrome.history?.search) {
        const items = await chrome.history.search({
          text: '',
          startTime: now - windowDays * 24 * 60 * 60 * 1000,
          maxResults: 5000
        });
        const result = computeTopKDistractions(items, {
          topK,
          windowDays,
          now,
          alwaysAllowDomains: state.settings.alwaysAllowDomains,
          alwaysBlockDomains: state.settings.alwaysBlockDomains,
          fallbackOnEmpty: true
        });
        return {
          ...result,
          hasHistoryPermission: true,
          historyEmpty: result.source === 'fallback'
        };
      }

      const result = buildFallbackSuggestions({
        topK,
        windowDays,
        alwaysAllowDomains: state.settings.alwaysAllowDomains,
        alwaysBlockDomains: state.settings.alwaysBlockDomains
      });
      return {
        ...result,
        hasHistoryPermission,
        historyEmpty: false
      };
    }

    case 'APPLY_DISTRACTION_SUGGESTIONS': {
      const state = await getAllState();
      const { nextDomains, addedDomains } = mergeBlockedDomains(
        state.settings.alwaysBlockDomains,
        Array.isArray(payload.domains) ? payload.domains : []
      );

      if (addedDomains.length > 0) {
        const nextSettings = await saveSettings({
          ...state.settings,
          alwaysBlockDomains: nextDomains
        });
        cachedLocalState = { ...state, settings: nextSettings };
        await syncDynamicBlockRules({ ...state, settings: nextSettings });
        pipeline.clearCache();
        lastEvaluatedKeyByTab.clear();
        if (isBlockingEnforced(state.session)) {
          await evaluateAllOpenTabs();
        }
      }

      if (payload.markOnboardingComplete) {
        await saveOnboardingState({
          completed: true,
          skipped: false,
          completedAt: Date.now(),
          source: payload.source || 'manual',
          addedCount: addedDomains.length
        });
      }

      return {
        uiState: await buildUiPayload(),
        addedDomains,
        totalBlocked: nextDomains.length
      };
    }

    case 'SKIP_ONBOARDING': {
      await saveOnboardingState({
        completed: false,
        skipped: true,
        completedAt: Date.now(),
        source: 'manual',
        addedCount: 0
      });
      return await buildUiPayload();
    }

    case 'RECORD_DNR_BLOCK': {
      const now = Date.now();
      const state = await syncSessionLifecycle(now);
      if (!isBlockingEnforced(state.session, now)) {
        return { recorded: false };
      }
      const targetUrl = sanitizeHttpUrl(String(payload.url || ''));
      const hostname = normalizeHostname(payload.hostname || targetUrl);
      if (!hostname) {
        return { recorded: false };
      }

      await appendDecision({
        url: targetUrl || `https://${hostname}/`,
        hostname,
        title: hostname,
        verdict: 'block',
        confidence: 1,
        reason: `Blocked instantly before page load (${hostname}).`,
        category: 'instant-block',
        engine: 'dnr-instant',
        timestamp: now
      });

      const latestState = await getAllState();
      if (
        latestState.session &&
        latestState.session.id === state.session.id &&
        latestState.session.status === 'active'
      ) {
        const latestSession = {
          ...latestState.session,
          blockedCount: (latestState.session.blockedCount || 0) + 1
        };
        await saveSession(latestSession);
        cachedLocalState = { ...latestState, session: latestSession };
      }
      return { recorded: true };
    }

    // --- PHASE 2: Auth & Protected Contact ---
    case 'AUTH_GET_STATE': {
      const state = await getAllState();
      if (!state.authSession?.access_token) {
        return { signedIn: false, profile: null, contact: null, accessToken: null, activeStudyRoom: null };
      }
      const token = await supabaseClient.getValidAccessToken({ required: false });
      if (!token) {
        await ensurePresenceHeartbeatAlarm(false);
        return { signedIn: false, profile: null, contact: null, accessToken: null, activeStudyRoom: null };
      }
      const latest = await getAllState();
      return {
        signedIn: true,
        profile: latest.authSession?.profile || null,
        contact: latest.authSession?.contact || null,
        accessToken: token,
        activeStudyRoom: latest.activeStudyRoom || null
      };
    }

    case 'AUTH_SIGNUP': {
      const username = String(payload.username || '').trim();
      const password = String(payload.password || '');
      let contactHandle = '';
      let contactType = 'other';
      if (String(payload.contactHandle || '').trim()) {
        const check = validateContactHandle(payload.contactHandle);
        if (!check.ok) throw new Error(check.error);
        contactHandle = check.normalized;
        contactType = check.type;
      }
      const session = await supabaseClient.signup({ username, password, contactHandle, contactType });
      await ensurePresenceHeartbeatAlarm(true);
      await autoLinkLeaderboardWithUsername(username);
      await syncPresenceAndRoomProgress();
      return {
        signedIn: true,
        profile: session.profile,
        contact: session.contact,
        accessToken: session.access_token
      };
    }

    case 'AUTH_LOGIN': {
      const username = String(payload.username || '').trim();
      const password = String(payload.password || '');
      const session = await supabaseClient.login({ username, password });
      await ensurePresenceHeartbeatAlarm(true);
      await autoLinkLeaderboardWithUsername(session.profile?.username || username);
      await syncPresenceAndRoomProgress();
      return {
        signedIn: true,
        profile: session.profile,
        contact: session.contact,
        accessToken: session.access_token
      };
    }

    case 'AUTH_LOGOUT': {
      const state = await getAllState();
      if (state.authSession?.profile?.id) {
        if (state.activeStudyRoom?.id) {
          await supabaseClient.leaveStudyRoom(state.activeStudyRoom.id).catch(() => {});
        }
        await supabaseClient
          .updatePresence({ userId: state.authSession.profile.id, status: 'offline' })
          .catch(() => {});
      }
      await saveActiveStudyRoom(null);
      await supabaseClient.logout();
      await ensurePresenceHeartbeatAlarm(false);
      return { signedIn: false, profile: null, contact: null, accessToken: null };
    }

    case 'AUTH_UPDATE_CONTACT': {
      const state = await getAllState();
      if (!state.authSession?.profile?.id) throw new Error('Please sign in first.');
      const check = validateContactHandle(payload.contactHandle);
      if (!check.ok) throw new Error(check.error);
      const saved = await supabaseClient.upsertMyContact({
        userId: state.authSession.profile.id,
        contactHandle: check.normalized,
        contactType: check.type
      });
      await saveAuthSession({
        ...state.authSession,
        contact: saved || { contact_handle: check.normalized, contact_type: check.type }
      });
      return { contact: saved, label: check.label };
    }

    // --- PHASE 2: Friends ---
    case 'FRIENDS_LIST': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      if (!myId) throw new Error('Please sign in first.');
      const rows = await supabaseClient.listFriendships(myId);
      const friends = [];
      const incoming = [];
      const outgoing = [];
      for (const row of rows) {
        const isReq = row.requester_id === myId;
        const peer = isReq ? row.addressee : row.requester;
        if (!peer) continue;
        const item = { friendshipId: row.id, peer, status: row.status, createdAt: row.created_at };
        if (row.status === 'accepted') friends.push(item);
        else if (row.status === 'pending' && !isReq) incoming.push(item);
        else if (row.status === 'pending' && isReq) outgoing.push(item);
      }
      const order = { focusing: 0, in_room: 1, online: 2, offline: 3 };
      friends.sort((a, b) => (order[a.peer.presence_status] ?? 4) - (order[b.peer.presence_status] ?? 4));
      return { friends, incoming, outgoing };
    }

    case 'FRIENDS_SEARCH': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      if (!myId) throw new Error('Please sign in first.');
      const rows = await supabaseClient.searchProfiles(payload.query);
      return (Array.isArray(rows) ? rows : []).filter((p) => p.id !== myId);
    }

    case 'FRIENDS_REQUEST': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      if (!myId) throw new Error('Please sign in first.');
      if (!payload.targetUserId) throw new Error('Target user is required.');
      return await supabaseClient.sendFriendRequest(myId, payload.targetUserId);
    }

    case 'FRIENDS_RESPOND': {
      const decision = payload.decision === 'accepted' ? 'accepted' : 'declined';
      return await supabaseClient.respondFriendRequest(payload.friendshipId, decision);
    }

    case 'FRIENDS_REMOVE': {
      await supabaseClient.deleteFriendship(payload.friendshipId);
      return { ok: true };
    }

    // --- PHASE 2: Online Study Rooms ---
    case 'STUDY_ROOM_CREATE': {
      const room = await supabaseClient.createStudyRoom(
        String(payload.topic || 'General Focus'),
        payload.visibility === 'random' ? 'random' : 'friends'
      );
      await saveActiveStudyRoom(room);
      await syncPresenceAndRoomProgress();
      return await supabaseClient.getStudyRoomSnapshot(room.id);
    }

    case 'STUDY_ROOM_JOIN_CODE': {
      const parsed = normalizeRoomCode(payload.roomCode);
      if (!parsed.ok) throw new Error(parsed.error);
      const room = await supabaseClient.joinStudyRoomByCode(parsed.roomCode);
      await saveActiveStudyRoom(room);
      await syncPresenceAndRoomProgress();
      return await supabaseClient.getStudyRoomSnapshot(room.id);
    }

    case 'STUDY_ROOM_RANDOM_MATCH': {
      const room = await supabaseClient.matchRandomStudyRoom(String(payload.topic || 'Any'));
      await saveActiveStudyRoom(room);
      await syncPresenceAndRoomProgress();
      const snapshot = await supabaseClient.getStudyRoomSnapshot(room.id);
      return { ...snapshot, matchedExisting: Boolean(room.matched_existing) };
    }

    case 'STUDY_ROOM_LEAVE': {
      const state = await getAllState();
      const roomId = payload.roomId || state.activeStudyRoom?.id;
      if (roomId) {
        await supabaseClient.leaveStudyRoom(roomId).catch(() => {});
      }
      await saveActiveStudyRoom(null);
      await syncPresenceAndRoomProgress();
      return { ok: true };
    }

    case 'STUDY_ROOM_SNAPSHOT': {
      const state = await getAllState();
      const roomId = payload.roomId || state.activeStudyRoom?.id;
      if (!roomId) return null;
      const snapshot = await supabaseClient.getStudyRoomSnapshot(roomId);
      if (!snapshot?.room || snapshot.room.status !== 'open') {
        await saveActiveStudyRoom(null);
        return null;
      }
      await saveActiveStudyRoom(snapshot.room);
      return snapshot;
    }

    case 'STUDY_ROOM_INVITE_FRIEND': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      const roomId = payload.roomId || state.activeStudyRoom?.id;
      if (!myId || !roomId) throw new Error('Join or create a study room first.');
      if (!payload.inviteeId) throw new Error('Choose a friend to invite.');
      return await supabaseClient.inviteFriendToRoom({
        roomId,
        inviterId: myId,
        inviteeId: payload.inviteeId
      });
    }

    case 'STUDY_ROOM_LIST_INVITES': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      if (!myId) return [];
      return await supabaseClient.listPendingRoomInvites(myId);
    }

    case 'STUDY_ROOM_RESPOND_INVITE': {
      if (payload.decision === 'accepted') {
        const room = await supabaseClient.acceptStudyRoomInvite(payload.inviteId);
        await saveActiveStudyRoom(room);
        await syncPresenceAndRoomProgress();
        return await supabaseClient.getStudyRoomSnapshot(room.id);
      }
      await supabaseClient.declineStudyRoomInvite(payload.inviteId);
      return { declined: true };
    }

    case 'STUDY_ROOM_CHEER': {
      const state = await getAllState();
      const roomId = payload.roomId || state.activeStudyRoom?.id;
      if (!roomId) throw new Error('Not currently in a room.');
      return await supabaseClient.cheerRoomMember(roomId, payload.targetUserId || null);
    }

    case 'STUDY_ROOM_UPLOAD_PROOF': {
      const state = await getAllState();
      const myId = state.authSession?.profile?.id;
      const room = state.activeStudyRoom;
      if (!myId || !room?.id || !room?.room_code) {
        throw new Error('Join a study room before sharing Study-Proof.');
      }
      const bytes = base64ToUint8Array(payload.base64Data);
      if (bytes.byteLength === 0 || bytes.byteLength > 2 * 1024 * 1024) {
        throw new Error('Image must be 2 MB or smaller.');
      }
      const contentType = ['image/jpeg', 'image/png', 'image/webp'].includes(payload.contentType)
        ? payload.contentType
        : 'image/jpeg';
      const ext = contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg';
      const fileName = `proof_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
      const upload = await supabaseClient.uploadStudyProof({
        roomCode: room.room_code,
        userId: myId,
        fileName,
        bytes,
        contentType
      });
      const event = await supabaseClient.recordStudyProofEvent({
        roomId: room.id,
        userId: myId,
        storagePath: upload.path,
        caption: payload.caption || ''
      });
      const signedUrl = await supabaseClient.createSignedProofUrl(upload.path, 1800);
      return { event, signedUrl };
    }

    case 'STUDY_ROOM_SYNC_PROGRESS': {
      await syncPresenceAndRoomProgress();
      return { ok: true };
    }

    case 'RTC_GET_ICE_CONFIG': {
      try {
        return await supabaseClient.getRtcIceConfig();
      } catch {
        return {
          ok: true,
          iceServers: [
            {
              urls: [
                'stun:stun.l.google.com:19302',
                'stun:stun1.l.google.com:19302',
                'stun:stun.cloudflare.com:3478'
              ]
            }
          ],
          hasTurn: false
        };
      }
    }

    // --- PHASE 2: Offline Meetups ---
    case 'OFFLINE_LIST': {
      return await supabaseClient.listOfflineMeetups();
    }

    case 'OFFLINE_CREATE': {
      const check = validateContactHandle(payload.contactHandle);
      if (!check.ok) throw new Error(check.error);
      const subject = String(payload.subject || '').trim();
      const locationText = String(payload.locationText || '').trim();
      if (subject.length < 2) throw new Error('Enter a study subject.');
      if (locationText.length < 2) throw new Error('Enter a meeting location.');
      const startMs = Date.parse(payload.startTime);
      const endMs = Date.parse(payload.endTime);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
        throw new Error('End time must be after start time.');
      }
      return await supabaseClient.createOfflineMeetup({
        subject,
        locationText,
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(endMs).toISOString(),
        maxSeats: Math.max(1, Math.min(10, Number(payload.maxSeats) || 2)),
        visibility: payload.visibility === 'friends' ? 'friends' : 'public',
        contactHandle: check.normalized,
        contactType: check.type
      });
    }

    case 'OFFLINE_CANCEL': {
      await supabaseClient.cancelOfflineMeetup(payload.meetupId);
      return { ok: true };
    }

    case 'OFFLINE_REQUEST': {
      const check = validateContactHandle(payload.contactHandle);
      if (!check.ok) throw new Error(check.error);
      return await supabaseClient.requestOfflineMeetup({
        meetupId: payload.meetupId,
        contactHandle: check.normalized,
        contactType: check.type
      });
    }

    case 'OFFLINE_RESPOND_REQUEST': {
      const decision = payload.decision === 'accepted' ? 'accepted' : 'declined';
      return await supabaseClient.respondOfflineMeetupRequest(payload.requestId, decision);
    }

    // --- PHASE 2: On-Demand Chrome Activity Analysis ---
    case 'RUN_ACTIVITY_ANALYSIS': {
      const now = Date.now();
      const windowDays = [7, 14, 30].includes(Number(payload.windowDays))
        ? Number(payload.windowDays)
        : 14;
      const hasHistory = Boolean(
        await chrome.permissions?.contains?.({ permissions: ['history'] })
      );
      if (!hasHistory || !chrome.history?.search) {
        throw new Error('Chrome history permission is required to analyze your activity.');
      }

      const state = await getAllState();
      const items = await chrome.history.search({
        text: '',
        startTime: now - windowDays * 24 * 60 * 60 * 1000,
        maxResults: 3000
      });

      const visitsByUrl = {};
      if (chrome.history?.getVisits) {
        const topItems = [...items]
          .sort((a, b) => (b.visitCount || 0) - (a.visitCount || 0))
          .slice(0, 120);
        await Promise.all(
          topItems.map(async (item) => {
            if (!item?.url) return;
            try {
              const visits = await chrome.history.getVisits({ url: item.url });
              if (Array.isArray(visits) && visits.length > 0) {
                visitsByUrl[item.url] = visits;
              }
            } catch {
              // Ignore per-URL visit lookup failure
            }
          })
        );
      }

      const { anonymizedPayload, localMetrics } = aggregateChromeActivity(items, visitsByUrl, {
        windowDays,
        now,
        alwaysAllowDomains: state.settings.alwaysAllowDomains,
        alwaysBlockDomains: state.settings.alwaysBlockDomains
      });

      let result;
      try {
        result = await supabaseClient.runActivityAnalysis(anonymizedPayload);
      } catch {
        result = {
          ok: true,
          source: 'local-fallback',
          model: null,
          analysis: buildFallbackActivityAnalysis(anonymizedPayload)
        };
      }

      const record = {
        ...result,
        localMetrics,
        hourlyProfile: anonymizedPayload.hourlyProfile,
        alreadyBlockedDomains: anonymizedPayload.alreadyBlockedDomains
      };
      await saveActivityAnalysis(record);
      return record;
    }

    default:
      throw new Error(`Unknown message type: ${type}`);
  }
}
