import { checkGeminiNanoStatus, downloadGeminiNano } from '../classifier/local-ai.js';
import { getBadgeShowcase } from '../core/badges.js';
import { POMODORO_PRESETS, buildPomodoroPhases } from '../core/pomodoro.js';
import { getActivePhase, getActiveTasks, isBreakPhase } from '../core/session.js';
import { createInitialStreakState, getRecentDaysActivity } from '../core/streak.js';
import { createBadgeSvg } from '../ui/badge-icons.js';

let currentState = null;
let selectedMode = 'single';
let selectedMinutes = 25;
let defaultsInitialized = false;
let countdownTimerId = null;
let currentWindowId = null;

if (globalThis.chrome?.windows?.getCurrent) {
  chrome.windows.getCurrent().then((win) => {
    if (win?.id) currentWindowId = win.id;
  }).catch(() => {});
}

const els = {
  headerStreakPill: document.getElementById('header-streak-pill'),
  openOptionsBtn: document.getElementById('open-options-btn'),
  hubQuickBar: document.getElementById('hub-quick-bar'),
  quickUserLabel: document.getElementById('quick-user-label'),
  aiStatusText: document.getElementById('ai-status-text'),
  enableNanoBtn: document.getElementById('enable-nano-btn'),
  errorBanner: document.getElementById('error-banner'),

  preView: document.getElementById('pre-session-view'),
  activeTaskCount: document.getElementById('active-task-count'),
  taskGateNotice: document.getElementById('task-gate-notice'),
  preTaskForm: document.getElementById('pre-task-form'),
  preTaskInput: document.getElementById('pre-task-input'),
  preTaskList: document.getElementById('pre-task-list'),
  modeSwitch: document.getElementById('mode-switch'),
  singleConfigPanel: document.getElementById('single-config-panel'),
  pomodoroConfigPanel: document.getElementById('pomodoro-config-panel'),
  durationPresets: document.getElementById('duration-presets'),
  customMinutesInput: document.getElementById('custom-minutes-input'),
  pomodoroPresets: document.getElementById('pomodoro-presets'),
  pomoWorkInput: document.getElementById('pomo-work-input'),
  pomoShortInput: document.getElementById('pomo-short-input'),
  pomoCyclesInput: document.getElementById('pomo-cycles-input'),
  pomoLongInput: document.getElementById('pomo-long-input'),
  pomoSummaryText: document.getElementById('pomo-summary-text'),
  startSessionBtn: document.getElementById('start-session-btn'),

  activeView: document.getElementById('active-session-view'),
  timerCard: document.getElementById('timer-card'),
  phasePill: document.getElementById('phase-pill'),
  sessionCounts: document.getElementById('session-counts'),
  countdownDisplay: document.getElementById('countdown-display'),
  sessionProgressBar: document.getElementById('session-progress-bar'),
  pomodoroCycleDots: document.getElementById('pomodoro-cycle-dots'),
  breakBanner: document.getElementById('break-banner'),
  skipBreakBtn: document.getElementById('skip-break-btn'),
  sessionTaskProgress: document.getElementById('session-task-progress'),
  activeTaskForm: document.getElementById('active-task-form'),
  activeTaskInput: document.getElementById('active-task-input'),
  activeTaskList: document.getElementById('active-task-list'),
  recentDecisionsList: document.getElementById('recent-decisions-list'),

  showStopConfirmBtn: document.getElementById('show-stop-confirm-btn'),
  stopConfirmBox: document.getElementById('stop-confirm-box'),
  stopConfirmInput: document.getElementById('stop-confirm-input'),
  confirmStopBtn: document.getElementById('confirm-stop-btn'),
  cancelStopBtn: document.getElementById('cancel-stop-btn'),

  streakCurrent: document.getElementById('streak-current'),
  streakLongest: document.getElementById('streak-longest'),
  streakTotal: document.getElementById('streak-total'),
  streakWeekStrip: document.getElementById('streak-week-strip'),
  popupBadgeStrip: document.getElementById('popup-badge-strip')
};

