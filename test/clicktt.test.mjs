import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMeetings, parseVenues, requestUrl, clubPageUrl, clubIdOf, fetchEvents, CONDITIONAL, MATCH_MS, MAX_TITLE } from '../pipeline/adapters/clicktt.mjs';
import { normalizeEvent, buildContext } from '../pipeline/model.mjs';
import { loadRegistry } from '../pipeline/registry.mjs';
import { checkEvent } from '../pipeline/contract.mjs';

// Captured live from wttv.click-tt.de on 2026-11-30: SSF Bonn's matches from 2026-10-01 (a cup match is among
// them, so the table has its "Nr." column), and the venue block of the club's page.
const meetings = readFileSync(new URL('./fixtures/clicktt/ssf-bonn-meetings.html', import.meta.url), 'utf8');
const clubPage = readFileSync(new URL('./fixtures/clicktt/ssf-bonn-club.html', import.meta.url), 'utf8');
const window = { from: '2026-10-01', to: '2028-01-01' };
const PAGE = 'https://wttv.click-tt.de/cgi-bin/WebObjects/nuLigaTTDE.woa/wa/clubMeetings?club=7425';
const serving = (calls, table = {}) => async (url, options) => {
  calls.push([url, options]);
  const answer = url.includes('clubInfoDisplay') ? (table.club ?? clubPage) : (table.meetings ?? meetings);
  if (answer instanceof Error) throw answer;
  return { body: answer };
};

// The table as the portal sends it without a cup match in the range: no "Nr." column.
const row = (cells) => `<tr>${cells.map((c) => (c.startsWith('<td') ? c : `<td>${c}</td>`)).join('')}</tr>`;
const plain = (rows) => `<form><input name="searchTimeRangeFrom"/></form><table class="result-set" cellspacing="0">
<tr><th>Tag</th><th>Datum</th><th>Zeit</th><th>Ort</th><th>Liga</th><th>Heimmannschaft</th><th>Gastmannschaft</th><th>Spiele</th></tr>
${rows.map(row).join('\n')}</table>`;
const ORT = (club, n = 1) => `<a href="/cgi-bin/WebObjects/nuLigaTTDE.woa/wa/clubInfoDisplay?club=${club}">(${n})</a>`;

test('clicktt: the registry reads both table-tennis schedules from the federation\'s portal', async () => {
  const registry = await loadRegistry();
  const sources = registry.clubs.flatMap((c) => c.sources.filter((s) => s.type === 'clicktt').map((s) => [c.id, s]));
  assert.deepEqual(sources.map(([id]) => id).sort(), ['bsv-roleber', 'ssf-bonn']);
  for (const [, s] of sources) {
    assert.ok(clubIdOf(s.url), s.url);
    assert.equal(s.uid, 'start-title', 'the portal names no id: the ids are start and title');
    assert.equal(s.kind, 'spiel');
    assert.equal(s.fallback, undefined);
  }
  assert.ok(!registry.clubs.some((c) => c.sources.some((s) => /mytischtennis/.test(s.url))));
});

test('clicktt: the window becomes von/bis with an inclusive last day; the club page is the second request', async () => {
  const calls = [];
  const r = await fetchEvents({ url: PAGE }, { window, get: serving(calls) });
  assert.equal(CONDITIONAL, false, 'two requests: a 304 on the first would not stand for the source');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(([, o]) => o.robots === false));
  const u = new URL(calls[0][0]);
  assert.equal(u.pathname.split('/').pop(), 'clubMeetings');
  assert.equal(u.searchParams.get('club'), '7425');
  assert.equal(u.searchParams.get('searchType'), '1');
  assert.equal(u.searchParams.get('searchTimeRangeFrom'), '01.10.2026');
  assert.equal(u.searchParams.get('searchTimeRangeTo'), '31.12.2027');
  assert.equal(u.searchParams.get('selectedTeamId'), 'WONoSelectionString');
  assert.equal(calls[1][0], 'https://wttv.click-tt.de/cgi-bin/WebObjects/nuLigaTTDE.woa/wa/clubInfoDisplay?club=7425');
  assert.equal(clubPageUrl(`${PAGE}&searchType=1`), calls[1][0]);
  assert.equal(requestUrl(`${PAGE}&searchTimeRangeFrom=x`, window).match(/searchTimeRangeFrom=/g).length, 1, 'a stale range in the URL is replaced');
  assert.equal(r.events.length, 135);
  assert.deepEqual(r.warnings, []);
  assert.ok(r.events.every((e) => e.url === PAGE && !('home' in e) && !('venue' in e)));
});

