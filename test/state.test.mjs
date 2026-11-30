// Page logic without a browser: the hash codec, filters, chip counts, date
// helpers, and table sorting — on the committed site-data snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseHash, formatHash, applyFilters, chipCounts, kindCounts, ageCounts, defaultState, fold, clipQuery, isAnchor } from '../site/state.js';
import { AGES, AGE_IDS } from '../site/kinds.js';
import {
  berlinToday, rangeFor, eventDays, overlaps, formatShortDate, formatLongDate, formatTime, formatSpan,
  formatCheckedAt, weekdayIndex, addMonths, lastDayOfMonth, formatMonth,
} from '../site/dates.js';
import { sortEvents, placeText, relativeDay } from '../site/table.js';

const json = (n) => JSON.parse(readFileSync(new URL(`./fixtures/site-data/${n}`, import.meta.url), 'utf8'));
const events = json('events.json').events;
const clubs = json('clubs.json').clubs;
const sports = json('sports.json').sports;
const ctx = { today: '2026-10-14', clubsById: new Map(clubs.map((c) => [c.id, c])), sportsById: new Map(sports.map((s) => [s.id, s])) };
const known = { sportIds: new Set(sports.map((s) => s.id)), clubIds: new Set(clubs.map((c) => c.id)) };
const state = (o) => ({ ...defaultState(), ...o });
// Every date: no kind filter, home and away games, every age, from today on — the baseline of the filter tests.
const every = (o) => state({ art: [], ort: 'alle', alter: 'alle', zeit: 'alle', ...o });
const titles = (list) => list.map((e) => e.title);

test('unknown times are labelled separately from all-day dates and real night events', () => {
  assert.equal(formatTime(events.find((e) => e.timeUnknown)), 'Uhrzeit noch offen');
  assert.equal(formatTime(events.find((e) => e.title.startsWith('Mitternachtslauf'))), '00:30–02:00');
  assert.equal(formatTime(events.find((e) => e.allDay && !e.timeUnknown)), 'ganztägig');
});

test('hash round trip keeps every field', () => {
  const s = state({ ansicht: 'kalender', sport: ['fussball', 'tennis'], art: ['training', 'spiel'], ort: 'alle', verein: 'bsv-roleber', q: 'Camp & Spiel', zeit: 'monat', monat: '2026-11' });
  const hash = formatHash(s);
  assert.equal(hash, '#ansicht=kalender&sport=fussball,tennis&art=training,spiel&ort=alle&verein=bsv-roleber&q=Camp%20%26%20Spiel&zeit=monat&monat=2026-11');
  assert.deepEqual(parseHash(hash, known), s);
  assert.equal(formatHash(defaultState()), '', 'defaults leave no hash');
  assert.deepEqual([defaultState().art, defaultState().ort, defaultState().zeit], [['spiel'], 'heim', 'woche'], 'the page opens on this week\'s home games');
  assert.equal(formatHash(every({})), '#art=alle&ort=alle&alter=alle&zeit=alle', 'no kind filter, every age and no range are spelled out');
  assert.deepEqual(parseHash('#art=alle&ort=auswaerts', known), state({ art: [], ort: 'auswaerts' }));
  assert.deepEqual(parseHash(formatHash(every({})), known), every({}));
});

test('the default range is this week: "alle" is spelled out, a link without a range gets the week', () => {
  assert.equal(formatHash(state({ zeit: 'alle' })), '#zeit=alle');
  assert.equal(formatHash(state({ zeit: 'woche' })), '', 'the default range leaves no hash');
  assert.equal(parseHash('#zeit=alle', known).zeit, 'alle');
  assert.equal(parseHash('#sport=rugby', known).zeit, 'woche', 'old links open on this week too (accepted)');
  const view = applyFilters(events, state({}), ctx);
  assert.deepEqual(titles(view).sort(), ['Heimspiel gegen RK Heusenstamm', 'Kreisliga A: BSV Roleber – SV Beuel 06', 'Kreisliga B: BSV Roleber II – TuS Pützchen'], 'the default view: this week\'s home games, the youth teams\' not among them');
  assert.ok(view.every((e) => eventDays(e)[0] <= '2026-10-18'));
});