async function sendAction(type, payload = {}) {
  if (!globalThis.chrome?.runtime?.sendMessage) {
    return null;
  }
  const res = await chrome.runtime.sendMessage({ type, payload });
  if (!res || !res.ok) {
    throw new Error(res?.error || 'Request failed');
  }
  return res.data;
}

function showError(msg) {
  if (!msg) {
    els.errorBanner.classList.add('hidden');
    els.errorBanner.textContent = '';
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.remove('hidden');
}

function formatClock(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function renderTaskList(listEl, tasks) {
  listEl.replaceChildren();
  if (!tasks || tasks.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'muted-text';
    empty.textContent = 'No tasks added yet.';
    listEl.appendChild(empty);
    return;
  }

  for (const task of tasks) {
    const li = document.createElement('li');
    li.className = `task-item${task.completed ? ' completed' : ''}`;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Boolean(task.completed);
    checkbox.addEventListener('change', async () => {
      try {
        showError('');
        currentState = await sendAction('TOGGLE_TASK', { taskId: task.id });
        render();
      } catch (err) {
        showError(err.message);
      }
    });

    const span = document.createElement('span');
    span.className = 'task-text';
    span.textContent = task.text;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'task-del-btn';
    delBtn.title = 'Remove task';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async () => {
      try {
        showError('');
        currentState = await sendAction('DELETE_TASK', { taskId: task.id });
        render();
      } catch (err) {
        showError(err.message);
      }
    });

    li.append(checkbox, span, delBtn);
    listEl.appendChild(li);
  }
}

function renderRecentDecisions(decisions) {
  els.recentDecisionsList.replaceChildren();
  const top = (decisions || []).slice(0, 4);
  if (top.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted-text';
    li.textContent = 'No activity yet.';
    els.recentDecisionsList.appendChild(li);
    return;
  }

  for (const item of top) {
    const li = document.createElement('li');
    li.className = 'decision-item';

    const meta = document.createElement('div');
    meta.className = 'decision-meta';

    const engineMap = {
      'openrouter-decider': 'Decider v1.3',
      'local-ollama': 'Ollama',
      'gemini-nano': 'Gemini Nano',
      'local-heuristic': 'Heuristic',
      'rule-guard': 'Rule',
      'user-rule': 'Rule'
    };
    const engineLabel = engineMap[item.engine] || item.engine || '';

    const host = document.createElement('div');
    host.className = 'decision-host';
    host.textContent = engineLabel
      ? `${item.hostname || 'unknown'} · ${engineLabel}`
      : item.hostname || 'unknown';

    const reason = document.createElement('div');
    reason.className = 'decision-reason';
    reason.textContent = item.aiError ? `${item.reason} (${item.aiError})` : item.reason;

    meta.append(host, reason);

    const verdict = document.createElement('span');
    verdict.className = item.verdict === 'block' ? 'verdict-block' : 'verdict-allow';
    verdict.textContent = item.verdict === 'block' ? 'Blocked' : 'Allowed';

    li.append(meta, verdict);
    els.recentDecisionsList.appendChild(li);
  }
}

function renderBadgeRibbon(badges = []) {
  els.popupBadgeStrip.replaceChildren();
  const list = Array.isArray(badges) && badges.length > 0
    ? badges
    : getBadgeShowcase({}, { currentStreak: 0 });

  for (const badge of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `popup-badge-cell${badge.unlocked ? ' unlocked' : ''}`;
    btn.title = badge.unlocked
      ? `${badge.label} (${badge.milestoneDays}d · ${badge.firstUnlockedDate})`
      : `${badge.label} (${badge.milestoneDays}d · ${badge.remainingDays}d left)`;

    const svg = createBadgeSvg(badge, { size: 24 });
    const lbl = document.createElement('span');
    lbl.className = 'popup-badge-lbl tabular';
    lbl.textContent = `${badge.milestoneDays}d`;

    btn.append(svg, lbl);
    btn.addEventListener('click', () => {
      if (globalThis.chrome?.runtime?.openOptionsPage) {
        chrome.runtime.openOptionsPage();
      }
    });
    els.popupBadgeStrip.appendChild(btn);
  }
}

function renderStreak(effectiveStreak, recentDays, badges = []) {
  const curr = effectiveStreak?.currentStreak ?? 0;
  const best = effectiveStreak?.longestStreak ?? 0;
  const total = effectiveStreak?.totalCompletedSessions ?? 0;
  const unlockedCount = Array.isArray(badges) ? badges.filter((b) => b.unlocked).length : 0;

  const baseLabel = effectiveStreak?.atRisk
    ? `${curr}d at risk`
    : `${curr}d streak`;
  els.headerStreakPill.textContent = unlockedCount > 0
    ? `${baseLabel} · ${unlockedCount} badge${unlockedCount === 1 ? '' : 's'}`
    : baseLabel;
  els.headerStreakPill.classList.toggle('at-risk', Boolean(effectiveStreak?.atRisk));
  els.streakCurrent.textContent = String(curr);
  els.streakLongest.textContent = String(best);
  els.streakTotal.textContent = String(total);

  els.streakWeekStrip.replaceChildren();
  for (const day of recentDays || []) {
    const dot = document.createElement('div');
    dot.className = `day-dot${day.sessions > 0 ? ' done' : ''}${day.isToday ? ' today' : ''}`;
    dot.title = `${day.dateKey}: ${day.sessions} session(s), ${day.minutes}m`;
    dot.textContent = day.label.slice(0, 1);
    els.streakWeekStrip.appendChild(dot);
  }
}

async function renderAiStatusBar(settings) {
  els.enableNanoBtn.classList.add('hidden');
  const hasKey = Boolean(String(settings?.openrouterApiKey || '').trim());
  const hasProxy = Boolean(settings?.openrouterUseProxy);
  const activeProvider =
    settings?.aiProvider === 'openrouter' || settings?.aiProvider === 'gemini-nano'
      ? settings.aiProvider
      : hasKey || hasProxy
        ? 'openrouter'
        : 'gemini-nano';

  if (activeProvider === 'openrouter') {
    els.aiStatusText.textContent =
      hasKey || hasProxy ? 'OpenRouter · Decider v1.3' : 'OpenRouter · Key required';
    return;
  }

  const nano = await checkGeminiNanoStatus();
  if (nano.status === 'available') {
    els.aiStatusText.textContent = 'On-device · Gemini Nano';
  } else if (nano.status === 'downloadable') {
    els.aiStatusText.textContent = 'On-device · Download required';
    els.enableNanoBtn.classList.remove('hidden');
  } else if (nano.status === 'downloading') {
    els.aiStatusText.textContent = 'On-device · Downloading';
  } else {
    els.aiStatusText.textContent = 'On-device · Unavailable';
  }
}

function getPomodoroConfigFromInputs() {
  return {
    workMinutes: Number(els.pomoWorkInput.value),
    shortBreakMinutes: Number(els.pomoShortInput.value),
    cycles: Number(els.pomoCyclesInput.value),
    longBreakMinutes: Number(els.pomoLongInput.value),
    longBreakInterval: currentState?.settings?.pomodoroLongBreakInterval ?? 4
  };
}

function updateModeUi() {
  for (const btn of els.modeSwitch.querySelectorAll('.seg-item')) {
    btn.classList.toggle('active', btn.dataset.mode === selectedMode);
  }
  els.singleConfigPanel.classList.toggle('hidden', selectedMode !== 'single');
  els.pomodoroConfigPanel.classList.toggle('hidden', selectedMode !== 'pomodoro');
}

function updatePomodoroSummary() {
  try {
    const schedule = buildPomodoroPhases(getPomodoroConfigFromInputs(), 0);
    const breakCount = Math.max(0, schedule.config.cycles - 1);
    els.pomoSummaryText.textContent = breakCount > 0
      ? `${schedule.config.cycles} focus rounds (${schedule.totalFocusMinutes}m focus), ${breakCount} break${breakCount === 1 ? '' : 's'} (${schedule.totalBreakMinutes}m unblocked)`
      : `1 focus round (${schedule.totalFocusMinutes}m focus)`;
  } catch (err) {
    els.pomoSummaryText.textContent = err.message;
  }
}

function renderCycleDots(session, activePhase) {
  if (!session || session.mode !== 'pomodoro' || !session.pomodoroConfig) {
    els.pomodoroCycleDots.classList.add('hidden');
    els.pomodoroCycleDots.replaceChildren();
    return;
  }

  els.pomodoroCycleDots.classList.remove('hidden');
  els.pomodoroCycleDots.replaceChildren();
  const totalCycles = session.pomodoroConfig.cycles;
  const onBreak = isBreakPhase(activePhase);

  for (let c = 1; c <= totalCycles; c++) {
    const dot = document.createElement('span');
    dot.className = 'cycle-dot';
    if (activePhase) {
      if (c < activePhase.cycle || (onBreak && c === activePhase.cycle)) {
        dot.classList.add('done');
      } else if (c === activePhase.cycle && !onBreak) {
        dot.classList.add('active-focus');
      } else if (onBreak && c === activePhase.cycle + 1) {
        dot.classList.add('active-break');
      }
    }
    dot.title = `Round ${c} of ${totalCycles}`;
    els.pomodoroCycleDots.appendChild(dot);
  }
}

function updateCountdownTick() {
  const session = currentState?.session;
  if (!session || session.status !== 'active') return;
  const now = Date.now();
  const phase = getActivePhase(session, now);
  if (!phase) {
    clearInterval(countdownTimerId);
    countdownTimerId = null;
    refreshState();
    return;
  }

  const remaining = phase.endsAt - now;
  if (remaining <= 0) {
    clearInterval(countdownTimerId);
    countdownTimerId = null;
    refreshState();
    return;
  }

  els.countdownDisplay.textContent = formatClock(remaining);
  const totalMs = Math.max(1, phase.endsAt - phase.startsAt);
  const pct = Math.min(100, Math.max(0, ((totalMs - remaining) / totalMs) * 100));
  els.sessionProgressBar.style.width = `${pct.toFixed(1)}%`;
}

function render() {
  if (!currentState) {
    const emptyBadges = getBadgeShowcase({}, { currentStreak: 0 });
    renderTaskList(els.preTaskList, []);
    renderStreak(
      { currentStreak: 0, longestStreak: 0, totalCompletedSessions: 0 },
      getRecentDaysActivity(createInitialStreakState(), 7),
      emptyBadges
    );
    renderBadgeRibbon(emptyBadges);
    renderAiStatusBar({});
    return;
  }
  const { session, tasks, effectiveStreak, recentDays, recentDecisions, settings, badges } = currentState;

  if (!defaultsInitialized && settings) {
    defaultsInitialized = true;
    selectedMode = settings.defaultMode === 'pomodoro' ? 'pomodoro' : 'single';
    els.pomoWorkInput.value = String(settings.pomodoroWorkMinutes ?? 25);
    els.pomoShortInput.value = String(settings.pomodoroShortBreakMinutes ?? 5);
    els.pomoCyclesInput.value = String(settings.pomodoroCycles ?? 4);
    els.pomoLongInput.value = String(settings.pomodoroLongBreakMinutes ?? 15);
    updateModeUi();
    updatePomodoroSummary();
  }

  renderStreak(effectiveStreak, recentDays, badges);
  renderBadgeRibbon(badges);
  renderAiStatusBar(settings);

  if (els.quickUserLabel) {
    const auth = currentState.auth;
    const room = currentState.activeStudyRoom;
    if (room?.room_code) {
      els.quickUserLabel.textContent = `Room ${room.room_code}`;
    } else if (auth?.signedIn && auth?.profile?.username) {
      els.quickUserLabel.textContent = `@${auth.profile.username}`;
    } else {
      els.quickUserLabel.textContent = 'Guest';
    }
  }

  if (session && session.status === 'active' && Date.now() < session.endsAt) {
    els.preView.classList.add('hidden');
    els.activeView.classList.remove('hidden');

    const phase = getActivePhase(session, Date.now());
    const onBreak = isBreakPhase(phase);

    els.timerCard.classList.toggle('break-mode', onBreak);
    els.breakBanner.classList.toggle('hidden', !onBreak);

    if (onBreak) {
      els.phasePill.textContent = phase.type === 'long_break'
        ? 'Long break · Sites unblocked'
        : 'Break · Sites unblocked';
    } else if (session.mode === 'pomodoro' && phase) {
      els.phasePill.textContent = `Focus · Round ${phase.cycle} of ${phase.totalCycles}`;
    } else {
      els.phasePill.textContent = 'Focus active';
    }

    renderCycleDots(session, phase);

    const doneCount = tasks.filter((t) => t.completed).length;
    els.sessionTaskProgress.textContent = `${doneCount}/${tasks.length} done`;
    els.sessionCounts.textContent = `${session.blockedCount || 0} blocked · ${session.allowedCount || 0} allowed`;

    renderTaskList(els.activeTaskList, tasks);
    renderRecentDecisions(recentDecisions);
    updateCountdownTick();

    if (!countdownTimerId) {
      countdownTimerId = setInterval(updateCountdownTick, 1000);
    }
  } else {
    if (countdownTimerId) {
      clearInterval(countdownTimerId);
      countdownTimerId = null;
    }
    els.activeView.classList.add('hidden');
    els.preView.classList.remove('hidden');

    const activeTasks = getActiveTasks(tasks);
    els.activeTaskCount.textContent = `${activeTasks.length} active`;
    els.taskGateNotice.classList.toggle('hidden', activeTasks.length > 0);
    els.startSessionBtn.disabled = activeTasks.length === 0;

    updateModeUi();
    updatePomodoroSummary();
    renderTaskList(els.preTaskList, tasks);
  }
}

let liveRefreshTimer = null;
let liveRefreshInFlight = false;
let liveRefreshQueued = false;

async function refreshState() {
  try {
    currentState = await sendAction('GET_STATE');
    render();
  } catch (err) {
    showError(err.message);
  }
}

async function flushLiveRefresh() {
  if (liveRefreshInFlight) {
    liveRefreshQueued = true;
    return;
  }
  liveRefreshInFlight = true;
  try {
    await refreshState();
  } finally {
    liveRefreshInFlight = false;
    if (liveRefreshQueued) {
      liveRefreshQueued = false;
      flushLiveRefresh();
    }
  }
}

function scheduleLiveRefresh() {
  clearTimeout(liveRefreshTimer);
  liveRefreshTimer = setTimeout(flushLiveRefresh, 30);
}

const POPUP_LIVE_STORAGE_KEYS = new Set([
  'lockin_session',
  'lockin_tasks',
  'lockin_streak',
  'lockin_badges',
  'lockin_settings',
  'lockin_recent_decisions'
]);

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (!Object.keys(changes).some((k) => POPUP_LIVE_STORAGE_KEYS.has(k))) return;
    scheduleLiveRefresh();
  });
}

