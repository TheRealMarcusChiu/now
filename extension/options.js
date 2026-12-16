// Options page: the rules board (drag-and-drop domain cards with nested,
// reorderable path rules), the unlisted-site default, a URL tester, endpoint,
// and JSON backup. All state lives in chrome.storage.local; see rules.js.
const $ = (id) => document.getElementById(id);

let rules = ltDefaultRules();
let seen = {};
const open = new Set();   // ids of expanded cards
let dragging = null;      // { kind: 'card'|'seen'|'path', ... }
let pendingRender = false;

// ---------- tiny DOM helper (textContent only, never innerHTML) ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null) el.append(kid);
  return el;
}

// ---------- persistence ----------
let toastT;
async function save() {
  await chrome.storage.local.set({ rules });
  const t = $('toast');
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), 900);
  render();
}

function cardById(id) { return rules.domains.find(c => c.id === id); }

function boardHasFocus() {
  const a = document.activeElement;
  // only typing inside a card would lose its focus/caret on re-render
  return a && /^(INPUT|SELECT)$/.test(a.tagName) && !!a.closest('#board .dcard');
}

// ---------- render ----------
function render() {
  if (boardHasFocus()) { pendingRender = true; renderTest(); return; }
  pendingRender = false;
  for (const b of $('unlistedSeg').querySelectorAll('button')) {
    b.className = rules.unlisted === b.dataset.v ? 'sel-' + b.dataset.v : '';
  }
  renderColumn('allow', $('listAllow'), $('nAllow'));
  renderColumn('ignore', $('listIgnore'), $('nIgnore'));
  renderSeen();
  renderTest();
}
$('board').addEventListener('focusout', () => setTimeout(() => { if (pendingRender && !boardHasFocus()) render(); }, 0));

function renderColumn(action, list, countEl) {
  const all = rules.domains.filter(c => c.action === action);
  const f = action === 'ignore' ? $('filterIgnore').value.trim().toLowerCase() : '';
  const shown = f ? all.filter(c => c.pattern.includes(f)) : all;
  countEl.textContent = f ? `${shown.length} / ${all.length}` : String(all.length);
  list.replaceChildren(...shown.map(cardEl));
  if (!shown.length) {
    list.append(h('div', { class: 'empty', text: f ? 'no matches'
      : action === 'allow' ? 'Nothing allowed yet, so nothing is logged.\nDrag a site here or type one above.'
      : 'Drop sites here to never log them.' }));
  }
}

function cardEl(c) {
  const isOpen = open.has(c.id);
  const other = c.action === 'allow' ? 'ignore' : 'allow';
  const pat = h('span', { class: 'pat' + (c.pattern.includes('*') ? ' wild' : ''), text: c.pattern, title: 'double-click to edit' });
  pat.addEventListener('dblclick', () => editPattern(c, pat));

  const head = h('div', { class: 'dhead', draggable: 'true' },
    h('span', { class: 'grip', text: '⋮⋮' }),
    pat,
    c.paths.length ? h('span', { class: 'badge', text: c.paths.length + ' path' + (c.paths.length === 1 ? '' : 's') }) : null,
    h('button', { class: 'ib', title: isOpen ? 'Hide path rules' : 'Path rules', text: isOpen ? '▾' : '▸',
      onclick: () => { isOpen ? open.delete(c.id) : open.add(c.id); render(); } }),
    h('button', { class: 'ib', title: `Move to ${other === 'allow' ? 'Allowed' : 'Ignored'}`, text: '⇄',
      onclick: () => { c.action = other; save(); } }),
    h('button', { class: 'ib x', title: 'Delete card', text: '×',
      onclick: () => { rules.domains = rules.domains.filter(x => x !== c); open.delete(c.id); save(); } }),
  );
  head.addEventListener('dragstart', (e) => {
    if (e.target.closest('input')) { e.preventDefault(); return; }
    dragging = { kind: 'card', id: c.id };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', c.pattern);
    const card = head.parentElement;
    e.dataTransfer.setDragImage(card, 20, 16);
    requestAnimationFrame(() => card.classList.add('dragging'));
  });
  head.addEventListener('dragend', endDrag);

  const card = h('div', { class: 'dcard ' + c.action, dataset: { id: c.id } }, head);
  if (isOpen) card.append(cardBody(c));
  return card;
}

function editPattern(c, span) {
  const inp = h('input', { type: 'text', value: c.pattern, spellcheck: 'false' });
  let finished = false;
  const done = (commit) => {
    if (finished) return;
    finished = true;
    const v = ltNormPattern(inp.value);
    if (commit && v && v !== c.pattern) {
      const dupe = rules.domains.find(x => x !== c && x.pattern === v);
      if (dupe) { flash($('iostatus'), `${v} already has a card`, 'bad'); }
      else c.pattern = v;
    }
    inp.blur();
    save();
  };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  inp.addEventListener('blur', () => done(true), { once: true });
  span.replaceChildren(inp);
  inp.focus(); inp.select();
}

