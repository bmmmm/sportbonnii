// Event kinds: the title classifier, the source's fallback kind, the data
// contract, the upgrade of a previous state published before `kind`/`home`, and the
// kind in the feed's CATEGORIES.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eventKind, normalizeEvent, buildContext } from '../pipeline/model.mjs';
import { acceptPrevious, upgradeLegacyEvent, refreshEvent } from '../pipeline/run.mjs';
import { checkEvent, checkSiteData, EVENT_KEYS } from '../pipeline/contract.mjs';
import { veventLines } from '../site/ics.js';
import { KIND_IDS } from '../site/kinds.js';

const fixture = (n) => readFileSync(new URL(`./fixtures/site-data/${n}`, import.meta.url), 'utf8');
const snapshot = JSON.parse(fixture('events.json'));
const status = JSON.parse(fixture('status.json'));

// Real titles from the club feeds and bonn.jetzt.
const TITLES = [
  ['Training Herren', 'training'],
  ['U16 Gym', 'training'],
  ['Lauftreff im Rheinauenpark', 'training'],
  ['Trainingslager Jugend', 'training'],
  ['Gamecocks Probetraining für Einsteiger*innen', 'training'],
  ['Rugby Tryouts', 'training'],
  ['Heimspiel gegen RK Heusenstamm', 'spiel'],
  ['Kreisliga A: BSV Roleber – SV Beuel 06', 'spiel'],
  ['Hockey: 1. Damen – RTHC Leverkusen', 'spiel'],
  ['Jugendturnier U12', 'spiel'],
  ["Women's 7s Herbstpokal in Düsseldorf", 'spiel'],
  ['BONNER JSG vs. HC WEIDEN 2', 'spiel'],
  ['Goalball Spieltag', 'spiel'],
  ['Herbst: Fußballcamp', 'veranstaltung'],
  ['Weihnachtsfeier', 'veranstaltung'],
  ['Spielplatzfest', 'veranstaltung'],
  ['Trainerfortbildung', 'veranstaltung'],
  ['Treffen der Abteilungsleiter', 'veranstaltung'],
  // live 2026-10-15 (RCBRS, Rheinos, bonn.jetzt)
  ['U12-U18 Activate & Touch', 'training'],
  ['BIS Sportshall', 'training'],
  ['European Games', 'veranstaltung'],
  ['Rennradeln nach Feierabend', 'veranstaltung'],
  // the gaps: social meetings, celebrations and board games are no training or match
  ['Jugendtreff im Clubhaus', 'veranstaltung'],
  ['Seniorentreff', 'veranstaltung'],
  ['Brettspiele-Abend', 'veranstaltung'],
  ['Pokalübergabe im Rathaus', 'veranstaltung'],
  ['Meisterschaftsfeier der 1. Herren', 'veranstaltung'],
  ['Saisonabschlussfeier mit Turnier', 'veranstaltung'],
  ['Feierabendliga Spieltag', 'spiel'],
  ['Feiertagsturnier', 'spiel'],
  ['Feierabend-Cup', 'spiel'],
  ['Yoga gegen Rückenschmerzen', 'veranstaltung'],
  ['Sport gegen Gewalt', 'veranstaltung'],
  ['Damen gegen den 1. FC Köln', 'spiel'],
  ['Friendly gegen Essen/Düsseldorf', 'spiel'],
  ['Herren gegen die Münster Blackhawks', 'spiel'],
  ['U16 gegen Köln', 'spiel'],
  ['Abschluss gegen Bonner SC', 'spiel'],
  ['gegen ESV Bonn', 'spiel'],
  ['Laufen gegen Krebs', 'veranstaltung'],
  ['Herren gegen Blau-Weiß Beuel', 'spiel'],
  ['Abschluss gegen Eintracht Bonn', 'spiel'],
  ['Treffen gegen 19 Uhr', 'veranstaltung'],
  ['Abholung gegen 18:30 Uhr', 'veranstaltung'],
  ['Spendenaktion gegen TV-Spot', 'veranstaltung'],
  ['Elterntreff', 'veranstaltung'],
  ['Jugendtreff, danach Lauftreff', 'training'],
  ['Board Game Night', 'veranstaltung'],
  ['Spieleabend im Clubhaus', 'veranstaltung'],
  ['Spiele-Abend', 'veranstaltung'],
  ['Spiele-Nachmittag im Clubhaus', 'veranstaltung'],
  ['Kartenspiel-Abend', 'veranstaltung'],
  ['Gesellschaftsspiele im Clubhaus', 'veranstaltung'],
  ['Spieletreff', 'veranstaltung'],
  ['Spiele-Treff für alle', 'veranstaltung'],
  ['Freundschaftsspiele', 'spiel'],
  ['Spiele der 1. Herren', 'spiel'],
  ['Spiele - Abendprogramm folgt', 'spiel'],
  ['Feierstunde zum Pokalsieg', 'veranstaltung'],
  ['Wir feiern den Pokalsieg', 'veranstaltung'],
  ['U14 Game Day', 'spiel'],
  ['Match: Bonn Gamecocks – Cologne Falcons', 'spiel'],
  ['Herren gegen TuS Pützchen', 'spiel'],
  ['Ligatermin Damen', 'spiel'],
  ['Halbfinale Kreispokal', 'spiel'],
  ['Finale', 'spiel'],
  ['Team Practice', 'training'],
  // review of b343c19: a time without "Uhr", a club after a hyphen, a club name that is a noun, feiern vs -spiel
  ['Treffen gegen 18:30, danach Grillen', 'veranstaltung'],
  ['Abfahrt gegen 18.30h', 'veranstaltung'],
  ['Herren gegen TuS-Pützchen', 'spiel'],
  ['Abschluss gegen TuS-Pützchen', 'spiel'],
  ['Demo gegen FC-Fans', 'veranstaltung'],
  ['Demo gegen die Union', 'veranstaltung'],
  ['Kampf gegen Eintracht?', 'veranstaltung'],
  ['Abschluss gegen Union Berlin', 'spiel'],
  ['Protest gegen Union und SPD', 'veranstaltung'],
  ['Protest gegen Unionspolitik', 'veranstaltung'],
  ['Infoabend gegen Union Investment', 'veranstaltung'],
  ['Kampagne gegen Union Versicherung', 'veranstaltung'],
  ['Aktion gegen Union Kooperation', 'veranstaltung'],
  ['Demo gegen Union Sicherheit', 'veranstaltung'],
  ['Infoabend gegen Union Gerechtigkeit', 'veranstaltung'],
  ['Vortrag gegen Union Populismus', 'veranstaltung'],
  ['Abschluss gegen Union Grafschaft', 'spiel'],
  ['Abschluss gegen Fortuna Sittard', 'spiel'],
  ['Wir feiern 100 Jahre – Jubiläumsspiel', 'spiel'],
  ['Wir feiern mit einem Brettspiel', 'veranstaltung'],
  ['Jubiläumsfeier mit Jubiläumsspiel', 'veranstaltung'],
  ['Wir feiern mit Spiel und Spaß', 'veranstaltung'],
  // live 2026-11-30 (BTHV): a card game is no match either; skating is a sport
  ['Doppelkopf Turnier', 'veranstaltung'],
  ['Skatturnier im Clubhaus', 'veranstaltung'],
  ['Preisskat', 'veranstaltung'],
  ['Muskat-Cup der Herren', 'spiel'],
  ['Skaterhockey-Turnier', 'spiel'],
  ['Inline-Skating Cup', 'spiel'],
  // a Treff is a training only with a sport before it
  ['Lauf-Treff am Rhein', 'training'],
  ['Radtreff', 'training'],
  ['Rennradtreff Kottenforst', 'training'],
  ['Schwimmtreff', 'training'],
  ['Nordic-Walking-Treff', 'training'],
  ['Wandertreff Siebengebirge', 'training'],
  ['Radlertreff', 'training'],
  ['MTB-Treff', 'training'],
  ['Volleyballtreff für alle', 'training'],
  ['Lauf- und Radtreff', 'training'],
  ['Frauentreff', 'veranstaltung'],
  ['Fantreff vor dem Stadion', 'veranstaltung'],
  ['Stammtischtreff', 'veranstaltung'],
  ['Neumitglieder-Treff', 'veranstaltung'],
  ['Ehrenamtstreff im Clubhaus', 'veranstaltung'],
  ['Kaffeetreff', 'veranstaltung'],
  ['Trainertreff', 'veranstaltung'],
  ['Kameradentreff', 'veranstaltung'],
  ['Treff der Abteilungen', 'veranstaltung'],
  ['Fantreff zum Pokalspiel', 'veranstaltung'], // the veto: a social Treff beside a match is no match
];