// --- Event Handlers ---

els.openOptionsBtn.addEventListener('click', () => {
  if (globalThis.chrome?.runtime?.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  }
});

if (els.hubQuickBar) {
  els.hubQuickBar.addEventListener('click', async (e) => {
    const btn = e.target.closest('.quick-btn');
    if (!btn) return;
    const targetTab = btn.dataset.openTab || 'study';
    try {
      await chrome.storage?.session?.set?.({ lockin_sidepanel_tab: targetTab });
    } catch {
      // Ignore session storage unavailability
    }
    if (globalThis.chrome?.sidePanel?.open && currentWindowId) {
      try {
        await chrome.sidePanel.open({ windowId: currentWindowId });
        window.close();
        return;
      } catch {
        // Fallback to opening side panel HTML in a tab
      }
    }
    if (globalThis.chrome?.tabs?.create) {
      chrome.tabs.create({ url: chrome.runtime.getURL('src/sidepanel/sidepanel.html') });
      window.close();
    }
  });
}

els.enableNanoBtn.addEventListener('click', async () => {
  try {
    showError('');
    els.enableNanoBtn.disabled = true;
    els.aiStatusText.textContent = 'Starting Gemini Nano download';
    await downloadGeminiNano((ratio) => {
      const pct = Math.round(ratio * 100);
      els.aiStatusText.textContent = `Downloading Gemini Nano: ${pct}%`;
    });
    await refreshState();
  } catch (err) {
    showError(`Gemini Nano setup: ${err.message}`);
  } finally {
    els.enableNanoBtn.disabled = false;
  }
});

