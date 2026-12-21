'use strict';
// The tracker link (with its token) and last response live only in localStorage.
// Never commit either to this public repo.
const LINK_KEY = 'miles.link', DATA_KEY = 'miles.summary';
const $ = id => document.getElementById(id);
let busy = false, failed = '', lastTry = 0;

function read(key) { try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; } }
function save(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* still works, just no cache */ } }
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
const money = n => 'S$' + Number(n).toLocaleString('en-SG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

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
  const timer = setTimeout(() => abort.abort(), 45000);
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

function cardView(c) {
  const capped = c.cap > 0, full = capped && c.remaining <= 0;
  const box = el('article', 'card' + (full ? ' full' : capped && c.pctOfCap >= 0.8 ? ' warn' : ''));
  const top = el('div', 'top');
  top.append(el('h3', '', c.card), el('span', 'amount', !capped ? money(c.spent) : full ? 'Full' : money(c.remaining)));
  box.append(top);
  if (capped) {
    const track = el('div', 'track'), fill = el('div', 'fill');
    track.setAttribute('aria-hidden', 'true');
    fill.style.width = Math.min(100, Math.max(0, c.spent / c.cap * 100)) + '%';
    track.append(fill);
    box.append(track);
  }
  const meta = el('div', 'meta');
  meta.append(el('span', '', capped ? money(c.spent) + ' of ' + money(c.cap) : 'Spent this cycle'), el('span', '', resetText(c.cycleEnd)));
  box.append(meta);
  if (c.toQualify > 0) box.append(el('p', 'min', money(c.toQualify) + ' more to unlock bonus'));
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

function render() {
  const link = read(LINK_KEY), data = link && read(DATA_KEY);
  $('setup').hidden = !!link;
  $('refresh').hidden = $('disconnect').hidden = !link;
  $('refresh').disabled = busy;
  const when = data ? 'Updated ' + age(data.updatedAt) : '';
  $('status').textContent = !link ? '' : failed ? failed + (when ? ' ' + when + '.' : '') : busy ? (when ? when + ', refreshing…' : 'Loading…') : when;
  $('status').className = link && failed ? 'error' : '';

  const out = [];
  if (data) {
    const capped = data.cards.filter(c => c.cap > 0).sort((a, b) => b.remaining - a.remaining);
    const open = capped.filter(c => c.remaining > 0), full = capped.filter(c => c.remaining <= 0);
    const uncapped = data.cards.filter(c => !(c.cap > 0));
    [['', open], ['Cap reached', full], ['No cap', uncapped]].forEach(([title, list]) => {
      if (!list.length) return;
      if (title) out.push(el('h2', '', title));
      list.forEach(c => out.push(cardView(c)));
    });
    if (!out.length) out.push(el('p', 'meta', 'No active cards in the Cards tab.'));
  }
  $('cards').replaceChildren(...out);
}

async function refresh() {
  const link = read(LINK_KEY);
  if (!link || busy) return;
  busy = true; failed = ''; lastTry = Date.now(); render();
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
  try {
    const data = await getSummary(link);
    save(LINK_KEY, link); save(DATA_KEY, data);
    $('link').value = ''; lastTry = Date.now();
    render();
  } catch (e) { $('setup-error').textContent = e.message; }
  button.disabled = false; button.textContent = 'Connect';
});
$('refresh').addEventListener('click', refresh);
$('disconnect').addEventListener('click', () => {
  if (!confirm('Remove the tracker link and saved numbers from this device?')) return;
  localStorage.removeItem(LINK_KEY); localStorage.removeItem(DATA_KEY);
  failed = ''; render();
});
// Reopening from the home screen often resumes the old page instead of loading it.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  render();
  if (Date.now() - lastTry > 60000) refresh();
});

render();
refresh();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
