import { getDomainPrior } from './domain-rules.js';
import { TASK_ABBREVIATIONS } from './harness.js';

const UNIVERSAL_WORK_DOMAINS = new Set([
  'docs.google.com', 'sheets.google.com', 'slides.google.com', 'drive.google.com',
  'calendar.google.com', 'mail.google.com', 'notion.so', 'overleaf.com',
  'scholar.google.com', 'chatgpt.com', 'claude.ai', 'gemini.google.com', 'perplexity.ai'
]);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'how', 'i', 'in', 'is', 'it', 'my', 'of', 'on', 'or', 'that', 'the', 'this',
  'to', 'use', 'using', 'with', 'work', 'task', 'finish', 'complete', 'do',
  'make', 'get', 'new', 'page', 'home', 'watch', 'video', 'videos', 'com', 'org', 'net'
]);

const TOPIC_CLUSTERS = {
  software: [
    'code', 'coding', 'program', 'programming', 'software', 'bug', 'debug', 'debugging',
    'refactor', 'api', 'backend', 'frontend', 'fullstack', 'algorithm', 'architecture',
    'git', 'github', 'repo', 'pull', 'commit', 'unit', 'test', 'testing', 'typescript',
    'javascript', 'python', 'rust', 'golang', 'java', 'cpp', 'node', 'react', 'nextjs',
    'vue', 'svelte', 'sql', 'database', 'postgres', 'redis', 'graphql', 'rest', 'sdk',
    'cli', 'compiler', 'terminal', 'linux', 'bash', 'extension', 'manifest', 'chrome'
  ],
  data_ai: [
    'data', 'analytics', 'machine', 'learning', 'ml', 'ai', 'llm', 'model', 'train',
    'training', 'dataset', 'pandas', 'numpy', 'pytorch', 'tensorflow', 'jupyter',
    'notebook', 'statistics', 'regression', 'benchmark', 'eval', 'prompt', 'embedding',
    'vector', 'rag', 'inference', 'gemini', 'ollama'
  ],
  design: [
    'design', 'ui', 'ux', 'figma', 'wireframe', 'prototype', 'typography', 'layout',
    'palette', 'accessibility', 'a11y', 'css', 'tailwind', 'grid', 'flexbox', 'svg',
    'icon', 'brand', 'mockup', 'component', 'animation', 'responsive'
  ],
  writing: [
    'write', 'writing', 'essay', 'report', 'document', 'documentation', 'docs', 'blog',
    'article', 'draft', 'edit', 'editing', 'proposal', 'spec', 'rfc', 'readme', 'paper',
    'thesis', 'journal', 'citation', 'bibliography', 'outline', 'summarize', 'notes'
  ],
  academic: [
    'study', 'studying', 'lecture', 'course', 'homework', 'assignment', 'exam', 'quiz',
    'calculus', 'algebra', 'physics', 'chemistry', 'biology', 'history', 'economics',
    'research', 'theorem', 'proof', 'flashcard', 'textbook', 'syllabus', 'university'
  ],
  business: [
    'finance', 'budget', 'invoice', 'spreadsheet', 'excel', 'accounting', 'tax',
    'strategy', 'roadmap', 'okr', 'kpi', 'metrics', 'presentation', 'deck', 'slide',
    'meeting', 'client', 'contract', 'marketing', 'seo', 'campaign', 'copywriting',
    'analytics', 'crm', 'sales', 'product', 'launch'
  ],
  devops: [
    'docker', 'kubernetes', 'k8s', 'terraform', 'aws', 'gcp', 'azure', 'cloud',
    'ci', 'cd', 'pipeline', 'deploy', 'deployment', 'nginx', 'server', 'monitoring',
    'prometheus', 'grafana', 'security', 'auth', 'oauth', 'ssl', 'dns'
  ],
  media: [
    'video', 'audio', 'podcast', 'premiere', 'davinci', 'aftereffects', 'blender',
    '3d', 'render', 'color', 'grading', 'sound', 'music', 'production', 'thumbnail'
  ]
};

