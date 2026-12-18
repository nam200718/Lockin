import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DECIDER_MODEL_ID,
  DECIDER_QUESTIONS,
  FAST_MODEL_RESPONSE_SCHEMA,
  SESSION_RUBRIC_SCHEMA,
  SMALL_MODEL_RESPONSE_SCHEMA,
  buildDeciderRequest,
  buildDeciderState,
  buildTaskBrief,
  buildPageBrief,
  buildRubricPrompt,
  buildSmallModelPrompt,
  parseDeciderResponse,
  parseSessionRubric,
  parseSmallModelOutput,
  reconcileDecision
} from '../src/classifier/harness.js';
import { classifyWithOpenRouterDecider } from '../src/classifier/openrouter-decider.js';
import { getDomainPrior } from '../src/classifier/domain-rules.js';
import { classifyLocally, tokenize } from '../src/classifier/local-scorer.js';
import {
  checkOllamaStatus,
  classifyWithGeminiNano,
  classifyWithOllama,
  generateSessionRubric,
  resetGeminiNanoSessions,
  testGeminiNanoInference,
  warmGeminiNanoSession
} from '../src/classifier/local-ai.js';
import { createClassifierPipeline } from '../src/classifier/pipeline.js';

test('buildTaskBrief formats raw active tasks without static dictionaries and ignores completed tasks', () => {
  const brief = buildTaskBrief([
    { text: 'Review calc hw and db migration', completed: false },
    { title: 'Done ts refactor', completed: true },
    { title: 'Study Japanese JLPT N2 grammar', completed: false }
  ]);

  assert.match(brief, /1\. Review calc hw and db migration/);
  assert.match(brief, /2\. Study Japanese JLPT N2 grammar/);
  assert.doesNotMatch(brief, /Done ts refactor/);
  assert.doesNotMatch(brief, /\[calculus/);
});

test('buildPageBrief distills URL intent, metadata, and Tier 1 signals', () => {
  const brief = buildPageBrief(
    {
      url: 'https://www.youtube.com/results?search_query=postgres+btree+index',
      hostname: 'www.youtube.com',
      title: 'postgres btree index - YouTube',
      siteName: 'YouTube',
      ogType: 'video.other',
      keywords: 'postgres, index, sql',
      headings: ['PostgreSQL Indexing Internals'],
      snippet: 'Deep dive into B-Tree pages and query plans.'
    },
    {
      domainPrior: 'dual-use',
      taskRelevance: 0.5,
      distractionSignal: 0.22,
      mixedSignals: true,
      matchedTaskTokens: ['postgres', 'index']
    }
  );

  assert.match(brief, /URL Intent: search:postgres btree index/);
  assert.match(brief, /Site: YouTube/);
  assert.match(brief, /Keywords: postgres, index, sql/);
  assert.match(brief, /Heuristic Signals: prior=dual-use \| distraction=0\.22 \| mixedSignals=true/);
  assert.doesNotMatch(brief, /taskOverlap=/);
  assert.doesNotMatch(brief, /matchedTokens=/);
});

test('buildPageBrief distills generic path types and strips opaque IDs without hostnames', () => {
  const docBrief = buildPageBrief({
    url: 'https://arbitrary-platform.example/docs/550e8400-e29b-41d4-a716-446655440000/postgres_query-planner/ab12cd34ef/12345',
    hostname: 'arbitrary-platform.example',
    title: 'Query Planner Internals'
  });

  assert.match(docBrief, /URL Intent: reference-path \| path:docs\/postgres query planner/);
  assert.doesNotMatch(docBrief, /550e8400/);
  assert.doesNotMatch(docBrief, /ab12cd34ef/);
  assert.doesNotMatch(docBrief, /12345/);

  const rootBrief = buildPageBrief({
    url: 'https://arbitrary-platform.example/',
    hostname: 'arbitrary-platform.example',
    title: 'Home'
  });
  assert.match(rootBrief, /URL Intent: root-page/);
});

test('buildSmallModelPrompt includes strictness instructions and contrast rule', () => {
  const { systemPrompt, userPrompt } = buildSmallModelPrompt(
    {
      url: 'https://www.youtube.com/watch?v=123',
      hostname: 'youtube.com',
      title: 'Python Minecraft Prank Bot'
    },
    [{ text: 'Build backend Python API', completed: false }],
    'strict'
  );

  assert.match(systemPrompt, /STRICT:/);
  assert.match(systemPrompt, /Contrast rule:/);
  assert.match(userPrompt, /ACTIVE USER TASKS:/);
  assert.match(userPrompt, /WEBPAGE SIGNALS:/);
});

test('parseSmallModelOutput strips <think> blocks, handles code fences, and infers verdict from relation', () => {
  const raw = `<think>Let me analyze this video. It is just a gaming prank.</think>
\`\`\`json
{
  "page_topic": "Python Minecraft prank entertainment video",
  "matched_task": "Build backend Python API",
  "relation": "entertainment_or_feed",
  "confidence": 0.91,
  "reason": "Video uses Python for a gaming prank rather than API backend work."
}
\`\`\``;

  const parsed = parseSmallModelOutput(raw);
  assert.ok(parsed);
  assert.equal(parsed.verdict, 'block');
  assert.equal(parsed.relation, 'entertainment_or_feed');
  assert.equal(parsed.pageTopic, 'Python Minecraft prank entertainment video');
  assert.equal(parsed.matchedTask, 'Build backend Python API');
  assert.equal(parsed.category, 'distraction');
  assert.equal(parsed.confidence, 0.91);
});

test('parseSmallModelOutput remains compatible with legacy minimal JSON', () => {
  const parsed = parseSmallModelOutput(
    '{"verdict":"allow","confidence":0.87,"category":"research","reason":"PostgreSQL indexing article matches task."}'
  );
  assert.ok(parsed);
  assert.equal(parsed.verdict, 'allow');
  assert.equal(parsed.confidence, 0.87);
  assert.equal(parsed.category, 'research');
  assert.equal(parsed.relation, null);
});

test('reconcileDecision repairs contradictory relation and verdict pairs', () => {
  const repairedBlock = reconcileDecision(
    {
      verdict: 'allow',
      confidence: 0.61,
      category: 'work',
      reason: 'Mentions Python.',
      pageTopic: 'Gaming stream',
      matchedTask: 'none',
      relation: 'entertainment_or_feed'
    },
    { hostname: 'youtube.com' },
    [{ text: 'Write Python tests', completed: false }],
    'balanced',
    null
  );
  assert.equal(repairedBlock.verdict, 'block');
  assert.equal(repairedBlock.reconciled, true);

  const repairedStrict = reconcileDecision(
    {
      verdict: 'allow',
      confidence: 0.65,
      category: 'neutral',
      reason: 'General gardening guide.',
      pageTopic: 'Gardening blog',
      matchedTask: 'none',
      relation: 'unrelated_topic'
    },
    { hostname: 'example.com' },
    [{ text: 'Write Python tests', completed: false }],
    'strict',
    null
  );
  assert.equal(repairedStrict.verdict, 'block');
  assert.equal(repairedStrict.reconciled, true);

  const repairedSupport = reconcileDecision(
    {
      verdict: 'block',
      confidence: 0.8,
      category: 'distraction',
      reason: 'Contradiction',
      pageTopic: 'Official SQL docs',
      matchedTask: 'Fix db query',
      relation: 'directly_supports'
    },
    { hostname: 'postgresql.org' },
    [{ text: 'Fix db query', completed: false }],
    'balanced',
    { hasDistractionPath: false, matchedTaskTokens: ['sql'] }
  );
  assert.equal(repairedSupport.verdict, 'allow');
  assert.equal(repairedSupport.reconciled, true);
});

test('classifyWithOllama sends JSON Schema + deterministic options and falls back to json on HTTP 400', async () => {
  const seenPayloads = [];
  const fetchMock = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenPayloads.push(body);
    if (seenPayloads.length === 1) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ error: 'unsupported format schema' })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        response: JSON.stringify({
          page_topic: 'PostgreSQL B-Tree documentation',
          matched_task: 'Fix db query latency',
          relation: 'directly_supports',
          verdict: 'allow',
          confidence: 0.92,
          reason: 'Official documentation on SQL indexes directly supports the database task.'
        })
      })
    };
  };

  const result = await classifyWithOllama(
    {
      url: 'https://example.org/postgres-btree',
      hostname: 'example.org',
      title: 'PostgreSQL B-Tree Indexes'
    },
    [{ text: 'Fix db query latency', completed: false }],
    {
      endpoint: 'http://localhost:11434',
      model: 'tev0.8b',
      fetchFn: fetchMock
    }
  );

  assert.equal(seenPayloads.length, 2);
  assert.deepEqual(seenPayloads[0].format, SMALL_MODEL_RESPONSE_SCHEMA);
  assert.equal(seenPayloads[0].think, false);
  assert.equal(seenPayloads[0].keep_alive, '10m');
  assert.equal(seenPayloads[0].options.temperature, 0);
  assert.equal(seenPayloads[0].options.num_ctx, 2048);
  assert.equal(seenPayloads[1].format, 'json');

  assert.ok(result);
  assert.equal(result.verdict, 'allow');
  assert.equal(result.model, 'tev0.8b');
  assert.equal(result.relation, 'directly_supports');
});

