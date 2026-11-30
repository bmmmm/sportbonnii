// Youth age classes: read from titles and tags (model.mjs ageOf), carried in
// events.json (`age`), filtered on the page (`alter`), filed in the feeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ageOf, underAge, normalizeEvent, buildContext } from '../pipeline/model.mjs';
import { refreshEvent, acceptPrevious } from '../pipeline/run.mjs';
import { dedupe } from '../pipeline/merge.mjs';
import { checkEvent, eventKeys, formatEventsJson, EVENT_KEYS } from '../pipeline/contract.mjs';
import { parseHash, formatHash, applyFilters, ageCounts, chipCounts, defaultState, subscription } from '../site/state.js';
import { veventLines } from '../site/ics.js';
import { AGES, AGE_IDS } from '../site/kinds.js';

const json = (n) => JSON.parse(readFileSync(new URL(`./fixtures/site-data/${n}`, import.meta.url), 'utf8'));
const snapshot = json('events.json');
const events = snapshot.events;
const clubs = json('clubs.json').clubs;
const sports = json('sports.json').sports;
const ctx = { today: '2026-10-14', clubsById: new Map(clubs.map((c) => [c.id, c])), sportsById: new Map(sports.map((s) => [s.id, s])) };
const known = { sportIds: new Set(sports.map((s) => s.id)), clubIds: new Set(clubs.map((c) => c.id)) };
const state = (o) => ({ ...defaultState(), ...o });
const every = (o) => state({ art: [], ort: 'alle', alter: 'alle', zeit: 'alle', ...o });
const titles = (list) => list.map((e) => e.title);

test('the classes: seven two-year bands by letter and under-age number, and youth without one', () => {
  assert.deepEqual(AGE_IDS, ['u19', 'u17', 'u15', 'u13', 'u11', 'u9', 'u7', 'nachwuchs']);
  assert.deepEqual(AGES.slice(0, 7).map((a) => a.label), ['A-Jugend', 'B-Jugend', 'C-Jugend', 'D-Jugend', 'E-Jugend', 'F-Jugend', 'G-Jugend']);
});

// Titles as the sources publish them (events.json of 2026-11-30), sport by sport.
const READ = [
  // handball: the team code, männlich / weiblich / gemischt
  ['mE1 HSG vs. TSV / BJSG', ['u11']],
  ['GTV / BJSG IV vs. mC1 HSG (auswärts)', ['u15']],
  ['wA2 vs. HC TV RHEDE', ['u19']],
  ['HV Erftstadt vs. wB3 (auswärts)', ['u17']],
  ['wD2 TSV/HSG vs. TUS NIEDERPLEIS', ['u13']],
  ['gE3 HSG vs. GTV 2 / BJSG VII', ['u11']],
  ['HSG Sieg mA vs. mA2 (auswärts)', ['u19']],
  ['wJB Oberliga: HSG – TV Aldekerk', ['u17']],
  // rugby: under-age numbers, lists and ranges
  ['U18 Training', ['u19']],
  ['U16-U18 Training', ['u19', 'u17']],
  ['U12-U18 Activate & Touch', ['u19', 'u17', 'u15', 'u13']],
  ['U6-U14 Training', ['u15', 'u13', 'u11', 'u9', 'u7']],
  ['U8/U10/U12 Tourney in Düsseldorf', ['u13', 'u11', 'u9']],
  ['U15W/U18W Tourney', ['u19', 'u15']],
  ['U10W/U12W/U15W/U18W Home Tourney', ['u19', 'u15', 'u13', 'u11']],
  ['Try-Outs for Girls NRW U15 and U18 in Bonn', ['u19', 'u15']],
  ['U16M/U18M Sichtungstraining in Köln', ['u19', 'u17']],
  ['Jugendturnier U12', ['u13']],
  // table tennis (click-TT): J<n> is Jugend under n
  ['TuS Zülpich vs SSF Bonn II (J19-2BL)', ['u19']],
  ['SSF Bonn vs TV Geislar (J19VL)', ['u19']],
  ['SSF Bonn vs ESV Troisdorf (J15-BOL)', ['u15']],
  ['TTC Bonn-Duisdorf vs SSF Bonn (J13-2BL)', ['u13']],
  ['Heimspiel der Tischtennis-Jungen in der Verbandsliga', ['nachwuchs']],
  // football and basketball: letters and numbers
  ['A-Jugend: Bonner SC – FC Hennef 05', ['u19']],
  ['B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', ['u17']],
  ['C1-Junioren - SV Beuel 06', ['u15']],
  ['D-Juniorinnen Turnier', ['u13']],
  ['E-Jugend Hallenturnier', ['u11']],
  ['F Jugend Spielfest', ['u9']],
  ['G-Jugend / Bambini-Treff', ['u7']],
  ['Bambini-Spielfest', ['u7']],
  ['Telekom Baskets Bonn U16 - RheinStars Köln', ['u17']],
  ['U14w: BG Bonn 2 - Bonner SV Roleber', ['u15']],
  ['U 12 mixed: Heimspieltag', ['u13']],
  ['männliche Jugend B: Heimspiel', ['u17']],
  ['U20 Oberliga: Heimspiel', ['nachwuchs']],
  // youth by a word alone
  ['Jugendtraining', ['nachwuchs']],
  ['Trainingslager Jugend', ['nachwuchs']],
  ['Open Sunday für Kids', ['nachwuchs']],
  ['Bonner Schülertriathlon', ['nachwuchs']],
  ['Kinderturnen', ['nachwuchs']],
  ['Eltern-Kind-Turnen', ['nachwuchs']],
  ['Nachwuchsrennen am Venusberg', ['nachwuchs']],
  ['Junior Cup', ['nachwuchs']],
  ['Nikolausfeier für SSF Mitglieder (6-10 Jahre)', ['u11', 'u9', 'u7']],
];

