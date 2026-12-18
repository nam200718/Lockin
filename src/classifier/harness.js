import {
  redactSensitiveText,
  sanitizePageContextForCloud
} from './privacy-redactor.js';

export const VALID_RELATIONS = Object.freeze([
  'directly_supports',
  'reference_or_tool',
  'neutral_utility',
  'unrelated_topic',
  'entertainment_or_feed'
]);

export const SMALL_MODEL_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    page_topic: {
      type: 'string',
      description: 'Short 3-8 word summary of what the webpage is actually about.'
    },
    matched_task: {
      type: 'string',
      description: 'Best matching active user task title or "none".'
    },
    relation: {
      type: 'string',
      enum: VALID_RELATIONS,
      description: 'Semantic relation between page_topic and active tasks.'
    },
    verdict: {
      type: 'string',
      enum: ['allow', 'block']
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1
    },
    reason: {
      type: 'string',
      description: 'Brief one-sentence explanation grounded in the page topic and task.'
    }
  },
  required: ['page_topic', 'matched_task', 'relation', 'verdict', 'confidence', 'reason'],
  additionalProperties: false
});

export const SESSION_RUBRIC_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    needed_topics: {
      type: 'array',
      items: { type: 'string' }
    },
    allowed_tools: {
      type: 'array',
      items: { type: 'string' }
    },
    off_task_distractions: {
      type: 'array',
      items: { type: 'string' }
    }
  },
  required: ['needed_topics', 'allowed_tools', 'off_task_distractions'],
  additionalProperties: false
});

export const FAST_MODEL_RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    matches_task: {
      type: 'boolean'
    },
    relation: {
      type: 'string',
      enum: VALID_RELATIONS
    },
    verdict: {
      type: 'string',
      enum: ['allow', 'block']
    },
    confidence: {
      type: 'number',
      minimum: 0,
      maximum: 1
    }
  },
  required: ['matches_task', 'relation', 'verdict', 'confidence'],
  additionalProperties: false
});

function cleanSnippetText(text, maxLen = 320) {
  if (!text) return '';
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Builds a concise task brief from active tasks without static dictionaries.
 */
export function buildTaskBrief(tasks) {
  const active = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.completed && String(t.title || t.text || '').trim())
    .slice(0, 6);

  if (active.length === 0) {
    return 'No specific tasks listed. Allow general productivity/reference sites and block entertainment feeds.';
  }

  return active
    .map((t, idx) => `${idx + 1}. ${cleanSnippetText(t.title || t.text, 140)}`)
    .join('\n');
}

function sanitizeRubricList(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const cleaned = cleanSnippetText(item, 48);
    const key = cleaned.toLowerCase();
    if (cleaned && !seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
      if (out.length >= 6) break;
    }
  }
  return out;
}

/**
 * Builds the prompt to synthesize a per-session dynamic rubric for arbitrary tasks.
 */
export function buildRubricPrompt(tasks) {
  const systemPrompt = [
    'You summarize active focus-session tasks into a compact classification rubric for any field or language.',
    'Given ACTIVE USER TASKS, return 3 short lists (3-5 concise phrases each) in exact JSON:',
    '{"needed_topics":["..."],"allowed_tools":["..."],"off_task_distractions":["..."]}',
    '- needed_topics: subjects, concepts, or deliverables required for these tasks.',
    '- allowed_tools: types of apps, portals, documentation, or references that support them.',
    '- off_task_distractions: entertainment, feeds, or unrelated subjects to block.',
    'Output raw JSON only.'
  ].join('\n');

  const userPrompt = [
    'ACTIVE USER TASKS:',
    buildTaskBrief(tasks),
    '',
    'Return rubric JSON now.'
  ].join('\n');

  return { systemPrompt, userPrompt };
}

/**
 * Parses and sanitizes a dynamic session rubric returned by an on-device model.
 */