test('local scorer + pipeline route mixedSignals and ambiguous pages to Tier 2 and apply reconciliation', async () => {
  const tasks = [{ id: 't1', text: 'Finish Postgres SQL refactor', completed: false }];

  const directOverlapCheck = classifyLocally(
    {
      url: 'https://medium.com/@eng/postgres-sql-indexing-guide',
      hostname: 'medium.com',
      title: 'Postgres SQL Indexing Guide'
    },
    tasks
  );
  assert.equal(directOverlapCheck.verdict, 'allow');
  assert.ok(directOverlapCheck.signals.matchedTaskTokens.length > 0);

  // Structural distraction path (/r/memes/) + direct task overlap -> mixedSignals
  const mixedReddit = classifyLocally(
    {
      url: 'https://www.reddit.com/r/memes/comments/abc/postgres_sql_meme',
      hostname: 'reddit.com',
      title: 'Postgres SQL joke meme'
    },
    tasks
  );
  assert.equal(mixedReddit.signals.mixedSignals, true);

  // Ambiguous dual-use YouTube video routes to Tier 2 and reconciles contradictory output
  const ambiguousVideo = {
    url: 'https://www.youtube.com/watch?v=prank99',
    hostname: 'www.youtube.com',
    title: 'Database Server Funny Prank Highlights'
  };
  const tier1 = classifyLocally(ambiguousVideo, tasks);
  assert.equal(tier1.needsAI, true);

  let ollamaCalled = false;
  const pipeline = createClassifierPipeline({
    fetchFn: async () => {
      ollamaCalled = true;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: JSON.stringify({
            page_topic: 'Funny gaming prank compilation',
            matched_task: 'none',
            relation: 'entertainment_or_feed',
            verdict: 'allow',
            confidence: 0.58,
            reason: 'Entertainment video.'
          })
        })
      };
    }
  });

  const decision = await pipeline.classifyPage(ambiguousVideo, {
    tasks,
    settings: {
      strictness: 'balanced',
      preferGeminiNano: false,
      ollamaEnabled: true,
      ollamaModel: 'tev0.8b'
    }
  });

  assert.equal(ollamaCalled, true);
  assert.equal(decision.verdict, 'block');
  assert.equal(decision.reconciled, true);
  assert.equal(decision.relation, 'entertainment_or_feed');
  assert.equal(decision.pageTopic, 'Funny gaming prank compilation');
});

test('unknown sites with gaming snippet never falsely score as work-inferred and escalate to Gemini Nano', () => {
  const tasks = [{ id: 't1', text: 'Study calculus', completed: false }];

  const snippetDecision = classifyLocally(
    {
      url: 'https://playvalorant.com/en-us/',
      hostname: 'playvalorant.com',
      title: 'VALORANT: Riot Games competitive 5v5 character-based tactical shooter',
      description: 'Riot Games presents VALORANT: a 5v5 character-based tactical FPS.',
      snippet: 'VALORANT is a free-to-play 5v5 tactical shooter game. Agents, maps, arsenal, console guide, esports.'
    },
    tasks
  );
  assert.notEqual(snippetDecision.category, 'work-inferred');
  assert.equal(snippetDecision.needsAI, true);
});

test('createClassifierPipeline does not cache Tier 1 fallback when configured Ollama call fails', async () => {
  let calls = 0;
  const pipeline = createClassifierPipeline({
    fetchFn: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: 'service unavailable' })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: JSON.stringify({
            page_topic: 'Tactical shooter game website',
            matched_task: 'none',
            relation: 'entertainment_or_feed',
            verdict: 'block',
            confidence: 0.94,
            reason: 'Game site is entertainment.'
          })
        })
      };
    }
  });

  const page = {
    url: 'https://example-gaming.example/valorant',
    hostname: 'example-gaming.example',
    title: 'Competitive Shooter Overview'
  };
  const opts = {
    tasks: [{ id: 't1', text: 'Write lab report', completed: false }],
    settings: {
      strictness: 'balanced',
      preferGeminiNano: false,
      ollamaEnabled: true,
      ollamaModel: 'tev0.8b'
    }
  };

  const first = await pipeline.classifyPage(page, opts);
  assert.equal(first.engine, 'local-heuristic');
  assert.equal(first.cached, false);

  const second = await pipeline.classifyPage(page, opts);
  assert.equal(calls, 2);
  assert.equal(second.engine, 'local-ollama');
  assert.equal(second.cached, false);
  assert.equal(second.verdict, 'block');
});

test('createClassifierPipeline avoids caching placeholder URL titles on ambiguous pages', async () => {
  let calls = 0;
  const pipeline = createClassifierPipeline({
    fetchFn: async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: JSON.stringify({
            page_topic: 'Tactical shooter homepage',
            matched_task: 'none',
            relation: 'entertainment_or_feed',
            verdict: 'block',
            confidence: 0.9,
            reason: 'Gaming website.'
          })
        })
      };
    }
  });

  const placeholderPage = {
    url: 'https://playvalorant.com/en-us/',
    hostname: 'playvalorant.com',
    title: 'playvalorant.com/en-us/'
  };
  const opts = {
    tasks: [{ id: 't1', text: 'Finish algebra worksheet', completed: false }],
    settings: {
      strictness: 'balanced',
      preferGeminiNano: false,
      ollamaEnabled: true,
      ollamaModel: 'tev0.8b'
    }
  };

  const first = await pipeline.classifyPage(placeholderPage, opts);
  assert.equal(first.cached, false);

  const second = await pipeline.classifyPage(placeholderPage, opts);
  assert.equal(calls, 2);
  assert.equal(second.cached, false);
});

test('checkOllamaStatus probes POST /api/generate for HTTP 403 CORS and avoids loose prefix model false positives', async () => {
  const corsFetch = async (url) => {
    if (String(url).endsWith('/api/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'tev0.8b:latest' }] })
      };
    }
    return {
      ok: false,
      status: 403,
      json: async () => ({ error: 'Forbidden' })
    };
  };

  const corsRes = await checkOllamaStatus('http://localhost:11434', 'tev0.8b', corsFetch, {
    probeInference: true
  });
  assert.equal(corsRes.reachable, true);
  assert.equal(corsRes.hasModel, true);
  assert.equal(corsRes.corsBlocked, true);
  assert.equal(corsRes.generateOk, false);
  assert.match(corsRes.error, /OLLAMA_ORIGINS/);

  const mismatchFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ models: [{ name: 'tev0.8b:q4' }] })
  });
  const mismatchRes = await checkOllamaStatus('http://localhost:11434', 'tev0.8b', mismatchFetch);
  assert.equal(mismatchRes.reachable, true);
  assert.equal(mismatchRes.hasModel, false);
});

