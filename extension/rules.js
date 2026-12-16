// Life Tracker — logging rules engine. Shared by the service worker, popup and
// options page (load defaults.js first). Pure functions, no chrome.* calls.
//
// Model (chrome.storage.local "rules"):
//   {
//     version: 2,
//     unlisted: 'ignore' | 'allow',        // sites no domain card matches (default: ignore)
//     domains: [{
//       id, pattern,                       // exact host or glob ("*.github.io", "login.*")
//       action: 'allow' | 'ignore',        // the card's column
//       paths: [{ id, match, value, action }]   // optional refinements, top-down
//     }]
//   }
//   match: 'contains' | 'prefix' | 'exact' | 'glob' — tested against path + query,
//   lower-cased (e.g. "/watch?v=abc").
//
// Decision for a URL:
//   1. Find the domain cards whose pattern matches the host (www. stripped).
//      The most specific one wins (exact host > longest wildcard); on a tie,
//      'ignore' wins, so the safe answer is the default.
//   2. Inside that card, the first path rule that matches decides.
//   3. No path rule matches → the card's own action.
//   4. No card matches → rules.unlisted.

const LT_RULES_VERSION = 2;
const LT_MATCH_TYPES = ['contains', 'prefix', 'exact', 'glob'];

function ltId() {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);
}

function ltNormPattern(p) {
  return String(p || '').trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '');
}

// higher = more specific
function ltSpecificity(pattern) {
  if (!pattern.includes('*')) return 10000 + pattern.length;
  return pattern.replace(/\*/g, '').length;
}

function ltPathTarget(url) {
  try {
    const u = new URL(url);
    return (u.pathname + u.search).toLowerCase();
  } catch { return ''; }
}

function ltTrimSlash(p) {
  const s = p.replace(/\/+$/, '');
  return s || '/';
}

function ltPathMatches(rule, url) {
  const v = String(rule.value || '').trim().toLowerCase();
  if (!v) return false;
  const target = ltPathTarget(url);
  const pathOnly = target.split('?')[0];
  switch (rule.match) {
    case 'contains': return target.includes(v);
    case 'prefix': return target.startsWith(v.startsWith('/') ? v : '/' + v);
    case 'exact': {
      // same path (trailing slash ignored); if the rule has a query, each of its
      // params must be present with that value — extras like &t=30s are fine,
      // so "/watch?v=abc" matches "/watch?v=abc&t=30s" but not "/watch?v=xyz"
      const want = v.startsWith('/') ? v : '/' + v;
      const qi = want.indexOf('?');
      const wantPath = qi < 0 ? want : want.slice(0, qi);
      if (ltTrimSlash(pathOnly) !== ltTrimSlash(wantPath)) return false;
      if (qi < 0) return true;
      const have = new URLSearchParams(target.split('?')[1] || '');
      for (const [k, val] of new URLSearchParams(want.slice(qi + 1))) {
        if (have.get(k) !== val) return false;
      }
      return true;
    }
    case 'glob': {
      const g = v.startsWith('/') || v.startsWith('*') ? v : '/' + v;
      const re = new RegExp('^' + g.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      return re.test(target) || re.test(pathOnly);
    }
    default: return false;
  }
}

// ---- "this page" identity (used by Log this page now) ----
// Query params that never identify a page — dropped from manual logs and rules.
const LT_TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_[ce]id|igshid|si|feature|ref|ref_src|ref_url|_hsenc|_hsmi|spm|yclid)$/i;
// Hosts where only these params identify the page (YouTube: the video, not &t= or &list=).
const LT_IDENTITY_PARAMS = { 'youtube.com': ['v'], 'm.youtube.com': ['v'] };

function ltPageQuery(url) {
  try {
    const u = new URL(url);
    const only = LT_IDENTITY_PARAMS[u.hostname.replace(/^www\./, '').toLowerCase()];
    const out = new URLSearchParams();
    for (const [k, v] of u.searchParams) {
      if (only ? only.includes(k) : !LT_TRACKING_PARAM.test(k)) out.append(k, v);
    }
    const qs = out.toString();
    return qs ? '?' + qs : '';
  } catch { return ''; }
}
// full page URL minus fragment and tracking params, e.g. https://www.youtube.com/watch?v=abc
function ltPageUrl(url) {
  try { const u = new URL(url); return (u.origin + u.pathname + ltPageQuery(url)).slice(0, 1000); }
  catch { return (url || '').split('#')[0].slice(0, 1000); }
}
// path + identifying query for an "is exactly" rule, e.g. /watch?v=abc
function ltPagePath(url) {
  try {
    let p = new URL(url).pathname;
    if (p.length > 1) p = p.replace(/\/+$/, '');
    return p + ltPageQuery(url);
  } catch { return '/'; }
}

function ltDomainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; }
}

// YouTube is counted only as video watch time (content-youtube.js → 'youtube'
// events), never as a 'web' site visit, so the same minutes aren't logged twice.
const LT_WATCH_ONLY_HOSTS = ['youtube.com', 'm.youtube.com', 'youtu.be'];
function ltIsWatchOnly(url) {
  return LT_WATCH_ONLY_HOSTS.includes(ltDomainOf(url));
}

