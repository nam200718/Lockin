import {
  FAST_MODEL_RESPONSE_SCHEMA,
  SESSION_RUBRIC_SCHEMA,
  SMALL_MODEL_RESPONSE_SCHEMA,
  buildRubricPrompt,
  buildSmallModelPrompt,
  parseSessionRubric,
  parseSmallModelOutput
} from './harness.js';

/**
 * Tier 2: Zero-cloud-bill on-device LLM integrations.
 * 1. Chrome Built-in AI (Gemini Nano via globalThis.LanguageModel or legacy globalThis.ai.languageModel)
 * 2. Optional local Ollama server (http://localhost:11434)
 */

const NANO_IO_OPTIONS = Object.freeze({
  expectedInputs: [{ type: 'text', languages: ['en'] }],
  expectedOutputs: [{ type: 'text', languages: ['en'] }]
});

const nanoBaseSessions = new WeakMap();

function getLanguageModelProvider(env = globalThis) {
  if (env?.LanguageModel && typeof env.LanguageModel.availability === 'function') {
    return { api: 'LanguageModel', provider: env.LanguageModel };
  }
  if (env?.ai?.languageModel) {
    return { api: 'ai.languageModel', provider: env.ai.languageModel };
  }
  return { api: null, provider: null };
}

function getProviderSessionMap(provider) {
  let map = nanoBaseSessions.get(provider);
  if (!map) {
    map = new Map();
    nanoBaseSessions.set(provider, map);
  }
  return map;
}

/**
 * Destroys and clears any cached warm Gemini Nano base sessions.
 */
