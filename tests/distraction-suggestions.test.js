import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TOP_K,
  buildFallbackSuggestions,
  canonicalizeSuggestionDomain,
  computeTopKDistractions,
  mergeBlockedDomains
} from '../src/core/distraction-suggestions.js';
import { STORAGE_KEYS } from '../src/core/constants.js';
import { getAllState, saveOnboardingState } from '../src/core/storage.js';

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;

test('computeTopKDistractions excludes work, edu, auth, search, internal, and unknown URLs', () => {
  const history = [
    { url: 'https://github.com/user/repo', visitCount: 120, typedCount: 20, lastVisitTime: NOW - DAY_MS },
    { url: 'https://canvas.stanford.edu/courses/101', visitCount: 95, typedCount: 10, lastVisitTime: NOW - DAY_MS },
    { url: 'https://accounts.google.com/signin', visitCount: 40, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://www.google.com/search?q=calculus', visitCount: 200, typedCount: 5, lastVisitTime: NOW - DAY_MS },
    { url: 'chrome://settings', visitCount: 50, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'http://localhost:3000/app', visitCount: 80, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://some-obscure-blog.example.org/post', visitCount: 60, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://www.tiktok.com/@creator', visitCount: 30, typedCount: 5, lastVisitTime: NOW - DAY_MS }
  ];

  const result = computeTopKDistractions(history, { now: NOW });
  assert.equal(result.source, 'history');
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0].domain, 'tiktok.com');
  assert.equal(result.suggestions[0].visits, 30);
});

