// Page logic without a browser: the hash codec, filters, chip counts, date
// helpers, and table sorting — on the committed site-data snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parseHash, formatHash, applyFilters, chipCounts, kindCounts, ageCounts, defaultState, fold, clipQuery, isAnchor, alsoInBonn, ALSO_MAX } from '../site/state.js';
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
  assert.deepEqual([defaultState().art, defaultState().ort, defaultState().zeit], [['spiel'], 'heim', 'woche'], 'the page opens on the home games of the next seven days');
  assert.equal(formatHash(every({})), '#art=alle&ort=alle&alter=alle&zeit=alle', 'no kind filter, every age and no range are spelled out');
  assert.deepEqual(parseHash('#art=alle&ort=auswaerts', known), state({ art: [], ort: 'auswaerts' }));
  assert.deepEqual(parseHash(formatHash(every({})), known), every({}));
});

test('the default range is seven days: "alle" is spelled out, a link without a range gets the seven days', () => {
  assert.equal(formatHash(state({ zeit: 'alle' })), '#zeit=alle');
  assert.equal(formatHash(state({ zeit: 'woche' })), '', 'the default range leaves no hash');
  assert.equal(parseHash('#zeit=alle', known).zeit, 'alle');
  assert.equal(formatHash(state({ zeit: 'naechster-monat' })), '#zeit=naechster-monat');
  assert.equal(parseHash('#zeit=naechster-monat', known).zeit, 'naechster-monat');
  assert.equal(parseHash('#sport=rugby', known).zeit, 'woche', 'old links open on the seven days too (accepted)');
  const view = applyFilters(events, state({}), ctx);
  assert.deepEqual(titles(view).sort(), ['Heimspiel gegen RK Heusenstamm', 'Kreisliga A: BSV Roleber – SV Beuel 06', 'Kreisliga B: BSV Roleber II – TuS Pützchen'], 'the default view: the home games of the next seven days, the youth teams\' not among them');
  assert.ok(view.every((e) => eventDays(e)[0] <= '2026-10-20'));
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
  // Half an emoji from outside (an input cut by code units): dropped, so the address can always be written.
  const half = clipQuery(`Basket${'🏀'.slice(0, 1)}ball ${'🏀'.slice(1)}🏀`);
  assert.equal(half, 'Basketball 🏀');
  assert.equal(parseHash(formatHash({ ...defaultState(), q: clipQuery(`x${'🏀'.slice(0, 1)}`) })).q, 'x');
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
  assert.ok(week.every((e) => eventDays(e)[0] <= '2026-10-20') && week.length > 0);
  const month = applyFilters(events, every({ zeit: 'monat' }), ctx);
  assert.ok(month.some((e) => e.title === 'Critical Mass Bonn') && !month.some((e) => e.title === 'Jahreshauptversammlung'));
  const next = applyFilters(events, every({ zeit: 'naechster-monat' }), ctx);
  assert.ok(next.length > 0 && next.every((e) => overlaps(e, '2026-11-01', '2026-11-30')), 'next month: the dates touching November');
  assert.ok(next.some((e) => e.title === 'Jahreshauptversammlung') && !next.some((e) => eventDays(e)[1] < '2026-11-01'), 'none of what ends in October');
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
  assert.deepEqual(applyFilters(events, state({}), ctx), applyFilters(events, every({ art: ['spiel'], ort: 'heim', alter: 'erwachsene', zeit: 'woche' }), ctx), 'the default view: the next seven days\' home games, without the youth teams');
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
  assert.deepEqual(rangeFor('woche', '2026-10-14'), ['2026-10-14', '2026-10-20'], '„7 Tage“: today and six more');
  assert.deepEqual(rangeFor('woche', '2026-10-18'), ['2026-10-18', '2026-10-24'], 'a Sunday is not a week\'s last day: seven days still');
  assert.deepEqual(rangeFor('woche', '2026-12-28'), ['2026-12-28', '2027-01-03'], 'across the year');
  assert.deepEqual(rangeFor('monat', '2026-02-10'), ['2026-02-10', '2026-02-28']);
  assert.deepEqual(rangeFor('alle', '2026-10-14'), ['2026-10-14', null]);
  assert.deepEqual(rangeFor('monat', '2026-11-30'), ['2026-11-30', '2026-11-30'], 'on a month\'s last day „Dieser Monat“ is today alone');
  assert.deepEqual(rangeFor('naechster-monat', '2026-11-30'), ['2026-12-01', '2026-12-31'], '„Nächster Monat“ is the whole next month');
  assert.deepEqual(rangeFor('naechster-monat', '2026-12-15'), ['2027-01-01', '2027-01-31'], 'across the year');
  assert.deepEqual(rangeFor('naechster-monat', '2027-01-31'), ['2027-02-01', '2027-02-28']);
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
  const toMidnight = { allDay: false, start: '2026-12-05T10:00:00+01:00', end: '2026-12-08T00:00:00+01:00' };
  assert.deepEqual([eventDays(toMidnight)[1], formatSpan(toMidnight, 2026)], ['2026-12-07', 'bis Mo., 7. Dez.'], 'and is no hour of that day: „…, 00:00" ended the date a day early');
  assert.equal(formatSpan({ allDay: false, start: '2026-12-05T20:00:00+01:00', end: '2026-12-06T02:00:00+01:00' }, 2026), 'bis So., 6. Dez., 02:00');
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


test('subscription: the feed of exactly the view where one is published, else the nearest broader one — and it says in what', async () => {
  const { subscription } = await import('../site/state.js');
  const sub = (o) => subscription(o, ctx, events);
  assert.deepEqual(sub(every({})), { file: 'alle.ics', title: 'Alle Termine aller Vereine', exact: true, pageOnly: [], rolling: false });
  assert.deepEqual(sub(state({})), { file: 'alle_ohne-jugend_heimspiele.ics', title: 'Heimspiele aller Vereine – ohne Jugend', exact: true, pageOnly: [], rolling: true }, 'the default view has its feed; the week is the page\'s');
  assert.equal(sub(state({ ansicht: 'kalender' })).rolling, false, 'the calendar brings its own range');
  assert.deepEqual([sub(every({ sport: ['rugby'] })).file, sub(every({ sport: ['rugby'] })).title], ['sport-rugby.ics', 'Alle Rugby-Termine']);
  assert.deepEqual([sub(every({ verein: 'bsv-roleber' })).file, sub(every({ verein: 'bsv-roleber' })).title], ['verein-bsv-roleber.ics', 'Alle Termine von BSV Roleber']);
  // kinds and sides: games, home games, everything but the away games
  assert.deepEqual([sub(every({ art: ['spiel'] })).file, sub(every({ art: ['spiel'] })).exact], ['alle_spiele.ics', true]);
  assert.deepEqual([sub(every({ art: ['spiel'], ort: 'heim' })).file, sub(every({ ort: 'heim' })).file], ['alle_heimspiele.ics', 'alle_ohne-auswaerts.ics']);
  assert.deepEqual(sub(every({ sport: ['rugby'], alter: 'jugend', art: ['spiel'], ort: 'heim' })).title, 'Rugby: Heimspiele – nur Jugend');
  // ages: none, youth, one class
  assert.deepEqual([sub(every({ alter: 'erwachsene' })).file, sub(every({ alter: 'jugend' })).file, sub(every({ alter: 'jugend', klasse: ['u17'] })).file], ['alle_ohne-jugend.ics', 'alle_jugend.ics', 'alle_jugend-u17.ics']);
  assert.equal(sub(every({ alter: 'jugend', klasse: ['u17'] })).title, 'Termine aller Vereine – nur B-Jugend');
  // outside the set: the broader feed, with the filters it does not follow
  const broader = (o) => { const r = sub(every(o)); return [r.file, r.exact, r.pageOnly.join()]; };
  assert.deepEqual(broader({ q: 'camp' }), ['alle.ics', false, 'Suche']);
  assert.deepEqual(broader({ sport: ['rugby', 'tennis'] }), ['alle.ics', false, 'Sportart'], 'two sports have no feed of their own');
  assert.deepEqual(subscription(every({ verein: 'bsv-roleber', sport: ['fussball'] }), ctx).pageOnly, ['Sportart'], 'a club with a sport has no feed of its own');
  assert.deepEqual(broader({ verein: 'bsv-roleber', sport: ['fussball'] }), ['verein-bsv-roleber.ics', true, ''], '… but every date of this club is football: its feed is the view, and no hint says it holds more');
  assert.deepEqual(broader({ verein: 'bsv-roleber', sport: ['fussball', 'rugby'], q: 'kreisliga' }), ['verein-bsv-roleber.ics', false, 'Suche'], 'the sport takes no date from this club\'s feed, the search does');
  assert.deepEqual(broader({ sport: ['rugby'], art: ['training'] }), ['sport-rugby.ics', false, 'Art']);
  assert.deepEqual(broader({ art: ['spiel', 'training'], ort: 'heim' }), ['alle_ohne-auswaerts.ics', false, 'Art']);
  assert.deepEqual(broader({ art: ['spiel'], ort: 'auswaerts' }), ['alle_spiele.ics', false, 'Spielort']);
  assert.deepEqual(broader({ ort: 'auswaerts' }), ['alle.ics', false, 'Spielort']);
  assert.deepEqual(broader({ art: ['training'], ort: 'auswaerts' }), ['alle.ics', false, 'Art'], 'the side only ever touches games');
  assert.deepEqual(broader({ alter: 'jugend', klasse: ['u17', 'u13'] }), ['alle_jugend.ics', false, 'Alter']);
  // no file → not offered: a class without dates falls back to the youth feed, a sport without youth to its plain feed
  assert.deepEqual(broader({ alter: 'jugend', klasse: ['u7'] }), ['alle_jugend.ics', false, 'Alter']);
  assert.deepEqual(broader({ sport: ['tennis'], alter: 'jugend' }), ['sport-tennis.ics', false, 'Alter']);
  assert.deepEqual(broader({ sport: ['tennis'], alter: 'jugend', art: ['spiel'], ort: 'heim' }), ['sport-tennis.ics', false, 'Art,Spielort,Alter']);
  assert.equal(subscription(every({ alter: 'jugend', klasse: ['u7'] }), ctx).file, 'alle_jugend-u7.ics', 'without the events every variant counts as published');
});

test('subscription: the hint names only the filters that take a date out of the offered feed', async () => {
  const { subscription } = await import('../site/state.js');
  const named = (o, evs = events) => { const r = subscription(every(o), ctx, evs); return [r.file, r.exact, r.pageOnly.join()]; };
  // A club with one sport: the sport restricts nothing, the kind does.
  const rugby = { verein: 'rc-bonn-rhein-sieg', sport: ['rugby'], art: ['training'] };
  assert.deepEqual(subscription(every(rugby), ctx).pageOnly, ['Sportart', 'Art'], 'by the state alone both are outside the feed');
  assert.deepEqual(named(rugby), ['verein-rc-bonn-rhein-sieg.ics', false, 'Art'], 'the club plays rugby only: "Sportart" is not named');
  assert.deepEqual(named({ ...rugby, q: 'rugby' }), ['verein-rc-bonn-rhein-sieg.ics', false, 'Art'], 'a search every date of the feed matches is not named either');
  assert.deepEqual(named({ ...rugby, q: 'gibtesnicht' }), ['verein-rc-bonn-rhein-sieg.ics', false, 'Art,Suche'], 'a filter that empties the view is named');
  assert.deepEqual(named({ verein: 'bonn-gamecocks', sport: ['american-football'], art: ['training'] }), ['verein-bonn-gamecocks.ics', true, ''], 'a club with trainings of one sport only: its feed is the view');
  // The same club with a second sport: now the sport removes dates and is named.
  const club = events.filter((e) => e.club === 'rc-bonn-rhein-sieg');
  const other = { ...club.find((e) => e.kind === 'training'), id: 'x'.repeat(64), sports: ['tennis'] };
  assert.deepEqual(named(rugby, [...events, other]), ['verein-rc-bonn-rhein-sieg.ics', false, 'Sportart,Art']);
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

test('„Auch in Bonn“: the next date of each sport the list does not hold, the rarest sports first', () => {
  const also = (o, list) => { const st = state(o); return alsoInBonn(list ?? events, st, ctx, applyFilters(list ?? events, st, ctx)); };
  const opening = also({});
  // The opening view lists football and rugby games; six sports have none in its seven days.
  assert.deepEqual(opening.map((x) => x.sport), ['american-football', 'radsport', 'schwimmen', 'tischtennis', 'volleyball', 'leichtathletik']);
  assert.deepEqual(opening.map((x) => x.count), [1, 1, 1, 1, 1, 2], 'fewest upcoming dates first, then by name');
  assert.equal(opening.find((x) => x.sport === 'leichtathletik').event.title, 'Lauftreff im Rheinauenpark', 'the next date, whatever its kind and week');
  assert.ok(opening.every((x) => x.event.sports.includes(x.sport) && x.event.start.slice(0, 10) >= ctx.today));
  const shown = new Set(applyFilters(events, state({}), ctx).flatMap((e) => e.sports));
  assert.ok(opening.every((x) => !shown.has(x.sport)), 'never a sport the list already holds');
  // Kind, side and range are what hides a sport: with all of them lifted nothing is missing.
  assert.deepEqual(also({ art: [], ort: 'alle', zeit: 'alle' }), []);
  assert.ok(also({ art: ['training'], zeit: 'alle' }).some((x) => x.sport === 'fussball'), 'a league sport without a training is named too');
  // A sport, a club or a search is an errand: no strip.
  assert.deepEqual([also({ sport: ['rugby'] }), also({ verein: 'bsv-roleber' }), also({ q: 'lauf' })], [[], [], []]);
  // The age filter holds: no youth date under „Ohne Jugend“, only youth dates under „Jugend“.
  assert.ok(opening.every((x) => !x.event.age));
  const youth = also({ alter: 'jugend', zeit: 'heute' });
  assert.ok(youth.length > 0 && youth.every((x) => x.event.age), 'under „Jugend“ the strip names youth dates only');
  assert.ok(!also({ alter: 'jugend', klasse: ['u13'], zeit: 'heute' }).some((x) => x.event.status === 'cancelled'), 'the only U12 date is cancelled: not advertised');
  // Cancelled dates, „sonstiges“ and unknown sports are left out; a date of two sports is named once; at most ALSO_MAX.
  const base = events.find((e) => e.title === 'Critical Mass Bonn');
  const made = (id, sportIds, more = {}) => ({ ...base, id, sports: sportIds, ...more });
  const list = [
    made('a1', ['radsport'], { status: 'cancelled', start: '2026-10-20T10:00:00+02:00' }),
    made('a2', ['radsport'], { start: '2026-10-22T10:00:00+02:00' }),
    made('a3', ['sonstiges'], { start: '2026-10-21T10:00:00+02:00' }),
    made('a4', ['quidditch'], { start: '2026-10-21T10:00:00+02:00' }),
    made('a5', ['schwimmen', 'tennis'], { start: '2026-10-23T10:00:00+02:00' }),
    made('a6', ['tennis'], { start: '2026-10-25T10:00:00+02:00' }),
  ];
  const got = alsoInBonn(list, state({}), ctx, []);
  assert.deepEqual(got.map((x) => [x.sport, x.event.id]), [['radsport', 'a2'], ['schwimmen', 'a5'], ['tennis', 'a6']]);
  assert.deepEqual(got.map((x) => x.sports), [['radsport'], ['schwimmen'], ['tennis']], 'a sport with a date of its own stands alone');
  // A running date that began before today is the next one only when nothing starts today or later.
  const season = made('s1', ['tennis'], { allDay: true, start: '2026-10-01', end: '2027-04-01', title: 'Wintersaison' });
  const coming = made('s2', ['tennis'], { start: '2026-10-25T10:00:00+02:00' });
  assert.deepEqual(alsoInBonn([season, coming], state({}), ctx, []).map((x) => [x.event.id, x.count]), [['s2', 2]], 'the date ahead, not the season that began on 1 October');
  assert.deepEqual(alsoInBonn([season], state({}), ctx, []).map((x) => x.event.id), ['s1'], 'the running one when it is all there is');
  // Two sports that share their only date: one entry under both labels, the rarer sport first — neither is dropped.
  const both = made('b1', ['schwimmen', 'radsport'], { start: '2026-10-23T10:00:00+02:00' });
  assert.deepEqual(alsoInBonn([both], state({}), ctx, []).map((x) => [x.sport, x.sports, x.event.id]), [['radsport', ['radsport', 'schwimmen'], 'b1']]);
  assert.deepEqual(alsoInBonn([both, made('b2', ['schwimmen'], { start: '2026-11-02T10:00:00+01:00' })], state({}), ctx, []).map((x) => [x.sports, x.event.id]),
    [[['radsport'], 'b1'], [['schwimmen'], 'b2']], 'with another date of its own the second sport takes that one');
  // A meeting advertises no sport: skipped, and a sport with nothing else is left out.
  const meetings = ['Mitgliederversammlung der Tennisabteilung', 'Vorstandssitzung', 'Trainerbesprechung', 'Treffen des Vorstands'].map((title, i) => made(`m${i}`, ['tennis'], { title, start: `2026-10-2${i}T19:00:00+02:00` }));
  assert.deepEqual(alsoInBonn(meetings, state({}), ctx, []), []);
  assert.deepEqual(alsoInBonn([...meetings, coming], state({}), ctx, []).map((x) => [x.event.id, x.count]), [['s2', 1]], 'the game after the meetings');
  const many = sports.filter((x) => x.id !== 'sonstiges').map((x, i) => made(`m${i}`, [x.id], { start: '2026-10-22T10:00:00+02:00' }));
  assert.ok(many.length > ALSO_MAX);
  assert.equal(alsoInBonn(many, state({}), ctx, []).length, ALSO_MAX);
  // The big sports fall off the end: twelve dates of one sport never push out a sport with one.
  const league = Array.from({ length: 12 }, (_, i) => made(`l${i}`, ['handball'], { start: '2026-10-15T10:00:00+02:00' }));
  const mixed = alsoInBonn([...league, ...many.filter((e) => e.sports[0] !== 'handball')], state({}), ctx, []);
  assert.ok(!mixed.some((x) => x.sport === 'handball'));
});
