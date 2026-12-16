// Toolbar popup: shows whether the current page is logged (and which rule says
// so), and lets you allow/ignore its whole domain or just a path. The full
// drag-and-drop editor is the options page ("Rules board").
const $ = (id) => document.getElementById(id);

let url = null;      // current tab URL (http/https only)
let domain = null;   // host without www.
let rules = null;

async function load() {
  const s = await chrome.storage.local.get(['rules', 'paused']);
  rules = ltSanitizeRules(s.rules);
  renderPause(!!s.paused);
  render();
}

async function save() {
  await chrome.storage.local.set({ rules });
  render();
}

function exactCard() {
  return rules.domains.find(c => c.pattern === domain) || null;
}

function render() {
  const allowed = rules.domains.filter(c => c.action === 'allow').length;
  $('managesub').textContent = `${allowed} allowed · ${rules.domains.length - allowed} ignored · unlisted ${rules.unlisted === 'allow' ? 'logged' : 'ignored'}`;
  if (!url) return;

  const d = ltDecide(rules, url);
  const v = $('verdict');
  v.className = 'verdict ' + (d.log ? 'on' : 'off');
  $('vhead').textContent = !d.log ? 'Not logged' : d.watchOnly ? 'Videos logged as watches' : 'Logging this page';
  $('vwhy').textContent = d.reason;

  // domain segment reflects the exact-domain card if there is one, else the deciding card
  const card = exactCard() || d.card;
  for (const b of $('domainSeg').querySelectorAll('button')) {
    const act = b.dataset.act;
    b.className = card && card.action === act ? 'sel-' + act : '';
  }
  const ex = exactCard();
  $('clearDomain').style.display = ex ? 'inline' : 'none';
  $('pathsub').textContent = d.card
    ? `Added to the top of ${d.card.pattern}'s path rules.`
    : `Creates a ${domain} card (rest of the site stays ${rules.unlisted === 'allow' ? 'logged' : 'ignored'}).`;
}

$('domainSeg').addEventListener('click', (e) => {
  const act = e.target.dataset && e.target.dataset.act;
  if (!act) return;
  const ex = exactCard();
  if (ex) ex.action = act;
  else rules.domains.unshift({ id: ltId(), pattern: domain, action: act, paths: [] });
  save();
});

$('clearDomain').addEventListener('click', () => {
  rules.domains = rules.domains.filter(c => c.pattern !== domain);
  save();
});

function addPathRule(action) {
  const value = $('pathval').value.trim();
  if (!value) return;
  const match = $('pathmatch').value;
  let card = ltDecide(rules, url).card;
  if (!card) {
    card = { id: ltId(), pattern: domain, action: rules.unlisted, paths: [] };
    rules.domains.unshift(card);
  }
  card.paths = card.paths.filter(p => !(p.match === match && p.value.toLowerCase() === value.toLowerCase()));
  card.paths.unshift({ id: ltId(), match, value, action });
  save();
}
$('pathAllow').addEventListener('click', () => addPathRule('allow'));
$('pathIgnore').addEventListener('click', () => addPathRule('ignore'));

function renderPause(paused) {
  $('pausetoggle').checked = !paused;
  $('pausestate').className = 'state ' + (paused ? 'off' : 'on');
  $('pausestate').textContent = paused ? 'paused' : 'logging';
}
$('pausetoggle').addEventListener('change', async () => {
  await chrome.storage.local.set({ paused: !$('pausetoggle').checked });
  renderPause(!$('pausetoggle').checked);
});

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

let tabTitle = '';
$('lognow').addEventListener('click', async () => {
  const btn = $('lognow'), st = $('lognowstatus');
  btn.disabled = true;
  st.className = 'dim'; st.textContent = 'sending…';
  const r = await chrome.runtime.sendMessage({ kind: 'log-now', tab: { url, title: tabTitle } }).catch(() => null);
  if (!r || !r.ok) { st.className = 'off'; st.textContent = 'could not log: ' + ((r && r.error) || 'extension error'); btn.disabled = false; return; }
  st.className = r.sent ? 'on' : 'dim';
  st.textContent = (r.sent ? 'logged ✓' : 'queued: server unreachable, will retry')
    + (r.rule ? ` · rule added: ${r.rule.pattern} “${r.rule.value}” → log` : '');
  setTimeout(() => { btn.disabled = false; }, 1200);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.rules) { rules = ltSanitizeRules(changes.rules.newValue); render(); }
  if (changes.paused) renderPause(!!changes.paused.newValue);
});

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const u = tab && tab.url;
  if (u && /^https?:/.test(u)) {
    url = u;
    tabTitle = tab.title || '';
    domain = ltDomainOf(u);
    $('lognow').disabled = false;
    $('domain').textContent = domain;
    $('domain').className = '';
    $('controls').style.display = 'flex';
    const path = new URL(u).pathname;
    $('pathval').value = path === '/' ? '/' : path.replace(/\/+$/, '');
  } else {
    $('domain').textContent = 'this page';
    $('vhead').textContent = 'Not trackable';
    $('vwhy').textContent = 'only http(s) pages are logged';
  }
  await load();
})();
