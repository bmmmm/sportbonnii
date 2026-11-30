// sportbonnii page: loads the generated data, keeps one filter state (mirrored
// in the address hash by state.js; the visitor's filter choices also in store.js),
// renders the views. DOM via createElement / textContent only.
import { loadData } from './data.js';
import { parseHash, formatHash, writeAddress, applyFilters, chipCounts, kindCounts, ageCounts, defaultState, fold, subscription, alsoInBonn, clipQuery, isAnchor } from './state.js';
import { loadChoices, remember } from './store.js';
import { berlinToday, formatCheckedAt, monthOf, addDays, formatMonth, formatShortDate } from './dates.js';
import { renderTable, extendTable, setDetail, focusRow, el, PAGE } from './table.js';
import { renderCalendar, eventsInMonth } from './calendar.js';
import { renderClubs } from './clubs.js';
import { renderMapView } from './map.js';
import { serializeFeed } from './ics.js';
import { KINDS, AGES } from './kinds.js';

const STALE_HOURS = 48;
const $ = (id) => document.getElementById(id);

let data = null;
let ctx = null;
let state = defaultState();
const freshUi = () => ({ sort: { key: 'datum', dir: 1 }, limit: PAGE, allChips: false, day: null, focusDay: null, place: null, detail: null });
const ui = freshUi();
/** The events the view lists: what its count says and the download carries. */
let listed = [];

function known() {
  return { sportIds: new Set(data.sports.map((s) => s.id)), clubIds: new Set(data.clubs.map((c) => c.id)) };
}

/** Apply a change, mirror it in the address bar (`push`: as a new history entry), render. */
function update(patch, { push = false } = {}) {
  const next = { ...state, ...patch };
  next.q = clipQuery(next.q); // the hash keeps no more, so neither may the view
  if (patch.sport || patch.art || patch.ort || patch.alter || patch.verein !== undefined || patch.q !== undefined || patch.zeit) ui.limit = PAGE;
  if (patch.monat !== undefined && patch.monat !== state.monat) ui.day = null;
  state = next;
  writeAddress(state, { push });
  render();
}

/** A filter the visitor chose (not a shortcut such as a club link): applied, and kept for the next visit. */
function choose(patch) {
  update(patch);
  remember(patch);
}

// --- header ------------------------------------------------------------------

function renderHeader() {
  const { meta } = data;
  const checked = $('checked');
  const when = formatCheckedAt(meta.checkedAt);
  checked.replaceChildren(
    el('span', 'checked-label', 'Zuletzt geprüft: '),
    el('time', null, when),
    // The visible separator is a CSS rule; screen readers and copy get the comma.
    el('span', 'visually-hidden', ', '),
    el('span', 'checked-sources', `${meta.sourcesOk} von ${meta.sourcesTotal} Quellen aktuell`),
  );
  checked.querySelector('time').dateTime = meta.checkedAt;
  const ageHours = (Date.now() - Date.parse(meta.checkedAt)) / 3_600_000;
  const stale = $('stale');
  const noneOk = meta.sourcesTotal > 0 && meta.sourcesOk === 0;
  stale.hidden = !(ageHours > STALE_HOURS) && !noneOk;
  if (ageHours > STALE_HOURS) stale.textContent = `Die Termine wurden zuletzt ${when} geprüft – die automatische Aktualisierung hakt gerade. Bitte beim Verein nachsehen, ob ein Termin noch gilt.`;
  else if (noneOk) stale.textContent = 'Beim letzten Abruf hat keine Quelle geantwortet – angezeigt werden die zuletzt bekannten Termine. Bitte beim Verein nachsehen, ob ein Termin noch gilt.';
}

// --- filters -------------------------------------------------------------------