async function handleAddTask(inputEl) {
  const text = inputEl.value.trim();
  if (!text) return;
  try {
    showError('');
    currentState = await sendAction('ADD_TASK', { text });
    inputEl.value = '';
    render();
  } catch (err) {
    showError(err.message);
  }
}

els.preTaskForm.addEventListener('submit', (e) => {
  e.preventDefault();
  handleAddTask(els.preTaskInput);
});

els.activeTaskForm.addEventListener('submit', (e) => {
  e.preventDefault();
  handleAddTask(els.activeTaskInput);
});

els.durationPresets.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  const mins = Number(btn.dataset.minutes);
  if (!Number.isFinite(mins)) return;
  selectedMinutes = mins;
  els.customMinutesInput.value = String(mins);
  for (const b of els.durationPresets.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', b === btn);
  }
});

els.customMinutesInput.addEventListener('input', () => {
  const val = Number(els.customMinutesInput.value);
  if (Number.isFinite(val)) {
    selectedMinutes = val;
  }
  for (const b of els.durationPresets.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', Number(b.dataset.minutes) === val);
  }
});

els.modeSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  selectedMode = btn.dataset.mode === 'pomodoro' ? 'pomodoro' : 'single';
  updateModeUi();
});

els.pomodoroPresets.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  const preset = POMODORO_PRESETS[btn.dataset.pomo];
  if (!preset) return;
  els.pomoWorkInput.value = String(preset.workMinutes);
  els.pomoShortInput.value = String(preset.shortBreakMinutes);
  els.pomoCyclesInput.value = String(preset.cycles);
  els.pomoLongInput.value = String(preset.longBreakMinutes);
  for (const b of els.pomodoroPresets.querySelectorAll('.seg-item')) {
    b.classList.toggle('active', b === btn);
  }
  updatePomodoroSummary();
});

