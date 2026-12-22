'use strict';
// The tracker link (with its token) and last response live only in localStorage.
// Never commit either to this public repo.
const LINK_KEY = 'miles.link', DATA_KEY = 'miles.summary', TX_KEY = 'miles.tx', CAT_KEY = 'miles.categories', WRITE_KEY = 'miles.write';
const $ = id => document.getElementById(id);
let tab = 'cards', range = 'week', by = 'category', busy = false, failed = '', lastTry = 0, hiddenAt = 0;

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

async function getJson(link, ok, body) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 90000);
  try {
    const res = await fetch(link, { cache: 'no-store', credentials: 'omit', signal: abort.signal, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
    const data = await res.json();
    if (data.error === 'unauthorized') throw new Error('The token was not accepted.');
    if (!ok(data)) throw new Error('The tracker sent an unexpected reply.');
    return data;
  } catch (e) {
    if (/^The t/.test(e.message)) throw e;
    throw new Error('Could not reach the tracker.');
  } finally { clearTimeout(timer); }
}

const getSummary = link => getJson(link, d => Array.isArray(d.cards));
// An older script ignores mode=month and answers with the card summary; then
// fall back to the 20 latest transactions, which every version supports.
async function getTransactions(link) {
  const d = await getJson(link + '&mode=month', x => Array.isArray(x.transactions) || Array.isArray(x.cards));
  return d.months ? d : getJson(link + '&mode=recent&limit=20', x => Array.isArray(x.transactions));
}
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Singapore' });

// cycleEnd is the last day of the cycle in Singapore, so it resets the day after.
function daysToReset(cycleEnd) {
  return Math.round((Date.parse(cycleEnd) - Date.parse(today())) / 86400000) + 1;
}
function resetText(cycleEnd) {
  const days = daysToReset(cycleEnd);
  if (days <= 0) return 'Cycle ended, pull down to refresh';
  const date = new Date(Date.parse(cycleEnd) + 86400000).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return 'Resets ' + date + (days === 1 ? ' (tomorrow)' : ' (' + days + ' days)');
}

// Large figures drop the cents, rounded down so they never overstate what is left.
const left = n => n < 1 ? money(n) : 'S$' + Math.floor(n).toLocaleString('en-SG');

// "UOB Preferred Platinum Visa Card" -> "Preferred Platinum" (the bank is the heading above it).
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

const heading = g => el('h3', '', g.title);

// Most left first inside a bank, then reached caps, then cards without a cap.
// Banks follow the same order, by their best card.
function byBank(groups) {
  const best = g => g.capped.length ? Math.max(0, g.capped[0].remaining) : -1, banks = new Map();
  [...groups].sort((a, b) => best(b) - best(a)).forEach(g => {
    const name = g.bank.trim() || 'Other cards', key = name.toLowerCase();
    if (!banks.has(key)) banks.set(key, { name, list: [] });
    banks.get(key).list.push(g);
  });
  return [...banks.values()];
}
const spentText = c => c.cap > 0 ? money(c.spent) + ' of ' + money(c.cap) : money(c.spent) + ' spent this cycle';

// Rows of squares that fill left to right.
const filled = new Set();   // bars that have already played their fill this visit
const watcher = 'IntersectionObserver' in window && new IntersectionObserver(entries => entries.forEach(e => {
  if (!e.isIntersecting) return;
  watcher.unobserve(e.target);
  setTimeout(() => filled.add(e.target.dataset.key), 950);   // counts as played only once finished
  e.target.classList.replace('wait', 'go');
}), { threshold: 0.6 });

// rows: [filled count, class] per row. key: identifies the bar so it only plays once.
function grid(cols, rows, key) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), box = el('div', 'squares');
  svg.setAttribute('viewBox', '0 0 ' + (cols * 13 - 2) + ' ' + (rows.length * 13 - 2));
  svg.setAttribute('aria-hidden', 'true');
  rows.forEach(([n, cls], y) => {
    for (let x = 0; x < cols; x++) {
      const r = document.createElementNS(NS, 'rect');
      Object.entries({ x: x * 13, y: y * 13, width: 11, height: 11, rx: 2.5, class: x < n ? cls : 'off' }).forEach(([k, v]) => r.setAttribute(k, v));
      r.style.setProperty('--c', x * 25 / cols);
      svg.append(r);
    }
  });
  box.append(svg);
  box.dataset.key = key;
  if (watcher && !filled.has(key)) { box.classList.add('wait'); watcher.observe(box); }
  return box;
}
// A card's cap as 20 squares, 5% each. Any spend shows one; only a reached cap looks full.
function squares(c) {
  const n = c.spent <= 0 ? 0 : c.remaining <= 0 ? 20 : Math.min(19, Math.max(1, Math.round(c.spent / c.cap * 20)));
  return grid(10, [[Math.ceil(n / 2), 'on'], [Math.floor(n / 2), 'on']], c.card);
}