function renderChips(counts) {
  const box = $('sport-chips');
  const chips = [];
  let hidden = 0;
  for (const s of data.sports) {
    const pressed = state.sport.includes(s.id);
    const n = counts.get(s.id) ?? 0;
    // Sports without dates under the current filters fold away behind one button.
    if (!n && !pressed && !ui.allChips) { hidden++; continue; }
    const b = el('button', 'chip');
    b.type = 'button';
    b.dataset.sport = s.id;
    b.setAttribute('aria-pressed', String(pressed));
    b.style.setProperty('--sport', s.colour);
    if (!n && !pressed) b.classList.add('is-empty');
    b.append(el('span', 'emoji', s.emoji), el('span', 'chip-label', s.label), el('span', 'count', String(n)));
    b.setAttribute('aria-label', `${s.label}, ${n} ${n === 1 ? 'Termin' : 'Termine'}`);
    chips.push(b);
  }
  const zero = data.sports.filter((s) => !(counts.get(s.id) ?? 0) && !state.sport.includes(s.id)).length;
  if (hidden || (ui.allChips && zero)) {
    const more = el('button', 'chip-more', ui.allChips ? 'Sportarten ohne Termine ausblenden' : `+ ${hidden} weitere Sportarten`);
    more.type = 'button';
    more.dataset.more = '1';
    more.setAttribute('aria-expanded', String(ui.allChips));
    chips.push(more);
  }
  // Keep focus on the chip a keyboard user just toggled; a chip that folded away with its last date hands it to the toggle.
  const active = box.contains(document.activeElement) ? document.activeElement : null;
  const focused = active?.dataset.sport ? `[data-sport="${active.dataset.sport}"]` : active ? '[data-more]' : null;
  box.replaceChildren(...chips);
  if (focused) (box.querySelector(focused) ?? box.querySelector('[data-more]') ?? box.querySelector('[data-sport]'))?.focus();
  $('sport-clear').hidden = state.sport.length === 0;
}

/** The kind chips: always all three, with the count each would show. */
function renderKindChips(counts) {
  const box = $('kind-chips');
  const chips = KINDS.map((k) => {
    const pressed = state.art.includes(k.id);
    const n = counts.get(k.id) ?? 0;
    const b = el('button', `chip chip-kind chip-${k.id}`);
    b.type = 'button';
    b.dataset.kind = k.id;
    b.setAttribute('aria-pressed', String(pressed));
    if (!n && !pressed) b.classList.add('is-empty');
    b.append(el('span', 'emoji', k.emoji), el('span', 'chip-label', k.label), el('span', 'count', String(n)));
    b.setAttribute('aria-label', `${k.label}, ${n} ${n === 1 ? 'Termin' : 'Termine'}`);
    return b;
  });
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.kind : null;
  box.replaceChildren(...chips);
  if (focused) box.querySelector(`[data-kind="${focused}"]`)?.focus();
  $('kind-clear').hidden = state.art.length === 0;
}

/** Whose dates: the three segments, and — while „Jugend“ is chosen — a chip per youth class the data holds. */
function renderAlter() {
  for (const b of $('f-alter').querySelectorAll('[data-alter]')) b.setAttribute('aria-pressed', String(b.dataset.alter === state.alter));
  const on = state.alter === 'jugend' && state.ansicht !== 'vereine';
  $('age-chips').hidden = !on;
  $('age-clear').hidden = !on || state.klasse.length === 0;
}

function renderAgeChips(counts) {
  const box = $('age-chips');
  if (state.alter !== 'jugend') { box.replaceChildren(); return; }
  const chips = AGES.filter((a) => ctx.ages.has(a.id) || state.klasse.includes(a.id)).map((a) => {
    const pressed = state.klasse.includes(a.id);
    const n = counts.get(a.id) ?? 0;
    const named = a.id !== 'nachwuchs';
    const b = el('button', 'chip chip-kind chip-age');
    b.type = 'button';
    b.dataset.age = a.id;
    b.setAttribute('aria-pressed', String(pressed));
    if (!n && !pressed) b.classList.add('is-empty');
    b.append(el('span', 'chip-label', named ? a.label : 'Ohne Klasse'));
    if (named) b.append(el('span', 'chip-sub', a.short));
    b.append(el('span', 'count', String(n)));
    b.setAttribute('aria-label', `${named ? `${a.label} (${a.short})` : a.label}, ${n} ${n === 1 ? 'Termin' : 'Termine'}`);
    return b;
  });
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.age : null;
  box.replaceChildren(...chips);
  if (focused) box.querySelector(`[data-age="${focused}"]`)?.focus();
}