function cardBody(c) {
  const fallback = c.action === 'allow' ? 'logged' : 'ignored';
  const plist = h('div', { class: 'plist', dataset: { card: c.id } }, c.paths.map(p => pathRow(c, p)));
  plist.addEventListener('dragover', (e) => onPathOver(e, plist));
  plist.addEventListener('drop', (e) => onPathDrop(e, c, plist));
  return h('div', { class: 'dbody' },
    h('div', { class: 'help', text: c.paths.length
      ? `Checked top to bottom, first match wins. No match → ${fallback}.`
      : `No path rules: every page on ${c.pattern} is ${fallback}. Add one to make exceptions.` }),
    plist,
    h('button', { class: 'ghost addpath', text: '+ path rule', onclick: () => {
      const p = { id: ltId(), match: 'contains', value: '', action: c.action === 'allow' ? 'ignore' : 'allow' };
      c.paths.push(p);
      chrome.storage.local.set({ rules }).then(() => {
        render();
        const inp = document.querySelector(`.prow[data-id="${p.id}"] input`);
        if (inp) inp.focus();
      });
    } }),
  );
}

function pathRow(c, p) {
  const sel = h('select', { title: 'How the path (+ query) is matched' },
    [['contains', 'contains'], ['prefix', 'starts with'], ['exact', 'is exactly'], ['glob', 'matches *']]
      .map(([v, t]) => h('option', { value: v, text: t, selected: p.match === v })));
  sel.addEventListener('change', () => { p.match = sel.value; save(); });
  const inp = h('input', { type: 'text', value: p.value, placeholder: p.match === 'glob' ? '/watch*' : 'keyword or /path', spellcheck: 'false' });
  inp.addEventListener('change', () => { p.value = inp.value.trim(); save(); });
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
  inp.addEventListener('input', () => { p.value = inp.value; renderTest(); });

  const grip = h('span', { class: 'pgrip', text: '⋮⋮', title: 'drag to reorder' });
  const row = h('div', { class: 'prow', dataset: { id: p.id } },
    grip, sel, inp,
    h('button', { class: 'pact ' + p.action, title: 'click to flip', text: p.action === 'allow' ? 'log' : 'ignore',
      onclick: () => { p.action = p.action === 'allow' ? 'ignore' : 'allow'; save(); } }),
    h('button', { class: 'ib x', title: 'Delete path rule', text: '×',
      onclick: () => { c.paths = c.paths.filter(x => x !== p); save(); } }),
  );
  // only the grip starts a drag, so the text field stays selectable
  grip.addEventListener('mousedown', () => { row.draggable = true; });
  row.addEventListener('mouseup', () => { row.draggable = false; });
  row.addEventListener('dragstart', (e) => {
    dragging = { kind: 'path', cardId: c.id, pathId: p.id };
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', p.value);
    e.stopPropagation();
    requestAnimationFrame(() => row.classList.add('dragging'));
  });
  row.addEventListener('dragend', (e) => { row.draggable = false; endDrag(e); });
  return row;
}

function uncovered(domain) {
  return !rules.domains.some(c => ltMatchesPattern(domain, c.pattern));
}

function renderSeen() {
  const list = $('listSeen');
  const items = Object.entries(seen)
    .filter(([d]) => uncovered(d))
    .sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last)
    .slice(0, 40);
  $('nSeen').textContent = String(items.length);
  list.replaceChildren(...items.map(([d, s]) => {
    const chip = h('div', { class: 'chip', draggable: 'true', dataset: { domain: d } },
      h('span', { class: 'grip', text: '⋮⋮' }),
      h('span', { class: 'pat', text: d, title: d }),
      h('span', { class: 'visits', text: s.n + '×' }),
      h('button', { class: 'ib', title: 'Allow', text: '✓', onclick: () => addCard(d, 'allow') }),
      h('button', { class: 'ib', title: 'Ignore', text: '⊘', onclick: () => addCard(d, 'ignore') }),
      h('button', { class: 'ib x', title: 'Dismiss', text: '×', onclick: () => dismissSeen(d) }),
    );
    chip.addEventListener('dragstart', (e) => {
      dragging = { kind: 'seen', domain: d };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', d);
      requestAnimationFrame(() => chip.classList.add('dragging'));
    });
    chip.addEventListener('dragend', endDrag);
    return chip;
  }));
  if (!items.length) list.append(h('div', { class: 'empty', text: 'Browse a bit: sites with no card show up here.' }));
}

async function dismissSeen(d) {
  delete seen[d];
  await chrome.storage.local.set({ seen });
  render();
}

