import { DEFAULT_SETTINGS } from '../core/constants.js';
import {
  getDomainPrior,
  isSystemOrInternalUrl,
  matchesDomainList,
  normalizeHostname
} from './domain-rules.js';
import { classifyLocally } from './local-scorer.js';
import {
  classifyWithGeminiNano,
  classifyWithOllama,
  generateSessionRubric
} from './local-ai.js';
import { classifyWithOpenRouterDecider } from './openrouter-decider.js';
import { reconcileDecision } from './harness.js';

function hasMeaningfulPageTitle(title, hostname, url) {
  const cleanTitle = String(title || '').trim().toLowerCase();
  if (!cleanTitle || cleanTitle.length < 3) return false;

  const normalizedTitle = cleanTitle.replace(/^https?:\/\//, '').replace(/^www\./, '');
  const trimmedTitle = normalizedTitle.replace(/\/+$/, '');
  const cleanHost = String(hostname || '').trim().toLowerCase().replace(/^www\./, '');
  const normalizedUrl = String(url || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '');
  const trimmedUrl = normalizedUrl.replace(/\/+$/, '');

  if (cleanHost && (trimmedTitle === cleanHost || normalizedTitle.startsWith(`${cleanHost}/`))) {
    return false;
  }
  if (trimmedUrl && (trimmedTitle === trimmedUrl || normalizedTitle.startsWith(normalizedUrl))) {
    return false;
  }

  return true;
}

function hashTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 'none';
  return tasks
    .filter((t) => t && !t.completed && (t.text || t.title))
    .map((t) => String(t.text || t.title).trim().toLowerCase())
    .sort()
    .join('|');
}

function buildCacheKey(pageContext, tasks, settings) {
  const hostname = pageContext.hostname || '';
  let pathBucket = '/';
  try {
    const parsed = new URL(pageContext.url);
    pathBucket = `${parsed.pathname}${parsed.search.slice(0, 60)}`;
  } catch {
    pathBucket = '';
  }
  const titleKey = String(pageContext.title || '').trim().toLowerCase().slice(0, 80);
  const strictness = settings?.strictness || 'balanced';
  return `${hostname}::${pathBucket}::${titleKey}::${strictness}::${hashTasks(tasks)}`;
}

function buildUrlBlockCacheKey(pageContext, tasks, settings) {
  const hostname = pageContext.hostname || '';
  let pathBucket = '/';
  try {
    const parsed = new URL(pageContext.url);
    pathBucket = `${parsed.pathname}${parsed.search.slice(0, 60)}`;
  } catch {
    pathBucket = '';
  }
  const strictness = settings?.strictness || 'balanced';
  return `${hostname}::${pathBucket}::${strictness}::${hashTasks(tasks)}`;
}

const QUERY_PARAM_KEYS = ['q', 'query', 'search_query', 's', 'k', 'term', 'keyword'];

function isQueryDrivenUrl(urlString) {
  if (!urlString) return false;
  try {
    const parsed = new URL(urlString);
    for (const key of QUERY_PARAM_KEYS) {
      const val = parsed.searchParams.get(key);
      if (val && val.trim()) return true;
    }
    return /\/search(?:\/|$)/i.test(parsed.pathname || '');
  } catch {
    return false;
  }
}

function resolveAiProvider(settings) {
  if (settings?.aiProvider === 'openrouter') return 'openrouter';
  if (settings?.aiProvider === 'gemini-nano') return 'gemini-nano';
  return '';
}

function buildHostCacheKey(hostname, tasks, settings) {
  const strictness = settings?.strictness || 'balanced';
  return `${hostname}::${strictness}::${hashTasks(tasks)}`;
}

/**
 * Creates a 3-Tier zero-cloud-bill classification pipeline:
 * Tier 0: System/Auth guards, user custom rules, session false-positive allowlist, and cache
 * Tier 1: Instant local semantic + heuristic classifier
 * Tier 2: On-device Gemini Nano (LanguageModel) -> optional Local Ollama -> Tier 1 fallback
 */