test('eventKind: real titles', () => {
  const wrong = TITLES.filter(([title, kind]) => eventKind(title) !== kind).map(([title, kind]) => `${title}: ${eventKind(title)}, want ${kind}`);
  assert.deepEqual(wrong, []);
  for (const [, kind] of TITLES) assert.ok(KIND_IDS.includes(kind));
});

test('eventKind: the celebration veto beats a source kind', () => {
  assert.equal(eventKind('Weihnachtsfeier', [], { kind: 'spiel' }), 'veranstaltung');
  assert.equal(eventKind('Saisonabschluss', [], { kind: 'spiel' }), 'spiel', 'no veto word: the source kind');
});

test('eventKind: training beats a match word; tags count like the title', () => {
  assert.equal(eventKind('Trainingsspiel gegen Köln'), 'training');
  assert.equal(eventKind('Dienstag 19 Uhr', ['Training']), 'training');
  assert.equal(eventKind('Samstag', ['Liga']), 'spiel');
});

test('eventKind: the source kind applies only when title and tags name none', () => {
  assert.equal(eventKind('Rheinaue, 18 Uhr', [], { kind: 'training' }), 'training');
  assert.equal(eventKind('Heimspiel', [], { kind: 'training' }), 'spiel');
  assert.equal(eventKind('Training', [], { kind: 'spiel' }), 'training');
  assert.equal(eventKind('Sommerfest', [], { id: 'x' }), 'veranstaltung');
  assert.equal(eventKind('Sommerfest', [], null), 'veranstaltung');
});

