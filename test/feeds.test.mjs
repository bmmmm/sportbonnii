// The subscription feeds as a set: one naming scheme and one membership test
// (site/state.js) for the pipeline that writes the files and the page that
// links them, so a link never delivers something else than the view it sits
// under — and never a file that is not there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyFilters, defaultState, subscription, feedFile, feedState, feedEvents, feedOffered, feedVariants, feedName, feedTitle, FEED_AGES, FEED_CUTS } from '../site/state.js';
import ICAL from 'ical.js';
import { serializeFeed, escapeText, PRODID } from '../site/ics.js';
import { AGE_IDS } from '../site/kinds.js';
import { SLUG } from '../pipeline/registry.mjs';
import { FEED_OPTS } from './helpers/feed-opts.mjs';

const json = (n) => JSON.parse(readFileSync(new URL(`./fixtures/site-data/${n}`, import.meta.url), 'utf8'));
const { events } = json('events.json');
const sports = json('sports.json').sports;
const clubs = json('clubs.json').clubs;
const ctx = { today: '2026-10-14', clubsById: new Map(clubs.map((c) => [c.id, c])), sportsById: new Map(sports.map((s) => [s.id, s])) };
const variants = feedVariants(sports.map((s) => s.id), clubs.map((c) => c.id));
const byFile = new Map(variants.map((v) => [feedFile(v), v]));

test('feedFile: the plain feeds keep their names, a variant adds its age and its cut', () => {
  const name = (scope, id, age, cut) => feedFile({ scope, id, age, cut });
  assert.equal(name('alle', '', 'alle', ''), 'alle.ics');
  assert.equal(name('sport', 'rugby', 'alle', ''), 'sport-rugby.ics');
  assert.equal(name('verein', 'bsv-roleber', 'alle', ''), 'verein-bsv-roleber.ics');
  assert.equal(name('alle', '', 'erwachsene', 'heimspiele'), 'alle_ohne-jugend_heimspiele.ics');
  assert.equal(name('alle', '', 'jugend', ''), 'alle_jugend.ics');
  assert.equal(name('sport', 'handball', 'u17', 'spiele'), 'sport-handball_jugend-u17_spiele.ics');
  assert.equal(name('verein', 'bsv-roleber', 'alle', 'ohne-auswaerts'), 'verein-bsv-roleber_ohne-auswaerts.ics');
  assert.equal(name('alle', '', 'nachwuchs', ''), 'alle_jugend-nachwuchs.ics');
});

test('feedVariants: every scope × age × cut once, no two under one name, no name an id could collide with', () => {
  const scopes = 1 + sports.length + clubs.length;
  assert.deepEqual([FEED_AGES.length, FEED_CUTS.length], [3 + AGE_IDS.length, 4]);
  assert.equal(variants.length, scopes * FEED_AGES.length * FEED_CUTS.length);
  const files = variants.map(feedFile);
  assert.equal(new Set(files).size, files.length);
  assert.deepEqual(files.slice(0, scopes), ['alle.ics', ...sports.map((s) => `sport-${s.id}.ics`), ...clubs.map((c) => `verein-${c.id}.ics`)], 'the plain feeds come first');
  assert.ok(files.every((f) => /^[a-z0-9_-]+\.ics$/.test(f)), 'plain ASCII, safe in a webcal address');
  assert.ok(!SLUG.test('a_b'), 'an id holds no "_", so a club called "…-jugend" cannot take a variant\'s name');
  assert.ok(files.slice(scopes).every((f) => f.includes('_')));
});