// Adults and everything general: no class, so they stay in the default view.
const NONE = [
  // click-TT: a leading E is Erwachsene — not football's E-Jugend
  'FC RW Lessenich IV vs SSF Bonn IV (E3BK)',
  'SSF Bonn II vs TTC Vernich III (E1BL)',
  'SSF Bonn vs TTC BW Brühl-Vochem (ELL)',
  'BSV Roleber vs TTV Viktoria Bonn (E2BL4er)',
  'TTC Plittersdorf II vs BSV Roleber (Pokal E-2BL)',
  'SSF Bonn III vs ESV BR Bonn V (E2BK)',
  // other schedules
  'HSG GEISLAR-OBERKASSEL III vs. TSV Bonn rrh. 4. Männer',
  'JSG HANDBALL KÖLN II vs. HSG GEISLAR-OBERKASSEL (auswärts)',
  'Bonner SV Roleber - SV Wormersdorf 1946 6:5',
  'Bonner SV Roleber-Dragons Rhöndorf 3',
  'EWE Baskets Oldenburg vs. Telekom Baskets Bonn - NETTO BBL Pokal',
  '5. Spieltag, ETV Piranhhas Hamburg - SSF Dragons Bonn (1. FBL Herren, FD)',
  'BON2 - NKN',
  'Hockey: 1. Damen – Eintracht Braunschweig',
  'Tennis: 1. Herren vs. PTSV Aachen 1',
  "Men's Regionalliga Away in Münster",
  "Women's 7s Herbstpokal in Düsseldorf",
  'EQC Prep in Ghent',
  'Kreismeisterschaft WA Halle 2027',
  'Verbandsmeisterschaften Mannschaft – GTm',
  // words that only look like youth
  'Workshop „Psychische Gesundheit von Kindern und Jugendlichen im Vereinssport – von Prävention zur Intervention“',
  'Wochenende in der Jugendherberge Bad Honnef',
  'Stammtisch der jungen Wilden',
  'Ü40 Hallenturnier',
  'Ü32: Bonner SC – SV Beuel 06',
  'U23: Bonner SC II – FC Hennef 05',
  'Training Herren',
  'Mitgliederversammlung',
  'Lauf über 10-12 Kilometer',
];

test('ageOf: the classes real titles name, sport by sport', () => {
  for (const [title, want] of READ) assert.deepEqual(ageOf(title), want, title);
});

test('ageOf: adults, general dates and look-alikes carry none — click-TT\'s E is not football\'s E-Jugend', () => {
  for (const title of NONE) assert.deepEqual(ageOf(title), [], title);
  assert.deepEqual(ageOf('E-Jugend: BSV Roleber - SV Beuel 06'), ['u11'], 'the football E');
  assert.deepEqual(ageOf('SSF Bonn V vs TTC BW Alfter III (E3BK)'), [], 'the click-TT E');
});