test('contract: kind is one of the kinds, in its place', () => {
  const e = snapshot.events[0];
  assert.deepEqual(checkEvent(e), []);
  assert.match(checkEvent({ ...e, kind: 'match' }).join('\n'), /kind must be one of spiel, training, veranstaltung/);
  assert.match(checkEvent({ ...e, home: 'yes' }).join('\n'), /home must be true, false or null/);
  assert.match(checkEvent({ ...e, kind: 'training', home: true }).join('\n'), /only a game/);
  const game = snapshot.events.find((x) => x.kind === 'spiel');
  assert.deepEqual(checkEvent({ ...game, home: false }), []);
  assert.deepEqual(checkEvent({ ...game, home: null }), []);
  const { kind, ...withoutKind } = e;
  assert.match(checkEvent(withoutKind).join('\n'), /kind must be one of/);
  assert.match(checkEvent(withoutKind).join('\n'), /keys must be exactly/);
  const texts = Object.fromEntries(['events.json', 'status.json', 'clubs.json', 'sports.json', 'meta.json'].map((n) => [n, fixture(n)]));
  assert.deepEqual(checkSiteData(texts), []);
  const bad = texts['events.json'].replace('"kind":"training"', '"kind":"match"');
  assert.notEqual(bad, texts['events.json']);
  assert.match(checkSiteData({ ...texts, 'events.json': bad }).join('\n'), /kind must be/);
});