test('classifyWithOllama surfaces HTTP 403/404 without retrying legacy mode and retries on 500 or empty schema response', async () => {
  let calls403 = 0;
  let diag403 = '';
  const res403 = await classifyWithOllama(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha' },
    [{ text: 'Study physics', completed: false }],
    {
      model: 'tev0.8b',
      onDiagnostic: (msg) => {
        diag403 = msg;
      },
      fetchFn: async () => {
        calls403 += 1;
        return { ok: false, status: 403, json: async () => ({}) };
      }
    }
  );
  assert.equal(res403, null);
  assert.equal(calls403, 1);
  assert.match(diag403, /HTTP 403/);
  assert.match(diag403, /OLLAMA_ORIGINS/);

  let callsPipeline404 = 0;
  const pipeline404 = createClassifierPipeline({
    fetchFn: async () => {
      callsPipeline404 += 1;
      return { ok: false, status: 404, json: async () => ({ error: 'model not found' }) };
    }
  });
  const decision404 = await pipeline404.classifyPage(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    {
      tasks: [{ text: 'Study physics', completed: false }],
      settings: { strictness: 'balanced', preferGeminiNano: false, ollamaEnabled: true, ollamaModel: 'tev0.8b' }
    }
  );
  assert.equal(callsPipeline404, 1);
  assert.equal(decision404.engine, 'local-heuristic');
  assert.match(decision404.aiError, /HTTP 404/);

  // Retries legacy mode when structured schema call returns HTTP 500
  let calls500 = 0;
  const res500Retry = await classifyWithOllama(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    [{ text: 'Study physics', completed: false }],
    {
      model: 'tev0.8b',
      fetchFn: async () => {
        calls500 += 1;
        if (calls500 === 1) {
          return { ok: false, status: 500, json: async () => ({ error: 'schema error' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: JSON.stringify({
              page_topic: 'Manga publisher catalog',
              matched_task: 'none',
              relation: 'entertainment_or_feed',
              verdict: 'block',
              confidence: 0.9,
              reason: 'Entertainment comics publisher.'
            })
          })
        };
      }
    }
  );
  assert.equal(calls500, 2);
  assert.equal(res500Retry.verdict, 'block');

  // Retries legacy mode when HTTP 200 returns empty schema response
  let callsEmpty = 0;
  const resEmptyRetry = await classifyWithOllama(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    [{ text: 'Study physics', completed: false }],
    {
      model: 'tev0.8b',
      fetchFn: async () => {
        callsEmpty += 1;
        if (callsEmpty === 1) {
          return { ok: true, status: 200, json: async () => ({ response: '' }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: JSON.stringify({
              page_topic: 'Manga publisher catalog',
              matched_task: 'none',
              relation: 'unrelated_topic',
              verdict: 'block',
              confidence: 0.85,
              reason: 'Off-task comics website.'
            })
          })
        };
      }
    }
  );
  assert.equal(callsEmpty, 2);
  assert.equal(resEmptyRetry.verdict, 'block');
});

test('buildPageBrief omits distraction=0.00 and keyword-overlap signals', () => {
  const brief = buildPageBrief(
    {
      url: 'https://kodansha.us/',
      hostname: 'kodansha.us',
      title: 'Kodansha - Home of Manga'
    },
    {
      domainPrior: 'unknown',
      taskRelevance: 0,
      distractionSignal: 0,
      mixedSignals: false,
      matchedTaskTokens: []
    }
  );

  assert.match(brief, /Heuristic Signals: prior=unknown/);
  assert.doesNotMatch(brief, /distraction=0\.00/);
  assert.doesNotMatch(brief, /taskOverlap=/);
  assert.doesNotMatch(brief, /matchedTokens=/);
});

test('reconcileDecision blocks unrelated_topic paired with allow in balanced mode', () => {
  const reconciledBalanced = reconcileDecision(
    {
      verdict: 'allow',
      confidence: 0.62,
      category: 'neutral',
      reason: 'Recognized website.',
      pageTopic: 'Digital manga catalog',
      matchedTask: 'none',
      relation: 'unrelated_topic'
    },
    { hostname: 'kodansha.us' },
    [{ text: 'Finish math problem set', completed: false }],
    'balanced',
    null
  );

  assert.equal(reconciledBalanced.verdict, 'block');
  assert.equal(reconciledBalanced.category, 'off-topic');
  assert.equal(reconciledBalanced.reconciled, true);
});

test('classifyWithGeminiNano uses responseConstraint schema and falls back when constrained prompt throws', async () => {
  const seenPromptCalls = [];
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'readily',
      create: async () => ({
        prompt: async (_prompt, opts) => {
          seenPromptCalls.push(opts || null);
          if (opts?.responseConstraint) {
            throw new Error('responseConstraint not supported in mock');
          }
          return JSON.stringify({
            page_topic: 'Manga catalog',
            matched_task: 'none',
            relation: 'entertainment_or_feed',
            verdict: 'block',
            confidence: 0.92,
            reason: 'Entertainment comics store.'
          });
        },
        destroy: () => {}
      })
    }
  };

  const res = await classifyWithGeminiNano(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha' },
    [{ text: 'Study physics', completed: false }],
    { env: mockEnv }
  );

  assert.equal(seenPromptCalls.length, 2);
  assert.deepEqual(seenPromptCalls[0].responseConstraint, SMALL_MODEL_RESPONSE_SCHEMA);
  assert.equal(seenPromptCalls[0].omitResponseConstraintInput, true);
  assert.equal(seenPromptCalls[1], null);
  assert.equal(res.verdict, 'block');
  assert.equal(res.engine, 'gemini-nano');
});

test('classifyWithGeminiNano caches warm session, clones per request, and resets cleanly', async () => {
  let createCalls = 0;
  let cloneCalls = 0;
  let cloneDestroyed = 0;
  let baseDestroyed = 0;

  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => {
        createCalls += 1;
        return {
          clone: async () => {
            cloneCalls += 1;
            return {
              prompt: async (_p, opts) => {
                assert.deepEqual(opts?.responseConstraint, SMALL_MODEL_RESPONSE_SCHEMA);
                return JSON.stringify({
                  page_topic: 'Physics textbook notes',
                  matched_task: 'Study physics',
                  relation: 'directly_supports',
                  verdict: 'allow',
                  confidence: 0.95,
                  reason: 'Directly covers kinematics.'
                });
              },
              destroy: () => {
                cloneDestroyed += 1;
              }
            };
          },
          destroy: () => {
            baseDestroyed += 1;
          }
        };
      }
    }
  };

  const r1 = await classifyWithGeminiNano(
    { url: 'https://example.org/kinematics', hostname: 'example.org', title: 'Kinematics Notes' },
    [{ text: 'Study physics', completed: false }],
    { env: mockEnv, strictness: 'balanced' }
  );
  const r2 = await classifyWithGeminiNano(
    { url: 'https://example.org/dynamics', hostname: 'example.org', title: 'Dynamics Notes' },
    [{ text: 'Study physics', completed: false }],
    { env: mockEnv, strictness: 'balanced' }
  );

  assert.equal(r1.verdict, 'allow');
  assert.equal(r2.verdict, 'allow');
  assert.equal(createCalls, 1);
  assert.equal(cloneCalls, 2);
  assert.equal(cloneDestroyed, 2);
  assert.equal(baseDestroyed, 0);

  resetGeminiNanoSessions(mockEnv);
  assert.equal(baseDestroyed, 1);
});