export function parseSessionRubric(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = stripThinkAndFences(rawText);
  const candidates = [cleaned, extractFirstJsonObject(cleaned)].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== 'object') continue;
      const needed_topics = sanitizeRubricList(parsed.needed_topics);
      const allowed_tools = sanitizeRubricList(parsed.allowed_tools);
      const off_task_distractions = sanitizeRubricList(parsed.off_task_distractions);
      if (needed_topics.length === 0 && allowed_tools.length === 0 && off_task_distractions.length === 0) {
        continue;
      }
      return { needed_topics, allowed_tools, off_task_distractions };
    } catch {
      // Try extracted JSON candidate
    }
  }

  return null;
}

const SEARCH_PARAM_KEYS = ['search_query', 'q', 'query', 's', 'k', 'term', 'keyword'];
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_RE = /^[0-9a-f]{8,}$/i;

function isOpaqueIdSegment(segment) {
  if (!segment) return true;
  if (/^\d+$/.test(segment)) return true;
  if (UUID_SEGMENT_RE.test(segment)) return true;
  if (HEX_HASH_RE.test(segment)) return true;
  if (segment.length >= 8 && /^[a-z0-9]+$/i.test(segment) && /[a-z]/i.test(segment) && /\d/.test(segment)) {
    return true;
  }
  return false;
}

function decodeSafeSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function extractUrlIntent(urlString) {
  if (!urlString) return 'none';
  try {
    const parsed = new URL(urlString);
    const path = parsed.pathname || '/';
    const hints = [];

    for (const key of SEARCH_PARAM_KEYS) {
      const value = parsed.searchParams.get(key);
      if (value && value.trim()) {
        hints.push(`search:${cleanSnippetText(value, 80)}`);
        break;
      }
    }

    if (/\/(docs|documentation|guide|tutorial|reference|wiki|api|learn|course|paper|manual)\b/i.test(path)) {
      hints.push('reference-path');
    } else if (/\/(trending|explore|reels|shorts|memes|gaming|viral|feed|foryou|discover)\b/i.test(path)) {
      hints.push('feed-or-shortform-path');
    }

    if (path && path !== '/') {
      const readableSegments = path
        .split('/')
        .filter(Boolean)
        .map(decodeSafeSegment)
        .filter((seg) => !isOpaqueIdSegment(seg))
        .map((seg) => seg.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 4);

      if (readableSegments.length > 0) {
        hints.push(`path:${cleanSnippetText(readableSegments.join('/'), 90)}`);
      }
    }

    return hints.length > 0 ? hints.join(' | ') : 'root-page';
  } catch {
    return 'unknown';
  }
}

/**
 * Builds a structured, low-noise webpage brief optimized for ~0.8B models.
 */
export function buildPageBrief(pageContext, tier1Signals = null, options = {}) {
  const ctx = pageContext || {};
  const fast = Boolean(options?.fast);
  const headings = Array.isArray(ctx.headings)
    ? ctx.headings.filter(Boolean).slice(0, fast ? 2 : 4)
    : [];
  const schemaTypes = Array.isArray(ctx.schemaTypes) ? ctx.schemaTypes.filter(Boolean).slice(0, 4) : [];
  const domCues = Array.isArray(ctx.domCues) ? ctx.domCues.filter(Boolean).slice(0, 4) : [];
  const lines = [
    `Hostname: ${ctx.hostname || 'unknown'}`,
    `URL Intent: ${extractUrlIntent(ctx.url)}`,
    `Title: ${cleanSnippetText(ctx.ogTitle || ctx.title || '(none)', fast ? 110 : 140)}`,
    ctx.siteName ? `Site: ${cleanSnippetText(ctx.siteName, 60)}` : null,
    ctx.ogType ? `Type: ${cleanSnippetText(ctx.ogType, 40)}` : null,
    schemaTypes.length > 0 ? `Schema: ${cleanSnippetText(schemaTypes.join(', '), 120)}` : null,
    domCues.length > 0 ? `Page Structure: ${cleanSnippetText(domCues.join(', '), 80)}` : null,
    !fast && ctx.author ? `Author: ${cleanSnippetText(ctx.author, 60)}` : null,
    !fast && ctx.keywords ? `Keywords: ${cleanSnippetText(ctx.keywords, 120)}` : null,
    ctx.description ? `Description: ${cleanSnippetText(ctx.description, fast ? 140 : 200)}` : null,
    headings.length > 0 ? `Headings: ${cleanSnippetText(headings.join(' | '), fast ? 120 : 180)}` : null,
    ctx.snippet ? `Content: ${cleanSnippetText(ctx.snippet, fast ? 150 : 300)}` : null
  ].filter(Boolean);

  if (tier1Signals && typeof tier1Signals === 'object') {
    const signalParts = [];
    if (tier1Signals.domainPrior) signalParts.push(`prior=${tier1Signals.domainPrior}`);
    if (typeof tier1Signals.distractionSignal === 'number' && tier1Signals.distractionSignal >= 0.20) {
      signalParts.push(`distraction=${tier1Signals.distractionSignal.toFixed(2)}`);
    }
    if (tier1Signals.mixedSignals) signalParts.push('mixedSignals=true');
    if (tier1Signals.taskExplicitlyMentionsSite) signalParts.push('taskMentionsSite=true');
    if (signalParts.length > 0) {
      lines.push(`Heuristic Signals: ${signalParts.join(' | ')}`);
    }
  }

  return lines.join('\n');
}

