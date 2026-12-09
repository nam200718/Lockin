import { normalizeHostname } from '../classifier/domain-rules.js';
import { getActivePhase, getActiveTasks, isBreakPhase } from '../core/session.js';

const params = new URLSearchParams(window.location.search);
const targetUrl = params.get('url') || '';
const pageTitle = params.get('title') || '';
const reason = params.get('reason') || 'Identified as off-task distraction.';
const engine = params.get('engine') || 'local-heuristic';
const category = params.get('category') || 'distraction';
const hostname = normalizeHostname(targetUrl) || 'This site';

const ENGINE_LABELS = {
  'gemini-nano': 'Gemini Nano',
  'local-ollama': 'Local Ollama',
  'local-heuristic': 'Local classifier',
  'user-rule': 'Custom domain rule'
};

const els = {
  blockedHost: document.getElementById('blocked-host'),
  blockedPageTitle: document.getElementById('blocked-page-title'),
  blockedUrl: document.getElementById('blocked-url'),
  blockedReason: document.getElementById('blocked-reason'),
  blockedEngine: document.getElementById('blocked-engine'),
  blockedCategory: document.getElementById('blocked-category'),
  countdownPill: document.getElementById('countdown-pill'),
  activeTasksList: document.getElementById('active-tasks-list'),
  backToWorkBtn: document.getElementById('back-to-work-btn'),
  falsePositiveBtn: document.getElementById('false-positive-btn'),
  breakUnblockedBanner: document.getElementById('break-unblocked-banner'),
  openSiteBreakBtn: document.getElementById('open-site-break-btn'),
  statusMsg: document.getElementById('status-msg')
};

els.blockedHost.textContent = hostname;
els.blockedPageTitle.textContent = pageTitle || hostname;
els.blockedUrl.textContent = targetUrl || 'Unavailable';
els.blockedReason.textContent = reason;
els.blockedEngine.textContent = ENGINE_LABELS[engine] || engine;
els.blockedCategory.textContent = category;

let activeSession = null;
let refreshingState = false;

function formatClock(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

async function refreshSessionState() {
  if (refreshingState || !globalThis.chrome?.runtime?.sendMessage) return;
  refreshingState = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (res?.ok) {
      activeSession = res.data.session;
    }
  } finally {
    refreshingState = false;
  }
}

function updateCountdown() {
  if (!activeSession || activeSession.status !== 'active') {
    els.countdownPill.className = 'countdown-meta tabular';
    els.countdownPill.textContent = 'Focus session active';
    els.breakUnblockedBanner.classList.add('hidden');
    return;
  }
  const now = Date.now();
  const phase = getActivePhase(activeSession, now);
  if (!phase) {
    els.countdownPill.textContent = 'Session complete';
    els.breakUnblockedBanner.classList.add('hidden');
    refreshSessionState();
    return;
  }

  const rem = phase.endsAt - now;
  if (rem <= 0) {
    refreshSessionState();
    return;
  }

  if (isBreakPhase(phase)) {
    els.countdownPill.className = 'countdown-meta break-active tabular';
    els.countdownPill.textContent = `Break · ${formatClock(rem)}`;
    els.breakUnblockedBanner.classList.toggle('hidden', !targetUrl);
  } else {
    els.countdownPill.className = 'countdown-meta tabular';
    els.breakUnblockedBanner.classList.add('hidden');
    if (activeSession.mode === 'pomodoro') {
      const suffix = phase.cycle < phase.totalCycles ? 'until break' : 'until finish';
      els.countdownPill.textContent = `Round ${phase.cycle} of ${phase.totalCycles} · ${formatClock(rem)} ${suffix}`;
    } else {
      els.countdownPill.textContent = `${formatClock(rem)} remaining`;
    }
  }
}

async function init() {
  if (!globalThis.chrome?.runtime?.sendMessage) {
    const li = document.createElement('li');
    li.textContent = 'Active session tasks appear here.';
    els.activeTasksList.appendChild(li);
    return;
  }

  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (!res?.ok) return;
    const { session, tasks } = res.data;
    activeSession = session;
    updateCountdown();
    setInterval(updateCountdown, 1000);

    const activeTasks = getActiveTasks(tasks);
    els.activeTasksList.replaceChildren();
    if (activeTasks.length === 0) {
      const li = document.createElement('li');
      li.textContent = 'No active tasks.';
      els.activeTasksList.appendChild(li);
    } else {
      for (const task of activeTasks) {
        const li = document.createElement('li');
        li.textContent = task.text;
        els.activeTasksList.appendChild(li);
      }
    }

    if (!activeSession) {
      els.falsePositiveBtn.classList.add('hidden');
    }
  } catch {
    // Ignore errors when session ended
  }
}

els.backToWorkBtn.addEventListener('click', () => {
  if (window.history.length > 2) {
    window.history.go(-2);
  } else {
    window.close();
  }
});

els.falsePositiveBtn.addEventListener('click', async () => {
  if (!hostname || !targetUrl || !globalThis.chrome?.runtime?.sendMessage) return;
  try {
    els.falsePositiveBtn.disabled = true;
    const res = await chrome.runtime.sendMessage({
      type: 'ALLOW_SITE_FOR_SESSION',
      payload: { hostname, url: targetUrl }
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Unable to update session allowlist');
    }
    els.statusMsg.textContent = `Allowed ${hostname} for this session. Redirecting.`;
    els.statusMsg.classList.remove('hidden');
    setTimeout(() => {
      window.location.href = targetUrl;
    }, 350);
  } catch (err) {
    els.falsePositiveBtn.disabled = false;
    els.statusMsg.textContent = err.message;
    els.statusMsg.classList.remove('hidden');
  }
});

els.openSiteBreakBtn.addEventListener('click', () => {
  if (targetUrl) {
    window.location.href = targetUrl;
  }
});

init();