export function createClassifierPipeline(deps = {}) {
  const cacheMap = deps.cacheMap || new Map();
  const hostCacheMap = deps.hostCacheMap || new Map();
  const urlBlockCacheMap = deps.urlBlockCacheMap || new Map();
  const rubricCacheMap = deps.rubricCacheMap || new Map();
  const inFlightRubrics = new Map();
  const storage = deps.storage || null;
  const env = deps.env || globalThis;
  const fetchFn = deps.fetchFn || globalThis.fetch;

  let hydrated = !storage || typeof storage.get !== 'function';
  let hydratePromise = null;

  async function ensureHydrated() {
    if (hydrated) return;
    if (!hydratePromise) {
      hydratePromise = (async () => {
        try {
          const saved = await storage.get();
          if (saved && Array.isArray(saved.urls)) {
            for (const [k, v] of saved.urls) {
              if (typeof k === 'string' && v && !cacheMap.has(k)) {
                cacheMap.set(k, v);
              }
            }
          }
          if (saved && Array.isArray(saved.hosts)) {
            for (const [k, v] of saved.hosts) {
              if (typeof k === 'string' && v && !hostCacheMap.has(k)) {
                hostCacheMap.set(k, v);
              }
            }
          }
          if (saved && Array.isArray(saved.urlBlocks)) {
            for (const [k, v] of saved.urlBlocks) {
              if (typeof k === 'string' && v && !urlBlockCacheMap.has(k)) {
                urlBlockCacheMap.set(k, v);
              }
            }
          }
          if (saved && Array.isArray(saved.rubrics)) {
            for (const [k, v] of saved.rubrics) {
              if (typeof k === 'string' && v && !rubricCacheMap.has(k)) {
                rubricCacheMap.set(k, v);
              }
            }
          }
        } catch {
          // Ignore storage hydration errors
        } finally {
          hydrated = true;
        }
      })();
    }
    await hydratePromise;
  }

  function persistCache() {
    if (!storage || typeof storage.set !== 'function') return;
    try {
      const urls = Array.from(cacheMap.entries()).slice(-250);
      const hosts = Array.from(hostCacheMap.entries()).slice(-200);
      const urlBlocks = Array.from(urlBlockCacheMap.entries()).slice(-250);
      const rubrics = Array.from(rubricCacheMap.entries()).slice(-20);
      Promise.resolve(storage.set({ urls, hosts, urlBlocks, rubrics })).catch(() => {});
    } catch {
      // Ignore storage persistence errors
    }
  }

  function clearCache() {
    cacheMap.clear();
    hostCacheMap.clear();
    urlBlockCacheMap.clear();
    rubricCacheMap.clear();
    inFlightRubrics.clear();
    hydrated = true;
    hydratePromise = null;
    if (storage && typeof storage.remove === 'function') {
      try {
        Promise.resolve(storage.remove()).catch(() => {});
      } catch {
        // Ignore storage clear errors
      }
    }
  }

  async function warmRubric(tasks, rawSettings = {}) {
    const settings = { ...DEFAULT_SETTINGS, ...rawSettings };
    if (resolveAiProvider(settings) === 'openrouter' || !settings.preferGeminiNano) return null;
    const taskKey = hashTasks(tasks);
    if (taskKey === 'none') return null;

    await ensureHydrated();
    if (rubricCacheMap.has(taskKey)) {
      return rubricCacheMap.get(taskKey);
    }

    if (inFlightRubrics.has(taskKey)) {
      return await inFlightRubrics.get(taskKey);
    }

    const job = (async () => {
      try {
        const rubric = await generateSessionRubric(tasks, { env });
        if (rubric) {
          if (rubricCacheMap.size >= 20) {
            const firstKey = rubricCacheMap.keys().next().value;
            rubricCacheMap.delete(firstKey);
          }
          rubricCacheMap.set(taskKey, rubric);
          persistCache();
        }
        return rubric;
      } catch {
        return null;
      } finally {
        inFlightRubrics.delete(taskKey);
      }
    })();

    inFlightRubrics.set(taskKey, job);
    return await job;
  }

  async function classifyPage(rawPageContext, options = {}) {
    const tasks = options.tasks || [];
    const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
    const sessionAllowedDomains = options.sessionAllowedDomains || [];
    const now = Date.now();

    const url = String(rawPageContext?.url || '');
    const hostname = normalizeHostname(rawPageContext?.hostname || url);
    const pageContext = {
      ...rawPageContext,
      url,
      hostname
    };

    // Tier 0a: System / internal / localhost URLs
    if (isSystemOrInternalUrl(url)) {
      return {
        verdict: 'allow',
        confidence: 1,
        reason: 'Browser system or local development page.',
        category: 'system',
        engine: 'rule-guard',
        cached: false,
        timestamp: now
      };
    }

    // Tier 0b: User's Always-Allow work domains
    if (matchesDomainList(hostname, settings.alwaysAllowDomains)) {
      return {
        verdict: 'allow',
        confidence: 1,
        reason: `Allowed by your custom Always-Allow work list (${hostname}).`,
        category: 'custom-allow',
        engine: 'user-rule',
        cached: false,
        timestamp: now
      };
    }

    // Tier 0c: Current-session false-positive overrides
    if (matchesDomainList(hostname, sessionAllowedDomains)) {
      return {
        verdict: 'allow',
        confidence: 1,
        reason: `Allowed for this focus session (${hostname}).`,
        category: 'session-override',
        engine: 'user-rule',
        cached: false,
        timestamp: now
      };
    }

    // Tier 0d: User's Always-Block distraction domains
    if (matchesDomainList(hostname, settings.alwaysBlockDomains)) {
      return {
        verdict: 'block',
        confidence: 1,
        reason: `Blocked by your custom Always-Block list (${hostname}).`,
        category: 'custom-block',
        engine: 'user-rule',
        cached: false,
        timestamp: now
      };
    }

    // Tier 0e: Cache lookup (URL cache + host-level consensus cache for unknown domains)
    await ensureHydrated();
    const cacheKey = buildCacheKey(pageContext, tasks, settings);
    const domainPrior = getDomainPrior(hostname);
    const queryDriven = isQueryDrivenUrl(url);
    const hostCacheKey = buildHostCacheKey(hostname, tasks, settings);

    if (!options.bypassCache && cacheMap.has(cacheKey)) {
      const hit = cacheMap.get(cacheKey);
      return {
        ...hit,
        cached: true,
        timestamp: now
      };
    }

    if (
      !options.bypassCache &&
      !queryDriven &&
      domainPrior === 'unknown' &&
      hostCacheMap.has(hostCacheKey)
    ) {
      const hostHit = hostCacheMap.get(hostCacheKey);
      return {
        ...hostHit,
        cached: true,
        hostCached: true,
        timestamp: now
      };
    }

    const urlBlockKey = buildUrlBlockCacheKey(pageContext, tasks, settings);
    if (!options.bypassCache && urlBlockCacheMap.has(urlBlockKey)) {
      const blockHit = urlBlockCacheMap.get(urlBlockKey);
      return {
        ...blockHit,
        cached: true,
        timestamp: now
      };
    }

    // Tier 1: Fast local semantic + heuristic scorer
    const tier1 = classifyLocally(pageContext, tasks, { strictness: settings.strictness });

    let finalDecision = {
      verdict: tier1.verdict,
      confidence: tier1.confidence,
      reason: tier1.reason,
      category: tier1.category,
      engine: tier1.engine
    };

    // Tier 2: Strict provider routing when aiProvider is set; auto fallback when unset
    const provider = resolveAiProvider(settings);
    const hasOpenRouterDirect = Boolean(String(settings.openrouterApiKey || '').trim());
    const useOpenRouterProxy = !hasOpenRouterDirect && Boolean(settings.openrouterUseProxy);
    const hasOpenRouterAccess = hasOpenRouterDirect || useOpenRouterProxy;
    const allowOpenRouter = provider === 'openrouter' || (provider === '' && hasOpenRouterAccess);
    const allowGeminiNano =
      provider === 'gemini-nano' || (provider === '' && Boolean(settings.preferGeminiNano));
    const allowOllama = provider === '' && Boolean(settings.ollamaEnabled);
    const aiConfigured =
      !options.localOnly && (allowOpenRouter || allowGeminiNano || allowOllama);
    const aiAttempted = Boolean(tier1.needsAI && aiConfigured);
    let aiResult = null;
    let aiError = null;

    if (aiAttempted) {
      const activeRubric = options.rubric || rubricCacheMap.get(hashTasks(tasks)) || null;
      if (allowOpenRouter) {
        if (hasOpenRouterAccess) {
          aiResult = await classifyWithOpenRouterDecider(pageContext, tasks, {
            apiKey: settings.openrouterApiKey,
            useProxy: useOpenRouterProxy,
            model: settings.openrouterModel,
            strictness: settings.strictness,
            tier1Signals: tier1.signals,
            rubric: activeRubric,
            fetchFn,
            onDiagnostic: (msg) => {
              aiError = msg;
            }
          });
        } else {
          aiError = 'OpenRouter API key is not configured.';
        }
      }

      if (!aiResult && allowGeminiNano && settings.preferGeminiNano) {
        aiResult = await classifyWithGeminiNano(pageContext, tasks, {
          strictness: settings.strictness,
          tier1Signals: tier1.signals,
          fast: Boolean(options.fast),
          rubric: activeRubric,
          env,
          onDiagnostic: (msg) => {
            aiError = msg;
          }
        });
      }

      if (!aiResult && allowOllama) {
        aiResult = await classifyWithOllama(pageContext, tasks, {
          endpoint: settings.ollamaUrl,
          model: settings.ollamaModel,
          strictness: settings.strictness,
          tier1Signals: tier1.signals,
          fetchFn,
          onDiagnostic: (msg) => {
            aiError = msg;
          }
        });
      }

      if (aiResult) {
        finalDecision =
          aiResult.engine === 'openrouter-decider'
            ? aiResult
            : (reconcileDecision(aiResult, pageContext, tasks, settings.strictness, tier1.signals) ||
                aiResult);
      } else if (aiError) {
        finalDecision = {
          ...finalDecision,
          aiError
        };
      }
    }

    // Avoid caching transient placeholder titles or Tier 1 fallbacks when Tier 2 AI failed/timed out
    const aiFailedFallback = aiAttempted && !aiResult;
    const meaningfulTitle = hasMeaningfulPageTitle(pageContext.title, hostname, url);
    if (!aiFailedFallback && (meaningfulTitle || !tier1.needsAI)) {
      if (cacheMap.size > 400) {
        const firstKey = cacheMap.keys().next().value;
        cacheMap.delete(firstKey);
      }
      cacheMap.set(cacheKey, finalDecision);

      if (finalDecision.verdict === 'block') {
        if (urlBlockCacheMap.size >= 250) {
          const firstUrlBlockKey = urlBlockCacheMap.keys().next().value;
          urlBlockCacheMap.delete(firstUrlBlockKey);
        }
        urlBlockCacheMap.set(urlBlockKey, finalDecision);
      }

      const conf = Number(finalDecision.confidence);
      const hostCacheEligible =
        aiResult &&
        meaningfulTitle &&
        !queryDriven &&
        domainPrior === 'unknown' &&
        (finalDecision.verdict === 'allow'
          ? conf >= 0.85
          : finalDecision.relation === 'entertainment_or_feed' && conf >= 0.90);

      if (hostCacheEligible) {
        if (hostCacheMap.size >= 200) {
          const firstHostKey = hostCacheMap.keys().next().value;
          hostCacheMap.delete(firstHostKey);
        }
        hostCacheMap.set(hostCacheKey, finalDecision);
      }

      persistCache();
    }

    return {
      ...finalDecision,
      cached: false,
      timestamp: now
    };
  }

  async function peekCache(rawPageContext, options = {}) {
    if (options.bypassCache) return null;
    const tasks = options.tasks || [];
    const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
    const now = Date.now();
    const url = String(rawPageContext?.url || '');
    const hostname = normalizeHostname(rawPageContext?.hostname || url);
    if (!hostname) return null;

    const pageContext = {
      ...rawPageContext,
      url,
      hostname
    };

    await ensureHydrated();
    const cacheKey = buildCacheKey(pageContext, tasks, settings);
    if (cacheMap.has(cacheKey)) {
      return {
        ...cacheMap.get(cacheKey),
        cached: true,
        timestamp: now
      };
    }

    const domainPrior = getDomainPrior(hostname);
    const queryDriven = isQueryDrivenUrl(url);
    const hostCacheKey = buildHostCacheKey(hostname, tasks, settings);
    if (!queryDriven && domainPrior === 'unknown' && hostCacheMap.has(hostCacheKey)) {
      return {
        ...hostCacheMap.get(hostCacheKey),
        cached: true,
        hostCached: true,
        timestamp: now
      };
    }

    const urlBlockKey = buildUrlBlockCacheKey(pageContext, tasks, settings);
    if (urlBlockCacheMap.has(urlBlockKey)) {
      return {
        ...urlBlockCacheMap.get(urlBlockKey),
        cached: true,
        timestamp: now
      };
    }

    return null;
  }

  return {
    classifyPage,
    peekCache,
    warmRubric,
    clearCache
  };
}