/**
 * Builds the small-model classification prompt with reasoning-first instructions
 * and compact contrast anchors.
 */
export function buildSmallModelPrompt(
  pageContext,
  tasks,
  strictness = 'balanced',
  tier1Signals = null,
  options = {}
) {
  const fast = Boolean(options?.fast);
  const rubric = options?.rubric || null;
  const strictGuide =
    strictness === 'strict'
      ? 'STRICT: allow only directly_supports or an essential reference_or_tool; block unrelated_topic, neutral_utility, and entertainment_or_feed.'
      : strictness === 'relaxed'
        ? 'RELAXED: allow directly_supports, reference_or_tool, neutral_utility, and mild tangents; block entertainment_or_feed.'
        : 'BALANCED: allow directly_supports, reference_or_tool, and neutral_utility; block entertainment_or_feed and clearly unrelated_topic.';

  const schemaInstruction = fast
    ? 'Respond in compact JSON: {"matches_task":true|false,"relation":"directly_supports|reference_or_tool|neutral_utility|unrelated_topic|entertainment_or_feed","verdict":"allow|block","confidence":0.0}'
    : 'Respond in JSON: {"page_topic":"...","matched_task":"task or none","relation":"directly_supports|reference_or_tool|neutral_utility|unrelated_topic|entertainment_or_feed","verdict":"allow|block","confidence":0.0,"reason":"..."}';

  const systemPrompt = [
    'You are Lockin, a task-adaptive focus classifier. Judge every page strictly against ACTIVE USER TASKS (and SESSION RUBRIC if provided).',
    strictGuide,
    schemaInstruction,
    'Relations: directly_supports (teaches/runs task -> allow) | reference_or_tool (portal/LMS/docs/editor/utility supporting work -> allow) | neutral_utility (harmless utility -> allow unless strict) | unrelated_topic (clearly off-task subject -> block) | entertainment_or_feed (shorts, memes, feeds, streams, leisure media -> block).',
    'Task-First Adaptive rule: Even leisure/social/gaming sites are directly_supports -> allow if the task explicitly involves studying or working on them.',
    'Benefit-of-the-doubt rule: Unclear school/work dashboards/portals with no entertainment signals are reference_or_tool -> allow.',
    'Contrast rule: Tech pranks, memes, or gaming streams unrelated to the task are entertainment_or_feed -> block.',
    'Output raw JSON only.'
  ].join('\n');

  const rubricLines = [];
  if (rubric && typeof rubric === 'object') {
    if (Array.isArray(rubric.needed_topics) && rubric.needed_topics.length > 0) {
      rubricLines.push(`Topics: ${rubric.needed_topics.join(', ')}`);
    }
    if (Array.isArray(rubric.allowed_tools) && rubric.allowed_tools.length > 0) {
      rubricLines.push(`Allowed tools: ${rubric.allowed_tools.join(', ')}`);
    }
    if (Array.isArray(rubric.off_task_distractions) && rubric.off_task_distractions.length > 0) {
      rubricLines.push(`Off-task: ${rubric.off_task_distractions.join(', ')}`);
    }
  }

  const userParts = [
    'ACTIVE USER TASKS:',
    buildTaskBrief(tasks)
  ];
  if (rubricLines.length > 0) {
    userParts.push('', 'SESSION RUBRIC:', ...rubricLines);
  }
  userParts.push('', 'WEBPAGE SIGNALS:', buildPageBrief(pageContext, tier1Signals, options), '', 'Return JSON now.');

  return { systemPrompt, userPrompt: userParts.join('\n') };
}

