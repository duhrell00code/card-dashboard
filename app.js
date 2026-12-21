'use strict';
// The tracker link (with its token) and last response live only in localStorage.
// Never commit either to this public repo.
const LINK_KEY = 'miles.link', DATA_KEY = 'miles.summary', OTHER_KEY = 'miles.otherOpen';
const $ = id => document.getElementById(id);
let busy = false, failed = '', lastTry = 0, hiddenAt = 0;

function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } }
function save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* still works, just no cache */ } }
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
const money = n => (n < 0 ? '-' : '') + 'S$' + Math.abs(n).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function cleanLink(text) {
  try {
    const u = new URL(text.trim());
    if (u.origin !== 'https://script.google.com' || !/^\/macros\/.+\/exec$/.test(u.pathname)) return null;
    const token = u.searchParams.get('token');
    if (!token) return null;
    return u.origin + u.pathname + '?token=' + encodeURIComponent(token);
  } catch (e) { return null; }
}

async function getSummary(link) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90000);
  try {
    const res = await fetch(link, { cache: 'no-store', credentials: 'omit', signal: abort.signal });
    const data = await res.json();
    if (data.error === 'unauthorized') throw new Error('The token was not accepted.');
    if (!Array.isArray(data.cards)) throw new Error('The tracker sent an unexpected reply.');
    return data;
  } catch (e) {
    if (/^The t/.test(e.message)) throw e;
    throw new Error('Could not reach the tracker.');
  } finally { clearTimeout(timer); }
}

// cycleEnd is the last day of the cycle in Singapore, so it resets the day after.
function daysToReset(cycleEnd) {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });
  return Math.round((Date.parse(cycleEnd) - Date.parse(today)) / 86400000) + 1;
}
function resetText(cycleEnd) {
  const days = daysToReset(cycleEnd);
  if (days <= 0) return 'Cycle ended, needs refresh';
  const date = new Date(Date.parse(cycleEnd) + 86400000).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return 'Resets ' + date + (days === 1 ? ' (tomorrow)' : ' (' + days + ' days)');
}

// Large figures drop the cents, rounded down so they never overstate what is left.
const left = n => n < 1 ? money(n) : 'S$' + Math.floor(n).toLocaleString('en-SG');

// "UOB Preferred Platinum Visa Card" -> "Preferred Platinum" (the bank is shown beside it).
function shortName(name, bank) {
  let s = name;
  if (bank && s.toLowerCase().startsWith(bank.toLowerCase() + ' ')) s = s.slice(bank.length + 1);
  return s.replace(/(\s+(visa|mastercard|credit))*\s+card$/i, '').trim() || name;
}

// Entries named "Card (Category)" are one physical card when at least two share a
// name, bank and cycle. Each category keeps its own cap; the minimum spend is shared.
function groupCards(cards) {
  const parsed = cards.map(c => {
    const m = /^(.*\S)\s*\(([^)]*)\)$/.exec(c.card);
    return { c, base: m && m[1], label: m && m[2], key: m && JSON.stringify([m[1], c.bank, c.cycleEnd]) };
  });
  const groups = [], byKey = new Map();
  parsed.forEach(p => {
    const split = p.key && parsed.filter(q => q.key === p.key).length > 1;
    let g = split && byKey.get(p.key);
    if (!g) {
      g = { name: split ? p.base : p.c.card, bank: p.c.bank || '', cycleEnd: p.c.cycleEnd, split: !!split, items: [] };
      groups.push(g);
      if (split) byKey.set(p.key, g);
    }
    g.items.push({ ...p.c, label: split ? p.label : '' });
  });
  groups.forEach(g => {
    g.capped = g.items.filter(c => c.cap > 0).sort((a, b) => b.remaining - a.remaining);
    g.uncapped = g.items.filter(c => !(c.cap > 0));
    g.toQualify = Math.max(0, ...g.items.map(c => c.toQualify || 0));
    g.title = shortName(g.name, g.bank);
  });
  // Two cards must never end up with the same label.
  const id = g => g.bank + '|' + g.title, seen = groups.map(id);
  groups.filter(g => seen.filter(x => x === id(g)).length > 1).forEach(g => { g.clash = true; });
  groups.forEach(g => { if (g.clash) g.title = g.name; });
  return groups;
}