test('a feed holds exactly what the page shows for its state — past dates of the window included', () => {
  for (const v of variants) {
    const shown = applyFilters(events, feedState(v), ctx, { skipTime: true });
    assert.deepEqual(feedEvents(events, v).map((e) => e.id), shown.map((e) => e.id), feedFile(v));
  }
  const upcoming = applyFilters(events, { ...defaultState(), zeit: 'alle' }, ctx);
  const feed = feedEvents(events, { scope: 'alle', id: '', age: 'erwachsene', cut: 'heimspiele' });
  assert.ok(upcoming.length > 0 && upcoming.every((e) => feed.includes(e)), 'the default view\'s feed holds every date the view can show');
  assert.ok(feed.every((e) => e.kind === 'spiel' && e.home !== false && !e.age));
  assert.ok(feedEvents(events, { scope: 'alle', id: '', age: 'jugend', cut: '' }).every((e) => e.age));
  assert.ok(feedEvents(events, { scope: 'alle', id: '', age: 'u17', cut: '' }).every((e) => e.age.includes('u17')));
  assert.equal(feedEvents(events, { scope: 'alle', id: '', age: 'alle', cut: '' }).length, events.length, 'alle.ics keeps every date, youth included');
});

test('the state of a view leads back to its variant: page and pipeline name the same file', () => {
  for (const v of variants) {
    const sub = subscription(feedState(v), ctx);
    assert.deepEqual([sub.file, sub.exact], [feedFile(v), true], feedFile(v));
  }
});

test('empty → not offered: every variant is published, the page offers one only while it holds a date and falls back to one that does', () => {
  const published = new Set(variants.filter((v) => feedOffered(events, v)).map(feedFile));
  for (const v of variants) assert.equal(feedOffered(events, v), feedEvents(events, v).length > 0 || (v.age === 'alle' && !v.cut), feedFile(v));
  assert.ok(published.has('alle_ohne-jugend_heimspiele.ics') && published.has('alle_jugend.ics') && published.has('alle_jugend-u17.ics') && published.has('sport-rugby_jugend.ics'));
  assert.ok(!published.has('alle_jugend-u7.ics') && !published.has('sport-tennis_jugend.ics'));
  for (const s of sports) assert.ok(published.has(`sport-${s.id}.ics`), 'a plain feed is there with or without dates');
  for (const v of variants) {
    for (const extra of [{}, { q: 'training' }, { art: ['training'] }, { ort: 'auswaerts' }, { klasse: ['u17', 'u13'], alter: 'jugend' }]) {
      const sub = subscription({ ...feedState(v), ...extra }, ctx, events);
      assert.ok(published.has(sub.file), `${feedFile(v)} + ${JSON.stringify(extra)} → ${sub.file}`);
      const feed = feedEvents(events, byFile.get(sub.file));
      const view = applyFilters(events, { ...feedState(v), ...extra }, ctx, { skipTime: true });
      // Exact means the very dates of the view; a feed that holds more names what it does not follow.
      const wanted = sub.file === feedFile(v) && !Object.keys(extra).length;
      assert.equal(sub.exact, wanted || (view.length > 0 && feed.length === view.length && view.every((e) => feed.includes(e))), `${feedFile(v)} + ${JSON.stringify(extra)}`);
      assert.equal(sub.exact, sub.pageOnly.length === 0);
    }
  }
});

test('a broader feed is a superset of the view', () => {
  const states = [{ q: 'jugend', alter: 'alle' }, { sport: ['rugby', 'fussball'] }, { art: ['training'] }, { art: ['spiel'], ort: 'auswaerts' }, { art: ['spiel', 'training'] }, { alter: 'jugend', klasse: ['u19', 'u13'] }, { alter: 'jugend', klasse: ['u7'] }, { verein: 'bsv-roleber', sport: ['fussball'] }];
  for (const patch of states) {
    for (const base of [defaultState(), { ...defaultState(), art: [], ort: 'alle', zeit: 'alle' }]) {
      const st = { ...base, ...patch };
      const sub = subscription(st, ctx, events);
      const feed = new Set(feedEvents(events, byFile.get(sub.file)).map((e) => e.id));
      const view = applyFilters(events, st, ctx, { skipTime: true });
      assert.ok(view.every((e) => feed.has(e.id)), `${JSON.stringify(patch)} ⊂ ${sub.file}`);
    }
  }
});