test('clicktt: every team\'s matches, dates carried down the rows, a moved match says from when', () => {
  const { events, warnings } = parseMeetings(meetings, PAGE);
  assert.deepEqual(warnings, []);
  assert.equal(events.length, 135);
  assert.ok(events.every((e) => / vs /.test(e.title) && /\)$/.test(e.title)));
  assert.ok(events.every((e) => !e.allDay && e.endMs - e.startMs === MATCH_MS));
  // 02.10.2026 holds two matches; only the first row names the day.
  const second = events.filter((e) => e.uid.startsWith('2026-10-02T'));
  assert.deepEqual(second.map((e) => e.title), ['TuS Zülpich vs SSF Bonn II (J19-2BL)', 'SSF Bonn II vs TTC Vernich III (E1BL)']);
  assert.equal(new Date(second[1].startMs).toISOString(), '2026-10-02T18:00:00.000Z', '20:00 in Berlin, summer time');
  assert.equal(second[1].uid, '2026-10-02T20:00|SSF Bonn II vs TTC Vernich III (E1BL)');
  assert.equal(second[1].home, '7425');
  assert.equal(second[1].venue, 1);
  // The cup match's number is a column of its own, not the league.
  assert.deepEqual(events.filter((e) => /Pokal/.test(e.title)).map((e) => e.title), ['FC RW Lessenich vs SSF Bonn (Pokal E-BOL)']);
  const moved = events.find((e) => e.title === 'SSF Bonn V vs TTV Lommersum IV (E3BK)');
  assert.equal(moved.description, 'verlegt, ursprünglicher Termin: Mi. 09.09.2026 19:45');
  assert.equal(events.filter((e) => e.description).length, 22);
});

test('clicktt: both table layouts read alike; a row without a time is a date without one', () => {
  const html = plain([
    ['Sa.', '06.03.2027', '18:30', ORT(7425, 2), 'ELL', 'SSF Bonn', 'TTC Muster'],
    ['&nbsp;', '&nbsp;', '<td title="verlegt, urspr&uuml;nglicher Termin: Fr. 05.03.2027 20:00">19:00 v</td>', ORT(99), 'E1BL', 'TTC Muster II', 'SSF Bonn II'],
    ['So.', '28.03.2027', '&nbsp;', ORT(7425), '', 'SSF Bonn III', 'TV Beispiel'],
    ['Mo.', '31.02.2027', '19:00', ORT(7425), 'E2BK', 'SSF Bonn IV', 'TV Beispiel II'],
    ['Di.', '30.03.2027', '19:00', '', 'E2BK', '', ''],
  ]);
  const { events, warnings } = parseMeetings(html, PAGE);
  assert.deepEqual(events.map((e) => [e.uid, e.home, e.venue, e.description]), [
    ['2027-03-06T18:30|SSF Bonn vs TTC Muster (ELL)', '7425', 2, null],
    ['2027-03-06T19:00|TTC Muster II vs SSF Bonn II (E1BL)', '99', 1, 'verlegt, ursprünglicher Termin: Fr. 05.03.2027 20:00'],
    ['2027-03-28|SSF Bonn III vs TV Beispiel', '7425', 1, null],
  ]);
  assert.equal(new Date(events[0].startMs).toISOString(), '2027-03-06T17:30:00.000Z', 'winter time');
  assert.deepEqual([events[2].allDay, events[2].startDate, events[2].timeUnknown], [true, '2027-03-28', true], 'the hour is open — no match lasts all day');
  assert.ok(events.slice(0, 2).every((e) => !('timeUnknown' in e)));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /SSF Bonn IV vs TV Beispiel II.*unreadable date 31\.02\.2027/);
});

