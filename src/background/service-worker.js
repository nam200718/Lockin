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
  recordEarlyStop
} from '../core/streak.js';
import {
  appendDecision,
  clearRecentDecisions,
  getAllState,
  saveBadges,
  saveLeaderboardDevice,
  saveLeaderboardState,
  saveSession,
  saveSettings,
  saveStreak,
  saveTasks
} from '../core/storage.js';
import {
  awardBadgesForStreak,
  createInitialBadgesState,
  getBadgeShowcase
} from '../core/badges.js';
import {
  createLeaderboardClient,
  generateLeaderboardIdentity
} from '../core/leaderboard.js';
import { getDomainPrior, isSystemOrInternalUrl, normalizeHostname } from '../classifier/domain-rules.js';
import {
  checkGeminiNanoStatus,
  checkOllamaStatus,
  resetGeminiNanoSessions,
  testGeminiNanoInference
} from '../classifier/local-ai.js';
import { createClassifierPipeline } from '../classifier/pipeline.js';

const pipeline = createClassifierPipeline();
const leaderboardClient = createLeaderboardClient();
const inFlightTabs = new Map();
const lastEvaluatedKeyByTab = new Map();
const pendingReevalTabs = new Set();

function getBlockedPageUrl(details) {
  const base = chrome.runtime.getURL('src/blocked/blocked.html');
  const params = new URLSearchParams({
    url: details.url || '',
    title: details.title || '',
    reason: details.reason || 'Distracting site blocked during focus session.',
    engine: details.engine || 'local-heuristic',
    category: details.category || 'distraction'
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
    await chrome.action.setBadgeBackgroundColor({ color: '#0f766e' });
    await chrome.action.setBadgeText({ text: `B${mins}m` });
  } else {
    await chrome.action.setBadgeBackgroundColor({ color: '#14532d' });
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

/**
 * Synchronizes active session lifecycle: handles completion + streak credit on expiry,
 * as well as Pomodoro phase transitions (Focus <-> Break temporary unblocking).
 */
async function syncSessionLifecycle(now = Date.now()) {
  const state = await getAllState();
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

    if (state.leaderboard?.optedIn && state.leaderboardDevice && session.remoteSessionId) {
      try {
        await leaderboardClient.completeRemoteSession(state.leaderboardDevice, {
          sessionId: session.remoteSessionId
        });
      } catch {
        // Non-blocking: local session & streak never fail if offline
      }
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
        const author =
          readMeta('meta[name="author"]') ||
          readMeta('meta[property="article:author"]') ||
          (document.querySelector('#owner-name')?.innerText || '').trim();
        const keywords = readMeta('meta[name="keywords"]');
        const metaDesc =
          readMeta('meta[name="description"]') ||
          readMeta('meta[property="og:description"]');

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
        const headings = Array.from(headingSet);

        const contentRoot =
          document.querySelector('main, article, [role="main"], #primary-inner, .post-content') ||
          document.body;
        let rawBody = '';
        if (contentRoot) {
          const skipSelector =
            'nav, header, footer, aside, script, style, noscript, [role="dialog"], [aria-modal="true"], [hidden], [aria-hidden="true"]';
          const blockTexts = [];
          const blocks = contentRoot.querySelectorAll('h1, h2, h3, p, li');
          for (const el of blocks) {
            if (el.closest(skipSelector)) continue;
            const style = globalThis.getComputedStyle ? globalThis.getComputedStyle(el) : null;
            if (style && (style.display === 'none' || style.visibility === 'hidden')) continue;
            const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            if (text) blockTexts.push(text);
          }
          rawBody = blockTexts.join(' ');
          if (rawBody.length < 40) {
            rawBody = contentRoot.innerText || '';
          }
        }
        const snippet = rawBody.replace(/\s+/g, ' ').trim().slice(0, 420);

        return {
          title,
          ogTitle,
          siteName,
          ogType,
          author,
          keywords,
          description: metaDesc,
          headings,
          snippet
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

  // Deduplicate repeated events for the exact same tab state
  const evalSignature = `${tab.url}::${tab.title || ''}::${options.phase || 'complete'}`;
  if (!options.force && lastEvaluatedKeyByTab.get(tab.id) === evalSignature) {
    return;
  }

  if (inFlightTabs.has(tab.id)) {
    if (options.phase !== 'loading') {
      pendingReevalTabs.add(tab.id);
    }
    return;
  }
  inFlightTabs.set(tab.id, true);

  try {
    const prior = getDomainPrior(hostname);

    // During 'loading', only fast-block obvious distractions or explicit custom blocks;
    // wait for title/content on dual-use or unknown sites so we don't misclassify work pages.
    if (options.phase === 'loading') {
      const isCustomBlock = settings.alwaysBlockDomains.some(
        (d) => hostname === normalizeHostname(d) || hostname.endsWith(`.${normalizeHostname(d)}`)
      );
      if (prior !== 'distraction' && !isCustomBlock) {
        return;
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
      snippet: ''
    };

    if (options.phase !== 'loading') {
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
          snippet: domMeta.snippet || ''
        };
      }
    }

    // Re-check blocking is still enforced after async metadata read
    const freshState = await getAllState();
    if (!isBlockingEnforced(freshState.session)) return;

    const decision = await pipeline.classifyPage(pageContext, {
      tasks: freshState.tasks,
      settings: freshState.settings,
      sessionAllowedDomains: freshState.session.sessionAllowedDomains || []
    });

    lastEvaluatedKeyByTab.set(tab.id, evalSignature);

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

    const latestSession = {
      ...freshState.session,
      blockedCount: freshState.session.blockedCount + (decision.verdict === 'block' ? 1 : 0),
      allowedCount: freshState.session.allowedCount + (decision.verdict === 'allow' ? 1 : 0)
    };
    await saveSession(latestSession);

    if (decision.verdict === 'block') {
      lastEvaluatedKeyByTab.delete(tab.id);
      const blockedUrl = getBlockedPageUrl({
        url: tab.url,
        title: pageContext.title || hostname,
        reason: decision.reason,
        engine: decision.engine,
        category: decision.category
      });
      await chrome.tabs.update(tab.id, { url: blockedUrl });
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
    const tabs = await chrome.tabs.query({});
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
      handle: String(state.leaderboard?.handle || '')
    },
    settings: state.settings,
    recentDecisions: state.recentDecisions,
    aiNano,
    now
  };
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(async () => {
  const state = await syncSessionLifecycle();
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await syncSessionLifecycle();
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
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
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab || !tab.url) return;
  if (isSystemOrInternalUrl(tab.url)) {
    lastEvaluatedKeyByTab.delete(tabId);
    return;
  }

  if (changeInfo.status === 'loading' || tab.status === 'loading') {
    evaluateTab(tab, { phase: 'loading' });
  } else if (
    changeInfo.status === 'complete' ||
    (tab.status === 'complete' && (changeInfo.title || changeInfo.url))
  ) {
    evaluateTab(tab, { phase: 'complete' });
  }
});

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
});

// --- Message API for Popup, Blocked Page, and Options ---

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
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
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (isBlockingEnforced(state.session)) {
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
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (isBlockingEnforced(state.session)) {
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
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();
      if (isBlockingEnforced(state.session)) {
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
            plannedFocusMinutes: newSession.focusMinutes
          });
          if (remote?.sessionId) {
            newSession = { ...newSession, remoteSessionId: remote.sessionId };
          }
        } catch {
          // Non-blocking: offline focus sessions still proceed
        }
      }

      await clearRecentDecisions();
      await saveSession(newSession);
      await syncAlarmsForSession(newSession, now);
      await updateBadge(newSession, now);
      pipeline.clearCache();
      resetGeminiNanoSessions();
      lastEvaluatedKeyByTab.clear();

      // Immediately block any already-open distracting tabs
      await evaluateAllOpenTabs();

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
      await syncAlarmsForSession(updatedSession, now);
      await updateBadge(updatedSession, now);
      lastEvaluatedKeyByTab.clear();

      await evaluateAllOpenTabs();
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
      await syncAlarmsForSession(null, now);
      await updateBadge(null, now);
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
        pipeline.clearCache();
        lastEvaluatedKeyByTab.clear();
      }
      return await buildUiPayload();
    }

    case 'UPDATE_SETTINGS': {
      const state = await getAllState();
      const nextSettings = await saveSettings({
        ...state.settings,
        ...payload
      });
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

    case 'TEST_CLASSIFY_URL': {
      const state = await getAllState();
      const testTasks = Array.isArray(payload.tasks) && payload.tasks.length > 0
        ? payload.tasks
        : state.tasks;
      const result = await pipeline.classifyPage(
        {
          url: payload.url || '',
          title: payload.title || '',
          description: payload.description || '',
          headings: [],
          snippet: ''
        },
        {
          tasks: testTasks,
          settings: state.settings,
          sessionAllowedDomains: [],
          bypassCache: true
        }
      );
      return result;
    }

    case 'GET_AI_STATUS': {
      const state = await getAllState();
      const aiNano = await checkGeminiNanoStatus();
      const ollama = state.settings.ollamaEnabled
        ? await checkOllamaStatus(state.settings.ollamaUrl, state.settings.ollamaModel)
        : { reachable: false, hasModel: false, disabled: true };
      return { aiNano, ollama };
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
      await saveLeaderboardState({ optedIn: true, handle: res.handle });
      const board = await leaderboardClient.fetchLeaderboard(identity, payload.window || 'weekly');
      return { uiState: await buildUiPayload(), board };
    }

    case 'LEADERBOARD_UPDATE_HANDLE': {
      const state = await getAllState();
      if (!state.leaderboard?.optedIn || !state.leaderboardDevice) {
        throw new Error('Join the leaderboard first.');
      }
      const res = await leaderboardClient.updateHandle(state.leaderboardDevice, payload.handle);
      await saveLeaderboardState({ optedIn: true, handle: res.handle });
      return await buildUiPayload();
    }

    case 'LEADERBOARD_FETCH': {
      const state = await getAllState();
      if (!state.leaderboard?.optedIn || !state.leaderboardDevice) {
        throw new Error('Join the leaderboard first.');
      }
      return await leaderboardClient.fetchLeaderboard(state.leaderboardDevice, payload.window || 'weekly');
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
      await saveLeaderboardState({ optedIn: false, handle: '' });
      return await buildUiPayload();
    }

    case 'RESET_STATS': {
      const fresh = createInitialStreakState();
      await saveStreak(fresh);
      await saveBadges(createInitialBadgesState());
      await clearRecentDecisions();
      return await buildUiPayload();
    }

    default:
      throw new Error(`Unknown message type: ${type}`);
  }
}
