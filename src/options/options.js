import { checkGeminiNanoStatus, downloadGeminiNano } from '../classifier/local-ai.js';
import { getBadgeShowcase } from '../core/badges.js';
import { createInitialStreakState, getRecentDaysActivity } from '../core/streak.js';
import { createBadgeSvg } from '../ui/badge-icons.js';

let selectedBadgeId = null;
let selectedLbWindow = 'weekly';

const els = {
  saveToast: document.getElementById('save-toast'),
  nanoStatusBadge: document.getElementById('nano-status-badge'),
  preferNanoCheckbox: document.getElementById('prefer-nano-checkbox'),
  downloadNanoBtn: document.getElementById('download-nano-btn'),
  testNanoBtn: document.getElementById('test-nano-btn'),
  nanoProgressText: document.getElementById('nano-progress-text'),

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
  badgeCountMeta: document.getElementById('badge-count-meta'),
  badgesGrid: document.getElementById('badges-grid'),
  badgeDetailBar: document.getElementById('badge-detail-bar'),
  history14Grid: document.getElementById('history-14-grid'),
  resetStatsBtn: document.getElementById('reset-stats-btn'),

  lbCurrentHandle: document.getElementById('lb-current-handle'),
  lbJoinPanel: document.getElementById('lb-join-panel'),
  lbHandleInput: document.getElementById('lb-handle-input'),
  lbJoinBtn: document.getElementById('lb-join-btn'),
  lbBoardPanel: document.getElementById('lb-board-panel'),
  lbWindowSwitch: document.getElementById('lb-window-switch'),
  lbRefreshBtn: document.getElementById('lb-refresh-btn'),
  lbLeaveBtn: document.getElementById('lb-leave-btn'),
  lbTbody: document.getElementById('lb-tbody'),
  lbStatusMsg: document.getElementById('lb-status-msg'),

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
  const pageNano = await checkGeminiNanoStatus();
  let swNano = null;
  try {
    const aiStatus = await sendAction('GET_AI_STATUS');
    swNano = aiStatus?.aiNano || null;
  } catch {
    swNano = null;
  }

  const nano = swNano || pageNano;
  if (nano.status === 'available') {
    els.nanoStatusBadge.textContent =
      swNano && pageNano.status !== swNano.status
        ? `Ready in background (${nano.api}; page: ${pageNano.status})`
        : `Ready (${nano.api})`;
    els.downloadNanoBtn.disabled = true;
    els.downloadNanoBtn.textContent = 'Gemini Nano ready';
    els.testNanoBtn.disabled = false;
  } else if (nano.status === 'downloadable') {
    els.nanoStatusBadge.textContent = 'Supported, ready to download';
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Download Gemini Nano';
    els.testNanoBtn.disabled = true;
  } else if (nano.status === 'downloading') {
    els.nanoStatusBadge.textContent = 'Downloading in background';
    els.downloadNanoBtn.disabled = true;
    els.testNanoBtn.disabled = true;
  } else {
    els.nanoStatusBadge.textContent =
      swNano && pageNano.status !== swNano.status
        ? `Unavailable in background (page: ${pageNano.status})`
        : 'Unavailable in this Chrome profile';
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Retry check';
    els.testNanoBtn.disabled = true;
  }
}

function updateBadgeDetail(badge) {
  if (!badge) {
    els.badgeDetailBar.classList.add('hidden');
    return;
  }
  els.badgeDetailBar.classList.remove('hidden');
  if (badge.unlocked) {
    const repeatStr = badge.timesEarned > 1 ? ` · Earned ${badge.timesEarned} times` : '';
    const minsStr = badge.focusMinutesAtUnlock !== null ? ` · ${badge.focusMinutesAtUnlock}m total focus at unlock` : '';
    els.badgeDetailBar.textContent = `${badge.label} badge unlocked on ${badge.firstUnlockedDate}${minsStr}${repeatStr}.`;
  } else {
    els.badgeDetailBar.textContent = `${badge.label} badge: ${badge.remainingDays} consecutive focus day${badge.remainingDays === 1 ? '' : 's'} remaining.`;
  }
}