const DISTRACTION_PATH_REGEX = /(\/shorts\/|\/reels\/|\/reel\/|\/explore\b|\/trending\b|\/gaming\b|\/memes?\b|\/funny\b|\/r\/(memes|funny|dankmemes|gaming|videos|aww|shitposting|teenagers|askreddit|pics|gifs|celebrities|gossip)\b|\/feed\b|\/foryou\b|\/watch\b(?!\?v=))/i;

const DISTRACTION_TEXT_KEYWORDS = new Set([
  'meme', 'memes', 'prank', 'pranks', 'drama', 'gossip', 'celebrity', 'reaction',
  'unboxing', 'haul', 'vlog', 'mukbang', 'stream', 'livestream', 'highlights',
  'trailer', 'episode', 'season', 'spoiler', 'funny', 'fail', 'fails', 'compilation',
  'tiktok', 'shorts', 'reels', 'giveaway', 'loot', 'ranked', 'speedrun', 'playthrough',
  'gameplay', 'fortnite', 'valorant', 'minecraft', 'league', 'shooter', 'esports',
  'fps', 'mmorpg', 'battlepass', 'skins', 'matchmaking', 'shop', 'deal', 'deals',
  'discount', 'cart', 'checkout', 'wishlist', 'bestseller', 'horoscope', 'astrology',
  'tabloid', 'clickbait', 'shocking', 'youwontbelieve'
]);

const WORK_TEXT_KEYWORDS = new Set([
  'documentation', 'docs', 'reference', 'api', 'tutorial', 'guide', 'course',
  'lecture', 'workshop', 'crashcourse', 'repository', 'issue', 'pullrequest', 'commit',
  'syntax', 'example', 'implementation', 'algorithm', 'debugging', 'error', 'fix',
  'architecture', 'benchmark', 'specification', 'whitepaper', 'research', 'journal',
  'dataset', 'dashboard', 'terminal', 'deployment', 'configuration',
  'tsconfig', 'webpack', 'vite', 'eslint', 'python', 'javascript', 'typescript',
  'sql', 'postgres', 'docker', 'kubernetes', 'terraform', 'css', 'html', 'react',
  'figma', 'spreadsheet', 'invoice', 'roadmap'
]);

// Build reverse index from keyword -> cluster names
const KEYWORD_TO_CLUSTERS = new Map();
for (const [cluster, words] of Object.entries(TOPIC_CLUSTERS)) {
  for (const w of words) {
    if (!KEYWORD_TO_CLUSTERS.has(w)) KEYWORD_TO_CLUSTERS.set(w, new Set());
    KEYWORD_TO_CLUSTERS.get(w).add(cluster);
  }
}

export function stemToken(token) {
  if (token.length <= 4) return token;
  return token
    .replace(/(ingly|edly|ation|ment|ness|able|ible|ing|ies|ied|ers|est|ed|es|ly|s)$/i, (m) => {
      if (m === 'ies' || m === 'ied') return 'y';
      return '';
    });
}

export function tokenize(text) {
  if (!text || typeof text !== 'string') return [];
  const raw = text
    .toLowerCase()
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[^a-z0-9]+/g)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));

  const out = [];
  for (const t of raw) {
    out.push(t);
    const stemmed = stemToken(t);
    if (stemmed && stemmed !== t && stemmed.length >= 2) {
      out.push(stemmed);
    }
  }
  return out;
}

function getTaskProfile(tasks) {
  const activeTexts = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && !t.completed && (t.text || t.title))
    .map((t) => String(t.text || t.title));

  const joined = activeTexts.join(' ');
  const tokens = new Set(tokenize(joined));

  for (const token of Array.from(tokens)) {
    const expanded = TASK_ABBREVIATIONS[token];
    if (expanded) {
      for (const word of tokenize(expanded)) {
        tokens.add(word);
      }
    }
  }

  const clusters = new Set();

  for (const token of tokens) {
    const matched = KEYWORD_TO_CLUSTERS.get(token);
    if (matched) {
      for (const c of matched) clusters.add(c);
    }
  }

  return {
    rawJoined: joined.toLowerCase(),
    tokens,
    clusters
  };
}