function heading(g) {
  const h = el('h3', '', g.title);
  if (g.bank && g.title !== g.name) h.append(' ', el('span', 'bank', g.bank));
  return h;
}
const spentText = c => c.cap > 0 ? money(c.spent) + ' of ' + money(c.cap) : money(c.spent) + ' spent this cycle';

// 50 squares, each 2% of the cap, filling left to right. Any spend shows at least
// one, and the bar only looks full once the cap is reached.
const filled = new Set();   // bars that have already played their fill this visit
const watcher = 'IntersectionObserver' in window && new IntersectionObserver(entries => entries.forEach(e => {
  if (!e.isIntersecting) return;
  watcher.unobserve(e.target);
  setTimeout(() => filled.add(e.target.dataset.key), 950);   // counts as played only once finished
  e.target.classList.replace('wait', 'go');
}), { threshold: 0.6 });

function squares(c) {
  const n = c.spent <= 0 ? 0 : c.remaining <= 0 ? 50 : Math.min(49, Math.max(1, Math.round(c.spent / c.cap * 50)));
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), box = el('div', 'squares');
  svg.setAttribute('viewBox', '0 0 323 24');
  svg.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 50; i++) {
    const q = document.createElementNS(NS, 'rect'), col = i >> 1;
    Object.entries({ x: col * 13, y: i % 2 * 13, width: 11, height: 11, rx: 2.5, class: i < n ? 'on' : 'off' }).forEach(([k, v]) => q.setAttribute(k, v));
    q.style.setProperty('--c', col);
    svg.append(q);
  }
  box.append(svg);
  box.dataset.key = c.card;
  if (watcher && !filled.has(c.card)) { box.classList.add('wait'); watcher.observe(box); }
  return box;
}

// Heading, amount left and squares. The large amount always means money left.
function capRows(c, title) {
  const top = el('div', 'top');
  top.append(title, el('span', 'amount', c.remaining <= 0 ? 'Full' : left(c.remaining)));
  return [top, squares(c)];
}
const level = c => c.remaining <= 0 ? ' full' : c.pctOfCap >= 0.8 ? ' warn' : '';

function metaRow(...texts) {
  const m = el('div', 'meta');
  texts.forEach(t => m.append(el('span', '', t)));
  return m;
}

function cardView(g) {
  const box = el('article', 'card'), reset = resetText(g.cycleEnd);
  if (g.split) {
    const head = metaRow(reset);
    head.classList.add('head');
    head.prepend(heading(g));
    box.append(head);
    // Uncapped categories are listed separately, unless the card has nothing else.
    (g.capped.length ? g.capped : g.uncapped).forEach(c => {
      const row = el('div', 'bucket' + (c.cap > 0 ? level(c) : ''));
      row.append(...(c.cap > 0 ? capRows(c, el('h4', '', c.label)) : [el('h4', '', c.label)]), metaRow(spentText(c)));
      box.append(row);
    });
    if (g.toQualify > 0) box.append(el('p', 'min', money(g.toQualify) + ' more in total to unlock bonus'));
  } else {
    const c = g.items[0];
    if (c.cap > 0) { box.className += level(c); box.append(...capRows(c, heading(g))); }
    else box.append(heading(g));
    box.append(metaRow(spentText(c), reset));
    if (g.toQualify > 0) box.append(el('p', 'min', money(g.toQualify) + ' more to unlock bonus'));
  }
  return box;
}