test('clicktt: a home match takes its place from the club page; an away match has none', async () => {
  const venues = parseVenues(clubPage);
  assert.deepEqual([...venues.keys()], [1, 2, 3]);
  assert.equal(venues.get(3), 'Turnhalle GGS Am Apfelgarten, Peter-Klein-Str. 4, Eingang Schlesienstr. 588 (neben ATU), 53117 Bonn');
  assert.equal(parseVenues('<h2>Spiellokal 1</h2><p>GGS Om Berg<br/>Pützhecke, 53229 Bonn<br/>www.example.org<br/><a href="x">Routenplaner</a></p>').get(1),
    'GGS Om Berg, Pützhecke, 53229 Bonn', 'a bare web address is no part of the place');
  assert.equal(parseVenues('<h2>Spiellokal 1</h2><p>never closed').size, 0);

  const r = await fetchEvents({ url: PAGE }, { window, get: serving([]) });
  const home = r.events.filter((e) => e.title.startsWith('SSF Bonn'));
  assert.equal(home.length, 69);
  assert.ok(home.every((e) => /, 53117 Bonn$/.test(e.location)));
  assert.ok(r.events.filter((e) => !e.title.startsWith('SSF Bonn')).every((e) => e.location === null));

  // Only away matches in the window: the club page is not asked for.
  const calls = [];
  const away = await fetchEvents({ url: PAGE }, { window, get: serving(calls, { meetings: plain([['Sa.', '06.03.2027', '18:30', ORT(99), 'ELL', 'TTC Muster', 'SSF Bonn']]) }) });
  assert.equal(calls.length, 1);
  assert.deepEqual(away.events.map((e) => e.location), [null]);
});

test('clicktt: a club page that fails costs the places, not the matches', async () => {
  const down = await fetchEvents({ url: PAGE }, { window, get: serving([], { club: new Error('HTTP 503') }) });
  assert.equal(down.events.length, 135);
  assert.ok(down.events.every((e) => e.location === null));
  assert.match(down.warnings.join(), /club page could not be read \(HTTP 503\)/);
  const bare = await fetchEvents({ url: PAGE }, { window, get: serving([], { club: '<html><body>Verein</body></html>' }) });
  assert.match(bare.warnings.join(), /names no venue/);
});