test('legacy: a previous state without kind or home is accepted and gets both back', () => {
  const clubsById = new Map(JSON.parse(fixture('clubs.json')).clubs.map((c) => [c.id, c]));
  const legacy = { ...snapshot, events: snapshot.events.map(({ kind, home, ...e }) => e) };
  const ok = acceptPrevious(legacy, status, null, clubsById);
  assert.ok(ok, 'the previous state survives the upgrade');
  // The snapshot's kinds and home flags were set from titles and places alone, so the upgrade restores it exactly.
  assert.deepEqual(ok.events, snapshot.events);
  for (const e of ok.events) assert.equal(Object.keys(e).join(), [...EVENT_KEYS, ...(e.age ? ['age'] : []), ...(e.timeUnknown ? ['timeUnknown'] : [])].join());
  const withKind = { ...snapshot, events: snapshot.events.map(({ home, ...e }) => e) };
  assert.deepEqual(acceptPrevious(withKind, status, null, clubsById).events, snapshot.events, 'a state with kind but without home gets home');
  assert.equal(acceptPrevious(snapshot, status).events.length, snapshot.events.length, 'a current state passes unchanged');
  // Home from a club venue alone (street and number, no Bonn, no postcode) needs the clubs.
  const atVenue = { ...legacy.events[0], club: 'rc-bonn-rhein-sieg', title: 'Ligaspiel: Herren gegen RK Köln', location: 'Martin-Luther-King-Str. 22' };
  assert.equal(upgradeLegacyEvent(atVenue, clubsById).kind, 'spiel');
  assert.equal(upgradeLegacyEvent(atVenue, clubsById).home, true, 'the club venue makes it a home game');
  assert.equal(upgradeLegacyEvent(atVenue).home, null, 'without the clubs nothing says');
  const odd = { ...legacy.events[0], extra: 1 };
  assert.equal(upgradeLegacyEvent(odd), odd, 'only the exact legacy shapes are upgraded');
  // A key no build of ours knows is dropped on reading a previous state (contract.mjs knownEvent), so such an event is upgraded like any other …
  assert.deepEqual(acceptPrevious({ ...legacy, events: [odd] }, status, null, clubsById).events, [snapshot.events[0]]);
  // … and anything else still fails the shape check.
  const { status: gone, ...short } = legacy.events[0];
  assert.ok(gone);
  assert.equal(acceptPrevious({ ...legacy, events: [short] }, status), null, 'a legacy event that lacks another key is refused');
  assert.equal(acceptPrevious({ ...legacy, events: [{ ...legacy.events[0], id: 'x' }] }, status), null);
});

test('feed: CATEGORIES carry the sports, then the kind', () => {
  const opts = { dtstamp: '20260901T000000Z', labels: { rugby: 'Rugby' } };
  const training = snapshot.events.find((e) => e.title === 'Training Herren');
  assert.ok(veventLines(training, opts).includes('CATEGORIES:Rugby,Training'));
  assert.ok(veventLines({ ...training, kind: 'spiel' }, opts).includes('CATEGORIES:Rugby,Spiel'));
  assert.ok(veventLines({ ...training, kind: 'veranstaltung' }, opts).includes('CATEGORIES:Rugby,Veranstaltung'));
});

