import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDomainRegexFilter,
  buildDynamicBlockRules,
  extractTargetUrlFromSearch,
  isDnrBlockedSearch
} from '../src/core/dnr-rules.js';
import { createClassifierPipeline } from '../src/classifier/pipeline.js';
import { sanitizeHttpUrl } from '../src/classifier/domain-rules.js';

const BLOCKED_BASE = 'chrome-extension://test-ext-id/src/blocked/blocked.html';

test('buildDynamicBlockRules returns empty array when blocking is not enforced', () => {
  const rules = buildDynamicBlockRules({
    blockingEnforced: false,
    tasks: [{ text: 'Study algorithms', completed: false }],
    settings: { alwaysBlockDomains: ['custom-distraction.com'] },
    blockedPageBaseUrl: BLOCKED_BASE
  });
  assert.deepEqual(rules, []);
});

test('buildDynamicBlockRules generates priority-2 allow rules and priority-1 redirect rules', () => {
  const rules = buildDynamicBlockRules({
    blockingEnforced: true,
    tasks: [{ text: 'Write lab report', completed: false }],
    settings: {
      alwaysAllowDomains: ['github.com'],
      alwaysBlockDomains: ['news.example.com']
    },
    sessionAllowedDomains: ['instagram.com'],
    blockedPageBaseUrl: BLOCKED_BASE
  });

  const allowRules = rules.filter((r) => r.action.type === 'allow');
  const redirectRules = rules.filter((r) => r.action.type === 'redirect');

  assert.equal(allowRules.length, 2);
  assert.ok(allowRules.every((r) => r.priority === 2));
  assert.ok(allowRules.some((r) => r.condition.urlFilter === '||github.com^'));
  assert.ok(allowRules.some((r) => r.condition.urlFilter === '||instagram.com^'));

  assert.ok(redirectRules.length > 10);
  assert.ok(redirectRules.every((r) => r.priority === 1));
  assert.ok(redirectRules.some((r) => r.condition.regexFilter.includes('news\\.example\\.com')));
  // instagram.com is in sessionAllowedDomains, so it must not have a redirect rule
  assert.ok(!redirectRules.some((r) => r.condition.regexFilter.includes('instagram\\.com')));
  assert.ok(
    redirectRules.every((r) => r.action.redirect.regexSubstitution === `${BLOCKED_BASE}?source=dnr&url=\\0`)
  );
});

test('buildDynamicBlockRules excludes distraction domains mentioned in active tasks but not completed tasks', () => {
  const activeTaskRules = buildDynamicBlockRules({
    blockingEnforced: true,
    tasks: [{ text: 'Research TikTok ad formats', completed: false }],
    settings: {},
    blockedPageBaseUrl: BLOCKED_BASE
  });
  assert.ok(!activeTaskRules.some((r) => r.condition.regexFilter?.includes('tiktok\\.com')));

  const completedTaskRules = buildDynamicBlockRules({
    blockingEnforced: true,
    tasks: [{ text: 'Research TikTok ad formats', completed: true }],
    settings: {},
    blockedPageBaseUrl: BLOCKED_BASE
  });
  assert.ok(completedTaskRules.some((r) => r.condition.regexFilter?.includes('tiktok\\.com')));
});

test('buildDomainRegexFilter matches apex, subdomains, ports, and paths without matching lookalikes', () => {
  const re = new RegExp(buildDomainRegexFilter('tiktok.com'), 'i');
  assert.ok(re.test('https://tiktok.com/'));
  assert.ok(re.test('https://www.tiktok.com/@creator/video/123?lang=en'));
  assert.ok(re.test('http://m.tiktok.com:8080/explore'));
  assert.ok(!re.test('https://nottiktok.com/'));
  assert.ok(!re.test('https://tiktok.com.evil.org/'));
});

