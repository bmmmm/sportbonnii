// mergeRun: per-source state rules, retention, drop-to-zero, all-failed, and
// cross-source dedup precedence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeRun, dedupe, tokenOverlap, titleTokens, newsOf, reissued } from '../pipeline/merge.mjs';
import { eventId } from '../pipeline/model.mjs';

const WINDOW = { from: '2026-09-01', to: '2027-11-01' };
const ev = (source, uid, o = {}) => ({
  id: eventId(source, uid), club: source.split('/')[0] === 'bonn-jetzt' ? o.club ?? null : source.split('/')[0],
  sports: ['rugby'], title: 'Heimspiel', start: '2026-10-17T15:00:00+02:00', end: null, allDay: false,
  location: null, url: null, description: null, source, status: 'confirmed', ...o,
});
const A = 'rc-bonn-rhein-sieg/kalender';
const B = 'rc-bonn-rhein-sieg/zweit';
const P = 'bonn-jetzt/sport';
const order = new Map([[A, 0], [B, 1], [P, 2]]);
const run = (results, previous, today = '2026-10-14') => mergeRun({ results: new Map(results), previous, order, window: WINDOW, today });

test('an uncertainty flag changes the published event and its calendar export', () => {
  const date = ev(A, 'unknown', { allDay: true, start: '2026-10-25', end: '2026-10-26' });
  assert.deepEqual(newsOf([{ ...date, timeUnknown: true }], [date]), { added: 0, modified: 1 });
});