test('hash parsing drops what it does not know', () => {
  const s = parseHash('#ansicht=landkarte&sport=fussball,quidditch,fussball&verein=gibts-nicht&zeit=jahr&ort=zuhause&monat=2026-13&x=1', known);
  assert.deepEqual(s, state({ sport: ['fussball'] }));
  assert.deepEqual(parseHash('#q=%E0%A4%A&sport=', known), state({}));
  assert.deepEqual(parseHash('#art=foo,spiel,match,spiel', known), state({ art: ['spiel'] }), 'only known kinds, once');
  assert.deepEqual(parseHash('#art=', known), state({}), 'an empty or unknown kind list keeps the default');
  assert.deepEqual(parseHash('#art=foo', known), state({}));
  assert.equal(parseHash(`#q=${'a'.repeat(500)}`, known).q.length, 100);
  assert.equal(parseHash('#q=fu%C3%9Fball+camp', known).q, 'fußball camp');
});

test('a search is kept trimmed and in whole characters; blanks alone are no filter; an anchor is no view', () => {
  const known = {};
  assert.equal(parseHash('#q=%20%20', known).q, '');
  assert.equal(formatHash(parseHash('#q=+++', known)), '', 'blanks alone leave the default address');
  assert.equal(parseHash('#q=%20camp%20', known).q, 'camp');
  assert.equal(clipQuery('  Fuß ball '), 'Fuß ball');
  const emoji = clipQuery(`${'a'.repeat(99)}🏀🏀`);
  assert.equal(emoji, `${'a'.repeat(99)}🏀`, 'the hundredth character is whole');
  assert.doesNotThrow(() => encodeURIComponent(emoji), 'half a pair would not encode');
  assert.equal(clipQuery(`${'a'.repeat(99)} b`), 'a'.repeat(99), 'no blank left at the cut');
  assert.equal(clipQuery(undefined), '');
  for (const hash of ['#main', '#quellen']) assert.equal(isAnchor(hash), true, hash);
  for (const hash of ['', '#', '#q=main', '#ansicht=karte&sport=tennis', '#main&q=x']) assert.equal(isAnchor(hash), false, hash);
});

test('filters: sport (any of), club, words, time range from today', () => {
  const all = applyFilters(events, every({}), ctx);
  assert.ok(all.every((e) => eventDays(e)[1] >= '2026-10-14'), '"Alle" starts today');
  assert.ok(!titles(all).includes('Saisonauftakt mit Grillen'));
  assert.deepEqual(new Set(applyFilters(events, every({ sport: ['fussball', 'radsport'] }), ctx).flatMap((e) => e.sports)), new Set(['fussball', 'radsport']));
  assert.ok(applyFilters(events, every({ verein: 'bsv-roleber' }), ctx).every((e) => e.club === 'bsv-roleber'));
  assert.deepEqual(titles(applyFilters(events, every({ q: 'fussballcamp' }), ctx)), ['Herbst: Fußballcamp'], 'ß folds to ss');
  assert.deepEqual(titles(applyFilters(events, every({ q: 'handballcamp' }), ctx)), []);
  assert.deepEqual(titles(applyFilters(events, every({ q: 'herbst FUSSBALL' }), ctx)), ['Herbst: Fußballcamp'], 'folded, every word');
  assert.deepEqual(titles(applyFilters(events, every({ q: 'Gamecocks' }), ctx)), ['Gamecocks Probetraining für Einsteiger*innen'], 'club names are searchable');
  assert.deepEqual(titles(applyFilters(events, every({ zeit: 'heute' }), ctx)), []);
  const week = applyFilters(events, every({ zeit: 'woche' }), ctx);
  assert.ok(week.every((e) => eventDays(e)[0] <= '2026-10-18') && week.length > 0);
  const month = applyFilters(events, every({ zeit: 'monat' }), ctx);
  assert.ok(month.some((e) => e.title === 'Critical Mass Bonn') && !month.some((e) => e.title === 'Jahreshauptversammlung'));
  assert.equal(applyFilters(events, every({}), ctx, { skipTime: true }).length, events.length);
});

