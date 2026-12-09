/**
 * Tier 2: Zero-cloud-bill on-device LLM integrations.
 * 1. Chrome Built-in AI (Gemini Nano via globalThis.LanguageModel or legacy globalThis.ai.languageModel)
 * 2. Optional local Ollama server (http://localhost:11434)
 */

function getLanguageModelProvider(env = globalThis) {
  if (env?.LanguageModel && typeof env.LanguageModel.availability === 'function') {
    return { api: 'LanguageModel', provider: env.LanguageModel };
  }
  if (env?.ai?.languageModel) {
    return { api: 'ai.languageModel', provider: env.ai.languageModel };
  }
  return { api: null, provider: null };
}

/**
 * Checks Chrome Built-in AI (Gemini Nano) availability without triggering a download.
 * @param {object} [env=globalThis]
 * @returns {Promise<{ supported: boolean, status: string, api: string|null }>}
 */
export async function checkGeminiNanoStatus(env = globalThis) {
  const { api, provider } = getLanguageModelProvider(env);
  if (!provider) {
    return { supported: false, status: 'unavailable', api: null };
  }

  try {
    if (typeof provider.availability === 'function') {
      const status = await provider.availability();
      return {
        supported: status !== 'unavailable' && status !== 'no',
        status: normalizeAvailabilityString(status),
        api
      };
    }

    if (typeof provider.capabilities === 'function') {
      const caps = await provider.capabilities();
      const raw = caps?.available || 'unavailable';
      return {
        supported: raw !== 'no' && raw !== 'unavailable',
        status: normalizeAvailabilityString(raw),
        api
      };
    }

    return { supported: false, status: 'unavailable', api };
  } catch {
    return { supported: false, status: 'unavailable', api };
  }
}

function normalizeAvailabilityString(raw) {
  if (raw === 'readily' || raw === 'available') return 'available';
  if (raw === 'after-download' || raw === 'downloadable') return 'downloadable';
  if (raw === 'downloading') return 'downloading';
  return 'unavailable';
}

/**
 * Must ONLY be called inside a user gesture (e.g., popup/options button click)
 * when availability is 'downloadable'. Triggers model download and reports progress.
 * @param {(progress: number) => void} [onProgress]
 * @param {object} [env=globalThis]
 */
export async function downloadGeminiNano(onProgress, env = globalThis) {
  const { provider } = getLanguageModelProvider(env);
  if (!provider || typeof provider.create !== 'function') {
    throw new Error('Chrome Built-in AI (LanguageModel API) is not supported in this browser.');
  }

  let session = null;
  try {
    session = await provider.create({
      initialPrompts: [
        { role: 'system', content: 'You classify websites as work or distraction.' }
      ],
      monitor(m) {
        if (typeof onProgress === 'function' && m && typeof m.addEventListener === 'function') {
          m.addEventListener('downloadprogress', (e) => {
            const ratio = e.total > 0 ? e.loaded / e.total : e.loaded || 0;
            onProgress(Math.max(0, Math.min(1, ratio)));
          });
        }
      }
    });
    return { ok: true };
  } finally {
    if (session && typeof session.destroy === 'function') {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Parses LLM JSON response defensively (strips markdown fences, validates fields).
 * @param {string} rawText
 */
export function parseAiVerdictJson(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;

  let cleaned = rawText.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  const startIdx = cleaned.indexOf('{');
  const endIdx = cleaned.lastIndexOf('}');
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return null;
  }

  try {
    const parsed = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
    const verdict = String(parsed.verdict || '').toLowerCase().trim();
    if (verdict !== 'allow' && verdict !== 'block') {
      return null;
    }

    const rawConf = Number(parsed.confidence);
    const confidence = Number.isFinite(rawConf)
      ? Math.max(0.1, Math.min(0.99, rawConf))
      : 0.78;

    const reason = String(parsed.reason || '').trim() ||
      (verdict === 'allow' ? 'Relevant to your active focus tasks.' : 'Likely off-task distraction.');

    return {
      verdict,
      confidence: Number(confidence.toFixed(2)),
      reason: reason.slice(0, 220),
      category: String(parsed.category || (verdict === 'allow' ? 'work-ai' : 'distraction-ai')).slice(0, 40)
    };
  } catch {
    return null;
  }
}

function buildClassificationPrompt(pageContext, tasks, strictness = 'balanced') {
  const activeTasks = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.completed && t.text)
    .map((t, i) => `${i + 1}. ${String(t.text).trim()}`)
    .slice(0, 8);

  const taskBlock = activeTasks.length > 0 ? activeTasks.join('\n') : '(No active tasks specified)';
  const headings = Array.isArray(pageContext?.headings)
    ? pageContext.headings.slice(0, 5).join(' | ')
    : '';

  const systemPrompt = [
    'You are Lockin, a strict but fair focus-session website classifier.',
    'Decide whether the current webpage helps the user complete their declared tasks ("allow") or is an off-task distraction ("block").',
    `Strictness mode: ${strictness}.`,
    'Rules:',
    '- Allow tutorials, documentation, research, or tools directly useful for the tasks, even on YouTube/Reddit/X.',
    '- Block entertainment, memes, unrelated videos, social scrolling, shopping, and gaming.',
    '- Respond ONLY with valid JSON: {"verdict":"allow"|"block","confidence":0.0-1.0,"category":"short-label","reason":"one concise sentence"}.'
  ].join('\n');

  const userPrompt = [
    'Active Focus Tasks:',
    taskBlock,
    '',
    'Webpage Context:',
    `URL: ${String(pageContext?.url || '').slice(0, 240)}`,
    `Hostname: ${String(pageContext?.hostname || '')}`,
    `Title: ${String(pageContext?.title || '').slice(0, 180)}`,
    pageContext?.description ? `Description: ${String(pageContext.description).slice(0, 220)}` : '',
    headings ? `Headings: ${headings.slice(0, 220)}` : '',
    pageContext?.snippet ? `Snippet: ${String(pageContext.snippet).slice(0, 300)}` : ''
  ].filter(Boolean).join('\n');

  return { systemPrompt, userPrompt };
}

function withTimeout(promise, timeoutMs, label) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
}