function clubLabel(c) {
  return c.name;
}

function renderClubField() {
  const input = $('f-club');
  const club = state.verein ? ctx.clubsById.get(state.verein) : null;
  if (document.activeElement !== input) input.value = club ? clubLabel(club) : '';
  $('f-club-clear').hidden = !club;
  input.classList.toggle('is-set', Boolean(club));
}

function renderZeit() {
  for (const b of $('f-zeit').querySelectorAll('[data-zeit]')) b.setAttribute('aria-pressed', String(b.dataset.zeit === state.zeit));
}

/** Home/away only concerns games: shown while games are among the kinds. */
const showsGames = () => !state.art.length || state.art.includes('spiel');

function renderOrt() {
  for (const b of $('f-ort').querySelectorAll('[data-ort]')) b.setAttribute('aria-pressed', String(b.dataset.ort === state.ort));
}

function isFiltered() {
  const d = defaultState();
  // The range only acts on the table and the map, the kind not on the clubs; where hidden they must not count.
  const zeit = (state.ansicht === 'tabelle' || state.ansicht === 'karte') && state.zeit !== d.zeit;
  const art = state.ansicht !== 'vereine' && state.art.join() !== d.art.join();
  const ort = state.ansicht !== 'vereine' && showsGames() && state.ort !== d.ort;
  const alter = state.ansicht !== 'vereine' && state.alter !== d.alter;
  return alter || state.sport.length > 0 || state.verein !== d.verein || state.q !== d.q || zeit || art || ort;
}

// --- views ---------------------------------------------------------------------

/** No filter but the club: every kind, both sides, every age, no sport, search or range. */
const UNFILTERED = { sport: [], art: [], ort: 'alle', alter: 'alle', klasse: [], q: '', zeit: 'alle' };

/** Every date of a club (or, without one, of all clubs), whatever the filters said; from the directory or the map in the table. */
function showUnfiltered(verein = state.verein) {
  const ansicht = state.ansicht === 'kalender' ? 'kalender' : 'tabelle';
  const switching = ansicht !== state.ansicht;
  update({ ...UNFILTERED, verein, ansicht });
  $('f-q').value = '';
  // The view is rebuilt under the clicked button: focus lands on the tab, or on the count that now heads it.
  $(switching ? `tab-${ansicht}` : 'result').focus();
}

/** What the view would list with no filter but the club: the calendar's month, else every upcoming date. */
function unfilteredCount() {
  const only = { ...defaultState(), ...UNFILTERED, verein: state.verein };
  if (state.ansicht === 'kalender') return eventsInMonth(applyFilters(data.events, only, ctx, { skipTime: true }), shownMonth()).length;
  return applyFilters(data.events, only, ctx).length;
}

/** A view without dates (table, month, map): the message, how many dates the filters hide, and the way to them. */
function emptyState(message = state.zeit === 'alle' ? 'Keine kommenden Termine für diese Auswahl.' : 'Keine Termine in diesem Zeitraum.') {
  const box = el('div', 'empty');
  box.append(el('p', 'empty-icon', '🏟️'), el('p', 'empty-title', message));
  // A feed nothing of which fits the filters (or which they misjudge) is never hidden without a word and a way back.
  const all = unfilteredCount();
  if (all) box.append(el('p', 'empty-hidden', all === 1 ? '1 Termin ist durch Filter ausgeblendet.' : `${all} Termine sind durch Filter ausgeblendet.`));
  const hints = el('p', 'empty-actions');
  if (all) {
    const name = state.verein ? ctx.clubsById.get(state.verein)?.name : null;
    const what = all === 1 ? '1 Termin' : `Alle ${all} Termine`;
    const b = el('button', 'button', name ? `${what} von ${name} zeigen` : `${what} zeigen`);
    b.type = 'button';
    b.dataset.unfiltered = '1';
    b.addEventListener('click', () => showUnfiltered());
    hints.append(b);
  }
  if (isFiltered()) {
    const b = el('button', 'button button-quiet', 'Filter zurücksetzen');
    b.type = 'button';
    b.addEventListener('click', resetFilters);
    hints.append(b);
  }
  if (hints.childNodes.length) box.append(hints);
  return box;
}

