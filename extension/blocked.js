const VERSES = [
  ['Whatsoever is born of God overcometh the world.', '1 John 5:4'],
  ['Sin shall not have dominion over you.', 'Romans 6:14'],
  ['God is faithful… will with the temptation also make a way to escape.', '1 Corinthians 10:13'],
  ['Walk in the Spirit, and ye shall not fulfil the lust of the flesh.', 'Galatians 5:16'],
  ['Resist the devil, and he will flee from you.', 'James 4:7'],
  ['Flee also youthful lusts: but follow righteousness.', '2 Timothy 2:22'],
];
const q = new URLSearchParams(location.search);
document.getElementById('what').textContent = q.get('u') ?? '';
document.getElementById('why').textContent = [q.get('r'), q.get('w')].filter(Boolean).join(' · ');
const [v, ref] = VERSES[Math.floor(Math.random() * VERSES.length)];
const bq = document.getElementById('verse');
bq.textContent = `"${v}"`;
const cite = document.createElement('cite');
cite.textContent = ref;
bq.appendChild(cite);

// From the 2nd blocked try today: call the partner now (name, number, WhatsApp link).
const api = globalThis.browser ?? chrome;
api.runtime.sendMessage({ blockedTry: { rule: q.get('r') ?? 'Blocked', why: q.get('w') ?? '', u: q.get('u') ?? '' } }).then((t) => {
  if (!t || t.today < 2) return;
  const nth = t.today === 2 ? '2nd' : t.today === 3 ? '3rd' : `${t.today}th`;
  const box = document.getElementById('call');
  const p = t.partner;
  document.getElementById('callText').textContent = p
    ? `This is your ${nth} try today. Call ${p.name} now, before anything else.`
    : `This is your ${nth} try today. Add an accountability partner in the Nikao app, so you have someone to call.`;
  if (p?.phone) {
    document.getElementById('num').textContent = `${p.name}: ${p.phone}`;
    const wa = document.getElementById('wa');
    wa.href = `https://wa.me/${p.phone.replace(/\D/g, '')}`;
    wa.textContent = `WhatsApp ${p.name} now`;
    wa.hidden = false;
  }
  box.hidden = false;
}, () => {});
