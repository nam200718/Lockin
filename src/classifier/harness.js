export const TASK_ABBREVIATIONS = Object.freeze({
  algo: 'algorithm algorithms',
  api: 'application programming interface endpoint',
  auth: 'authentication authorization oauth login session',
  be: 'backend server api database',
  bio: 'biology',
  bug: 'debug issue defect fix',
  calc: 'calculus mathematics derivatives integrals',
  cd: 'continuous deployment delivery',
  chem: 'chemistry',
  ci: 'continuous integration pipeline build',
  css: 'stylesheet styling layout frontend',
  db: 'database sql postgres schema query',
  devops: 'deployment infrastructure docker kubernetes ci',
  docs: 'documentation guide reference manual',
  econ: 'economics finance macroeconomics microeconomics',
  exam: 'study test preparation practice',
  fe: 'frontend ui react browser client',
  fix: 'debug patch repair issue',
  hw: 'hardware assignment homework',
  hwk: 'homework assignment study',
  infra: 'infrastructure deployment cloud server terraform',
  js: 'javascript typescript ecmascript',
  k8s: 'kubernetes container cluster pods',
  ml: 'machine learning model training neural dataset',
  net: 'networking http tcp dns',
  os: 'operating system kernel linux process',
  perf: 'performance profiling latency optimization benchmark',
  pr: 'pull request code review git',
  prep: 'study preparation review practice',
  qa: 'testing quality assurance test',
  repo: 'repository git codebase',
  sec: 'security vulnerability encryption auth',
  sql: 'database postgres query table index',
  stats: 'statistics probability regression distribution',
  ts: 'typescript javascript types',
  ui: 'interface layout design component frontend',
  ux: 'usability user experience design'
});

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