/**
 * Classifies a webpage using Chrome's built-in on-device Gemini Nano (`LanguageModel`).
 * Only executes if status is already 'available' so background service workers never throw gesture errors.
 */
export async function classifyWithGeminiNano(pageContext, tasks, options = {}) {
  const { timeoutMs = 4000, strictness = 'balanced', env = globalThis } = options;
  const statusInfo = await checkGeminiNanoStatus(env);
  if (statusInfo.status !== 'available') {
    return null;
  }

  const { provider } = getLanguageModelProvider(env);
  if (!provider || typeof provider.create !== 'function') {
    return null;
  }

  const { systemPrompt, userPrompt } = buildClassificationPrompt(pageContext, tasks, strictness);
  let session = null;

  try {
    session = await withTimeout(
      provider.create({
        initialPrompts: [{ role: 'system', content: systemPrompt }],
        temperature: 0.1,
        topK: 3
      }),
      timeoutMs,
      'Gemini Nano session creation'
    );

    const rawOutput = await withTimeout(
      session.prompt(userPrompt),
      timeoutMs,
      'Gemini Nano inference'
    );

    const parsed = parseAiVerdictJson(rawOutput);
    if (!parsed) return null;

    return {
      ...parsed,
      engine: 'gemini-nano'
    };
  } catch {
    return null;
  } finally {
    if (session && typeof session.destroy === 'function') {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Verifies local Ollama reachability and whether the configured model is pulled.
 */
export async function checkOllamaStatus(endpoint = 'http://localhost:11434', model = 'llama3.2:1b', fetchFn = globalThis.fetch) {
  if (typeof fetchFn !== 'function') {
    return { reachable: false, hasModel: false, error: 'Fetch API unavailable' };
  }

  const base = String(endpoint || 'http://localhost:11434').replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);

  try {
    const res = await fetchFn(`${base}/api/tags`, { signal: controller.signal });
    if (!res.ok) {
      return { reachable: false, hasModel: false, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name) : [];
    const targetPrefix = String(model || '').split(':')[0];
    const hasModel = models.some((name) => name === model || (targetPrefix && name.startsWith(targetPrefix)));
    return { reachable: true, hasModel, models };
  } catch (err) {
    return { reachable: false, hasModel: false, error: err?.message || 'Connection refused' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Classifies a webpage using a local Ollama server ($0 cloud bill).
 */
export async function classifyWithOllama(pageContext, tasks, options = {}) {
  const {
    endpoint = 'http://localhost:11434',
    model = 'llama3.2:1b',
    strictness = 'balanced',
    timeoutMs = 4000,
    fetchFn = globalThis.fetch
  } = options;

  if (typeof fetchFn !== 'function') return null;

  const base = String(endpoint || 'http://localhost:11434').replace(/\/+$/, '');
  const { systemPrompt, userPrompt } = buildClassificationPrompt(pageContext, tasks, strictness);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(`${base}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        system: systemPrompt,
        prompt: userPrompt,
        format: 'json',
        stream: false,
        options: {
          temperature: 0.1,
          num_predict: 120
        }
      })
    });

    if (!res.ok) return null;
    const data = await res.json();
    const parsed = parseAiVerdictJson(data?.response || '');
    if (!parsed) return null;

    return {
      ...parsed,
      engine: 'local-ollama'
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