test('clicktt: no club id, a foreign page and a table without its columns are errors; no match is an empty schedule', async () => {
  for (const url of ['https://wttv.click-tt.de/cgi-bin/WebObjects/nuLigaTTDE.woa/wa/clubMeetings', `${PAGE}x`, 'not a url']) {
    assert.equal(clubIdOf(url), null);
    await assert.rejects(fetchEvents({ url }, { window, get: async () => ({ body: meetings }) }), /clubMeetings\?club=<id>/);
  }
  assert.throws(() => parseMeetings('<html><body>Verifizierung</body></html>'), /invalid click-TT page/);
  // What came instead is named: the page's title on one line — and nothing that differs between two answers.
  const said = (html) => { try { parseMeetings(html); } catch (e) { return e.message; } return null; };
  const START = 'invalid click-TT page: neither a table of matches nor the search form';
  const check = '<html><head><TITLE lang="de">\n  Sicherheits&uuml;berpr&uuml;fung\n  <b>erforderlich</b> </TITLE></head><body>Bitte warten</body></html>';
  assert.equal(said(check), `${START} (title "Sicherheitsüberprüfung erforderlich")`);
  assert.equal(said('<html><body>Verifizierung</body></html>'), `${START} (no title)`);
  assert.equal(said(''), `${START} (no title)`);
  assert.equal(said('<title>   </title>'), `${START} (no title)`, 'an empty title is none');
  assert.equal(said('<title>Unclosed'), `${START} (no title)`);
  const long = said(`<title>${'Wartung '.repeat(40)}</title>`);
  assert.equal(long.match(/title "([^"]*)"/)[1].length, MAX_TITLE, 'a long title is cut');
  assert.ok(!/[\r\n]/.test(said('<title>a\r\nb</title>')) && /title "a b"/.test(said('<title>a\r\nb</title>')), 'always one line');
  assert.match(said(`<title>${'😀'.repeat(100)}</title>`), /title "(?:😀){80}"/u, 'cut between characters, never inside one');
  // status.json keeps the message and moves only when the source does: two answers of one outage read alike,
  // whatever their length, request id or time stamp.
  const outage = (ray, stamp, pad) => `<html><head><title>Attention Required! | Ray ID: ${ray} | ${stamp}</title></head><body>${'x'.repeat(pad)}</body></html>`;
  assert.equal(said(outage('8f3a1c9e7b2d4a60', '1796040000', 10)), said(outage('0a1B2c3D4e5F6a7b8c9d', '20261130142355', 4000)));
  assert.equal(said(outage('8f3a1c9e7b2d4a60', '1796040000', 10)), `${START} (title "Attention Required! | Ray ID: … | …")`);
  assert.equal(said('<title>Fehler 6f9619ff-8b86-d011-b42d-00c04fc964ff</title>'), `${START} (title "Fehler …")`, 'a UUID');
  assert.equal(said('<title>Error 503 – Saison 2026/27, 12345 Zugriffe, cafe1234</title>'), `${START} (title "Error 503 – Saison 2026/27, 12345 Zugriffe, cafe1234")`, 'a status code, a year and a short number stay');
  assert.ok(!/characters|\d{6}/.test(said(outage('8f3a1c9e7b2d4a60', '1796040000', 123456))), 'no length of the page');
  const started = performance.now();
  assert.equal(said('<title>'.repeat(50_000)), `${START} (no title)`);
  assert.match(said(`<title>${'<'.repeat(300_000)}</title>`), /title "/);
  assert.match(said(`<title>${'a1'.repeat(150_000)}</title>`), /title "…"/);
  assert.ok(performance.now() - started < 1000, 'a hostile page is read once');
  assert.throws(() => parseMeetings('<table class="result-set"><tr><th>Datum</th><th>Zeit</th></tr></table>'), /no column Heimmannschaft, Gastmannschaft/);
  assert.deepEqual(parseMeetings('<form><input name="searchTimeRangeFrom"/></form>'), { events: [], warnings: [] });
});

test('clicktt: captured matches normalise — games of table tennis, home by the pairing', async () => {
  const registry = await loadRegistry();
  const owner = registry.clubs.find((c) => c.id === 'ssf-bonn');
  const source = owner.sources.find((s) => s.type === 'clicktt');
  const ctx = buildContext(registry);
  const raw = (await fetchEvents(source, { window, get: serving([]) })).events;
  const events = raw.map((e) => normalizeEvent(e, { owner, source, kind: 'club', ctx, window })).filter(Boolean);
  assert.equal(events.length, 135);
  for (const e of events) {
    assert.deepEqual(checkEvent(e), [], e.title);
    assert.equal(e.kind, 'spiel');
    assert.deepEqual(e.sports, ['tischtennis']);
    assert.equal(e.home, e.title.startsWith('SSF Bonn'), e.title);
    assert.equal(e.status, 'confirmed', 'a moved match is not a cancelled one');
  }
  assert.equal(new Set(events.map((e) => e.id)).size, events.length);
  const first = events.find((e) => e.title === 'SSF Bonn II vs TTC Vernich III (E1BL)');
  assert.equal(first.start, '2026-10-02T20:00:00+02:00');
  assert.equal(first.end, '2026-10-02T23:00:00+02:00');
  // The ids are start and title: a second reading issues the same ones.
  const again = (await fetchEvents(source, { window, get: serving([]) })).events.map((e) => normalizeEvent(e, { owner, source, kind: 'club', ctx, window })).filter(Boolean);
  assert.deepEqual(again.map((e) => e.id), events.map((e) => e.id));
});