/** The count that heads the view. A live region: rewritten only when it says something new. */
function renderResult(n, suffix = '', [one, many] = ['Termin', 'Termine']) {
  const box = $('result');
  const count = n.toLocaleString('de-DE');
  const rest = ` ${n === 1 ? one : many}${suffix}`;
  if (box.textContent !== count + rest) box.replaceChildren(el('b', null, count), document.createTextNode(rest));
}

/** The calendar month on screen: the hash's, else this month, clamped to the data window. */
function shownMonth() {
  const min = monthOf(data.window.from);
  const max = monthOf(addDays(data.window.to, -1));
  const ym = state.monat || monthOf(ctx.today);
  return ym < min ? min : ym > max ? max : ym;
}

function renderTabs() {
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const on = tab.dataset.view === state.ansicht;
    tab.setAttribute('aria-selected', String(on));
    $(`view-${tab.dataset.view}`).hidden = !on;
  }
  roveTabs($(`tab-${state.ansicht}`));
  // The quick ranges belong to the list and the map; the calendar brings its own month.
  $('zeit-field').hidden = state.ansicht !== 'tabelle' && state.ansicht !== 'karte';
  // Clubs have no kind.
  $('kind-field').hidden = state.ansicht === 'vereine';
  $('alter-field').hidden = state.ansicht === 'vereine';
  $('ort-field').hidden = !showsGames();
}

/** One tab is in the tab order: the selected one, or the one the arrow keys moved the focus to. */
function roveTabs(current) {
  for (const tab of document.querySelectorAll('[role="tab"]')) tab.tabIndex = tab === current ? 0 : -1;
}

function render() {
  ctx.today = berlinToday(); // a tab left open past midnight moves on to the new day
  renderTabs();
  renderClubField();
  renderZeit();
  renderOrt();
  renderAlter();
  $('reset').hidden = !isFiltered();
  if (state.ansicht === 'kalender') renderCalendarView();
  else if (state.ansicht === 'vereine') renderClubsView();
  else if (state.ansicht === 'karte') renderMap();
  else renderTableView();
  renderAlso();
  renderActions();
}

// --- feeds: download of the current selection, subscription to a published feed

/** Absolute URL of a generated feed, derived from where the page is served (self-hostable). */
function feedUrl(file, scheme = 'https') {
  const base = location.origin + location.pathname.replace(/[^/]*$/, '');
  const url = `${base}data/ics/${file}`;
  return scheme === 'webcal' ? url.replace(/^https?:/, 'webcal:') : url;
}

function renderActions() {
  const box = $('view-actions');
  box.hidden = state.ansicht === 'vereine' || state.ansicht === 'karte';
  if (box.hidden) return;
  const n = listed.length;
  $('download').disabled = n === 0;
  $('download').setAttribute('aria-label', `${n} angezeigte ${n === 1 ? 'Termin' : 'Termine'} als .ics herunterladen`);
  const sub = subscription(state, ctx, data.events);
  const details = $('subscribe');
  details.hidden = !sub;
  if (!sub) { details.open = false; return; }
  $('sub-title').textContent = sub.title;
  $('sub-webcal').href = feedUrl(sub.file, 'webcal');
  $('sub-url').value = feedUrl(sub.file);
  // Never a link that silently delivers something else than the view: a feed that is broader says in what,
  // and names the download as the way to exactly the dates shown.
  const only = sub.pageOnly;
  $('sub-hint').textContent = sub.exact
    ? (sub.rolling ? 'Das Abo enthält genau diese Auswahl – fortlaufend, nicht nur den gewählten Zeitraum.' : 'Das Abo enthält genau diese Auswahl, auch künftige Termine.')
    : `Für genau diese Auswahl gibt es kein Abo. Dieses enthält mehr: ${only.length > 1 ? `${only.slice(0, -1).join(', ')} und ${only.at(-1)} gelten` : `${only[0]} gilt`} nur hier auf der Seite. Genau die angezeigten Termine gibt es einmalig als Datei („.ics“).`;
}