function cleanSnippetText(text, maxLen = 320) {
  if (!text) return '';
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Expands terse user task abbreviations into clearer domain keywords.
 */
export function expandTaskText(text) {
  const raw = String(text || '').trim();
  if (!raw) return '';
  const tokens = raw.toLowerCase().split(/[^a-z0-9_+#.-]+/).filter(Boolean);
  const expansions = [];
  const seen = new Set(tokens);
  for (const token of tokens) {
    const expanded = TASK_ABBREVIATIONS[token];
    if (expanded) {
      for (const word of expanded.split(/\s+/)) {
        if (word && !seen.has(word)) {
          seen.add(word);
          expansions.push(word);
        }
      }
    }
  }
  return expansions.length > 0 ? `${raw} [${expansions.join(', ')}]` : raw;
}

/**
 * Builds a concise task brief with abbreviation expansion for small models.
 */
export function buildTaskBrief(tasks) {
  const active = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.completed && String(t.title || t.text || '').trim())
    .slice(0, 6);

  if (active.length === 0) {
    return 'No specific tasks listed. Allow general productivity/reference sites and block entertainment feeds.';
  }

  return active
    .map((t, idx) => `${idx + 1}. ${expandTaskText(t.title || t.text)}`)
    .join('\n');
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
export function buildPageBrief(pageContext, tier1Signals = null) {
  const ctx = pageContext || {};
  const headings = Array.isArray(ctx.headings) ? ctx.headings.filter(Boolean).slice(0, 4) : [];
  const lines = [
    `Hostname: ${ctx.hostname || 'unknown'}`,
    `URL Intent: ${extractUrlIntent(ctx.url)}`,
    `Title: ${cleanSnippetText(ctx.ogTitle || ctx.title || '(none)', 140)}`,
    ctx.siteName ? `Site: ${cleanSnippetText(ctx.siteName, 60)}` : null,
    ctx.ogType ? `Type: ${cleanSnippetText(ctx.ogType, 40)}` : null,
    ctx.author ? `Author: ${cleanSnippetText(ctx.author, 60)}` : null,
    ctx.keywords ? `Keywords: ${cleanSnippetText(ctx.keywords, 120)}` : null,
    ctx.description ? `Description: ${cleanSnippetText(ctx.description, 200)}` : null,
    headings.length > 0 ? `Headings: ${cleanSnippetText(headings.join(' | '), 180)}` : null,
    ctx.snippet ? `Content: ${cleanSnippetText(ctx.snippet, 300)}` : null
  ].filter(Boolean);

  if (tier1Signals && typeof tier1Signals === 'object') {
    const signalParts = [];
    if (tier1Signals.domainPrior) signalParts.push(`prior=${tier1Signals.domainPrior}`);
    if (typeof tier1Signals.taskRelevance === 'number') {
      signalParts.push(
        tier1Signals.taskRelevance > 0
          ? `taskOverlap=${tier1Signals.taskRelevance.toFixed(2)}`
          : 'taskOverlap=none'
      );
    }
    if (typeof tier1Signals.distractionSignal === 'number' && tier1Signals.distractionSignal >= 0.20) {
      signalParts.push(`distraction=${tier1Signals.distractionSignal.toFixed(2)}`);
    }
    if (tier1Signals.mixedSignals) signalParts.push('mixedSignals=true');
    if (tier1Signals.taskExplicitlyMentionsSite) signalParts.push('taskMentionsSite=true');
    if (Array.isArray(tier1Signals.matchedTaskTokens) && tier1Signals.matchedTaskTokens.length > 0) {
      signalParts.push(`matchedTokens=${tier1Signals.matchedTaskTokens.slice(0, 5).join(',')}`);
    }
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
export function buildSmallModelPrompt(pageContext, tasks, strictness = 'balanced', tier1Signals = null) {
  const strictGuide =
    strictness === 'strict'
      ? 'STRICT: allow ONLY if relation is directly_supports or an indispensable work tool for an active task; block unrelated_topic and neutral_utility.'
      : strictness === 'relaxed'
        ? 'RELAXED: allow directly_supports, reference_or_tool, neutral_utility, and mild tangents; block entertainment_or_feed and clickbait.'
        : 'BALANCED: allow directly_supports, reference_or_tool, and neutral_utility; block entertainment_or_feed and unrelated_topic distractions.';

  const systemPrompt = [
    'You are Lockin, a task-adaptive webpage relevance classifier for focus sessions.',
    'Task-First Adaptive rule: Judge every webpage strictly relative to ACTIVE USER TASKS.',
    'A normally leisure, gaming, comics, social, or shopping site MUST be directly_supports -> allow when an active task explicitly involves researching, studying, analyzing, building for, or working on that topic or site.',
    'Any page unrelated to the active tasks (off-topic hobbies, comics, games, stores, news, or unrelated articles) MUST be unrelated_topic or entertainment_or_feed -> block in balanced/strict modes.',
    strictGuide,
    'Use reasoning-first fields in exact JSON:',
    '{"page_topic":"...","matched_task":"task or none","relation":"directly_supports|reference_or_tool|neutral_utility|unrelated_topic|entertainment_or_feed","verdict":"allow|block","confidence":0.0,"reason":"..."}',
    'Relation mapping:',
    '- directly_supports -> allow (directly teaches, documents, hosts code, or runs work for an active task)',
    '- reference_or_tool -> allow (technical docs, repo, paper, calculator, IDE, or dictionary used for work)',
    '- neutral_utility -> allow in balanced/relaxed; block in strict (harmless utility like settings/search)',
    '- unrelated_topic -> block in strict/balanced (topically off-task article, hobby news, or off-topic leisure/media/shopping)',
    '- entertainment_or_feed -> block (shorts, memes, pranks, drama, gaming stream, fiction, comics/manga, streaming media, clickbait, social feed)',
    'Contrast rule: A coding/tech prank, gaming mod, or viral stream on a programming task is entertainment_or_feed -> block, NOT directly_supports.',
    'Unrecognized domain rule: Leisure, fiction, comics, entertainment, streaming, or gaming publishers unrelated to active tasks are entertainment_or_feed or unrelated_topic -> block, NEVER neutral_utility.',
    'Output raw JSON only. No markdown fences. No <think> tags.'
  ].join('\n');

  const userPrompt = [
    'ACTIVE USER TASKS:',
    buildTaskBrief(tasks),
    '',
    'WEBPAGE SIGNALS:',
    buildPageBrief(pageContext, tier1Signals),
    '',
    'Return JSON now.'
  ].join('\n');

  return { systemPrompt, userPrompt };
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

/**
 * Parses either structured small-model output or legacy minimal JSON verdicts.
 */
export function parseSmallModelOutput(rawText, strictness = 'balanced') {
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

      return {
        verdict,
        confidence,
        category: categoryFromRelation(relation, verdict, parsed.category),
        reason: typeof parsed.reason === 'string' && parsed.reason.trim()
          ? cleanSnippetText(parsed.reason, 180)
          : pageTopic
            ? `${pageTopic} (${relation || verdict}).`
            : 'Classified by on-device model.',
        pageTopic,
        matchedTask,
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
  if (!relation) {
    return out;
  }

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

  return out;
}
