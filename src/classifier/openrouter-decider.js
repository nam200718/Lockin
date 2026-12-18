import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from '../core/leaderboard-config.js';
import {
  DECIDER_MODEL_ID,
  buildDeciderRequest,
  parseDeciderResponse
} from './harness.js';

export const OPENROUTER_DECISIONS_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
export const OPENROUTER_PROXY_ENDPOINT = `${String(SUPABASE_URL).replace(/\/+$/, '')}/functions/v1/decider`;
export { DECIDER_MODEL_ID };

/**
 * Classifies a webpage using Perplexity Decider v1.3 via direct OpenRouter key
 * or Lockin's stateless Supabase Edge Function proxy when `useProxy` is enabled.
 */
export async function classifyWithOpenRouterDecider(pageContext, tasks, options = {}) {
  const {
    apiKey = '',
    useProxy = false,
    proxyEndpoint = OPENROUTER_PROXY_ENDPOINT,
    publishableKey = SUPABASE_PUBLISHABLE_KEY,
    model = DECIDER_MODEL_ID,
    strictness = 'balanced',
    tier1Signals = null,
    rubric = null,
    timeoutMs = 8000,
    fetchFn = globalThis.fetch,
    onDiagnostic = null
  } = options;

  const cleanKey = String(apiKey || '').trim();
  const reportDiag = (msg) => {
    if (typeof onDiagnostic === 'function' && msg) {
      onDiagnostic(msg);
    }
  };

  if (!cleanKey && !useProxy) {
    reportDiag('OpenRouter API key is not configured.');
    return null;
  }
  if (typeof fetchFn !== 'function') {
    reportDiag('Fetch API unavailable.');
    return null;
  }

  const deciderPayload = buildDeciderRequest(pageContext, tasks, {
    model,
    tier1Signals,
    rubric
  });

  const targetUrl = cleanKey ? OPENROUTER_DECISIONS_ENDPOINT : proxyEndpoint;
  const headers = cleanKey
    ? {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cleanKey}`,
        'X-Title': 'Lockin'
      }
    : {
        'Content-Type': 'application/json',
        apikey: publishableKey
      };
  const body = cleanKey
    ? deciderPayload
    : {
        state: deciderPayload.state,
        questions: deciderPayload.questions
      };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchFn(targetUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(body)
    });

    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      const errObj = typeof data?.error === 'object' && data.error !== null ? data.error : data || {};
      const errMessage = typeof data?.error === 'string' ? data.error : errObj?.message || '';
      if (res.status === 401 || res.status === 403) {
        reportDiag(errMessage || `OpenRouter authentication failed (HTTP ${res.status}).`);
      } else if (res.status === 402) {
        const limitSource = errObj?.metadata?.limit_source || '';
        const hint = errObj?.remedy_hint || errObj?.metadata?.remedy_hint || errMessage || 'Insufficient credits.';
        reportDiag(limitSource ? `OpenRouter limit (${limitSource}): ${hint}` : `OpenRouter limit: ${hint}`);
      } else if (res.status === 429) {
        reportDiag(errMessage || 'OpenRouter rate limit reached (HTTP 429).');
      } else {
        reportDiag(errMessage || `OpenRouter HTTP ${res.status}`);
      }
      return null;
    }

    const parsed = parseDeciderResponse(data, strictness, pageContext, tasks, tier1Signals);
    if (!parsed) {
      reportDiag('OpenRouter Decider returned an unparseable response.');
      return null;
    }

    return {
      ...parsed,
      engine: 'openrouter-decider',
      model: data?.model || model
    };
  } catch (err) {
    reportDiag(
      err?.name === 'AbortError'
        ? `OpenRouter Decider timed out after ${timeoutMs}ms.`
        : err?.message || 'OpenRouter Decider request failed.'
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies real Decider v1.3 inference end-to-end with the supplied OpenRouter API key.
 */
export async function testOpenRouterDecider(apiKey, options = {}) {
  const cleanKey = String(apiKey || '').trim();
  const useProxy = Boolean(options.useProxy);
  if (!cleanKey && !useProxy) {
    return {
      ok: false,
      error: 'Enter an OpenRouter API key first.'
    };
  }

  const startedAt = Date.now();
  let diag = null;
  const res = await classifyWithOpenRouterDecider(
    {
      url: 'https://canvas.instructure.com/courses/101/assignments/42',
      hostname: 'canvas.instructure.com',
      title: 'Calculus II - Homework 4'
    },
    [{ text: 'Study calculus', completed: false }],
    {
      apiKey: cleanKey,
      useProxy,
      model: options.model || DECIDER_MODEL_ID,
      strictness: 'balanced',
      fetchFn: options.fetchFn || globalThis.fetch,
      onDiagnostic: (msg) => {
        diag = msg;
      }
    }
  );

  return {
    ok: Boolean(res),
    latencyMs: Date.now() - startedAt,
    model: res?.model || options.model || DECIDER_MODEL_ID,
    verdict: res?.verdict || null,
    relation: res?.relation || null,
    confidence: res?.confidence ?? null,
    error: diag || (res ? null : 'Decider v1.3 returned no verdict.')
  };
}