test('extractTargetUrlFromSearch and isDnrBlockedSearch handle unencoded DNR redirects and encoded URLs', () => {
  const dnrSearch = '?source=dnr&url=https://www.youtube.com/watch?v=abc123&t=42s';
  assert.equal(isDnrBlockedSearch(dnrSearch), true);
  assert.equal(
    extractTargetUrlFromSearch(dnrSearch),
    'https://www.youtube.com/watch?v=abc123&t=42s'
  );

  const encodedSearch = '?url=https%3A%2F%2Freddit.com%2Fr%2Fmemes%3Fsort%3Dtop';
  assert.equal(isDnrBlockedSearch(encodedSearch), false);
  assert.equal(
    extractTargetUrlFromSearch(encodedSearch),
    'https://reddit.com/r/memes?sort=top'
  );
});

test('pipeline.peekCache hits URL-block cache with empty title and host cache for unknown domains', async () => {
  let savedBlob = null;
  const storage = {
    async get() {
      return savedBlob;
    },
    async set(val) {
      savedBlob = val;
    },
    async remove() {
      savedBlob = null;
    }
  };

  const tasks = [{ text: 'Study linear algebra', completed: false }];
  const settings = { strictness: 'balanced', aiProvider: 'gemini-nano', preferGeminiNano: true };

  // Mock Gemini Nano returning an entertainment block for an ambiguous dual-use page & an unknown domain
  const env = {
    LanguageModel: {
      async availability() {
        return 'available';
      },
      async create() {
        return {
          async prompt() {
            return JSON.stringify({
              verdict: 'block',
              relation: 'entertainment_or_feed',
              confidence: 0.94,
              pageTopic: 'Funny cat compilation'
            });
          },
          clone() {
            return this;
          },
          destroy() {}
        };
      }
    }
  };

  const pipeline = createClassifierPipeline({ storage, env });
  const ytUrl = 'https://www.youtube.com/watch?v=cat123';
  const decision = await pipeline.classifyPage(
    { url: ytUrl, hostname: 'youtube.com', title: 'Funny Cats 2026' },
    { tasks, settings, fast: true }
  );
  assert.equal(decision.verdict, 'block');

  // Re-evaluate with empty title (simulating webNavigation.onBeforeNavigate)
  const earlyHit = await pipeline.peekCache(
    { url: ytUrl, hostname: 'youtube.com', title: '' },
    { tasks, settings }
  );
  assert.ok(earlyHit);
  assert.equal(earlyHit.verdict, 'block');
  assert.equal(earlyHit.cached, true);

  // Unknown domain host-level cache hit
  const unknownDecision = await pipeline.classifyPage(
    { url: 'https://comics-fun.example.com/page1', hostname: 'comics-fun.example.com', title: 'Comic Strip 1' },
    { tasks, settings, fast: true }
  );
  assert.equal(unknownDecision.verdict, 'block');

  const unknownHostHit = await pipeline.peekCache(
    { url: 'https://comics-fun.example.com/page2', hostname: 'comics-fun.example.com', title: '' },
    { tasks, settings }
  );
  assert.ok(unknownHostHit);
  assert.equal(unknownHostHit.verdict, 'block');
  assert.equal(unknownHostHit.hostCached, true);

  pipeline.clearCache();
  assert.equal(
    await pipeline.peekCache({ url: ytUrl, hostname: 'youtube.com', title: '' }, { tasks, settings }),
    null
  );
});

test('sanitizeHttpUrl and extractTargetUrlFromSearch allow http/https and reject unsafe schemes', () => {
  assert.equal(sanitizeHttpUrl('https://canvas.instructure.com/courses/1?a=1&b=2'), 'https://canvas.instructure.com/courses/1?a=1&b=2');
  assert.equal(sanitizeHttpUrl('http://example.com/path'), 'http://example.com/path');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeHttpUrl('chrome://settings'), '');
  assert.equal(sanitizeHttpUrl('file:///etc/passwd'), '');
  assert.equal(sanitizeHttpUrl('not a url'), '');

  assert.equal(
    extractTargetUrlFromSearch('?source=dnr&url=https://www.youtube.com/watch?v=1&t=30'),
    'https://www.youtube.com/watch?v=1&t=30'
  );
  assert.equal(extractTargetUrlFromSearch('?url=javascript%3Aalert(1)'), '');
  assert.equal(extractTargetUrlFromSearch('?url=data%3Atext%2Fhtml%2C%3Cscript%3E'), '');
  assert.equal(extractTargetUrlFromSearch('?url=chrome%3A%2F%2Fextensions'), '');
});
