import { checkGeminiNanoStatus, downloadGeminiNano } from '../classifier/local-ai.js';
import { getActiveTasks } from '../core/session.js';

let currentState = null;
let selectedMinutes = 25;
let countdownTimerId = null;

const els = {
  headerStreakPill: document.getElementById('header-streak-pill'),
  openOptionsBtn: document.getElementById('open-options-btn'),
  aiDot: document.getElementById('ai-dot'),
  aiStatusText: document.getElementById('ai-status-text'),
  enableNanoBtn: document.getElementById('enable-nano-btn'),
  errorBanner: document.getElementById('error-banner'),

  preView: document.getElementById('pre-session-view'),
  activeTaskCount: document.getElementById('active-task-count'),
  taskGateNotice: document.getElementById('task-gate-notice'),
  preTaskForm: document.getElementById('pre-task-form'),
  preTaskInput: document.getElementById('pre-task-input'),
  preTaskList: document.getElementById('pre-task-list'),
  durationPresets: document.getElementById('duration-presets'),
  customMinutesInput: document.getElementById('custom-minutes-input'),
  startSessionBtn: document.getElementById('start-session-btn'),

  activeView: document.getElementById('active-session-view'),
  sessionCounts: document.getElementById('session-counts'),
  countdownDisplay: document.getElementById('countdown-display'),
  sessionProgressBar: document.getElementById('session-progress-bar'),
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
  streakWeekStrip: document.getElementById('streak-week-strip')
};

async function sendAction(type, payload = {}) {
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
    li.textContent = 'Browse normally — local AI evaluates pages in real time.';
    els.recentDecisionsList.appendChild(li);
    return;
  }

  for (const item of top) {
    const li = document.createElement('li');
    li.className = 'decision-item';

    const meta = document.createElement('div');
    meta.className = 'decision-meta';

    const host = document.createElement('div');
    host.className = 'decision-host';
    host.textContent = item.hostname || 'unknown';

    const reason = document.createElement('div');
    reason.className = 'decision-reason';
    reason.textContent = `${item.engine}: ${item.reason}`;

    meta.append(host, reason);

    const badge = document.createElement('span');
    badge.className = `pill ${item.verdict === 'block' ? 'pill-block' : 'pill-allow'}`;
    badge.textContent = item.verdict === 'block' ? 'Blocked' : 'Allowed';

    li.append(meta, badge);
    els.recentDecisionsList.appendChild(li);
  }
}

function renderStreak(effectiveStreak, recentDays) {
  const curr = effectiveStreak?.currentStreak ?? 0;
  const best = effectiveStreak?.longestStreak ?? 0;
  const total = effectiveStreak?.totalCompletedSessions ?? 0;

  els.headerStreakPill.textContent = effectiveStreak?.atRisk
    ? `${curr}d at risk!`
    : `${curr}d streak`;
  els.streakCurrent.textContent = String(curr);
  els.streakLongest.textContent = String(best);
  els.streakTotal.textContent = String(total);

  els.streakWeekStrip.replaceChildren();
  for (const day of recentDays || []) {
    const dot = document.createElement('div');
    dot.className = `day-dot${day.sessions > 0 ? ' done' : ''}${day.isToday ? ' today' : ''}`;
    dot.title = `${day.dateKey}: ${day.sessions} session(s), ${day.minutes}m`;
    dot.textContent = day.label.slice(0, 2);
    els.streakWeekStrip.appendChild(dot);
  }
}

async function renderAiStatusBar(settings) {
  const nano = await checkGeminiNanoStatus();
  els.enableNanoBtn.classList.add('hidden');
  els.aiDot.classList.remove('amber');

  if (settings?.preferGeminiNano && nano.status === 'available') {
    els.aiStatusText.textContent = 'AI: Gemini Nano (On-Device • $0)';
  } else if (settings?.preferGeminiNano && nano.status === 'downloadable') {
    els.aiDot.classList.add('amber');
    els.aiStatusText.textContent = 'AI: Local Smart Classifier (Nano ready)';
    els.enableNanoBtn.classList.remove('hidden');
  } else if (settings?.preferGeminiNano && nano.status === 'downloading') {
    els.aiDot.classList.add('amber');
    els.aiStatusText.textContent = 'AI: Downloading Gemini Nano...';
  } else if (settings?.ollamaEnabled) {
    els.aiStatusText.textContent = `AI: Local Ollama (${settings.ollamaModel})`;
  } else {
    els.aiStatusText.textContent = 'AI: Local Smart Classifier ($0)';
  }
}

function updateCountdownTick() {
  const session = currentState?.session;
  if (!session || session.status !== 'active') return;
  const now = Date.now();
  const remaining = session.endsAt - now;
  if (remaining <= 0) {
    clearInterval(countdownTimerId);
    countdownTimerId = null;
    refreshState();
    return;
  }

  els.countdownDisplay.textContent = formatClock(remaining);
  const totalMs = Math.max(1, session.endsAt - session.startedAt);
  const pct = Math.min(100, Math.max(0, ((totalMs - remaining) / totalMs) * 100));
  els.sessionProgressBar.style.width = `${pct.toFixed(1)}%`;
}

function render() {
  if (!currentState) return;
  const { session, tasks, effectiveStreak, recentDays, recentDecisions, settings } = currentState;

  renderStreak(effectiveStreak, recentDays);
  renderAiStatusBar(settings);

  if (session && session.status === 'active' && Date.now() < session.endsAt) {
    els.preView.classList.add('hidden');
    els.activeView.classList.remove('hidden');

    const doneCount = tasks.filter((t) => t.completed).length;
    els.sessionTaskProgress.textContent = `${doneCount}/${tasks.length} done`;
    els.sessionCounts.textContent = `${session.blockedCount || 0} blocked • ${session.allowedCount || 0} allowed`;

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

    renderTaskList(els.preTaskList, tasks);
  }
}

async function refreshState() {
  try {
    currentState = await sendAction('GET_STATE');
    render();
  } catch (err) {
    showError(err.message);
  }
}

// --- Event Handlers ---

els.openOptionsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

els.enableNanoBtn.addEventListener('click', async () => {
  try {
    showError('');
    els.enableNanoBtn.disabled = true;
    els.aiStatusText.textContent = 'Starting Gemini Nano download...';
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
  const btn = e.target.closest('.preset-btn');
  if (!btn) return;
  const mins = Number(btn.dataset.minutes);
  if (!Number.isFinite(mins)) return;
  selectedMinutes = mins;
  els.customMinutesInput.value = String(mins);
  for (const b of els.durationPresets.querySelectorAll('.preset-btn')) {
    b.classList.toggle('active', b === btn);
  }
});

els.customMinutesInput.addEventListener('input', () => {
  const val = Number(els.customMinutesInput.value);
  if (Number.isFinite(val)) {
    selectedMinutes = val;
  }
  for (const b of els.durationPresets.querySelectorAll('.preset-btn')) {
    b.classList.toggle('active', Number(b.dataset.minutes) === val);
  }
});

els.startSessionBtn.addEventListener('click', async () => {
  try {
    showError('');
    els.startSessionBtn.disabled = true;
    currentState = await sendAction('START_SESSION', { durationMinutes: selectedMinutes });
    render();
  } catch (err) {
    showError(err.message);
    render();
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