// The side filter in a file name: "Heimspiele" for games only, "ohne Auswärtsspiele" when the file holds more.
function sideLabel() {
  const onlyGames = state.art.length === 1 && state.art[0] === 'spiel';
  if (state.ort === 'heim') return onlyGames ? 'Heimspiele' : 'ohne Auswärtsspiele';
  return onlyGames ? 'Auswärtsspiele' : 'ohne Heimspiele';
}

// The age filter in a file name: „Jugend“ or its classes. The default (no youth) goes unnamed, as a default week does.
function ageLabel() {
  if (state.alter !== 'jugend') return null;
  return state.klasse.length ? state.klasse.map((id) => AGES.find((a) => a.id === id)?.label).join(', ') : 'Jugend';
}

function slug(text) {
  return fold(text).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'auswahl';
}

function download() {
  const events = listed;
  if (!events.length) return;
  const parts = [
    state.verein ? ctx.clubsById.get(state.verein)?.name : null,
    ...state.sport.map((s) => ctx.sportsById.get(s)?.label),
    ...state.art.map((k) => KINDS.find((x) => x.id === k)?.label),
    showsGames() && state.ort !== 'alle' ? sideLabel() : null,
    ageLabel(),
    state.ansicht === 'kalender' ? formatMonth(shownMonth()) : null,
  ].filter(Boolean);
  const name = `Sport in Bonn${parts.length ? ` – ${parts.join(', ')}` : ''}`;
  saveFeed(events, name, `sportbonnii-${slug(parts.join(' ') || 'alle-termine')}.ics`);
}

/** One date as its own .ics („In meinen Kalender“). */
function downloadOne(id) {
  const e = data.events.find((x) => x.id === id);
  if (e) saveFeed([e], e.title, `sportbonnii-${slug(e.title)}.ics`);
}