test('the kind filter: any of the chosen kinds, counted like the sports', () => {
  for (const kind of ['spiel', 'training', 'veranstaltung']) {
    const shown = applyFilters(events, every({ art: [kind] }), ctx);
    assert.ok(shown.length > 0 && shown.every((e) => e.kind === kind), kind);
    assert.equal(kindCounts(events, every({}), ctx).get(kind), shown.length, `${kind}: the chip counts what it shows`);
    assert.equal(kindCounts(events, every({ art: [kind] }), ctx).get(kind), shown.length, `${kind}: the kind itself does not narrow its count`);
  }
  assert.deepEqual(kindCounts(events, every({ art: ['spiel'] }), ctx), kindCounts(events, every({}), ctx), 'the other kinds keep their counts while one is selected');
  assert.deepEqual(titles(applyFilters(events, every({ art: ['training'], sport: ['leichtathletik'] }), ctx)), ['Lauftreff im Rheinauenpark']);
  const both = applyFilters(events, every({ art: ['spiel', 'training'] }), ctx);
  assert.ok(both.some((e) => e.kind === 'spiel') && both.some((e) => e.kind === 'training') && both.every((e) => e.kind !== 'veranstaltung'));
  assert.deepEqual([...kindCounts(events, every({ sport: ['fussball'] }), ctx)].sort(), [['spiel', 4], ['veranstaltung', 3]], 'other filters narrow the counts');
  assert.ok(kindCounts(events, every({}), ctx, { skipTime: true }).get('training') > kindCounts(events, every({}), ctx).get('training'), 'past trainings count without the time range');
  const rugby = chipCounts(events, every({ art: ['training'] }), ctx);
  assert.equal(rugby.get('rugby'), applyFilters(events, every({ art: ['training'], sport: ['rugby'] }), ctx).length, 'sport chips honour the kind');
});

test('home/away: only games, home includes the unknown, away only the recognised', () => {
  const games = (o) => applyFilters(events, every({ art: ['spiel'], ...o }), ctx);
  const away = games({ ort: 'auswaerts' });
  assert.deepEqual(titles(away), ['Kreisliga A: SV Rheinbach – BSV Roleber (auswärts)']);
  assert.ok(away.every((e) => e.home === false));
  const home = games({ ort: 'heim' });
  assert.equal(home.length + away.length, games({}).length, 'heim and auswärts split the games');
  const unknown = { ...events.find((e) => e.kind === 'spiel'), id: 'ffffffffffffffff', home: null };
  assert.equal(applyFilters([unknown], every({ ort: 'heim' }), ctx).length, 1, 'an unknown game counts as home');
  assert.equal(applyFilters([unknown], every({ ort: 'auswaerts' }), ctx).length, 0);
  const training = applyFilters(events, every({ art: ['training'] }), ctx).length;
  assert.ok(training > 0);
  for (const ort of ['heim', 'auswaerts']) assert.equal(applyFilters(events, every({ art: ['training'], ort }), ctx).length, training, `${ort} leaves trainings alone`);
  assert.deepEqual(applyFilters(events, state({}), ctx), applyFilters(events, every({ art: ['spiel'], ort: 'heim', alter: 'erwachsene', zeit: 'woche' }), ctx), 'the default view: this week\'s home games, without the youth teams');
  assert.equal(kindCounts(events, every({ ort: 'auswaerts' }), ctx).get('spiel'), away.length, 'the games chip counts the chosen side');
});

test('a multi-day event stays visible on its later days', () => {
  const camp = { ...ctx, today: '2026-10-28' };
  assert.ok(titles(applyFilters(events, every({ zeit: 'heute' }), camp)).includes('Herbst: Fußballcamp'));
});

