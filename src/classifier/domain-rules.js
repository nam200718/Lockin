/**
 * Domain categorization rules and URL normalization helpers.
 */

export const AUTH_SAFE_DOMAINS = [
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'okta.com',
  'auth0.com',
  'duosecurity.com',
  'sso.godaddy.com'
];

export const WORK_DOMAINS = [
  'github.com',
  'gist.github.com',
  'gitlab.com',
  'bitbucket.org',
  'stackoverflow.com',
  'stackexchange.com',
  'developer.mozilla.org',
  'npmjs.com',
  'pypi.org',
  'crates.io',
  'pkg.go.dev',
  'docs.google.com',
  'sheets.google.com',
  'slides.google.com',
  'drive.google.com',
  'calendar.google.com',
  'mail.google.com',
  'notion.so',
  'linear.app',
  'atlassian.net',
  'jira.com',
  'confluence.com',
  'trello.com',
  'asana.com',
  'monday.com',
  'clickup.com',
  'figma.com',
  'miro.com',
  'canva.com',
  'slack.com',
  'teams.microsoft.com',
  'zoom.us',
  'meet.google.com',
  'vercel.com',
  'netlify.com',
  'render.com',
  'railway.app',
  'fly.io',
  'console.aws.amazon.com',
  'docs.aws.amazon.com',
  'console.cloud.google.com',
  'cloud.google.com',
  'portal.azure.com',
  'learn.microsoft.com',
  'overleaf.com',
  'arxiv.org',
  'scholar.google.com',
  'pubmed.ncbi.nlm.nih.gov',
  'coursera.org',
  'edx.org',
  'khanacademy.org',
  'instructure.com',
  'classroom.google.com',
  'blackboard.com',
  'schoology.com',
  'gradescope.com',
  'piazza.com',
  'edstem.org',
  'quizlet.com',
  'ankiweb.net',
  'desmos.com',
  'wolframalpha.com',
  'geogebra.org',
  'brightspace.com',
  'd2l.com',
  'moodle.org',
  'turnitin.com',
  'webassign.net',
  'cengage.com',
  'pearson.com',
  'colab.research.google.com',
  'jupyter.org',
  'leetcode.com',
  'hackerrank.com',
  'w3schools.com',
  'devdocs.io',
  'chatgpt.com',
  'claude.ai',
  'gemini.google.com',
  'perplexity.ai',
  'huggingface.co',
  'kaggle.com',
  'postman.com',
  'supabase.com',
  'stripe.com'
];

export const WORK_SUBDOMAIN_PREFIXES = [
  'docs.',
  'developer.',
  'developers.',
  'dev.',
  'api.',
  'console.',
  'portal.',
  'learn.',
  'study.',
  'wiki.',
  'support.',
  'status.',
  'dashboard.',
  'app.',
  'workspace.',
  'classroom.',
  'canvas.',
  'lms.',
  'moodle.',
  'courses.',
  'course.',
  'blackboard.',
  'grades.'
];

export const DISTRACTION_DOMAINS = [
  'tiktok.com',
  'instagram.com',
  'facebook.com',
  'fb.com',
  'snapchat.com',
  'pinterest.com',
  'threads.net',
  'twitch.tv',
  'kick.com',
  'netflix.com',
  'hulu.com',
  'disneyplus.com',
  'primevideo.com',
  'max.com',
  'hbomax.com',
  'crunchyroll.com',
  '9gag.com',
  'buzzfeed.com',
  'tmz.com',
  'boredpanda.com',
  'espn.com',
  'bleacherreport.com',
  'ign.com',
  'kotaku.com',
  'pcgamer.com',
  'gamespot.com',
  'store.steampowered.com',
  'epicgames.com',
  'roblox.com',
  'chess.com',
  'lichess.org',
  'amazon.com',
  'ebay.com',
  'temu.com',
  'shein.com',
  'aliexpress.com',
  'etsy.com',
  'craigslist.org',
  'dailymail.co.uk',
  'ladbible.com',
  'unilad.com'
];

export const DUAL_USE_DOMAINS = [
  'youtube.com',
  'youtu.be',
  'm.youtube.com',
  'reddit.com',
  'old.reddit.com',
  'x.com',
  'twitter.com',
  'medium.com',
  'substack.com',
  'wikipedia.org',
  'news.ycombinator.com',
  'linkedin.com',
  'quora.com',
  'discord.com',
  'dev.to',
  'hashnode.com',
  'vimeo.com'
];

export const SEARCH_ENGINE_DOMAINS = [
  'google.com',
  'bing.com',
  'duckduckgo.com',
  'search.brave.com',
  'kagi.com',
  'ecosia.org',
  'startpage.com',
  'search.yahoo.com'
];

/**
 * Extracts normalized lowercase hostname without leading `www.`.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeHostname(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    return parsed.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

/**
 * Validates that a URL uses http: or https: with a non-empty hostname.
 * Returns normalized href or '' for unsafe/invalid URLs (e.g., javascript:, data:, chrome:).
 * @param {string} rawUrl
 * @returns {string}
 */
export function sanitizeHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return parsed.href;
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * Checks if URL is browser-internal, local dev, or non-http(s).
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isSystemOrInternalUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return true;
  const lower = rawUrl.trim().toLowerCase();
  if (
    lower.startsWith('chrome://') ||
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('edge://') ||
    lower.startsWith('about:') ||
    lower.startsWith('devtools://') ||
    lower.startsWith('view-source:') ||
    lower.startsWith('file://') ||
    lower.startsWith('data:') ||
    lower.startsWith('blob:')
  ) {
    return true;
  }

  let parsed;
  try {
    parsed = new URL(lower);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }

  const host = parsed.hostname.replace(/^www\./, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.local');
}

/**
 * Matches hostname against exact domains or parent domains (e.g., `sub.github.com` matches `github.com`).
 * @param {string} hostname
 * @param {string[]} domainList
 * @returns {string|null}
 */
export function matchesDomainList(hostname, domainList) {
  if (!hostname || !Array.isArray(domainList) || domainList.length === 0) return null;
  const normalized = hostname.toLowerCase().replace(/^www\./, '');
  for (const rawEntry of domainList) {
    const entry = normalizeHostname(String(rawEntry || ''));
    if (!entry) continue;
    if (normalized === entry || normalized.endsWith(`.${entry}`)) {
      return entry;
    }
  }
  return null;
}

/**
 * Classifies a domain into its prior bucket: 'auth' | 'work' | 'distraction' | 'dual-use' | 'unknown'.
 * @param {string} hostname
 */
export function getDomainPrior(hostname) {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  if (!host) return 'unknown';

  if (matchesDomainList(host, AUTH_SAFE_DOMAINS)) return 'auth';
  if (matchesDomainList(host, DISTRACTION_DOMAINS)) return 'distraction';
  if (matchesDomainList(host, DUAL_USE_DOMAINS)) return 'dual-use';
  if (matchesDomainList(host, WORK_DOMAINS)) return 'work';
  if (SEARCH_ENGINE_DOMAINS.includes(host)) return 'search';

  if (WORK_SUBDOMAIN_PREFIXES.some((prefix) => host.startsWith(prefix))) {
    return 'work';
  }

  if (host.endsWith('.edu') || host.endsWith('.gov')) {
    return 'work';
  }

  return 'unknown';
}