test('pipeline propagates Gemini Nano aiError when downloadable or unavailable', async () => {
  const downloadablePipeline = createClassifierPipeline({
    env: {
      LanguageModel: {
        availability: async () => 'downloadable'
      }
    }
  });
  const d1 = await downloadablePipeline.classifyPage(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    {
      tasks: [{ text: 'Study physics', completed: false }],
      settings: { preferGeminiNano: true, ollamaEnabled: false }
    }
  );
  assert.equal(d1.engine, 'local-heuristic');
  assert.match(d1.aiError, /not downloaded/i);

  const unavailablePipeline = createClassifierPipeline({ env: {} });
  const d2 = await unavailablePipeline.classifyPage(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    {
      tasks: [{ text: 'Study physics', completed: false }],
      settings: { preferGeminiNano: true, ollamaEnabled: false }
    }
  );
  assert.equal(d2.engine, 'local-heuristic');
  assert.match(d2.aiError, /unavailable/i);
});

test('testGeminiNanoInference returns latency/verdict when ready and error when unavailable', async () => {
  const readyEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () =>
          JSON.stringify({
            page_topic: 'Calculus derivatives review',
            matched_task: 'Study calculus',
            relation: 'directly_supports',
            verdict: 'allow',
            confidence: 0.94,
            reason: 'Matches calculus task.'
          }),
        destroy: () => {}
      })
    }
  };
  const okRes = await testGeminiNanoInference(readyEnv);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.verdict, 'allow');
  assert.equal(okRes.relation, 'directly_supports');
  assert.equal(typeof okRes.latencyMs, 'number');

  const unavailRes = await testGeminiNanoInference({});
  assert.equal(unavailRes.ok, false);
  assert.match(unavailRes.error, /unavailable/i);
});

test('classifyLocally escalates short-title unknown sites like VIZ to Gemini Nano', () => {
  const decision = classifyLocally(
    { url: 'https://www.viz.com/', hostname: 'viz.com', title: 'VIZ' },
    [{ text: 'Finish algebra homework', completed: false }]
  );
  assert.equal(decision.needsAI, true);
});

test('domain-agnostic direct task overlap works for arbitrary subjects and task-mentioned sites', () => {
  const jlptRes = classifyLocally(
    {
      url: 'https://jlpt-sensei.example/jlpt-n2-grammar-list/',
      hostname: 'jlpt-sensei.example',
      title: 'JLPT N2 Grammar Notes'
    },
    [{ text: 'Japanese JLPT N2 grammar', completed: false }]
  );
  assert.equal(jlptRes.verdict, 'allow');
  assert.ok(jlptRes.signals.taskRelevance >= 0.30);
  assert.ok(jlptRes.signals.matchedTaskTokens.includes('jlpt'));

  const siteMentionRes = classifyLocally(
    {
      url: 'https://playvalorant.com/en-us/',
      hostname: 'playvalorant.com',
      title: 'VALORANT Overview'
    },
    [{ text: 'Analyze playvalorant esports HUD design', completed: false }]
  );
  assert.equal(siteMentionRes.verdict, 'allow');
  assert.equal(siteMentionRes.signals.taskExplicitlyMentionsSite, true);
  assert.equal(siteMentionRes.signals.distractionSignal, 0);
});

test('distraction-prior domains escalate to Gemini Nano when page aligns with listed task', () => {
  const chessStudyPage = {
    url: 'https://lichess.org/study/sicilian-defense-chess',
    hostname: 'lichess.org',
    title: 'Sicilian Defense Chess Openings Study'
  };

  const offTask = classifyLocally(chessStudyPage, [
    { text: 'Solve calculus problem set', completed: false }
  ]);
  assert.equal(offTask.verdict, 'block');
  assert.equal(offTask.needsAI, false);

  const onTask = classifyLocally(chessStudyPage, [
    { text: 'Study chess Sicilian defense openings', completed: false }
  ]);
  assert.equal(onTask.verdict, 'block');
  assert.equal(onTask.needsAI, true);
  assert.ok(onTask.signals.taskRelevance >= 0.25);
});

test('strict mode escalates specialized work domains with zero task overlap while sparing universal tools', () => {
  const codingPage = {
    url: 'https://leetcode.com/problems/two-sum/',
    hostname: 'leetcode.com',
    title: 'Two Sum - LeetCode'
  };
  const historyTasks = [{ text: 'Write History essay on World War II', completed: false }];

  const balancedRes = classifyLocally(codingPage, historyTasks, { strictness: 'balanced' });
  assert.equal(balancedRes.needsAI, false);

  const strictRes = classifyLocally(codingPage, historyTasks, { strictness: 'strict' });
  assert.equal(strictRes.needsAI, true);

  const universalRes = classifyLocally(
    {
      url: 'https://docs.google.com/document/d/abc/edit',
      hostname: 'docs.google.com',
      title: 'Draft Notes'
    },
    historyTasks,
    { strictness: 'strict' }
  );
  assert.equal(universalRes.needsAI, false);
});

test('buildSmallModelPrompt includes taskMentionsSite and Task-First Adaptive guidance', () => {
  const { systemPrompt, userPrompt } = buildSmallModelPrompt(
    {
      url: 'https://playvalorant.com/en-us/',
      hostname: 'playvalorant.com',
      title: 'VALORANT HUD Overview'
    },
    [{ text: 'Analyze Valorant esports HUD design', completed: false }],
    'balanced',
    {
      domainPrior: 'unknown',
      taskRelevance: 0.5,
      distractionSignal: 0,
      mixedSignals: false,
      taskExplicitlyMentionsSite: true,
      matchedTaskTokens: ['valorant']
    }
  );

  assert.match(systemPrompt, /Task-First Adaptive rule:/);
  assert.match(userPrompt, /taskMentionsSite=true/);
});

test('FAST_MODEL_RESPONSE_SCHEMA, compact prompt, and synthesized reason work cleanly in fast mode', () => {
  const { systemPrompt, userPrompt } = buildSmallModelPrompt(
    {
      url: 'https://kodansha.us/series/example/',
      hostname: 'kodansha.us',
      title: 'Example Manga Series',
      headings: ['H1', 'H2', 'H3', 'H4'],
      snippet: 'A'.repeat(280)
    },
    [{ text: 'Study linear algebra', completed: false }],
    'balanced',
    null,
    { fast: true }
  );

  assert.match(systemPrompt, /compact JSON/i);
  assert.doesNotMatch(userPrompt, /H3/);
  const contentLine = userPrompt.split('\n').find((line) => line.startsWith('Content:'));
  assert.ok(contentLine && contentLine.length < 170);

  assert.deepEqual(FAST_MODEL_RESPONSE_SCHEMA.required, [
    'matches_task',
    'relation',
    'verdict',
    'confidence'
  ]);

  const parsed = parseSmallModelOutput(
    '{"matches_task":false,"relation":"entertainment_or_feed","verdict":"block","confidence":0.94}',
    'balanced',
    { hostname: 'kodansha.us' }
  );
  assert.equal(parsed.matchesTask, false);
  assert.equal(parsed.verdict, 'block');
  assert.equal(parsed.relation, 'entertainment_or_feed');
  assert.match(parsed.reason, /kodansha\.us/);
});

