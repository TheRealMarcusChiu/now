// Life Tracker — MV3 service worker.
// Tracks the active tab: when you switch tabs/windows or go idle, the finished
// session (domain, title, url, seconds) is queued and flushed to the server.
// Only sites a rule allows are logged (rules.js; edited in the popup and the
// options page's drag-and-drop board). Badge ❚❚ = paused.
//
// MV3 kills idle service workers, so NOTHING lives only in memory: the in-progress
// session is kept in chrome.storage.session, the queue + merge state in
// chrome.storage.local. Every read-modify-write runs through serial() so two
// events firing together can't overwrite each other's changes.
importScripts('defaults.js', 'rules.js'); // ltMatchesPattern, ltCleanUrl, ltDecide, …

const DEFAULT_ENDPOINT = 'https://git.now.lan';
const DEFAULT_MIN_SECONDS = 5; // ignore blips shorter than this (options: "Minimum time on page")
const MAX_MIN_SECONDS = 3600;

async function getMinSeconds() {
  const { minSeconds } = await chrome.storage.local.get('minSeconds');
  const n = Math.round(Number(minSeconds));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_MIN_SECONDS) : DEFAULT_MIN_SECONDS;
}
const FLUSH_EVERY_MIN = 0.5;
const FLUSH_TIMEOUT_MS = 15000;
const MERGE_WINDOW_MS = 60 * 60 * 1000; // revisits within an hour merge into one log

// ---- serialization: one storage mutation at a time ----
let lock = Promise.resolve();
function serial(fn) {
  const run = lock.then(fn, fn);
  lock = run.catch(() => {});
  return run;
}

// ---- in-progress session, survives service-worker restarts ----
async function getCurrent() {
  const { current = null } = await chrome.storage.session.get('current');
  return current; // { url, domain, title, start }
}
async function setCurrent(cur) {
  if (cur) await chrome.storage.session.set({ current: cur });
  else await chrome.storage.session.remove('current');
}

// Rules live in chrome.storage.local "rules" (see rules.js). First run seeds the
// defaults; an install that still has the old v1 ignore list is migrated once.
async function ensureRules() {
  const cur = await chrome.storage.local.get(['rules', 'excluded', 'excludedUrls']);
  if (cur.rules) return;
  const rules = (cur.excluded !== undefined || cur.excludedUrls !== undefined)
    ? ltMigrateV1(cur.excluded, cur.excludedUrls)
    : ltDefaultRules();
  await chrome.storage.local.set({ rules });
  await chrome.storage.local.remove(['excluded', 'excludedUrls']);
}

async function getRules() {
  const { rules } = await chrome.storage.local.get('rules');
  return ltSanitizeRules(rules);
}

// Sites you visit that no rule covers are remembered LOCALLY (never sent to the
// server) so the options page can offer them as cards to drag into Allowed.
const SEEN_MAX = 150;
const SEEN_REVISIT_MS = 30 * 60 * 1000;
async function recordSeen(domain, url) {
  const { seen = {} } = await chrome.storage.local.get('seen');
  const e = seen[domain] || { n: 0, last: 0, url: null };
  const now = Date.now();
  // a re-check of the same page (tab refocus, rule edit) isn't a new visit
  const page = ltCleanUrl(url);
  if (page !== e.url || now - e.last > SEEN_REVISIT_MS) e.n += 1;
  e.last = now; e.url = page;
  seen[domain] = e;
  const keys = Object.keys(seen);
  if (keys.length > SEEN_MAX) {
    keys.sort((a, b) => seen[a].last - seen[b].last).slice(0, keys.length - SEEN_MAX).forEach(k => delete seen[k]);
  }
  await chrome.storage.local.set({ seen });
}

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

function trackable(url) {
  return url && /^https?:/.test(url) && !url.startsWith('chrome');
}

async function isPaused() {
  const { paused = false } = await chrome.storage.local.get('paused');
  return paused;
}


async function updateBadge() {
  const paused = await isPaused();
  chrome.action.setBadgeText({ text: paused ? '❚❚' : '' });
  chrome.action.setBadgeBackgroundColor({ color: '#d8a942' });
  chrome.action.setBadgeTextColor({ color: '#0f0c09' });
  chrome.action.setTitle({
    title: paused ? 'Life Tracker — paused (click to resume)' : 'Life Tracker — logging (click to pause)',
  });
}

// queue items carry a local _qid so a flush removes exactly what it sent,
// never something queued while the request was in flight
let qidSeq = 0;
function newQid() { return Date.now().toString(36) + '-' + (qidSeq++).toString(36) + '-' + Math.random().toString(36).slice(2, 6); }

// caller must hold the serial() lock
// returns the _qids it assigned
async function queue(events) {
  if (!events.length) return [];
  const { q = [] } = await chrome.storage.local.get('q');
  let next = q;
  const ids = [];
  for (const ev of events) {
    if (ev.type === 'revision') {
      // compact: an unsent revision to the same log is superseded by this one
      next = next.filter(x => !(x.type === 'revision' && x.target === ev.target));
    }
    const _qid = newQid();
    ids.push(_qid);
    next = next.concat([{ ...ev, _qid }]);
  }
  await chrome.storage.local.set({ q: next.slice(-2000) });
  return ids;
}

