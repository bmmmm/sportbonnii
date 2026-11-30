// Filter state: the hash codec, the filters, the chip counts. Pure apart from
// writeAddress — the one place on the page that touches the address bar
// (history.replaceState, so filtering never floods the back button; only the
// brand's reset and the footer's „Quellen“ push, so Back returns to the view
// they left, as after a reload or a link).
//
//   #ansicht=kalender&sport=fussball,tennis&art=spiel,training&ort=alle&alter=jugend&verein=bsv-roleber&q=camp&zeit=woche&monat=2026-11
//
// Defaults are left out, unknown values dropped, so every link stays valid
// when the registry changes. The page opens on games (`art` = spiel) without
// the recognised away games (`ort` = heim) of this week (`zeit` = woche);
// `art=alle` lifts the kind filter, `zeit=alle` the range. Youth dates (an
// event with `age`) are left out until asked for: `alter=jugend` shows them
// alone, `alter=u17,u15` only those classes, `alter=alle` everything.
import { overlaps, rangeFor } from './dates.js';
import { KIND_IDS, AGES, AGE_IDS } from './kinds.js';

export const VIEWS = ['tabelle', 'kalender', 'karte', 'vereine'];
export const RANGES = ['alle', 'heute', 'woche', 'monat'];
/** Which games: home (and unknown), away, or all. Only games are touched. */
export const ORTE = ['heim', 'auswaerts', 'alle'];
/** Whose dates: adults and everything general (no age class), youth, or all. */
export const ALTER = ['erwachsene', 'jugend', 'alle'];
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
/** The longest search the hash keeps. */
export const MAX_QUERY = 100;

export function defaultState() {
  return { ansicht: 'tabelle', sport: [], art: ['spiel'], ort: 'heim', alter: 'erwachsene', klasse: [], verein: '', q: '', zeit: 'woche', monat: '' };
}

const decode = (v) => {
  try {
    return decodeURIComponent(v.replace(/\+/g, ' '));
  } catch {
    return '';
  }
};

/**
 * A search as the state keeps it: no blanks around it (blanks alone search for nothing, so they are no
 * filter either) and at most MAX_QUERY characters — whole ones, never half an emoji.
 */
export function clipQuery(value) {
  return [...String(value ?? '').trim()].slice(0, MAX_QUERY).join('').trim();
}

/** "#main", "#quellen": a fragment without "=" names a place on the page and says nothing about the view. */
export const isAnchor = (hash) => /^#[^=&]+$/.test(String(hash ?? ''));