function stripThinkAndFences(rawText) {
  let cleaned = String(rawText || '').trim();
  cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, ' ').trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  }
  return cleaned;
}

function extractFirstJsonObject(text) {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return null;
}

function verdictFromRelation(relation, strictness = 'balanced') {
  if (relation === 'directly_supports' || relation === 'reference_or_tool') {
    return 'allow';
  }
  if (relation === 'neutral_utility') {
    return strictness === 'strict' ? 'block' : 'allow';
  }
  if (relation === 'unrelated_topic' || relation === 'entertainment_or_feed') {
    return 'block';
  }
  return null;
}

function categoryFromRelation(relation, verdict, fallbackCategory) {
  if (fallbackCategory && typeof fallbackCategory === 'string') {
    return String(fallbackCategory).slice(0, 32);
  }
  if (relation === 'directly_supports') return 'work-task';
  if (relation === 'reference_or_tool') return 'work-reference';
  if (relation === 'neutral_utility') return 'neutral';
  if (relation === 'unrelated_topic') return 'off-topic';
  if (relation === 'entertainment_or_feed') return 'distraction';
  return verdict === 'block' ? 'distraction' : 'work';
}

function synthesizeReasonFromRelation(relation, verdict, pageTopic, pageContext) {
  const host = String(pageContext?.hostname || '').trim() || 'this site';
  if (relation === 'entertainment_or_feed') {
    return `Blocked entertainment/feed content on ${host}.`;
  }
  if (relation === 'unrelated_topic') {
    return verdict === 'block'
      ? `Off-task content on ${host} relative to your active tasks.`
      : `Topically unrelated content on ${host}.`;
  }
  if (relation === 'directly_supports') {
    return `Content on ${host} supports your active task.`;
  }
  if (relation === 'reference_or_tool') {
    return `Reference or tool content on ${host}.`;
  }
  if (relation === 'neutral_utility') {
    return `Neutral utility page on ${host}.`;
  }
  if (pageTopic) {
    return `${pageTopic} (${verdict}).`;
  }
  return 'Classified by on-device model.';
}

/**
 * Parses either structured small-model output or legacy minimal JSON verdicts.
 */
export function parseSmallModelOutput(rawText, strictness = 'balanced', pageContext = null) {
  if (!rawText || typeof rawText !== 'string') return null;

  const cleaned = stripThinkAndFences(rawText);
  const candidates = [cleaned, extractFirstJsonObject(cleaned)].filter(Boolean);

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!parsed || typeof parsed !== 'object') continue;

      const rawRelation = typeof parsed.relation === 'string' ? parsed.relation.trim().toLowerCase() : '';
      const relation = VALID_RELATIONS.includes(rawRelation) ? rawRelation : null;

      let verdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : '';
      if (verdict !== 'allow' && verdict !== 'block') {
        verdict = relation ? verdictFromRelation(relation, strictness) : '';
      }
      if (verdict !== 'allow' && verdict !== 'block') continue;

      const conf = Number(parsed.confidence);
      const confidence = Number.isFinite(conf)
        ? Number(Math.max(0.1, Math.min(0.99, conf)).toFixed(2))
        : 0.78;
      const pageTopic = typeof parsed.page_topic === 'string' ? cleanSnippetText(parsed.page_topic, 100) : null;
      const matchedTask = typeof parsed.matched_task === 'string' ? cleanSnippetText(parsed.matched_task, 100) : null;
      const matchesTask = typeof parsed.matches_task === 'boolean' ? parsed.matches_task : null;

      return {
        verdict,
        confidence,
        category: categoryFromRelation(relation, verdict, parsed.category),
        reason: typeof parsed.reason === 'string' && parsed.reason.trim()
          ? cleanSnippetText(parsed.reason, 180)
          : synthesizeReasonFromRelation(relation, verdict, pageTopic, pageContext),
        pageTopic,
        matchedTask,
        matchesTask,
        relation
      };
    } catch {
      // Try extracted JSON object next
    }
  }

  return null;
}

