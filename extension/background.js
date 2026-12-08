// Policy comes from the Nikao desktop daemon (127.0.0.1:47800), or, on machines
// without it, straight from the sync account (link code in Options).
import { SAFE_URL_RULES, YOUTUBE_HEADER_RULE, compile, defaultPolicy, dnrRules, hostOf, matchResults, matchTitle, matchText, matchUrl, useCatalog } from './lib/engine.js';
import { countTry, triesToday } from './lib/tries.js';
import { strong, verdict, videoVerdict } from './lib/nsfw.js';

const api = globalThis.browser ?? chrome;
const DAEMON = 'http://127.0.0.1:47800';
let compiled = null;
let usage = {}; // minutes used today per rule id (daily allowances), from the daemon or counted here

const browserKey = () => {
  if (navigator.userAgent.includes('Firefox/')) return 'firefox';
  if (navigator.brave) return 'brave';
  const brands = (navigator.userAgentData?.brands ?? []).map((b) => b.brand);
  if (brands.includes('Microsoft Edge')) return 'edge';
  if (brands.includes('Opera')) return 'opera';
  if (brands.includes('Vivaldi')) return 'vivaldi';
  return 'chrome'; // Chrome, Arc and other Chromium builds
};

async function refresh() {
  try {
    const res = await fetch(`${DAEMON}/ext/policy`);
    if (res.ok) compiled = await res.json();
  } catch {
    const { link, relay } = await api.storage.local.get(['link', 'relay']);
    if (link) {
      try {
        const [id, key] = link.split('.');
        const base = relay || 'https://nikao-relay.vercel.app';
        // The catalog carries the admin's global lists (the daemon does this itself); offline: the last copy.
        const cat = await fetch(`${base}/api/catalog`).then((c) => (c.ok ? c.json() : null)).catch(() => null);
        if (cat) await api.storage.local.set({ catalog: cat });
        const stored = cat ?? (await api.storage.local.get('catalog')).catalog;
        if (stored) useCatalog(stored);
        const r = await fetch(`${base}/api/policy/get`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, key }) });
        if (r.ok) compiled = compile((await r.json()).policy);
      } catch {}
    }
  }
  if (compiled) await api.storage.local.set({ compiled });
  // ponytail: no daemon and no link (or a fresh install): the built-in defaults, never nothing.
  else compiled = (await api.storage.local.get('compiled')).compiled ?? compile(defaultPolicy());
  await syncRules().catch((e) => console.warn('Nikao: syncRules failed', e));
}

async function heartbeat() {
  const incognito = await api.extension.isAllowedIncognitoAccess();
  fetch(`${DAEMON}/ext/heartbeat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ browser: browserKey(), incognito }) }).catch(() => {});
}

// The block page reports itself (reportTry), so a page blocked by a network rule counts too.
function block(tabId, url, hit) {
  const page = api.runtime.getURL(`blocked.html?u=${encodeURIComponent(url.slice(0, 300))}&r=${encodeURIComponent(hit.name)}&w=${encodeURIComponent(hit.why)}`);
  api.tabs.update(tabId, { url: page });
}

// A blocked try: the daemon counts it (all browsers, DNS, apps) and tells the account.
// Without the daemon, this browser counts (hits within 60 s are one try) and posts
// each try to the sync account, queued while offline. Returns {today, partner}.
async function reportTry(rule, why, site = '') {
  try {
    const res = await fetch(`${DAEMON}/ext/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ what: site, rule, why }) });
    if (res.ok) return await res.json();
  } catch {}
  const { tries, pending = [], link } = await api.storage.local.get(['tries', 'pending', 'link']);
  const c = countTry(tries);
  const next = { tries: c.tries };
  if (c.counted && link) next.pending = [...pending, { rule: String(rule).slice(0, 80), site, day: c.tries.day, at: c.tries.last }].slice(-50);
  await api.storage.local.set(next);
  await sendTries();
  const { acct, partner = null } = await api.storage.local.get(['acct', 'partner']);
  return { today: triesToday(Date.now(), c.tries, acct), partner };
}

