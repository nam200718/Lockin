import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isSensitivePageContext,
  redactSensitiveText,
  sanitizePageContextForCloud
} from '../src/classifier/privacy-redactor.js';
import { buildDeciderRequest } from '../src/classifier/harness.js';
import { classifyWithOpenRouterDecider } from '../src/classifier/openrouter-decider.js';

test('redactSensitiveText redacts PII and secrets while preserving normal study text', () => {
  const dirty = [
    'Email alice.smith@example.edu or call (415) 555-0192',
    'Card 4111-2222-3333-4444 or Amex 3782 822463 10005',
    'SSN 123-45-6789',
    'IP 192.168.1.42',
    'JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Key sk-or-v1-abcdefghijklmnopqrstuvwxyz123456 and ghp_abcdefghijklmnopqrstuvwxyz123456',
    'Auth Bearer abcdefghijklmnopqrstuvwxyz123456'
  ].join(' | ');

  const cleaned = redactSensitiveText(dirty);
  assert.ok(!cleaned.includes('alice.smith@example.edu'));
  assert.ok(!cleaned.includes('555-0192'));
  assert.ok(!cleaned.includes('4111-2222-3333-4444'));
  assert.ok(!cleaned.includes('3782 822463 10005'));
  assert.ok(!cleaned.includes('123-45-6789'));
  assert.ok(!cleaned.includes('192.168.1.42'));
  assert.ok(!cleaned.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
  assert.ok(!cleaned.includes('sk-or-v1-'));
  assert.ok(!cleaned.includes('ghp_'));
  assert.ok(!cleaned.includes('Bearer abcdefgh'));

  assert.ok(cleaned.includes('[email]'));
  assert.ok(cleaned.includes('[phone]'));
  assert.ok(cleaned.includes('[card]'));
  assert.ok(cleaned.includes('[ssn]'));
  assert.ok(cleaned.includes('[ip]'));
  assert.ok(cleaned.includes('[token]'));
  assert.ok(cleaned.includes('[secret]'));

  const normal = 'Calculus II - Homework 4 for CS101 using React 19.2 (v1.3.0) in 2026';
  assert.equal(redactSensitiveText(normal), normal);
});

test('isSensitivePageContext and sanitizePageContextForCloud strip sensitive pages and preserve normal pages', () => {
  const cases = [
    { url: 'https://www.chase.com/web/auth/dashboard', hostname: 'chase.com', title: 'Checking Balance $4,200' },
    { url: 'https://outlook.live.com/mail/0/inbox', hostname: 'outlook.live.com', title: 'Re: Private Offer Letter' },
    { url: 'https://mail.proton.me/u/0/inbox', hostname: 'mail.proton.me', title: 'Confidential Attachment' },
    { url: 'https://mychart.org/portal', hostname: 'mychart.org', title: 'Lab Results' },
    { url: 'https://shop.example.com/checkout?token=secret123', hostname: 'shop.example.com', title: 'Checkout' },
    { url: 'https://portal.example.edu/dashboard', hostname: 'portal.example.edu', title: 'Sign In', isSensitivePage: true }
  ];

  for (const ctx of cases) {
    assert.equal(isSensitivePageContext(ctx), true, `Expected sensitive: ${ctx.url}`);
    const sanitized = sanitizePageContextForCloud({
      ...ctx,
      siteName: 'Example Portal',
      headings: ['Account Summary', 'Private Balance'],
      snippet: 'Account balance is $9,999.00',
      description: 'Private account view',
      author: 'Jane Doe',
      keywords: 'private,bank'
    });
    assert.equal(sanitized.snippet, '');
    assert.deepEqual(sanitized.headings, []);
    assert.equal(sanitized.description, '');
    assert.equal(sanitized.author, '');
    assert.equal(sanitized.keywords, '');
    assert.equal(sanitized.ogTitle, '');
    assert.ok(!sanitized.url.includes('token='));
    assert.ok(!sanitized.title.includes('$4,200'));
    assert.ok(!sanitized.title.includes('Private Offer'));
    assert.ok(!sanitized.title.includes('Lab Results'));
  }

  const normalCtx = {
    url: 'https://www.youtube.com/watch?v=calc123',
    hostname: 'youtube.com',
    title: 'Calculus II Lecture 4 - Contact prof@university.edu',
    headings: ['Integration by Parts'],
    snippet: 'Learn integration by parts step by step.'
  };
  assert.equal(isSensitivePageContext(normalCtx), false);
  const sanitizedNormal = sanitizePageContextForCloud(normalCtx);
  assert.equal(sanitizedNormal.title, 'Calculus II Lecture 4 - Contact [email]');
  assert.deepEqual(sanitizedNormal.headings, ['Integration by Parts']);
  assert.equal(sanitizedNormal.snippet, 'Learn integration by parts step by step.');
});

test('buildDeciderRequest and classifyWithOpenRouterDecider redact PII and sensitive pages before network send', async () => {
  const req = buildDeciderRequest(
    {
      url: 'https://mail.proton.me/u/0/inbox?secret=abc',
      hostname: 'mail.proton.me',
      siteName: 'Proton Mail',
      title: 'Private Salary Offer $150k',
      headings: ['Private Salary'],
      snippet: 'Your SSN is 123-45-6789'
    },
    [{ text: 'Email advisor@university.edu about thesis', completed: false }]
  );

  assert.ok(!req.state.includes('advisor@university.edu'));
  assert.ok(!req.state.includes('Private Salary'));
  assert.ok(!req.state.includes('123-45-6789'));
  assert.ok(!req.state.includes('secret=abc'));
  assert.ok(req.state.includes('[email]'));

  let sentState = '';
  const mockFetch = async (_url, init) => {
    sentState = JSON.parse(init.body).state;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: 'perplexity/pplx-decider-v1.3:free',
          answers: {
            relation: {
              choice: 'directly_supports',
              probabilities: {
                directly_supports: 0.9,
                reference_or_tool: 0.05,
                neutral_utility: 0.03,
                unrelated_topic: 0.01,
                entertainment_or_feed: 0.01
              }
            },
            on_task: { noul: 0.92 },
            distraction_risk: { score: 0.1 }
          }
        };
      }
    };
  };

  const verdict = await classifyWithOpenRouterDecider(
    {
      url: 'https://canvas.instructure.com/courses/101/assignments/42',
      hostname: 'canvas.instructure.com',
      title: 'Calculus II - Homework 4',
      snippet: 'Questions for ta@school.edu'
    },
    [{ text: 'Study calculus with friend (415) 555-0100', completed: false }],
    { useProxy: true, fetchFn: mockFetch }
  );

  assert.equal(verdict.verdict, 'allow');
  assert.ok(!sentState.includes('ta@school.edu'));
  assert.ok(!sentState.includes('555-0100'));
  assert.ok(sentState.includes('Calculus II - Homework 4'));
});
