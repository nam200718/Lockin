import { getDomainPrior } from './domain-rules.js';

const UNIVERSAL_WORK_DOMAINS = new Set([
  'docs.google.com', 'sheets.google.com', 'slides.google.com', 'drive.google.com',
  'calendar.google.com', 'mail.google.com', 'notion.so', 'overleaf.com',
  'scholar.google.com', 'chatgpt.com', 'claude.ai', 'gemini.google.com', 'perplexity.ai',
  'instructure.com', 'classroom.google.com', 'blackboard.com', 'schoology.com',
  'gradescope.com', 'brightspace.com', 'd2l.com', 'moodle.org', 'piazza.com',
  'edstem.org', 'desmos.com', 'wolframalpha.com'
]);

const UNIVERSAL_SUBDOMAIN_PREFIXES = ['canvas.', 'lms.', 'moodle.', 'courses.', 'classroom.'];

function isUniversalWorkOrAcademicDomain(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  if (!host) return false;
  if (host.endsWith('.edu') || host.includes('.ac.')) return true;
  if (UNIVERSAL_SUBDOMAIN_PREFIXES.some((prefix) => host.startsWith(prefix))) return true;
  if (UNIVERSAL_WORK_DOMAINS.has(host)) return true;
  for (const domain of UNIVERSAL_WORK_DOMAINS) {
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have',
  'how', 'i', 'in', 'is', 'it', 'my', 'of', 'on', 'or', 'that', 'the', 'this',
  'to', 'use', 'using', 'with', 'work', 'task', 'finish', 'complete', 'do',
  'make', 'get', 'new', 'page', 'home', 'watch', 'video', 'videos', 'com', 'org', 'net'
]);

const DISTRACTION_PATH_REGEX = /(\/shorts\/|\/reels\/|\/reel\/|\/explore\b|\/trending\b|\/gaming\b|\/memes?\b|\/funny\b|\/r\/(memes|funny|dankmemes|gaming|videos|aww|shitposting|teenagers|askreddit|pics|gifs|celebrities|gossip)\b|\/feed\b|\/foryou\b|\/watch\b(?!\?v=))/i;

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
    .normalize('NFC')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/gu)
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));

  const out = [];
  for (const t of raw) {
    out.push(t);
    if (/^[a-z]+$/.test(t)) {
      const stemmed = stemToken(t);
      if (stemmed && stemmed !== t && stemmed.length >= 2) {
        out.push(stemmed);
      }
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

  return {
    rawJoined: joined.toLowerCase(),
    tokens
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
 * Tier 1: Fast zero-dependency structural + direct task-overlap classifier.
 * Runs synchronously in <1ms with $0 cloud bill and zero hardcoded topic dictionaries.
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

  let directOverlap = 0;
  const matchedTaskTokens = [];
  for (const t of taskProfile.tokens) {
    if (pageTokenSet.has(t)) {
      directOverlap += 1;
      matchedTaskTokens.push(t);
    }
  }

  const taskRelevance = Math.min(1, directOverlap * 0.30);

  const hasDistractionPath = parsedUrl ? DISTRACTION_PATH_REGEX.test(parsedUrl.pathname + parsedUrl.search) : false;
  const bareHome = isBareDualUseHome(parsedUrl, prior);
  const hasMeaningfulTitle = Boolean((pageContext?.title || '').trim().length >= 2);
  const hasPageSignal =
    hasMeaningfulTitle ||
    Boolean((pageContext?.description || '').trim().length >= 10) ||
    Boolean((pageContext?.snippet || '').trim().length >= 20) ||
    (Array.isArray(pageContext?.headings) && pageContext.headings.length > 0);

  const workSignal = taskRelevance;
  const distractionSignal = Math.min(1, (hasDistractionPath ? 0.65 : 0) + (bareHome ? 0.45 : 0));
  const mixedSignals = taskRelevance >= 0.25 && distractionSignal >= 0.22;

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

  // 0. Search engine navigation utility (destinations evaluated when opened)
  if (prior === 'search') {
    return {
      verdict: 'allow',
      confidence: 0.92,
      reason: 'Search engine allowed; destination websites are evaluated when opened.',
      category: 'search-engine',
      engine: 'local-heuristic',
      needsAI: false,
      signals
    };
  }

  // 1. Clear work / academic domain
  if (prior === 'work') {
    const needsStrictTaskCheck =
      strictness === 'strict' &&
      taskProfile.tokens.size > 0 &&
      taskRelevance === 0 &&
      !isUniversalWorkOrAcademicDomain(hostname) &&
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
        reason: `Your active task explicitly references ${hostname}; allowing for review (Gemini Nano can verify).`,
        category: 'task-referenced',
        engine: 'local-heuristic',
        needsAI: true,
        signals
      };
    }

    const taskAlignedDistraction = directOverlap >= 1 && hasPageSignal;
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

    if (taskRelevance >= 0.30 && distractionSignal < 0.35) {
      const conf = Math.min(0.90, Number((0.68 + taskRelevance * 0.25).toFixed(2)));
      return {
        verdict: 'allow',
        confidence: conf,
        reason: `Content on ${hostname} aligns with your task (${matchedTaskTokens.slice(0, 3).join(', ')}).`,
        category: 'work-content',
        engine: 'local-heuristic',
        needsAI: hasPageSignal,
        signals
      };
    }

    // Ambiguous dual-use page -> ask Gemini Nano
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

  // 4. Unknown domain -> rely on structural signals or route directly to Gemini Nano
  if (distractionSignal >= 0.45 && taskRelevance < 0.25) {
    return {
      verdict: 'block',
      confidence: 0.84,
      reason: `Distracting URL structure detected on ${hostname} with low relevance to your active tasks.`,
      category: 'distraction',
      engine: 'local-heuristic',
      needsAI: hasPageSignal,
      signals
    };
  }

  if (taskRelevance >= 0.30) {
    const conf = Math.min(0.88, Number((0.68 + taskRelevance * 0.22).toFixed(2)));
    return {
      verdict: 'allow',
      confidence: conf,
      reason: `Page matches your task keywords (${matchedTaskTokens.slice(0, 3).join(', ')}).`,
      category: 'work-inferred',
      engine: 'local-heuristic',
      needsAI: hasPageSignal,
      signals
    };
  }

  const defaultUnknownVerdict = strictness === 'strict' && !hasPageSignal ? 'block' : 'allow';
  return {
    verdict: defaultUnknownVerdict,
    confidence: 0.60,
    reason: defaultUnknownVerdict === 'allow'
      ? 'No strong distraction signals detected.'
      : 'Strict mode requires verified work relevance.',
    category: 'unknown',
    engine: 'local-heuristic',
    needsAI: hasPageSignal,
    signals
  };
}