// One compact line: name, squares, amount. The amount always means money left.
function capRow(c, title) {
  const row = el('div', 'line' + level(c));
  row.append(title, squares(c), el('span', 'amount', c.remaining <= 0 ? 'Full' : left(c.remaining)));
  return row;
}
const level = c => c.remaining <= 0 ? ' full' : c.pctOfCap >= 0.8 ? ' warn' : '';

function metaRow(...texts) {
  const m = el('div', 'meta');
  texts.forEach(t => m.append(el('span', '', t)));
  return m;
}

const openCards = new Set();

// Closed: one line per cap. Tap to open spend, reset date and this cycle's transactions.
function cardView(g) {
  const box = el('details', 'card'), sum = el('summary'), more = el('div', 'more');
  if (g.split) {
    sum.append(heading(g));
    g.capped.forEach(c => sum.append(capRow(c, el('h4', '', c.label))));
  } else if (g.capped.length) sum.append(capRow(g.items[0], heading(g)));
  else sum.append(heading(g));
  if (!g.capped.length) sum.append(metaRow('No cap, ' + spentText({ spent: g.items.reduce((a, c) => a + c.spent, 0) })));
  if (g.toQualify > 0) sum.append(el('p', 'min', money(g.toQualify) + (g.split ? ' more in total to unlock bonus' : ' more to unlock bonus')));
  g.items.forEach(c => { if (g.split || c.cap > 0) more.append(metaRow(c.label || 'Spent', spentText(c))); });
  more.append(metaRow(resetText(g.cycleEnd)));
  const tx = read(TX_KEY), names = g.items.map(c => c.card), start = g.items[0].cycleStart || '';
  const list = tx ? tx.transactions.filter(t => names.includes(t.card) && t.date >= start) : [];
  if (list.length) more.append(...list.slice(0, 5).map(t => txRow(t, true)));
  if (list.length > 5) more.append(el('p', 'meta', (list.length - 5) + ' more in Transactions'));
  box.append(sum, more);
  box.open = openCards.has(g.name);
  box.addEventListener('toggle', () => { if (box.open) openCards.add(g.name); else openCards.delete(g.name); });
  return box;
}