test('ageOf: the title decides, the tags only speak for a title that names no class', () => {
  assert.deepEqual(ageOf('Heimspiel gegen RK Heusenstamm', ['Jugend']), ['nachwuchs']);
  assert.deepEqual(ageOf('Heimspiel gegen RK Heusenstamm', ['U14', 'Rugby']), ['u15']);
  assert.deepEqual(ageOf('U18 Training', ['Jugend', 'U16']), ['u19'], 'a title with a class is not widened by its tags');
  assert.deepEqual(ageOf('Training', ['Herren']), []);
  assert.deepEqual([underAge('u17'), underAge('u15w'), underAge('u'), underAge('unter')], [17, 15, null, null]);
});

const registry = { sports: [{ id: 'rugby', label: 'Rugby' }], clubs: [] };
const fresh = (title, o = {}) => normalizeEvent({ uid: 'u', title, startMs: Date.parse('2026-10-20T17:00:00Z'), ...o },
  { owner: { id: 'c', sports: ['rugby'] }, kind: 'club', source: { id: 's', ...o.source }, ctx: buildContext(registry), window: { from: '2026-10-01', to: '2026-11-01' } });

test('events.json: a youth date carries `age` after `status`, an adult date nothing', () => {
  const youth = fresh('U16-U18 Training');
  assert.deepEqual(youth.age, ['u19', 'u17']);
  assert.deepEqual(Object.keys(youth), [...EVENT_KEYS, 'age']);
  assert.deepEqual(checkEvent(youth), []);
  const adult = fresh('Training Herren');
  assert.ok(!('age' in adult));
  assert.deepEqual(Object.keys(adult), EVENT_KEYS);
  const placeholder = fresh('U14 Tourney', { startMs: Date.parse('2026-10-19T22:00:00Z'), source: { midnightTimeUnknown: true } });
  assert.deepEqual(Object.keys(placeholder), [...EVENT_KEYS, 'age', 'timeUnknown'], '`age` comes before `timeUnknown`');
  assert.deepEqual(checkEvent(placeholder), []);
  assert.match(formatEventsJson({ window: { from: '2026-10-01', to: '2026-11-01' }, events: [youth] }), /"status":"confirmed","age":\["u19","u17"\]\}/);
  for (const bad of [[], ['u17', 'u19'], ['u19', 'u19'], ['u21'], 'u19']) assert.match(checkEvent({ ...youth, age: bad }).join('\n'), /age must list/, JSON.stringify(bad));
  assert.match(checkEvent({ ...adult, timeUnknown: true, allDay: true, start: '2026-10-20', end: '2026-10-21', age: ['u19'] }).join('\n'), /keys must be exactly/, 'the order of the optional keys is part of the contract');
});

test('a previous state without `age` gets it from the titles, so both sides of `changed` agree', () => {
  const legacy = { ...snapshot, events: events.map(({ age, ...e }) => e) };
  assert.ok(events.some((e) => e.age) && legacy.events.every((e) => !('age' in e)));
  const accepted = acceptPrevious(legacy, json('status.json'));
  assert.ok(accepted, 'a state published before the field passes the shape check');
  const refreshed = accepted.events.map((e) => refreshEvent(e));
  assert.deepEqual(refreshed, events, 'the refresh restores the snapshot');
  for (const e of refreshed) assert.deepEqual(Object.keys(e), eventKeys(e), `${e.title}: keys in contract order`);
  for (const e of events) assert.equal(refreshEvent(e), e, `${e.title}: nothing moves under unchanged rules`);
  // A class only the tags gave stays until the source answers; one the title gives replaces a stored one.
  const tagged = fresh('Heimspiel gegen RK Heusenstamm', { tags: ['U14'] });
  assert.deepEqual(tagged.age, ['u15']);
  assert.equal(refreshEvent(tagged), tagged);
  assert.deepEqual(refreshEvent({ ...tagged, title: 'U18 Heimspiel' }).age, ['u19']);
  const dated = { ...events.find((e) => e.timeUnknown), title: 'U12 Turnier' };
  assert.deepEqual(Object.keys(refreshEvent(dated)).slice(-2), ['age', 'timeUnknown']);
});