async function sendTries() {
  const { pending = [], link, relay } = await api.storage.local.get(['pending', 'link', 'relay']);
  if (!link || !pending.length) return;
  const [id, key] = link.split('.');
  const left = [];
  for (const t of pending) {
    try {
      const r = await fetch(`${relay || 'https://nikao-relay.vercel.app'}/api/account/event`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...t, id, key }), signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const b = await r.json();
        await api.storage.local.set({ acct: { day: t.day, n: b.today }, partner: b.partner ?? null });
      } else if (r.status >= 500) left.push(t);
    } catch { left.push(t); }
  }
  await api.storage.local.set({ pending: left });
}

// Network rules: blocked sites, words and pages never load, and search URLs carry
// SafeSearch. Rebuilt from the live rules on every refresh (schedules, allowances).
let lastRules = '';
// Split a regex on "|" outside groups and classes only, so "(?:\\+|%20)" and raw
// patterns stay whole (a half-group like "%20" alone would match every URL).
function topLevel(rx) {
  const parts = [];
  let depth = 0, cls = false, cur = '';
  for (let i = 0; i < rx.length; i++) {
    const ch = rx[i];
    if (ch === '\\') { cur += ch + (rx[++i] ?? ''); continue; }
    if (cls) { if (ch === ']') cls = false; }
    else if (ch === '[') cls = true;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '|' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

// Split any regex the browser refuses (RE2 memory limit, non-ASCII text) until each part fits,
// then keep at most the browser's regex rule count. The navigation check covers what is left out.
async function fit(rules) {
  const out = [];
  const ok = async (rx) => !/[^\x00-\x7f]/.test(rx) && (await api.declarativeNetRequest.isRegexSupported?.({ regex: rx, isCaseSensitive: false }))?.isSupported !== false;
  const put = async (r, rx) => {
    if (await ok(rx)) return out.push({ ...r, condition: { ...r.condition, regexFilter: rx } });
    const parts = topLevel(rx);
    if (parts.length < 2) return; // a single term too big: the navigation check still covers it
    const h = parts.length >> 1;
    await put(r, parts.slice(0, h).join('|'));
    await put(r, parts.slice(h).join('|'));
  };
  for (const r of rules) {
    if (r.condition.regexFilter) await put(r, r.condition.regexFilter);
    else out.push(r);
  }
  // Over the cap the browser refuses the whole update, domain rules too. Higher priority (SafeSearch, allows) first.
  const max = (api.declarativeNetRequest.MAX_NUMBER_OF_REGEX_RULES ?? 1000) - 10;
  const regex = out.filter((r) => r.condition.regexFilter).sort((a, b) => (b.priority ?? 1) - (a.priority ?? 1));
  if (regex.length > max) console.warn(`Nikao: ${regex.length - max} regex rules over the browser limit, left to the navigation check`);
  return [...out.filter((r) => !r.condition.regexFilter), ...regex.slice(0, max)].map((r, i) => ({ ...r, id: i + 1 }));
}

// One update at a time: two at once clash on rule ids.
let syncing = Promise.resolve();
const syncRules = () => (syncing = syncing.then(syncNow, syncNow));

async function syncNow() {
  if (!compiled) return;
  const rules = dnrRules(compiled, Date.now(), usage);
  // Above every allow rule (priority 3), so an allowed site or phrase never drops SafeSearch.
  for (const s of SAFE_URL_RULES)
    rules.push({ id: rules.length + 1, priority: 4, action: { type: 'redirect', redirect: { transform: { queryTransform: { addOrReplaceParams: [{ key: s.key, value: s.value }] } } } }, condition: { regexFilter: s.regexFilter, resourceTypes: ['main_frame'] } });
  rules.push({ ...YOUTUBE_HEADER_RULE, id: rules.length + 1 });
  const key = JSON.stringify(rules);
  if (key === lastRules) return;
  const old = (await api.declarativeNetRequest.getDynamicRules()).map((r) => r.id);
  const add = await fit(rules);
  try {
    await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old, addRules: add });
  } catch (e) {
    // One bad rule fails the whole update and leaves no rules: add them one by one, skip the bad ones.
    console.warn('Nikao: rule update failed, adding one by one', e);
    await api.declarativeNetRequest.updateDynamicRules({ removeRuleIds: old }).catch(() => {});
    for (const r of add) await api.declarativeNetRequest.updateDynamicRules({ addRules: [r] }).catch((err) => console.warn('Nikao: rule skipped', err?.message, JSON.stringify(r).slice(0, 300)));
  }
  lastRules = key;
}