test('chip counts apply every filter except the sport itself', () => {
  const counts = chipCounts(events, every({ sport: ['rugby'], verein: 'rc-bonn-rhein-sieg' }), ctx);
  assert.deepEqual([...counts.keys()], ['rugby']);
  const open = chipCounts(events, every({ sport: ['rugby'] }), ctx);
  assert.ok(open.get('fussball') > 0, 'other sports keep their counts while one is selected');
  const total = applyFilters(events, every({}), ctx).length;
  assert.ok([...open.values()].reduce((a, b) => a + b, 0) >= total);
});

test('dates: Berlin today does not depend on the machine zone', () => {
  const at = new Date('2026-10-13T22:30:00Z');
  const probe = `import('${new URL('../site/dates.js', import.meta.url).href}').then(m => console.log(m.berlinToday(new Date('${at.toISOString()}')), m.formatCheckedAt('2026-10-13T22:05:00Z', new Date('${at.toISOString()}'))))`;
  for (const tz of ['America/New_York', 'Pacific/Auckland', 'UTC']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { env: { ...process.env, TZ: tz } }).toString().trim();
    assert.equal(out, '2026-10-14 heute, 00:05 Uhr', tz);
  }
  assert.equal(berlinToday(at), '2026-10-14');
});

test('dates: ranges, days and German formatting from string parts', () => {
  assert.deepEqual(rangeFor('woche', '2026-10-14'), ['2026-10-14', '2026-10-18']);
  assert.deepEqual(rangeFor('woche', '2026-10-18'), ['2026-10-18', '2026-10-18']);
  assert.deepEqual(rangeFor('monat', '2026-02-10'), ['2026-02-10', '2026-02-28']);
  assert.deepEqual(rangeFor('alle', '2026-10-14'), ['2026-10-14', null]);
  assert.equal(weekdayIndex('2026-10-19'), 0);
  assert.equal(addMonths('2026-12', 1), '2027-01');
  assert.equal(lastDayOfMonth('2028-02'), '2028-02-29');
  assert.equal(formatMonth('2026-10'), 'Oktober 2026');
  assert.equal(formatShortDate('2026-10-20', 2026), 'Di., 20. Okt.');
  assert.equal(formatShortDate('2027-01-01', 2026), 'Fr., 1. Jan. 2027');
  assert.equal(formatLongDate('2026-10-25'), 'Sonntag, 25. Oktober 2026');
  const camp = events.find((e) => e.title === 'Herbst: Fußballcamp');
  assert.deepEqual(eventDays(camp), ['2026-10-26', '2026-10-29']);
  assert.equal(formatTime(camp), '08:00');
  assert.equal(formatSpan(camp, 2026), 'bis Do., 29. Okt., 16:00');
  const party = events.find((e) => e.title === 'Saisonabschlussfeier');
  assert.deepEqual([formatTime(party), formatSpan(party, 2026)], ['ganztägig', '']);
  const lager = events.find((e) => e.title === 'Trainingslager Jugend');
  assert.equal(formatSpan(lager, 2026), 'bis So., 29. Nov.');
  assert.equal(formatTime(events.find((e) => e.title === 'Critical Mass Bonn')), '18:00');
  assert.ok(overlaps(camp, '2026-10-29', '2026-10-29') && !overlaps(camp, '2026-10-30', null));
  assert.deepEqual(eventDays({ allDay: false, start: '2026-10-20T20:00:00+02:00', end: '2026-10-21T00:00:00+02:00' }), ['2026-10-20', '2026-10-20'], 'midnight end closes the day before');
  assert.equal(formatCheckedAt('2026-10-12T04:23:00Z', new Date('2026-10-14T10:00:00Z')), '12. Okt., 06:23 Uhr');
  assert.equal(formatCheckedAt('2026-10-13T16:05:00Z', new Date('2026-10-14T10:00:00Z')), 'gestern, 18:05 Uhr');
});