// ---------- add / move ----------
function addCard(raw, action, beforeId) {
  const pattern = ltNormPattern(raw);
  if (!pattern) return false;
  let c = rules.domains.find(x => x.pattern === pattern);
  if (c) { c.action = action; rules.domains = rules.domains.filter(x => x !== c); }
  else c = { id: ltId(), pattern, action, paths: [] };
  insertCard(c, action, beforeId);
  save();
  return true;
}

// place card c into column `action`, before card `beforeId` (or at the column's end)
function insertCard(c, action, beforeId) {
  c.action = action;
  rules.domains = rules.domains.filter(x => x !== c);
  let idx = beforeId ? rules.domains.findIndex(x => x.id === beforeId) : -1;
  if (idx < 0) {
    const lastInCol = rules.domains.map(x => x.action).lastIndexOf(action);
    idx = lastInCol + 1;
  }
  rules.domains.splice(idx, 0, c);
}

for (const [inputId, btnId, action] of [['addAllow', 'addAllowBtn', 'allow'], ['addIgnore', 'addIgnoreBtn', 'ignore']]) {
  const go = () => {
    if (addCard($(inputId).value, action, rules.domains.find(x => x.action === action)?.id)) $(inputId).value = '';
  };
  $(btnId).addEventListener('click', go);
  $(inputId).addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}
$('filterIgnore').addEventListener('input', () => renderColumn('ignore', $('listIgnore'), $('nIgnore')));
$('clearSeen').addEventListener('click', async () => { seen = {}; await chrome.storage.local.set({ seen }); render(); });

// ---------- drag & drop ----------
let dropline = h('div', { class: 'dropline' });

function endDrag() {
  dragging = null;
  dropline.remove();
  document.querySelectorAll('.over').forEach(el => el.classList.remove('over'));
  document.querySelectorAll('.dragging').forEach(el => el.classList.remove('dragging'));
}

// first element whose vertical midpoint is below the pointer
function elementAfter(container, selector, y) {
  for (const el of container.querySelectorAll(`:scope > ${selector}:not(.dragging)`)) {
    const r = el.getBoundingClientRect();
    if (y < r.top + r.height / 2) return el;
  }
  return null;
}

for (const col of document.querySelectorAll('.col[data-col="allow"], .col[data-col="ignore"]')) {
  const list = col.querySelector('.list');
  col.addEventListener('dragover', (e) => {
    if (!dragging || dragging.kind === 'path') return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    document.querySelectorAll('.col.over').forEach(el => el !== col && el.classList.remove('over'));
    col.classList.add('over');
    const after = elementAfter(list, '.dcard', e.clientY);
    if (after) list.insertBefore(dropline, after); else list.append(dropline);
  });
  col.addEventListener('dragleave', (e) => {
    if (!col.contains(e.relatedTarget)) { col.classList.remove('over'); dropline.remove(); }
  });
  col.addEventListener('drop', (e) => {
    if (!dragging || dragging.kind === 'path') return;
    e.preventDefault();
    const action = col.dataset.col;
    const next = dropline.nextElementSibling;
    const beforeId = next && next.classList.contains('dcard') ? next.dataset.id : null;
    const d = dragging;
    endDrag();
    if (d.kind === 'card') {
      const c = cardById(d.id);
      if (c && c.id !== beforeId) { insertCard(c, action, beforeId); save(); }
    } else if (d.kind === 'seen') {
      addCard(d.domain, action, beforeId);
    }
  });
}

function onPathOver(e, plist) {
  if (!dragging || dragging.kind !== 'path') return;
  e.preventDefault();
  e.stopPropagation();
  e.dataTransfer.dropEffect = 'move';
  const after = elementAfter(plist, '.prow', e.clientY);
  if (after) plist.insertBefore(dropline, after); else plist.append(dropline);
}

function onPathDrop(e, target, plist) {
  if (!dragging || dragging.kind !== 'path') return;
  e.preventDefault();
  e.stopPropagation();
  const next = dropline.nextElementSibling;
  const beforeId = next && next.classList.contains('prow') ? next.dataset.id : null;
  const d = dragging;
  endDrag();
  const src = cardById(d.cardId);
  const p = src && src.paths.find(x => x.id === d.pathId);
  if (!p || p.id === beforeId) return;
  src.paths = src.paths.filter(x => x !== p);   // can move between cards too
  const idx = beforeId ? target.paths.findIndex(x => x.id === beforeId) : -1;
  if (idx < 0) target.paths.push(p); else target.paths.splice(idx, 0, p);
  save();
}

// ---------- unlisted default, pause, tester ----------
$('unlistedSeg').addEventListener('click', (e) => {
  const v = e.target.dataset && e.target.dataset.v;
  if (v && v !== rules.unlisted) { rules.unlisted = v; save(); }
});
$('paused').addEventListener('change', () => chrome.storage.local.set({ paused: $('paused').checked }));

