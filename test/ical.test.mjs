// iCal adapter on fixtures: the timezone rules (floating, TZID without
// VTIMEZONE, Windows names, UTC, VTIMEZONE), all-day, EXDATE, RECURRENCE-ID,
// the DST end, and the expansion caps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseIcal, fetchEvents, descriptionText, hasMarkup } from '../pipeline/adapters/ical.mjs';
import { windowMs } from '../pipeline/model.mjs';
import { toBerlinIso } from '../pipeline/tz.mjs';

const WINDOW = { from: '2026-09-01', to: '2027-11-01' };
const fixture = (name) => readFileSync(new URL(`./fixtures/ical/${name}`, import.meta.url), 'utf8');
const parse = (name) => parseIcal(fixture(name), windowMs(WINDOW));
const byUid = (events, uid) => events.filter((e) => e.uid === uid);
const at = (e) => toBerlinIso(e.startMs);

test('floating time is Berlin wall clock, with a warning', () => {
  const r = parse('edge-cases.ics');
  const [e] = byUid(r.events, 'floating@test');
  assert.equal(at(e), '2026-10-15T18:30:00+02:00');
  assert.equal(toBerlinIso(e.endMs), '2026-10-15T20:00:00+02:00');
  assert.match(r.warnings.join('\n'), /Europe\/Berlin wall clock \(floating/);
});

test('TZID without VTIMEZONE: +02:00 in summer time, +01:00 in winter time', () => {
  const r = parse('edge-cases.ics');
  assert.equal(at(byUid(r.events, 'tzid-summer@test')[0]), '2026-10-10T15:00:00+02:00');
  assert.equal(at(byUid(r.events, 'tzid-winter@test')[0]), '2026-11-07T15:00:00+01:00');
  // A TZID Intl knows is not a fallback: no warning names it.
  assert.doesNotMatch(r.warnings.join('\n'), /\(.*Europe\/Berlin.*\)/);
});

test('a Windows TZID falls back to Berlin with a warning', () => {
  const r = parse('edge-cases.ics');
  assert.equal(at(byUid(r.events, 'windows@test')[0]), '2026-10-12T19:00:00+02:00');
  assert.match(r.warnings.join('\n'), /W\. Europe Standard Time/);
});

test('UTC times convert to the Berlin offset of their day', () => {
  const [e] = byUid(parse('edge-cases.ics').events, 'utc@test');
  assert.equal(at(e), '2026-10-31T10:00:00+01:00');
  assert.equal(e.status, 'cancelled');
  assert.equal(e.url, 'https://example.org/halloween');
});

test('all-day events keep dates; a missing DTEND stays open for the model', () => {
  const r = parse('edge-cases.ics');
  const [two] = byUid(r.events, 'allday@test');
  assert.deepEqual([two.allDay, two.startDate, two.endDate], [true, '2026-11-21', '2026-11-23']);
  assert.deepEqual(two.tags, ['Jugend', 'Turnier']);
  const [one] = byUid(r.events, 'allday-noend@test');
  assert.equal(one.startDate, '2026-12-05');
});

test('weekly 19:00 series stays 19:00 across the 2026-10-25 DST end; EXDATE and a moved instance', () => {
  const series = byUid(parse('edge-cases.ics').events, 'training@test');
  assert.deepEqual(series.map(at), [
    '2026-10-06T19:00:00+02:00', '2026-10-13T19:00:00+02:00', '2026-10-20T19:00:00+02:00',
    '2026-10-27T19:00:00+01:00', // after the DST end: still 19:00 wall clock
    // 2026-11-03 is an EXDATE
    '2026-11-11T18:00:00+01:00', // the 11-10 instance, moved by RECURRENCE-ID
    '2026-11-17T19:00:00+01:00', '2026-11-24T19:00:00+01:00',
  ]);
  const moved = series.find((e) => e.title.includes('verlegt'));
  assert.equal(moved.recurrenceId, '2026-11-10T18:00:00.000Z', 'identity is the original slot');
  assert.equal(new Set(series.map((e) => e.recurrenceId)).size, series.length);
});

test('VTIMEZONE-defined zone goes through ical.js and agrees', () => {
  const series = parse('vtimezone.ics').events;
  assert.deepEqual(series.map(at), ['2026-10-20T19:00:00+02:00', '2026-10-27T19:00:00+01:00', '2026-11-03T19:00:00+01:00']);
});

test('out-of-window events are dropped, unsafe urls removed, text unescaped', () => {
  const r = parse('edge-cases.ics');
  assert.equal(byUid(r.events, 'old@test').length, 0);
  const [e] = byUid(r.events, 'unsafe@test');
  assert.equal(e.url, null);
  assert.equal(e.description, 'Zeile 1\nZeile 2, mit Komma');
});

test('FREQ=SECONDLY bomb: bounded, flagged partial, plain events survive', () => {
  const t0 = Date.now();
  const r = parse('bomb.ics');
  assert.ok(Date.now() - t0 < 5000, 'expansion is bounded in time');
  assert.ok(r.partial, 'partial is set');
  assert.equal(byUid(r.events, 'bomb@test').length, 1000);
  assert.equal(byUid(r.events, 'plain-after-bomb@test').length, 1);
});

test('fetchEvents refuses a body that is not iCalendar', async () => {
  const ctx = { window: WINDOW, get: async () => ({ body: '<!doctype html><title>404</title>' }) };
  await assert.rejects(fetchEvents({ url: 'https://example.org/x.ics' }, ctx), /not an iCalendar document/);
  const ok = { window: WINDOW, get: async (url, opts) => { assert.equal(opts.robots, false, 'subscription feeds skip robots'); assert.equal(opts.timeoutMs, 45_000, 'a feed may take longer than a page'); return { body: fixture('vtimezone.ics') }; } };
  assert.equal((await fetchEvents({ url: 'https://example.org/x.ics' }, ok)).events.length, 3);
});

test('the captured Rugby Club Google feed: a VTIMEZONE feed, weekly trainings keep 19:00 across the DST end', () => {
  const r = parse('rcbrs-google.ics');
  assert.equal(r.partial, undefined);
  assert.ok(r.events.length > 150, `${r.events.length} instances`);
  const touch = r.events.filter((e) => e.title === 'Touch Rugby Training').map(at);
  assert.ok(touch.includes('2026-10-19T19:00:00+02:00') && touch.includes('2026-10-26T19:00:00+01:00'), touch.join());
  const hours = r.events.filter((e) => !e.allDay).map((e) => Number(at(e).slice(11, 13)));
  assert.ok(hours.every((h) => h >= 6 && h <= 23), 'every timed start between 06 and 23 h');
  // Google stores DESCRIPTION as HTML; no markup may survive into the plain-text field.
  assert.ok(r.events.some((e) => e.description === 'https://rcbrs.de/en/teams/touch/'), 'an <a> description becomes its bare URL');
  assert.ok(r.events.every((e) => !/<[a-z][^>]*>/i.test(e.description)), 'no HTML left in any description');
});

test('descriptions: real HTML is converted, plain text with angle brackets is kept', () => {
  assert.equal(descriptionText('Anmeldung bei Max Muster <max@verein.de>'), 'Anmeldung bei Max Muster <max@verein.de>');
  assert.equal(descriptionText('Treffpunkt <Halle 3>, danach Grillen'), 'Treffpunkt <Halle 3>, danach Grillen');
  assert.equal(descriptionText('Bitte <b>pünktlich</b>.<br>Danke &amp; bis dann'), 'Bitte pünktlich.\nDanke & bis dann');
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:x', 'BEGIN:VEVENT', 'UID:l@t', 'DTSTART:20261020T160000Z',
    'SUMMARY:Sichtung', 'DESCRIPTION:<a href="https://club.example/anmeldung">Hier anmelden</a>', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  const [e] = parseIcal(ics, windowMs(WINDOW)).events;
  assert.deepEqual([e.description, e.url], ['Hier anmelden', 'https://club.example/anmeldung'], 'the link survives as the url');
  // Google wraps a description's links in its own redirect (live 2026-11-30, Telekom Baskets): the target is the link.
  const linked = (href) => parseIcal(ics.replace('https://club.example/anmeldung', href), windowMs(WINDOW)).events[0].url;
  assert.equal(linked('https://www.google.com/url?q=https://www.ticket-onlineshop.com/ols/bonn/&amp;sa=D&amp;source=calendar&amp;usd=2&amp;usg=AOvVaw0'), 'https://www.ticket-onlineshop.com/ols/bonn/');
  assert.equal(linked('https://google.com/url?url=https%3A%2F%2Fclub.example%2Fa%3Fb%3D1%26c%3D2'), 'https://club.example/a?b=1&c=2');
  assert.equal(linked('https://www.google.com/url?q=javascript:alert(1)'), null, 'the target passes the same check as any link');
  assert.equal(linked('https://www.google.com/url?sa=D'), 'https://www.google.com/url?sa=D', 'no target: as it is');
  assert.equal(linked('https://www.google.com/maps?q=https://club.example/'), 'https://www.google.com/maps?q=https://club.example/', 'only the redirect path');
  assert.equal(linked('https://club.example/url?q=https://other.example/'), 'https://club.example/url?q=https://other.example/', 'only Google\'s');
  assert.equal(linked('https://notgoogle.com/url?q=https://other.example/'), 'https://notgoogle.com/url?q=https://other.example/', 'a host that only ends like it');
  assert.equal(linked('https://google.com.evil.example/url?q=https://other.example/'), 'https://google.com.evil.example/url?q=https://other.example/');
  assert.equal(linked('https://www.google.com/url?q=&amp;url=https://club.example/a'), 'https://club.example/a', 'an empty q is no target');
  const flood = ics.replace('<a href="https://club.example/anmeldung">Hier anmelden</a>', '<a '.repeat(100_000));
  assert.equal(parseIcal(flood, windowMs(WINDOW)).events[0].url, null, 'unclosed tags by the thousand are read once');
});

test('markup detection: the same answers as the pattern it replaced, in one pass', () => {
  // The pattern before: correct, but it walks to the end of the text from every unclosed tag.
  const before = /<\/?(?:a|p|br|div|span|b|i|u|em|strong|ul|ol|li|h[1-6])\b[^>]*>|&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i;
  const samples = ['', 'Training', 'Max <max@verein.de>', 'Treffpunkt <Halle 3>', '<b>fett</b>', '<B>fett</B>', '</p>', '<br>', '<br/>', '<a href="x">y</a>',
    '<a href="x"', '<a <b', '<a <x>', 'a > b <a', '> <a', '<abc>', '<b-x>', '<h1>', '<h7>', '<h>', '< a>', '<a\nhref="x">', 'Danke &amp; bis dann', '&#8211;', '&#x2013;',
    '&amp', '& ;', '&#;', '&#xzz;', 'A&B;', '3 < 4 > 2', '<li>', '<ul><li>a</li></ul>', '<span', '<span>', '<em>', '<i>', '<u>', '<strong>', '<ol>', '<div class="a">', '<img src="x">', '<table>'];
  for (const text of samples) assert.equal(hasMarkup(text), before.test(text), JSON.stringify(text));
  const started = performance.now();
  for (const text of ['<a '.repeat(100_000), '<a '.repeat(100_000) + '<x>', '&amp '.repeat(100_000), '<'.repeat(300_000), '<b'.repeat(150_000)]) hasMarkup(text);
  assert.equal(hasMarkup('<a '.repeat(100_000) + '<x>'), true, 'a ">" after the tag closes it, as before');
  assert.equal(hasMarkup('> ' + '<a '.repeat(100_000)), false, 'a ">" before it does not');
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `unclosed tags by the hundred thousand are looked at once (${Math.round(ms)} ms)`);
});

