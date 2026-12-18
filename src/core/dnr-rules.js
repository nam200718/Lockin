/**
 * Pure Declarative Net Request (DNR) rule builder and blocked-URL parser.
 * Enables 0ms network-layer redirects for Always-Block and built-in distraction domains
 * during enforced focus phases.
 */

import {
  DISTRACTION_DOMAINS,
  matchesDomainList,
  normalizeHostname,
  sanitizeHttpUrl
} from '../classifier/domain-rules.js';
import { tokenize } from '../classifier/local-scorer.js';

export const DNR_RULE_ID_START = 1000;
export const MAX_DNR_BLOCK_RULES = 400;

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds an RE2-compatible regexFilter matching apex + subdomains + optional port + path.
 * @param {string} domain
 * @returns {string}
 */
export function buildDomainRegexFilter(domain) {
  const escaped = escapeRegex(normalizeHostname(domain));
  return `^https?://([^/?#]*\\.)?${escaped}(:[0-9]+)?(/.*)?$`;
}

/**
 * Matches local-scorer's taskExplicitlyMentionsSite check on active incomplete tasks.
 * @param {string} domain
 * @param {Array} tasks
 * @returns {boolean}
 */
export function isDomainMentionedInTasks(domain, tasks = []) {
  const normalized = normalizeHostname(domain);
  if (!normalized || !Array.isArray(tasks) || tasks.length === 0) return false;

  const activeTexts = tasks
    .filter((t) => t && !t.completed && (t.text || t.title))
    .map((t) => String(t.text || t.title));
  if (activeTexts.length === 0) return false;

  const rawJoined = activeTexts.join(' ').toLowerCase();
  const taskTokens = new Set(tokenize(rawJoined));
  const hostBrand = normalized.split('.')[0] || '';

  return (
    (hostBrand.length >= 3 && taskTokens.has(hostBrand)) ||
    (normalized.length >= 4 && rawJoined.includes(normalized))
  );
}

/**
 * Builds Chrome DNR dynamic rules for the current focus state.
 * Priority 2 allow rules override priority 1 redirect rules for allowlisted/session-allowed domains.
 */
export function buildDynamicBlockRules({
  blockingEnforced,
  tasks = [],
  settings = {},
  sessionAllowedDomains = [],
  blockedPageBaseUrl
} = {}) {
  if (!blockingEnforced || !blockedPageBaseUrl) {
    return [];
  }

  const allowSet = new Set();
  const allowDomains = [];
  for (const raw of [
    ...(Array.isArray(settings?.alwaysAllowDomains) ? settings.alwaysAllowDomains : []),
    ...(Array.isArray(sessionAllowedDomains) ? sessionAllowedDomains : [])
  ]) {
    const clean = normalizeHostname(String(raw || ''));
    if (!clean || allowSet.has(clean)) continue;
    allowSet.add(clean);
    allowDomains.push(clean);
  }

  const blockSet = new Set();
  const blockDomains = [];
  const pushBlockCandidate = (raw, { checkTaskMention = false } = {}) => {
    if (blockDomains.length >= MAX_DNR_BLOCK_RULES) return;
    const clean = normalizeHostname(String(raw || ''));
    if (!clean || blockSet.has(clean)) return;
    if (matchesDomainList(clean, allowDomains)) return;
    if (checkTaskMention && isDomainMentionedInTasks(clean, tasks)) return;
    blockSet.add(clean);
    blockDomains.push(clean);
  };

  for (const raw of Array.isArray(settings?.alwaysBlockDomains) ? settings.alwaysBlockDomains : []) {
    pushBlockCandidate(raw, { checkTaskMention: false });
  }
  for (const raw of DISTRACTION_DOMAINS) {
    pushBlockCandidate(raw, { checkTaskMention: true });
  }

  const rules = [];
  let nextId = DNR_RULE_ID_START;

  for (const domain of allowDomains) {
    rules.push({
      id: nextId++,
      priority: 2,
      action: { type: 'allow' },
      condition: {
        urlFilter: `||${domain}^`,
        resourceTypes: ['main_frame']
      }
    });
  }

  for (const domain of blockDomains) {
    rules.push({
      id: nextId++,
      priority: 1,
      action: {
        type: 'redirect',
        redirect: {
          regexSubstitution: `${blockedPageBaseUrl}?source=dnr&url=\\0`
        }
      },
      condition: {
        regexFilter: buildDomainRegexFilter(domain),
        isUrlFilterCaseSensitive: false,
        resourceTypes: ['main_frame']
      }
    });
  }

  return rules;
}

/**
 * Extracts target URL from blocked.html search string.
 * Supports both unencoded DNR `regexSubstitution` URLs (which may contain `&` params)
 * and standard percent-encoded `URLSearchParams`.
 * @param {string} search
 * @returns {string}
 */
export function extractTargetUrlFromSearch(search) {
  const raw = String(search || '');
  if (!raw) return '';

  const unencodedMatch = raw.match(/[?&]url=(https?:\/\/.*)$/i);
  if (unencodedMatch && unencodedMatch[1]) {
    return sanitizeHttpUrl(unencodedMatch[1]);
  }

  try {
    const params = new URLSearchParams(raw);
    return sanitizeHttpUrl(params.get('url') || '');
  } catch {
    return '';
  }
}

/**
 * Returns true if the blocked page was reached via a DNR redirect.
 * @param {string} search
 * @returns {boolean}
 */
export function isDnrBlockedSearch(search) {
  return /[?&]source=dnr(?:&|$)/i.test(String(search || ''));
}
