import { normalizeHostname, sanitizeHttpUrl } from '../classifier/domain-rules.js';
import { extractTargetUrlFromSearch, isDnrBlockedSearch } from '../core/dnr-rules.js';
import { getActivePhase, isBreakPhase } from '../core/session.js';

const rawSearch = window.location.search;
const dnrBlocked = isDnrBlockedSearch(rawSearch);
const targetUrl = sanitizeHttpUrl(extractTargetUrlFromSearch(rawSearch));
const hostname = normalizeHostname(targetUrl) || 'This site';

const els = {
  blockedHost: document.getElementById('blocked-host'),
  countdownPill: document.getElementById('countdown-pill'),
  backToWorkBtn: document.getElementById('back-to-work-btn'),
  falsePositiveBtn: document.getElementById('false-positive-btn'),
  alwaysAllowBtn: document.getElementById('always-allow-btn'),
  breakUnblockedBanner: document.getElementById('break-unblocked-banner'),
  breakBannerText: document.querySelector('#break-unblocked-banner p'),
  openSiteBreakBtn: document.getElementById('open-site-break-btn'),
  statusMsg: document.getElementById('status-msg')
};

function isDomainInList(host, list) {
  if (!host || host === 'This site' || !Array.isArray(list)) return false;
  return list.some((entry) => {
    const clean = normalizeHostname(entry);
    return clean && (host === clean || host.endsWith(`.${clean}`));
  });
}

els.blockedHost.textContent = hostname;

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
    els.countdownPill.textContent = activeSession?.status === 'completed'
      ? 'Session complete'
      : activeSession?.status === 'stopped_early'
        ? 'Session ended'
        : 'Focus session active';
    if (activeSession && activeSession.status !== 'active' && targetUrl) {
      if (els.breakBannerText) {
        els.breakBannerText.textContent = 'Focus session ended. This site is unblocked.';
      }
      els.breakUnblockedBanner.classList.remove('hidden');
      els.falsePositiveBtn.classList.add('hidden');
    } else {
      els.breakUnblockedBanner.classList.add('hidden');
    }
    return;
  }
  const now = Date.now();
  const phase = getActivePhase(activeSession, now);
  if (!phase) {
    els.countdownPill.textContent = 'Session complete';
    if (els.breakBannerText) {
      els.breakBannerText.textContent = 'Focus session ended. This site is unblocked.';
    }
    els.breakUnblockedBanner.classList.toggle('hidden', !targetUrl);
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
    if (els.breakBannerText) {
      els.breakBannerText.textContent = 'Pomodoro break active. Sites are temporarily unblocked until the break ends.';
    }
    els.breakUnblockedBanner.classList.toggle('hidden', !targetUrl);
  } else {
    els.countdownPill.className = 'countdown-meta tabular';
    els.breakUnblockedBanner.classList.add('hidden');
    els.falsePositiveBtn.classList.remove('hidden');
    if (activeSession.mode === 'pomodoro') {
      const suffix = phase.cycle < phase.totalCycles ? 'until break' : 'until finish';
      els.countdownPill.textContent = `Round ${phase.cycle} of ${phase.totalCycles} · ${formatClock(rem)} ${suffix}`;
    } else {
      els.countdownPill.textContent = `${formatClock(rem)} remaining`;
    }
  }
}

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    if (changes.lockin_settings) {
      const nextSettings = changes.lockin_settings.newValue;
      if (targetUrl && isDomainInList(hostname, nextSettings?.alwaysAllowDomains)) {
        els.statusMsg.textContent = `Always unblocked ${hostname}. Redirecting.`;
        els.statusMsg.classList.remove('hidden');
        setTimeout(() => {
          window.location.href = targetUrl;
        }, 250);
        return;
      }
    }

    if (changes.lockin_session) {
      activeSession = changes.lockin_session.newValue || null;
      if (
        activeSession?.status === 'active' &&
        targetUrl &&
        isDomainInList(hostname, activeSession.sessionAllowedDomains)
      ) {
        els.statusMsg.textContent = `Unblocked ${hostname} for this session. Redirecting.`;
        els.statusMsg.classList.remove('hidden');
        setTimeout(() => {
          window.location.href = targetUrl;
        }, 250);
        return;
      }
      updateCountdown();
    }
  });
}

async function init() {
  if (!globalThis.chrome?.runtime?.sendMessage) {
    return;
  }

  if (dnrBlocked && targetUrl) {
    try {
      window.history.replaceState(null, '', `?url=${encodeURIComponent(targetUrl)}`);
    } catch {
      // Ignore history API edge cases
    }
    chrome.runtime.sendMessage({
      type: 'RECORD_DNR_BLOCK',
      payload: { url: targetUrl, hostname }
    }).catch(() => {});
  }

  try {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
    if (!res?.ok) return;
    activeSession = res.data.session;
    updateCountdown();
    setInterval(updateCountdown, 1000);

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
    els.statusMsg.textContent = `Unblocked ${hostname} for this session. Redirecting.`;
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

if (!hostname || hostname === 'This site' || !targetUrl) {
  els.alwaysAllowBtn.classList.add('hidden');
}

els.alwaysAllowBtn.addEventListener('click', async () => {
  if (!hostname || hostname === 'This site' || !targetUrl || !globalThis.chrome?.runtime?.sendMessage) return;
  try {
    els.alwaysAllowBtn.disabled = true;
    els.falsePositiveBtn.disabled = true;
    const res = await chrome.runtime.sendMessage({
      type: 'ALWAYS_ALLOW_DOMAIN',
      payload: { hostname, url: targetUrl }
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Unable to update always-allow list');
    }
    els.statusMsg.textContent = `Always unblocked ${hostname}. Redirecting.`;
    els.statusMsg.classList.remove('hidden');
    setTimeout(() => {
      window.location.href = targetUrl;
    }, 350);
  } catch (err) {
    els.alwaysAllowBtn.disabled = false;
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
