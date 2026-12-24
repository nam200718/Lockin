import { checkGeminiNanoStatus, downloadGeminiNano } from '../classifier/local-ai.js';
import { getBadgeShowcase } from '../core/badges.js';
import { createInitialStreakState, getRecentDaysActivity } from '../core/streak.js';
import { createBadgeSvg } from '../ui/badge-icons.js';
import { renderSuggestionList } from '../ui/suggestion-list.js';

let selectedBadgeId = null;
let selectedHistoryDateKey = null;
let selectedLbWindow = 'weekly';
let selectedAiProvider = 'openrouter';
let openrouterUseProxy = true;
let latestNanoStatus = 'checking';
let currentLeaderboardMeta = { pendingSyncCount: 0, lastSyncError: '' };
let liveRefreshTimer = null;
let hasHistoryPermission = false;
let suggestionsController = null;
let currentSuggestionSource = 'fallback';

const els = {
  saveToast: document.getElementById('save-toast'),
  openStudyHubBtn: document.getElementById('open-study-hub-btn'),
  aiActiveStatus: document.getElementById('ai-active-status'),
  aiProviderSwitch: document.getElementById('ai-provider-switch'),
  aiOpenrouterPanel: document.getElementById('ai-openrouter-panel'),
  aiNanoPanel: document.getElementById('ai-nano-panel'),
  openrouterKeyInput: document.getElementById('openrouter-key-input'),
  testOpenRouterBtn: document.getElementById('test-openrouter-btn'),
  openrouterProgressText: document.getElementById('openrouter-progress-text'),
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
  completionRatioMeta: document.getElementById('completion-ratio-meta'),
  completionBarCompleted: document.getElementById('completion-bar-completed'),
  completionBarStopped: document.getElementById('completion-bar-stopped'),
  badgeCountMeta: document.getElementById('badge-count-meta'),
  badgesGrid: document.getElementById('badges-grid'),
  badgeDetailBar: document.getElementById('badge-detail-bar'),
  history14Summary: document.getElementById('history-14-summary'),
  historyYMax: document.getElementById('history-y-max'),
  historyYMid: document.getElementById('history-y-mid'),
  history14Grid: document.getElementById('history-14-grid'),
  historyDetailBar: document.getElementById('history-detail-bar'),
  resetStatsBtn: document.getElementById('reset-stats-btn'),

  lbCurrentHandle: document.getElementById('lb-current-handle'),
  lbJoinPanel: document.getElementById('lb-join-panel'),
  lbHandleInput: document.getElementById('lb-handle-input'),
  lbJoinBtn: document.getElementById('lb-join-btn'),
  lbRestoreInput: document.getElementById('lb-restore-input'),
  lbRestoreBtn: document.getElementById('lb-restore-btn'),
  lbBoardPanel: document.getElementById('lb-board-panel'),
  lbWindowSwitch: document.getElementById('lb-window-switch'),
  lbRefreshBtn: document.getElementById('lb-refresh-btn'),
  lbCopyKeyBtn: document.getElementById('lb-copy-key-btn'),
  lbLeaveBtn: document.getElementById('lb-leave-btn'),
  lbTbody: document.getElementById('lb-tbody'),
  lbStatusMsg: document.getElementById('lb-status-msg'),

  alwaysAllowTextarea: document.getElementById('always-allow-textarea'),
  alwaysBlockTextarea: document.getElementById('always-block-textarea'),
  saveRulesBtn: document.getElementById('save-rules-btn'),
  suggestDistractionsBtn: document.getElementById('suggest-distractions-btn'),
  suggestionsPanel: document.getElementById('distraction-suggestions-panel'),
  suggestionsPanelTitle: document.getElementById('suggestions-panel-title'),
  closeSuggestionsBtn: document.getElementById('close-suggestions-btn'),
  suggestionsStatusNote: document.getElementById('suggestions-status-note'),
  suggestionsList: document.getElementById('suggestions-list'),
  applySuggestionsBtn: document.getElementById('apply-suggestions-btn'),
  rescanSuggestionsBtn: document.getElementById('rescan-suggestions-btn')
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

function updateAiProviderUi() {
  for (const btn of els.aiProviderSwitch.querySelectorAll('.seg-item')) {
    btn.classList.toggle('active', btn.dataset.provider === selectedAiProvider);
  }
  const isOpenRouter = selectedAiProvider === 'openrouter';
  els.aiOpenrouterPanel.classList.toggle('hidden', !isOpenRouter);
  els.aiNanoPanel.classList.toggle('hidden', isOpenRouter);

  if (isOpenRouter) {
    const hasKey = Boolean(els.openrouterKeyInput.value.trim());
    els.aiActiveStatus.textContent = hasKey
      ? 'OpenRouter · Own key'
      : openrouterUseProxy
        ? 'OpenRouter · Ready'
        : 'OpenRouter · Key required';
  } else if (latestNanoStatus === 'available') {
    els.aiActiveStatus.textContent = 'On-device · Ready';
  } else if (latestNanoStatus === 'downloadable') {
    els.aiActiveStatus.textContent = 'On-device · Ready to download';
  } else if (latestNanoStatus === 'downloading') {
    els.aiActiveStatus.textContent = 'On-device · Downloading';
  } else if (latestNanoStatus === 'unavailable') {
    els.aiActiveStatus.textContent = 'On-device · Unavailable';
  } else {
    els.aiActiveStatus.textContent = 'On-device · Checking';
  }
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
  latestNanoStatus = nano.status || 'unavailable';
  if (nano.status === 'available') {
    els.downloadNanoBtn.disabled = true;
    els.downloadNanoBtn.textContent = 'Ready';
    els.testNanoBtn.disabled = false;
  } else if (nano.status === 'downloadable') {
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Download';
    els.testNanoBtn.disabled = true;
  } else if (nano.status === 'downloading') {
    els.downloadNanoBtn.disabled = true;
    els.testNanoBtn.disabled = true;
  } else {
    els.downloadNanoBtn.disabled = false;
    els.downloadNanoBtn.textContent = 'Retry';
    els.testNanoBtn.disabled = true;
  }
  updateAiProviderUi();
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
    els.badgeDetailBar.textContent = `${badge.label} (${badge.milestoneDays}d) · unlocked ${badge.firstUnlockedDate}${minsStr}${repeatStr}.`;
  } else {
    els.badgeDetailBar.textContent = `${badge.label} (${badge.milestoneDays}d): ${badge.remainingDays} consecutive focus day${badge.remainingDays === 1 ? '' : 's'} remaining.`;
  }
}