/**
 * Deterministic post-inference consistency guard to repair small-model contradictions.
 */
export function reconcileDecision(aiDecision, pageContext, tasks, strictness = 'balanced', tier1Signals = null) {
  if (!aiDecision || (aiDecision.verdict !== 'allow' && aiDecision.verdict !== 'block')) {
    return null;
  }

  const out = {
    ...aiDecision,
    reconciled: false
  };

  const relation = out.relation;
  if (relation) {
    // Repair 1: entertainment_or_feed must never allow during a focus session
    if (relation === 'entertainment_or_feed' && out.verdict === 'allow') {
      out.verdict = 'block';
      out.category = 'distraction';
      out.confidence = Math.max(0.75, out.confidence);
      out.reason = `Blocked entertainment/feed content (${out.pageTopic || pageContext?.hostname || 'page'}).`;
      out.reconciled = true;
      return out;
    }

    // Repair 2: strict and balanced modes block unrelated topics
    if ((strictness === 'strict' || strictness === 'balanced') && relation === 'unrelated_topic' && out.verdict === 'allow') {
      out.verdict = 'block';
      out.category = 'off-topic';
      out.confidence = Math.max(0.72, out.confidence);
      out.reason = `Blocked off-topic page under ${strictness} mode (${out.pageTopic || pageContext?.hostname || 'page'}).`;
      out.reconciled = true;
      return out;
    }

    // Repair 3: directly_supports shouldn't self-contradict as block unless heuristic distraction path or matched_task="none" contradiction
    const hasDistractionPathWithNoOverlap = Boolean(
      tier1Signals?.hasDistractionPath &&
      (!Array.isArray(tier1Signals?.matchedTaskTokens) || tier1Signals.matchedTaskTokens.length === 0)
    );
    const hasActiveTasks =
      Array.isArray(tasks) &&
      tasks.some((t) => t && !t.completed && String(t.title || t.text || '').trim());
    const contradictsNoMatchedTask = Boolean(
      hasActiveTasks &&
      (!out.matchedTask || out.matchedTask.trim().toLowerCase() === 'none') &&
      (!tier1Signals || (tier1Signals.taskRelevance === 0 && !tier1Signals.taskExplicitlyMentionsSite))
    );
    if (
      relation === 'directly_supports' &&
      out.verdict === 'block' &&
      !hasDistractionPathWithNoOverlap &&
      !contradictsNoMatchedTask
    ) {
      out.verdict = 'allow';
      out.category = 'work-task';
      out.reason = `Allowed content directly supporting task (${out.matchedTask || out.pageTopic || 'active task'}).`;
      out.reconciled = true;
      return out;
    }

    // Repair 4: relaxed mode allows harmless neutral utility pages
    if (strictness === 'relaxed' && relation === 'neutral_utility' && out.verdict === 'block') {
      out.verdict = 'allow';
      out.category = 'neutral';
      out.reason = `Allowed neutral utility page under relaxed mode.`;
      out.reconciled = true;
      return out;
    }
  }

  // Repair 5: Unknown-domain block confidence floor to prevent false positives on uncertain pages
  if (
    out.verdict === 'block' &&
    tier1Signals?.domainPrior === 'unknown' &&
    out.relation !== 'entertainment_or_feed' &&
    (tier1Signals?.distractionSignal || 0) < 0.22
  ) {
    const minBlockConf = strictness === 'strict' ? 0.65 : 0.75;
    if (out.confidence < minBlockConf) {
      out.verdict = 'allow';
      out.category = 'uncertain-allow';
      out.reason = `Allowed uncertain page on ${pageContext?.hostname || 'this site'} to avoid false positive.`;
      out.reconciled = true;
      return out;
    }
  }

  return out;
}

