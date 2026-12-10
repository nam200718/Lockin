import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SMALL_MODEL_RESPONSE_SCHEMA,
  buildTaskBrief,
  buildPageBrief,
  buildSmallModelPrompt,
  parseSmallModelOutput,
  reconcileDecision
} from '../src/classifier/harness.js';
import { classifyLocally } from '../src/classifier/local-scorer.js';
import {
  checkOllamaStatus,
  classifyWithGeminiNano,
  classifyWithOllama,
  resetGeminiNanoSessions,
  testGeminiNanoInference
} from '../src/classifier/local-ai.js';
import { createClassifierPipeline } from '../src/classifier/pipeline.js';

test('buildTaskBrief expands terse task abbreviations and ignores completed tasks', () => {
  const brief = buildTaskBrief([
    { text: 'Review calc hw and db migration', completed: false },
    { title: 'Done ts refactor', completed: true },
    { title: 'Fix k8s auth bug', completed: false }
  ]);

  assert.match(brief, /calculus/i);
  assert.match(brief, /database/i);
  assert.match(brief, /kubernetes/i);
  assert.match(brief, /authentication/i);
  assert.doesNotMatch(brief, /Done ts refactor/);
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
  assert.match(brief, /Heuristic Signals: .*mixedSignals=true/);
  assert.match(brief, /matchedTokens=postgres,index/);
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

test('local scorer + pipeline route mixedSignals pages to tev0.8b and apply reconciliation', async () => {
  const tasks = [{ id: 't1', text: 'Finish db backend refactor', completed: false }];

  // Abbreviation expansion allows Tier 1 to match "db" -> "database", "sql", "postgres"
  const abbrCheck = classifyLocally(
    {
      url: 'https://medium.com/@eng/postgres-indexing-guide',
      hostname: 'medium.com',
      title: 'Postgres SQL Database Indexing Guide'
    },
    tasks
  );
  assert.equal(abbrCheck.verdict, 'allow');
  assert.ok(abbrCheck.signals.matchedTaskTokens.length > 0);

  // Mixed-signal YouTube coding prank routes to Tier 2 and reconciles contradictory output
  const mixedPage = {
    url: 'https://www.youtube.com/watch?v=prank99',
    hostname: 'www.youtube.com',
    title: 'Database SQL Server Prank Funny Gameplay Highlights'
  };
  const tier1 = classifyLocally(mixedPage, tasks);
  assert.equal(tier1.signals.mixedSignals, true);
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
            reason: 'Title mentions database keywords.'
          })
        })
      };
    }
  });

  const decision = await pipeline.classifyPage(mixedPage, {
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

test('classifyLocally flags playvalorant.com via compound hostname and avoids false work-inferred with gaming console/guide snippet', () => {
  const tasks = [{ id: 't1', text: 'Study calculus', completed: false }];

  const emptyTitleDecision = classifyLocally(
    {
      url: 'https://playvalorant.com/en-us/',
      hostname: 'playvalorant.com',
      title: ''
    },
    tasks
  );
  assert.ok(emptyTitleDecision.signals.distractionSignal >= 0.22);
  assert.equal(emptyTitleDecision.needsAI, true);
  assert.equal(emptyTitleDecision.verdict, 'block');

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
  assert.equal(snippetDecision.verdict, 'block');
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

test('buildPageBrief omits distraction=0.00 and outputs taskOverlap=none when signals are zero', () => {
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

  assert.match(brief, /taskOverlap=none/);
  assert.doesNotMatch(brief, /distraction=0\.00/);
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

test('task-adaptive scoring allows task-declared sites without distraction penalty while blocking under unrelated tasks', () => {
  const page = {
    url: 'https://playvalorant.com/en-us/',
    hostname: 'playvalorant.com',
    title: 'VALORANT Overview'
  };

  const unrelatedDecision = classifyLocally(page, [
    { text: 'Solve calculus problem set', completed: false }
  ]);
  assert.equal(unrelatedDecision.verdict, 'block');

  const taskDeclaredDecision = classifyLocally(page, [
    { text: 'Analyze Valorant esports HUD design', completed: false }
  ]);
  assert.equal(taskDeclaredDecision.verdict, 'allow');
  assert.equal(taskDeclaredDecision.signals.distractionSignal, 0);
  assert.equal(taskDeclaredDecision.needsAI, true);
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
