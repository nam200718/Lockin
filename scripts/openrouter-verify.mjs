import { OpenRouter } from '@openrouter/sdk';

const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) {
  console.error('OPENROUTER_API_KEY is not set. Run with: node --env-file=.env scripts/openrouter-verify.mjs');
  process.exit(1);
}

async function checkBalance(key) {
  const creditsRes = await fetch('https://openrouter.ai/api/v1/credits', {
    headers: { Authorization: `Bearer ${key}` }
  });

  if (creditsRes.ok) {
    const body = await creditsRes.json().catch(() => ({}));
    const totalCredits = Number(body?.data?.total_credits ?? 0);
    const totalUsage = Number(body?.data?.total_usage ?? 0);
    return {
      source: 'credits',
      totalCredits,
      totalUsage,
      balance: Number((totalCredits - totalUsage).toFixed(6))
    };
  }

  if (creditsRes.status === 403) {
    const keyRes = await fetch('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${key}` }
    });
    const keyBody = await keyRes.json().catch(() => ({}));
    return {
      source: 'key',
      status: keyRes.status,
      limitRemaining: keyBody?.data?.limit_remaining ?? null,
      limit: keyBody?.data?.limit ?? null,
      usage: keyBody?.data?.usage ?? null
    };
  }

  const errBody = await creditsRes.json().catch(() => ({}));
  return {
    source: 'error',
    status: creditsRes.status,
    message: errBody?.error?.message || `HTTP ${creditsRes.status}`
  };
}

function parseErrorDetails(err) {
  const status = err?.statusCode ?? err?.status ?? err?.rawResponse?.status ?? null;
  let parsedBody = null;
  if (typeof err?.body === 'string') {
    try {
      parsedBody = JSON.parse(err.body);
    } catch {
      parsedBody = null;
    }
  } else if (err?.body && typeof err.body === 'object') {
    parsedBody = err.body;
  } else if (err?.data$ && typeof err.data$ === 'object') {
    parsedBody = err.data$;
  }

  const errObj = parsedBody?.error || parsedBody || {};
  return {
    status,
    limitSource: errObj?.metadata?.limit_source || err?.metadata?.limit_source || null,
    remedyHint: errObj?.remedy_hint || errObj?.metadata?.remedy_hint || null,
    message: errObj?.message || err?.message || 'Unknown error'
  };
}

async function pickRecommendedModel() {
  const res = await fetch('https://openrouter.ai/api/v1/models');
  if (!res.ok) {
    return { error: `Failed to fetch live models (HTTP ${res.status})` };
  }
  const body = await res.json().catch(() => ({}));
  const list = Array.isArray(body?.data) ? body.data : [];

  const candidates = list
    .map((m) => {
      const promptPerToken = Number(m?.pricing?.prompt);
      const completionPerToken = Number(m?.pricing?.completion);
      const supported = Array.isArray(m?.supported_parameters) ? m.supported_parameters : [];
      const outputs = Array.isArray(m?.architecture?.output_modalities)
        ? m.architecture.output_modalities
        : [];
      const inputs = Array.isArray(m?.architecture?.input_modalities)
        ? m.architecture.input_modalities
        : [];
      const isTextChat =
        (outputs.length === 0 || outputs.includes('text')) &&
        (inputs.length === 0 || inputs.includes('text'));
      const supportsStructured =
        supported.includes('response_format') || supported.includes('structured_outputs');
      return {
        id: m?.id,
        name: m?.name,
        contextLength: Number(m?.context_length || 0),
        promptPerToken,
        completionPerToken,
        supportsStructured,
        isTextChat
      };
    })
    .filter(
      (m) =>
        typeof m.id === 'string' &&
        !m.id.startsWith('openrouter/') &&
        m.isTextChat &&
        m.supportsStructured &&
        m.contextLength >= 32768 &&
        Number.isFinite(m.promptPerToken) &&
        Number.isFinite(m.completionPerToken) &&
        m.promptPerToken > 0 &&
        m.completionPerToken > 0
    );

  // Rank for Lockin page classification: fast, low-cost structured JSON models
  // (prompt-heavy workload: ~85% input / ~15% output tokens)
  candidates.sort((a, b) => {
    const scoreA = a.promptPerToken * 0.85 + a.completionPerToken * 0.15;
    const scoreB = b.promptPerToken * 0.85 + b.completionPerToken * 0.15;
    return scoreA - scoreB;
  });

  const best = candidates[0] || null;
  if (!best) return { error: 'No matching live structured chat model found' };

  const promptPerMillion = Number((best.promptPerToken * 1_000_000).toFixed(4));
  const completionPerMillion = Number((best.completionPerToken * 1_000_000).toFixed(4));
  const blendedPerToken = best.promptPerToken * 0.85 + best.completionPerToken * 0.15;
  const tokensFor10UsdBlended = Math.floor(10 / blendedPerToken);
  const inputTokensFor10Usd = Math.floor(10 / best.promptPerToken);
  const outputTokensFor10Usd = Math.floor(10 / best.completionPerToken);

  return {
    id: best.id,
    name: best.name,
    contextLength: best.contextLength,
    promptPerMillionUsd: promptPerMillion,
    completionPerMillionUsd: completionPerMillion,
    tenDollarsBuys: {
      inputOnlyTokens: inputTokensFor10Usd,
      outputOnlyTokens: outputTokensFor10Usd,
      blended85_15Tokens: tokensFor10UsdBlended
    }
  };
}

const balanceInfo = await checkBalance(apiKey);
const client = new OpenRouter({ apiKey });

let requestResult;
try {
  const response = await client.chat.send({
    chatRequest: {
      model: 'openrouter/auto',
      maxTokens: 300,
      stream: false,
      messages: [
        {
          role: 'user',
          content: 'Reply with one short line confirming Lockin OpenRouter chat works.'
        }
      ]
    }
  });

  const choice = response?.choices?.[0];
  const rawContent = choice?.message?.content;
  const replyText = Array.isArray(rawContent)
    ? rawContent.map((p) => p?.text || '').join('').trim()
    : String(rawContent || '').trim();

  requestResult = {
    ok: true,
    requestedModel: 'openrouter/auto',
    servedModel: response?.model || null,
    reply: replyText,
    usage: {
      cost: response?.usage?.cost ?? null,
      promptTokens: response?.usage?.promptTokens ?? null,
      completionTokens: response?.usage?.completionTokens ?? null,
      totalTokens: response?.usage?.totalTokens ?? null
    }
  };
} catch (err) {
  requestResult = {
    ok: false,
    ...parseErrorDetails(err)
  };
}

const recommendedModel = await pickRecommendedModel();

console.log(
  JSON.stringify(
    {
      balance: balanceInfo,
      request: requestResult,
      recommendedModel
    },
    null,
    2
  )
);

if (!requestResult.ok) {
  process.exitCode = 1;
}