// → { log, reason, card, path, watchOnly }   (card/path are the deciding rules, if any)
// log = the rules allow this URL. watchOnly = it is still never logged as a site
// visit; on YouTube, `log` only gates the video watch events.
function ltDecide(rules, url) {
  const d = ltDecideRules(rules, url);
  d.watchOnly = ltIsWatchOnly(url);
  if (d.watchOnly && d.log) d.reason += ' · YouTube counts only video watch time';
  return d;
}

function ltDecideRules(rules, url) {
  const domain = ltDomainOf(url);
  if (!domain) return { log: false, reason: 'not a web page', card: null, path: null };
  const r = rules || ltDefaultRules();
  let best = null, bestScore = -1;
  for (const c of r.domains || []) {
    if (!ltMatchesPattern(domain, c.pattern)) continue;
    const s = ltSpecificity(c.pattern);
    if (s > bestScore || (s === bestScore && c.action === 'ignore')) { best = c; bestScore = s; }
  }
  if (!best) {
    const log = r.unlisted === 'allow';
    return { log, reason: log ? 'unlisted sites are logged' : 'unlisted sites are ignored', card: null, path: null };
  }
  for (const p of best.paths || []) {
    if (ltPathMatches(p, url)) {
      const log = p.action === 'allow';
      return { log, reason: `${log ? 'allowed' : 'ignored'} by path rule “${p.match} ${p.value}” on ${best.pattern}`, card: best, path: p };
    }
  }
  const log = best.action === 'allow';
  return { log, reason: `${log ? 'allowed' : 'ignored'} by ${best.pattern}`, card: best, path: null };
}

// fresh install: nothing allowed; the sensitive-site list sits in the Ignored
// column as a guardrail in case "unlisted" is ever switched to allow
function ltDefaultRules() {
  return {
    version: LT_RULES_VERSION,
    unlisted: 'ignore',
    domains: LT_DEFAULT_EXCLUDED.map(p => ({ id: ltId(), pattern: p, action: 'ignore', paths: [] })),
  };
}

// v1 (ignore list: excluded patterns + excludedUrls) → v2. Everything that was
// ignored stays ignored; exact URLs become 'exact' path rules on their domain's
// card. The default flips to ignore — nothing logs until a site is allowed.
function ltMigrateV1(excluded, excludedUrls) {
  const rules = { version: LT_RULES_VERSION, unlisted: 'ignore', domains: [] };
  const byPattern = new Map();
  for (const raw of excluded || LT_DEFAULT_EXCLUDED) {
    const pattern = ltNormPattern(raw);
    if (!pattern || byPattern.has(pattern)) continue;
    const card = { id: ltId(), pattern, action: 'ignore', paths: [] };
    byPattern.set(pattern, card);
    rules.domains.push(card);
  }
  for (const u of excludedUrls || LT_DEFAULT_EXCLUDED_URLS) {
    const host = ltDomainOf(/^https?:\/\//i.test(u) ? u : 'https://' + u);
    if (!host) continue;
    let card = byPattern.get(host);
    if (!card) {
      card = { id: ltId(), pattern: host, action: 'ignore', paths: [] };
      byPattern.set(host, card);
      rules.domains.push(card);
    }
    let path = ltPathTarget(/^https?:\/\//i.test(u) ? u : 'https://' + u) || '/';
    if (!card.paths.some(p => p.match === 'exact' && p.value === path)) {
      card.paths.push({ id: ltId(), match: 'exact', value: path, action: 'ignore' });
    }
  }
  return rules;
}

// defensive cleanup of anything read from storage / imported
function ltSanitizeRules(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.domains)) return ltDefaultRules();
  return {
    version: LT_RULES_VERSION,
    unlisted: r.unlisted === 'allow' ? 'allow' : 'ignore',
    domains: r.domains
      .filter(c => c && ltNormPattern(c.pattern))
      .map(c => ({
        id: String(c.id || ltId()),
        pattern: ltNormPattern(c.pattern),
        action: c.action === 'allow' ? 'allow' : 'ignore',
        paths: (Array.isArray(c.paths) ? c.paths : [])
          .filter(p => p && typeof p === 'object') // empty values are kept (still being typed) and never match
          .map(p => ({
            id: String(p.id || ltId()),
            match: LT_MATCH_TYPES.includes(p.match) ? p.match : 'contains',
            value: String(p.value || '').trim(),
            action: p.action === 'allow' ? 'allow' : 'ignore',
          })),
      })),
  };
}

if (typeof globalThis !== 'undefined') {
  Object.assign(globalThis, {
    LT_MATCH_TYPES, LT_WATCH_ONLY_HOSTS, ltPageQuery, ltPageUrl, ltPagePath, ltIsWatchOnly, ltId, ltNormPattern, ltDomainOf, ltPathTarget, ltPathMatches,
    ltDecide, ltDefaultRules, ltMigrateV1, ltSanitizeRules,
  });
}