for (const input of [els.pomoWorkInput, els.pomoShortInput, els.pomoCyclesInput, els.pomoLongInput]) {
  input.addEventListener('input', () => {
    for (const b of els.pomodoroPresets.querySelectorAll('.seg-item')) {
      b.classList.remove('active');
    }
    updatePomodoroSummary();
  });
}

els.startSessionBtn.addEventListener('click', async () => {
  try {
    showError('');
    els.startSessionBtn.disabled = true;
    const payload = selectedMode === 'pomodoro'
      ? { mode: 'pomodoro', pomodoroConfig: getPomodoroConfigFromInputs() }
      : { mode: 'single', durationMinutes: selectedMinutes };
    currentState = await sendAction('START_SESSION', payload);
    render();
  } catch (err) {
    showError(err.message);
    render();
  }
});

els.skipBreakBtn.addEventListener('click', async () => {
  try {
    showError('');
    els.skipBreakBtn.disabled = true;
    currentState = await sendAction('SKIP_BREAK');
    render();
  } catch (err) {
    showError(err.message);
  } finally {
    els.skipBreakBtn.disabled = false;
  }
});

els.showStopConfirmBtn.addEventListener('click', () => {
  els.stopConfirmBox.classList.remove('hidden');
  els.stopConfirmInput.value = '';
  els.confirmStopBtn.disabled = true;
  els.stopConfirmInput.focus();
});

els.cancelStopBtn.addEventListener('click', () => {
  els.stopConfirmBox.classList.add('hidden');
  els.stopConfirmInput.value = '';
  els.confirmStopBtn.disabled = true;
});

els.stopConfirmInput.addEventListener('input', () => {
  const typed = els.stopConfirmInput.value.trim().toUpperCase();
  els.confirmStopBtn.disabled = typed !== 'STOP';
});

els.confirmStopBtn.addEventListener('click', async () => {
  if (els.stopConfirmInput.value.trim().toUpperCase() !== 'STOP') return;
  try {
    showError('');
    currentState = await sendAction('STOP_SESSION_EARLY');
    els.stopConfirmBox.classList.add('hidden');
    render();
  } catch (err) {
    showError(err.message);
  }
});

refreshState();
