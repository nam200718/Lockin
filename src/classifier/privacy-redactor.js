import {
  AUTH_SAFE_DOMAINS,
  matchesDomainList,
  normalizeHostname
} from './domain-rules.js';

export const SENSITIVE_PRIVACY_DOMAINS = Object.freeze([
  'mail.google.com',
  'outlook.live.com',
  'outlook.office.com',
  'outlook.office365.com',
  'mail.proton.me',
  'proton.me',
  'mail.yahoo.com',
  'fastmail.com',
  'icloud.com',
  'paypal.com',
  'venmo.com',
  'wise.com',
  'revolut.com',
  'chase.com',
  'bankofamerica.com',
  'wellsfargo.com',
  'capitalone.com',
  'citi.com',
  'americanexpress.com',
  'fidelity.com',
  'schwab.com',
  'vanguard.com',
  'robinhood.com',
  'coinbase.com',
  '1password.com',
  'bitwarden.com',
  'dashlane.com',
  'lastpass.com',
  'mychart.org',
  'mychart.com',
  'turbotax.intuit.com',
  'irs.gov'
]);

export const SENSITIVE_SUBDOMAIN_PREFIXES = Object.freeze([
  'mail.',
  'webmail.',
  'bank.',
  'banking.',
  'secure.',
  'pay.',
  'checkout.',
  'billing.',
  'mychart.',
  'patient.',
  'auth.',
  'login.',
  'signin.',
  'sso.',
  'accounts.',
  'vault.'
]);

export const SENSITIVE_PATH_RE =
  /\/(?:login|signin|sign-in|auth|oauth|sso|2fa|mfa|otp|password|reset-password|checkout|billing|payment|payments|wallet|transfer|statements|messages|direct|dm|inbox|mail|medical|patient|health-record|settings\/security)(?:\/|$)/i;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const API_KEY_RE =
  /\b(?:sk-or-v1-[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|sb_secret_[A-Za-z0-9_-]{12,})\b/g;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SPACED_CARD_RE = /\b(?:\d{4}[ -]){3}\d{3,4}\b/g;
const AMEX_CARD_RE = /\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b/g;
const UNBROKEN_CARD_RE =
  /\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12})\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const PHONE_RE =
  /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b/g;
const IPV4_RE =
  /\b(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\b/g;

/**
 * Redacts PII and secrets (tokens, emails, cards, SSNs, phones, IPv4) from text
 * before sending classification context to cloud AI.
 * @param {string} text
 * @returns {string}
 */
export function redactSensitiveText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(JWT_RE, '[token]')
    .replace(API_KEY_RE, '[secret]')
    .replace(BEARER_RE, 'Bearer [token]')
    .replace(EMAIL_RE, '[email]')
    .replace(SPACED_CARD_RE, '[card]')
    .replace(AMEX_CARD_RE, '[card]')
    .replace(UNBROKEN_CARD_RE, '[card]')
    .replace(SSN_RE, '[ssn]')
    .replace(PHONE_RE, '[phone]')
    .replace(IPV4_RE, '[ip]');
}

/**
 * Returns true if the page context represents a sensitive domain, path, or form.
 * @param {object} pageContext
 * @returns {boolean}
 */
export function isSensitivePageContext(pageContext) {
  if (!pageContext || typeof pageContext !== 'object') return false;
  if (pageContext.isSensitivePage === true) return true;

  const hostname = normalizeHostname(pageContext.hostname || pageContext.url || '');
  if (hostname) {
    if (
      matchesDomainList(hostname, SENSITIVE_PRIVACY_DOMAINS) ||
      matchesDomainList(hostname, AUTH_SAFE_DOMAINS)
    ) {
      return true;
    }
    if (SENSITIVE_SUBDOMAIN_PREFIXES.some((prefix) => hostname.startsWith(prefix))) {
      return true;
    }
  }

  if (pageContext.url) {
    try {
      const parsed = new URL(pageContext.url);
      if (SENSITIVE_PATH_RE.test(parsed.pathname || '/')) {
        return true;
      }
    } catch {
      // Ignore malformed URLs
    }
  }

  return false;
}

/**
 * Sanitizes a pageContext object before sending it to cloud AI:
 * - On sensitive pages, strips snippet, headings, description, author, keywords, ogTitle, query/hash,
 *   and replaces title with redacted siteName or hostname.
 * - On normal pages, redacts embedded PII/secrets across all text fields.
 * @param {object} pageContext
 * @returns {object}
 */
export function sanitizePageContextForCloud(pageContext) {
  const ctx = pageContext && typeof pageContext === 'object' ? pageContext : {};
  const hostname = normalizeHostname(ctx.hostname || ctx.url || '');
  const sensitive = isSensitivePageContext(ctx);
  const redactedSiteName = redactSensitiveText(String(ctx.siteName || ''));

  if (sensitive) {
    const safeTitle = redactedSiteName || hostname || '(sensitive page)';
    return {
      ...ctx,
      hostname,
      url: hostname ? `https://${hostname}/` : '',
      title: safeTitle,
      ogTitle: '',
      siteName: redactedSiteName,
      author: '',
      keywords: '',
      description: '',
      headings: [],
      snippet: '',
      isSensitivePage: true
    };
  }

  return {
    ...ctx,
    hostname,
    title: redactSensitiveText(String(ctx.title || '')),
    ogTitle: redactSensitiveText(String(ctx.ogTitle || '')),
    siteName: redactedSiteName,
    author: redactSensitiveText(String(ctx.author || '')),
    keywords: redactSensitiveText(String(ctx.keywords || '')),
    description: redactSensitiveText(String(ctx.description || '')),
    headings: Array.isArray(ctx.headings)
      ? ctx.headings.map((h) => redactSensitiveText(String(h || '')))
      : [],
    snippet: redactSensitiveText(String(ctx.snippet || ''))
  };
}
