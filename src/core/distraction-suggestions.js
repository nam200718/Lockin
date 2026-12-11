/**
 * Pure Top-K distraction suggestion engine.
 * Aggregates local browser history visits, excludes work/edu/search/internal/allowlisted domains,
 * and falls back to curated student distraction suggestions when history is empty or unavailable.
 */

import {
  DISTRACTION_DOMAINS,
  DUAL_USE_DOMAINS,
  getDomainPrior,
  isSystemOrInternalUrl,
  matchesDomainList,
  normalizeHostname
} from '../classifier/domain-rules.js';

export const DEFAULT_TOP_K = 8;
export const DEFAULT_HISTORY_WINDOW_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const FALLBACK_DISTRACTION_SUGGESTIONS = Object.freeze([
  Object.freeze({ domain: 'tiktok.com', category: 'Short video', prior: 'distraction' }),
  Object.freeze({ domain: 'instagram.com', category: 'Social media', prior: 'distraction' }),
  Object.freeze({ domain: 'facebook.com', category: 'Social media', prior: 'distraction' }),
  Object.freeze({ domain: 'netflix.com', category: 'Streaming', prior: 'distraction' }),
  Object.freeze({ domain: 'twitch.tv', category: 'Streaming', prior: 'distraction' }),
  Object.freeze({ domain: 'youtube.com', category: 'Video', prior: 'dual-use' }),
  Object.freeze({ domain: 'reddit.com', category: 'Community', prior: 'dual-use' }),
  Object.freeze({ domain: 'x.com', category: 'Social media', prior: 'dual-use' })
]);

const DOMAIN_ALIASES = Object.freeze({
  'm.youtube.com': 'youtube.com',
  'youtu.be': 'youtube.com',
  'old.reddit.com': 'reddit.com',
  'twitter.com': 'x.com',
  'fb.com': 'facebook.com',
  'hbomax.com': 'max.com'
});

const CATEGORY_BY_DOMAIN = Object.freeze({
  'tiktok.com': 'Short video',
  'instagram.com': 'Social media',
  'facebook.com': 'Social media',
  'snapchat.com': 'Social media',
  'pinterest.com': 'Social media',
  'threads.net': 'Social media',
  'twitch.tv': 'Streaming',
  'kick.com': 'Streaming',
  'netflix.com': 'Streaming',
  'hulu.com': 'Streaming',
  'disneyplus.com': 'Streaming',
  'primevideo.com': 'Streaming',
  'max.com': 'Streaming',
  'crunchyroll.com': 'Streaming',
  '9gag.com': 'Entertainment',
  'buzzfeed.com': 'Entertainment',
  'tmz.com': 'Entertainment',
  'boredpanda.com': 'Entertainment',
  'dailymail.co.uk': 'Entertainment',
  'ladbible.com': 'Entertainment',
  'unilad.com': 'Entertainment',
  'espn.com': 'Sports',
  'bleacherreport.com': 'Sports',
  'ign.com': 'Gaming',
  'kotaku.com': 'Gaming',
  'pcgamer.com': 'Gaming',
  'gamespot.com': 'Gaming',
  'store.steampowered.com': 'Gaming',
  'epicgames.com': 'Gaming',
  'roblox.com': 'Gaming',
  'chess.com': 'Gaming',
  'lichess.org': 'Gaming',
  'amazon.com': 'Shopping',
  'ebay.com': 'Shopping',
  'temu.com': 'Shopping',
  'shein.com': 'Shopping',
  'aliexpress.com': 'Shopping',
  'etsy.com': 'Shopping',
  'craigslist.org': 'Shopping',
  'youtube.com': 'Video',
  'vimeo.com': 'Video',
  'reddit.com': 'Community',
  'news.ycombinator.com': 'Community',
  'quora.com': 'Community',
  'x.com': 'Social media',
  'linkedin.com': 'Social media',
  'discord.com': 'Chat',
  'medium.com': 'Reading',
  'substack.com': 'Reading',
  'wikipedia.org': 'Reading',
  'dev.to': 'Reading',
  'hashnode.com': 'Reading'
});