async function check(tabId, url) {
  if (!/^https?:/.test(url)) return;
  if (!compiled) await refresh();
  if (!compiled) return;
  const hit = matchUrl(compiled, url, Date.now(), usage);
  if (hit) block(tabId, url, hit);
}

// The last address each tab asked for: a network-rule block page carries no address of its own.
const lastNav = new Map();
api.tabs.onRemoved.addListener((id) => lastNav.delete(id));
api.webNavigation.onBeforeNavigate.addListener((d) => d.frameId === 0 && (/^https?:/.test(d.url) && lastNav.set(d.tabId, d.url), check(d.tabId, d.url)));
api.webNavigation.onHistoryStateUpdated.addListener((d) => d.frameId === 0 && check(d.tabId, d.url)); // SPA navigation
api.tabs.onUpdated.addListener((tabId, info) => info.url && check(tabId, info.url));

// The block page asks for tries today and the partner to call.
api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!msg?.blockedTry || sender.url?.split('?')[0] !== api.runtime.getURL('blocked.html')) return;
  // The site (host only) goes to the partner, so a word on a work site doesn't read like porn.
  const site = hostOf(msg.blockedTry.u || lastNav.get(sender.tab?.id) || '');
  reportTry(msg.blockedTry.rule ?? 'Blocked', msg.blockedTry.why ?? '', site).then(reply, () => reply({ today: 0, partner: null }));
  return true;
});

const SEARCH_HOST = /^(www\.|search\.)?(google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|brave\.com|ecosia\.org|startpage\.com|yandex\.[a-z]+|youtube\.com)$/;
// Content script reports page titles and text typed into search boxes.
api.runtime.onMessage.addListener((msg, sender) => {
  if (!compiled || !sender.tab) return;
  // The relay's admin page and hosted app are where blocked sites and words are typed in, so typed text is free there.
  // The built-in address only: a relay address from the options could point this at any site.
  if (msg.typed != null && sender.tab.url?.startsWith('https://nikao-relay.vercel.app/')) return;
  const now = Date.now();
  // A title is checked on search engines only (it repeats the query there); elsewhere a word in a title is not a search.
  const search = SEARCH_HOST.test(new URL(sender.tab.url ?? 'about:blank').hostname);
  const hit = msg.title != null ? (search ? matchTitle(compiled, msg.title, now, usage) : null) : msg.typed != null ? matchText(compiled, msg.typed, now, usage) : Array.isArray(msg.results) ? matchResults(compiled, msg.results.slice(0, 40).map(String), now, usage) : null;
  if (hit) block(sender.tab.id, sender.tab.url ?? '', hit);
});

// On-device image filter (imgguard.js + offscreen.js). Content scripts ask
// {nsfw: {url} | {data} | {shot}}; the answer is {unsafe, why} | {error} | {off}.
// Pictures are classified on this device only. Verdicts are cached by URL.
const nsfwCache = new Map();
let classifier = null;

async function ensureClassifier() {
  if (api.offscreen) {
    if (await api.offscreen.hasDocument?.()) return true;
    classifier ??= api.offscreen
      .createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'Classify pictures on this device to blur explicit ones.' })
      .catch((e) => { if (!/single offscreen/i.test(String(e))) throw e; })
      .finally(() => { classifier = null; });
    await classifier;
    return true;
  }
  // Firefox: the background is a page, so the classifier runs in an iframe there.
  if (typeof document === 'undefined') return false;
  if (!document.getElementById('nikao-classifier')) {
    const f = document.createElement('iframe');
    f.id = 'nikao-classifier';
    f.src = api.runtime.getURL('offscreen.html');
    classifier = new Promise((r) => f.addEventListener('load', r, { once: true }));
    document.body.appendChild(f);
  }
  await classifier;
  return true;
}