test('computeTopKDistractions collapses subdomains and aliases cleanly', () => {
  assert.equal(canonicalizeSuggestionDomain('m.tiktok.com', 'distraction'), 'tiktok.com');
  assert.equal(canonicalizeSuggestionDomain('clips.twitch.tv', 'distraction'), 'twitch.tv');
  assert.equal(canonicalizeSuggestionDomain('m.youtube.com', 'dual-use'), 'youtube.com');
  assert.equal(canonicalizeSuggestionDomain('youtu.be', 'dual-use'), 'youtube.com');
  assert.equal(canonicalizeSuggestionDomain('old.reddit.com', 'dual-use'), 'reddit.com');
  assert.equal(canonicalizeSuggestionDomain('twitter.com', 'dual-use'), 'x.com');
  assert.equal(canonicalizeSuggestionDomain('fb.com', 'distraction'), 'facebook.com');

  const history = [
    { url: 'https://www.youtube.com/watch?v=1', visitCount: 10, typedCount: 2, lastVisitTime: NOW - DAY_MS },
    { url: 'https://m.youtube.com/watch?v=2', visitCount: 15, typedCount: 0, lastVisitTime: NOW - 2 * DAY_MS },
    { url: 'https://youtu.be/abc', visitCount: 5, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://twitter.com/home', visitCount: 12, typedCount: 3, lastVisitTime: NOW - DAY_MS },
    { url: 'https://x.com/explore', visitCount: 8, typedCount: 1, lastVisitTime: NOW - DAY_MS }
  ];

  const result = computeTopKDistractions(history, { now: NOW });
  assert.equal(result.source, 'history');
  assert.equal(result.suggestions.length, 2);
  assert.equal(result.suggestions[0].domain, 'youtube.com');
  assert.equal(result.suggestions[0].visits, 30);
  assert.equal(result.suggestions[0].pageCount, 3);
  assert.equal(result.suggestions[1].domain, 'x.com');
  assert.equal(result.suggestions[1].visits, 20);
});

test('computeTopKDistractions ranks by visit + typed score with 30-day cutoff and Top-K limit', () => {
  const history = [
    { url: 'https://tiktok.com/a', visitCount: 50, typedCount: 10, lastVisitTime: NOW - 1 * DAY_MS },
    { url: 'https://instagram.com/a', visitCount: 40, typedCount: 4, lastVisitTime: NOW - 2 * DAY_MS },
    { url: 'https://facebook.com/a', visitCount: 35, typedCount: 0, lastVisitTime: NOW - 3 * DAY_MS },
    { url: 'https://netflix.com/a', visitCount: 30, typedCount: 0, lastVisitTime: NOW - 4 * DAY_MS },
    { url: 'https://twitch.tv/a', visitCount: 25, typedCount: 0, lastVisitTime: NOW - 5 * DAY_MS },
    { url: 'https://youtube.com/a', visitCount: 20, typedCount: 0, lastVisitTime: NOW - 6 * DAY_MS },
    { url: 'https://reddit.com/a', visitCount: 18, typedCount: 0, lastVisitTime: NOW - 7 * DAY_MS },
    { url: 'https://x.com/a', visitCount: 15, typedCount: 0, lastVisitTime: NOW - 8 * DAY_MS },
    { url: 'https://9gag.com/a', visitCount: 10, typedCount: 0, lastVisitTime: NOW - 9 * DAY_MS },
    // Older than 30 days: must be ignored even with huge visit count
    { url: 'https://hulu.com/a', visitCount: 999, typedCount: 50, lastVisitTime: NOW - 35 * DAY_MS }
  ];

  const result = computeTopKDistractions(history, { now: NOW });
  assert.equal(result.suggestions.length, DEFAULT_TOP_K);
  assert.equal(result.suggestions[0].domain, 'tiktok.com');
  assert.equal(result.suggestions[7].domain, 'x.com');
  assert.ok(!result.suggestions.some((s) => s.domain === '9gag.com'));
  assert.ok(!result.suggestions.some((s) => s.domain === 'hulu.com'));
});

test('computeTopKDistractions sets defaultChecked true for distraction and false for dual-use, respects allow/block lists', () => {
  const history = [
    { url: 'https://tiktok.com/', visitCount: 40, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://youtube.com/', visitCount: 35, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://instagram.com/', visitCount: 30, typedCount: 0, lastVisitTime: NOW - DAY_MS },
    { url: 'https://reddit.com/', visitCount: 25, typedCount: 0, lastVisitTime: NOW - DAY_MS }
  ];

  const result = computeTopKDistractions(history, {
    now: NOW,
    alwaysAllowDomains: ['reddit.com'],
    alwaysBlockDomains: ['instagram.com']
  });

  assert.equal(result.suggestions.length, 3);
  const byDomain = Object.fromEntries(result.suggestions.map((s) => [s.domain, s]));

  assert.equal(byDomain['tiktok.com'].prior, 'distraction');
  assert.equal(byDomain['tiktok.com'].alreadyBlocked, false);
  assert.equal(byDomain['tiktok.com'].defaultChecked, true);

  assert.equal(byDomain['youtube.com'].prior, 'dual-use');
  assert.equal(byDomain['youtube.com'].alreadyBlocked, false);
  assert.equal(byDomain['youtube.com'].defaultChecked, false);

  assert.equal(byDomain['instagram.com'].alreadyBlocked, true);
  assert.equal(byDomain['instagram.com'].defaultChecked, false);

  assert.equal(byDomain['reddit.com'], undefined);
});

test('computeTopKDistractions falls back to curated suggestions when history has no distractions', () => {
  const workOnlyHistory = [
    { url: 'https://github.com/org/repo', visitCount: 50, lastVisitTime: NOW - DAY_MS },
    { url: 'https://docs.google.com/document/d/1', visitCount: 25, lastVisitTime: NOW - DAY_MS }
  ];

  const result = computeTopKDistractions(workOnlyHistory, {
    now: NOW,
    alwaysAllowDomains: ['youtube.com'],
    alwaysBlockDomains: ['tiktok.com']
  });

  assert.equal(result.source, 'fallback');
  assert.equal(result.scannedItems, 2);
  assert.ok(result.suggestions.length > 0);
  assert.ok(!result.suggestions.some((s) => s.domain === 'youtube.com'));

  const tiktok = result.suggestions.find((s) => s.domain === 'tiktok.com');
  assert.ok(tiktok);
  assert.equal(tiktok.alreadyBlocked, true);
  assert.equal(tiktok.defaultChecked, false);

  const directFallback = buildFallbackSuggestions({ topK: 5 });
  assert.equal(directFallback.source, 'fallback');
  assert.equal(directFallback.suggestions.length, 5);
});

test('mergeBlockedDomains normalizes, deduplicates case-insensitively, and reports addedDomains', () => {
  const { nextDomains, addedDomains } = mergeBlockedDomains(
    ['TikTok.com', 'https://www.instagram.com/reels'],
    ['tiktok.com', 'netflix.com', 'www.Twitch.tv', '']
  );

  assert.deepEqual(nextDomains, ['tiktok.com', 'instagram.com', 'netflix.com', 'twitch.tv']);
  assert.deepEqual(addedDomains, ['netflix.com', 'twitch.tv']);
});

test('storage.js persists and normalizes onboarding state', async () => {
  const prevChrome = globalThis.chrome;
  const localBacking = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of keys) out[k] = localBacking[k];
          return out;
        },
        async set(obj) {
          Object.assign(localBacking, obj);
        }
      }
    }
  };

  try {
    const initial = await getAllState();
    assert.deepEqual(initial.onboarding, {
      completed: false,
      skipped: false,
      completedAt: null,
      source: null,
      addedCount: 0
    });

    await saveOnboardingState({
      completed: true,
      skipped: false,
      completedAt: NOW,
      source: 'history',
      addedCount: 4
    });

    const updated = await getAllState();
    assert.equal(updated.onboarding.completed, true);
    assert.equal(updated.onboarding.source, 'history');
    assert.equal(updated.onboarding.addedCount, 4);
    assert.equal(localBacking[STORAGE_KEYS.ONBOARDING].completedAt, NOW);
  } finally {
    globalThis.chrome = prevChrome;
  }
});