function clampTopK(rawTopK) {
  const num = Number(rawTopK);
  if (!Number.isFinite(num)) return DEFAULT_TOP_K;
  return Math.max(1, Math.min(20, Math.floor(num)));
}

function clampWindowDays(rawDays) {
  const num = Number(rawDays);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_HISTORY_WINDOW_DAYS;
  return Math.max(1, Math.min(365, Math.floor(num)));
}

/**
 * Collapses subdomains and known aliases to a canonical root domain.
 * @param {string} hostname
 * @param {'distraction'|'dual-use'} prior
 * @returns {string}
 */
export function canonicalizeSuggestionDomain(hostname, prior) {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return '';
  const list = prior === 'distraction' ? DISTRACTION_DOMAINS : DUAL_USE_DOMAINS;
  const matched = matchesDomainList(normalized, list) || normalized;
  return DOMAIN_ALIASES[matched] || matched;
}

/**
 * Returns a concise human-readable category for a suggested domain.
 * @param {string} domain
 * @param {'distraction'|'dual-use'} prior
 * @returns {string}
 */
export function getSuggestionCategory(domain, prior) {
  const normalized = normalizeHostname(domain);
  if (CATEGORY_BY_DOMAIN[normalized]) {
    return CATEGORY_BY_DOMAIN[normalized];
  }
  return prior === 'dual-use' ? 'Dual-use' : 'Entertainment';
}

/**
 * Builds curated fallback suggestions filtered against allowlists and annotated against blocklists.
 * @param {object} [options]
 */
export function buildFallbackSuggestions({
  topK = DEFAULT_TOP_K,
  alwaysAllowDomains = [],
  alwaysBlockDomains = [],
  windowDays = DEFAULT_HISTORY_WINDOW_DAYS,
  scannedItems = 0
} = {}) {
  const k = clampTopK(topK);
  const safeWindowDays = clampWindowDays(windowDays);
  const suggestions = [];

  for (const entry of FALLBACK_DISTRACTION_SUGGESTIONS) {
    if (matchesDomainList(entry.domain, alwaysAllowDomains)) continue;
    const alreadyBlocked = Boolean(matchesDomainList(entry.domain, alwaysBlockDomains));
    suggestions.push({
      domain: entry.domain,
      category: entry.category,
      prior: entry.prior,
      visits: 0,
      pageCount: 0,
      lastVisitTime: null,
      score: 0,
      alreadyBlocked,
      defaultChecked: !alreadyBlocked && entry.prior === 'distraction'
    });
    if (suggestions.length >= k) break;
  }

  return {
    source: 'fallback',
    windowDays: safeWindowDays,
    scannedItems,
    suggestions
  };
}

/**
 * Computes ranked Top-K distraction suggestions from browser history items.
 * @param {Array<{url?: string, visitCount?: number, typedCount?: number, lastVisitTime?: number}>} historyItems
 * @param {object} [options]
 */