let lastShot = 0;
async function screenshot(windowId) {
  // Chrome allows about 2 captures a second for the whole extension.
  const wait = lastShot + 600 - Date.now();
  lastShot = Math.max(Date.now(), lastShot + 600);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return api.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 80 });
}

async function nsfwCheck(req, tab) {
  if (!(await ensureClassifier().catch(() => false))) return { off: true };
  if (req.shot) {
    if (!tab.active) return { skip: true }; // a capture would show another tab
    req = { video: req.video, shot: { ...req.shot, image: await screenshot(tab.windowId) } };
  }
  const key = req.url;
  if (key && nsfwCache.has(key)) return nsfwCache.get(key);
  const p = api.runtime.sendMessage({ nikaoOff: 'classify', req }).then(async (r) => {
    if (!r?.scores) return { error: true };
    let why = verdict(r.scores, !!req.video);
    // A flagged video frame gets a second opinion from Marqo, which can veto NSFWJS's weaker calls.
    if (req.video && why && !strong(r.scores)) {
      const m = await api.runtime.sendMessage({ nikaoOff: 'classify', req: { ...req, marqo: true } }).catch(() => null);
      why = videoVerdict(r.scores, m?.marqo);
    }
    return why ? { unsafe: true, why, strong: strong(r.scores) } : { unsafe: false };
  });
  if (key) {
    nsfwCache.set(key, p);
    p.then((v) => v.error && nsfwCache.delete(key), () => nsfwCache.delete(key));
    if (nsfwCache.size > 5000) nsfwCache.delete(nsfwCache.keys().next().value);
  }
  return p;
}

api.runtime.onMessage.addListener((msg, sender, reply) => {
  if (!sender.tab) return;
  if (msg?.nsfw) {
    nsfwCheck(msg.nsfw, sender.tab).then(reply, () => reply({ error: true }));
    return true;
  }
  // Explicit pictures only blur: a page closes (and counts a try) for its site or a keyword, never for pictures.
});

// Daily allowances: every tick, the focused tab's site counts half a minute for each
// allowance rule it falls under; once a rule's minutes are used up, the tab is blocked.
async function countTime(minutes) {
  if (!compiled) return;
  const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  const focused = tab && (await api.windows.get(tab.windowId)).focused;
  const ids = focused && /^https?:/.test(tab.url ?? '')
    ? compiled.rules.filter((r) => r.limitMin > 0 && matchUrl({ ...compiled, rules: [{ ...r, limitMin: 0 }] }, tab.url)).map((r) => r.id)
    : [];
  try {
    const res = await fetch(`${DAEMON}/ext/usage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids, minutes }) });
    if (res.ok) usage = await res.json();
  } catch {
    // No daemon: count in this browser only.
    const day = new Date().toDateString();
    const saved = (await api.storage.local.get('usage')).usage;
    const rules = saved?.day === day ? saved.rules : {};
    for (const id of ids) rules[id] = (rules[id] ?? 0) + minutes;
    await api.storage.local.set({ usage: { day, rules } });
    usage = rules;
  }
  if (ids.length) check(tab.id, tab.url);
  syncRules().catch(() => {});
}

api.alarms.create('nikao', { periodInMinutes: 0.5 });
api.alarms.onAlarm.addListener(() => (refresh(), heartbeat(), countTime(0.5), sendTries().catch(() => {})));
// Load the picture model now, not on the first picture (it takes 1-3 s).
const warm = () => ensureClassifier().then((ok) => ok && api.runtime.sendMessage({ nikaoOff: 'warm' })).catch(() => {});
api.runtime.onStartup?.addListener(() => (refresh(), heartbeat(), warm()));
api.runtime.onInstalled?.addListener(warm);
refresh();
heartbeat();