// Uncapped categories of split cards, tucked away; remembers whether it was open.
function otherView(groups) {
  const rows = groups.filter(g => g.split && g.capped.length)
    .flatMap(g => g.uncapped.map(c => {
      const row = el('div', 'other');
      row.append(el('h4', '', g.title + ', ' + c.label), metaRow(spentText(c)));
      return row;
    }));
  if (!rows.length) return null;
  const box = el('details');
  box.open = read(OTHER_KEY) === true;
  box.append(el('summary', '', 'Uncapped categories (' + rows.length + ')'), ...rows);
  box.addEventListener('toggle', () => save(OTHER_KEY, box.open));
  return box;
}

function age(iso) {
  const min = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return min + ' min ago';
  if (min < 1440) return Math.floor(min / 60) + ' hr ago';
  const d = Math.floor(min / 1440);
  return d + (d === 1 ? ' day ago' : ' days ago');
}

function renderStatus() {
  const link = read(LINK_KEY), data = link && read(DATA_KEY);
  $('setup').hidden = !!link;
  $('refresh').hidden = $('disconnect').hidden = !link;
  $('refresh').disabled = busy;
  const when = data ? 'Updated ' + age(data.updatedAt) : '';
  $('status').textContent = !link ? '' : failed ? failed + (when ? ' ' + when + '.' : '') : busy ? (when ? when + ', refreshing…' : 'Loading…') : when;
  $('status').className = link && failed ? 'error' : '';
}

function render() {
  renderStatus();
  const data = read(LINK_KEY) && read(DATA_KEY);
  if (watcher) watcher.disconnect();
  const out = [];
  if (data) {
    const groups = groupCards(data.cards);
    const capped = groups.filter(g => g.capped.length).sort((a, b) => b.capped[0].remaining - a.capped[0].remaining);
    const open = capped.filter(g => g.capped[0].remaining > 0), full = capped.filter(g => g.capped[0].remaining <= 0);
    const uncapped = groups.filter(g => !g.capped.length);
    [['', open], ['Cap reached', full], ['No cap', uncapped]].forEach(([title, list]) => {
      if (!list.length) return;
      if (title) out.push(el('h2', '', title));
      list.forEach(g => out.push(cardView(g)));
    });
    const other = otherView(groups);
    if (other) out.push(other);
    if (!out.length) out.push(el('p', 'meta', 'No active cards in the Cards tab.'));
  }
  $('cards').replaceChildren(...out);
}

async function refresh() {
  const link = read(LINK_KEY);
  if (!link || busy) return;
  busy = true; failed = ''; lastTry = Date.now(); renderStatus();
  try {
    const data = await getSummary(link);
    if (read(LINK_KEY) === link) save(DATA_KEY, data);
  } catch (e) { failed = e.message; }
  busy = false; render();
}

$('setup').addEventListener('submit', async ev => {
  ev.preventDefault();
  const button = $('setup').querySelector('button'), link = cleanLink($('link').value);
  $('setup-error').textContent = '';
  if (!link) { $('setup-error').textContent = 'That should be a script.google.com link ending in /exec?token=…'; return; }
  button.disabled = true; button.textContent = 'Connecting…';
  const slow = setTimeout(() => { button.textContent = 'Still connecting, this can take a minute…'; }, 8000);
  try {
    const data = await getSummary(link);
    save(LINK_KEY, link); save(DATA_KEY, data);
    $('link').value = ''; lastTry = Date.now();
    render();
  } catch (e) { $('setup-error').textContent = e.message; }
  clearTimeout(slow);
  button.disabled = false; button.textContent = 'Connect';
});
$('refresh').addEventListener('click', refresh);
$('disconnect').addEventListener('click', () => {
  if (!confirm('Remove the tracker link and saved numbers from this device?')) return;
  localStorage.removeItem(LINK_KEY); localStorage.removeItem(DATA_KEY); localStorage.removeItem(OTHER_KEY);
  failed = ''; filled.clear(); render();
});
// Reopening from the home screen often resumes the old page instead of loading it.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (Date.now() - hiddenAt > 60000) filled.clear();   // reopened, so play the fill again
  render();
  if (Date.now() - lastTry > 60000) refresh();
});

render();
refresh();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