test('refresh: a previous event is classified again under today\'s rules, title first', () => {
  const clubsById = new Map(JSON.parse(fixture('clubs.json')).clubs.map((c) => [c.id, c]));
  for (const e of snapshot.events) assert.equal(refreshEvent(e, clubsById), e, `${e.title} is as today's rules make it`);
  const e = snapshot.events.find((x) => x.kind === 'training');
  const at = (over) => refreshEvent({ ...e, ...over }, clubsById);
  assert.equal(at({ title: 'Training Herren', kind: 'spiel', home: true }).kind, 'training', 'a kind the title decides replaces a lower one');
  assert.equal(at({ title: 'Training Herren', kind: 'spiel', home: true }).home, null, 'and home follows');
  assert.equal(at({ title: 'Weihnachtsfeier', kind: 'spiel', home: true }).kind, 'veranstaltung');
  assert.equal(at({ title: 'Heimspiel gegen X', kind: 'training' }).kind, 'training', 'a training tag outranks the title');
  assert.equal(at({ title: 'Heimspiel gegen X', kind: 'veranstaltung', home: null }).kind, 'veranstaltung', 'so does a celebration tag');
  assert.equal(at({ title: 'Weihnachtsfeier', kind: 'training' }).kind, 'training');
  // A tag that decided the kind stays decisive: a fresh run and the refresh agree.
  const ctx = buildContext({ sports: [{ id: 'rugby', label: 'Rugby' }], clubs: [] });
  const fresh = normalizeEvent({ uid: 'u', title: 'Heimspiel Vorbereitung', tags: ['Training'], startMs: Date.parse('2026-10-20T17:00:00Z') },
    { owner: { id: 'c', sports: ['rugby'] }, kind: 'club', source: { id: 's' }, ctx, window: { from: '2026-10-01', to: '2026-11-01' } });
  assert.equal(fresh.kind, 'training');
  assert.equal(refreshEvent(fresh), fresh, 'the refresh keeps the tag-made kind');
  assert.equal(at({ title: 'Saisonstart', kind: 'training' }).kind, 'training', 'a title that decides nothing keeps the old kind');
  assert.equal(at({ title: 'Saisonstart', kind: 'spiel', home: false, location: null }).home, null, 'home is derived again');
  assert.deepEqual(Object.keys(at({ title: 'Heimspiel gegen X', kind: 'veranstaltung', home: null })), EVENT_KEYS, 'keys stay in contract order');
  const club = [...clubsById.values()].find((c) => c.venues?.length);
  assert.equal(at({ title: 'Liga', kind: 'spiel', home: null, club: club.id, location: club.venues[0].name }).home, true, 'the club venue counts');
  assert.equal(at({ title: 'Training fällt aus' }).status, 'cancelled', 'a cancel word cancels');
  assert.equal(at({ title: 'Training entfällt nicht', status: 'cancelled' }).status, 'cancelled', 'a cancellation is never lifted (the feed may have set it)');
  assert.equal(at({ title: 'Training entfällt nicht' }).status, 'confirmed', 'a negated cancel word cancels nothing');
  assert.equal(at({ title: 'Training', status: 'cancelled' }).status, 'cancelled', 'a cancelled status from the feed stays');
  assert.equal(at({ title: 'Cancelled! Men\'s Training' }).status, 'cancelled');
  assert.equal(at({ title: 'Home vs. Essen (postponed from 12 Oct)', kind: 'spiel', home: true }).status, 'confirmed');
});

test('refresh: a title an earlier build kept with its feed furniture comes out as a fresh run writes it', () => {
  const ctx = buildContext({ sports: [{ id: 'fussball', label: 'Fußball' }], clubs: [] });
  const owner = { id: 'c', name: 'Bonner SC', sports: ['fussball'] };
  for (const title of ['⚽️ Bonner SC - SV Rödinghausen', 'Bonner SC-Telekom Baskets Bonn 5, 107B611 (SpNr. 3)', '⚽️ Training fällt aus', 'Heimspiel']) {
    const fresh = normalizeEvent({ uid: 'u', title, startMs: Date.parse('2026-10-20T17:00:00Z') },
      { owner, kind: 'club', source: { id: 's', kind: 'spiel' }, ctx, window: { from: '2026-10-01', to: '2026-11-01' } });
    const clubs = new Map([['c', owner]]);
    assert.deepEqual(refreshEvent({ ...fresh, title }, clubs), fresh, title);
    assert.equal(refreshEvent(fresh, clubs), fresh, `${title}: a tidy title is left alone`);
  }
});