test('dedup: two youth classes at the same minute are two teams', () => {
  const ev = (source, title) => ({ id: `${source}${title}`, club: 'c', sports: ['handball'], title, start: '2026-10-17T15:00:00+02:00', source });
  const apart = (a, b) => dedupe([ev('c/a', a), ev('c/b', b)], new Map([['c/a', 0], ['c/b', 1]])).dropped === 0;
  assert.ok(apart('Heimspieltag A-Jugend', 'Heimspieltag B-Jugend'));
  assert.ok(apart('mC1 Heimspiel gegen HV Erftstadt', 'wB1 Heimspiel gegen HV Erftstadt'));
  assert.ok(apart('Heimspiel U12', 'Heimspiel U14'));
  assert.ok(!apart('Heimspieltag A-Jugend', 'A-Jugend: Heimspieltag'), 'the same class still merges');
  assert.ok(!apart('Heimspiel U18', 'Heimspiel A-Jugend U18'), 'so do two names of one class');
  assert.ok(!apart('Sommerfest der Jugend', 'Sommerfest'), 'a date only one side calls youth is still one date');
});

test('hash: `alter` names the group or its classes; the default leaves none', () => {
  assert.deepEqual([defaultState().alter, defaultState().klasse], ['erwachsene', []], 'the page opens without youth');
  assert.equal(formatHash(state({ alter: 'jugend' })), '#alter=jugend');
  assert.equal(formatHash(state({ alter: 'alle' })), '#alter=alle');
  assert.equal(formatHash(state({ alter: 'jugend', klasse: ['u17', 'u15'] })), '#alter=u17,u15');
  assert.equal(formatHash(state({ alter: 'erwachsene' })), '');
  assert.deepEqual(parseHash('#alter=jugend', known), state({ alter: 'jugend' }));
  assert.deepEqual(parseHash('#alter=alle', known), state({ alter: 'alle' }));
  assert.deepEqual(parseHash('#alter=u15,u19,u15,senioren', known), state({ alter: 'jugend', klasse: ['u19', 'u15'] }), 'known classes, once, oldest first');
  assert.deepEqual(parseHash('#alter=nachwuchs', known), state({ alter: 'jugend', klasse: ['nachwuchs'] }));
  for (const hash of ['#alter=', '#alter=senioren', '#alter=u21', '#alter=erwachsene']) assert.deepEqual(parseHash(hash, known), state({}), hash);
  const full = state({ ansicht: 'kalender', sport: ['rugby'], art: [], ort: 'alle', alter: 'jugend', klasse: ['u13'], verein: 'rc-bonn-rhein-sieg', q: 'turnier', zeit: 'alle', monat: '2026-10' });
  assert.equal(formatHash(full), '#ansicht=kalender&sport=rugby&art=alle&ort=alle&alter=u13&verein=rc-bonn-rhein-sieg&q=turnier&zeit=alle&monat=2026-10');
  assert.deepEqual(parseHash(formatHash(full), known), full);
});

test('filter: youth is out by default, in as a group, and each class alone', () => {
  const all = applyFilters(events, every({}), ctx);
  const youth = applyFilters(events, every({ alter: 'jugend' }), ctx);
  const adults = applyFilters(events, every({ alter: 'erwachsene' }), ctx);
  assert.ok(youth.length >= 5 && youth.every((e) => e.age) && adults.every((e) => !e.age));
  assert.equal(youth.length + adults.length, all.length, 'the two halves are every date');
  assert.deepEqual(titles(applyFilters(events, every({ alter: 'jugend', klasse: ['u17'] }), ctx)), ['B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', 'U16/U18 Heimturnier'], 'a class shows every date that names it');
  assert.deepEqual(titles(applyFilters(events, every({ alter: 'jugend', klasse: ['u19', 'u13'] }), ctx)), ['U16/U18 Heimturnier', 'Jugendturnier U12'], 'any of the chosen classes');
  assert.deepEqual(titles(applyFilters(events, every({ alter: 'jugend', klasse: ['nachwuchs'] }), ctx)), ['Trainingslager Jugend', 'Weihnachtsfeier der Jugend']);
  assert.deepEqual(applyFilters(events, every({ alter: 'jugend', klasse: ['u7'] }), ctx), []);
  // The opening view: this week's home games — the two youth games of that week are not in it.
  const week = (o) => titles(applyFilters(events, state(o), ctx));
  assert.deepEqual(week({ alter: 'jugend' }), ['B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', 'U16/U18 Heimturnier']);
  assert.equal(week({}).length + 2, week({ alter: 'alle' }).length);
  assert.ok(!week({}).some((t) => /Junioren|U16/.test(t)));
  // Classes on `alle` or `erwachsene` are no filter: they belong to „Jugend“.
  assert.equal(applyFilters(events, every({ alter: 'alle', klasse: ['u17'] }), ctx).length, all.length);
});