test('a broader feed that holds exactly the view is exact: no hint claims it holds more', () => {
  const wide = { ...defaultState(), art: [], ort: 'alle', alter: 'alle', zeit: 'alle' };
  // Every kind chosen one by one is every kind.
  const all = subscription({ ...wide, art: ['spiel', 'training', 'veranstaltung'] }, ctx, events);
  assert.deepEqual([all.file, all.exact, all.pageOnly], ['alle.ics', true, []]);
  assert.deepEqual(subscription({ ...wide, art: ['spiel', 'training', 'veranstaltung'] }, ctx).pageOnly, ['Art'], 'without the dates nothing can be compared');
  // A class of which the kind left out has no date.
  const kinds = (age) => new Set(feedEvents(events, { scope: 'alle', id: '', age, cut: '' }).map((e) => e.kind));
  const age = AGE_IDS.find((id) => kinds(id).size === 1);
  assert.ok(age, 'the snapshot holds a class with dates of one kind only');
  const other = ['spiel', 'training', 'veranstaltung'].filter((k) => !kinds(age).has(k));
  const one = subscription({ ...wide, alter: 'jugend', klasse: [age], art: [[...kinds(age)][0], other[0]] }, ctx, events);
  assert.deepEqual([one.file, one.exact], [`alle_jugend-${age}.ics`, true]);
  // A search that finds everything the feed holds; one that does not.
  assert.equal(subscription({ ...wide, sport: ['rugby'], q: 'rugby' }, ctx, events).exact, true);
  const narrow = subscription({ ...wide, q: 'training' }, ctx, events);
  assert.deepEqual([narrow.exact, narrow.pageOnly], [false, ['Suche']]);
  const some = subscription({ ...wide, art: ['training'] }, ctx, events);
  assert.deepEqual([some.file, some.exact, some.pageOnly], ['alle.ics', false, ['Art']]);
});

test('names: the plain feeds keep theirs, a variant says its cut and its age', () => {
  const v = (scope, id, age, cut) => ({ scope, id, age, cut });
  assert.equal(feedName(v('alle', '', 'alle', ''), ctx), FEED_OPTS.name);
  assert.equal(feedName(v('sport', 'rugby', 'alle', ''), ctx), 'Sport in Bonn – Rugby');
  assert.equal(feedName(v('verein', 'bsv-roleber', 'alle', ''), ctx), 'BSV Roleber – Termine');
  assert.equal(feedName(v('alle', '', 'erwachsene', 'heimspiele'), ctx), 'Sport in Bonn – alle Termine, Heimspiele, ohne Jugend');
  assert.equal(feedName(v('sport', 'rugby', 'u17', 'spiele'), ctx), 'Sport in Bonn – Rugby, Spiele & Wettkämpfe, B-Jugend');
  assert.equal(feedName(v('verein', 'bsv-roleber', 'jugend', ''), ctx), 'BSV Roleber – Termine, Jugend');
  assert.equal(feedTitle(v('alle', '', 'erwachsene', 'heimspiele'), ctx), 'Heimspiele aller Vereine – ohne Jugend');
  assert.equal(feedTitle(v('verein', 'bsv-roleber', 'alle', 'ohne-auswaerts'), ctx), 'Termine ohne Auswärtsspiele von BSV Roleber');
  assert.equal(feedTitle(v('sport', 'rugby', 'nachwuchs', ''), ctx), 'Rugby: Termine – nur Jugend ohne Klasse');
});