function saveFeed(events, name, file) {
  const text = serializeFeed(events, {
    name,
    windowFrom: data.window.from,
    labels: Object.fromEntries(data.sports.map((s) => [s.id, s.label])),
    clubNames: Object.fromEntries(data.clubs.map((c) => [c.id, c.name])),
  });
  const url = URL.createObjectURL(new Blob([text], { type: 'text/calendar;charset=utf-8' }));
  const a = el('a');
  a.href = url;
  a.download = file;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function renderClubsView() {
  const upcoming = new Map();
  for (const e of applyFilters(data.events, { ...defaultState(), art: [], ort: 'alle', alter: 'alle', zeit: 'alle' }, ctx)) if (e.club) upcoming.set(e.club, (upcoming.get(e.club) ?? 0) + 1);
  // Counts of upcoming dates, like the cards ("kommende Termine"); the hidden range, kind, home/away and age do not apply.
  renderChips(chipCounts(data.events, { ...state, zeit: 'alle', art: [], ort: 'alle', alter: 'alle', klasse: [] }, ctx));
  const shown = renderClubs($('clubs'), {
    clubs: data.clubs,
    platforms: data.platforms,
    status: data.status,
    warnings: data.meta.warnings ?? [],
    ctx,
    upcomingByClub: upcoming,
    state,
    feedUrl,
    onShowClub(id) { showUnfiltered(id); },
  });
  renderResult(shown, '', ['Verein', 'Vereine']);
}

/**
 * „Auch in Bonn“ above the list: the next date of each sport the list does not hold, the rarest first.
 * It is written in the pass that writes the list (render), never after it, so no painted row is pushed down;
 * an entry opens the sport's dates of every kind.
 */
function renderAlso() {
  const box = $('also');
  const found = state.ansicht === 'tabelle' ? alsoInBonn(data.events, state, ctx, listed) : [];
  box.hidden = found.length === 0;
  if (box.hidden) { $('also-list').replaceChildren(); return; }
  const refYear = Number(ctx.today.slice(0, 4));
  $('also-list').replaceChildren(...found.map(({ sport, sports, event }) => {
    const s = ctx.sportsById.get(sport);
    // One date of two sports that have no other stands once, under both labels, and opens both.
    const patch = { sport: sports, art: [], ort: 'alle', zeit: 'alle' };
    const li = el('li', 'also-entry');
    const a = el('a', 'also-item');
    a.href = formatHash({ ...state, ...patch }) || '#';
    a.dataset.sport = sport;
    a.style.setProperty('--sport', s.colour ?? '#787878');
    const club = event.club ? ctx.clubsById.get(event.club)?.name : null;
    a.append(el('span', 'also-sport', sports.map((id) => ctx.sportsById.get(id).label).join(' · ')), el('span', 'also-name', event.title), el('span', 'also-meta', [formatShortDate(event.start.slice(0, 10), refYear), club].filter(Boolean).join(' · ')));
    a.addEventListener('click', (ev) => {
      if (ev.button || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      update(patch);
      // The strip goes with the click (a sport is chosen now): the count that heads the sport's dates takes the focus.
      $('result').focus();
    });
    li.append(a);
    return li;
  }));
}

function renderTableView() {
  listed = applyFilters(data.events, state, ctx);
  renderChips(chipCounts(data.events, state, ctx));
  renderKindChips(kindCounts(data.events, state, ctx));
  renderAgeChips(ageCounts(data.events, state, ctx));
  renderResult(listed.length);
  renderTable($('table'), listed, {
    ctx,
    sort: ui.sort,
    limit: ui.limit,
    refYear: Number(ctx.today.slice(0, 4)),
    empty: emptyState,
    onSort(key) {
      ui.sort = ui.sort.key === key ? { key, dir: -ui.sort.dir } : { key, dir: 1 };
      render();
      document.querySelector(`#table [data-sort="${key}"]`)?.focus();
    },
    detail: ui.detail,
    onClub(id) { showUnfiltered(id); },
    onDetail(id) {
      ui.detail = ui.detail === id ? null : id;
      setDetail($('table'), ui.detail);
    },
    onIcs(id) { downloadOne(id); },
    onPlace: showPlace,
    onMore() {
      // The button goes with the click: the dates it brought stand where it stood, the first of them focused.
      const first = ui.limit;
      ui.limit += PAGE;
      extendTable($('table'), ui.limit);
      focusRow($('table'), first);
    },
  });
}

function renderMap() {
  const visible = applyFilters(data.events, state, ctx);
  renderChips(chipCounts(data.events, state, ctx));
  renderKindChips(kindCounts(data.events, state, ctx));
  renderAgeChips(ageCounts(data.events, state, ctx));
  const located = renderMapView($('map'), {
    events: visible,
    clubs: data.clubs,
    state,
    ctx,
    refYear: Number(ctx.today.slice(0, 4)),
    selected: ui.place,
    empty: emptyState,
    onSelect(id) { ui.place = id; render(); },
    onClub(id) { showUnfiltered(id); },
  });
  renderResult(located, ' auf der Karte');
}

function renderCalendarView() {
  const ym = shownMonth();
  const filtered = applyFilters(data.events, state, ctx, { skipTime: true });
  const inMonth = eventsInMonth(data.events, ym);
  listed = eventsInMonth(filtered, ym);
  renderChips(chipCounts(inMonth, state, ctx, { skipTime: true }));
  renderKindChips(kindCounts(inMonth, state, ctx, { skipTime: true }));
  renderAgeChips(ageCounts(inMonth, state, ctx, { skipTime: true }));
  renderResult(listed.length, ` im ${formatMonth(ym).split(' ')[0]}`);
  const focus = ui.focusDay;
  ui.focusDay = null;
  renderCalendar($('calendar'), {
    ym,
    events: filtered,
    ctx,
    selected: ui.day,
    focus,
    minMonth: monthOf(data.window.from),
    maxMonth: monthOf(addDays(data.window.to, -1)),
    empty: () => emptyState('In diesem Monat stehen für diese Auswahl keine Termine an.'),
    onNavigate(next, focusDate) {
      ui.focusDay = focusDate ?? null;
      update({ monat: next === monthOf(ctx.today) ? '' : next });
    },
    onSelect(date) {
      ui.day = date === ui.day ? null : date;
      ui.focusDay = date;
      render();
    },
    onClub(id) { showUnfiltered(id); },
  });
}

/** A place in the table opens the map at that venue, its marker focused. */
function showPlace(id) {
  const club = ctx.clubsById.get(id.split('/')[0]);
  ui.place = id;
  // The map shows a club only under a sport it has; a platform date may carry another.
  update({ ansicht: 'karte', ...(state.sport.length && !club.sports.some((s) => state.sport.includes(s)) ? { sport: [] } : {}) });
  $('map').querySelector(`[data-marker="${id}"]`)?.focus();
}

function resetFilters() {
  const d = defaultState();
  choose({ sport: d.sport, art: d.art, ort: d.ort, alter: d.alter, klasse: d.klasse, verein: d.verein, q: d.q, zeit: d.zeit });
  $('f-q').value = '';
  // The button hides itself (or its empty view is rebuilt): the count takes the focus.
  $('result').focus();
}

// --- wiring ----------------------------------------------------------------------

function bind() {
  $('sport-chips').addEventListener('click', (e) => {
    if (e.target.closest('[data-more]')) { ui.allChips = !ui.allChips; render(); return; }
    const b = e.target.closest('[data-sport]');
    if (!b) return;
    const id = b.dataset.sport;
    choose({ sport: state.sport.includes(id) ? state.sport.filter((s) => s !== id) : [...state.sport, id] });
  });
  // The link hides itself once nothing is picked: its chips take the focus.
  $('sport-clear').addEventListener('click', () => { choose({ sport: [] }); $('sport-chips').querySelector('button')?.focus(); });
  $('kind-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (!b) return;
    const id = b.dataset.kind;
    choose({ art: state.art.includes(id) ? state.art.filter((k) => k !== id) : [...state.art, id] });
  });
  $('kind-clear').addEventListener('click', () => { choose({ art: [] }); $('kind-chips').querySelector('button')?.focus(); });

  const club = $('f-club');
  const byName = () => new Map(data.clubs.map((c) => [clubLabel(c).toLowerCase(), c.id]));
  club.addEventListener('input', () => {
    const v = club.value.trim().toLowerCase();
    if (v === '') { if (state.verein) update({ verein: '' }); return; }
    const id = byName().get(v);
    if (id && id !== state.verein) update({ verein: id });
  });
  club.addEventListener('change', () => renderClubField());
  club.addEventListener('blur', () => renderClubField());
  $('f-club-clear').addEventListener('click', () => { update({ verein: '' }); club.focus(); });

  const q = $('f-q');
  let timer = null;
  q.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => update({ q: q.value.trim() }), 150);
  });

  $('f-zeit').addEventListener('click', (e) => {
    const b = e.target.closest('[data-zeit]');
    if (b) choose({ zeit: b.dataset.zeit });
  });
  $('f-ort').addEventListener('click', (e) => {
    const b = e.target.closest('[data-ort]');
    if (b) choose({ ort: b.dataset.ort });
  });
  // A segment names the whole group; the classes below narrow „Jugend“ and go with it.
  $('f-alter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-alter]');
    if (b) choose({ alter: b.dataset.alter, klasse: [] });
  });
  $('age-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-age]');
    if (!b) return;
    const id = b.dataset.age;
    const picked = state.klasse.includes(id) ? state.klasse.filter((a) => a !== id) : [...state.klasse, id];
    choose({ alter: 'jugend', klasse: AGES.map((a) => a.id).filter((a) => picked.includes(a)) });
  });
  // The link hides itself once no class is picked: its chips take the focus.
  $('age-clear').addEventListener('click', () => { choose({ alter: 'jugend', klasse: [] }); $('age-chips').querySelector('button')?.focus(); });
  $('reset').addEventListener('click', resetFilters);
  $('download').addEventListener('click', download);
  $('sub-url').addEventListener('focus', (e) => e.target.select());
  document.addEventListener('click', (e) => {
    const details = $('subscribe');
    if (details.open && !details.contains(e.target)) details.open = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('subscribe').open) { $('subscribe').open = false; $('subscribe').querySelector('summary').focus(); }
  });

  const tabs = document.querySelector('[role="tablist"]');
  tabs.addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (tab && tab.dataset.view !== state.ansicht) update({ ansicht: tab.dataset.view });
  });
  // The arrow keys only move the focus: a tab opens on Enter, Space or a click, so passing the Karte loads no tile.
  tabs.addEventListener('keydown', (e) => {
    const list = [...tabs.querySelectorAll('[role="tab"]')];
    const i = list.indexOf(e.target);
    const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: -1 }[e.key];
    // With a modifier the keys are the browser's (Alt+← is Back).
    if (i === -1 || to === undefined || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const next = list.at(to % list.length);
    roveTabs(next);
    next.focus();
  });
  // Left without a choice, the tab order returns to the selected tab.
  tabs.addEventListener('focusout', (e) => { if (!tabs.contains(e.relatedTarget)) roveTabs($(`tab-${state.ansicht}`)); });

  // „Quellen“ in the footer: the sources sit at the end of the club directory.
  $('footer-sources').addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    update({ ansicht: 'vereine' }, { push: true });
    const head = $('quellen');
    head.scrollIntoView();
    head.focus({ preventScroll: true });
  });

  // The brand resets the page in place: a reload would load all data again and rebuild the page from blank.
  document.querySelector('.brand').addEventListener('click', (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    Object.assign(ui, freshUi());
    $('subscribe').open = false;
    $('impressum').open = false;
    update(defaultState(), { push: true });
    remember(defaultState()); // the way back to the default also forgets the saved choices
    $('f-q').value = '';
    window.scrollTo(0, 0);
  });

  // „Zum Inhalt springen“ moves the focus and nothing else: followed as a link, "#main" would be read as
  // an address without filters and the visitor's choices would be gone.
  document.querySelector('.skip').addEventListener('click', (e) => {
    e.preventDefault();
    $('main').scrollIntoView();
    $('main').focus({ preventScroll: true });
  });

  window.addEventListener('hashchange', () => {
    if (isAnchor(location.hash)) return; // a typed "#main" or "#quellen" names a place, not a view
    const next = parseHash(location.hash, known());
    if (formatHash(next) === formatHash(state)) return;
    state = next;
    $('f-q').value = state.q;
    render();
  });
}