// caller must hold the serial() lock
async function endSession(now) {
  const s = await getCurrent();
  if (!s) return;
  await setCurrent(null);
  const secs = Math.round((now - s.start) / 1000);
  if (secs < await getMinSeconds()) return;
  const endIso = new Date(now).toISOString();
  const title = (s.title || '').slice(0, 200);
  const url = ltCleanUrl(s.url); // no query strings/tokens in the public log

  // merge with an earlier visit to the same URL within the past hour:
  // instead of a new log, send a revision that grows the existing one
  const { aggs = {} } = await chrome.storage.local.get('aggs');
  const a = aggs[url];
  if (a && now - Date.parse(a.end) < MERGE_WINDOW_MS) {
    a.secs += secs;
    a.end = endIso;
    a.title = title || a.title;
    aggs[url] = a;
    await chrome.storage.local.set({ aggs });
    await queue([{
      type: 'revision',
      target: a.ts + '|web',
      ts: endIso,
      data: { ts: a.ts, type: 'web', domain: s.domain, title: a.title, url, secs: a.secs, end: a.end, source: 'chrome' },
    }]);
    return;
  }

  // fresh log (start + end times); becomes the merge target for the next hour
  const ev = {
    ts: new Date(s.start).toISOString(),
    end: endIso,
    type: 'web',
    domain: s.domain,
    title,
    url,
    secs,
    source: 'chrome',
  };
  aggs[url] = { ts: ev.ts, end: ev.end, secs, title };
  for (const k of Object.keys(aggs)) {
    if (now - Date.parse(aggs[k].end) > MERGE_WINDOW_MS) delete aggs[k]; // prune stale
  }
  await chrome.storage.local.set({ aggs });
  await queue([ev]);
}

// caller must hold the serial() lock
async function startSession(tab) {
  const now = Date.now();
  await endSession(now);
  if (!tab || !trackable(tab.url)) return;
  if (await isPaused()) return; // paused: finish old sessions, never start new ones
  const domain = domainOf(tab.url);
  const d = ltDecide(await getRules(), tab.url);
  if (!d.log) {
    if (!d.card) await recordSeen(domain, tab.url); // uncovered site → suggestion in options
    return;
  }
  if (d.watchOnly) return; // YouTube: logged only as watch time by content-youtube.js
  await setCurrent({ url: tab.url, domain, title: tab.title, start: now });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab;
}

function refreshActive() {
  return serial(async () => startSession(await activeTab()));
}

function finishSession() {
  return serial(() => endSession(Date.now()));
}

// drop the in-progress session without logging it (its site/path just got ignored)
function discardIf(pred) {
  return serial(async () => {
    const cur = await getCurrent();
    if (cur && pred(cur)) await setCurrent(null);
    else await startSession(await activeTab());
  });
}

// react to pause / exclusion changes from anywhere (popup or options page)
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.paused) {
    if (changes.paused.newValue) finishSession();
    else refreshActive();
    updateBadge();
  }
  if (changes.rules) {
    const rules = ltSanitizeRules(changes.rules.newValue);
    discardIf(cur => !ltDecide(rules, cur.url).log);
  }
});

chrome.tabs.onActivated.addListener(() => refreshActive());
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (!tab.active) return;
  if (info.url) {
    // same tab navigated somewhere new
    serial(() => startSession(tab));
  } else if (info.title) {
    serial(async () => {
      const cur = await getCurrent();
      if (cur && tab.url === cur.url) await setCurrent({ ...cur, title: info.title });
    });
  }
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) finishSession();
  else refreshActive();
});
chrome.idle.setDetectionInterval(120);
chrome.idle.onStateChanged.addListener((state) => {
  if (state !== 'active') finishSession();
  else refreshActive();
});

// YouTube watches arrive from the content script, reported periodically during
// playback. We merge repeats of the same session (msg.key) into one growing log:
// the first report writes a fresh 'youtube' event, later ones send a revision.
// caller must hold the serial() lock
async function handleYtWatch(msg) {
  if (await isPaused()) return;
  if (!(msg.secs >= await getMinSeconds())) return; // reports are cumulative; a later one may pass
  const url = 'https://www.youtube.com/watch?v=' + encodeURIComponent(msg.videoId);
  if (!ltDecide(await getRules(), url).log) return;
  const now = Date.now();
  const secs = Math.round(msg.secs);
  const key = msg.key || (msg.videoId + '|' + msg.start);
  const { ytaggs = {} } = await chrome.storage.local.get('ytaggs');
  const a = ytaggs[key];
  if (a) {
    a.secs = Math.max(a.secs, secs); // reports carry cumulative seconds
    a.title = msg.title || a.title;
    a.end = now;
    ytaggs[key] = a;
    await chrome.storage.local.set({ ytaggs });
    return queue([{
      type: 'revision',
      target: a.ts + '|youtube',
      ts: new Date(now).toISOString(),
      data: { ts: a.ts, type: 'youtube', videoId: msg.videoId, title: a.title, url, secs: a.secs, source: 'chrome' },
    }]);
  }
  const startIso = new Date(msg.start).toISOString();
  ytaggs[key] = { ts: startIso, secs, title: msg.title, end: now };
  for (const k of Object.keys(ytaggs)) {
    if (now - ytaggs[k].end > MERGE_WINDOW_MS) delete ytaggs[k]; // prune stale
  }
  await chrome.storage.local.set({ ytaggs });
  return queue([{
    ts: startIso,
    type: 'youtube',
    videoId: msg.videoId,
    title: (msg.title || '').slice(0, 200),
    url,
    secs,
    source: 'chrome',
  }]);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.kind === 'yt-watch') {
    serial(() => handleYtWatch(msg)).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg && msg.kind === 'log-now') {
    logNow(msg.tab).then(sendResponse).catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});

