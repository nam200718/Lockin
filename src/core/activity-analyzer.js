/**
 * On-demand local Chrome activity aggregator for privacy-first AI insights.
 * NEVER includes full URLs, paths, query strings, page titles, or PII in anonymizedPayload.
 */

import {
  getDomainPrior,
  isSystemOrInternalUrl,
  matchesDomainList,
  normalizeHostname
} from '../classifier/domain-rules.js';
import {
  canonicalizeSuggestionDomain,
  getSuggestionCategory
} from './distraction-suggestions.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const AUTH_SKIP_HOST_REGEX = /^(accounts|login|signin|auth|sso|id)\./i;

function formatHour(h) {
  return `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`;
}

function toLocalDateKey(ms) {
  const dt = new Date(ms);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function resolveCanonicalDomain(hostname, prior) {
  if (prior === 'distraction' || prior === 'dual-use') {
    return canonicalizeSuggestionDomain(hostname, prior);
  }
  const parts = hostname.split('.');
  if (parts.length > 2) {
    return parts.slice(-2).join('.');
  }
  return hostname;
}

/**
 * Aggregates Chrome history items and optional per-URL visit timestamps locally.
 * @param {Array<{url?: string, visitCount?: number, lastVisitTime?: number}>} historyItems
 * @param {Record<string, Array<{visitTime?: number}>>} [visitsByUrl={}]
 * @param {object} [options={}]
 */
export function aggregateChromeActivity(historyItems, visitsByUrl = {}, options = {}) {
  const {
    windowDays = 14,
    now = Date.now(),
    alwaysAllowDomains = [],
    alwaysBlockDomains = [],
    maxDomains = 25
  } = options;

  const safeWindowDays = Math.max(1, Math.min(90, Math.floor(Number(windowDays) || 14)));
  const cutoffMs = now - safeWindowDays * MS_PER_DAY;
  const items = Array.isArray(historyItems) ? historyItems : [];

  const domainMap = new Map();
  const hourly = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    totalVisits: 0,
    distractionVisits: 0,
    dualUseVisits: 0,
    workVisits: 0,
    neutralVisits: 0,
    domainCounts: new Map()
  }));

  let totalVisits = 0;
  let distractionVisits = 0;
  let dualUseVisits = 0;
  let workVisits = 0;
  let scannedUrls = 0;

  for (const item of items) {
    if (!item || typeof item.url !== 'string') continue;
    if (isSystemOrInternalUrl(item.url)) continue;

    const rawHost = normalizeHostname(item.url);
    if (!rawHost || AUTH_SKIP_HOST_REGEX.test(rawHost)) continue;
    if (!rawHost.includes('.')) continue;

    const prior = getDomainPrior(rawHost) || 'neutral';
    const domain = resolveCanonicalDomain(rawHost, prior);
    if (!domain || !domain.includes('.')) continue;
    if (matchesDomainList(domain, alwaysAllowDomains)) continue;

    scannedUrls += 1;

    const rawVisits = Array.isArray(visitsByUrl?.[item.url]) ? visitsByUrl[item.url] : null;
    let timestamps = [];
    if (rawVisits && rawVisits.length > 0) {
      timestamps = rawVisits
        .map((v) => Number(v?.visitTime))
        .filter((ts) => Number.isFinite(ts) && ts >= cutoffMs && ts <= now + 60_000);
    }

    if (timestamps.length === 0) {
      const lastTs = Number(item.lastVisitTime);
      if (Number.isFinite(lastTs) && lastTs >= cutoffMs) {
        const count = Math.max(1, Math.min(20, Math.floor(Number(item.visitCount) || 1)));
        timestamps = Array.from({ length: count }, () => lastTs);
      } else if (!Number.isFinite(lastTs)) {
        timestamps = [now];
      } else {
        continue;
      }
    }

    let entry = domainMap.get(domain);
    if (!entry) {
      entry = {
        domain,
        category: prior === 'work' ? 'Work & Study' : prior === 'neutral' ? 'General' : getSuggestionCategory(domain, prior),
        prior: prior === 'distraction' || prior === 'dual-use' || prior === 'work' ? prior : 'neutral',
        visits: 0,
        days: new Set(),
        hourCounts: new Map()
      };
      domainMap.set(domain, entry);
    }

    for (const ts of timestamps) {
      const hour = new Date(ts).getHours();
      const bucket = hourly[hour];
      totalVisits += 1;
      entry.visits += 1;
      entry.days.add(toLocalDateKey(ts));
      entry.hourCounts.set(hour, (entry.hourCounts.get(hour) || 0) + 1);

      bucket.totalVisits += 1;
      if (entry.prior === 'distraction') {
        distractionVisits += 1;
        bucket.distractionVisits += 1;
        bucket.domainCounts.set(domain, (bucket.domainCounts.get(domain) || 0) + 1);
      } else if (entry.prior === 'dual-use') {
        dualUseVisits += 1;
        bucket.dualUseVisits += 1;
        bucket.domainCounts.set(domain, (bucket.domainCounts.get(domain) || 0) + 1);
      } else if (entry.prior === 'work') {
        workVisits += 1;
        bucket.workVisits += 1;
      } else {
        bucket.neutralVisits += 1;
      }
    }
  }

  const topDomains = Array.from(domainMap.values())
    .sort((a, b) => {
      if (b.visits !== a.visits) return b.visits - a.visits;
      return a.domain.localeCompare(b.domain);
    })
    .slice(0, maxDomains)
    .map((entry) => ({
      domain: entry.domain,
      category: entry.category,
      prior: entry.prior,
      visits: entry.visits,
      activeDays: entry.days.size,
      peakHours: Array.from(entry.hourCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([h]) => h)
    }));

  const hourlyProfile = hourly.map((b) => ({
    hour: b.hour,
    totalVisits: b.totalVisits,
    distractionVisits: b.distractionVisits,
    dualUseVisits: b.dualUseVisits,
    workVisits: b.workVisits,
    topDomains: Array.from(b.domainCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([d]) => d)
  }));

  const alreadyBlockedDomains = Array.from(
    new Set(
      (Array.isArray(alwaysBlockDomains) ? alwaysBlockDomains : [])
        .map((d) => normalizeHostname(String(d || '')))
        .filter((d) => d && d.includes('.'))
    )
  ).slice(0, 200);

  return {
    anonymizedPayload: {
      windowDays: safeWindowDays,
      totalVisits,
      timezoneOffsetMinutes: new Date(now).getTimezoneOffset(),
      alreadyBlockedDomains,
      topDomains,
      hourlyProfile
    },
    localMetrics: {
      windowDays: safeWindowDays,
      scannedUrls,
      uniqueDomains: domainMap.size,
      totalVisits,
      distractionVisits,
      dualUseVisits,
      workVisits,
      generatedAt: now
    }
  };
}