test('warmGeminiNanoSession pre-warms fast base session and first classification clones it', async () => {
  let createCalls = 0;
  let cloneCalls = 0;
  let promptCalls = 0;

  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => {
        createCalls += 1;
        return {
          clone: async () => {
            cloneCalls += 1;
            return {
              prompt: async (_p, opts) => {
                promptCalls += 1;
                assert.deepEqual(opts?.responseConstraint, FAST_MODEL_RESPONSE_SCHEMA);
                return JSON.stringify({
                  relation: 'entertainment_or_feed',
                  verdict: 'block',
                  confidence: 0.91
                });
              },
              destroy: () => {}
            };
          },
          destroy: () => {}
        };
      }
    }
  };

  const warmed = await warmGeminiNanoSession('balanced', { fast: true, env: mockEnv });
  assert.equal(warmed, true);
  assert.equal(createCalls, 1);

  const res = await classifyWithGeminiNano(
    { url: 'https://kodansha.us/', hostname: 'kodansha.us', title: 'Kodansha Manga' },
    [{ text: 'Study linear algebra', completed: false }],
    { strictness: 'balanced', fast: true, env: mockEnv }
  );

  assert.equal(res.verdict, 'block');
  assert.equal(createCalls, 1);
  assert.equal(cloneCalls, 1);
  assert.equal(promptCalls, 1);

  resetGeminiNanoSessions(mockEnv);
});

test('host-level consensus cache hits across pages on unknown domains and skips dual-use sites', async () => {
  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () => {
          nanoCalls += 1;
          return JSON.stringify({
            relation: 'entertainment_or_feed',
            verdict: 'block',
            confidence: 0.92
          });
        },
        destroy: () => {}
      })
    }
  };

  const pipeline = createClassifierPipeline({ env: mockEnv });
  const mathTasks = [{ id: 't1', text: 'Study linear algebra', completed: false }];
  const settings = { preferGeminiNano: true, ollamaEnabled: false, strictness: 'balanced' };

  const p1 = await pipeline.classifyPage(
    { url: 'https://kodansha.us/series/a', hostname: 'kodansha.us', title: 'Series A Manga' },
    { tasks: mathTasks, settings, fast: true }
  );
  assert.equal(p1.verdict, 'block');
  assert.equal(p1.cached, false);
  assert.equal(nanoCalls, 1);

  const p2 = await pipeline.classifyPage(
    { url: 'https://kodansha.us/series/b', hostname: 'kodansha.us', title: 'Series B Manga' },
    { tasks: mathTasks, settings, fast: true }
  );
  assert.equal(p2.verdict, 'block');
  assert.equal(p2.cached, true);
  assert.equal(p2.hostCached, true);
  assert.equal(nanoCalls, 1);

  // Task change misses host cache
  const changedTasks = [{ id: 't2', text: 'Research Kodansha localization style', completed: false }];
  const p3 = await pipeline.classifyPage(
    { url: 'https://kodansha.us/series/b', hostname: 'kodansha.us', title: 'Series B Manga' },
    { tasks: changedTasks, settings, fast: true }
  );
  assert.equal(p3.cached, false);
  assert.equal(nanoCalls, 2);

  // Dual-use sites never share host cache across distinct pages
  await pipeline.classifyPage(
    { url: 'https://www.youtube.com/watch?v=vid1', hostname: 'youtube.com', title: 'Video 1 Showcase' },
    { tasks: mathTasks, settings, fast: true }
  );
  await pipeline.classifyPage(
    { url: 'https://www.youtube.com/watch?v=vid2', hostname: 'youtube.com', title: 'Video 2 Showcase' },
    { tasks: mathTasks, settings, fast: true }
  );
  assert.equal(nanoCalls, 4);
});

test('pipeline storage persistence adapter hydrates new pipeline instances and clearCache wipes it', async () => {
  let backingStore = null;
  const storageAdapter = {
    async get() {
      return backingStore;
    },
    async set(data) {
      backingStore = data;
    },
    async remove() {
      backingStore = null;
    }
  };

  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () => {
          nanoCalls += 1;
          return JSON.stringify({
            relation: 'unrelated_topic',
            verdict: 'block',
            confidence: 0.9
          });
        },
        destroy: () => {}
      })
    }
  };

  const page = { url: 'https://unknown-blog.example/post/1', hostname: 'unknown-blog.example', title: 'Hobby Post' };
  const opts = {
    tasks: [{ id: 't1', text: 'Study biology notes', completed: false }],
    settings: { preferGeminiNano: true, ollamaEnabled: false, strictness: 'balanced' },
    fast: true
  };

  const pipelineA = createClassifierPipeline({ env: mockEnv, storage: storageAdapter });
  const rA = await pipelineA.classifyPage(page, opts);
  assert.equal(rA.cached, false);
  assert.equal(nanoCalls, 1);
  assert.ok(backingStore && Array.isArray(backingStore.urls) && backingStore.urls.length === 1);

  const pipelineB = createClassifierPipeline({ env: mockEnv, storage: storageAdapter });
  const rB = await pipelineB.classifyPage(page, opts);
  assert.equal(rB.cached, true);
  assert.equal(nanoCalls, 1);

  pipelineB.clearCache();
  await Promise.resolve();
  assert.equal(backingStore, null);
});

test('Canvas LMS and academic platforms allow cleanly on homework task in both balanced and strict modes', () => {
  const hwTasks = [{ id: 't1', text: 'homework', completed: false }];
  const lmsPages = [
    { url: 'https://canvas.instructure.com/courses/12345/assignments', hostname: 'canvas.instructure.com', title: 'Dashboard' },
    { url: 'https://myschool.instructure.com/', hostname: 'myschool.instructure.com', title: 'Home' },
    { url: 'https://canvas.mit.edu/courses/123', hostname: 'canvas.mit.edu', title: 'Courses' },
    { url: 'https://www.gradescope.com/courses/123', hostname: 'gradescope.com', title: 'Gradescope' }
  ];

  for (const page of lmsPages) {
    const bal = classifyLocally(page, hwTasks, { strictness: 'balanced' });
    assert.equal(bal.verdict, 'allow');
    assert.equal(bal.needsAI, false);

    const strict = classifyLocally(page, hwTasks, { strictness: 'strict' });
    assert.equal(strict.verdict, 'allow');
    assert.equal(strict.needsAI, false);
  }
});

test('prompt includes Benefit-of-the-doubt rule and raw tasks without static expansion', () => {
  const brief = buildTaskBrief([{ text: 'homework', completed: false }]);
  assert.equal(brief, '1. homework');

  const { systemPrompt } = buildSmallModelPrompt(
    { url: 'https://portal.example.org/dashboard', hostname: 'portal.example.org', title: 'Dashboard' },
    [{ text: 'homework', completed: false }]
  );
  assert.match(systemPrompt, /Benefit-of-the-doubt rule:/);
});

test('host-level cache does not lock out entire unknown domain on unrelated_topic blocks', async () => {
  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () => {
          nanoCalls += 1;
          return JSON.stringify({
            relation: 'unrelated_topic',
            verdict: 'block',
            confidence: 0.92
          });
        },
        destroy: () => {}
      })
    }
  };

  const pipeline = createClassifierPipeline({ env: mockEnv });
  const tasks = [{ id: 't1', text: 'homework', completed: false }];
  const settings = { preferGeminiNano: true, ollamaEnabled: false, strictness: 'balanced' };

  const p1 = await pipeline.classifyPage(
    { url: 'https://mixed-site.example/offtopic-news', hostname: 'mixed-site.example', title: 'Sports News' },
    { tasks, settings, fast: true }
  );
  assert.equal(p1.verdict, 'block');
  assert.equal(p1.cached, false);
  assert.equal(nanoCalls, 1);

  const p2 = await pipeline.classifyPage(
    { url: 'https://mixed-site.example/campus-event', hostname: 'mixed-site.example', title: 'Campus Event Notice' },
    { tasks, settings, fast: true }
  );
  assert.equal(p2.cached, false);
  assert.equal(p2.hostCached, undefined);
  assert.equal(nanoCalls, 2);
});