// periodic flush to the server (already-queued events still send while paused).
// The POST runs outside the lock so tracking isn't blocked on the network; on
// success only the items that were actually sent are removed from the queue.
let flushing = null; // the in-flight flush, if any
function flush() {
  if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
  return flushing;
}
async function doFlush() {
  try {
    const { q = [], endpoint = DEFAULT_ENDPOINT } = await chrome.storage.local.get(['q', 'endpoint']);
    if (!q.length) return true;
    const sentIds = new Set(q.map(e => e._qid));
    const body = q.map(({ _qid, ...ev }) => ev);
    const res = await fetch(endpoint.trim().replace(/\/+$/, '') + '/log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
    });
    if (!res.ok) return false; // keep queue on failure — nothing is lost
    await serial(async () => {
      const { q: now = [] } = await chrome.storage.local.get('q');
      await chrome.storage.local.set({ q: now.filter(e => !sentIds.has(e._qid)) });
    });
    return true;
  } catch { return false; /* server offline / timeout; retry next alarm */ }
}

// "Log this page now" (popup button / Alt+Shift+L): logs the page immediately
// (even if paused or currently ignored — you asked for it; no duration, it's a
// marker, not a visit) AND, if the rules don't already log it, adds an
// "is exactly <path?query> → log" rule (e.g. /watch?v=abc) so it's logged from now on. The rule goes on
// the card that currently decides the page (like the popup's "Log path"), or a
// new card for the domain if none matches.
// caller must hold the serial() lock → { pattern, value } or null if no change
async function allowPageRule(url) {
  const rules = await getRules();
  const d = ltDecide(rules, url);
  if (d.log) return null; // already logged by the rules
  const value = ltPagePath(url); // path + identifying query, e.g. /watch?v=abc
  let card = d.card && rules.domains.find(c => c.id === d.card.id);
  if (!card) {
    card = { id: ltId(), pattern: ltDomainOf(url), action: rules.unlisted, paths: [] };
    rules.domains.unshift(card);
  }
  card.paths = card.paths.filter(p => !(p.match === 'exact' && p.value.toLowerCase() === value.toLowerCase()));
  card.paths.unshift({ id: ltId(), match: 'exact', value, action: 'allow' });
  await chrome.storage.local.set({ rules });
  return { pattern: card.pattern, value };
}

// → { ok, sent, rule } — sent=false means queued; it goes out with the next flush.
async function logNow(tab) {
  if (!tab || !trackable(tab.url)) return { ok: false, error: 'not a web page' };
  const ev = {
    ts: new Date().toISOString(),
    type: 'web',
    domain: domainOf(tab.url),
    title: (tab.title || '').slice(0, 200),
    url: ltPageUrl(tab.url), // explicit log: keep the identifying query (?v=…), drop tracking params
    source: 'chrome-manual',
  };
  let rule = null;
  const [id] = await serial(async () => {
    rule = await allowPageRule(tab.url);
    return queue([ev]);
  });
  if (flushing) await flushing; // an older batch is in flight without this event
  await flush();
  const { q = [] } = await chrome.storage.local.get('q');
  return { ok: true, sent: !q.some(e => e._qid === id), rule };
}

async function flashBadge(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  await new Promise(r => setTimeout(r, 1500));
  await updateBadge();
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'log-now') return;
  const r = await logNow(await activeTab());
  flashBadge(!r.ok ? '✗' : r.sent ? '✓' : '…', !r.ok ? '#e7b0a4' : r.sent ? '#8faa6e' : '#d8a942');
});

chrome.alarms.create('flush', { periodInMinutes: FLUSH_EVERY_MIN });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'flush') flush();
});

chrome.runtime.onStartup.addListener(async () => { await serial(ensureRules); refreshActive(); updateBadge(); });
chrome.runtime.onInstalled.addListener(async () => {
  await serial(ensureRules);
  // items queued by the old version have no _qid; give them one so flush can track them
  await serial(async () => {
    const { q = [] } = await chrome.storage.local.get('q');
    if (q.some(e => !e._qid)) await chrome.storage.local.set({ q: q.map(e => e._qid ? e : { ...e, _qid: newQid() }) });
  });
  refreshActive();
  updateBadge();
});