/**
 * Local deterministic fallback insights when the AI Edge Function cannot be reached.
 * @param {object} anonymizedPayload
 */
export function buildFallbackActivityAnalysis(anonymizedPayload) {
  const blockedSet = new Set(anonymizedPayload?.alreadyBlockedDomains || []);
  const hourly = Array.isArray(anonymizedPayload?.hourlyProfile) ? anonymizedPayload.hourlyProfile : [];
  const domains = Array.isArray(anonymizedPayload?.topDomains) ? anonymizedPayload.topDomains : [];
  const windowDays = anonymizedPayload?.windowDays || 14;
  const totalVisits = anonymizedPayload?.totalVisits || 0;

  const rankedHours = hourly
    .map((h) => ({ ...h, riskScore: (h.distractionVisits || 0) * 2 + (h.dualUseVisits || 0) }))
    .filter((h) => h.riskScore > 0)
    .sort((a, b) => b.riskScore - a.riskScore);

  const vulnerableWindows = [];
  const used = new Set();
  for (const h of rankedHours) {
    if (used.has(h.hour)) continue;
    used.add(h.hour);
    const endHour = (h.hour + 1) % 24;
    const label =
      h.hour >= 5 && h.hour < 12
        ? 'Morning drift'
        : h.hour >= 12 && h.hour < 18
          ? 'Afternoon slump'
          : h.hour >= 18 && h.hour < 23
            ? 'Evening wind-down'
            : 'Late-night scroll';
    vulnerableWindows.push({
      label,
      startHour: h.hour,
      endHour,
      riskLevel: h.distractionVisits >= 10 || h.riskScore >= 20 ? 'high' : h.riskScore >= 8 ? 'medium' : 'low',
      reason: `${h.distractionVisits} distraction and ${h.dualUseVisits} dual-use visits near ${formatHour(h.hour)}.`,
      topDomains: (h.topDomains || []).slice(0, 3)
    });
    if (vulnerableWindows.length >= 3) break;
  }

  const blocklistSuggestions = domains
    .filter((d) => (d.prior === 'distraction' || d.prior === 'dual-use') && !blockedSet.has(d.domain))
    .sort((a, b) => b.visits * (b.prior === 'distraction' ? 1.5 : 1) - a.visits * (a.prior === 'distraction' ? 1.5 : 1))
    .slice(0, 6)
    .map((d) => ({
      domain: d.domain,
      priority: d.prior === 'distraction' && d.visits >= 10 ? 'high' : d.prior === 'distraction' ? 'medium' : 'low',
      reason: `${d.visits} visits across ${d.activeDays || 1} day(s) (${d.category}).`,
      peakWindow: d.peakHours?.length ? `${formatHour(d.peakHours[0])}-${formatHour((d.peakHours[0] + 1) % 24)}` : 'Varied'
    }));

  return {
    summary: vulnerableWindows.length
      ? `Across the last ${windowDays} days (${totalVisits} visits), distraction activity peaked near ${formatHour(vulnerableWindows[0].startHour)}. Blocking the top suggested sites helps protect those hours.`
      : `Across the last ${windowDays} days (${totalVisits} visits), no heavy distraction spikes were detected.`,
    vulnerableWindows,
    blocklistSuggestions,
    habitTips: [
      vulnerableWindows[0]
        ? `Start a Lockin session before ${formatHour(vulnerableWindows[0].startHour)} to pre-empt your peak distraction window.`
        : 'Begin each study block with one specific task before opening new tabs.',
      'Use Pomodoro breaks to step away from screens instead of switching to social feeds.',
      'Join a Study Together room during low-energy hours for lightweight accountability.'
    ]
  };
}