test('search engines allow cleanly as navigation utilities while subdomains retain specific priors', () => {
  const hwTasks = [{ id: 't1', text: 'homework', completed: false }];
  const searchCases = [
    { url: 'https://www.google.com/', hostname: 'google.com', title: 'Google' },
    { url: 'https://www.google.com/search?q=canvas', hostname: 'google.com', title: 'canvas - Google Search' },
    { url: 'https://www.google.com/search?q=valorant', hostname: 'google.com', title: 'valorant - Google Search' },
    { url: 'https://duckduckgo.com/?q=linear+algebra', hostname: 'duckduckgo.com', title: 'linear algebra at DuckDuckGo' }
  ];

  for (const page of searchCases) {
    const res = classifyLocally(page, hwTasks, { strictness: 'strict' });
    assert.equal(res.verdict, 'allow');
    assert.equal(res.category, 'search-engine');
    assert.equal(res.needsAI, false);
  }

  assert.equal(getDomainPrior('docs.google.com'), 'work');
  assert.equal(getDomainPrior('accounts.google.com'), 'auth');
  assert.equal(getDomainPrior('play.google.com'), 'unknown');
});

test('query-driven URLs never populate or hit host-level consensus cache', async () => {
  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () => {
          nanoCalls += 1;
          return JSON.stringify(
            nanoCalls === 1
              ? { relation: 'entertainment_or_feed', verdict: 'block', confidence: 0.94 }
              : { relation: 'directly_supports', verdict: 'allow', confidence: 0.95 }
          );
        },
        destroy: () => {}
      })
    }
  };

  const pipeline = createClassifierPipeline({ env: mockEnv });
  const tasks = [{ id: 't1', text: 'Study calculus', completed: false }];
  const settings = { preferGeminiNano: true, ollamaEnabled: false, strictness: 'balanced' };

  const q1 = await pipeline.classifyPage(
    { url: 'https://unknown-site.example/search?q=valorant', hostname: 'unknown-site.example', title: 'Search: valorant' },
    { tasks, settings, fast: true }
  );
  assert.equal(q1.verdict, 'block');
  assert.equal(nanoCalls, 1);

  const q2 = await pipeline.classifyPage(
    { url: 'https://unknown-site.example/search?q=tangent', hostname: 'unknown-site.example', title: 'Search: tangent' },
    { tasks, settings, fast: true }
  );
  assert.equal(q2.verdict, 'allow');
  assert.equal(q2.cached, false);
  assert.equal(q2.hostCached, undefined);
  assert.equal(nanoCalls, 2);
});

test('buildPageBrief emits Schema.org types and DOM structural cues', () => {
  const brief = buildPageBrief({
    url: 'https://unknown-academy.example/lesson/1',
    hostname: 'unknown-academy.example',
    title: 'Interactive Compiler Lesson',
    schemaTypes: ['Course', 'LearningResource'],
    domCues: ['code', 'editor']
  });

  assert.match(brief, /Schema: Course, LearningResource/);
  assert.match(brief, /Page Structure: code, editor/);
});

test('reconcileDecision enforces unknown-domain block confidence floor while preserving high-confidence and feed blocks', () => {
  const lowConfUnknown = reconcileDecision(
    {
      verdict: 'block',
      confidence: 0.62,
      category: 'off-topic',
      reason: 'Uncertain page.',
      relation: 'unrelated_topic'
    },
    { hostname: 'portal.example.org' },
    [{ text: 'homework', completed: false }],
    'balanced',
    { domainPrior: 'unknown', distractionSignal: 0 }
  );
  assert.equal(lowConfUnknown.verdict, 'allow');
  assert.equal(lowConfUnknown.category, 'uncertain-allow');
  assert.equal(lowConfUnknown.reconciled, true);

  const highConfUnknown = reconcileDecision(
    {
      verdict: 'block',
      confidence: 0.85,
      category: 'off-topic',
      reason: 'Sports blog.',
      relation: 'unrelated_topic'
    },
    { hostname: 'sportsblog.example.org' },
    [{ text: 'homework', completed: false }],
    'balanced',
    { domainPrior: 'unknown', distractionSignal: 0 }
  );
  assert.equal(highConfUnknown.verdict, 'block');
  assert.equal(highConfUnknown.reconciled, false);

  const feedLowConf = reconcileDecision(
    {
      verdict: 'block',
      confidence: 0.62,
      category: 'distraction',
      reason: 'Social feed.',
      relation: 'entertainment_or_feed'
    },
    { hostname: 'feed.example.org' },
    [{ text: 'homework', completed: false }],
    'balanced',
    { domainPrior: 'unknown', distractionSignal: 0 }
  );
  assert.equal(feedLowConf.verdict, 'block');
});

test('generateSessionRubric uses SESSION_RUBRIC_SCHEMA with constraint fallback and returns null when unavailable', async () => {
  const seenOpts = [];
  let destroyed = false;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async (_prompt, opts) => {
          seenOpts.push(opts || null);
          if (opts?.responseConstraint) {
            throw new Error('responseConstraint not supported');
          }
          return JSON.stringify({
            needed_topics: ['renal physiology', 'nephron filtration'],
            allowed_tools: ['pubmed', 'university portal'],
            off_task_distractions: ['gaming streams', 'sports news']
          });
        },
        destroy: () => {
          destroyed = true;
        }
      })
    }
  };

  const rubric = await generateSessionRubric(
    [{ id: '1', text: 'Finish nephrology case study', completed: false }],
    { env: mockEnv }
  );

  assert.equal(seenOpts.length, 2);
  assert.deepEqual(seenOpts[0].responseConstraint, SESSION_RUBRIC_SCHEMA);
  assert.equal(destroyed, true);
  assert.deepEqual(rubric.needed_topics, ['renal physiology', 'nephron filtration']);
  assert.deepEqual(rubric.allowed_tools, ['pubmed', 'university portal']);
  assert.deepEqual(rubric.off_task_distractions, ['gaming streams', 'sports news']);

  const unavail = await generateSessionRubric([{ text: 'Study physics', completed: false }], { env: {} });
  assert.equal(unavail, null);
});

test('buildSmallModelPrompt injects SESSION RUBRIC and pipeline.warmRubric caches and persists across calls', async () => {
  let backingStore = null;
  const storage = {
    async get() {
      return backingStore;
    },
    async set(data) {
      backingStore = data;
    },
    async remove() {
      backingStore = null;
    }
  };

  let rubricCreates = 0;
  let seenPrompts = [];
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async (createOpts) => {
        const sys = createOpts?.initialPrompts?.[0]?.content || '';
        const isRubricSession = sys.includes('classification rubric');
        if (isRubricSession) rubricCreates += 1;
        return {
          prompt: async (userPrompt) => {
            seenPrompts.push(userPrompt);
            if (isRubricSession) {
              return JSON.stringify({
                needed_topics: ['music theory', 'counterpoint'],
                allowed_tools: ['sheet music library', 'ear training app'],
                off_task_distractions: ['short videos', 'entertainment feeds']
              });
            }
            return JSON.stringify({
              matches_task: true,
              relation: 'directly_supports',
              verdict: 'allow',
              confidence: 0.94
            });
          },
          destroy: () => {}
        };
      }
    }
  };

  const tasks = [{ id: 't1', text: 'Practice four-part counterpoint writing', completed: false }];
  const pipeline = createClassifierPipeline({ env: mockEnv, storage });

  const warmed = await pipeline.warmRubric(tasks, { preferGeminiNano: true });
  assert.ok(warmed && warmed.needed_topics.includes('counterpoint'));
  assert.equal(rubricCreates, 1);
  assert.ok(backingStore && Array.isArray(backingStore.rubrics) && backingStore.rubrics.length === 1);

  // Calling warmRubric again hits memory cache without generating again
  await pipeline.warmRubric(tasks, { preferGeminiNano: true });
  assert.equal(rubricCreates, 1);

  // Subsequent classification injects SESSION RUBRIC directly into userPrompt
  const decision = await pipeline.classifyPage(
    { url: 'https://musictheory.example/counterpoint/species-1', hostname: 'musictheory.example', title: 'Species Counterpoint Guide' },
    { tasks, settings: { preferGeminiNano: true, ollamaEnabled: false }, fast: true }
  );
  assert.equal(decision.verdict, 'allow');
  assert.match(seenPrompts[seenPrompts.length - 1], /SESSION RUBRIC:/);
  assert.match(seenPrompts[seenPrompts.length - 1], /counterpoint/);

  // New pipeline sharing storage hydrates rubric and wipes cleanly on clearCache()
  const pipelineB = createClassifierPipeline({ env: mockEnv, storage });
  const warmedB = await pipelineB.warmRubric(tasks, { preferGeminiNano: true });
  assert.deepEqual(warmedB, warmed);
  assert.equal(rubricCreates, 1);

  pipelineB.clearCache();
  await Promise.resolve();
  assert.equal(backingStore, null);
});