export const DECIDER_MODEL_ID = 'perplexity/pplx-decider-v1.3:free';

export const DECIDER_QUESTIONS = Object.freeze({
  relation: Object.freeze({
    type: 'choice',
    instructions: 'Classify how this webpage relates to the active user tasks.',
    criteria: Object.freeze({
      directly_supports:
        'Directly teaches, explains, documents, or runs one of the active user tasks (including social, media, or gaming sites when explicitly named in a task)',
      reference_or_tool:
        'Work, school, LMS, portal, documentation, editor, dashboard, or tool supporting the active tasks',
      neutral_utility:
        'Search engine, login, or neutral navigation utility without entertainment distraction',
      unrelated_topic:
        'Informational or non-entertainment content clearly unrelated to all active tasks',
      entertainment_or_feed:
        'Social feed, short-form videos, memes, gaming streams, comics, shopping, or leisure entertainment unrelated to active tasks'
    })
  }),
  on_task: Object.freeze({
    type: 'noul',
    instructions:
      'Does this webpage help the user make progress on an active task or serve as a needed work/study portal/tool or neutral navigation step?',
    criteria: Object.freeze({
      true: 'Directly supports an active task, is a needed work/study portal/tool/doc, or is a neutral search/navigation step',
      false: 'Off-task leisure, entertainment feed, or unrelated subject matter that distracts from the active tasks'
    })
  }),
  distraction_risk: Object.freeze({
    type: 'score',
    instructions: 'Rate the distraction risk of this webpage during the user focus session.',
    criteria: Object.freeze([
      'Low risk: work, study, reference, or neutral utility',
      'Medium risk: tangential, mixed, or ambiguous content',
      'High risk: clear entertainment, feed, game, or off-task distraction'
    ])
  })
});

/**
 * Builds a clean structured state string for Perplexity Decider v1.3.
 */
export function buildDeciderState(pageContext, tasks, tier1Signals = null, options = {}) {
  const safeContext = sanitizePageContextForCloud(pageContext);
  const safeTasks = (Array.isArray(tasks) ? tasks : []).map((t) =>
    t && typeof t === 'object'
      ? {
          ...t,
          ...(t.title !== undefined ? { title: redactSensitiveText(String(t.title || '')) } : {}),
          ...(t.text !== undefined ? { text: redactSensitiveText(String(t.text || '')) } : {})
        }
      : t
  );
  const rubric = options?.rubric || null;
  const rubricLines = [];
  if (rubric && typeof rubric === 'object') {
    if (Array.isArray(rubric.needed_topics) && rubric.needed_topics.length > 0) {
      rubricLines.push(
        `Topics: ${rubric.needed_topics.map((s) => redactSensitiveText(String(s || ''))).join(', ')}`
      );
    }
    if (Array.isArray(rubric.allowed_tools) && rubric.allowed_tools.length > 0) {
      rubricLines.push(
        `Allowed tools: ${rubric.allowed_tools.map((s) => redactSensitiveText(String(s || ''))).join(', ')}`
      );
    }
    if (Array.isArray(rubric.off_task_distractions) && rubric.off_task_distractions.length > 0) {
      rubricLines.push(
        `Off-task: ${rubric.off_task_distractions.map((s) => redactSensitiveText(String(s || ''))).join(', ')}`
      );
    }
  }

  const parts = ['ACTIVE USER TASKS:', buildTaskBrief(safeTasks)];
  if (rubricLines.length > 0) {
    parts.push('', 'SESSION RUBRIC:', ...rubricLines);
  }
  parts.push('', 'WEBPAGE SIGNALS:', buildPageBrief(safeContext, tier1Signals, { fast: false }));
  return redactSensitiveText(parts.join('\n'));
}

