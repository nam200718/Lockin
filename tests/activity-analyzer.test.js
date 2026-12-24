import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateChromeActivity,
  buildFallbackActivityAnalysis
} from '../src/core/activity-analyzer.js';

test('aggregateChromeActivity collapses domains, buckets 24h profile, and strips ALL URLs/titles/PII', () => {
  const now = new Date('2026-12-23T15:00:00').getTime();
  const h21 = new Date('2026-12-22T21:15:00').getTime();
  const h22 = new Date('2026-12-22T22:05:00').getTime();
  const h10 = new Date('2026-12-22T10:30:00').getTime();

  const items = [
    {
      url: 'https://www.tiktok.com/@secret_user/video/12345?token=SUPERSECRET',
      title: 'Private Secret Video Title email@example.com',
      visitCount: 2,
      lastVisitTime: h21
    },
    {
      url: 'https://old.reddit.com/r/memes/comments/abc/title',
      title: 'Funny Cat Memes',
      visitCount: 1,
      lastVisitTime: h22
    },
    {
      url: 'https://github.com/myorg/private-repo/pull/42',
      title: 'Fix auth bug',
      visitCount: 1,
      lastVisitTime: h10
    },
    {
      url: 'https://accounts.google.com/signin/oauth?code=123',
      title: 'Sign in',
      visitCount: 5,
      lastVisitTime: h10
    },
    {
      url: 'chrome://extensions/',
      title: 'Extensions',
      visitCount: 10,
      lastVisitTime: h10
    }
  ];

  const visitsByUrl = {
    [items[0].url]: [{ visitTime: h21 }, { visitTime: h21 + 60_000 }]
  };

  const { anonymizedPayload, localMetrics } = aggregateChromeActivity(items, visitsByUrl, {
    windowDays: 14,
    now,
    alwaysAllowDomains: ['github.com'],
    alwaysBlockDomains: ['facebook.com']
  });

  const serialized = JSON.stringify(anonymizedPayload);
  assert.ok(!serialized.includes('https://'));
  assert.ok(!serialized.includes('http://'));
  assert.ok(!serialized.includes('SUPERSECRET'));
  assert.ok(!serialized.includes('secret_user'));
  assert.ok(!serialized.includes('Private Secret'));
  assert.ok(!serialized.includes('email@example.com'));
  assert.ok(!serialized.includes('accounts.google.com'));
  assert.ok(!serialized.includes('github.com'));

  const tiktok = anonymizedPayload.topDomains.find((d) => d.domain === 'tiktok.com');
  assert.ok(tiktok);
  assert.equal(tiktok.visits, 2);
  assert.equal(tiktok.prior, 'distraction');
  assert.equal(localMetrics.distractionVisits, 2);

  const hour21 = anonymizedPayload.hourlyProfile.find((h) => h.hour === 21);
  assert.equal(hour21.distractionVisits, 2);

  const fallback = buildFallbackActivityAnalysis(anonymizedPayload);
  assert.ok(fallback.vulnerableWindows.length >= 1);
  assert.ok(fallback.blocklistSuggestions.some((s) => s.domain === 'tiktok.com'));
  assert.ok(!fallback.blocklistSuggestions.some((s) => s.domain === 'facebook.com'));
});