function renderBadges(badges = []) {
  const list = Array.isArray(badges) && badges.length > 0
    ? badges
    : getBadgeShowcase({}, { currentStreak: 0 });
  const unlockedCount = list.filter((b) => b.unlocked).length;

  els.badgeCountMeta.textContent = `${unlockedCount} of ${list.length} unlocked`;
  els.badgesGrid.replaceChildren();

  for (const badge of list) {
    const cell = document.createElement('button');
    cell.type = 'button';
    cell.className = `badge-cell${badge.unlocked ? ' unlocked' : ''}${selectedBadgeId === badge.id ? ' selected' : ''}`;

    const svg = createBadgeSvg(badge, { size: 44 });

    const titleRow = document.createElement('div');
    titleRow.className = 'badge-title-row';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'badge-name';
    nameSpan.textContent = badge.label;
    titleRow.appendChild(nameSpan);

    if (badge.unlocked && badge.timesEarned > 1) {
      const repSpan = document.createElement('span');
      repSpan.className = 'badge-repeat tabular';
      repSpan.textContent = `×${badge.timesEarned}`;
      titleRow.appendChild(repSpan);
    }

    const sub = document.createElement('span');
    sub.className = 'badge-sub tabular';

    cell.append(svg, titleRow);

    if (badge.unlocked) {
      sub.textContent = badge.lastEarnedDate || badge.firstUnlockedDate || 'Unlocked';
      cell.appendChild(sub);
    } else {
      sub.textContent = `${badge.currentProgressDays} / ${badge.milestoneDays}d`;
      const track = document.createElement('div');
      track.className = 'badge-progress-track';
      const fill = document.createElement('div');
      fill.className = 'badge-progress-fill';
      fill.style.width = `${Math.round(badge.progressRatio * 100)}%`;
      track.appendChild(fill);
      cell.append(sub, track);
    }

    cell.addEventListener('click', () => {
      selectedBadgeId = badge.id;
      for (const node of els.badgesGrid.querySelectorAll('.badge-cell')) {
        node.classList.remove('selected');
      }
      cell.classList.add('selected');
      updateBadgeDetail(badge);
    });

    els.badgesGrid.appendChild(cell);
  }

  if (selectedBadgeId) {
    const active = list.find((b) => b.id === selectedBadgeId);
    updateBadgeDetail(active || null);
  }
}

function renderAnalytics(state) {
  const eff = state.effectiveStreak;
  els.statCurrentStreak.textContent = String(eff.currentStreak);
  els.statLongestStreak.textContent = String(eff.longestStreak);
  els.statTotalMinutes.textContent = `${eff.totalFocusMinutes}m`;
  els.statCompletedVsStopped.textContent = `${eff.totalCompletedSessions} / ${eff.totalStoppedEarly}`;

  renderBadges(state.badges || getBadgeShowcase({}, eff));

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
  els.strictnessSelect.value = settings.strictness || 'balanced';
  els.defaultModeSelect.value = settings.defaultMode === 'pomodoro' ? 'pomodoro' : 'single';
  els.defaultPomoCycles.value = String(settings.pomodoroCycles ?? 4);
  els.defaultPomoWork.value = String(settings.pomodoroWorkMinutes ?? 25);
  els.defaultPomoShort.value = String(settings.pomodoroShortBreakMinutes ?? 5);
  els.defaultPomoLong.value = String(settings.pomodoroLongBreakMinutes ?? 15);
  els.alwaysAllowTextarea.value = (settings.alwaysAllowDomains || []).join('\n');
  els.alwaysBlockTextarea.value = (settings.alwaysBlockDomains || []).join('\n');
}

function setLeaderboardStatus(msg, isError = false) {
  if (!msg) {
    els.lbStatusMsg.classList.add('hidden');
    els.lbStatusMsg.textContent = '';
    return;
  }
  els.lbStatusMsg.className = isError ? 'lb-error' : 'muted-text';
  els.lbStatusMsg.textContent = msg;
  els.lbStatusMsg.classList.remove('hidden');
}

function renderLeaderboardRows(board) {
  els.lbTbody.replaceChildren();
  const rows = Array.isArray(board?.rows) ? board.rows : [];
  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'muted-text';
    td.textContent = 'No completed focus sessions recorded yet.';
    tr.appendChild(td);
    els.lbTbody.appendChild(tr);
    return;
  }

  for (const row of rows) {
    const tr = document.createElement('tr');
    if (row.isSelf) tr.className = 'self-row';

    const tdRank = document.createElement('td');
    tdRank.textContent = `#${row.rank}`;

    const tdHandle = document.createElement('td');
    tdHandle.textContent = row.isSelf ? `${row.handle} (you)` : row.handle;

    const tdFocus = document.createElement('td');
    tdFocus.textContent = `${row.focusMinutes}m`;

    const tdStreak = document.createElement('td');
    tdStreak.textContent = `${row.currentStreak}d`;

    const tdBadges = document.createElement('td');
    tdBadges.textContent = String(row.badgeCount);

    tr.append(tdRank, tdHandle, tdFocus, tdStreak, tdBadges);
    els.lbTbody.appendChild(tr);
  }
}