test('buildDeciderState and buildDeciderRequest emit 3 typed heads without chat instructions', () => {
  const req = buildDeciderRequest(
    {
      url: 'https://canvas.instructure.com/courses/101/assignments/42',
      hostname: 'canvas.instructure.com',
      title: 'Calculus II - Homework 4'
    },
    [{ text: 'Finish calculus homework', completed: false }],
    {
      rubric: {
        needed_topics: ['calculus derivatives'],
        allowed_tools: ['Canvas LMS'],
        off_task_distractions: ['gaming streams']
      }
    }
  );

  assert.equal(req.model, DECIDER_MODEL_ID);
  assert.equal(req.questions, DECIDER_QUESTIONS);
  assert.equal(req.questions.relation.type, 'choice');
  assert.equal(req.questions.on_task.type, 'noul');
  assert.equal(req.questions.distraction_risk.type, 'score');
  assert.match(req.state, /ACTIVE USER TASKS:/);
  assert.match(req.state, /SESSION RUBRIC:/);
  assert.match(req.state, /WEBPAGE SIGNALS:/);
  assert.equal(/Return JSON now/i.test(req.state), false);
});

test('parseDeciderResponse calibrates verdicts across balanced, strict, and relaxed modes', () => {
  const canvasAllow = parseDeciderResponse(
    {
      answers: {
        relation: {
          choice: 'directly_supports',
          probabilities: {
            directly_supports: 0.72,
            reference_or_tool: 0.25,
            neutral_utility: 0.02,
            unrelated_topic: 0.005,
            entertainment_or_feed: 0.005
          }
        },
        on_task: { noul: 0.98 },
        distraction_risk: { score: 0.02 }
      }
    },
    'balanced',
    { hostname: 'canvas.instructure.com' }
  );
  assert.equal(canvasAllow.verdict, 'allow');
  assert.equal(canvasAllow.relation, 'directly_supports');
  assert.ok(canvasAllow.confidence >= 0.9);

  const ytGamingBlock = parseDeciderResponse(
    {
      answers: {
        relation: {
          choice: 'entertainment_or_feed',
          probabilities: {
            directly_supports: 0.01,
            reference_or_tool: 0.01,
            neutral_utility: 0.02,
            unrelated_topic: 0.04,
            entertainment_or_feed: 0.92
          }
        },
        on_task: { noul: 0.03 },
        distraction_risk: { score: 1.97 }
      }
    },
    'balanced',
    { hostname: 'youtube.com' }
  );
  assert.equal(ytGamingBlock.verdict, 'block');
  assert.equal(ytGamingBlock.relation, 'entertainment_or_feed');

  // Neutral utility allows in balanced/relaxed, blocks in strict
  const neutralPayload = {
    answers: {
      relation: {
        choice: 'neutral_utility',
        probabilities: {
          directly_supports: 0.05,
          reference_or_tool: 0.15,
          neutral_utility: 0.75,
          unrelated_topic: 0.04,
          entertainment_or_feed: 0.01
        }
      },
      on_task: { noul: 0.65 },
      distraction_risk: { score: 0.25 }
    }
  };
  assert.equal(parseDeciderResponse(neutralPayload, 'balanced', { hostname: 'google.com' }).verdict, 'allow');
  assert.equal(parseDeciderResponse(neutralPayload, 'strict', { hostname: 'google.com' }).verdict, 'block');

  // Unknown domain uncertainty floor in balanced mode avoids false positives
  const uncertainUnknown = parseDeciderResponse(
    {
      answers: {
        relation: {
          choice: 'unrelated_topic',
          probabilities: {
            directly_supports: 0.15,
            reference_or_tool: 0.25,
            neutral_utility: 0.10,
            unrelated_topic: 0.45,
            entertainment_or_feed: 0.05
          }
        },
        on_task: { noul: 0.40 },
        distraction_risk: { score: 0.85 }
      }
    },
    'balanced',
    { hostname: 'obscure-lab.org' },
    [],
    { domainPrior: 'unknown', distractionSignal: 0.0 }
  );
  assert.equal(uncertainUnknown.verdict, 'allow');
});

test('pipeline prefers OpenRouter Decider v1.3 when key is set and falls back to Gemini Nano on HTTP 429', async () => {
  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      async availability() {
        return 'available';
      },
      async create() {
        nanoCalls += 1;
        return {
          async prompt() {
            return JSON.stringify({
              page_topic: 'Calculus video lecture',
              matched_task: 'Study calculus',
              relation: 'directly_supports',
              verdict: 'allow',
              confidence: 0.91,
              reason: 'Calculus lecture supports active study task.'
            });
          },
          destroy() {}
        };
      }
    }
  };

  let fetchCalls = 0;
  const okFetch = async (url, init) => {
    fetchCalls += 1;
    assert.equal(url, 'https://openrouter.ai/api/alpha/decisions');
    const body = JSON.parse(init.body);
    assert.equal(body.model, DECIDER_MODEL_ID);
    assert.ok(body.questions.relation && body.questions.on_task && body.questions.distraction_risk);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: 'perplexity/pplx-decider-v1.3-20261112',
          answers: {
            relation: {
              choice: 'entertainment_or_feed',
              probabilities: {
                directly_supports: 0.01,
                reference_or_tool: 0.01,
                neutral_utility: 0.01,
                unrelated_topic: 0.05,
                entertainment_or_feed: 0.92
              }
            },
            on_task: { noul: 0.02 },
            distraction_risk: { score: 1.95 }
          }
        };
      }
    };
  };

  const pipelineOk = createClassifierPipeline({ env: mockEnv, fetchFn: okFetch });
  const deciderDecision = await pipelineOk.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=abc123',
      hostname: 'youtube.com',
      title: 'INSANE Valorant Clutches'
    },
    {
      tasks: [{ text: 'Study calculus', completed: false }],
      settings: {
        openrouterApiKey: 'sk-or-test-key',
        openrouterModel: DECIDER_MODEL_ID,
        preferGeminiNano: true,
        strictness: 'balanced'
      }
    }
  );
  assert.equal(fetchCalls, 1);
  assert.equal(nanoCalls, 0);
  assert.equal(deciderDecision.engine, 'openrouter-decider');
  assert.equal(deciderDecision.verdict, 'block');

  // Fallback to Gemini Nano on HTTP 429
  const rateLimitFetch = async () => ({
    ok: false,
    status: 429,
    async json() {
      return { error: { message: 'Rate limit exceeded' } };
    }
  });
  const pipelineFallback = createClassifierPipeline({ env: mockEnv, fetchFn: rateLimitFetch });
  const fallbackDecision = await pipelineFallback.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=calc1',
      hostname: 'youtube.com',
      title: 'Essence of Derivatives, Chapter 1'
    },
    {
      tasks: [{ text: 'Complete math problem set', completed: false }],
      settings: {
        openrouterApiKey: 'sk-or-test-key',
        openrouterModel: DECIDER_MODEL_ID,
        preferGeminiNano: true,
        strictness: 'balanced'
      }
    }
  );
  assert.equal(nanoCalls, 1);
  assert.equal(fallbackDecision.engine, 'gemini-nano');
  assert.equal(fallbackDecision.verdict, 'allow');

  // Direct client diagnostic on missing key
  let diag = '';
  const missingKey = await classifyWithOpenRouterDecider(
    { url: 'https://youtube.com', hostname: 'youtube.com', title: 'Test' },
    [],
    { apiKey: '', onDiagnostic: (m) => { diag = m; } }
  );
  assert.equal(missingKey, null);
  assert.match(diag, /not configured/i);
});

