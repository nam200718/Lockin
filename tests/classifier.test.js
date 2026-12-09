import test from 'node:test';
import assert from 'node:assert/strict';
import { createClassifierPipeline } from '../src/classifier/pipeline.js';
import { parseAiVerdictJson } from '../src/classifier/local-ai.js';

const codingTasks = [
  { id: 't1', text: 'Build React OAuth login flow and fix TypeScript types', completed: false },
  { id: 't2', text: 'Debug PostgreSQL query performance', completed: false }
];

test('Tier 0 allows system URLs, localhost, SSO auth, and custom allowlist; blocks custom blocklist', async () => {
  const pipeline = createClassifierPipeline();

  const chromeUrl = await pipeline.classifyPage({ url: 'chrome://extensions' }, { tasks: codingTasks });
  assert.equal(chromeUrl.verdict, 'allow');
  assert.equal(chromeUrl.engine, 'rule-guard');

  const localUrl = await pipeline.classifyPage({ url: 'http://localhost:3000/dashboard' }, { tasks: codingTasks });
  assert.equal(localUrl.verdict, 'allow');

  const customAllow = await pipeline.classifyPage(
    { url: 'https://twitch.tv/my-company-stream', title: 'Internal Demo' },
    {
      tasks: codingTasks,
      settings: { alwaysAllowDomains: ['twitch.tv'] }
    }
  );
  assert.equal(customAllow.verdict, 'allow');
  assert.equal(customAllow.engine, 'user-rule');

  const customBlock = await pipeline.classifyPage(
    { url: 'https://github.com/trending', title: 'Trending' },
    {
      tasks: codingTasks,
      settings: { alwaysBlockDomains: ['github.com'] }
    }
  );
  assert.equal(customBlock.verdict, 'block');
  assert.equal(customBlock.engine, 'user-rule');

  const sessionOverride = await pipeline.classifyPage(
    { url: 'https://instagram.com/brand-assets', title: 'Instagram' },
    {
      tasks: codingTasks,
      sessionAllowedDomains: ['instagram.com']
    }
  );
  assert.equal(sessionOverride.verdict, 'allow');
  assert.equal(sessionOverride.category, 'session-override');
});

test('Tier 1 allows clear work sites and blocks clear distraction sites', async () => {
  const pipeline = createClassifierPipeline();

  const mdn = await pipeline.classifyPage(
    { url: 'https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API', title: 'Fetch API - MDN' },
    { tasks: codingTasks }
  );
  assert.equal(mdn.verdict, 'allow');

  const tiktok = await pipeline.classifyPage(
    { url: 'https://www.tiktok.com/@creator/video/123', title: 'Funny dance compilation' },
    { tasks: codingTasks }
  );
  assert.equal(tiktok.verdict, 'block');
});

test('Tier 1 distinguishes work vs distraction on dual-use sites (YouTube, Reddit)', async () => {
  const pipeline = createClassifierPipeline();

  const ytWork = await pipeline.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=react123',
      title: 'React OAuth 2.0 & TypeScript Authentication Tutorial',
      description: 'Step by step guide to securing React apps'
    },
    { tasks: codingTasks }
  );
  assert.equal(ytWork.verdict, 'allow');

  const ytShorts = await pipeline.classifyPage(
    {
      url: 'https://www.youtube.com/shorts/xyz999',
      title: 'Hilarious cat fail prank #shorts'
    },
    { tasks: codingTasks }
  );
  assert.equal(ytShorts.verdict, 'block');

  const redditWork = await pipeline.classifyPage(
    {
      url: 'https://www.reddit.com/r/typescript/comments/abc/fixing_oauth_token_types/',
      title: 'Fixing OAuth token types in React TypeScript'
    },
    { tasks: codingTasks }
  );
  assert.equal(redditWork.verdict, 'allow');

  const redditMemes = await pipeline.classifyPage(
    {
      url: 'https://www.reddit.com/r/memes/comments/xyz/funny_monday/',
      title: 'Top memes of the week'
    },
    { tasks: codingTasks }
  );
  assert.equal(redditMemes.verdict, 'block');
});