/** Hash → state. `known` = { sportIds: Set, clubIds: Set } (omit to skip the id check). */
export function parseHash(hash, known = {}) {
  const state = defaultState();
  const text = String(hash ?? '').replace(/^#/, '');
  for (const pair of text.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const key = decode(eq === -1 ? pair : pair.slice(0, eq));
    const value = eq === -1 ? '' : decode(pair.slice(eq + 1));
    if (key === 'ansicht' && VIEWS.includes(value)) state.ansicht = value;
    else if (key === 'sport') {
      const ids = value.split(',').map((s) => s.trim()).filter((s) => s && (!known.sportIds || known.sportIds.has(s)));
      state.sport = [...new Set(ids)];
    } else if (key === 'art') {
      const ids = value.split(',').map((s) => s.trim()).filter((s) => KIND_IDS.includes(s));
      if (value === 'alle') state.art = [];
      else if (ids.length) state.art = [...new Set(ids)];
    } else if (key === 'ort' && ORTE.includes(value)) state.ort = value;
    else if (key === 'alter') {
      // One of the three, or youth classes by id: the classes alone say "youth".
      const ids = value.split(',').map((s) => s.trim()).filter((s) => AGE_IDS.includes(s));
      if (ALTER.includes(value)) { state.alter = value; state.klasse = []; }
      else if (ids.length) { state.alter = 'jugend'; state.klasse = AGE_IDS.filter((id) => ids.includes(id)); }
    } else if (key === 'verein' && value && (!known.clubIds || known.clubIds.has(value))) state.verein = value;
    else if (key === 'q') state.q = clipQuery(value);
    else if (key === 'zeit' && RANGES.includes(value)) state.zeit = value;
    else if (key === 'monat' && MONTH.test(value)) state.monat = value;
  }
  return state;
}

/** State → hash ('' when everything is default). Commas in the sport and kind lists stay readable. */
export function formatHash(state) {
  const d = defaultState();
  const out = [];
  if (state.ansicht !== d.ansicht) out.push(`ansicht=${state.ansicht}`);
  if (state.sport.length) out.push(`sport=${state.sport.map(encodeURIComponent).join(',')}`);
  if (state.art.join() !== d.art.join()) out.push(`art=${state.art.length ? state.art.map(encodeURIComponent).join(',') : 'alle'}`);
  if (state.ort !== d.ort) out.push(`ort=${state.ort}`);
  if (state.alter === 'jugend') out.push(`alter=${state.klasse.length ? state.klasse.join(',') : 'jugend'}`);
  else if (state.alter !== d.alter) out.push(`alter=${state.alter}`);
  if (state.verein) out.push(`verein=${encodeURIComponent(state.verein)}`);
  if (state.q) out.push(`q=${encodeURIComponent(state.q)}`);
  if (state.zeit !== d.zeit) out.push(`zeit=${state.zeit}`);
  if (state.monat) out.push(`monat=${state.monat}`);
  return out.length ? `#${out.join('&')}` : '';
}

/** Lowercase without diacritics, ß → ss: "Fußball" and "fussball" match. */
export function fold(s) {
  return String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').toLowerCase();
}

const AGE_WORDS = new Map(AGES.map((a) => [a.id, `Jugend ${a.label} ${a.short} ${a.span}`]));

/** Searchable text of an event: title, place, club name, sport labels, description, and its age classes by every name ("B-Jugend", "U17", "U16"). */
function haystack(e, ctx) {
  const club = e.club ? ctx.clubsById.get(e.club)?.name ?? '' : '';
  const sports = e.sports.map((s) => ctx.sportsById.get(s)?.label ?? s).join(' ');
  const ages = (e.age ?? []).map((a) => AGE_WORDS.get(a) ?? a).join(' ');
  return fold([e.title, e.location ?? '', club, sports, e.description ?? '', ages].join(' \n '));
}

const searchCache = new WeakMap();

/** What a pass over the events needs of the state, worked out once instead of per event; a skipped filter is left empty. */
function prepare(state, ctx, { skipSport = false, skipKind = false, skipTime = false, skipClass = false } = {}) {
  return {
    sport: skipSport ? [] : state.sport,
    art: skipKind ? [] : state.art,
    ort: state.ort,
    alter: state.alter,
    klasse: skipClass ? [] : state.klasse,
    verein: state.verein,
    words: state.q ? fold(state.q).split(/\s+/).filter(Boolean) : [],
    range: skipTime ? null : rangeFor(state.zeit, ctx.today),
  };
}

function matches(e, f, ctx) {
  if (f.sport.length && !e.sports.some((s) => f.sport.includes(s))) return false;
  if (f.art.length && !f.art.includes(e.kind)) return false;
  if (e.kind === 'spiel' && (f.ort === 'heim' ? e.home === false : f.ort === 'auswaerts' && e.home !== false)) return false;
  if (f.alter === 'erwachsene' ? e.age : f.alter === 'jugend' && !(e.age && (!f.klasse.length || e.age.some((a) => f.klasse.includes(a))))) return false;
  if (f.verein && e.club !== f.verein) return false;
  if (f.words.length) {
    let hay = searchCache.get(e);
    if (hay === undefined) { hay = haystack(e, ctx); searchCache.set(e, hay); }
    if (!f.words.every((w) => hay.includes(w))) return false;
  }
  return !f.range || overlaps(e, f.range[0], f.range[1]);
}

/**
 * The events the current filters show. ctx = { today, clubsById, sportsById };
 * opts.skipTime for views that bring their own time range (the calendar).
 */
export function applyFilters(events, state, ctx, opts = {}) {
  const f = prepare(state, ctx, opts);
  return events.filter((e) => matches(e, f, ctx));
}

/** Per sport: how many events the view would show with that sport selected — the other filters applied. */
export function chipCounts(events, state, ctx, opts = {}) {
  const f = prepare(state, ctx, { ...opts, skipSport: true });
  const counts = new Map();
  for (const e of events) {
    if (!matches(e, f, ctx)) continue;
    for (const s of e.sports) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  return counts;
}

/** Per kind: how many events the view would show with that kind selected — the other filters applied. */
export function kindCounts(events, state, ctx, opts = {}) {
  const f = prepare(state, ctx, { ...opts, skipKind: true });
  const counts = new Map();
  for (const e of events) {
    if (!matches(e, f, ctx)) continue;
    counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
  }
  return counts;
}

/** Per youth class: how many events the view would show with that class selected — the other filters applied. */
export function ageCounts(events, state, ctx, opts = {}) {
  const f = prepare({ ...state, alter: 'jugend' }, ctx, { ...opts, skipClass: true });
  const counts = new Map();
  for (const e of events) {
    if (!matches(e, f, ctx)) continue;
    for (const a of e.age) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  return counts;
}

/** The published feed that matches the filter best: one club, one sport, or everything. */
export function subscription(state, ctx) {
  // A feed carries every date of its club or sport; search, kind, home/away, age and time range only narrow the page.
  const narrowed = Boolean(state.q) || state.art.length > 0 || state.ort !== 'alle' || state.alter !== 'alle' || (state.ansicht === 'tabelle' && state.zeit !== 'alle');
  if (state.verein) {
    const c = ctx.clubsById.get(state.verein);
    return { file: `verein-${c.id}.ics`, title: `Alle Termine von ${c.name}`, exact: !state.sport.length && !narrowed };
  }
  if (state.sport.length === 1) {
    const s = ctx.sportsById.get(state.sport[0]);
    return { file: `sport-${s.id}.ics`, title: `Alle ${s.label}-Termine`, exact: !narrowed };
  }
  if (!state.sport.length) return { file: 'alle.ics', title: 'Alle Termine aller Vereine', exact: !narrowed };
  return null;
}

/** The single address-bar writer; `push` adds a history entry instead of replacing this one. */
export function writeAddress(state, { push = false } = {}) {
  const hash = formatHash(state);
  const url = `${location.pathname}${location.search}${hash}`;
  if (`${location.pathname}${location.search}${location.hash}` === url) return;
  if (push) history.pushState(null, '', url);
  else history.replaceState(null, '', url);
}