test('explicit aiProvider strictly isolates OpenRouter and On-device Gemini Nano', async () => {
  let nanoCalls = 0;
  const mockEnv = {
    LanguageModel: {
      async availability() {
        return 'available';
      },
      async create() {
        nanoCalls += 1;
        return {
          async prompt() {
            return JSON.stringify({
              page_topic: 'Calculus explanation',
              matched_task: 'Complete math problem set',
              relation: 'directly_supports',
              verdict: 'allow',
              confidence: 0.9,
              reason: 'Supports math problem set.'
            });
          },
          destroy() {}
        };
      }
    }
  };

  let openRouterCalls = 0;
  const failFetch = async () => {
    openRouterCalls += 1;
    return {
      ok: false,
      status: 429,
      async json() {
        return { error: { message: 'Rate limited' } };
      }
    };
  };

  const p = createClassifierPipeline({ env: mockEnv, fetchFn: failFetch });

  // Explicit aiProvider='openrouter': never falls back to Gemini Nano on HTTP 429
  const orOnly = await p.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=deriv1',
      hostname: 'youtube.com',
      title: 'Essence of Derivatives, Chapter 1'
    },
    {
      tasks: [{ text: 'Complete math problem set', completed: false }],
      settings: {
        aiProvider: 'openrouter',
        openrouterApiKey: 'sk-or-test-key',
        openrouterModel: DECIDER_MODEL_ID,
        preferGeminiNano: true,
        strictness: 'balanced'
      },
      bypassCache: true
    }
  );
  assert.equal(openRouterCalls, 1);
  assert.equal(nanoCalls, 0);
  assert.match(orOnly.aiError || '', /Rate limited/i);

  // Explicit aiProvider='gemini-nano': never calls OpenRouter even when key is present
  const nanoOnly = await p.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=deriv2',
      hostname: 'youtube.com',
      title: 'Essence of Derivatives, Chapter 2'
    },
    {
      tasks: [{ text: 'Complete math problem set', completed: false }],
      settings: {
        aiProvider: 'gemini-nano',
        openrouterApiKey: 'sk-or-test-key',
        openrouterModel: DECIDER_MODEL_ID,
        preferGeminiNano: true,
        strictness: 'balanced'
      },
      bypassCache: true
    }
  );
  assert.equal(openRouterCalls, 1);
  assert.equal(nanoCalls, 1);
  assert.equal(nanoOnly.engine, 'gemini-nano');
  assert.equal(nanoOnly.verdict, 'allow');
});

test('OpenRouter Decider routes through Supabase proxy when useProxy=true and no direct key is set', async () => {
  const seen = [];
  const mockFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: 'perplexity/pplx-decider-v1.3-20261112',
          answers: {
            relation: {
              choice: 'directly_supports',
              probabilities: {
                directly_supports: 0.85,
                reference_or_tool: 0.12,
                neutral_utility: 0.01,
                unrelated_topic: 0.01,
                entertainment_or_feed: 0.01
              }
            },
            on_task: { noul: 0.96 },
            distraction_risk: { score: 0.05 }
          }
        };
      }
    };
  };

  const p = createClassifierPipeline({ fetchFn: mockFetch });
  const proxyRes = await p.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=calc1',
      hostname: 'youtube.com',
      title: 'Essence of Derivatives, Chapter 1'
    },
    {
      tasks: [{ text: 'Complete math problem set', completed: false }],
      settings: {
        aiProvider: 'openrouter',
        openrouterApiKey: '',
        openrouterUseProxy: true,
        openrouterModel: DECIDER_MODEL_ID,
        strictness: 'balanced'
      },
      bypassCache: true
    }
  );

  assert.equal(proxyRes.engine, 'openrouter-decider');
  assert.equal(proxyRes.verdict, 'allow');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://aqezrtdvpiopqmuogsem.supabase.co/functions/v1/decider');
  assert.equal(Boolean(seen[0].headers.apikey), true);
  assert.equal(seen[0].headers.Authorization, undefined);
  assert.equal(seen[0].body.model, undefined);

  // Direct key overrides proxy and sends Authorization header to OpenRouter directly
  await p.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=calc2',
      hostname: 'youtube.com',
      title: 'Essence of Integrals, Chapter 2'
    },
    {
      tasks: [{ text: 'Complete math problem set', completed: false }],
      settings: {
        aiProvider: 'openrouter',
        openrouterApiKey: 'sk-or-direct-test',
        openrouterUseProxy: true,
        openrouterModel: DECIDER_MODEL_ID,
        strictness: 'balanced'
      },
      bypassCache: true
    }
  );

  assert.equal(seen.length, 2);
  assert.equal(seen[1].url, 'https://openrouter.ai/api/alpha/decisions');
  assert.equal(seen[1].headers.Authorization, 'Bearer sk-or-direct-test');
});

test('tokenize preserves Unicode and Vietnamese diacritics without English stemming', () => {
  const tokens = tokenize('Ôn thi giải tích và TypeScript types');
  assert.ok(tokens.includes('ôn'));
  assert.ok(tokens.includes('thi'));
  assert.ok(tokens.includes('giải'));
  assert.ok(tokens.includes('tích'));
  assert.ok(tokens.includes('và'));
  assert.ok(tokens.includes('type'));
  assert.ok(tokens.includes('script'));
});

test('high keyword overlap on dual-use and unknown pages still escalates to Tier 2 AI', () => {
  const ytBait = classifyLocally(
    {
      url: 'https://www.youtube.com/watch?v=bait1',
      hostname: 'youtube.com',
      title: 'Python programming memes compilation'
    },
    [{ text: 'Study Python programming', completed: false }]
  );
  assert.equal(ytBait.verdict, 'allow');
  assert.ok(ytBait.signals.taskRelevance >= 0.60);
  assert.equal(ytBait.needsAI, true);

  const unknownOverlap = classifyLocally(
    {
      url: 'https://random-blog.example/python-programming',
      hostname: 'random-blog.example',
      title: 'Python programming funny jokes'
    },
    [{ text: 'Study Python programming', completed: false }]
  );
  assert.equal(unknownOverlap.verdict, 'allow');
  assert.ok(unknownOverlap.signals.taskRelevance >= 0.60);
  assert.equal(unknownOverlap.needsAI, true);
});

test('classifyWithOpenRouterDecider surfaces string error messages from proxy responses', async () => {
  let diag = '';
  const stringErrFetch = async () => ({
    ok: false,
    status: 429,
    async json() {
      return { error: 'Rate limit exceeded.' };
    }
  });

  const result = await classifyWithOpenRouterDecider(
    { url: 'https://youtube.com/watch?v=test', hostname: 'youtube.com', title: 'Test Video' },
    [{ text: 'Study math', completed: false }],
    {
      useProxy: true,
      fetchFn: stringErrFetch,
      onDiagnostic: (msg) => {
        diag = msg;
      }
    }
  );

  assert.equal(result, null);
  assert.equal(diag, 'Rate limit exceeded.');
});