test('a date without a readable class is never hidden by the default: every sport keeps its adult dates', () => {
  const hidden = applyFilters(events, every({}), ctx).filter((e) => !applyFilters([e], every({ alter: 'erwachsene' }), ctx).length);
  assert.ok(hidden.every((e) => e.age), 'only dates with an age leave the default view');
  assert.deepEqual(chipCounts(events, every({ alter: 'erwachsene' }), ctx).get('tischtennis'), chipCounts(events, every({}), ctx).get('tischtennis'));
});

test('the class chips count what each class would show, whatever classes are chosen', () => {
  const counts = ageCounts(events, every({ alter: 'jugend' }), ctx);
  assert.deepEqual([...counts].sort(), [['nachwuchs', 2], ['u13', 1], ['u17', 2], ['u19', 1]]);
  assert.deepEqual(ageCounts(events, every({ alter: 'jugend', klasse: ['u13'] }), ctx), counts, 'a chosen class does not narrow the others');
  assert.deepEqual(ageCounts(events, every({ alter: 'erwachsene' }), ctx), counts, 'nor does the group they are shown under');
  assert.deepEqual([...ageCounts(events, every({ sport: ['fussball'] }), ctx)].sort(), [['nachwuchs', 1], ['u17', 1]], 'the other filters do');
  for (const [id, n] of counts) assert.equal(applyFilters(events, every({ alter: 'jugend', klasse: [id] }), ctx).length, n, id);
});

test('search: a class is found by its letter, its number and the neighbouring number', () => {
  const find = (q) => titles(applyFilters(events, every({ q }), ctx));
  assert.deepEqual(find('B-Jugend'), ['B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', 'U16/U18 Heimturnier']);
  assert.deepEqual(find('u17'), find('B-Jugend'));
  assert.deepEqual(find('D-Jugend'), ['Jugendturnier U12']);
  assert.deepEqual(find('U13'), ['Jugendturnier U12']);
  assert.ok(find('jugend').length >= 5, '„Jugend“ finds every youth date');
  assert.deepEqual(applyFilters(events, every({ alter: 'erwachsene', q: 'B-Jugend' }), ctx), [], 'the search does not lift the filter');
});

test('subscription: an age has its own feed, the plain feeds keep every age', () => {
  assert.deepEqual([subscription(every({}), ctx, events).file, subscription(every({}), ctx, events).exact], ['alle.ics', true]);
  assert.deepEqual([subscription(every({ alter: 'erwachsene' }), ctx, events).file, subscription(every({ alter: 'erwachsene' }), ctx, events).exact], ['alle_ohne-jugend.ics', true]);
  assert.deepEqual([subscription(every({ alter: 'jugend' }), ctx, events).file, subscription(every({ alter: 'jugend' }), ctx, events).exact], ['alle_jugend.ics', true]);
});

test('feed: a youth date is filed under „Jugend“ and its classes', () => {
  const opts = { dtstamp: '20260901T000000Z', labels: { rugby: 'Rugby', fussball: 'Fußball' } };
  const by = (title) => veventLines(events.find((e) => e.title === title), opts).find((l) => l.startsWith('CATEGORIES:'));
  assert.equal(by('U16/U18 Heimturnier'), 'CATEGORIES:Rugby,Spiel,Jugend,A-Jugend,B-Jugend');
  assert.equal(by('Trainingslager Jugend'), 'CATEGORIES:Rugby,Training,Jugend');
  assert.equal(by('Training Herren'), 'CATEGORIES:Rugby,Training');
});
