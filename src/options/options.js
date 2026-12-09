import { STREAK_MILESTONES } from '../core/constants.js';
import { checkGeminiNanoStatus, downloadGeminiNano } from '../classifier/local-ai.js';
import { createInitialStreakState, getRecentDaysActivity } from '../core/streak.js';

const els = {
  saveToast: document.getElementById('save-toast'),
  nanoStatusBadge: document.getElementById('nano-status-badge'),
  preferNanoCheckbox: document.getElementById('prefer-nano-checkbox'),
  downloadNanoBtn: document.getElementById('download-nano-btn'),
  nanoProgressText: document.getElementById('nano-progress-text'),

  ollamaEnabledCheckbox: document.getElementById('ollama-enabled-checkbox'),
  ollamaUrlInput: document.getElementById('ollama-url-input'),
  ollamaModelInput: document.getElementById('ollama-model-input'),
  testOllamaBtn: document.getElementById('test-ollama-btn'),
  ollamaTestResult: document.getElementById('ollama-test-result'),

  strictnessSelect: document.getElementById('strictness-select'),
  defaultModeSelect: document.getElementById('default-mode-select'),
  defaultPomoCycles: document.getElementById('default-pomo-cycles'),
  defaultPomoWork: document.getElementById('default-pomo-work'),
  defaultPomoShort: document.getElementById('default-pomo-short'),
  defaultPomoLong: document.getElementById('default-pomo-long'),
  saveAiSettingsBtn: document.getElementById('save-ai-settings-btn'),

  statCurrentStreak: document.getElementById('stat-current-streak'),
  statLongestStreak: document.getElementById('stat-longest-streak'),
  statTotalMinutes: document.getElementById('stat-total-minutes'),
  statCompletedVsStopped: document.getElementById('stat-completed-vs-stopped'),
  milestonesRow: document.getElementById('milestones-row'),
  history14Grid: document.getElementById('history-14-grid'),
  resetStatsBtn: document.getElementById('reset-stats-btn'),

  alwaysAllowTextarea: document.getElementById('always-allow-textarea'),
  alwaysBlockTextarea: document.getElementById('always-block-textarea'),
  saveRulesBtn: document.getElementById('save-rules-btn'),

  testerTasksInput: document.getElementById('tester-tasks-input'),
  testerUrlInput: document.getElementById('tester-url-input'),
  testerTitleInput: document.getElementById('tester-title-input'),
  runTestBtn: document.getElementById('run-test-btn'),
  testerOutput: document.getElementById('tester-output')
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

function showSavedToast(label = 'Saved') {
  els.saveToast.textContent = label;
  els.saveToast.classList.remove('hidden');
  setTimeout(() => els.saveToast.classList.add('hidden'), 2000);
}

function parseDomainLines(raw) {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
}

async function refreshNanoStatus() {
  const nano = await checkGeminiNanoStatus();
  if (nano.status === 'available') {
    els.nanoStatusBadge.textContent = `Ready (${nano.api})`;
    els.downloadNanoBtn.disabled = true;
    els.downloadNanoBtn.textContent = 'Gemini Nano ready';
  } else if (nano.status === 'downloadable') {
    els.nanoStatusBadge.textContent = 'Supported, ready to download';
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Download Gemini Nano';
  } else if (nano.status === 'downloading') {
    els.nanoStatusBadge.textContent = 'Downloading in background';
    els.downloadNanoBtn.disabled = true;
  } else {
    els.nanoStatusBadge.textContent = 'Unavailable in this Chrome profile';
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Retry check';
  }
}

function renderAnalytics(state) {
  const eff = state.effectiveStreak;
  els.statCurrentStreak.textContent = String(eff.currentStreak);
  els.statLongestStreak.textContent = String(eff.longestStreak);
  els.statTotalMinutes.textContent = `${eff.totalFocusMinutes}m`;
  els.statCompletedVsStopped.textContent = `${eff.totalCompletedSessions} / ${eff.totalStoppedEarly}`;

  els.milestonesRow.replaceChildren();
  for (const m of STREAK_MILESTONES) {
    const unlocked = eff.unlockedMilestones.includes(m);
    const item = document.createElement('span');
    item.className = `milestone-item${unlocked ? ' unlocked' : ''}`;
    item.textContent = unlocked ? `${m}d ✓` : `${m}d`;
    els.milestonesRow.appendChild(item);
  }

  els.history14Grid.replaceChildren();
  for (const day of state.history14Days || []) {
    const cell = document.createElement('div');
    cell.className = `history-cell${day.sessions > 0 ? ' completed' : ''}${day.isToday ? ' today' : ''}`;
    cell.title = `${day.dateKey}: ${day.sessions} session(s), ${day.minutes}m, ${day.stoppedEarly} early stop(s)`;

    const dateLine = document.createElement('div');
    dateLine.textContent = day.shortDate;
    const minLine = document.createElement('strong');
    minLine.textContent = day.minutes > 0 ? `${day.minutes}m` : '0m';

    cell.append(dateLine, minLine);
    els.history14Grid.appendChild(cell);
  }
}

function renderSettings(settings) {
  els.preferNanoCheckbox.checked = Boolean(settings.preferGeminiNano);
  els.ollamaEnabledCheckbox.checked = Boolean(settings.ollamaEnabled);
  els.ollamaUrlInput.value = settings.ollamaUrl || 'http://localhost:11434';
  els.ollamaModelInput.value = settings.ollamaModel || 'llama3.2:1b';
  els.strictnessSelect.value = settings.strictness || 'balanced';
  els.defaultModeSelect.value = settings.defaultMode === 'pomodoro' ? 'pomodoro' : 'single';
  els.defaultPomoCycles.value = String(settings.pomodoroCycles ?? 4);
  els.defaultPomoWork.value = String(settings.pomodoroWorkMinutes ?? 25);
  els.defaultPomoShort.value = String(settings.pomodoroShortBreakMinutes ?? 5);
  els.defaultPomoLong.value = String(settings.pomodoroLongBreakMinutes ?? 15);
  els.alwaysAllowTextarea.value = (settings.alwaysAllowDomains || []).join('\n');
  els.alwaysBlockTextarea.value = (settings.alwaysBlockDomains || []).join('\n');
}

async function init() {
  const state = await sendAction('GET_STATE');
  if (state) {
    renderSettings(state.settings);
    renderAnalytics(state);
  } else {
    renderAnalytics({
      effectiveStreak: {
        currentStreak: 0,
        longestStreak: 0,
        totalFocusMinutes: 0,
        totalCompletedSessions: 0,
        totalStoppedEarly: 0,
        unlockedMilestones: []
      },
      history14Days: getRecentDaysActivity(createInitialStreakState(), 14)
    });
  }
  await refreshNanoStatus();
}

els.downloadNanoBtn.addEventListener('click', async () => {
  try {
    els.downloadNanoBtn.disabled = true;
    els.nanoProgressText.textContent = 'Initializing';
    await downloadGeminiNano((ratio) => {
      els.nanoProgressText.textContent = `Downloading: ${Math.round(ratio * 100)}%`;
    });
    els.nanoProgressText.textContent = 'Gemini Nano ready';
    await refreshNanoStatus();
  } catch (err) {
    els.nanoProgressText.textContent = err.message;
    els.downloadNanoBtn.disabled = false;
  }
});

els.testOllamaBtn.addEventListener('click', async () => {
  els.ollamaTestResult.textContent = 'Testing';
  try {
    const res = await sendAction('TEST_OLLAMA', {
      ollamaUrl: els.ollamaUrlInput.value.trim(),
      ollamaModel: els.ollamaModelInput.value.trim()
    });
    if (!res) {
      els.ollamaTestResult.textContent = 'Extension context unavailable';
    } else if (res.reachable && res.hasModel) {
      els.ollamaTestResult.textContent = `Connected (${els.ollamaModelInput.value.trim()})`;
    } else if (res.reachable) {
      els.ollamaTestResult.textContent = 'Connected, model not found';
    } else {
      els.ollamaTestResult.textContent = `Not reachable (${res.error || 'offline'})`;
    }
  } catch (err) {
    els.ollamaTestResult.textContent = err.message;
  }
});

els.saveAiSettingsBtn.addEventListener('click', async () => {
  const state = await sendAction('UPDATE_SETTINGS', {
    preferGeminiNano: els.preferNanoCheckbox.checked,
    ollamaEnabled: els.ollamaEnabledCheckbox.checked,
    ollamaUrl: els.ollamaUrlInput.value.trim() || 'http://localhost:11434',
    ollamaModel: els.ollamaModelInput.value.trim() || 'llama3.2:1b',
    strictness: els.strictnessSelect.value,
    defaultMode: els.defaultModeSelect.value === 'pomodoro' ? 'pomodoro' : 'single',
    pomodoroCycles: Math.max(1, Math.min(8, Math.round(Number(els.defaultPomoCycles.value) || 4))),
    pomodoroWorkMinutes: Math.max(5, Math.min(90, Math.round(Number(els.defaultPomoWork.value) || 25))),
    pomodoroShortBreakMinutes: Math.max(1, Math.min(30, Math.round(Number(els.defaultPomoShort.value) || 5))),
    pomodoroLongBreakMinutes: Math.max(5, Math.min(60, Math.round(Number(els.defaultPomoLong.value) || 15)))
  });
  if (state) {
    renderSettings(state.settings);
    showSavedToast('Saved');
  }
});

els.saveRulesBtn.addEventListener('click', async () => {
  const state = await sendAction('UPDATE_SETTINGS', {
    alwaysAllowDomains: parseDomainLines(els.alwaysAllowTextarea.value),
    alwaysBlockDomains: parseDomainLines(els.alwaysBlockTextarea.value)
  });
  if (state) {
    renderSettings(state.settings);
    showSavedToast('Saved');
  }
});

els.resetStatsBtn.addEventListener('click', async () => {
  const confirmed = window.confirm('Reset all streak counts and history? This cannot be undone.');
  if (!confirmed) return;
  const state = await sendAction('RESET_STATS');
  if (state) {
    renderAnalytics(state);
    showSavedToast('History reset');
  }
});

els.runTestBtn.addEventListener('click', async () => {
  const url = els.testerUrlInput.value.trim();
  if (!url) return;

  const taskLines = els.testerTasksInput.value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((text, idx) => ({ id: `test_${idx}`, text, completed: false }));

  els.runTestBtn.disabled = true;
  try {
    const result = await sendAction('TEST_CLASSIFY_URL', {
      url,
      title: els.testerTitleInput.value.trim(),
      tasks: taskLines
    });
    if (!result) return;

    els.testerOutput.replaceChildren();
    const headerRow = document.createElement('div');
    headerRow.className = 'row-actions';

    const verdictSpan = document.createElement('span');
    verdictSpan.className = result.verdict === 'block' ? 'tester-verdict-block' : 'tester-verdict-allow';
    verdictSpan.textContent = `${result.verdict === 'block' ? 'Block' : 'Allow'} (${Math.round(result.confidence * 100)}%)`;

    const metaSpan = document.createElement('span');
    metaSpan.className = 'muted-text';
    metaSpan.textContent = `${result.engine} · ${result.category}`;

    headerRow.append(verdictSpan, metaSpan);

    const reasonP = document.createElement('div');
    reasonP.textContent = result.reason;

    els.testerOutput.append(headerRow, reasonP);
    els.testerOutput.classList.remove('hidden');
  } finally {
    els.runTestBtn.disabled = false;
  }
});

init();