// ---- Transactions and spending ----
const ICONS = {
  Dining: 'M7 3v8m-3-8v5a3 3 0 0 0 6 0V3M7 11v10M17 3c-2 1-3 4-3 7 0 2 1 3 3 3V3zm0 10v8', Groceries: 'M3 4h2l2.5 11h10L20 7H6M9 20h.01M16 20h.01',
  Transport: 'M5 16V7a3 3 0 0 1 3-3h8a3 3 0 0 1 3 3v9zM5 11h14M8 16l-2 4M16 16l2 4M9 13.5h.01M15 13.5h.01', Shopping: 'M5 8h14l1 13H4zM9 10V7a3 3 0 0 1 6 0v3',
  Travel: 'M3 13l18-8-6 16-3-7z', Bills: 'M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6', Health: 'M9 4h6v5h5v6h-5v5H9v-5H4V9h5z', Fun: 'M4 7h16v4a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4zM14 7v11',
  Other: 'M5 12h.01M12 12h.01M19 12h.01', cards: 'M3 6h18v13H3zM3 10h18M6 15h4', spending: 'M5 20v-7M12 20V4M19 20V9', transactions: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
};
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg'), p = document.createElementNS(NS, 'path');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('class', 'ico'); svg.setAttribute('aria-hidden', 'true');
  p.setAttribute('d', ICONS[name]); svg.append(p);
  return svg;
}
// First match wins. A category picked by hand (saved on this device) beats these.
const RULES = [
  ['Dining', /grab ?food|food ?panda|deliveroo|restaurant|cafe|coffee|kopi|toast|baker|bistro|starbucks|mcdonald|kfc|burger|pizza|sushi|ramen|noodle|kitchen|dining|food|\btea\b|\beat/i],
  ['Groceries', /fairprice|ntuc|sheng siong|cold storage|giant|donki|redmart|supermarket|market|grocer/i],
  ['Travel', /airline|airways|scoot|agoda|booking\.com|airbnb|hotel|resort|trip\.com|klook|expedia/i],
  ['Transport', /grab|gojek|tada|taxi|\bcab|cabcharge|comfort|\bbus\b|\bmrt\b|smrt|ez-?link|simplygo|transit|shell|esso|caltex|\bspc\b|sinopec|petrol|parking/i],
  ['Health', /clinic|dental|hospital|pharmac|medical|watsons|guardian/i],
  ['Bills', /singtel|starhub|\bm1\b|circles|sp services|insurance|town council|netflix|spotify|apple\.com|icloud|google|openai|anthropic|telecom|utilities/i],
  ['Fun', /cinema|cineplex|golden village|shaw|cathay|steam|playstation|nintendo|sistic|ticket/i],
  ['Shopping', /shopee|lazada|amazon|uniqlo|ikea|zara|taobao|decathlon|courts|qoo10|shein|muji|store|shop|mall/i],
];
const merchantOf = t => (t.merchant || 'Unknown merchant').trim();
function categoryOf(t) {
  const m = merchantOf(t), saved = (read(CAT_KEY) || {})[m.toLowerCase()];
  return saved && ICONS[saved] ? saved : (RULES.find(([, re]) => re.test(m)) || ['Other'])[0];
}
const counted = t => t.status === 'needs-review' ? 0 : t.amountSGD || 0;
const total = list => list.reduce((a, t) => a + counted(t), 0);
function cardParts(t) {
  const m = /^(.*\S)\s*\(([^)]*)\)$/.exec(t.card || '');
  return { name: shortName(m ? m[1] : t.card || 'Unknown card', t.bank), label: m ? m[2] : '' };
}
const dayName = d => d === today() ? 'Today' : new Date(d + 'T00:00:00Z').toLocaleDateString('en-SG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

function txRow(t, inCard) {
  const p = cardParts(t), known = t.amountSGD != null && t.status !== 'needs-review', omitted = known && t.amountSGD === 0 && t.amount;
  const row = el('div', 'item' + (omitted ? ' omitted' : '')), tile = el('span', 'tile'), text = el('div'), end = el('div', 'end');
  tile.append(icon(categoryOf(t)));
  const where = inCard ? [dayName(t.date), p.label] : [p.name, p.label === 'awaiting poll' ? 'waiting for your poll answer' : p.label];
  text.append(el('b', '', merchantOf(t)), el('p', 'meta', where.filter(Boolean).join(', ')));
  const original = (t.currency || '') + ' ' + Number(t.amount || 0).toFixed(2);
  end.append(el('span', 'num', known && !omitted ? money(t.amountSGD) : t.currency === 'SGD' ? money(t.amount || 0) : original));
  const saving = pending.has(t.id), note = saving ? 'Saving…' : omitted ? 'Omitted' : !known ? 'Not counted yet' : t.type === 'refund' ? 'Refund' : t.status === 'fx-estimated' ? '≈ ' + original : '';
  const acts = el('div', 'acts');
  if (note) acts.append(el('p', 'meta', note));
  if (t.id && !saving && t.status !== 'needs-review' && (omitted || t.amountSGD !== 0)) {
    const b = el('button', 'omit', omitted ? 'Restore' : 'Omit');
    b.type = 'button'; b.dataset.id = t.id;
    b.setAttribute('aria-label', b.textContent + ' ' + merchantOf(t) + ', ' + original);
    b.addEventListener('click', () => setOmitted(t.id, !omitted));
    acts.append(b);
  }
  end.append(acts);
  row.append(tile, text, end);
  if (omitError && omitError.id === t.id) { const p = el('p', 'fail', omitError.text); p.setAttribute('role', 'alert'); row.append(p); }
  return row;
}

// ---- Omit and restore ----
const pending = new Set();
let omitError = null, edits = 0, queue = Promise.resolve(), waiting = null;
const OMIT_ERRORS = {
  'omit-not-set-up': 'Add WEBAPP_WRITE_TOKEN to the script first.',
  busy: 'The tracker is busy logging. Try again in a minute.',
  'not-found': 'This charge was not found in the Sheet. Pull down to refresh, then try again.',
  'amount-unknown': 'The original amount is missing. Fix this one in the Sheet.',
};
function askToken(id, omit, error) {
  waiting = [id, omit];
  $('ask-error').textContent = error || '';
  if (!$('ask').open) $('ask').showModal();
}
function setOmitted(id, omit) {
  if (pending.has(id)) return;
  if (!read(WRITE_KEY)) return askToken(id, omit);
  pending.add(id); omitError = null; render();
  queue = queue.then(() => sendOmit(id, omit));   // one at a time, so replies arrive in order
}
async function sendOmit(id, omit) {
  const link = read(LINK_KEY), token = read(WRITE_KEY);
  let error = '';
  try {
    if (!link || !token) throw new Error('Not saved. Try again.');
    const d = await getJson(link.split('?')[0], x => x.ok || x.error, { action: 'omit', token, id, omit });
    if (d.error) throw new Error(OMIT_ERRORS[d.error] || 'Not saved. Try again.');
    if (read(LINK_KEY) === link) {
      edits++;   // a refresh that started before this is now out of date
      const tx = read(TX_KEY), t = tx && tx.transactions.find(x => x.id === id);
      if (t) {
        const before = counted(t), m = (tx.months || []).find(x => x.month === (t.date || '').slice(0, 7));
        t.amountSGD = d.amountSGD;
        if (m) m.total = Math.round((m.total + counted(t) - before) * 100) / 100;
        save(TX_KEY, tx);
      }
      if (d.summary) save(DATA_KEY, d.summary);
    }
  } catch (e) { error = e.message; }
  pending.delete(id);
  if (error === 'The token was not accepted.') { localStorage.removeItem(WRITE_KEY); askToken(id, omit, 'That token was not accepted.'); }
  else if (error) omitError = { id, text: error };
  render();
  const b = document.querySelector('.omit[data-id="' + id + '"]');
  if (b && !$('ask').open && document.activeElement === document.body) b.focus({ preventScroll: true });
}

function transactionsView(tx) {
  const out = [], days = [...new Set(tx.transactions.map(t => t.date))].filter(Boolean);
  days.forEach(d => {
    const list = tx.transactions.filter(t => t.date === d), head = el('h2'), box = el('div', 'list');
    head.append(el('span', '', dayName(d)), el('span', 'num', money(total(list))));
    box.append(...list.map(t => txRow(t)));
    out.push(head, box);
  });
  if (!days.length) out.push(el('p', 'meta', 'No transactions yet.'));
  if (!tx.months) out.push(el('p', 'note', 'Showing the latest 20. Update the Google script to see two full months.'));
  else if (days.length && !tx.transactions.some(t => t.id)) out.push(el('p', 'note', 'Update the Google script to omit charges.'));
  return out;
}

function seg(options, current, label, pick) {
  const box = el('div', 'seg');
  box.setAttribute('role', 'group'); box.setAttribute('aria-label', label);
  options.forEach(([v, text]) => {
    const b = el('button', '', text);
    b.type = 'button'; b.setAttribute('aria-pressed', v === current);
    b.addEventListener('click', () => { pick(v); render(); document.querySelector('.seg[aria-label="' + label + '"] [aria-pressed=true]').focus({ preventScroll: true }); });
    box.append(b);
  });
  return box;
}

function spendingView(tx) {
  if (!tx.months) return [el('p', 'note', 'Spending needs the updated Google script. Once it is deployed, pull down to refresh.')];
  const month = tx.month, monthTx = tx.transactions.filter(t => (t.date || '').startsWith(month)), sum = total(monthTx);
  const mName = (m, len) => new Date(m + '-01T00:00:00Z').toLocaleDateString('en-SG', { month: len, timeZone: 'UTC' });
  const panel = el('section', 'panel'), top = el('div', 'top');
  top.append(el('span', 'meta', 'Spent in ' + mName(month, 'long')), seg([['week', 'Weekly'], ['month', 'Monthly']], range, 'Chart range', v => { range = v; }));
  panel.append(top, el('p', 'total', money(sum)));

  const COLS = 20, day = t => +t.date.slice(8), last = tx.transactions.filter(t => t.date && !t.date.startsWith(month));
  const end = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate();
  const data = range === 'week'
    ? [[1, 7], [8, 14], [15, 21], [22, 28], [29, 31]].filter(([a]) => a <= end).map(([a, b]) => {
        const inWeek = t => day(t) >= a && day(t) <= b;
        return { label: a === Math.min(b, end) ? '' + a : a + '–' + Math.min(b, end), v: total(monthTx.filter(inWeek)), was: total(last.filter(inWeek)), ahead: month + '-' + String(a).padStart(2, '0') > today() };
      })
    : tx.months.map(m => ({ label: mName(m.month, 'short'), v: m.total, now: m.month === month }));
  const peak = Math.max(1, ...data.map(d => Math.max(d.v, d.was || 0)));
  const unit = [5, 10, 20, 25, 50, 75, 100, 150, 200, 250, 300, 400, 500, 750, 1000].find(u => peak / u <= COLS) || Math.ceil(peak / COLS / 500) * 500;
  const n = v => v > 0 ? Math.max(1, Math.round(v / unit)) : 0, whole = v => (v < 0 ? '-' : '') + 'S$' + Math.round(Math.abs(v)).toLocaleString('en-SG');
  const legend = el('div', 'legend meta');
  (range === 'week' ? [['on', 'This month'], ['was', 'Last month']] : [['on', 'Spent']]).forEach(([c, t]) => { const s = el('span', '', t); s.prepend(el('i', c)); legend.append(s); });
  legend.append(el('span', 'unit', '1 square = S$' + unit));
  panel.append(legend);
  data.forEach(d => {
    const row = el('div', 'bar'), v = el('span', 'v');
    v.append(el('b', 'num', d.ahead ? '–' : whole(d.v)));
    if (range === 'week') v.append(el('span', 'num meta', whole(d.was)));
    row.append(el('span', d.now ? 'nowm' : 'meta', d.label), grid(COLS, range === 'week' ? [[n(d.v), 'on'], [n(d.was), 'was']] : [[n(d.v), 'on']], 'chart|' + range + d.label), v);
    panel.append(row);
  });

  const groups = new Map(), key = t => by === 'category' ? categoryOf(t) : by === 'card' ? cardParts(t).name : merchantOf(t);
  monthTx.filter(t => counted(t) !== 0).forEach(t => groups.set(key(t), [...(groups.get(key(t)) || []), t]));
  const list = el('div', 'list');
  [...groups].sort((a, b) => total(b[1]) - total(a[1])).forEach(([k, l]) => {
    const row = el('div', 'item share'), tile = el('span', 'tile'), text = el('div'), e = el('div', 'end'), pct = sum > 0 ? total(l) / sum : 0;
    tile.append(icon(by === 'category' ? k : by === 'card' ? 'cards' : categoryOf(l[0])));
    text.append(el('b', '', k));
    if (by === 'merchant') text.append(categoryPicker(l[0])); else text.append(el('p', 'meta', l.length + (l.length === 1 ? ' transaction' : ' transactions')));
    e.append(el('span', 'num', money(total(l))), el('p', 'meta num', (pct * 100).toFixed(1) + '%'));
    row.append(tile, text, e, grid(25, [[Math.max(pct > 0 ? 1 : 0, Math.min(25, Math.round(pct * 25))), 'on']], by + '|' + k));
    list.append(row);
  });
  const out = [panel, el('h2', '', 'Breakdown'), seg([['category', 'Categories'], ['card', 'Cards'], ['merchant', 'Merchants']], by, 'Breakdown', v => { by = v; }), groups.size ? list : el('p', 'note', 'Nothing spent this month yet.')];
  if (by === 'category') out.push(el('p', 'note', 'Categories are guessed from the merchant name. Change one under Merchants.'));
  const waiting = monthTx.filter(t => t.status === 'needs-review' || t.amountSGD == null).length;
  if (waiting) out.push(el('p', 'note', waiting + (waiting === 1 ? ' transaction is' : ' transactions are') + ' not counted yet because the amount needs checking in the Sheet.'));
  return out;
}

function categoryPicker(t) {
  const s = el('select'), m = merchantOf(t);
  s.setAttribute('aria-label', 'Category for ' + m);
  ['Dining', 'Groceries', 'Transport', 'Shopping', 'Travel', 'Bills', 'Health', 'Fun', 'Other'].forEach(c => s.append(new Option(c, c, false, c === categoryOf(t))));
  s.addEventListener('change', () => { save(CAT_KEY, { ...(read(CAT_KEY) || {}), [m.toLowerCase()]: s.value }); render(); });
  return s;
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
  document.documentElement.classList.toggle('locked', !!link);
  $('setup').hidden = !!link;
  $('nav').hidden = !link;
  $('disconnect').hidden = !link || tab !== 'cards';
  const when = data ? 'Updated ' + age(data.updatedAt) : '';
  $('status').textContent = !link ? '' : failed ? failed + (when ? ' ' + when + '.' : '') : busy ? (when ? when + ', refreshing…' : 'Loading…') : when;
  $('status').className = link && failed ? 'error' : '';
}

function render() {
  renderStatus();
  const data = read(LINK_KEY) && read(DATA_KEY);
  if (watcher) watcher.disconnect();
  const out = [], tx = read(TX_KEY);
  $('title').textContent = data && tab !== 'cards' ? { spending: 'Spending', transactions: 'Transactions' }[tab] : 'Left to spend';
  document.querySelectorAll('#nav button').forEach(b => { if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  if (data && tab !== 'cards') out.push(...(tx ? (tab === 'spending' ? spendingView(tx) : transactionsView(tx)) : [el('p', 'note', busy ? 'Loading…' : 'Nothing loaded yet. Pull down to refresh.')]));
  else if (data) {
    byBank(groupCards(data.cards)).forEach(b => out.push(el('h2', 'bank', b.name), ...b.list.map(cardView)));
    if (!out.length) out.push(el('p', 'note', 'No active cards in the Cards tab.'));
  }
  $('cards').replaceChildren(...out);
}

async function refresh() {
  const link = read(LINK_KEY);
  if (!link || busy) return;
  busy = true; failed = ''; lastTry = Date.now(); renderStatus();
  const at = edits, current = () => read(LINK_KEY) === link && edits === at;
  try {
    const data = await getSummary(link);
    if (current()) { save(DATA_KEY, data); render(); }
    const tx = await getTransactions(link);
    if (current()) save(TX_KEY, tx);
  } catch (e) { failed = e.message; }
  busy = false; render();
}

document.querySelectorAll('#nav button').forEach(b => {
  b.prepend(icon(b.dataset.tab));
  b.addEventListener('click', () => { if (tab !== b.dataset.tab) { tab = b.dataset.tab; filled.clear(); render(); } main.scrollTop = 0; });
});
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
    $('link').value = '';
    render();
    refresh();
  } catch (e) { $('setup-error').textContent = e.message; }
  clearTimeout(slow);
  button.disabled = false; button.textContent = 'Connect';
});
// No button: pull down on a phone, or press R on a keyboard.
document.addEventListener('keydown', e => {
  if (e.key.toLowerCase() === 'r' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.target.closest('input, select, dialog')) refresh();
});
$('ask-form').addEventListener('submit', ev => {
  ev.preventDefault();
  const token = $('write').value.trim(), next = waiting;
  if (!token) return;
  save(WRITE_KEY, token);
  $('ask').close();
  if (next) setOmitted(...next);
});
$('ask-cancel').addEventListener('click', () => $('ask').close());
$('ask').addEventListener('close', () => { $('write').value = ''; waiting = null; });