test('ok replaces, disabled is empty, since moves only on transitions', () => {
  const prev = { events: [ev(A, 'old')], status: { [A]: { state: 'ok', since: '2026-10-01', count: 1 } } };
  const r = run([[A, { state: 'ok', events: [ev(A, 'new')] }], [P, { state: 'disabled', events: [] }]], prev);
  assert.deepEqual(r.events.map((e) => e.id), [eventId(A, 'new')]);
  assert.deepEqual(r.status[A], { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-14' });
  assert.deepEqual(r.status[P], { state: 'disabled', since: '2026-10-14', count: 0 });
});

test('unchanged (304) keeps the previous events, since, changed and validators', () => {
  const prev = {
    events: [ev(A, 'x'), ev(B, 'y', { start: '2026-10-18T15:00:00+02:00' })],
    status: {
      [A]: { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-03', etag: '"v1"', lastModified: 'Mon, 05 Oct 2026 10:00:00 GMT' },
      [B]: { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-03' },
    },
  };
  const r = run([
    [A, { state: 'ok', events: [], unchanged: true }],
    [B, { state: 'ok', events: [ev(B, 'y', { start: '2026-10-18T15:00:00+02:00' })], validators: { etag: '"v2"', lastModified: null } }],
  ], prev);
  assert.deepEqual(r.status[A], { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-03', etag: '"v1"', lastModified: 'Mon, 05 Oct 2026 10:00:00 GMT' });
  assert.deepEqual(r.status[B], { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-03', etag: '"v2"' });
  assert.deepEqual(r.news[A], { added: 0, modified: 0, unchanged: true });
  assert.deepEqual(r.news[B], { added: 0, modified: 0 });
  assert.deepEqual(r.events.map((e) => e.id).sort(), [eventId(A, 'x'), eventId(B, 'y')].sort());
});

test('changed moves on a new or modified event, not on a removal; validators only from an ok fetch', () => {
  const prev = { events: [ev(A, 'x'), ev(A, 'gone')], status: { [A]: { state: 'ok', since: '2026-10-01', count: 2, changed: '2026-10-03', etag: '"old"' } } };
  const removed = run([[A, { state: 'ok', events: [ev(A, 'x')] }]], prev);
  assert.equal(removed.status[A].changed, '2026-10-03', 'a removal alone is not news');
  assert.equal(removed.status[A].etag, undefined, 'validators are never carried from the previous run');
  assert.deepEqual(removed.news[A], { added: 0, modified: 0 });
  const edited = run([[A, { state: 'ok', events: [ev(A, 'x', { title: 'Heimspiel (neu)' })] }]], prev);
  assert.equal(edited.status[A].changed, '2026-10-14');
  assert.deepEqual(edited.news[A], { added: 0, modified: 1 });
  const added = run([[A, { state: 'partial', events: [ev(A, 'z', { start: '2026-10-19T15:00:00+02:00' })], error: 'page cap', validators: { etag: '"p"' } }]], prev);
  assert.equal(added.status[A].changed, '2026-10-14');
  assert.deepEqual(added.news[A], { added: 1, modified: 0 });
  assert.equal(added.status[A].etag, undefined, 'a partial answer leaves no validators');
  const failed = run([[A, { state: 'error', events: [], error: 'HTTP 500' }]], prev);
  assert.equal(failed.status[A].changed, '2026-10-03', 'a failure carries changed');
  assert.equal(failed.news[A], undefined);
  const oversized = run([[A, { state: 'ok', events: [ev(A, 'x')], validators: { etag: 'x'.repeat(201), lastModified: 'y'.repeat(65) } }]], prev);
  assert.equal(oversized.status[A].etag, undefined);
  assert.equal(oversized.status[A].lastModified, undefined);
  assert.deepEqual(newsOf([ev(A, 'x'), ev(A, 'n')], [ev(A, 'x', { title: 'alt' })]), { added: 1, modified: 1 });
});

test('partial merges with the previous events, the new version wins', () => {
  const prev = { events: [ev(A, 'x', { title: 'alt' }), ev(A, 'y')], status: { [A]: { state: 'ok', since: '2026-10-01', count: 2 } } };
  const r = run([[A, { state: 'partial', events: [ev(A, 'x', { title: 'neu' }), ev(A, 'z', { start: '2026-10-18T15:00:00+02:00' })], error: 'page cap' }]], prev);
  assert.deepEqual(r.events.map((e) => e.title).sort(), ['Heimspiel', 'Heimspiel', 'neu']);
  assert.equal(r.status[A].state, 'partial');
  assert.equal(r.status[A].error, 'page cap');
  assert.equal(r.status[A].since, '2026-10-14');
});

test('error keeps the previous events for 7 days, then drops them', () => {
  const prev = (since) => ({ events: [ev(A, 'x')], status: { [A]: { state: 'error', since, count: 1, error: 'HTTP 500' } } });
  const results = [[A, { state: 'error', events: [], error: 'HTTP 500' }], [B, { state: 'ok', events: [] }]];
  assert.equal(run(results, prev('2026-10-07')).events.length, 1, '7 days: kept');
  const late = run(results, prev('2026-10-06'));
  assert.equal(late.events.length, 0, '8 days: dropped');
  assert.match(late.warnings.join(), /dropped/);
  assert.equal(late.status[A].since, '2026-10-06');
  assert.equal(late.status[A].error, 'HTTP 500');
});

test('blocked behaves like error', () => {
  const prev = { events: [ev(A, 'x')], status: { [A]: { state: 'ok', since: '2026-10-01', count: 1 } } };
  const r = run([[A, { state: 'blocked', events: [], error: 'robots.txt' }], [B, { state: 'ok', events: [] }]], prev);
  assert.equal(r.events.length, 1);
  assert.deepEqual(r.status[A], { state: 'blocked', since: '2026-10-14', count: 1, error: 'robots.txt' });
});

test('a drop from ≥ 5 events to 0 counts as error and keeps the previous events', () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map((u, i) => ev(A, u, { start: `2026-10-1${i}T15:00:00+02:00` }));
  const prev = { events: five, status: { [A]: { state: 'ok', since: '2026-10-01', count: 5 } } };
  const r = run([[A, { state: 'ok', events: [] }], [B, { state: 'ok', events: [] }]], prev);
  assert.equal(r.status[A].state, 'error');
  assert.match(r.status[A].error, /0 events after 5/);
  assert.equal(r.events.length, 5);
  const four = { events: five.slice(0, 4), status: { [A]: { state: 'ok', since: '2026-10-01', count: 4 } } };
  assert.equal(run([[A, { state: 'ok', events: [] }]], four).status[A].state, 'ok', 'below the threshold an empty result is believed');
  // A season that is over (bonn-capitals on 2026-12-01): its dates have left the window, so nothing is missing.
  const ended = mergeRun({ results: new Map([[A, { state: 'ok', events: [] }]]), previous: prev, order, window: { from: '2026-11-01', to: '2028-01-01' }, today: '2026-12-01' });
  assert.deepEqual(ended.status[A], { state: 'ok', since: '2026-10-01', count: 0, changed: '2026-12-01' });
  assert.equal(ended.events.length, 0);
  // Counted on the dates still in the window, not on the last delivery.
  const seven = [...five, ...['f', 'g'].map((u, i) => ev(A, u, { start: `2026-11-0${7 + i}T15:00:00+01:00` }))];
  const tail = { events: seven, status: { [A]: { state: 'ok', since: '2026-10-01', count: 7 } } };
  const late = mergeRun({ results: new Map([[A, { state: 'ok', events: [] }]]), previous: tail, order, window: { from: '2026-10-12', to: '2027-12-12' }, today: '2026-11-12' });
  assert.match(late.status[A].error, /0 events after 5 /);
  assert.equal(late.events.length, 5);
  // Copies that lost a dedup contest were delivered too: six came, two are published, then nothing.
  const two = { events: five.slice(0, 2), status: { [A]: { state: 'ok', since: '2026-10-01', count: 6 } } };
  const lost = run([[A, { state: 'ok', events: [] }], [B, { state: 'ok', events: [] }]], two);
  assert.match(lost.status[A].error, /0 events after 6 /);
  assert.equal(lost.events.length, 2);
  // … but a count from before the window moved is no measure: one date of seven is left, the feed ends honestly.
  const one = [...five, ...['f', 'g'].map((u, i) => ev(A, u, { start: `2026-11-0${7 + i}T15:00:00+01:00` }))];
  const last = mergeRun({ results: new Map([[A, { state: 'ok', events: [] }]]), previous: { events: one, status: tail.status }, order, window: { from: '2026-11-08', to: '2028-01-08' }, today: '2026-12-08' });
  assert.equal(last.status[A].state, 'ok');
  assert.equal(last.events.length, 0);
  // Nothing published, nothing to keep: a source whose every date lost its contest is believed.
  const none = { events: [], status: { [A]: { state: 'ok', since: '2026-10-01', count: 6 } } };
  assert.equal(run([[A, { state: 'ok', events: [] }]], none).status[A].state, 'ok');
});

test('dates that come back under new ids are named: the mark of a feed whose UIDs do not last', () => {
  const dates = ['a', 'b', 'c'].map((u, i) => ev(A, u, { start: `2026-10-1${i}T15:00:00+02:00` }));
  const prev = { events: dates, status: { [A]: { state: 'ok', since: '2026-10-01', count: 3, changed: '2026-10-02' } } };
  const again = dates.map((e, i) => ({ ...e, id: eventId(A, `again-${i}`) }));
  const r = run([[A, { state: 'ok', events: again }]], prev);
  assert.match(r.warnings.join('\n'), /^rc-bonn-rhein-sieg\/kalender: 3 dates came back under new ids, start and title unchanged — .*set the source's uid/);
  assert.equal(r.status[A].changed, '2026-10-14', 'which is why `changed` moves with every run');
  // Two are no pattern; new dates and edited ones are ordinary news.
  assert.deepEqual(run([[A, { state: 'ok', events: again.slice(0, 2) }]], { ...prev, events: dates.slice(0, 2) }).warnings, []);
  assert.deepEqual(run([[A, { state: 'ok', events: dates }]], prev).warnings, [], 'stable ids: nothing to say');
  assert.equal(reissued([...dates, ev(A, 'd', { start: '2026-10-20T15:00:00+02:00' })], dates), 0, 'a new date');
  assert.equal(reissued(dates.map((e) => ({ ...e, title: 'Auswärtsspiel' })), dates), 0, 'the same id with another title is a modified date');
  assert.equal(reissued(again.map((e) => ({ ...e, title: 'Pokal' })), dates), 0, 'a new id with another title is a new date');
  assert.equal(reissued([again[0], dates[1], dates[2]], dates), 1, 'counted per date');
});

test('all sources failed: the previous events stay unchanged', () => {
  const prev = { events: [ev(A, 'x'), ev(P, 'p', { club: null, start: '2026-10-18T10:00:00+02:00' })], status: {} };
  const r = run([[A, { state: 'error', events: [], error: 'down' }], [P, { state: 'error', events: [], error: 'down' }]], prev, '2026-12-01');
  assert.equal(r.allFailed, true);
  assert.equal(r.events.length, 2);
  assert.match(r.warnings.join(), /all 2 sources failed/);
});

test('all sources failed: status counts what is published, past the retention too; a source switched off loses its dates', () => {
  const prev = {
    events: [ev(A, 'x'), ev(B, 'y', { start: '2026-10-18T15:00:00+02:00' }), ev(P, 'p', { club: null, start: '2026-10-19T10:00:00+02:00' })],
    status: { [A]: { state: 'error', since: '2026-10-01', count: 1 }, [B]: { state: 'ok', since: '2026-10-01', count: 1 }, [P]: { state: 'ok', since: '2026-10-01', count: 1 } },
  };
  const r = run([[A, { state: 'error', events: [], error: 'down' }], [B, { state: 'blocked', events: [], error: 'down' }], [P, { state: 'disabled', events: [] }]], prev, '2026-10-20');
  assert.equal(r.allFailed, true);
  assert.deepEqual(r.events.map((e) => e.source), [A, B], 'A is past its 7 days and stays all the same; the disabled platform goes');
  assert.equal(r.status[A].count, 1);
  assert.equal(r.status[B].count, 1);
  assert.equal(r.status[P].count, 0);
  assert.doesNotMatch(r.warnings.join(), /previous events dropped/);
  assert.match(r.warnings.join(), /kept the previous 2 events/);
});

test('previous events outside the moved window are not carried over', () => {
  const prev = { events: [ev(A, 'old', { start: '2026-08-20T15:00:00+02:00' })], status: { [A]: { state: 'ok', since: '2026-08-01', count: 1 } } };
  const r = run([[A, { state: 'error', events: [], error: 'x' }], [B, { state: 'ok', events: [] }]], prev);
  assert.equal(r.events.length, 0);
});

test('dedup: the club source beats the platform, earlier beats later, never within one source', () => {
  const club = ev(A, 'c', { title: 'Heimspiel gegen RK Heusenstamm' });
  const second = ev(B, 's', { title: 'Heimspiel RK Heusenstamm' });
  const plat = ev(P, 'p', { club: 'rc-bonn-rhein-sieg', title: 'Rugby: Heimspiel gegen den RK Heusenstamm' });
  const twin = ev(A, 'c2', { title: 'Heimspiel gegen RK Heusenstamm' });
  const other = ev(P, 'q', { club: 'rc-bonn-rhein-sieg', title: 'Kuchenverkauf' });
  const { events, dropped } = dedupe([plat, second, club, twin, other], order);
  assert.deepEqual(events.map((e) => e.id).sort(), [club.id, twin.id, other.id].sort());
  assert.equal(dropped, 2);
  // Flipped precedence keeps the platform event instead: the mutant this test exists for.
  const flipped = new Map([[P, 0], [A, 1], [B, 2]]);
  assert.ok(dedupe([plat, club], flipped).events.some((e) => e.id === club.id), 'own club source still wins over a platform');
  assert.deepEqual(dedupe([second, club], new Map([[B, 0], [A, 1]])).events.map((e) => e.id), [second.id]);
});

test('dedup needs the same club and start minute', () => {
  const club = ev(A, 'c', { title: 'Heimspiel gegen RK Heusenstamm' });
  const later = ev(P, 'p', { club: 'rc-bonn-rhein-sieg', title: 'Heimspiel gegen RK Heusenstamm', start: '2026-10-17T15:01:00+02:00' });
  const noClub = ev(P, 'n', { club: null, title: 'Heimspiel gegen RK Heusenstamm' });
  assert.equal(dedupe([club, later, noClub], order).dropped, 0);
});

test('dedup: a club-wide date filed under sonstiges still meets its platform twin', () => {
  const club = ev(A, 'c', { title: 'Sommerfest', sports: ['sonstiges'] });
  const plat = ev(P, 'p', { club: 'rc-bonn-rhein-sieg', title: 'RC Bonn Sommerfest', sports: ['rugby', 'tennis'] });
  const r = dedupe([plat, club], order);
  assert.deepEqual(r.events.map((e) => e.id), [club.id]);
  assert.equal(dedupe([club, ev(P, 'q', { club: 'rc-bonn-rhein-sieg', title: 'Heimspiel gegen RK Heusenstamm' })], order).dropped, 0, 'other titles stay apart');
});

test('dedup keeps simultaneous departments, opponents and numbered teams separate', () => {
  const owner = 'ssf-bonn';
  const match = (source, id, title, sport = 'floorball') => ev(`${owner}/${source}`, id, { club: owner, title, sports: [sport], kind: 'spiel' });
  const herren = match('herren', 'h', '4. Spieltag, SSF Dragons Bonn - Blau-Weiß 96 Schenefeld (1. FBL Herren, FD)');
  const damen = match('damen', 'd', '2. Spieltag, Floor Fighters Chemnitz - SSF Dragons Bonn (1. FBL Damen, FD)');
  const second = match('zweit', 'z', '4. Spieltag, SSF Dragons Bonn II - Blau-Weiß 96 Schenefeld (2. FBL Herren Nord/West, FD)');
  const tt = match('tt', 't', 'SSF Bonn vs TFG Nippes', 'tischtennis');
  const otherSport = match('andere', 'a', herren.title, 'handball');
  assert.equal(dedupe([herren, damen, second, tt, otherSport], new Map()).dropped, 0);
  const same = match('kopie', 'k', 'SSF Dragons Bonn vs. Blau-Weiss 96 Schenefeld');
  assert.equal(dedupe([herren, same], new Map()).dropped, 1, 'the same pairing still merges across feed formatting');
});

test('dedup: a team number, an age group and the men\'s or women\'s side keep two dates apart', () => {
  const owner = 'ssf-bonn';
  const date = (source, id, title) => ev(`${owner}/${source}`, id, { club: owner, title });
  const apart = (a, b) => dedupe([date('eins', 'a', a), date('zwei', 'b', b)], new Map()).dropped === 0;
  assert.ok(apart('Herren 1 Training', 'Herren 2 Training'), 'tokens under three characters are no overlap, but they tell teams apart');
  assert.ok(apart('Heimspiel U12', 'Heimspiel U14'));
  assert.ok(apart('Training Herren', 'Training Damen'));
  assert.ok(apart("Men's Training", "Women's Training"));
  assert.ok(apart('SSF Dragons Bonn - Blau-Weiß 96 Schenefeld (1. FBL Herren, FD)', 'SSF Dragons Bonn - Blau-Weiß 96 Schenefeld (1. FBL Damen, FD)'));
  assert.ok(!apart('Heimspiel Herren 1', 'Herren 1: Heimspiel'), 'the same team still merges');
  assert.ok(!apart('Heimspiel gegen RK Heusenstamm', 'Herren: Heimspiel gegen RK Heusenstamm'), 'a side only one title names decides nothing');
  assert.ok(!apart('Sommerfest 2026', 'Sommerfest'), 'a year is no team');
});

test('dedup: two league schedules of one club are two teams, whatever their titles', () => {
  const herren = ev('bonner-sc/spiele-herren', 'h', { club: 'bonner-sc', title: 'Bonner SC - SV Bergisch Gladbach 09' });
  const frauen = ev('bonner-sc/spiele-frauen', 'f', { club: 'bonner-sc', title: 'Bonner SC - SV Bergisch Gladbach 09' });
  const calendar = ev('bonner-sc/termine', 'c', { club: 'bonner-sc', title: 'Bonner SC - SV Bergisch Gladbach 09' });
  const kinds = new Map([['bonner-sc/spiele-herren', 'spiel'], ['bonner-sc/spiele-frauen', 'spiel']]);
  assert.equal(dedupe([herren, frauen], new Map(), kinds).dropped, 0);
  assert.equal(dedupe([herren, frauen], new Map()).dropped, 1, 'without the sources\' kinds the titles decide');
  assert.equal(dedupe([calendar, herren], new Map([['bonner-sc/termine', 0]]), kinds).dropped, 1, 'the club calendar and a schedule still merge');
  // One calendar entry stands for one of the two games, wherever the calendar ranks.
  for (const first of [['bonner-sc/termine', 'bonner-sc/spiele-herren', 'bonner-sc/spiele-frauen'], ['bonner-sc/spiele-herren', 'bonner-sc/spiele-frauen', 'bonner-sc/termine']]) {
    const out = dedupe([calendar, herren, frauen], new Map(first.map((k, i) => [k, i])), kinds);
    assert.equal(out.events.length, 2, `two games stay, ${first[0]} first`);
  }
});

test('title tokens: folded, stop words and short tokens out', () => {
  assert.deepEqual([...titleTokens('Das Fußball-Spiel gegen den FC Köln')], ['fussball', 'spiel', 'koln']);
  assert.equal(tokenOverlap('Heimspiel gegen RK Heusenstamm', 'heimspiel – heusenstamm'), 1);
  assert.equal(tokenOverlap('Training', 'Kuchenverkauf'), 0);
  assert.equal(tokenOverlap('', 'x'), 0);
});

test('switching between error and blocked keeps the outage start', () => {
  const prev = { events: [ev(A, 'x')], status: { [A]: { state: 'error', since: '2026-10-07', count: 1, error: 'HTTP 500' } } };
  const r = run([[A, { state: 'blocked', events: [], error: 'robots.txt' }], [B, { state: 'ok', events: [] }]], prev, '2026-10-15');
  assert.equal(r.status[A].since, '2026-10-07');
  assert.equal(r.events.length, 0, 'retention counts from the first failure: 8 days, dropped');
});

test('previous events are fitted to the current registry', () => {
  const known = { sportIds: new Set(['rugby', 'sonstiges']), clubIds: new Set(['rc-bonn-rhein-sieg']) };
  const prev = {
    events: [ev(A, 'kept'), ev(A, 'renamed', { sports: ['rugby-union'], start: '2026-10-18T15:00:00+02:00' }), ev('gone-club/feed', 'orphan', { start: '2026-10-19T15:00:00+02:00' })],
    status: { [A]: { state: 'ok', since: '2026-10-01', count: 2 } },
  };
  const r = mergeRun({ results: new Map([[A, { state: 'error', events: [], error: 'down' }], [B, { state: 'ok', events: [] }]]), previous: prev, order, window: WINDOW, today: '2026-10-14', known });
  assert.deepEqual(r.events.map((e) => [e.id, e.sports.join()]), [[eventId(A, 'kept'), 'rugby'], [eventId(A, 'renamed'), 'sonstiges']]);
  const outage = mergeRun({ results: new Map([[A, { state: 'error', events: [], error: 'down' }]]), previous: prev, order, window: WINDOW, today: '2026-10-14', known });
  assert.equal(outage.allFailed, true);
  assert.ok(!outage.events.some((e) => e.source === 'gone-club/feed'), 'a removed source never comes back, not even in an outage');
});

test('a retained multi-day event that began before the window stays while it lasts into it', () => {
  const camp = ev(A, 'camp', { start: '2026-08-30T10:00:00+02:00', end: '2026-09-03T16:00:00+02:00' });
  const prev = { events: [camp], status: { [A]: { state: 'ok', since: '2026-08-01', count: 1 } } };
  const r = run([[A, { state: 'error', events: [], error: 'down' }], [B, { state: 'ok', events: [] }]], prev);
  assert.deepEqual(r.events.map((e) => e.id), [camp.id]);
});

test('a date that only entered the window this month is not news; a disabled source carries no changed', () => {
  const future = ev(A, 'f', { start: '2027-11-05T15:00:00+01:00' });
  assert.deepEqual(newsOf([ev(A, 'x'), future], [ev(A, 'x')], '2027-11-01'), { added: 0, modified: 0 });
  assert.deepEqual(newsOf([ev(A, 'x'), future], [ev(A, 'x')]), { added: 1, modified: 0 });
  const prev = { events: [ev(A, 'x')], status: { [A]: { state: 'ok', since: '2026-10-01', count: 1, changed: '2026-10-03' }, [P]: { state: 'ok', since: '2026-10-01', count: 0, changed: '2026-10-03' } }, window: { from: '2026-09-01', to: '2027-11-01' } };
  const moved = mergeRun({ results: new Map([[A, { state: 'ok', events: [ev(A, 'x'), future] }], [P, { state: 'disabled', events: [] }]]), previous: prev, order, window: { from: '2026-10-01', to: '2027-12-01' }, today: '2026-11-02' });
  assert.equal(moved.status[A].changed, '2026-10-03');
  assert.deepEqual(moved.status[P], { state: 'disabled', since: '2026-11-02', count: 0 });
});

test('news is measured on the published events: a copy that loses dedup every run is never new', () => {
  const own = ev(A, 'own', { title: 'Heimspiel gegen Köln' });
  const copy = ev(P, 'copy', { club: 'rc-bonn-rhein-sieg', title: 'Heimspiel gegen Köln' });
  const first = run([[A, { state: 'ok', events: [own] }], [P, { state: 'ok', events: [copy] }]], null);
  assert.equal(first.dropped, 1);
  assert.deepEqual(first.events.map((e) => e.source), [A]);
  const prev = { events: first.events, status: first.status };
  const second = mergeRun({ results: new Map([[A, { state: 'ok', events: [own] }], [P, { state: 'ok', events: [copy] }]]), previous: prev, order, window: WINDOW, today: '2026-10-15' });
  assert.deepEqual(second.news[P], { added: 0, modified: 0 });
  assert.equal(second.status[P].changed, '2026-10-14');
  assert.deepEqual(second.status, first.status);
});