export function resetGeminiNanoSessions(env = globalThis) {
  const { provider } = getLanguageModelProvider(env);
  if (!provider) return;
  const map = nanoBaseSessions.get(provider);
  if (!map) return;
  for (const session of map.values()) {
    if (session && typeof session.destroy === 'function') {
      try {
        session.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
  map.clear();
}

function getUnavailableNanoMessage(status) {
  if (status === 'downloadable') {
    return 'Gemini Nano is not downloaded yet. Click Download Gemini Nano in Settings.';
  }
  if (status === 'downloading') {
    return 'Gemini Nano is currently downloading.';
  }
  return 'Gemini Nano is unavailable in this Chrome profile or service worker.';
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
      let status;
      try {
        status = await provider.availability(NANO_IO_OPTIONS);
      } catch {
        status = await provider.availability();
      }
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

  const createOptions = {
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
  };

  let session = null;
  try {
    try {
      session = await provider.create({ ...createOptions, ...NANO_IO_OPTIONS });
    } catch (err) {
      if (err?.name === 'NotAllowedError') throw err;
      session = await provider.create(createOptions);
    }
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
export function parseAiVerdictJson(rawText, strictness = 'balanced') {
  return parseSmallModelOutput(rawText, strictness);
}

function buildClassificationPrompt(pageContext, tasks, strictness = 'balanced', tier1Signals = null, options = {}) {
  return buildSmallModelPrompt(pageContext, tasks, strictness, tier1Signals, options);
}

function withTimeout(promise, timeoutMs, label) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timerId));
}

async function createBaseNanoSession(provider, systemPrompt, timeoutMs) {
  const baseOpts = {
    initialPrompts: [{ role: 'system', content: systemPrompt }],
    temperature: 0,
    topK: 1
  };
  try {
    return await withTimeout(
      provider.create({ ...baseOpts, ...NANO_IO_OPTIONS }),
      timeoutMs,
      'Gemini Nano session creation'
    );
  } catch {
    return await withTimeout(
      provider.create(baseOpts),
      timeoutMs,
      'Gemini Nano session creation'
    );
  }
}

export async function warmGeminiNanoSession(strictness = 'balanced', options = {}) {
  const { fast = true, timeoutMs = 10000, env = globalThis } = options;
  try {
    const statusInfo = await checkGeminiNanoStatus(env);
    if (statusInfo.status !== 'available') {
      return false;
    }

    const { provider } = getLanguageModelProvider(env);
    if (!provider || typeof provider.create !== 'function') {
      return false;
    }

    const sessionMap = getProviderSessionMap(provider);
    const sessionKey = `${strictness}::${fast ? 'fast' : 'full'}`;
    if (sessionMap.has(sessionKey)) {
      return true;
    }

    const { systemPrompt } = buildClassificationPrompt({}, [], strictness, null, { fast });
    const created = await createBaseNanoSession(provider, systemPrompt, timeoutMs);
    if (created && typeof created.clone === 'function') {
      sessionMap.set(sessionKey, created);
      return true;
    }

    if (created && typeof created.destroy === 'function') {
      try {
        created.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Synthesizes a compact per-session classification rubric from active tasks
 * using Gemini Nano so any domain/language works without keyword libraries.
 */
export async function generateSessionRubric(tasks, options = {}) {
  const { timeoutMs = 10000, env = globalThis } = options;
  const active = (Array.isArray(tasks) ? tasks : []).filter(
    (t) => t && !t.completed && String(t.title || t.text || '').trim()
  );
  if (active.length === 0) return null;

  const statusInfo = await checkGeminiNanoStatus(env);
  if (statusInfo.status !== 'available') return null;

  const { provider } = getLanguageModelProvider(env);
  if (!provider || typeof provider.create !== 'function') return null;

  const { systemPrompt, userPrompt } = buildRubricPrompt(active);
  let session = null;

  try {
    session = await createBaseNanoSession(provider, systemPrompt, timeoutMs);
    let parsed = null;
    try {
      const constrainedRaw = await withTimeout(
        session.prompt(userPrompt, {
          responseConstraint: SESSION_RUBRIC_SCHEMA,
          omitResponseConstraintInput: true
        }),
        timeoutMs,
        'Gemini Nano rubric'
      );
      parsed = parseSessionRubric(constrainedRaw);
    } catch {
      parsed = null;
    }

    if (!parsed) {
      const fallbackRaw = await withTimeout(
        session.prompt(userPrompt),
        timeoutMs,
        'Gemini Nano rubric'
      );
      parsed = parseSessionRubric(fallbackRaw);
    }

    return parsed;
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
 * Classifies a webpage using Chrome's built-in on-device Gemini Nano (`LanguageModel`).
 * Only executes if status is already 'available' so background service workers never throw gesture errors.
 */
export async function classifyWithGeminiNano(pageContext, tasks, options = {}) {
  const {
    timeoutMs = 10000,
    strictness = 'balanced',
    tier1Signals = null,
    fast = false,
    rubric = null,
    env = globalThis,
    onDiagnostic = null
  } = options;

  const reportDiag = (msg) => {
    if (typeof onDiagnostic === 'function' && msg) {
      onDiagnostic(msg);
    }
  };

  const statusInfo = await checkGeminiNanoStatus(env);
  if (statusInfo.status !== 'available') {
    reportDiag(getUnavailableNanoMessage(statusInfo.status));
    return null;
  }

  const { provider } = getLanguageModelProvider(env);
  if (!provider || typeof provider.create !== 'function') {
    reportDiag('Gemini Nano LanguageModel API is unavailable.');
    return null;
  }

  const { systemPrompt, userPrompt } = buildClassificationPrompt(
    pageContext,
    tasks,
    strictness,
    tier1Signals,
    { fast, rubric }
  );
  const responseSchema = fast ? FAST_MODEL_RESPONSE_SCHEMA : SMALL_MODEL_RESPONSE_SCHEMA;
  const sessionKey = `${strictness}::${fast ? 'fast' : 'full'}`;
  const sessionMap = getProviderSessionMap(provider);
  let requestSession = null;

  try {
    let baseSession = sessionMap.get(sessionKey) || null;
    if (baseSession && typeof baseSession.clone === 'function') {
      try {
        requestSession = await withTimeout(
          baseSession.clone(),
          timeoutMs,
          'Gemini Nano session clone'
        );
      } catch {
        sessionMap.delete(sessionKey);
        if (typeof baseSession.destroy === 'function') {
          try {
            baseSession.destroy();
          } catch {
            // Ignore cleanup errors
          }
        }
        baseSession = null;
      }
    }

    if (!requestSession) {
      const created = await createBaseNanoSession(provider, systemPrompt, timeoutMs);
      if (created && typeof created.clone === 'function') {
        sessionMap.set(sessionKey, created);
        try {
          requestSession = await withTimeout(
            created.clone(),
            timeoutMs,
            'Gemini Nano session clone'
          );
        } catch (cloneErr) {
          sessionMap.delete(sessionKey);
          requestSession = created;
          if (!requestSession) throw cloneErr;
        }
      } else {
        requestSession = created;
      }
    }

    let parsed = null;
    try {
      const constrainedRaw = await withTimeout(
        requestSession.prompt(userPrompt, {
          responseConstraint: responseSchema,
          omitResponseConstraintInput: true
        }),
        timeoutMs,
        'Gemini Nano inference'
      );
      parsed = parseSmallModelOutput(constrainedRaw, strictness, pageContext);
    } catch {
      parsed = null;
    }

    if (!parsed) {
      const fallbackRaw = await withTimeout(
        requestSession.prompt(userPrompt),
        timeoutMs,
        'Gemini Nano inference'
      );
      parsed = parseSmallModelOutput(fallbackRaw, strictness, pageContext);
    }

    if (!parsed) {
      reportDiag('Gemini Nano returned an unparseable response.');
      return null;
    }

    return {
      ...parsed,
      engine: 'gemini-nano'
    };
  } catch (err) {
    reportDiag(err?.message || 'Gemini Nano inference failed.');
    return null;
  } finally {
    if (requestSession && typeof requestSession.destroy === 'function') {
      try {
        requestSession.destroy();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

/**
 * Verifies real Gemini Nano inference end-to-end inside the current context.
 */
export async function testGeminiNanoInference(env = globalThis) {
  const statusInfo = await checkGeminiNanoStatus(env);
  if (statusInfo.status !== 'available') {
    return {
      ok: false,
      status: statusInfo.status,
      api: statusInfo.api,
      error: getUnavailableNanoMessage(statusInfo.status)
    };
  }

  const startedAt = Date.now();
  let diag = null;
  const res = await classifyWithGeminiNano(
    {
      url: 'https://example.org/calculus-derivatives',
      hostname: 'example.org',
      title: 'Calculus Derivatives Review'
    },
    [{ text: 'Study calculus', completed: false }],
    {
      strictness: 'balanced',
      env,
      onDiagnostic: (msg) => {
        diag = msg;
      }
    }
  );

  return {
    ok: Boolean(res),
    status: statusInfo.status,
    api: statusInfo.api,
    latencyMs: Date.now() - startedAt,
    verdict: res?.verdict || null,
    relation: res?.relation || null,
    error: diag || (res ? null : 'Gemini Nano returned no verdict.')
  };
}

/**
 * Verifies local Ollama reachability and whether the configured model is pulled.
 */
export async function checkOllamaStatus(
  endpoint = 'http://localhost:11434',
  model = 'llama3.2:1b',
  fetchFn = globalThis.fetch,
  options = {}
) {
  if (typeof fetchFn !== 'function') {
    return { reachable: false, hasModel: false, error: 'Fetch API unavailable' };
  }

  const base = String(endpoint || 'http://localhost:11434').replace(/\/+$/, '');
  const cleanModel = String(model || '').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);

  try {
    const res = await fetchFn(`${base}/api/tags`, { signal: controller.signal });
    if (!res.ok) {
      return { reachable: false, hasModel: false, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name) : [];
    const hasModel =
      Boolean(cleanModel) &&
      (models.includes(cleanModel) ||
        (!cleanModel.includes(':') && models.includes(`${cleanModel}:latest`)));

    if (!options?.probeInference || !hasModel) {
      return { reachable: true, hasModel, models };
    }

    const probeController = new AbortController();
    const probeTimer = setTimeout(() => probeController.abort(), 8000);
    try {
      const postRes = await fetchFn(`${base}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: probeController.signal,
        body: JSON.stringify({
          model: cleanModel,
          prompt: 'Reply with {"ok":true}',
          format: 'json',
          stream: false,
          options: {
            num_predict: 12,
            temperature: 0
          }
        })
      });

      if (postRes.status === 403) {
        return {
          reachable: true,
          hasModel: true,
          generateOk: false,
          corsBlocked: true,
          models,
          error:
            'HTTP 403: Ollama rejected Chrome extension origin. Set OLLAMA_ORIGINS=chrome-extension://* (or *) and restart Ollama.'
        };
      }
      if (postRes.status === 404) {
        return {
          reachable: true,
          hasModel: false,
          generateOk: false,
          models,
          error: 'HTTP 404: Model tag not found in Ollama.'
        };
      }
      if (!postRes.ok) {
        return {
          reachable: true,
          hasModel: true,
          generateOk: false,
          models,
          error: `HTTP ${postRes.status} from /api/generate`
        };
      }

      return { reachable: true, hasModel: true, generateOk: true, models };
    } catch (probeErr) {
      return {
        reachable: true,
        hasModel: true,
        generateOk: false,
        models,
        error:
          probeErr?.name === 'AbortError'
            ? 'Ollama inference probe timed out'
            : probeErr?.message || 'Inference probe failed'
      };
    } finally {
      clearTimeout(probeTimer);
    }
  } catch (err) {
    return { reachable: false, hasModel: false, error: err?.message || 'Connection refused' };
  } finally {
    clearTimeout(timer);
  }
}

function extractOllamaText(data) {
  return String(data?.response || data?.message?.content || data?.thinking || '').trim();
}

/**
 * Classifies a webpage using a local Ollama server ($0 cloud bill).
 */
export async function classifyWithOllama(pageContext, tasks, options = {}) {
  const {
    endpoint = 'http://localhost:11434',
    model = 'llama3.2:1b',
    strictness = 'balanced',
    tier1Signals = null,
    timeoutMs = 12000,
    fetchFn = globalThis.fetch,
    onDiagnostic = null
  } = options;

  if (typeof fetchFn !== 'function') return null;

  const reportDiag = (msg) => {
    if (typeof onDiagnostic === 'function' && msg) {
      onDiagnostic(msg);
    }
  };

  const base = String(endpoint || 'http://localhost:11434').replace(/\/+$/, '');
  const { systemPrompt, userPrompt } = buildClassificationPrompt(pageContext, tasks, strictness, tier1Signals);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const sendGenerate = async (legacyMode = false) => {
    const payload = legacyMode
      ? {
          model,
          system: systemPrompt,
          prompt: userPrompt,
          format: 'json',
          stream: false,
          options: {
            temperature: 0,
            top_p: 1,
            num_ctx: 2048,
            num_predict: 160
          }
        }
      : {
          model,
          system: systemPrompt,
          prompt: userPrompt,
          format: SMALL_MODEL_RESPONSE_SCHEMA,
          think: false,
          keep_alive: '10m',
          stream: false,
          options: {
            temperature: 0,
            top_p: 1,
            num_ctx: 2048,
            num_predict: 160
          }
        };

    return fetchFn(`${base}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify(payload)
    });
  };

  try {
    let res = await sendGenerate(false);
    if (res && res.status === 403) {
      reportDiag(
        'Ollama blocked Chrome extension origin (HTTP 403). Set OLLAMA_ORIGINS=chrome-extension://* and restart Ollama.'
      );
      return null;
    }
    if (res && res.status === 404) {
      reportDiag(`Ollama model "${model}" not found (HTTP 404). Check exact model tag.`);
      return null;
    }

    let parsed = null;
    let triedLegacy = false;

    if (res && (res.status === 400 || res.status === 422 || res.status === 500)) {
      triedLegacy = true;
      res = await sendGenerate(true);
    }

    if (res && res.ok) {
      const data = await res.json();
      parsed = parseSmallModelOutput(extractOllamaText(data), strictness);
      if (!parsed && !triedLegacy) {
        triedLegacy = true;
        res = await sendGenerate(true);
        if (res && res.ok) {
          const retryData = await res.json();
          parsed = parseSmallModelOutput(extractOllamaText(retryData), strictness);
        }
      }
    }

    if (!res || !res.ok) {
      if (res?.status === 403) {
        reportDiag(
          'Ollama blocked Chrome extension origin (HTTP 403). Set OLLAMA_ORIGINS=chrome-extension://* and restart Ollama.'
        );
      } else if (res?.status === 404) {
        reportDiag(`Ollama model "${model}" not found (HTTP 404). Check exact model tag.`);
      } else {
        reportDiag(`Ollama HTTP ${res ? res.status : 'error'} from /api/generate.`);
      }
      return null;
    }

    if (!parsed) {
      reportDiag(`Ollama model "${model}" returned an unparseable response.`);
      return null;
    }

    return {
      ...parsed,
      engine: 'local-ollama',
      model
    };
  } catch (err) {
    reportDiag(
      err?.name === 'AbortError'
        ? `Ollama request timed out after ${timeoutMs}ms.`
        : err?.message || 'Ollama network request failed.'
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