// Pull down from the top to refresh.
const main = document.querySelector('main'), PULL = 64;
let pull = null, dist = 0;
function movePull(px) {
  dist = px;
  main.style.transform = px ? 'translateY(' + px + 'px)' : '';
  $('pull').classList.toggle('show', px > 0);
}
main.addEventListener('touchstart', e => {
  pull = e.touches.length === 1 && read(LINK_KEY) && main.scrollTop <= 0 && !$('pull').classList.contains('busy')
    ? { x: e.touches[0].clientX, y: e.touches[0].clientY, on: false } : null;
  if (pull) main.classList.remove('settle');
}, { passive: true });
main.addEventListener('touchmove', e => {
  if (!pull) return;
  const dx = e.touches[0].clientX - pull.x, dy = e.touches[0].clientY - pull.y;
  if (!pull.on) {
    if (!dy && Math.abs(dx) < 3) return;   // no direction yet
    if (e.touches.length > 1 || dy <= 0 || Math.abs(dx) > dy) { pull = null; return; }   // a scroll, not a pull
    pull.on = true;
  }
  e.preventDefault();
  movePull(Math.min(110, Math.max(0, dy) * 0.5));
  [...$('pull').children].forEach((s, i) => s.classList.toggle('on', dist >= PULL * (i + 1) / 5));
}, { passive: false });
async function endPull(e) {
  if (!pull || !pull.on) { pull = null; return; }
  const go = e.type === 'touchend' && dist >= PULL;
  pull = null;
  main.classList.add('settle');
  if (go) {
    $('pull').classList.add('busy');
    movePull(40);
    await Promise.all([refresh(), new Promise(r => setTimeout(r, 500))]);
    $('pull').classList.remove('busy');
  }
  movePull(0);
}
main.addEventListener('touchend', endPull);
main.addEventListener('touchcancel', endPull);

$('disconnect').addEventListener('click', () => {
  if (!confirm('Remove the tracker link, saved numbers and your category choices from this device?')) return;
  localStorage.removeItem(LINK_KEY); localStorage.removeItem(DATA_KEY); localStorage.removeItem(TX_KEY); localStorage.removeItem(CAT_KEY); localStorage.removeItem(WRITE_KEY);
  failed = ''; omitError = null; tab = 'cards'; filled.clear(); render();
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