export function computeTopKDistractions(historyItems, options = {}) {
  const {
    topK = DEFAULT_TOP_K,
    windowDays = DEFAULT_HISTORY_WINDOW_DAYS,
    now = Date.now(),
    alwaysAllowDomains = [],
    alwaysBlockDomains = [],
    fallbackOnEmpty = true
  } = options;

  const k = clampTopK(topK);
  const safeWindowDays = clampWindowDays(windowDays);
  const windowMs = safeWindowDays * MS_PER_DAY;
  const cutoffMs = now - windowMs;
  const items = Array.isArray(historyItems) ? historyItems : [];
  const scannedItems = items.length;

  const byDomain = new Map();

  for (const item of items) {
    if (!item || typeof item.url !== 'string') continue;
    if (isSystemOrInternalUrl(item.url)) continue;

    const hostname = normalizeHostname(item.url);
    if (!hostname) continue;

    const rawLastVisit = item.lastVisitTime;
    const hasFiniteLastVisit = rawLastVisit !== null && rawLastVisit !== undefined && Number.isFinite(Number(rawLastVisit));
    const lastVisitTime = hasFiniteLastVisit ? Number(rawLastVisit) : now;
    if (hasFiniteLastVisit && lastVisitTime < cutoffMs) continue;

    const prior = getDomainPrior(hostname);
    if (prior !== 'distraction' && prior !== 'dual-use') continue;

    const canonical = canonicalizeSuggestionDomain(hostname, prior);
    if (!canonical) continue;
    if (matchesDomainList(canonical, alwaysAllowDomains)) continue;

    const visits = Math.max(1, Number(item.visitCount) || 0);
    const typedVisits = Math.max(0, Number(item.typedCount) || 0);

    const existing = byDomain.get(canonical);
    if (existing) {
      existing.visits += visits;
      existing.typedVisits += typedVisits;
      existing.pageCount += 1;
      existing.lastVisitTime = Math.max(existing.lastVisitTime, lastVisitTime);
    } else {
      byDomain.set(canonical, {
        domain: canonical,
        prior,
        visits,
        typedVisits,
        pageCount: 1,
        lastVisitTime
      });
    }
  }

  const ranked = [];
  for (const entry of byDomain.values()) {
    const ageRatio = Math.min(1, Math.max(0, (now - entry.lastVisitTime) / windowMs));
    const recencyFactor = 1 - 0.35 * ageRatio;
    const score = (entry.visits + entry.typedVisits * 0.5) * recencyFactor;
    ranked.push({
      ...entry,
      score
    });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.visits !== a.visits) return b.visits - a.visits;
    if (b.lastVisitTime !== a.lastVisitTime) return b.lastVisitTime - a.lastVisitTime;
    return a.domain.localeCompare(b.domain);
  });

  const topEntries = ranked.slice(0, k);
  if (topEntries.length === 0 && fallbackOnEmpty) {
    return buildFallbackSuggestions({
      topK: k,
      alwaysAllowDomains,
      alwaysBlockDomains,
      windowDays: safeWindowDays,
      scannedItems
    });
  }

  const suggestions = topEntries.map((entry) => {
    const alreadyBlocked = Boolean(matchesDomainList(entry.domain, alwaysBlockDomains));
    return {
      domain: entry.domain,
      category: getSuggestionCategory(entry.domain, entry.prior),
      prior: entry.prior,
      visits: entry.visits,
      pageCount: entry.pageCount,
      lastVisitTime: entry.lastVisitTime,
      score: Number(entry.score.toFixed(2)),
      alreadyBlocked,
      defaultChecked: !alreadyBlocked && entry.prior === 'distraction'
    };
  });

  return {
    source: 'history',
    windowDays: safeWindowDays,
    scannedItems,
    suggestions
  };
}

/**
 * Normalizes and merges new domains into an existing blocklist without duplicates.
 * @param {string[]} existingDomains
 * @param {string[]} domainsToAdd
 * @returns {{ nextDomains: string[], addedDomains: string[] }}
 */
export function mergeBlockedDomains(existingDomains = [], domainsToAdd = []) {
  const nextDomains = [];
  const seen = new Set();

  for (const raw of Array.isArray(existingDomains) ? existingDomains : []) {
    const normalized = normalizeHostname(String(raw || ''));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    nextDomains.push(normalized);
  }

  const addedDomains = [];
  for (const raw of Array.isArray(domainsToAdd) ? domainsToAdd : []) {
    const normalized = normalizeHostname(String(raw || ''));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    nextDomains.push(normalized);
    addedDomains.push(normalized);
  }

  return { nextDomains, addedDomains };
}