// --- Zones the feed names but does not (fully) define --------------------------

const cal = (body, zone = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:x\r\n${zone}${body}END:VCALENDAR\r\n`;
const vtz = (tzid, parts = '') => `BEGIN:VTIMEZONE\r\nTZID:${tzid}\r\n${parts}END:VTIMEZONE\r\n`;
const STANDARD = 'BEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0100\r\nEND:STANDARD\r\n';
const DAYLIGHT = 'BEGIN:DAYLIGHT\r\nTZOFFSETFROM:+0100\r\nTZOFFSETTO:+0200\r\nDTSTART:19700329T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU\r\nEND:DAYLIGHT\r\n'
  + 'BEGIN:STANDARD\r\nTZOFFSETFROM:+0200\r\nTZOFFSETTO:+0100\r\nDTSTART:19701025T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU\r\nEND:STANDARD\r\n';
const single = (tzid) => `BEGIN:VEVENT\r\nUID:one\r\nSUMMARY:Einzeln\r\nDTSTART${tzid}:20260915T190000\r\nEND:VEVENT\r\n`;
// Four Tuesdays at 19:00; the second is excluded, the third moved — both named in UTC, as Google and Outlook export them.
const series = (tzid) => `BEGIN:VEVENT\r\nUID:s\r\nSUMMARY:Training\r\nDTSTART${tzid}:20260915T190000\r\nDTEND${tzid}:20260915T203000\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nEXDATE:20260922T170000Z\r\nEND:VEVENT\r\n`
  + `BEGIN:VEVENT\r\nUID:s\r\nSUMMARY:Training verlegt\r\nRECURRENCE-ID:20260929T170000Z\r\nDTSTART${tzid}:20260930T180000\r\nDTEND${tzid}:20260930T193000\r\nEND:VEVENT\r\n`;
const starts = (text) => parseIcal(text, windowMs(WINDOW)).events.map((e) => `${at(e).slice(5, 16)} ${e.title}`).sort();

test('a VTIMEZONE without an observance, or with standard time only, does not move the times', () => {
  const summer = ['09-15T19:00 Einzeln'];
  assert.deepEqual(starts(cal(single(';TZID=Europe/Berlin'), vtz('Europe/Berlin'))), summer, 'an empty definition: read as UTC before, 21:00');
  assert.deepEqual(starts(cal(single(';TZID=Europe/Berlin'), vtz('Europe/Berlin', STANDARD))), summer, 'standard time only: 20:00 before');
  assert.deepEqual(starts(cal(single(';TZID=Europe/Berlin'), vtz('Europe/Berlin', DAYLIGHT))), summer);
  const custom = parseIcal(cal(single(';TZID=Vereinszeit'), vtz('Vereinszeit')), windowMs(WINDOW));
  assert.equal(at(custom.events[0]), '2026-09-15T19:00:00+02:00');
  assert.match(custom.warnings.join('\n'), /unknown TZID\(s\): Vereinszeit/);
  // A zone only the feed defines is still the feed's to define.
  const own = parseIcal(cal(single(';TZID=Vereinszeit'), vtz('Vereinszeit', DAYLIGHT)), windowMs(WINDOW));
  assert.equal(at(own.events[0]), '2026-09-15T19:00:00+02:00');
  assert.deepEqual(own.warnings, []);
});

test('EXDATE and RECURRENCE-ID in UTC apply to a series whose zone the feed does not define', () => {
  const expected = ['09-15T19:00 Training', '09-30T18:00 Training verlegt', '10-06T19:00 Training'];
  assert.deepEqual(starts(cal(series(';TZID=Europe/Berlin'))), expected, 'a TZID without VTIMEZONE');
  assert.deepEqual(starts(cal(series(''))), expected, 'floating');
  assert.deepEqual(starts(cal(series(';TZID=Europe/Berlin'), vtz('Europe/Berlin'))), expected, 'an empty VTIMEZONE');
  assert.deepEqual(starts(cal(series(';TZID=Europe/Berlin'), vtz('Europe/Berlin', DAYLIGHT))), expected, 'a defined zone, as before');
  assert.deepEqual(starts(cal(series(';TZID=W. Europe Standard Time'))), expected, 'a Windows name');
  // The times follow Intl, so the marks must too: by a definition an hour off the excluded date stayed and the moved one was lost.
  assert.deepEqual(starts(cal(series(';TZID=Europe/Berlin'), vtz('Europe/Berlin', STANDARD))), expected, 'standard time only, in summer');
  assert.deepEqual(parseIcal(cal(series(';TZID=Europe/Berlin'), vtz('Europe/Berlin', STANDARD)), windowMs(WINDOW)).events.map((e) => e.recurrenceId).sort(),
    parseIcal(cal(series(';TZID=Europe/Berlin'), vtz('Europe/Berlin', DAYLIGHT)), windowMs(WINDOW)).events.map((e) => e.recurrenceId).sort(), 'the ids are the instants');
});

test('a series of RDATEs alone begins with its DTSTART', () => {
  // ical.js starts it at the first RDATE: of a tournament over three days, two were published.
  const days = (extra = '') => cal(`BEGIN:VEVENT\r\nUID:t\r\nSUMMARY:Turniertag\r\nDTSTART;VALUE=DATE:20270405\r\nDTEND;VALUE=DATE:20270406\r\nRDATE;VALUE=DATE:20270410,20270417\r\n${extra}END:VEVENT\r\n`);
  const dates = (text) => parseIcal(text, windowMs(WINDOW)).events.map((e) => `${e.startDate} ${e.endDate} ${e.title}`).sort();
  assert.deepEqual(dates(days()), ['2027-04-05 2027-04-06 Turniertag', '2027-04-10 2027-04-11 Turniertag', '2027-04-17 2027-04-18 Turniertag']);
  assert.deepEqual(dates(days('EXDATE;VALUE=DATE:20270405\r\n')), ['2027-04-10 2027-04-11 Turniertag', '2027-04-17 2027-04-18 Turniertag'], 'unless an EXDATE takes it out');
  assert.deepEqual(dates(days('RDATE;VALUE=DATE:20270405\r\n')).length, 3, 'named again by an RDATE, it comes once');
  const timed = (rest) => cal(`BEGIN:VEVENT\r\nUID:r\r\nSUMMARY:Lehrgang\r\nDTSTART;TZID=Europe/Berlin:20270405T190000\r\nDTEND;TZID=Europe/Berlin:20270405T210000\r\n${rest}END:VEVENT\r\n`);
  assert.deepEqual(starts(timed('RDATE;TZID=Europe/Berlin:20270410T100000,20270411T100000\r\n')), ['04-05T19:00 Lehrgang', '04-10T10:00 Lehrgang', '04-11T10:00 Lehrgang']);
  assert.deepEqual(starts(timed('RDATE;TZID=Europe/Berlin:20270401T190000\r\n')), ['04-01T19:00 Lehrgang', '04-05T19:00 Lehrgang'], 'an RDATE before it');
  // Its own override moves it, and every date has an id of its own.
  const moved = timed('RDATE;TZID=Europe/Berlin:20270410T100000\r\n')
    .replace('END:VCALENDAR', 'BEGIN:VEVENT\r\nUID:r\r\nSUMMARY:Lehrgang verlegt\r\nRECURRENCE-ID;TZID=Europe/Berlin:20270405T190000\r\nDTSTART;TZID=Europe/Berlin:20270406T190000\r\nEND:VEVENT\r\nEND:VCALENDAR');
  assert.deepEqual(starts(moved), ['04-06T19:00 Lehrgang verlegt', '04-10T10:00 Lehrgang']);
  const ids = parseIcal(timed('RDATE;TZID=Europe/Berlin:20270410T100000\r\n'), windowMs(WINDOW)).events.map((e) => e.recurrenceId);
  assert.equal(new Set(ids).size, 2);
  // With a rule nothing changes: ical.js gives the DTSTART itself.
  assert.deepEqual(starts(timed('RRULE:FREQ=WEEKLY;COUNT=2\r\nRDATE;TZID=Europe/Berlin:20270420T190000\r\n')), ['04-05T19:00 Lehrgang', '04-12T19:00 Lehrgang', '04-20T19:00 Lehrgang']);
  // An EXDATE that names its day takes it out like one that names its time.
  assert.deepEqual(starts(timed('RDATE;TZID=Europe/Berlin:20270410T100000\r\nEXDATE;VALUE=DATE:20270405\r\n')), ['04-10T10:00 Lehrgang']);
  assert.deepEqual(starts(timed('RDATE;TZID=Europe/Berlin:20270410T100000\r\nEXDATE;VALUE=DATE:20270406\r\n')), ['04-05T19:00 Lehrgang', '04-10T10:00 Lehrgang'], 'another day');
  // RDATEs in UTC are marks like EXDATE and RECURRENCE-ID: the override and the exclusion find their dates.
  const utc = (zone) => cal(`BEGIN:VEVENT\r\nUID:u\r\nSUMMARY:Lehrgang\r\nDTSTART;TZID=Europe/Berlin:20270405T190000\r\nDTEND;TZID=Europe/Berlin:20270405T210000\r\n`
    + 'RDATE:20270412T170000Z,20270419T170000Z,20270426T170000Z\r\nEXDATE:20270419T170000Z\r\nEND:VEVENT\r\n'
    + 'BEGIN:VEVENT\r\nUID:u\r\nSUMMARY:Lehrgang verlegt\r\nRECURRENCE-ID:20270412T170000Z\r\nDTSTART;TZID=Europe/Berlin:20270413T200000\r\nEND:VEVENT\r\n', zone);
  for (const zone of ['', vtz('Europe/Berlin', DAYLIGHT), vtz('Europe/Berlin', STANDARD)]) {
    assert.deepEqual(starts(utc(zone)), ['04-05T19:00 Lehrgang', '04-13T20:00 Lehrgang verlegt', '04-26T19:00 Lehrgang'], zone || 'no VTIMEZONE');
  }
});

test('EXDATE, RECURRENCE-ID and RDATE with a UTC zone by name are read like the ones with a Z', () => {
  const expected = ['09-15T19:00 Training', '09-30T18:00 Training verlegt', '10-06T19:00 Training'];
  for (const name of ['Etc/UTC', 'UTC', 'GMT']) {
    const named = (tzid) => series(tzid).replace('EXDATE:20260922T170000Z', `EXDATE;TZID=${name}:20260922T170000`).replace('RECURRENCE-ID:20260929T170000Z', `RECURRENCE-ID;TZID=${name}:20260929T170000`);
    assert.deepEqual(starts(cal(named(';TZID=Europe/Berlin'))), expected, `${name}: the excluded date stayed, the moved one came twice`);
    assert.deepEqual(starts(cal(named(''))), expected, `${name}, floating`);
    assert.deepEqual(parseIcal(cal(named(';TZID=Europe/Berlin')), windowMs(WINDOW)).events.map((e) => e.recurrenceId).sort(),
      parseIcal(cal(series(';TZID=Europe/Berlin')), windowMs(WINDOW)).events.map((e) => e.recurrenceId).sort(), 'the ids are those of the Z form');
    const rdates = cal('BEGIN:VEVENT\r\nUID:u\r\nSUMMARY:Lehrgang\r\nDTSTART;TZID=Europe/Berlin:20270405T190000\r\nDTEND;TZID=Europe/Berlin:20270405T210000\r\n'
      + `RDATE;TZID=${name}:20270412T170000,20270419T170000\r\nEXDATE;TZID=${name}:20270419T170000\r\nEND:VEVENT\r\n`);
    assert.deepEqual(starts(rdates), ['04-05T19:00 Lehrgang', '04-12T19:00 Lehrgang'], `${name}: an RDATE`);
  }
});

test('a series whose DTSTART names a zone and whose DTEND is in UTC keeps its end', () => {
  const ends = (text) => parseIcal(text, windowMs(WINDOW)).events.map((e) => `${at(e).slice(5, 16)}–${toBerlinIso(e.endMs).slice(11, 16)}`);
  const mixed = (tzid, rule) => cal(`BEGIN:VEVENT\r\nUID:m\r\nSUMMARY:Training\r\nDTSTART${tzid}:20270322T190000\r\nDTEND:20270322T193000Z\r\n${rule}END:VEVENT\r\n`);
  // 19:00 to 20:30 in winter time; the second date is in summer time and lasts as long.
  assert.deepEqual(ends(mixed(';TZID=Europe/Berlin', '')), ['03-22T19:00–20:30'], 'a single date, as before');
  assert.deepEqual(ends(mixed(';TZID=Europe/Berlin', 'RRULE:FREQ=WEEKLY;COUNT=2\r\n')), ['03-22T19:00–20:30', '03-29T19:00–20:30'], 'the end was the start plus 30 minutes: the zone read as UTC');
  assert.deepEqual(ends(mixed('', 'RRULE:FREQ=WEEKLY;COUNT=2\r\n')), ['03-22T19:00–20:30', '03-29T19:00–20:30'], 'floating');
  assert.deepEqual(ends(mixed(';TZID=Europe/Berlin', 'RDATE;TZID=Europe/Berlin:20270410T100000\r\n')), ['03-22T19:00–20:30', '04-10T10:00–11:30']);
});

test('RDATE;VALUE=PERIOD: every period is a date of the series, with its own end', () => {
  const ends = (text) => parseIcal(text, windowMs(WINDOW)).events.map((e) => `${at(e).slice(5, 16)}–${toBerlinIso(e.endMs).slice(11, 16)}`).sort();
  const periods = (tzid, values, rest = '') => cal(`BEGIN:VEVENT\r\nUID:p\r\nSUMMARY:Lehrgang\r\nDTSTART;TZID=Europe/Berlin:20270405T190000\r\nDTEND;TZID=Europe/Berlin:20270405T210000\r\n`
    + `RDATE;VALUE=PERIOD${tzid}:${values}\r\n${rest}END:VEVENT\r\n`);
  // The whole event was skipped („Invalid time value").
  const local = parseIcal(periods(';TZID=Europe/Berlin', '20270412T180000/20270412T193000,20270419T180000/PT3H'), windowMs(WINDOW));
  assert.deepEqual(local.warnings, []);
  assert.deepEqual(ends(periods(';TZID=Europe/Berlin', '20270412T180000/20270412T193000,20270419T180000/PT3H')), ['04-05T19:00–21:00', '04-12T18:00–19:30', '04-19T18:00–21:00']);
  assert.deepEqual(ends(periods('', '20270412T160000Z/20270412T173000Z,20270419T160000Z/PT3H')), ['04-05T19:00–21:00', '04-12T18:00–19:30', '04-19T18:00–21:00'], 'in UTC');
  assert.deepEqual(ends(periods('', '20270412T160000Z/PT1H', 'EXDATE:20270412T160000Z\r\n')), ['04-05T19:00–21:00'], 'an EXDATE takes a period out');
  assert.equal(new Set(local.events.map((e) => e.recurrenceId)).size, 3);
  // A plain RDATE beside it keeps the id it had.
  const plain = (extra) => parseIcal(cal(`BEGIN:VEVENT\r\nUID:p\r\nSUMMARY:Lehrgang\r\nDTSTART;TZID=Europe/Berlin:20270405T190000\r\nRDATE;TZID=Europe/Berlin:20270410T100000\r\n${extra}END:VEVENT\r\n`), windowMs(WINDOW));
  assert.deepEqual(plain('RDATE;VALUE=PERIOD;TZID=Europe/Berlin:20270412T180000/PT1H\r\n').events.map((e) => e.recurrenceId).slice(0, 2), plain('').events.map((e) => e.recurrenceId));
});
