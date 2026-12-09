import { ALARMS } from '../core/constants.js';
import {
  canStartSession,
  completeSession,
  createSession,
  getRemainingMs,
  isSessionActive,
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
  saveSession,
  saveSettings,
  saveStreak,
  saveTasks
} from '../core/storage.js';
import { getDomainPrior, isSystemOrInternalUrl, normalizeHostname } from '../classifier/domain-rules.js';
import { checkGeminiNanoStatus, checkOllamaStatus } from '../classifier/local-ai.js';
import { createClassifierPipeline } from '../classifier/pipeline.js';

const pipeline = createClassifierPipeline();
const inFlightTabs = new Map();
const lastEvaluatedKeyByTab = new Map();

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
  const mins = Math.max(1, Math.ceil(getRemainingMs(session, now) / 60_000));
  await chrome.action.setBadgeBackgroundColor({ color: '#4f46e5' });
  await chrome.action.setBadgeText({ text: `${mins}m` });
}

async function syncAlarmsForSession(session) {
  await chrome.alarms.clear(ALARMS.SESSION_END);
  await chrome.alarms.clear(ALARMS.BADGE_TICK);
  if (session && isSessionActive(session)) {
    await chrome.alarms.create(ALARMS.SESSION_END, { when: session.endsAt });
    await chrome.alarms.create(ALARMS.BADGE_TICK, { periodInMinutes: 1 });
  }
}

/**
 * Checks whether an active session has expired; if so, completes it and awards streak credit.
 */
async function checkSessionExpiry(now = Date.now()) {
  const state = await getAllState();
  const { session, tasks, streak } = state;

  if (session && session.status === 'active' && now >= session.endsAt) {
    const completed = completeSession(session, now);
    const completedTasksCount = tasks.filter((t) => t.completed).length;
    const nextStreak = recordCompletedSession(
      streak,
      {
        durationMinutes: session.durationMinutes,
        tasksCompleted: completedTasksCount
      },
      now
    );

    await saveSession(completed);
    await saveStreak(nextStreak);
    await syncAlarmsForSession(null);
    await updateBadge(null, now);
    lastEvaluatedKeyByTab.clear();

    const effective = getEffectiveStreak(nextStreak, now);
    try {
      await chrome.notifications.create(`focus-complete-${completed.id}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
        title: 'Focus Session Complete!',
        message: `You stayed focused for ${session.durationMinutes} min. Current streak: ${effective.currentStreak} day${effective.currentStreak === 1 ? '' : 's'}!`
      });
    } catch {
      // Ignore notification permission edge cases
    }

    return { ...state, session: completed, streak: nextStreak };
  }

  return state;
}

async function extractPageMetadata(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const title = document.title || '';
        const metaDesc = document.querySelector('meta[name="description"]')?.getAttribute('content') ||
          document.querySelector('meta[property="og:description"]')?.getAttribute('content') ||
          '';
        const headings = Array.from(document.querySelectorAll('h1, h2'))
          .slice(0, 5)
          .map((el) => (el.innerText || '').trim())
          .filter(Boolean);
        const rawBody = document.body?.innerText || '';
        const snippet = rawBody.replace(/\s+/g, ' ').trim().slice(0, 400);
        return { title, description: metaDesc, headings, snippet };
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

  const state = await checkSessionExpiry();
  const { session, tasks, settings } = state;
  if (!isSessionActive(session)) return;

  const hostname = normalizeHostname(tab.url);
  if (!hostname) return;

  // Deduplicate repeated events for the exact same tab state
  const evalSignature = `${tab.url}::${tab.title || ''}::${options.phase || 'complete'}`;
  if (!options.force && lastEvaluatedKeyByTab.get(tab.id) === evalSignature) {
    return;
  }

  if (inFlightTabs.has(tab.id)) {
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
          description: domMeta.description || '',
          headings: domMeta.headings || [],
          snippet: domMeta.snippet || ''
        };
      }
    }

    // Re-check session is still active after async metadata read
    const freshState = await getAllState();
    if (!isSessionActive(freshState.session)) return;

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
      timestamp: decision.timestamp
    });

    const latestSession = {
      ...freshState.session,
      blockedCount: freshState.session.blockedCount + (decision.verdict === 'block' ? 1 : 0),
      allowedCount: freshState.session.allowedCount + (decision.verdict === 'allow' ? 1 : 0)
    };
    await saveSession(latestSession);

    if (decision.verdict === 'block') {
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
  const state = await checkSessionExpiry(now);
  const aiNano = await checkGeminiNanoStatus();
  const effectiveStreak = getEffectiveStreak(state.streak, now);
  const recentDays = getRecentDaysActivity(state.streak, 7, now);
  const history14Days = getRecentDaysActivity(state.streak, 14, now);

  return {
    session: isSessionActive(state.session, now) ? state.session : null,
    lastSession: state.session,
    tasks: state.tasks,
    streak: state.streak,
    effectiveStreak,
    recentDays,
    history14Days,
    settings: state.settings,
    recentDecisions: state.recentDecisions,
    aiNano,
    now
  };
}

// --- Chrome Event Listeners ---

chrome.runtime.onInstalled.addListener(async () => {
  const state = await checkSessionExpiry();
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await checkSessionExpiry();
  if (isSessionActive(state.session)) {
    await syncAlarmsForSession(state.session);
    await updateBadge(state.session);
  } else {
    await updateBadge(null);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === ALARMS.SESSION_END || alarm.name === ALARMS.BADGE_TICK) {
    const state = await checkSessionExpiry();
    await updateBadge(state.session);
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!tab || !tab.url || isSystemOrInternalUrl(tab.url)) return;

  if (changeInfo.status === 'loading') {
    evaluateTab(tab, { phase: 'loading' });
  } else if (changeInfo.status === 'complete' || changeInfo.title || changeInfo.url) {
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
      return await buildUiPayload();
    }

    case 'TOGGLE_TASK': {
      const state = await getAllState();
      const nextTasks = state.tasks.map((t) =>
        t.id === payload.taskId ? { ...t, completed: !t.completed } : t
      );
      await saveTasks(nextTasks);
      pipeline.clearCache();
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
      const state = await checkSessionExpiry(now);
      if (isSessionActive(state.session, now)) {
        throw new Error('A focus session is already active.');
      }

      const check = canStartSession(state.tasks);
      if (!check.ok) {
        throw new Error(check.reason);
      }

      const newSession = createSession({
        tasks: state.tasks,
        durationMinutes: payload.durationMinutes,
        now
      });

      await clearRecentDecisions();
      await saveSession(newSession);
      await syncAlarmsForSession(newSession);
      await updateBadge(newSession, now);
      pipeline.clearCache();
      lastEvaluatedKeyByTab.clear();

      // Immediately block any already-open distracting tabs
      await evaluateAllOpenTabs();

      return await buildUiPayload();
    }

    case 'STOP_SESSION_EARLY': {
      const now = Date.now();
      const state = await checkSessionExpiry(now);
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
      await syncAlarmsForSession(null);
      await updateBadge(null, now);
      lastEvaluatedKeyByTab.clear();

      return await buildUiPayload();
    }

    case 'ALLOW_SITE_FOR_SESSION': {
      const state = await checkSessionExpiry();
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

    case 'TEST_OLLAMA': {
      return await checkOllamaStatus(payload.ollamaUrl, payload.ollamaModel);
    }

    case 'RESET_STATS': {
      const fresh = createInitialStreakState();
      await saveStreak(fresh);
      await clearRecentDecisions();
      return await buildUiPayload();
    }

    default:
      throw new Error(`Unknown message type: ${type}`);
  }
}