test('Tier 1 does not blindly block a site explicitly named in the user task', async () => {
  const pipeline = createClassifierPipeline();
  const marketingTasks = [
    { id: 'm1', text: 'Audit Instagram ad copy for Q3 launch', completed: false }
  ];

  const ig = await pipeline.classifyPage(
    { url: 'https://www.instagram.com/p/ad-preview/', title: 'Instagram Ad Preview' },
    { tasks: marketingTasks }
  );
  assert.equal(ig.verdict, 'allow');
});

test('Tier 2 invokes Chrome Built-in Gemini Nano when available and handles cleanup + fallback', async () => {
  let destroyed = false;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'available',
      create: async () => ({
        prompt: async () => '```json\n{"verdict":"block","confidence":0.91,"category":"entertainment","reason":"Gaming stream unrelated to PostgreSQL or React."}\n```',
        destroy: () => {
          destroyed = true;
        }
      })
    }
  };

  const pipeline = createClassifierPipeline({ env: mockEnv });
  const result = await pipeline.classifyPage(
    {
      url: 'https://www.youtube.com/watch?v=stream99',
      title: 'Late Night Variety Stream VOD'
    },
    {
      tasks: codingTasks,
      settings: { preferGeminiNano: true }
    }
  );

  assert.equal(result.verdict, 'block');
  assert.equal(result.engine, 'gemini-nano');
  assert.equal(destroyed, true);
});

test('Tier 2 does not call LanguageModel.create when status is downloadable (preserves user gesture rule)', async () => {
  let createCalled = false;
  const mockEnv = {
    LanguageModel: {
      availability: async () => 'downloadable',
      create: async () => {
        createCalled = true;
        throw new Error('Should not be called in background');
      }
    }
  };

  const pipeline = createClassifierPipeline({ env: mockEnv });
  const result = await pipeline.classifyPage(
    {
      url: 'https://medium.com/some-random-story',
      title: 'Why I moved to a cabin in the woods'
    },
    {
      tasks: codingTasks,
      settings: { preferGeminiNano: true, ollamaEnabled: false }
    }
  );

  assert.equal(createCalled, false);
  assert.equal(result.engine, 'local-heuristic');
});

test('Tier 2 falls back to local Ollama when enabled and gracefully falls back on network error', async () => {
  const mockFetchOk = async () => ({
    ok: true,
    json: async () => ({
      response: '{"verdict":"allow","confidence":0.87,"category":"research","reason":"PostgreSQL indexing article matches task."}'
    })
  });

  const pipelineOk = createClassifierPipeline({
    env: {},
    fetchFn: mockFetchOk
  });

  const resOk = await pipelineOk.classifyPage(
    {
      url: 'https://substack.com/p/weekend-notes-and-systems',
      title: 'Weekend Notes on Systems and Craft'
    },
    {
      tasks: codingTasks,
      settings: { preferGeminiNano: true, ollamaEnabled: true }
    }
  );

  assert.equal(resOk.verdict, 'allow');
  assert.equal(resOk.engine, 'local-ollama');

  const mockFetchFail = async () => {
    throw new Error('ECONNREFUSED');
  };
  const pipelineFail = createClassifierPipeline({
    env: {},
    fetchFn: mockFetchFail
  });

  const resFail = await pipelineFail.classifyPage(
    {
      url: 'https://substack.com/p/weekend-notes-and-systems',
      title: 'Weekend Notes on Systems and Craft'
    },
    {
      tasks: codingTasks,
      settings: { preferGeminiNano: true, ollamaEnabled: true }
    }
  );

  assert.equal(resFail.engine, 'local-heuristic');
});

test('parseAiVerdictJson rejects malformed outputs safely', () => {
  assert.equal(parseAiVerdictJson('not json at all'), null);
  assert.equal(parseAiVerdictJson('{"verdict":"maybe"}'), null);
  const valid = parseAiVerdictJson('{"verdict":"BLOCK","confidence":1.5,"reason":"Off task"}');
  assert.equal(valid.verdict, 'block');
  assert.equal(valid.confidence, 0.99);
});
