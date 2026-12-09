import { DEFAULT_SETTINGS } from '../core/constants.js';
import {
  isSystemOrInternalUrl,
  matchesDomainList,
  normalizeHostname
} from './domain-rules.js';
import { classifyLocally } from './local-scorer.js';
import { classifyWithGeminiNano, classifyWithOllama } from './local-ai.js';

function hashTasks(tasks) {
  if (!Array.isArray(tasks) || tasks.length === 0) return 'none';
  return tasks
    .filter((t) => t && !t.completed && t.text)
    .map((t) => String(t.text).trim().toLowerCase())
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

/**
 * Creates a 3-Tier zero-cloud-bill classification pipeline:
 * Tier 0: System/Auth guards, user custom rules, session false-positive allowlist, and cache
 * Tier 1: Instant local semantic + heuristic classifier
 * Tier 2: On-device Gemini Nano (LanguageModel) -> optional Local Ollama -> Tier 1 fallback
 */
export function createClassifierPipeline(deps = {}) {
  const cacheMap = deps.cacheMap || new Map();
  const env = deps.env || globalThis;
  const fetchFn = deps.fetchFn || globalThis.fetch;

  function clearCache() {
    cacheMap.clear();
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

    // Tier 0e: Cache lookup
    const cacheKey = buildCacheKey(pageContext, tasks, settings);
    if (!options.bypassCache && cacheMap.has(cacheKey)) {
      const hit = cacheMap.get(cacheKey);
      return {
        ...hit,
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

    // Tier 2: On-device LLM when Tier 1 flags ambiguous/dual-use content
    if (tier1.needsAI && !options.localOnly) {
      let aiResult = null;

      if (settings.preferGeminiNano) {
        aiResult = await classifyWithGeminiNano(pageContext, tasks, {
          strictness: settings.strictness,
          env
        });
      }

      if (!aiResult && settings.ollamaEnabled) {
        aiResult = await classifyWithOllama(pageContext, tasks, {
          endpoint: settings.ollamaUrl,
          model: settings.ollamaModel,
          strictness: settings.strictness,
          fetchFn
        });
      }

      if (aiResult) {
        finalDecision = aiResult;
      }
    }

    // Avoid caching transient empty loading titles on ambiguous sites
    const hasTitle = Boolean((pageContext.title || '').trim());
    if (hasTitle || !tier1.needsAI) {
      if (cacheMap.size > 400) {
        const firstKey = cacheMap.keys().next().value;
        cacheMap.delete(firstKey);
      }
      cacheMap.set(cacheKey, finalDecision);
    }

    return {
      ...finalDecision,
      cached: false,
      timestamp: now
    };
  }

  return {
    classifyPage,
    clearCache
  };
}