async function refreshLeaderboardBoard() {
  try {
    setLeaderboardStatus('Loading');
    const board = await sendAction('LEADERBOARD_FETCH', { window: selectedLbWindow });
    if (board) {
      renderLeaderboardRows(board);
      setLeaderboardStatus('');
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  }
}

function renderLeaderboardState(leaderboard = { optedIn: false, handle: '' }, initialBoard = null) {
  const optedIn = Boolean(leaderboard?.optedIn);
  els.lbJoinPanel.classList.toggle('hidden', optedIn);
  els.lbBoardPanel.classList.toggle('hidden', !optedIn);
  els.lbCurrentHandle.classList.toggle('hidden', !optedIn);

  if (optedIn) {
    els.lbCurrentHandle.textContent = leaderboard.handle || '';
    if (initialBoard) {
      renderLeaderboardRows(initialBoard);
      setLeaderboardStatus('');
    } else {
      refreshLeaderboardBoard();
    }
  } else {
    els.lbTbody.replaceChildren();
    setLeaderboardStatus('');
  }
}

async function init() {
  const state = await sendAction('GET_STATE');
  if (state) {
    renderSettings(state.settings);
    renderAnalytics(state);
    renderLeaderboardState(state.leaderboard);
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
      badges: getBadgeShowcase({}, { currentStreak: 0 }),
      history14Days: getRecentDaysActivity(createInitialStreakState(), 14)
    });
    renderLeaderboardState({ optedIn: false, handle: '' });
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

els.testNanoBtn.addEventListener('click', async () => {
  els.testNanoBtn.disabled = true;
  els.nanoProgressText.textContent = 'Testing inference';
  try {
    const res = await sendAction('TEST_NANO');
    if (!res) {
      els.nanoProgressText.textContent = 'Extension context unavailable';
    } else if (res.ok) {
      els.nanoProgressText.textContent = `Verified (${res.latencyMs}ms)`;
    } else {
      els.nanoProgressText.textContent = res.error || 'Inference failed';
    }
  } catch (err) {
    els.nanoProgressText.textContent = err.message;
  } finally {
    await refreshNanoStatus();
  }
});

els.saveAiSettingsBtn.addEventListener('click', async () => {
  const state = await sendAction('UPDATE_SETTINGS', {
    preferGeminiNano: els.preferNanoCheckbox.checked,
    ollamaEnabled: false,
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
  const confirmed = window.confirm('Reset all streak counts, badges, and history? This cannot be undone.');
  if (!confirmed) return;
  selectedBadgeId = null;
  els.badgeDetailBar.classList.add('hidden');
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

    const diagParts = [];
    if (result.pageTopic) diagParts.push(`Topic: ${result.pageTopic}`);
    if (result.matchedTask) diagParts.push(`Task: ${result.matchedTask}`);
    if (result.relation) diagParts.push(`Relation: ${result.relation}`);
    if (result.reconciled) diagParts.push('Reconciled');
    if (diagParts.length > 0) {
      const diagDiv = document.createElement('div');
      diagDiv.className = 'muted-text';
      diagDiv.textContent = diagParts.join(' · ');
      els.testerOutput.append(diagDiv);
    }

    if (result.aiError) {
      const errDiv = document.createElement('div');
      errDiv.className = 'muted-text';
      errDiv.textContent = `AI fallback: ${result.aiError}`;
      els.testerOutput.append(errDiv);
    }

    els.testerOutput.classList.remove('hidden');
  } finally {
    els.runTestBtn.disabled = false;
  }
});

els.lbJoinBtn.addEventListener('click', async () => {
  const handle = els.lbHandleInput.value.trim();
  if (!handle) {
    setLeaderboardStatus('Enter a handle (3 to 24 letters, numbers, or underscores).', true);
    return;
  }
  try {
    els.lbJoinBtn.disabled = true;
    setLeaderboardStatus('Joining');
    const result = await sendAction('LEADERBOARD_JOIN', {
      handle,
      window: selectedLbWindow
    });
    if (result?.uiState) {
      renderLeaderboardState(result.uiState.leaderboard, result.board);
      showSavedToast('Joined leaderboard');
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  } finally {
    els.lbJoinBtn.disabled = false;
  }
});

els.lbWindowSwitch.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  const win = btn.dataset.window;
  if (!win) return;
  selectedLbWindow = win;
  for (const node of els.lbWindowSwitch.querySelectorAll('.seg-item')) {
    node.classList.toggle('active', node === btn);
  }
  refreshLeaderboardBoard();
});

els.lbRefreshBtn.addEventListener('click', () => {
  refreshLeaderboardBoard();
});

els.lbLeaveBtn.addEventListener('click', async () => {
  const confirmed = window.confirm('Leave the leaderboard and delete your remote handle and focus history?');
  if (!confirmed) return;
  try {
    els.lbLeaveBtn.disabled = true;
    const state = await sendAction('LEADERBOARD_LEAVE');
    if (state) {
      renderLeaderboardState(state.leaderboard);
      showSavedToast('Left leaderboard');
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  } finally {
    els.lbLeaveBtn.disabled = false;
  }
});

init();