/**
 * Builds the OpenRouter /api/alpha/decisions request payload for Decider v1.3.
 */
export function buildDeciderRequest(pageContext, tasks, options = {}) {
  return {
    model: options.model || DECIDER_MODEL_ID,
    state: buildDeciderState(pageContext, tasks, options.tier1Signals || null, options),
    questions: DECIDER_QUESTIONS
  };
}

function clampUnit(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

/**
 * Maps calibrated Decider v1.3 choice/noul/score probabilities into a Lockin verdict.
 */
export function parseDeciderResponse(
  responseData,
  strictness = 'balanced',
  pageContext = null,
  _tasks = [],
  tier1Signals = null
) {
  const answers = responseData?.answers;
  if (!answers || typeof answers !== 'object') return null;

  const rawProbs = answers.relation?.probabilities;
  const relationProbs = {};
  for (const rel of VALID_RELATIONS) {
    relationProbs[rel] = clampUnit(rawProbs?.[rel], 0);
  }

  let relation =
    typeof answers.relation?.choice === 'string' && VALID_RELATIONS.includes(answers.relation.choice)
      ? answers.relation.choice
      : null;

  if (!relation) {
    let bestRel = 'neutral_utility';
    let bestProb = -1;
    for (const rel of VALID_RELATIONS) {
      if (relationProbs[rel] > bestProb) {
        bestProb = relationProbs[rel];
        bestRel = rel;
      }
    }
    relation = bestRel;
  }

  const pEntertainment = relationProbs.entertainment_or_feed || 0;
  const pUnrelated = relationProbs.unrelated_topic || 0;
  const pNeutral = relationProbs.neutral_utility || 0;
  const pOnTask = clampUnit(answers.on_task?.noul, 0.5);
  const rawScore = Number(answers.distraction_risk?.score);
  const riskScore = Number.isFinite(rawScore) ? Math.max(0, Math.min(2, rawScore)) : 1;

  let relBlockMass;
  let blockProb;
  let shouldBlock;

  if (strictness === 'strict') {
    relBlockMass = pEntertainment + pUnrelated + pNeutral;
    blockProb = 0.60 * relBlockMass + 0.25 * (1 - pOnTask) + 0.15 * (riskScore / 2);
    shouldBlock = blockProb >= 0.50 || pEntertainment >= 0.45;
  } else if (strictness === 'relaxed') {
    relBlockMass = pEntertainment + 0.25 * pUnrelated;
    blockProb = 0.65 * relBlockMass + 0.20 * (1 - pOnTask) + 0.15 * (riskScore / 2);
    shouldBlock = blockProb >= 0.62 || pEntertainment >= 0.60;
  } else {
    relBlockMass = pEntertainment + pUnrelated;
    blockProb = 0.60 * relBlockMass + 0.25 * (1 - pOnTask) + 0.15 * (riskScore / 2);
    const unknownUncertain =
      tier1Signals?.domainPrior === 'unknown' &&
      pEntertainment < 0.55 &&
      (tier1Signals?.distractionSignal || 0) < 0.22;
    const threshold = unknownUncertain ? 0.64 : 0.54;
    shouldBlock = blockProb >= threshold || pEntertainment >= 0.55;
  }

  const clampedBlockProb = clampUnit(blockProb, 0.5);
  const verdict = shouldBlock ? 'block' : 'allow';
  const confidence = Number(
    Math.max(0.50, Math.min(0.99, verdict === 'block' ? clampedBlockProb : 1 - clampedBlockProb)).toFixed(2)
  );

  return {
    verdict,
    confidence,
    category: categoryFromRelation(relation, verdict),
    reason: synthesizeReasonFromRelation(relation, verdict, null, pageContext),
    relation,
    matchesTask: pOnTask >= 0.5,
    pageTopic: null,
    matchedTask: null,
    decisionScores: {
      pOnTask: Number(pOnTask.toFixed(4)),
      riskScore: Number(riskScore.toFixed(4)),
      blockProb: Number(clampedBlockProb.toFixed(4)),
      relationProbs
    }
  };
}