test('table helpers: sorting, place text without the club, relative days', () => {
  const byTitle = sortEvents(events.slice(0, 6), { key: 'titel', dir: 1 }, ctx);
  assert.deepEqual(titles(byTitle), [...titles(events.slice(0, 6))].sort((a, b) => a.localeCompare(b, 'de')));
  const desc = sortEvents(events, { key: 'datum', dir: -1 }, ctx);
  assert.equal(desc[0], events[events.length - 1]);
  const byClub = sortEvents(events, { key: 'verein', dir: 1 }, ctx);
  assert.equal(byClub[byClub.length - 1].club, null, 'events without club last');
  assert.equal(placeText({ club: 'rc-bonn-rhein-sieg', location: 'Rugby Club Bonn-Rhein-Sieg e.V., Martin-Luther-King-Straße 22, 53175 Bonn' }, ctx), 'Martin-Luther-King-Straße 22, 53175 Bonn');
  assert.equal(placeText({ club: null, location: 'Kaiserplatz, Bonn' }, ctx), 'Kaiserplatz, Bonn');
  assert.deepEqual([relativeDay('2026-10-14', '2026-10-14'), relativeDay('2026-10-15', '2026-10-14'), relativeDay('2026-10-16', '2026-10-14')], ['Heute', 'Morgen', null]);
  assert.equal(fold('Übungs-Straße'), 'ubungs-strasse');
});


test('subscription: the club feed, else one sport, else everything; exact only without narrowing filters', async () => {
  const { subscription } = await import('../site/state.js');
  assert.deepEqual(subscription(every({}), ctx), { file: 'alle.ics', title: 'Alle Termine aller Vereine', exact: true });
  assert.equal(subscription(every({ sport: ['rugby'] }), ctx).file, 'sport-rugby.ics');
  assert.equal(subscription(every({ sport: ['rugby'], zeit: 'woche' }), ctx).exact, false, 'a time range narrows the page only');
  assert.equal(subscription(every({ sport: ['rugby'], zeit: 'woche', ansicht: 'kalender' }), ctx).exact, true, 'the calendar ignores the range');
  assert.equal(subscription(every({ sport: ['rugby', 'tennis'] }), ctx), null);
  const club = subscription(every({ verein: 'bsv-roleber', sport: ['fussball'] }), ctx);
  assert.deepEqual([club.file, club.exact], ['verein-bsv-roleber.ics', false]);
  assert.equal(subscription(every({ q: 'camp' }), ctx).exact, false);
  assert.equal(subscription(every({ art: ['spiel'] }), ctx).exact, false, 'the feeds carry every kind');
  assert.equal(subscription(every({ sport: ['rugby'], art: ['training'] }), ctx).exact, false);
  assert.equal(subscription(every({ ort: 'heim' }), ctx).exact, false, 'the feeds carry away games too');
  assert.equal(subscription(state({}), ctx).exact, false, 'so the default view is narrower than its feed');
});

test('club directory state from the source status', async () => {
  const { calendarState } = await import('../site/clubs.js');
  const club = { id: 'x', sources: [{ id: 'a' }, { id: 'b' }] };
  const st = (a, b) => ({ 'x/a': a, 'x/b': b });
  assert.equal(calendarState({ id: 'x', sources: [] }, {}, 2026).kind, 'none');
  assert.equal(calendarState(club, st({ state: 'disabled', since: '2026-10-01', count: 0 }, { state: 'disabled', since: '2026-10-01', count: 0 }), 2026).kind, 'disabled');
  assert.equal(calendarState(club, st({ state: 'ok', since: '2026-10-01', count: 3 }, { state: 'disabled', since: '2026-10-01', count: 0 }), 2026).kind, 'ok');
  assert.equal(calendarState(club, st({ state: 'ok', since: '2026-10-01', count: 3 }, { state: 'error', since: '2026-10-10', count: 2 }), 2026).kind, 'partial');
  const down = calendarState(club, st({ state: 'error', since: '2026-10-12', count: 3 }, { state: 'blocked', since: '2026-10-10', count: 0 }), 2026);
  assert.deepEqual(down, { kind: 'error', text: 'Abruf scheitert seit Sa., 10. Okt.' });
});