function isBareDualUseHome(parsedUrl, prior) {
  if (prior !== 'dual-use' || !parsedUrl) return false;
  const path = parsedUrl.pathname.replace(/\/+$/, '');
  const hasSearchQuery = Boolean(parsedUrl.searchParams.get('search_query') || parsedUrl.searchParams.get('q'));
  if (hasSearchQuery) return false;
  return path === '' || path === '/home' || path === '/feed' || path === '/explore';
}

/**
 * Tier 1: Fast zero-dependency local semantic + heuristic classifier.
 * Runs synchronously in <1ms with $0 cloud bill.
 *
 * @param {{ url: string, hostname: string, title?: string, description?: string, headings?: string[], snippet?: string }} pageContext
 * @param {Array} tasks
 * @param {{ strictness?: 'strict'|'balanced'|'relaxed' }} [options]
 */
export function classifyLocally(pageContext, tasks = [], options = {}) {
  const strictness = options.strictness || 'balanced';
  const urlStr = String(pageContext?.url || '');
  const hostname = String(pageContext?.hostname || '').toLowerCase().replace(/^www\./, '');
  const prior = getDomainPrior(hostname);

  let parsedUrl = null;
  try {
    parsedUrl = new URL(urlStr.includes('://') ? urlStr : `https://${hostname}`);
  } catch {
    parsedUrl = null;
  }

  const taskProfile = getTaskProfile(tasks);
  const hostBrand = hostname.split('.')[0] || '';
  const taskExplicitlyMentionsSite =
    (hostBrand.length >= 3 && taskProfile.tokens.has(hostBrand)) ||
    (hostname.length >= 4 && taskProfile.rawJoined.includes(hostname));

  // Clear auth pages are always safe
  if (prior === 'auth') {
    return {
      verdict: 'allow',
      confidence: 0.99,
      reason: 'Authentication / sign-in domain required for work tools.',
      category: 'auth',
      engine: 'local-heuristic',
      needsAI: false
    };
  }

  const fullPageText = [
    hostname,
    parsedUrl ? `${parsedUrl.pathname} ${parsedUrl.search}` : '',
    pageContext?.title || '',
    pageContext?.ogTitle || '',
    pageContext?.siteName || '',
    pageContext?.keywords || '',
    pageContext?.description || '',
    Array.isArray(pageContext?.headings) ? pageContext.headings.join(' ') : '',
    pageContext?.snippet || ''
  ].join(' ');

  const pageTokens = tokenize(fullPageText);
  const pageTokenSet = new Set(pageTokens);

  // Measure overlap with user's To-Do tasks
  let directOverlap = 0;
  const matchedTaskTokens = [];
  for (const t of taskProfile.tokens) {
    if (pageTokenSet.has(t)) {
      directOverlap += 1;
      matchedTaskTokens.push(t);
    }
  }

  // Measure overlap with task's expanded work topic clusters
  let clusterOverlap = 0;
  for (const cluster of taskProfile.clusters) {
    const words = TOPIC_CLUSTERS[cluster] || [];
    for (const w of words) {
      if (pageTokenSet.has(w)) {
        clusterOverlap += 1;
      }
    }
  }

  const taskRelevance = Math.min(1, directOverlap * 0.25 + Math.min(4, clusterOverlap) * 0.12);

  let workHits = 0;
  let distractionHits = 0;
  for (const token of pageTokenSet) {
    if (WORK_TEXT_KEYWORDS.has(token)) workHits += 1;
    if (DISTRACTION_TEXT_KEYWORDS.has(token) && !taskProfile.tokens.has(token)) {
      distractionHits += 1;
    }
  }

  let hostnameDistractionHit = false;
  for (const kw of DISTRACTION_TEXT_KEYWORDS) {
    if (kw.length >= 5 && !taskProfile.tokens.has(kw) && hostname.includes(kw)) {
      hostnameDistractionHit = true;
      if (!pageTokenSet.has(kw)) {
        distractionHits += 1;
      }
    }
  }

  const hasDistractionPath = parsedUrl ? DISTRACTION_PATH_REGEX.test(parsedUrl.pathname + parsedUrl.search) : false;
  const bareHome = isBareDualUseHome(parsedUrl, prior);
  const hasMeaningfulTitle = Boolean((pageContext?.title || '').trim().length >= 2);
  const hasPageSignal =
    hasMeaningfulTitle ||
    Boolean((pageContext?.description || '').trim().length >= 10) ||
    Boolean((pageContext?.snippet || '').trim().length >= 20) ||
    (Array.isArray(pageContext?.headings) && pageContext.headings.length > 0);

  const workSignal = Math.min(1, workHits * 0.18 + taskRelevance * 0.75);
  const distractionSignal = Math.min(
    1,
    distractionHits * 0.22 + (hasDistractionPath ? 0.55 : 0) + (bareHome ? 0.45 : 0)
  );
  const mixedSignals = workSignal >= 0.25 && distractionSignal >= 0.22;

  const signals = {
    domainPrior: prior || 'unknown',
    taskRelevance: Number(taskRelevance.toFixed(2)),
    workSignal: Number(workSignal.toFixed(2)),
    distractionSignal: Number(distractionSignal.toFixed(2)),
    hasDistractionPath,
    mixedSignals,
    taskExplicitlyMentionsSite,
    matchedTaskTokens: matchedTaskTokens.slice(0, 6)
  };

  // Strictness offsets
  const strictOffset = strictness === 'strict' ? -0.12 : strictness === 'relaxed' ? 0.12 : 0;

  // 1. Clear work domain
  if (prior === 'work') {
    const needsStrictTaskCheck =
      strictness === 'strict' &&
      taskProfile.tokens.size > 0 &&
      taskRelevance === 0 &&
      clusterOverlap === 0 &&
      !UNIVERSAL_WORK_DOMAINS.has(hostname) &&
      hasPageSignal;

    return {
      verdict: 'allow',
      confidence: needsStrictTaskCheck ? 0.72 : 0.94,
      reason: matchedTaskTokens.length > 0
        ? `Work platform relevant to your task (${matchedTaskTokens.slice(0, 3).join(', ')}).`
        : 'Recognized work & productivity domain.',
      category: 'work',
      engine: 'local-heuristic',
      needsAI: needsStrictTaskCheck,
      signals
    };
  }

  // 2. Clear distraction domain
  if (prior === 'distraction') {
    if (taskExplicitlyMentionsSite) {
      return {
        verdict: 'allow',
        confidence: 0.62,
        reason: `Your active task explicitly references ${hostname}; allowing for review (local AI can double-check).`,
        category: 'task-referenced',
        engine: 'local-heuristic',
        needsAI: true,
        signals
      };
    }

    const taskAlignedDistraction =
      directOverlap >= 1 && (directOverlap >= 2 || taskRelevance >= 0.25) && hasPageSignal;

    return {
      verdict: 'block',
      confidence: taskAlignedDistraction ? 0.76 : 0.96,
      reason: `${hostname} is categorized as a high-distraction entertainment, social, or shopping site.`,
      category: 'distraction',
      engine: 'local-heuristic',
      needsAI: taskAlignedDistraction,
      signals
    };
  }

  // 3. Dual-use platforms (YouTube, Reddit, X, Medium, etc.)
  if (prior === 'dual-use') {
    if (hasDistractionPath && !taskExplicitlyMentionsSite && taskRelevance < 0.35) {
      return {
        verdict: 'block',
        confidence: 0.90,
        reason: `Feed/shorts/meme section on ${hostname} is distracting during focus time.`,
        category: 'distraction-feed',
        engine: 'local-heuristic',
        needsAI: false,
        signals
      };
    }

    if (bareHome && !taskExplicitlyMentionsSite) {
      return {
        verdict: 'block',
        confidence: strictness === 'relaxed' ? 0.72 : 0.86,
        reason: `Unfiltered home feed on ${hostname} invites rabbit-hole scrolling; open a specific work link or search directly.`,
        category: 'distraction-feed',
        engine: 'local-heuristic',
        needsAI: strictness === 'relaxed',
        signals
      };
    }

    // Score content relevance vs distraction
    const netScore = taskRelevance * 1.15 + workSignal * 0.55 - distractionSignal * 1.05 + strictOffset;

    if (netScore >= 0.38 && distractionSignal < 0.35) {
      const conf = Math.min(0.92, 0.68 + netScore * 0.35);
      return {
        verdict: 'allow',
        confidence: Number(conf.toFixed(2)),
        reason: matchedTaskTokens.length > 0
          ? `Content on ${hostname} aligns with your task (${matchedTaskTokens.slice(0, 3).join(', ')}).`
          : `Technical/work-oriented content detected on ${hostname}.`,
        category: 'work-content',
        engine: 'local-heuristic',
        needsAI: hasPageSignal && (mixedSignals || conf < 0.88),
        signals
      };
    }

    if (netScore <= -0.15 || distractionSignal >= 0.45) {
      const conf = Math.min(0.92, 0.70 + Math.abs(netScore) * 0.35);
      return {
        verdict: 'block',
        confidence: Number(conf.toFixed(2)),
        reason: `Page on ${hostname} appears off-task or entertainment-focused relative to your To-Do list.`,
        category: 'off-task',
        engine: 'local-heuristic',
        needsAI: hasPageSignal && (mixedSignals || conf < 0.88),
        signals
      };
    }

    // Ambiguous dual-use page -> ask Tier 2 local LLM if available
    const fallbackVerdict = strictness === 'relaxed' ? 'allow' : 'block';
    return {
      verdict: fallbackVerdict,
      confidence: 0.55,
      reason: fallbackVerdict === 'block'
        ? `Unclear work relevance on ${hostname}; blocked by default to protect focus.`
        : `Unclear relevance on ${hostname}; allowed under relaxed mode.`,
      category: 'ambiguous',
      engine: 'local-heuristic',
      needsAI: hasPageSignal || Boolean(parsedUrl?.pathname && parsedUrl.pathname.length > 2),
      signals
    };
  }

  // 4. Unknown domain (not in curated lists)
  const netUnknown = taskRelevance * 1.1 + workSignal * 0.6 - distractionSignal * 1.1 + strictOffset;

  if (distractionSignal >= 0.45 && taskRelevance < 0.25) {
    return {
      verdict: 'block',
      confidence: 0.84,
      reason: `Distracting signals detected on ${hostname} with low relevance to your active tasks.`,
      category: 'distraction',
      engine: 'local-heuristic',
      needsAI: hasPageSignal,
      signals
    };
  }

  if (distractionSignal >= 0.22 && taskRelevance === 0 && workHits === 0) {
    return {
      verdict: 'block',
      confidence: 0.76,
      reason: `Distracting signals detected on ${hostname} with no relevance to your active tasks.`,
      category: 'distraction',
      engine: 'local-heuristic',
      needsAI: true,
      signals
    };
  }

  if (taskRelevance >= 0.25 || ((workSignal >= 0.32 || netUnknown >= 0.25) && distractionSignal < 0.20)) {
    const conf = Math.min(0.88, Number((0.68 + Math.max(0, netUnknown) * 0.3).toFixed(2)));
    return {
      verdict: 'allow',
      confidence: conf,
      reason: matchedTaskTokens.length > 0
        ? `Page matches your task keywords (${matchedTaskTokens.slice(0, 3).join(', ')}).`
        : `Appears to be informational or work-related content.`,
      category: 'work-inferred',
      engine: 'local-heuristic',
      needsAI: hasPageSignal && (mixedSignals || taskRelevance < 0.45 || conf < 0.88),
      signals
    };
  }

  // In strict mode, unknown unverified pages can trigger AI check; in balanced/relaxed, allow neutral unknown sites unless AI flags them
  const defaultUnknownVerdict = strictness === 'strict' && !hasPageSignal ? 'block' : 'allow';
  return {
    verdict: defaultUnknownVerdict,
    confidence: 0.60,
    reason: defaultUnknownVerdict === 'allow'
      ? 'No strong distraction signals detected.'
      : 'Strict mode requires verified work relevance.',
    category: 'unknown',
    engine: 'local-heuristic',
    needsAI: hasPageSignal || hostnameDistractionHit || distractionSignal >= 0.22,
    signals
  };
}
