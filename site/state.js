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
// the recognised away games (`ort` = heim) of the next seven days (`zeit` = woche);
// `art=alle` lifts the kind filter, `zeit=alle` the range. Youth dates (an
// event with `age`) are left out until asked for: `alter=jugend` shows them
// alone, `alter=u17,u15` only those classes, `alter=alle` everything.
import { overlaps, rangeFor } from './dates.js';
import { KIND_IDS, AGES, AGE_IDS } from './kinds.js';

export const VIEWS = ['tabelle', 'kalender', 'karte', 'vereine'];
export const RANGES = ['alle', 'heute', 'woche', 'monat', 'naechster-monat'];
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
 * filter either) and at most MAX_QUERY characters — whole ones, never half an emoji. Half of one that
 * comes in is dropped: the address cannot hold it (encodeURIComponent throws), and nothing is found by it.
 */
export function clipQuery(value) {
  return [...String(value ?? '').replace(/\p{Cs}/gu, '').trim()].slice(0, MAX_QUERY).join('').trim();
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

/** How many sports „Auch in Bonn“ names at most. */
export const ALSO_MAX = 6;

// A meeting does not advertise a sport: a general assembly is no way to find out what judo is.
const MEETING = /versammlung|sitzung|besprechung|vorstand/;

/**
 * „Auch in Bonn“: the sports without a date among `shown` (the list on the
 * page), each with its next date — one that starts today or later, a running
 * one (a season, a course that began weeks ago) only when the sport has no
 * other —, the rarest first (fewest upcoming dates, then by name), at most
 * ALSO_MAX, so the league sports with their hundreds of dates never fill it.
 * It follows the age filter and nothing else: kind, side and time range are
 * what hides these sports. No cancelled date, no meeting (MEETING), no
 * „sonstiges“, no date twice: a sport whose next date another sport took
 * gets its next other one, and when it has none it joins that entry — one
 * date under both labels. Nothing at all while a sport, a club or a search
 * is chosen. → [{ sport, sports, event, count }], `sports` being every sport
 * the entry stands for (`sport` the first).
 */
export function alsoInBonn(events, state, ctx, shown) {
  if (state.sport.length || state.verein || state.q) return [];
  const have = new Set(shown.flatMap((e) => e.sports));
  const wide = { ...defaultState(), art: [], ort: 'alle', zeit: 'alle', alter: state.alter, klasse: state.klasse };
  const bySport = new Map();
  for (const e of applyFilters(events, wide, ctx)) {
    if (e.status === 'cancelled' || MEETING.test(fold(e.title))) continue;
    for (const s of e.sports) {
      if (s === 'sonstiges' || have.has(s) || !ctx.sportsById.has(s)) continue;
      if (!bySport.has(s)) bySport.set(s, []);
      bySport.get(s).push(e);
    }
  }
  const label = (s) => ctx.sportsById.get(s).label;
  const rarest = [...bySport].sort((a, b) => a[1].length - b[1].length || label(a[0]).localeCompare(label(b[0]), 'de'));
  const running = (e) => (e.start.slice(0, 10) < ctx.today ? 1 : 0);
  const entryOf = new Map(); // event id → the entry that names it
  const out = [];
  for (const [sport, list] of rarest) {
    const next = [...list].sort((a, b) => running(a) - running(b) || (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const event = next.find((e) => !entryOf.has(e.id));
    if (!event) {
      entryOf.get(next[0].id).sports.push(sport);
      continue;
    }
    if (out.length === ALSO_MAX) continue;
    const entry = { sport, sports: [sport], event, count: list.length };
    entryOf.set(event.id, entry);
    out.push(entry);
  }
  return out;
}

// --- subscription feeds: the set the pipeline writes and the page offers ------
//
// A subscription is a file, so only some filter states have one. A variant is
// { scope: 'alle' | 'sport' | 'verein', id, age: 'alle' | 'erwachsene' |
// 'jugend' | <class id>, cut: '' | 'spiele' | 'heimspiele' | 'ohne-auswaerts' };
// the pipeline writes every variant on every run — one without a date as an
// empty calendar, so an address somebody subscribed to never turns into a
// 404 when its dates run out —, the page offers a variant only while it holds
// a date (feedOffered; the three scopes' plain feeds always). Both name the
// file with feedFile and fill it with feedEvents, so a link never delivers
// something else than it says.

/** What of the kinds and sides a feed holds: everything, games, home games (the unknown side included), or everything but away games. */
export const FEED_CUTS = ['', 'spiele', 'heimspiele', 'ohne-auswaerts'];
/** Whose dates a feed holds: every age, no youth, youth, or one class. */
export const FEED_AGES = ['alle', 'erwachsene', 'jugend', ...AGE_IDS];

const AGE_BY_ID = new Map(AGES.map((x) => [x.id, x]));

/** The file of a variant. "_" parts the name: no sport or club id holds one. The plain feeds keep the names they always had. */
export function feedFile(v) {
  const base = v.scope === 'alle' ? 'alle' : `${v.scope}-${v.id}`;
  const age = v.age === 'alle' ? '' : v.age === 'erwachsene' ? '_ohne-jugend' : v.age === 'jugend' ? '_jugend' : `_jugend-${v.age}`;
  return `${base}${age}${v.cut ? `_${v.cut}` : ''}.ics`;
}

/** The filter state a variant stands for (no search, no time range). */
export function feedState(v) {
  const youth = v.age !== 'alle' && v.age !== 'erwachsene';
  return {
    ...defaultState(),
    sport: v.scope === 'sport' ? [v.id] : [],
    verein: v.scope === 'verein' ? v.id : '',
    art: v.cut === 'spiele' || v.cut === 'heimspiele' ? ['spiel'] : [],
    ort: v.cut === 'heimspiele' || v.cut === 'ohne-auswaerts' ? 'heim' : 'alle',
    alter: youth ? 'jugend' : v.age,
    klasse: youth && v.age !== 'jugend' ? [v.age] : [],
    zeit: 'alle',
  };
}

const NO_NAMES = { clubsById: new Map(), sportsById: new Map() };

/** The dates of a variant: what the page shows for its state, past dates of the window included. */
export function feedEvents(events, v) {
  return applyFilters(events, feedState(v), NO_NAMES, { skipTime: true });
}

const plain = (v) => v.age === 'alle' && !v.cut;

/** Does the page offer the variant? A plain feed always, any other while it holds a date (every one is published). */
export function feedOffered(events, v) {
  return plain(v) || feedEvents(events, v).length > 0;
}

/** Every variant of the given sports and clubs (ids), plain feeds first: the set the pipeline writes. */
export function feedVariants(sportIds, clubIds) {
  const scopes = [{ scope: 'alle', id: '' }, ...sportIds.map((id) => ({ scope: 'sport', id })), ...clubIds.map((id) => ({ scope: 'verein', id }))];
  const out = scopes.map((s) => ({ ...s, age: 'alle', cut: '' }));
  for (const s of scopes) for (const age of FEED_AGES) for (const cut of FEED_CUTS) if (age !== 'alle' || cut) out.push({ ...s, age, cut });
  return out;
}

const AGE_NAME = (v) => (v.age === 'alle' ? '' : v.age === 'erwachsene' ? 'ohne Jugend' : v.age === 'jugend' ? 'Jugend' : AGE_BY_ID.get(v.age).label);
const CUT_NAME = { spiele: 'Spiele & Wettkämpfe', heimspiele: 'Heimspiele', 'ohne-auswaerts': 'ohne Auswärtsspiele' };

/** The calendar name inside a feed. ctx = { clubsById, sportsById }. */
export function feedName(v, ctx) {
  const rest = [CUT_NAME[v.cut], AGE_NAME(v)].filter(Boolean);
  if (v.scope === 'verein') return `${ctx.clubsById.get(v.id).name} – ${['Termine', ...rest].join(', ')}`;
  if (v.scope === 'sport') return `Sport in Bonn – ${[ctx.sportsById.get(v.id).label, ...rest].join(', ')}`;
  return `Sport in Bonn – ${['alle Termine', ...rest].join(', ')}`;
}

/** What the page calls a feed. */
export function feedTitle(v, ctx) {
  const club = v.scope === 'verein' ? ctx.clubsById.get(v.id).name : null;
  const sport = v.scope === 'sport' ? ctx.sportsById.get(v.id).label : null;
  if (plain(v)) return club ? `Alle Termine von ${club}` : sport ? `Alle ${sport}-Termine` : 'Alle Termine aller Vereine';
  const what = v.cut === 'spiele' ? 'Spiele & Wettkämpfe' : v.cut === 'heimspiele' ? 'Heimspiele' : v.cut ? 'Termine ohne Auswärtsspiele' : 'Termine';
  const whose = club ? `${what} von ${club}` : sport ? `${sport}: ${what}` : `${what} aller Vereine`;
  const age = v.age === 'alle' ? '' : v.age === 'erwachsene' ? ' – ohne Jugend' : ` – nur ${AGE_NAME(v)}`;
  return `${whose}${age}`;
}

/** The filters a subscription can leave to the page, in the order the page names them. */
export const PAGE_ONLY = ['Sportart', 'Art', 'Spielort', 'Alter', 'Suche'];

/** What of a state each of them is: laid over a feed's own state, it shows which dates that filter alone takes out of the feed. */
const PAGE_FILTER = {
  Sportart: (state) => ({ sport: state.sport }),
  Art: (state) => ({ art: state.art }),
  Spielort: (state) => ({ ort: state.ort }),
  Alter: (state) => ({ alter: state.alter, klasse: state.klasse }),
  Suche: (state) => ({ q: state.q }),
};

/**
 * The subscription for a filter state: the variant that holds exactly the
 * view, else the nearest broader one the page offers. `pageOnly` names the
 * filters the feed does not follow (empty: the feed is the view), `rolling`
 * says the view is cut to a time range the feed runs past. With `events`
 * a filter is named only when it takes a date out of the offered feed (the
 * sets are compared, time range lifted, not the state's fields): a sport
 * chosen for a club that has no other is not named, and a broader feed no
 * filter takes a date from — all three kinds chosen one by one, a class
 * whose missing kind has no date — is the view: it counts as exact. Without
 * `events` every variant counts as offered and nothing is compared.
 */
export function subscription(state, ctx, events = null) {
  const only = new Set();
  let scope = 'alle';
  let id = '';
  if (state.verein) {
    scope = 'verein';
    id = state.verein;
    if (state.sport.length) only.add('Sportart');
  } else if (state.sport.length === 1) {
    scope = 'sport';
    id = state.sport[0];
  } else if (state.sport.length) only.add('Sportart');
  const games = !state.art.length || state.art.includes('spiel');
  let cut = '';
  if (state.art.length === 1 && games) {
    cut = state.ort === 'heim' ? 'heimspiele' : 'spiele';
  } else {
    if (state.art.length) only.add('Art');
    if (games && state.ort === 'heim') cut = 'ohne-auswaerts';
  }
  if (games && state.ort === 'auswaerts') only.add('Spielort');
  let age = state.alter;
  if (state.alter === 'jugend' && state.klasse.length === 1) age = state.klasse[0];
  if (state.alter === 'jugend' && state.klasse.length > 1) only.add('Alter');
  if (state.q) only.add('Suche');
  const wanted = { scope, id, age, cut };
  const broader = [wanted, { ...wanted, cut: '' }, { ...wanted, age: AGE_IDS.includes(age) ? 'jugend' : 'alle', cut: '' }, { ...wanted, age: 'alle', cut: '' }];
  const v = events ? broader.find((x) => feedOffered(events, x)) : wanted;
  if (v.cut !== cut) for (const k of cut === 'spiele' ? ['Art'] : cut === 'heimspiele' ? ['Art', 'Spielort'] : ['Spielort']) only.add(k);
  if (v.age !== age) only.add('Alter');
  if (events && only.size) {
    // What counts is the dates, not the state: a filter the feed does not follow is named only when it takes a
    // date out of that feed. A club with one sport loses nothing to „Sportart“, so the hint does not blame it.
    // Two empty sets prove nothing: an empty view under an empty feed stays a broader feed, named by the state.
    const feed = feedEvents(events, v);
    if (feed.length) {
      const base = feedState(v);
      for (const k of [...only]) {
        if (applyFilters(feed, { ...base, ...PAGE_FILTER[k](state) }, ctx, { skipTime: true }).length === feed.length) only.delete(k);
      }
    }
  }
  const pageOnly = PAGE_ONLY.filter((k) => only.has(k));
  return { file: feedFile(v), title: feedTitle(v, ctx), exact: !pageOnly.length, pageOnly, rolling: state.ansicht === 'tabelle' && state.zeit !== 'alle' };
}

/** The single address-bar writer; `push` adds a history entry instead of replacing this one. */
export function writeAddress(state, { push = false } = {}) {
  const hash = formatHash(state);
  const url = `${location.pathname}${location.search}${hash}`;
  if (`${location.pathname}${location.search}${location.hash}` === url) return;
  if (push) history.pushState(null, '', url);
  else history.replaceState(null, '', url);
}