$('minSeconds').addEventListener('change', async () => {
  const n = Math.round(Number($('minSeconds').value));
  if (!Number.isFinite(n) || n < 1 || n > 3600) {
    flash($('minStatus'), 'enter 1 to 3600', 'bad');
    return;
  }
  $('minSeconds').value = n;
  await chrome.storage.local.set({ minSeconds: n });
  flash($('minStatus'), 'saved ✓', 'ok');
});

function renderTest() {
  let u = $('testUrl').value.trim();
  const v = $('testVerdict');
  if (!u) { v.className = 'verdict'; $('testText').textContent = '—'; $('testText').className = 'dim'; return; }
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  const d = ltDecide(rules, u);
  v.className = 'verdict ' + (d.log ? 'on' : 'off');
  $('testText').className = '';
  $('testText').replaceChildren(h('b', { text: !d.log ? 'Not logged' : d.watchOnly ? 'Watch time only' : 'Logged' }), ' · ' + d.reason);
}
$('testUrl').addEventListener('input', renderTest);

// ---------- endpoint ----------
function flash(el, msg, cls) {
  el.className = 'msg ' + (cls || 'ok');
  el.textContent = msg;
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.textContent = ''; }, 2600);
}
function endpointValue() { return $('endpoint').value.trim().replace(/\/+$/, ''); }
$('test').addEventListener('click', async () => {
  flash($('teststatus'), 'testing…', 'dim');
  try {
    const res = await fetch(endpointValue() + '/log', { method: 'OPTIONS' });
    flash($('teststatus'), res.ok ? 'connected ✓' : 'HTTP ' + res.status + ' ✗', res.ok ? 'ok' : 'bad');
  } catch {
    flash($('teststatus'), 'unreachable ✗ (is node server/server.mjs running?)', 'bad');
  }
});
$('saveEndpoint').addEventListener('click', async () => {
  await chrome.storage.local.set({ endpoint: endpointValue() });
  flash($('teststatus'), 'saved ✓', 'ok');
});

// ---------- backup ----------
$('exportBtn').addEventListener('click', () => {
  $('io').value = JSON.stringify(rules, null, 2);
  $('io').select();
  flash($('iostatus'), 'exported (copy it from the box)', 'ok');
});
$('importBtn').addEventListener('click', () => {
  try {
    const parsed = JSON.parse($('io').value);
    if (!parsed || !Array.isArray(parsed.domains)) throw new Error('missing "domains" array');
    rules = ltSanitizeRules(parsed);
    open.clear();
    save();
    flash($('iostatus'), `imported ${rules.domains.length} cards ✓`, 'ok');
  } catch (err) {
    flash($('iostatus'), 'import failed: ' + err.message, 'bad');
  }
});
$('resetBtn').addEventListener('click', () => {
  const b = $('resetBtn');
  if (b.dataset.armed !== '1') {
    b.dataset.armed = '1'; b.textContent = 'Click again to reset';
    setTimeout(() => { b.dataset.armed = '0'; b.textContent = 'Reset board'; }, 3000);
    return;
  }
  b.dataset.armed = '0'; b.textContent = 'Reset board';
  rules = ltDefaultRules();
  open.clear();
  save();
  flash($('iostatus'), 'board reset ✓', 'ok');
});

// ---------- live sync with popup / background ----------
function stableJson(v) {
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  // storage hands objects back with keys re-ordered, so compare order-independently
  if (changes.rules && stableJson(changes.rules.newValue) !== stableJson(rules)) {
    rules = ltSanitizeRules(changes.rules.newValue);
    render();
  }
  if (changes.seen) { seen = changes.seen.newValue || {}; renderSeen(); }
  if (changes.paused) $('paused').checked = !!changes.paused.newValue;
  if (changes.minSeconds && document.activeElement !== $('minSeconds')) $('minSeconds').value = changes.minSeconds.newValue || 5;
});

(async () => {
  const s = await chrome.storage.local.get(['rules', 'seen', 'paused', 'endpoint', 'minSeconds', 'excluded', 'excludedUrls']);
  // the service worker migrates on install/update; cover the case where this
  // page opens first
  if (!s.rules) {
    rules = (s.excluded !== undefined || s.excludedUrls !== undefined)
      ? ltMigrateV1(s.excluded, s.excludedUrls) : ltDefaultRules();
    await chrome.storage.local.set({ rules });
  } else {
    rules = ltSanitizeRules(s.rules);
  }
  seen = s.seen || {};
  $('paused').checked = !!s.paused;
  $('minSeconds').value = s.minSeconds || 5;
  $('endpoint').value = s.endpoint || 'https://git.now.lan';
  render();
})();
