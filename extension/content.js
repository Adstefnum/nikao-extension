// Sends the page title (and its changes) and typed search text to the background.
// The background checks the title on search engines only (where it holds the query).
const api = globalThis.browser ?? chrome;
let last = '';
const sendTitle = () => {
  if (document.title && document.title !== last) api.runtime.sendMessage({ title: (last = document.title) }).catch(() => {});
};
sendTitle();
new MutationObserver(sendTitle).observe(document.querySelector('title') ?? document.documentElement, { subtree: true, childList: true, characterData: true });

// Search engines (and YouTube): their result pages are scanned below, and every box there is a search.
const SEARCH = /^(www\.|search\.)?(google\.[a-z.]+|bing\.com|duckduckgo\.com|yahoo\.com|brave\.com|ecosia\.org|startpage\.com|yandex\.[a-z]+|youtube\.com)$/;
// Only searches are checked: a card, a message or a document on an ordinary site (Trello, Docs) is not one.
const searchBox = (t) =>
  SEARCH.test(location.hostname) || t.type === 'search' || !!t.closest('[role=search], form[action*="search" i]') ||
  /search|query|^q$/i.test(`${t.name} ${t.id} ${t.getAttribute('aria-label') ?? ''} ${t.placeholder ?? ''}`);

let timer;
document.addEventListener(
  'input',
  (e) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) || t.type === 'password' || !searchBox(t)) return;
    clearTimeout(timer);
    timer = setTimeout(() => api.runtime.sendMessage({ typed: t.value.slice(0, 300) }).catch(() => {}), 250);
  },
  true,
);

// Search result pages: send each result's title + snippet, so a clean-looking search
// whose results are adult ("she is tight sfx") still closes. The background decides.
if (SEARCH.test(location.hostname)) {
  const RESULT = 'div.g, div[data-hveid], li.b_algo, article, ytd-video-renderer, ytd-reel-item-renderer, .result, .snippet';
  let sent = '';
  const scan = () => {
    const blocks = new Set();
    for (const h of document.querySelectorAll('h3, h2 a, a h2, #video-title')) blocks.add(h.closest(RESULT) ?? h.parentElement);
    const results = [...blocks].map((b) => b?.innerText?.replace(/\s+/g, ' ').slice(0, 400)).filter(Boolean).slice(0, 40);
    const key = results.join('|');
    if (results.length && key !== sent) api.runtime.sendMessage({ results: (sent = key, results) }).catch(() => {});
  };
  // The engine's spelling fix ("These are results for nasty mature audio"): a typo must not slip past the keywords.
  let fixed = '';
  const fix = () => {
    const t = document.querySelector('a#fprsl, #sp_requery a, .js-spelling-suggestion-link')?.innerText?.trim();
    if (t && t !== fixed) api.runtime.sendMessage({ typed: (fixed = t) }).catch(() => {});
  };
  let wait;
  scan();
  fix();
  new MutationObserver(() => (clearTimeout(wait), (wait = setTimeout(() => (scan(), fix()), 600)))).observe(document.body, { subtree: true, childList: true });
}