test('an event has one UID and one body in every variant; no variant carries a run timestamp', () => {
  const body = (text) => new Map(text.split('BEGIN:VEVENT').slice(1).map((b) => [/UID:(\S+)/.exec(b)[1], b.split('END:VEVENT')[0]]));
  const all = body(serializeFeed(events, FEED_OPTS));
  for (const v of variants) {
    const text = serializeFeed(feedEvents(events, v), { ...FEED_OPTS, name: feedName(v, ctx) });
    for (const [uid, b] of body(text)) assert.equal(b, all.get(uid), `${feedFile(v)} ${uid}`);
    assert.deepEqual([...new Set(text.match(/DTSTAMP:\S+/g) ?? [])].filter((x) => x !== `DTSTAMP:${FEED_OPTS.windowFrom.replace(/-/g, '')}T000000Z`), [], feedFile(v));
  }
});

test('an empty feed is a calendar like a full one: every variant without a date parses, with the header of its full form', () => {
  const header = (text) => text.slice(0, text.search(/BEGIN:V(?:EVENT|TIMEZONE)\r\n/));
  const octets = (line) => new TextEncoder().encode(line).length;
  // A date that every variant's full form can carry: the header must not depend on which dates follow it.
  const some = events.slice(0, 3);
  const zones = new Set();
  for (const v of variants) {
    const file = feedFile(v);
    const opts = { ...FEED_OPTS, name: feedName(v, ctx) };
    const empty = serializeFeed([], opts);
    const full = serializeFeed(some, opts);
    assert.equal(header(empty), header(full), `${file}: the same calendar properties with and without dates`);
    assert.ok(empty.startsWith(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:${PRODID}\r\nCALSCALE:GREGORIAN\r\n`) && empty.endsWith('END:VCALENDAR\r\n'), file);
    assert.ok(!/(?<!\r)\n|\r(?!\n)/.test(empty), `${file}: CRLF line ends only`);
    const lines = empty.split('\r\n');
    assert.equal(lines.pop(), '', file);
    assert.ok(lines.every((line) => line !== '' && octets(line) <= 75), `${file}: no line over 75 octets, none empty`);
    // ical.js reads it without complaint: no date, the name the full form has, and a body that is a component
    // (RFC 5545 §3.6: properties alone are no iCalendar object).
    const cal = new ICAL.Component(ICAL.parse(empty));
    assert.equal(cal.name, 'vcalendar');
    assert.equal(cal.getAllSubcomponents('vevent').length, 0, file);
    assert.ok(cal.getAllSubcomponents().length >= 1, `${file}: at least one component`);
    assert.deepEqual(['version', 'prodid', 'calscale', 'method'].map((k) => cal.getFirstPropertyValue(k)), ['2.0', PRODID, 'GREGORIAN', 'PUBLISH'], file);
    // (ical.js hands an X- property back as written, escapes included.)
    assert.equal(cal.getFirstPropertyValue('x-wr-calname'), escapeText(feedName(v, ctx)), file);
    assert.equal(cal.getFirstPropertyValue('x-wr-calname'), new ICAL.Component(ICAL.parse(full)).getFirstPropertyValue('x-wr-calname'), file);
    zones.add(empty.slice(header(empty).length));
  }
  // The body is the same in every empty feed: the zone the header names, readable as one.
  assert.equal(zones.size, 1);
  const cal = new ICAL.Component(ICAL.parse(serializeFeed([], FEED_OPTS)));
  const zone = new ICAL.Timezone(cal.getFirstSubcomponent('vtimezone'));
  assert.equal(zone.tzid, cal.getFirstPropertyValue('x-wr-timezone'));
  const offset = (iso) => zone.utcOffset(ICAL.Time.fromString(iso)) / 3600;
  assert.deepEqual([offset('2026-07-01T12:00:00'), offset('2026-12-01T12:00:00'), offset('2027-03-28T03:30:00'), offset('2027-10-31T03:30:00')], [2, 1, 2, 1]);
  // A feed with dates is untouched: no zone, the bytes it had.
  assert.ok(!serializeFeed(some, FEED_OPTS).includes('VTIMEZONE'));
});