async function main() {
  try {
    data = await loadData();
  } catch (err) {
    const box = $('load-error');
    box.hidden = false;
    box.textContent = `Die Termine konnten nicht geladen werden (${err.message}). Bitte später noch einmal versuchen.`;
    $('checked').textContent = '';
    // Nothing will be rendered: the room held for the first render goes.
    document.body.classList.add('is-failed');
    return;
  }
  ctx = {
    today: berlinToday(),
    clubsById: new Map(data.clubs.map((c) => [c.id, c])),
    sportsById: new Map(data.sports.map((s) => [s.id, s])),
    platformsById: new Map(data.platforms.map((p) => [p.id, p])),
    // The youth classes the data holds at all: only these get a chip.
    ages: new Set(data.events.flatMap((e) => e.age ?? [])),
  };
  const list = $('club-list');
  list.replaceChildren(...data.clubs.filter((c) => c.active !== false).sort((a, b) => a.name.localeCompare(b.name, 'de')).map((c) => {
    const o = el('option');
    o.value = clubLabel(c);
    return o;
  }));
  state = parseHash(location.hash, known());
  // A link decides what it shows; only a bare address opens on what the visitor chose last time.
  if (!location.hash.replace(/^#/, '')) state = { ...state, ...loadChoices(known()) };
  writeAddress(state); // normalise a hand-edited or outdated link, and spell out the saved choices
  $('f-q').value = state.q;
  renderHeader();
  bind();
  render();
  document.body.classList.add('is-ready');
}

main();
