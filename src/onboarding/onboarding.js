import { renderSuggestionList } from '../ui/suggestion-list.js';

let hasHistoryPermission = false;
let currentSuggestionSource = 'fallback';
let listController = null;

const els = {
  errorBanner: document.getElementById('error-banner'),
  introView: document.getElementById('intro-view'),
  reviewView: document.getElementById('review-view'),
  doneView: document.getElementById('done-view'),

  scanHistoryBtn: document.getElementById('scan-history-btn'),
  useFallbackBtn: document.getElementById('use-fallback-btn'),
  skipIntroBtn: document.getElementById('skip-intro-btn'),

  reviewTitle: document.getElementById('review-title'),
  reviewSubtitle: document.getElementById('review-subtitle'),
  fallbackNotice: document.getElementById('fallback-notice'),
  selectionCountLabel: document.getElementById('selection-count-label'),
  selectAllBtn: document.getElementById('select-all-btn'),
  resetDefaultsBtn: document.getElementById('reset-defaults-btn'),
  suggestionsList: document.getElementById('onboarding-suggestions-list'),
  applySuggestionsBtn: document.getElementById('apply-suggestions-btn'),
  rescanHistoryBtn: document.getElementById('rescan-history-btn'),
  skipReviewBtn: document.getElementById('skip-review-btn'),

  doneTitle: document.getElementById('done-title'),
  doneSubtitle: document.getElementById('done-subtitle'),
  openSettingsBtn: document.getElementById('open-settings-btn'),
  closeTabBtn: document.getElementById('close-tab-btn')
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

function showView(view) {
  els.introView.classList.toggle('hidden', view !== 'intro');
  els.reviewView.classList.toggle('hidden', view !== 'review');
  els.doneView.classList.toggle('hidden', view !== 'done');
}

function updateSelectionUi(selectedDomains = []) {
  const count = selectedDomains.length;
  els.selectionCountLabel.textContent = `${count} selected`;
  els.applySuggestionsBtn.textContent =
    count > 0
      ? `Block ${count} selected ${count === 1 ? 'site' : 'sites'}`
      : 'Finish without blocking';
}

function renderSuggestionsResult(result, { reason = '' } = {}) {
  currentSuggestionSource = result?.source || 'fallback';
  const suggestions = Array.isArray(result?.suggestions) ? result.suggestions : [];

  if (currentSuggestionSource === 'history') {
    els.reviewTitle.textContent = `Top ${suggestions.length} from the last ${result.windowDays || 30} days`;
    els.reviewSubtitle.textContent =
      'Ranked by your local visit frequency. Uncheck anything you still need, or check dual-use sites to block them completely.';
  } else {
    els.reviewTitle.textContent = 'Common student distractions';
    els.reviewSubtitle.textContent =
      'Start with these common distractions, or adjust them anytime in Settings.';
  }

  let noticeText = '';
  if (reason === 'denied') {
    noticeText = 'History permission was not granted — showing common distraction suggestions instead.';
  } else if (result?.historyEmpty) {
    noticeText = 'No matching distraction sites were found in your last 30 days of history — showing common suggestions instead.';
  }

  if (noticeText) {
    els.fallbackNotice.textContent = noticeText;
    els.fallbackNotice.classList.remove('hidden');
  } else {
    els.fallbackNotice.classList.add('hidden');
  }

  els.rescanHistoryBtn.classList.toggle('hidden', Boolean(hasHistoryPermission));

  listController = renderSuggestionList(els.suggestionsList, suggestions, {
    source: currentSuggestionSource,
    onSelectionChange: updateSelectionUi
  });

  showView('review');
}

async function loadSuggestions({ useHistory, reason = '' }) {
  showError('');
  const result = await sendAction('GET_DISTRACTION_SUGGESTIONS', { useHistory });
  if (result) {
    hasHistoryPermission = Boolean(result.hasHistoryPermission);
    renderSuggestionsResult(result, { reason });
  }
}

async function handleScanHistoryClick(triggerBtn) {
  showError('');
  const originalLabel = triggerBtn.textContent;
  triggerBtn.disabled = true;

  try {
    let granted = hasHistoryPermission;
    if (!granted && globalThis.chrome?.permissions?.request) {
      // Must be the first awaited call inside click handler to preserve user gesture
      granted = await chrome.permissions.request({ permissions: ['history'] });
      hasHistoryPermission = Boolean(granted);
    }

    triggerBtn.textContent = 'Scanning...';
    await loadSuggestions({
      useHistory: granted,
      reason: granted ? '' : 'denied'
    });
  } catch (err) {
    showError(err.message);
  } finally {
    triggerBtn.disabled = false;
    triggerBtn.textContent = originalLabel;
  }
}

async function handleSkip() {
  showError('');
  try {
    await sendAction('SKIP_ONBOARDING');
    els.doneTitle.textContent = 'Setup skipped';
    els.doneSubtitle.textContent =
      'You can add sites manually or run "Suggest distractions" anytime in Settings.';
    showView('done');
  } catch (err) {
    showError(err.message);
  }
}

els.scanHistoryBtn.addEventListener('click', () => {
  handleScanHistoryClick(els.scanHistoryBtn);
});

els.rescanHistoryBtn.addEventListener('click', () => {
  handleScanHistoryClick(els.rescanHistoryBtn);
});

els.useFallbackBtn.addEventListener('click', async () => {
  try {
    await loadSuggestions({ useHistory: false });
  } catch (err) {
    showError(err.message);
  }
});

els.skipIntroBtn.addEventListener('click', handleSkip);
els.skipReviewBtn.addEventListener('click', handleSkip);

els.selectAllBtn.addEventListener('click', () => {
  listController?.selectAllSelectable();
});

els.resetDefaultsBtn.addEventListener('click', () => {
  listController?.resetDefaults();
});

els.applySuggestionsBtn.addEventListener('click', async () => {
  showError('');
  const domains = listController ? listController.getSelectedDomains() : [];
  els.applySuggestionsBtn.disabled = true;

  try {
    const res = await sendAction('APPLY_DISTRACTION_SUGGESTIONS', {
      domains,
      markOnboardingComplete: true,
      source: currentSuggestionSource
    });
    const addedCount = Array.isArray(res?.addedDomains) ? res.addedDomains.length : 0;
    els.doneTitle.textContent = "You're ready to lock in";
    els.doneSubtitle.textContent =
      addedCount > 0
        ? `Added ${addedCount} ${addedCount === 1 ? 'site' : 'sites'} to your Always-Block list.`
        : 'Your blocklist is ready. You can add or edit sites anytime in Settings.';
    showView('done');
  } catch (err) {
    showError(err.message);
  } finally {
    els.applySuggestionsBtn.disabled = false;
  }
});

els.openSettingsBtn.addEventListener('click', () => {
  if (globalThis.chrome?.runtime?.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  }
});

els.closeTabBtn.addEventListener('click', () => {
  window.close();
});

async function init() {
  try {
    if (globalThis.chrome?.permissions?.contains) {
      hasHistoryPermission = Boolean(
        await chrome.permissions.contains({ permissions: ['history'] })
      );
    }
    if (hasHistoryPermission) {
      await loadSuggestions({ useHistory: true });
    } else {
      showView('intro');
    }
  } catch (err) {
    showError(err.message);
    showView('intro');
  }
}

init();