function renderBadges(badges = []) {
  const list = Array.isArray(badges) && badges.length > 0
    ? badges
    : getBadgeShowcase({}, { currentStreak: 0 });
  const unlockedCount = list.filter((b) => b.unlocked).length;

  els.badgeCountMeta.textContent = `${unlockedCount} / ${list.length}`;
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

function updateHistoryDetail(day) {
  if (!day) {
    els.historyDetailBar.classList.add('hidden');
    return;
  }
  els.historyDetailBar.classList.remove('hidden');
  els.historyDetailBar.textContent =
    `${day.label} ${day.shortDate} (${day.dateKey}) · ${day.minutes}m focus · ${day.sessions} completed · ${day.stoppedEarly} stopped early`;
}

function renderAnalytics(state) {
  const eff = state.effectiveStreak;
  els.statCurrentStreak.textContent = String(eff.currentStreak);
  els.statLongestStreak.textContent = String(eff.longestStreak);
  els.statTotalMinutes.textContent = `${eff.totalFocusMinutes}m`;
  els.statCompletedVsStopped.textContent = `${eff.totalCompletedSessions} / ${eff.totalStoppedEarly}`;

  const completed = eff.totalCompletedSessions || 0;
  const stopped = eff.totalStoppedEarly || 0;
  const totalAttempts = completed + stopped;
  if (totalAttempts === 0) {
    els.completionBarCompleted.style.width = '0%';
    els.completionBarStopped.style.width = '0%';
    els.completionRatioMeta.textContent = 'No sessions';
  } else {
    const completedPct = Math.round((completed / totalAttempts) * 100);
    const stoppedPct = 100 - completedPct;
    els.completionBarCompleted.style.width = `${completedPct}%`;
    els.completionBarStopped.style.width = `${stoppedPct}%`;
    els.completionRatioMeta.textContent =
      `${completedPct}% · ${completed} done · ${stopped} stopped`;
  }

  renderBadges(state.badges || getBadgeShowcase({}, eff));

  const days = state.history14Days || [];
  const total14 = days.reduce((sum, d) => sum + (d.minutes || 0), 0);
  const peak14 = days.reduce((mx, d) => Math.max(mx, d.minutes || 0), 0);
  const avg14 = days.length ? Math.round(total14 / days.length) : 0;

  els.history14Summary.textContent =
    total14 > 0 ? `${total14}m total · ${peak14}m peak · ${avg14}m/day avg` : '0m total';

  const niceMax = Math.max(30, Math.ceil(peak14 / 15) * 15);
  const midVal = Math.round(niceMax / 2);
  els.historyYMax.textContent = `${niceMax}m`;
  els.historyYMid.textContent = `${midVal}m`;

  els.history14Grid.replaceChildren();
  let matchedSelectedDay = null;

  for (const day of days) {
    const mins = day.minutes || 0;
    const col = document.createElement('button');
    col.type = 'button';
    col.className = `bar-col${day.isToday ? ' today' : ''}${selectedHistoryDateKey === day.dateKey ? ' selected' : ''}`;
    col.title = `${day.label} ${day.shortDate}: ${mins}m focus, ${day.sessions} completed, ${day.stoppedEarly} stopped early`;

    const slot = document.createElement('div');
    slot.className = 'bar-slot';

    const val = document.createElement('span');
    val.className = 'bar-val';
    val.textContent = mins > 0 ? `${mins}m` : '';

    const fill = document.createElement('div');
    if (mins > 0) {
      fill.className = 'bar-fill';
      fill.style.height = `${Math.max(4, Math.round((mins / niceMax) * 100))}%`;
    } else if (day.stoppedEarly > 0) {
      fill.className = 'bar-fill stopped-only';
    } else {
      fill.className = 'bar-fill zero';
    }

    slot.append(val, fill);

    const label = document.createElement('span');
    label.className = 'bar-label';
    label.textContent = day.shortDate;

    col.append(slot, label);

    if (selectedHistoryDateKey === day.dateKey) {
      matchedSelectedDay = day;
    }

    col.addEventListener('click', () => {
      if (selectedHistoryDateKey === day.dateKey) {
        selectedHistoryDateKey = null;
        col.classList.remove('selected');
        updateHistoryDetail(null);
        return;
      }
      selectedHistoryDateKey = day.dateKey;
      for (const node of els.history14Grid.querySelectorAll('.bar-col.selected')) {
        node.classList.remove('selected');
      }
      col.classList.add('selected');
      updateHistoryDetail(day);
    });

    els.history14Grid.appendChild(col);
  }

  if (selectedHistoryDateKey && matchedSelectedDay) {
    updateHistoryDetail(matchedSelectedDay);
  } else {
    updateHistoryDetail(null);
  }
}

function setFieldValueIfUnfocused(el, nextValue, preserveFocused) {
  if (!el || (preserveFocused && document.activeElement === el)) return;
  if (el.type === 'checkbox') {
    el.checked = Boolean(nextValue);
  } else {
    el.value = String(nextValue);
  }
}

function renderSettings(settings, { preserveFocused = false } = {}) {
  openrouterUseProxy = settings.openrouterUseProxy !== false;
  selectedAiProvider =
    settings.aiProvider === 'openrouter' || settings.aiProvider === 'gemini-nano'
      ? settings.aiProvider
      : String(settings.openrouterApiKey || '').trim() || openrouterUseProxy
        ? 'openrouter'
        : 'gemini-nano';
  setFieldValueIfUnfocused(els.openrouterKeyInput, settings.openrouterApiKey || '', preserveFocused);
  updateAiProviderUi();
  setFieldValueIfUnfocused(els.strictnessSelect, settings.strictness || 'balanced', preserveFocused);
  setFieldValueIfUnfocused(
    els.defaultModeSelect,
    settings.defaultMode === 'pomodoro' ? 'pomodoro' : 'single',
    preserveFocused
  );
  setFieldValueIfUnfocused(els.defaultPomoCycles, settings.pomodoroCycles ?? 4, preserveFocused);
  setFieldValueIfUnfocused(els.defaultPomoWork, settings.pomodoroWorkMinutes ?? 25, preserveFocused);
  setFieldValueIfUnfocused(els.defaultPomoShort, settings.pomodoroShortBreakMinutes ?? 5, preserveFocused);
  setFieldValueIfUnfocused(els.defaultPomoLong, settings.pomodoroLongBreakMinutes ?? 15, preserveFocused);
  setFieldValueIfUnfocused(
    els.alwaysAllowTextarea,
    (settings.alwaysAllowDomains || []).join('\n'),
    preserveFocused
  );
  setFieldValueIfUnfocused(
    els.alwaysBlockTextarea,
    (settings.alwaysBlockDomains || []).join('\n'),
    preserveFocused
  );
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
  const baseRows = Array.isArray(board?.rows) ? board.rows : [];
  const rows = [...baseRows];
  if (board?.self && !rows.some((r) => r.isSelf || r.handle === board.self.handle)) {
    rows.push(board.self);
  }
  if (rows.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 5;
    td.className = 'muted-text';
    td.textContent = 'No sessions yet.';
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

function getPendingSyncNotice(meta = currentLeaderboardMeta) {
  const pending = Number(meta?.pendingSyncCount || 0);
  const err = String(meta?.lastSyncError || '').trim();
  if (pending > 0) {
    const base = `${pending} pending sync`;
    return err ? `${base} (${err})` : base;
  }
  return err;
}

async function refreshLeaderboardBoard({ silent = false } = {}) {
  try {
    if (!silent) {
      setLeaderboardStatus('Loading');
    }
    const board = await sendAction('LEADERBOARD_FETCH', { window: selectedLbWindow });
    if (board) {
      renderLeaderboardRows(board);
      const notice = getPendingSyncNotice();
      setLeaderboardStatus(notice, Boolean(currentLeaderboardMeta.lastSyncError));
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  }
}

function renderLeaderboardState(
  leaderboard = { optedIn: false, handle: '' },
  initialBoard = null,
  { silent = false } = {}
) {
  const optedIn = Boolean(leaderboard?.optedIn);
  currentLeaderboardMeta = {
    pendingSyncCount: Number(leaderboard?.pendingSyncCount || 0),
    lastSyncError: String(leaderboard?.lastSyncError || '')
  };
  els.lbJoinPanel.classList.toggle('hidden', optedIn);
  els.lbBoardPanel.classList.toggle('hidden', !optedIn);
  els.lbCurrentHandle.classList.toggle('hidden', !optedIn);

  if (optedIn) {
    els.lbCurrentHandle.textContent = leaderboard.handle || '';
    if (initialBoard) {
      renderLeaderboardRows(initialBoard);
      const notice = getPendingSyncNotice();
      setLeaderboardStatus(notice, Boolean(currentLeaderboardMeta.lastSyncError));
    } else {
      refreshLeaderboardBoard({ silent });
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
  if (globalThis.chrome?.permissions?.contains) {
    try {
      hasHistoryPermission = Boolean(
        await chrome.permissions.contains({ permissions: ['history'] })
      );
    } catch {
      hasHistoryPermission = false;
    }
  }
}

els.downloadNanoBtn.addEventListener('click', async () => {
  try {
    els.downloadNanoBtn.disabled = true;
    els.nanoProgressText.textContent = 'Starting';
    await downloadGeminiNano((ratio) => {
      els.nanoProgressText.textContent = `${Math.round(ratio * 100)}%`;
    });
    els.nanoProgressText.textContent = 'Ready';
    await refreshNanoStatus();
  } catch (err) {
    els.nanoProgressText.textContent = err.message;
    els.downloadNanoBtn.disabled = false;
  }
});

els.testNanoBtn.addEventListener('click', async () => {
  els.testNanoBtn.disabled = true;
  els.nanoProgressText.textContent = 'Testing';
  try {
    const res = await sendAction('TEST_NANO');
    if (!res) {
      els.nanoProgressText.textContent = 'Unavailable';
    } else if (res.ok) {
      els.nanoProgressText.textContent = `Ready (${res.latencyMs}ms)`;
    } else {
      els.nanoProgressText.textContent = res.error || 'Failed';
    }
  } catch (err) {
    els.nanoProgressText.textContent = err.message;
  } finally {
    await refreshNanoStatus();
  }
});

els.aiProviderSwitch.addEventListener('click', async (e) => {
  const btn = e.target.closest('.seg-item');
  if (!btn) return;
  const provider = btn.dataset.provider === 'gemini-nano' ? 'gemini-nano' : 'openrouter';
  if (provider === selectedAiProvider) return;
  const prevProvider = selectedAiProvider;
  selectedAiProvider = provider;
  updateAiProviderUi();
  try {
    const state = await sendAction('UPDATE_SETTINGS', { aiProvider: selectedAiProvider });
    if (state) {
      renderSettings(state.settings, { preserveFocused: true });
      showSavedToast('Saved');
    }
  } catch (err) {
    selectedAiProvider = prevProvider;
    updateAiProviderUi();
    showSavedToast(err.message);
  }
});

els.openrouterKeyInput.addEventListener('input', () => {
  els.openrouterProgressText.textContent = '';
});

els.testOpenRouterBtn.addEventListener('click', async () => {
  els.testOpenRouterBtn.disabled = true;
  els.openrouterProgressText.textContent = 'Testing';
  try {
    const enteredKey = els.openrouterKeyInput.value.trim();
    const res = await sendAction('TEST_OPENROUTER', {
      apiKey: enteredKey,
      useProxy: !enteredKey && openrouterUseProxy
    });
    if (!res) {
      els.openrouterProgressText.textContent = 'Unavailable';
    } else if (res.ok) {
      els.openrouterProgressText.textContent = `Ready (${res.latencyMs}ms)`;
      updateAiProviderUi();
    } else {
      els.openrouterProgressText.textContent = res.error || 'Failed';
    }
  } catch (err) {
    els.openrouterProgressText.textContent = err.message;
  } finally {
    els.testOpenRouterBtn.disabled = false;
  }
});

els.saveAiSettingsBtn.addEventListener('click', async () => {
  els.saveAiSettingsBtn.disabled = true;
  try {
    const state = await sendAction('UPDATE_SETTINGS', {
      aiProvider: selectedAiProvider,
      preferGeminiNano: true,
      openrouterUseProxy: true,
      openrouterApiKey: els.openrouterKeyInput.value.trim(),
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
  } catch (err) {
    showSavedToast(err.message);
  } finally {
    els.saveAiSettingsBtn.disabled = false;
  }
});

els.saveRulesBtn.addEventListener('click', async () => {
  els.saveRulesBtn.disabled = true;
  try {
    const state = await sendAction('UPDATE_SETTINGS', {
      alwaysAllowDomains: parseDomainLines(els.alwaysAllowTextarea.value),
      alwaysBlockDomains: parseDomainLines(els.alwaysBlockTextarea.value)
    });
    if (state) {
      renderSettings(state.settings);
      showSavedToast('Saved');
    }
  } catch (err) {
    showSavedToast(err.message);
  } finally {
    els.saveRulesBtn.disabled = false;
  }
});

function updateApplySuggestionsBtn(selectedDomains = []) {
  const count = selectedDomains.length;
  els.applySuggestionsBtn.disabled = count === 0;
  els.applySuggestionsBtn.textContent =
    count > 0 ? `Add ${count} to Block` : 'Add selected to Block';
}

async function fetchAndRenderSuggestions(useHistory, { denied = false } = {}) {
  const result = await sendAction('GET_DISTRACTION_SUGGESTIONS', { useHistory });
  if (!result) return;
  hasHistoryPermission = Boolean(result.hasHistoryPermission);
  currentSuggestionSource = result.source || 'fallback';

  const suggestions = Array.isArray(result.suggestions) ? result.suggestions : [];
  els.suggestionsPanelTitle.textContent =
    currentSuggestionSource === 'history'
      ? `Top ${suggestions.length} from last ${result.windowDays || 30} days`
      : 'Common student distractions';

  if (denied) {
    els.suggestionsStatusNote.textContent =
      'History permission was not granted. Showing common suggestions instead.';
    els.suggestionsStatusNote.classList.remove('hidden');
  } else if (result.historyEmpty) {
    els.suggestionsStatusNote.textContent =
      'No matching distraction sites found in your last 30 days. Showing common suggestions instead.';
    els.suggestionsStatusNote.classList.remove('hidden');
  } else {
    els.suggestionsStatusNote.textContent = '';
    els.suggestionsStatusNote.classList.add('hidden');
  }

  suggestionsController = renderSuggestionList(els.suggestionsList, suggestions, {
    source: currentSuggestionSource,
    onSelectionChange: updateApplySuggestionsBtn
  });
  els.suggestionsPanel.classList.remove('hidden');
}

async function handleSuggestTrigger(btn) {
  const originalText = btn.textContent;
  btn.disabled = true;
  try {
    let granted = hasHistoryPermission;
    if (!granted && globalThis.chrome?.permissions?.request) {
      // Preserve user gesture by requesting permission immediately inside click handler
      granted = await chrome.permissions.request({ permissions: ['history'] });
      hasHistoryPermission = Boolean(granted);
    }
    btn.textContent = 'Scanning...';
    await fetchAndRenderSuggestions(granted, { denied: !granted });
  } catch (err) {
    els.suggestionsStatusNote.textContent = err.message;
    els.suggestionsStatusNote.classList.remove('hidden');
    els.suggestionsPanel.classList.remove('hidden');
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

els.suggestDistractionsBtn.addEventListener('click', () => {
  handleSuggestTrigger(els.suggestDistractionsBtn);
});

els.rescanSuggestionsBtn.addEventListener('click', () => {
  handleSuggestTrigger(els.rescanSuggestionsBtn);
});

els.closeSuggestionsBtn.addEventListener('click', () => {
  els.suggestionsPanel.classList.add('hidden');
});

els.applySuggestionsBtn.addEventListener('click', async () => {
  const selected = suggestionsController ? suggestionsController.getSelectedDomains() : [];
  if (selected.length === 0) return;
  const manualBlock = parseDomainLines(els.alwaysBlockTextarea.value);
  const combined = [...manualBlock, ...selected];

  els.applySuggestionsBtn.disabled = true;
  try {
    const res = await sendAction('APPLY_DISTRACTION_SUGGESTIONS', {
      domains: combined,
      source: currentSuggestionSource
    });
    if (res?.uiState?.settings) {
      renderSettings(res.uiState.settings);
      await fetchAndRenderSuggestions(hasHistoryPermission);
      showSavedToast(`Added ${selected.length} ${selected.length === 1 ? 'site' : 'sites'}`);
    }
  } finally {
    els.applySuggestionsBtn.disabled = false;
  }
});

els.resetStatsBtn.addEventListener('click', async () => {
  const confirmed = window.confirm('Reset all streak counts, badges, and history? This cannot be undone.');
  if (!confirmed) return;
  els.resetStatsBtn.disabled = true;
  try {
    selectedBadgeId = null;
    selectedHistoryDateKey = null;
    els.badgeDetailBar.classList.add('hidden');
    updateHistoryDetail(null);
    const state = await sendAction('RESET_STATS');
    if (state) {
      renderAnalytics(state);
      showSavedToast('History reset');
    }
  } catch (err) {
    showSavedToast(err.message);
  } finally {
    els.resetStatsBtn.disabled = false;
  }
});

els.lbHandleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    els.lbJoinBtn.click();
  }
});

els.lbRestoreInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    els.lbRestoreBtn.click();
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

els.lbCopyKeyBtn.addEventListener('click', async () => {
  try {
    els.lbCopyKeyBtn.disabled = true;
    const res = await sendAction('LEADERBOARD_EXPORT_KEY');
    if (!res?.key) return;
    if (globalThis.navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(res.key);
      showSavedToast('Recovery key copied');
    } else {
      setLeaderboardStatus(res.key);
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  } finally {
    els.lbCopyKeyBtn.disabled = false;
  }
});

els.lbRestoreBtn.addEventListener('click', async () => {
  const key = els.lbRestoreInput.value.trim();
  if (!key) {
    setLeaderboardStatus('Paste a valid recovery key.', true);
    return;
  }
  try {
    els.lbRestoreBtn.disabled = true;
    setLeaderboardStatus('Restoring');
    const result = await sendAction('LEADERBOARD_RESTORE_KEY', {
      key,
      window: selectedLbWindow
    });
    if (result?.uiState) {
      els.lbRestoreInput.value = '';
      renderLeaderboardState(result.uiState.leaderboard, result.board);
      showSavedToast('Handle restored');
    }
  } catch (err) {
    setLeaderboardStatus(err.message, true);
  } finally {
    els.lbRestoreBtn.disabled = false;
  }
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

const ANALYTICS_STORAGE_KEYS = new Set([
  'lockin_streak',
  'lockin_badges',
  'lockin_session'
]);

const LEADERBOARD_STORAGE_KEYS = new Set([
  'lockin_leaderboard',
  'lockin_leaderboard_queue',
  'lockin_streak',
  'lockin_badges'
]);

const dirtyFlags = {
  analytics: false,
  settings: false,
  leaderboard: false
};
let liveRefreshInFlight = false;
let liveRefreshQueued = false;

async function flushLiveRefresh() {
  if (!dirtyFlags.analytics && !dirtyFlags.settings && !dirtyFlags.leaderboard) {
    return;
  }
  if (liveRefreshInFlight) {
    liveRefreshQueued = true;
    return;
  }

  liveRefreshInFlight = true;
  const doAnalytics = dirtyFlags.analytics;
  const doSettings = dirtyFlags.settings;
  const doLeaderboard = dirtyFlags.leaderboard;
  dirtyFlags.analytics = false;
  dirtyFlags.settings = false;
  dirtyFlags.leaderboard = false;

  try {
    const state = await sendAction('GET_STATE');
    if (state) {
      if (doAnalytics) {
        renderAnalytics(state);
      }
      if (doSettings) {
        renderSettings(state.settings, { preserveFocused: true });
      }
      if (doLeaderboard) {
        renderLeaderboardState(state.leaderboard, null, { silent: true });
      }
    }
  } catch {
    // Ignore transient background wakeup errors
  } finally {
    liveRefreshInFlight = false;
    if (liveRefreshQueued || dirtyFlags.analytics || dirtyFlags.settings || dirtyFlags.leaderboard) {
      liveRefreshQueued = false;
      flushLiveRefresh();
    }
  }
}

function scheduleLiveRefresh(delayMs = 30) {
  clearTimeout(liveRefreshTimer);
  liveRefreshTimer = setTimeout(flushLiveRefresh, delayMs);
}

if (globalThis.chrome?.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    let relevant = false;
    for (const [key, change] of Object.entries(changes)) {
      if (ANALYTICS_STORAGE_KEYS.has(key)) {
        dirtyFlags.analytics = true;
        relevant = true;
      }
      if (key === 'lockin_settings') {
        dirtyFlags.settings = true;
        relevant = true;
      }
      if (
        LEADERBOARD_STORAGE_KEYS.has(key) ||
        (key === 'lockin_session' && change?.oldValue?.status !== change?.newValue?.status)
      ) {
        dirtyFlags.leaderboard = true;
        relevant = true;
      }
    }
    if (relevant) {
      scheduleLiveRefresh(30);
    }
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  dirtyFlags.analytics = true;
  dirtyFlags.settings = true;
  dirtyFlags.leaderboard = true;
  scheduleLiveRefresh(0);
});

if (els.openStudyHubBtn) {
  els.openStudyHubBtn.addEventListener('click', async () => {
    try {
      const win = await chrome.windows?.getCurrent?.();
      if (globalThis.chrome?.sidePanel?.open && win?.id) {
        await chrome.sidePanel.open({ windowId: win.id });
        return;
      }
    } catch {
      // Fallback to tab
    }
    chrome.tabs?.create?.({ url: chrome.runtime.getURL('src/sidepanel/sidepanel.html') });
  });
}

init();
