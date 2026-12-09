// normalizeEvent: times, caps, exclude, sports and clubs; text helpers; tz.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeEvent, buildContext, eventId, clip, fold, clubByAlias, homeGame, tidyTitle } from '../pipeline/model.mjs';
import { htmlToText, singleLineText, decodeEntities, safeHttpUrl } from '../pipeline/text.mjs';
import { toBerlinIso, zonedToUtc, berlinDate, addMonths } from '../pipeline/tz.mjs';
import { windowFor } from '../pipeline/run.mjs';
import { loadRegistry } from '../pipeline/registry.mjs';
import { checkEvent } from '../pipeline/contract.mjs';
import { venueIndex } from '../site/venue.js';

const registry = await loadRegistry();
const ctx = buildContext(registry);
const WINDOW = { from: '2026-09-01', to: '2027-11-01' };
const club = registry.clubs.find((c) => c.id === 'bonner-thv');
const platform = registry.platforms[0];
const clubSource = { id: 'termine', type: 'ical', url: 'https://x.example/t.ics' };
const ms = (iso) => Date.parse(iso);
const raw = (o) => ({ uid: 'u1', recurrenceId: '', title: 'Training', description: '', allDay: false, startMs: ms('2026-10-20T17:00:00Z'), endMs: ms('2026-10-20T18:30:00Z'), location: null, url: null, status: 'confirmed', tags: [], ...o });
const asClub = (o, source = clubSource) => normalizeEvent(raw(o), { owner: club, kind: 'club', source, ctx, window: WINDOW });
const asPlatform = (o) => normalizeEvent(raw(o), { owner: platform, kind: 'platform', source: platform.sources[0], ctx, window: WINDOW });

test('exclude: a text anywhere, or =text for a whole title or tag', () => {
  const src = (exclude) => ({ ...clubSource, exclude });
  assert.equal(asClub({ title: 'Halle gesperrt 27.-29.11.' }, src(['Halle gesperrt'])), null);
  assert.equal(asClub({ title: 'Sommerferien', tags: ['Ferien'] }, src(['=Ferien'])), null, 'a whole tag');
  assert.equal(asClub({ title: 'Herbstferien' }, src(['=herbstferien'])), null, 'a whole title, case folded');
  assert.ok(asClub({ title: 'Training in den Sommerferien', tags: ['Training'] }, src(['=Ferien', '=Sommerferien'])), 'not a part of the title');
  assert.ok(asClub({ title: 'Camp', tags: ['Ferienprogramm'] }, src(['=Ferien'])), 'not a part of a tag');
});

test('a league feed only imports pairings that name the club, then applies exclusions', () => {
  const source = { ...clubSource, include: ['Dragons Bonn'], exclude: ['platzhalter'] };
  assert.ok(asClub({ title: 'SSF Dragons Bonn II - Frankfurt Falcons' }, source));
  assert.ok(asClub({ title: 'Spiel', tags: ['SSF Dragons Bonn'] }, source));
  assert.equal(asClub({ title: 'Leipzig - Berlin' }, source), null);
  assert.equal(asClub({ title: 'SSF Dragons Bonn - Platzhalter' }, source), null);
});

test('a title that calls the date off marks it cancelled', () => {
  assert.equal(asClub({ title: 'Training fällt aus' }).status, 'cancelled');
  assert.equal(asClub({ title: 'Jugendtraining entfällt' }).status, 'cancelled');
  assert.equal(asClub({ title: 'Turnier ABGESAGT' }).status, 'cancelled');
  assert.equal(asClub({ title: 'Training' }).status, 'confirmed');
  assert.equal(asClub({ title: 'Abgesagte Termine nachholen' }).status, 'confirmed', 'whole words only');
  assert.equal(asClub({ title: 'Training', status: 'cancelled' }).status, 'cancelled', 'the feed\'s own status still counts');
  assert.equal(asClub({ title: 'Training entfällt nicht' }).status, 'confirmed', 'negated');
  assert.equal(asClub({ title: 'Spiel (ursprünglich abgesagt)' }).status, 'confirmed', 'looking back');
  assert.equal(asClub({ title: 'Termin nicht abgesagt' }).status, 'confirmed');
  assert.equal(asClub({ title: 'Nachholspiel gegen TuS Pützchen abgesagt' }).status, 'cancelled', 'a replay can be called off');
  assert.equal(asClub({ title: 'Training für Nicht-Schwimmer fällt aus' }).status, 'cancelled', 'nicht elsewhere in the title');
  assert.equal(asClub({ title: 'Training (ursprünglich 18 Uhr) fällt aus' }).status, 'cancelled', 'ursprünglich elsewhere');
  // English calendars (live 2026-11-30, RCBRS): a postponed date does not take place, its new one does.
  assert.equal(asClub({ title: 'Cancelled! Men\'s Training' }).status, 'cancelled');
  assert.equal(asClub({ title: 'Game canceled' }).status, 'cancelled', 'one l too');
  assert.equal(asClub({ title: 'POSTPONED to 2027: Men\'s Regionalliga Home vs. Essen' }).status, 'cancelled');
  assert.equal(asClub({ title: 'POSTPONED: Men\'s Regionalliga Away in Ruhrpott' }).status, 'cancelled');
  assert.equal(asClub({ title: 'Men\'s Regionalliga Home vs. Essen (rescheduled)' }).status, 'confirmed');
  assert.equal(asClub({ title: 'Home vs. Essen (postponed from 12 Oct)' }).status, 'confirmed', 'the new date');
  assert.equal(asClub({ title: 'Training not cancelled' }).status, 'confirmed', 'negated');
  assert.equal(asClub({ title: 'Game not postponed' }).status, 'confirmed');
  assert.equal(asClub({ title: 'Home vs. Essen (postponed – from 12 Oct)' }).status, 'confirmed', 'whatever stands before "from"');
  assert.equal(asClub({ title: 'Training nicht cancelled' }).status, 'confirmed', 'a German negation of the English word');
  assert.equal(asClub({ title: 'Unabgesagt: Training' }).status, 'confirmed', 'whole words only, at the start too');
});

test('title: feed furniture goes from both ends; the id and what is read from the title stay', () => {
  const fupa = asClub({ title: '⚽️ SV Ennert 1911 - Bonner SV Roleber' });
  assert.equal(fupa.title, 'SV Ennert 1911 - Bonner SV Roleber');
  assert.equal(fupa.id, asClub({ title: 'SV Ennert 1911 - Bonner SV Roleber' }).id, 'the id is the uid\'s');
  const dbb = asClub({ title: 'Bonner SV Roleber-Telekom Baskets Bonn 5, 107B611 (SpNr. 3)' });
  assert.equal(dbb.title, 'Bonner SV Roleber-Telekom Baskets Bonn 5');
  assert.equal(dbb.kind, 'veranstaltung', 'the match code names no kind (the DBB source carries it)');
  // A league or team tag is content.
  for (const t of ['SSF Dragons Bonn - ETV Hamburg (1. FBL Damen, FD)', 'TTC BW Brühl-Vochem - SSF Bonn (ELL)', '1. FC Köln II - Bonner SC 2:0', 'U12, 3 gegen 3 (Halle)']) assert.equal(tidyTitle(t), t);
  assert.equal(asClub({ title: '⚽️' }).title, '⚽️', 'a title that is nothing else stays');
  // A skin tone belongs to its emoji, and so does the separator a feed sets after it.
  assert.equal(tidyTitle('🤾🏽 HSG Geislar - TV Palmersheim'), 'HSG Geislar - TV Palmersheim');
  assert.equal(tidyTitle('⚽️ – Bonner SC - SV Rödinghausen'), 'Bonner SC - SV Rödinghausen');
  assert.equal(tidyTitle('🏀: Training'), 'Training');
  for (const t of ['– Training', '- A - B', 'A - B ⚽️', '1. Herren – ⚽️']) assert.equal(tidyTitle(t), t, 'without a leading emoji nothing goes');
  for (const t of ['⚽️ A - B', '⚽️⚽️  A - B', '⚽️ – ⚽️ A', '⚽️ - - A', '🤾🏽: A', '⚽️ –', 'A-B , 107B611 (SpNr. 3)', 'A-B, 107B611 (SpNr. 3), 107B612 (SpNr. 4)', '⚽️']) {
    assert.equal(tidyTitle(tidyTitle(t)), tidyTitle(t), `${t}: tidying a tidy title changes nothing`);
  }
  // include and exclude read the published title, as the replay over kept events does.
  assert.equal(asClub({ title: '🏖️ Ferien' }, { ...clubSource, exclude: ['=Ferien'] }), null);
  assert.ok(asClub({ title: '⚽️ Bonner SC - SV Rödinghausen' }, { ...clubSource, include: ['Bonner SC'] }));
  const long = asClub({ title: `⚽️ ${'Wort '.repeat(80)}` });
  assert.ok(long.title.startsWith('Wort') && long.title.endsWith('…') && long.title.length <= 200, 'clipped, then tidied');
});

test('a title can call the date off with a split verb, a noun or „Kein Training"', () => {
  const status = (title) => asClub({ title }).status;
  for (const t of ['Training fällt heute aus', 'Fällt wegen Hallensperrung aus', 'Training ausgefallen', 'Ausfall: Training', 'Trainingsausfall', 'Kein Training (Hallensperrung)']) {
    assert.equal(status(t), 'cancelled', t);
  }
  for (const t of ['Training fällt heute nicht aus', 'Ausfallschritt-Workshop', 'Ausgefallene Kostüme gesucht', 'Der Vorhang fällt. Party aus Anlass des Jubiläums']) {
    assert.equal(status(t), 'confirmed', t);
  }
  // „Kein Training" as the clubs also write it; no other word that starts with it.
  for (const t of ['Kein Trainingsbetrieb (Herbstferien)', 'Kein Trainingsbetrieb', 'Kein Trainings- und Spielbetrieb', 'Kein Spiel- und Trainingsbetrieb in den Ferien']) assert.equal(status(t), 'cancelled', t);
  // The noun „Absage" where it stands for the date — at the title's start or end —, not where it asks for an answer.
  for (const t of ['ABSAGE Heimspiel gegen TV Beuel', 'Absage: Training', 'Heimspiel – Absage', 'Training (Absage)', 'Absage', 'Absage!!! Lauftreff']) {
    assert.equal(status(t), 'cancelled', t);
  }
  for (const t of ['Absagen bitte bis Freitag', 'Absage bis Freitag an den Trainer', 'Absage bitte per WhatsApp', 'Training: Zu- oder Absage bis Mittwoch',
    'Zusage/Absage Weihnachtsfeier', 'Weihnachtsfeier: Zu-/Absage', 'Um Absage wird gebeten', 'Training - Absage bis 12 Uhr möglich', 'Weihnachtsfeier (Absage bis 1.12.)',
    'Heimspiel - keine Absage', 'Absagefrist Trainingslager']) {
    assert.equal(status(t), 'confirmed', t);
  }
  // … nor where the words after it ask for one, whatever the first of them is.
  for (const t of ['Absage-Frist beachten: Turnier', 'Absage möglich bis 1.12.: Turnier', 'Absage der Teilnahme bitte an Trainer', 'Absage rechtzeitig per Mail: Sommerfest',
    'Absage spätestens Freitag']) {
    assert.equal(status(t), 'confirmed', t);
  }
  for (const t of ['Absage Training 24.12.', 'Training – Absage', 'Absage des Heimspiels am Samstag', 'Absage - Training', 'Absage Training bis auf Weiteres', 'Absage: Training bis Freitag']) {
    assert.equal(status(t), 'cancelled', t);
  }
  // A request word asks only right after the noun: further on it belongs to the date called off.
  for (const t of ['Absage Training bis Ende Januar', 'Absage Training bis 15.1.', 'Absage Jugendtraining bis Ostern', 'Absage aller Trainings bis Ende der Ferien',
    'Absage Training wegen Hallensperrung bis 10.1.', 'Absage Heimspiel – Teilnahme der Gäste nicht möglich']) {
    assert.equal(status(t), 'cancelled', `${t} (was confirmed: a request word anywhere up to a colon asked)`);
  }
  for (const t of ['Zu- oder Absage bis Mittwoch', 'Absage bis Mittwoch']) assert.equal(status(t), 'confirmed', t);
  for (const t of ['Kein Trainingslager ohne Anmeldung', 'Keine Trainingspause in den Ferien', 'Trainingsbetrieb ab 7. Januar']) assert.equal(status(t), 'confirmed', t);
  // The day it falls on has dots of its own; a sentence that ends between the halves still parts them.
  for (const t of ['Training fällt am 24.12. aus', 'Training fällt am 24.12.2026 aus', 'Training fällt vom 22.12. bis 6.1. aus', 'Training fällt am 24. Dezember aus',
    'Das Training fällt am 3. Advent aus', 'Training fällt am Mo., 5.1. aus', 'Training fällt wg. Hallensperrung aus', 'Training fällt am 24.12 aus', 'Training fällt vom 24.-26.12. aus',
    'Training fällt am 24./25.12. aus', 'Training fällt am 24. Dez. aus', 'Training fällt am 3. Jan. 2027 aus']) {
    assert.equal(status(t), 'cancelled', t);
  }
  for (const t of ['Training fällt am 24.12. nicht aus', 'Die Entscheidung fällt. Am 24.12. gehen wir aus', 'Entscheidung fällt am Abend. Wir gehen aus',
    'Der Startschuss fällt um 10 Uhr. Anmeldung aus dem Vorjahr gilt', 'Der Vorhang fällt. Party aus Anlass des Jubiläums',
    'Die Entscheidung fällt im Dez. nicht aus dem Bauch']) {
    assert.equal(status(t), 'confirmed', t);
  }
});

test('foreign text has an end: a place is cut, an endless link dropped, no character halved', () => {
  const e = asClub({ location: 'x'.repeat(20_000), url: `https://x.example/${'a'.repeat(20_000)}` });
  assert.equal(e.location.length, 300);
  assert.equal(e.url, null);
  assert.deepEqual(checkEvent(e, 'e'), []);
  assert.notDeepEqual(checkEvent({ ...e, location: 'x'.repeat(301) }, 'e'), []);
  assert.notDeepEqual(checkEvent({ ...e, url: `https://x.example/${'a'.repeat(2000)}` }, 'e'), []);
  assert.equal(clip(`${'a'.repeat(198)}🏀🏀`, 200), `${'a'.repeat(198)}…`, 'the cut falls before the emoji, not inside it');
});

test('location: a part another one already says goes — as whole words, not as letters', () => {
  const loc = (location) => asClub({ location }).location;
  assert.equal(loc('Bonner Talweg 5, Bonn'), 'Bonner Talweg 5, Bonn');
  assert.equal(loc('Bonner Straße 5, 53113, Bonn'), 'Bonner Straße 5, 53113 Bonn');
  assert.equal(loc('Kölnstraße 250, Köln'), 'Kölnstraße 250, Köln');
  assert.equal(loc('Sporthalle, 53113 Bonn, Bonn'), 'Sporthalle, 53113 Bonn');
});

test('location: geocoder tails go, with a hyphen or without', () => {
  assert.equal(asClub({ location: 'Schulzentrum Much, Fritz-Wilhelm-Straße, Nordrhein Westfalen' }).location, 'Schulzentrum Much, Fritz-Wilhelm-Straße');
  assert.equal(asClub({ location: 'Sportpark Nord, 53117, Bonn, Nordrhein-Westfalen, Deutschland' }).location, 'Sportpark Nord, 53117 Bonn');
});

test('location: only as many parts are read as the five kept ones can need', () => {
  // Every part was compared with every part before it: 10 000 of them took half a minute.
  const started = performance.now();
  const parts = Array.from({ length: 10_000 }, (_, i) => `Platz ${i}`);
  assert.equal(asClub({ location: parts.join(', ') }).location, parts.slice(0, 5).join(', '));
  assert.equal(asClub({ location: `Halle, ${'Halle, Deutschland, '.repeat(5_000)}53117, Bonn` }).location, 'Halle, 53117 Bonn', 'a part that is dropped is not counted');
  assert.equal(asClub({ location: 'A, 11111, 22222, 33333, 44444, B, C, D, 53117, Bonn, E' }).location, 'A, 44444 B, C, D, 53117 Bonn', 'postcodes that drop out leave room');
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});

test('location: a place in capitals throughout is set in title case; codes, mixed text, home and the venue stay', () => {
  const loc = (location) => asClub({ location }).location;
  assert.equal(loc('SPORTANLAGE AM HALFENHOF, FORSBACH'), 'Sportanlage am Halfenhof, Forsbach');
  assert.equal(loc('AM SPORTPLATZ, BAD HONNEF-AEGIDIENBERG'), 'Am Sportplatz, Bad Honnef-Aegidienberg', 'a small word leads its part; Bad is a word');
  assert.equal(loc('SPORTHALLE RINGSTRASSE, 53225, BONN'), 'Sporthalle Ringstrasse, 53225 Bonn', 'no ß is guessed');
  assert.equal(loc('KLEISTSTRAßE (MH), MÜLHEIM/RUHR'), 'Kleiststraße (MH), Mülheim/Ruhr', 'ß is the one lowercase letter such a feed has');
  assert.equal(loc('GESAMTSCHULE SÜD (DU), DUISBURG'), 'Gesamtschule Süd (DU), Duisburg');
  assert.equal(loc('GWN-ARENA, NÜMBRECHT'), 'GWN-Arena, Nümbrecht');
  assert.equal(loc('TSV BAYER SPORTCENTER, DORMAGEN'), 'TSV Bayer Sportcenter, Dormagen');
  assert.equal(loc('GUSTAV-HEINEMANN-SCHULZENTRUM (GHZ1), DINSLAKEN-HIESFELD'), 'Gustav-Heinemann-Schulzentrum (GHZ1), Dinslaken-Hiesfeld');
  assert.equal(loc('AC2 AACHEN GILLESBACHTAL'), 'AC2 Aachen Gillesbachtal');
  assert.equal(loc('GYMNASIUM KOBLENZER STR., DÜSSELDORF'), 'Gymnasium Koblenzer Str., Düsseldorf', 'an abbreviation with its dot');
  assert.equal(loc('SPORTHALLE CORNELIUSFELD, ST. TÖNIS, TÖNISVORST'), 'Sporthalle Corneliusfeld, St. Tönis, Tönisvorst');
  assert.equal(loc('SPORTHALLE ST.AUGUSTIN-NIEDERPLEIS II'), 'Sporthalle St.Augustin-Niederpleis II');
  assert.equal(loc('HALLE VIII, BTHV BONN'), 'Halle VIII, BTHV Bonn', 'no vowel, no word; a Roman numeral');
  assert.equal(loc('HALLE II. GYMNASIUM, XI. BEZIRK'), 'Halle II. Gymnasium, XI. Bezirk', 'a Roman numeral with its dot stays one');
  assert.equal(loc('KÖLNER WEG 12, BONN'), 'Kölner Weg 12, Bonn', 'short words of an address');
  assert.equal(loc('AUF DEM HÜGEL 6, BONN'), 'Auf dem Hügel 6, Bonn');
  assert.equal(loc('SPORTPLATZ VOR DEM TOR, ALT-TANNENBUSCH'), 'Sportplatz vor dem Tor, Alt-Tannenbusch');
  assert.equal(loc('UNI BONN, HALLE AM SEE'), 'Uni Bonn, Halle am See');
  assert.equal(loc('NEU-ISENBURG, DJK ARENA'), 'Neu-Isenburg, DJK Arena', 'a club code is no word');
  for (const mixed of ['EWE ARENA, Maastrichter Str. 1, 26123 Oldenburg (Oldb)', 'Spielort offen', 'Sporthalle Ringstrasse, Bonn', 'IGIS Köln']) assert.equal(loc(mixed), mixed);

  const hsg = registry.clubs.find((c) => c.id === 'hsg-geislar-oberkassel');
  const game = (o) => normalizeEvent(raw(o), { owner: hsg, kind: 'club', source: hsg.sources[0], ctx, window: WINDOW });
  const home = game({ title: 'mD3 HSG vs. TV PALMERSHEIM', location: 'SPORTHALLE BEUEL-OST GESAMTSCHULE, BONN' });
  assert.equal(home.location, 'Sporthalle Beuel-Ost Gesamtschule, Bonn');
  assert.equal(venueIndex(home.location, hsg.venues), 0);
  for (const [title, location] of [['Pokalrunde', 'SPORTHALLE BEUEL-OST GESAMTSCHULE'], ['Pokalrunde', 'SPORTHALLE PENNENFELD, BONN'], ['Pokalrunde', 'PETER-WEBER-HALLE KUCHENHEIM, 53881, EUSKIRCHEN']]) {
    const e = game({ title, location });
    assert.notEqual(e.location, location);
    assert.equal(e.home, homeGame(title, location, hsg, e.kind), `${location}: home is read the same from either spelling`);
    assert.equal(venueIndex(e.location, hsg.venues), venueIndex(location, hsg.venues));
  }
});

test('timed events: Berlin offset, end before start becomes null', () => {
  const e = asClub({});
  assert.deepEqual(checkEvent(e), []);
  assert.equal(e.start, '2026-10-20T19:00:00+02:00');
  assert.equal(e.end, '2026-10-20T20:30:00+02:00');
  assert.equal(asClub({ endMs: ms('2026-10-20T16:00:00Z') }).end, null);
  assert.equal(e.id, eventId('bonner-thv/termine', 'u1', ''));
  assert.notEqual(asClub({ recurrenceId: 'x' }).id, e.id);
});

test('a feed whose UIDs do not last: the id comes from the event\'s link, or from its start and title', () => {
  // FuPa (live 2026-11-30): a new UID with every refresh of its cache; the match page names the game.
  const match = { uid: 'e2b212088ab2bf3abf9bb4cf6f844a37', title: '⚽️ Viktoria Köln - Bonner SC', url: 'https://www.fupa.net/match/fc-viktoria-koeln-m1-bonner-sc-m1-260704?utm_source=fupa&utm_medium=calendarabo' };
  const link = { ...clubSource, uid: 'link' };
  const a = asClub(match, link);
  assert.equal(a.id, eventId('bonner-thv/termine', 'https://www.fupa.net/match/fc-viktoria-koeln-m1-bonner-sc-m1-260704', ''), 'the link without its query');
  assert.equal(a.url, match.url, 'the published link keeps it');
  const later = { ...match, uid: 'c4ca4238a0b923820dcc509a6f75849b', title: '⚽️ Viktoria Köln - Bonner SC 4:1', startMs: ms('2026-10-21T17:00:00Z'), endMs: ms('2026-10-21T18:30:00Z') };
  assert.equal(asClub(later, link).id, a.id, 'a new UID, the result and a new kick-off leave it');
  assert.notEqual(asClub({ ...match, url: 'https://www.fupa.net/match/sc-altendorf-ersdorf-m1-bonner-sc-m1-260705' }, link).id, a.id);
  assert.equal(asClub(match).id, eventId('bonner-thv/termine', match.uid, ''), 'without the setting the feed\'s UID counts');
  // mytischtennis: a random UID with every request and no link — start and title, as the feed wrote it.
  const game = { uid: '045422f7-8bc3-4dc3-a534-23568358de18', title: 'SSF Bonn vs TTC DJK Hennef (ELL)' };
  const byStart = { ...clubSource, uid: 'start-title' };
  const b = asClub(game, byStart);
  assert.equal(b.id, eventId('bonner-thv/termine', '2026-10-20T19:00:00+02:00|SSF Bonn vs TTC DJK Hennef (ELL)', ''));
  assert.equal(asClub({ ...game, uid: '9cbade41-3cda-4ec2-b958-ebdff4d2e180' }, byStart).id, b.id, 'a new UID per request leaves it');
  assert.notEqual(asClub({ ...game, startMs: ms('2026-10-27T18:00:00Z'), endMs: ms('2026-10-27T19:30:00Z') }, byStart).id, b.id, 'another day is another game');
  assert.notEqual(asClub({ ...game, title: 'SSF Bonn II vs TTC Vernich III (E1BL)' }, byStart).id, b.id);
  assert.equal(asClub(game, link).id, b.id, 'link falls back for an event without one');
  assert.equal(asClub({ ...game, url: 'https://x.example/spielplan' }, byStart).id, b.id, 'start-title never reads the link');
  assert.notEqual(asClub({ ...game, recurrenceId: 'r1' }, byStart).id, b.id, 'a series instance keeps its recurrence id');
  const allDay = { ...game, allDay: true, startDate: '2026-10-24', endDate: '2026-10-25' };
  assert.equal(asClub(allDay, byStart).id, eventId('bonner-thv/termine', '2026-10-24|SSF Bonn vs TTC DJK Hennef (ELL)', ''));
});

test('only opted-in midnight placeholders become date-only events with an unknown time', () => {
  const midnight = { title: 'Heimspiel', startMs: ms('2026-10-24T22:00:00Z'), endMs: ms('2026-10-24T23:30:00Z') };
  const source = { ...clubSource, midnightTimeUnknown: true };
  const e = asClub(midnight, source);
  assert.deepEqual([e.start, e.end, e.allDay, e.timeUnknown], ['2026-10-25', '2026-10-26', true, true], 'the DST day is one calendar day');
  assert.deepEqual(checkEvent(e), []);
  assert.equal(asClub(midnight).allDay, false, 'real midnight events stay timed');
  assert.equal(asClub({ ...midnight, startMs: ms('2026-10-24T22:30:00Z') }, source).timeUnknown, undefined, '00:30 is never inferred to be unknown');
  assert.equal(asClub({ ...midnight, allDay: true, startDate: '2026-10-25' }, source).timeUnknown, undefined, 'a real all-day event stays all-day');
  assert.match(checkEvent({ ...e, timeUnknown: false }).join(), /timeUnknown/);
  assert.match(checkEvent({ ...e, end: '2026-10-27' }).join(), /exactly one day/);
});

test('instants outside the Date range are dropped, not thrown', () => {
  assert.equal(asClub({ startMs: 1e19 }), null);
  assert.equal(asClub({ startMs: ms('2026-10-20T17:00:00Z'), endMs: 1e19 }).end, null);
});

test('all-day: exclusive end, missing or broken end means one day', () => {
  const two = asClub({ allDay: true, startDate: '2026-11-21', endDate: '2026-11-23' });
  assert.deepEqual([two.start, two.end, two.allDay], ['2026-11-21', '2026-11-23', true]);
  assert.equal(asClub({ allDay: true, startDate: '2026-11-21', endDate: null }).end, '2026-11-22');
  assert.equal(asClub({ allDay: true, startDate: '2026-11-21', endDate: '2026-11-20' }).end, '2026-11-22');
});

test('window: events ending before it or starting after it are dropped', () => {
  assert.equal(asClub({ startMs: ms('2026-08-30T10:00:00Z'), endMs: ms('2026-08-30T12:00:00Z') }), null);
  assert.notEqual(asClub({ startMs: ms('2026-08-31T20:00:00Z'), endMs: ms('2026-09-01T08:00:00Z') }), null, 'overlaps the start');
  assert.equal(asClub({ startMs: ms('2027-11-01T10:00:00Z'), endMs: null }), null);
});

test('caps: title 200, description 400, both with an ellipsis', () => {
  const e = asClub({ title: 'Wort '.repeat(80), description: 'lang '.repeat(200) });
  assert.ok(e.title.length <= 200 && e.title.endsWith('…'));
  assert.ok(e.description.length <= 400 && e.description.endsWith('…'));
  assert.equal(asClub({ description: '   ' }).description, null);
  assert.equal(asClub({ description: 'Absatz eins  \n\n\n\nAbsatz zwei' }).description, 'Absatz eins\n\nAbsatz zwei', 'paragraphs stay, runs collapse');
  assert.equal(asClub({ title: '   ' }), null);
  assert.equal(clip('kurz', 10), 'kurz');
});

test('a description is read once, however long a run of blanks in it', () => {
  // The blanks before a line end were looked for from every blank of a run: 50 000 of them took seconds.
  const started = performance.now();
  assert.equal(asClub({ description: `Treffpunkt${' '.repeat(50_000)}Halle 3` }).description, 'Treffpunkt…');
  assert.equal(asClub({ description: `Treffpunkt${' \t'.repeat(25_000)}\nHalle 3 \t\n\n\n\nBitte pünktlich` }).description, 'Treffpunkt\nHalle 3\n\nBitte pünktlich');
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});

test('exclude: case-insensitive against title and tags', () => {
  assert.equal(asPlatform({ title: 'Fahrrad-DEMONSTRATION am Rhein' }), null);
  assert.equal(asPlatform({ title: 'Radtour', tags: ['Demonstration'] }), null);
  assert.notEqual(asPlatform({ title: 'Radtour' }), null);
});

test('club sources: a multi-sport club narrows by the title, else sonstiges — never by the description', () => {
  assert.deepEqual(asClub({ title: 'Hockey: Heimspiel Damen' }).sports, ['hockey']);
  assert.deepEqual(asClub({ title: 'Mitgliederversammlung' }).sports, ['sonstiges'], 'a club-wide date is filed under no single sport');
  assert.deepEqual(asClub({ title: 'Spielefest', description: 'auf dem ganzen Gelände: Tennisplätze, Hockeyfeld' }).sports, ['sonstiges'], 'place words in the description are no sport');
  assert.deepEqual(asClub({ title: 'Hockey-Turnier', description: 'mit Tennis-Abteilung' }).sports, ['hockey']);
  assert.deepEqual(asClub({ title: 'Fußball-Freundschaftsspiel' }).sports, ['sonstiges'], 'keywords outside the club do not apply');
  assert.deepEqual(asClub({ title: 'Saisonstart' }, { ...clubSource, sports: ['tennis'] }).sports, ['tennis']);
  assert.equal(asClub({}).club, 'bonner-thv');
});

test('sports: a keyword of 8 letters or more also counts inside a compound, a shorter one only at a word start', () => {
  const owner = { ...club, sports: ['fussball', 'hockey', 'floorball', 'tennis', 'tischtennis', 'leichtathletik', 'turnen'] };
  const sports = (title) => normalizeEvent(raw({ title }), { owner, kind: 'club', source: clubSource, ctx, window: WINDOW }).sports;
  assert.deepEqual(sports('Hallenfußballturnier der E-Jugend'), ['fussball']);
  assert.deepEqual(sports('Herbst: Fußballcamp'), ['fussball']);
  assert.deepEqual(sports('Kinderleichtathletik'), ['leichtathletik']);
  assert.deepEqual(sports('Unihockey für Kinder'), ['floorball'], '"hockey" is short: not inside Unihockey');
  assert.deepEqual(sports('Tischtennis-Turnier'), ['tischtennis'], 'nor "tennis" inside Tischtennis');
  assert.deepEqual(sports('Kinderturnen'), ['turnen'], '"turnen" is short, but ends compounds of its own sport');
  assert.deepEqual(sports('Open Sunday für Kids'), ['sonstiges']);
  assert.deepEqual(sports('Jahreshauptversammlung'), ['sonstiges']);
  assert.deepEqual(asPlatform({ title: 'Bonner Schülertriathlon' }).sports, ['triathlon']);
  // The line is drawn at 8 letters; "schwimm", "kletter", "turnen" and "boulder" are named exceptions.
  const water = { ...club, sports: ['schwimmen', 'klettern', 'leichtathletik', 'radsport'] };
  const of = (title) => normalizeEvent(raw({ title }), { owner: water, kind: 'club', source: clubSource, ctx, window: WINDOW }).sports;
  assert.deepEqual(of('Schwimmfest der Jugend'), ['schwimmen']);
  assert.deepEqual(of('Babyschwimmen'), ['schwimmen']);
  assert.deepEqual(of('Kinderklettern'), ['klettern']);
  // A run by any name, but not every word in -lauf or Lauf-.
  assert.deepEqual(of('Bonner Silvesterlauf'), ['leichtathletik']);
  assert.deepEqual(of('Firmenlauf'), ['leichtathletik']);
  assert.deepEqual(of('Lauftreff'), ['leichtathletik']);
  assert.deepEqual(of('Ablauf der Saison'), ['sonstiges']);
  assert.deepEqual(of('Laufbahnberatung'), ['sonstiges']);
  // Skating and table tennis' round-the-table game end in -lauf too; a Laufzettel is a form.
  for (const t of ['Öffentlicher Eislauf', 'Eislauf-Disco', 'Rundlauf-Turnier', 'Laufzettel abgeben', 'Eiskunstlauf Schaulaufen', 'Eisschnelllauf', 'Schlittschuhlaufen', 'Warmlaufen vor dem Spiel']) assert.deepEqual(of(t), ['sonstiges'], t);
  assert.deepEqual(sports('Tischtennis-Rundlauf'), ['tischtennis']);
  for (const t of ['Staffellauf', 'Spendenlauf', 'Fackellauf', 'Crosslauf', 'Bonner Stadtrundlauf', 'Preislauf', 'Siegerehrung des Silvesterlaufs', '5-km-Lauf']) assert.deepEqual(of(t), ['leichtathletik'], t);
  assert.deepEqual(of('Boxenstopp Fahrradwerkstatt'), ['radsport']);
  assert.deepEqual(sports('Tisch-Tennis Turnier'), ['tischtennis'], 'written apart, still not tennis');
  assert.deepEqual(sports('Table Tennis Open'), ['tischtennis']);
  assert.deepEqual(sports('Walking Football'), ['fussball'], 'not athletics by "walking"');
  // "marathon" is long but names any long effort: at a word start only. Halbmarathon is a keyword of its own.
  assert.deepEqual(of('Bonn-Marathon'), ['leichtathletik']);
  assert.deepEqual(of('Bonner Halbmarathon'), ['leichtathletik']);
  assert.deepEqual(of('Lesemarathon in der Bücherei'), ['sonstiges']);
  assert.deepEqual(of('Radmarathon Rhein-Sieg'), ['sonstiges'], 'cycling by its own keywords, not athletics by this one');
});

test('platform sources: tagMap, then keywords, then the aliased club, else sonstiges', () => {
  assert.deepEqual(asPlatform({ title: 'Ausfahrt', tags: ['Fahrrad'] }).sports, ['radsport']);
  assert.deepEqual(asPlatform({ title: 'Schwimmfest im Frankenbad' }).sports, ['schwimmen']);
  assert.deepEqual(asPlatform({ title: 'Tischtennis-Turnier' }).sports, ['tischtennis'], '"tennis" needs a word start');
  assert.deepEqual(asPlatform({ title: 'Ablauf der Saison' }).sports, ['sonstiges'], '"lauf" needs a word start');
  const aliased = asPlatform({ title: 'Tag der offenen Tür bei den Gamecocks' });
  assert.equal(aliased.club, 'bonn-gamecocks');
  assert.deepEqual(aliased.sports, ['american-football']);
  const neutral = asPlatform({ title: 'Sportabzeichen-Tag' });
  assert.equal(neutral.club, null);
  assert.deepEqual(neutral.sports, ['sonstiges']);
});

test('kind: from title and tags, else the source kind, else an event', () => {
  assert.equal(asClub({ title: 'Training' }).kind, 'training');
  assert.equal(asClub({ title: 'Hockey: Heimspiel Damen' }).kind, 'spiel');
  assert.equal(asClub({ title: 'Saisonstart', tags: ['Turnier'] }).kind, 'spiel');
  assert.equal(asClub({ title: 'Saisonstart' }).kind, 'veranstaltung');
  assert.equal(asClub({ title: 'Saisonstart' }, { ...clubSource, kind: 'training' }).kind, 'training');
  assert.equal(asPlatform({ title: 'Lauftreff am Rhein' }).kind, 'training');
});

test('kind: a bare „Spiel" in a pair of words, a briefing, a party and a social meeting are no match and no training', () => {
  const kind = (title) => asClub({ title }).kind;
  for (const t of ['Sport, Spiel und Spaß für Kinder', 'Spiel- und Sportfest', 'Kinderturnen: Spiel & Spaß', 'Spaß und Spiel', 'Zum Beispiel Yoga',
    'Turnierbesprechung', 'Wettkampfbesprechung', 'Bundesliga-Party', 'Vereinstreff', 'Stammtisch / Treff']) {
    assert.equal(kind(t), 'veranstaltung', t);
  }
  for (const t of ['Spiel', 'Spiel gegen TV Rheindorf', 'Heimspiel Herren', 'Olympische Spiele', 'BLOCKER friendlies Darmstadt']) assert.equal(kind(t), 'spiel', t);
  // A Treff without a sport before it is social whatever match it comes with; one with a sport stays a training.
  for (const t of ['Fantreff vor dem Heimspiel', 'Fantreff zum Derby', 'Treff vor dem Spiel']) assert.equal(kind(t), 'veranstaltung', `${t} (was a game)`);
  for (const t of ['Lauftreff', 'Lauf-Treff', 'MTB-Treff']) assert.equal(kind(t), 'training', t);
  // Every sport of the taxonomy counts before it, not a fixed few.
  for (const t of ['Fechttreff', 'Judotreff', 'Bogentreff', 'Krafttreff', 'Karate-Treff', 'Boxtreff', 'Leichtathletiktreff', 'Duathlon-Treff', 'Padeltreff',
    'Frisbeetreff', 'Ultimate-Treff', 'Discgolf-Treff', 'Cricket-Treff', 'Quidditch-Treff', 'Kajaktreff', 'Marathontreff', 'Pilates-Treff', 'Football-Treff']) {
    assert.equal(kind(t), 'training', `${t} (was an event: its sport was not on the list)`);
  }
  for (const t of ['Lehrkrafttreff', 'Ellenbogentreff']) assert.equal(kind(t), 'veranstaltung', t);
});

test('home: the title marker, then a pairing, the club venue, Bonn, another postcode, a title place', () => {
  const rc = { venues: [{ name: 'Rugbyplatz Rheinaue', address: 'Martin-Luther-King-Str. 22, 53175 Bonn' }] };
  const spiel = (title, location = null, c = rc) => homeGame(title, location, c, 'spiel');
  assert.equal(homeGame('Training', 'Sportplatz, Bonn', rc, 'training'), null, 'only games have one');
  assert.equal(homeGame('Heimspiel gegen X', null, rc, 'veranstaltung'), null);
  // 1. the title's own word, which beats a Bonn hall
  assert.equal(spiel('TSV Bonn rrh. 3. Männer vs. HSG GEISLAR-OBERKASSEL (auswärts)', 'SPORTHALLE RINGSTRASSE, BONN'), false);
  assert.equal(spiel("Men's Regionalliga Away"), false);
  assert.equal(spiel('Damen zu Gast bei TuS Pützchen', 'Sportplatz Pützchen, Bonn'), false);
  assert.equal(spiel('Spieltag: zu Gast beim TV Geislar'), false, '„bei" with its article');
  assert.equal(spiel('Herren zu Gast beim Godesberger TV', 'Pennenfeldhalle, Bonn'), false);
  assert.equal(spiel('Gastgeber beim Turnier der Stadtmeister', 'Sportpark Nord, 53117 Bonn'), true, 'the host is no guest');
  // … and the guest is the other side where the host named is the club itself.
  const hostClub = { name: 'Bonner SC', aliases: ['BSC'] };
  assert.equal(spiel('Fortuna Köln zu Gast beim Bonner SC', 'Sportpark Nord, 53117 Bonn', hostClub), true);
  assert.equal(spiel('Spitzenspiel: SV Beuel zu Gast beim BSC', null, hostClub), true);
  assert.equal(spiel('Fortuna Köln zu Gast bei Bonner SC II', null, hostClub), true);
  assert.equal(spiel('BSC zu Gast beim SV Beuel 06', 'Sportplatz, 53225 Bonn', hostClub), false);
  // … but a guest at the club's own home game names none: the home word decides.
  assert.equal(spiel('Kita zu Gast beim Heimspiel'), true);
  assert.equal(spiel('Schulklassen zu Gast beim Heimspiel gegen Fortuna Köln', null, hostClub), true);
  assert.equal(spiel('Herren: Heim gegen TuS Pützchen'), true);
  assert.equal(spiel('U16W Home Game vs. St. Pauli'), true);
  assert.equal(spiel('Heimspiel gegen RK Heusenstamm'), true);
  assert.equal(spiel('Heimturnier U12', 'Sportplatz Rheinbach, 53359 Rheinbach'), true, 'a home word beats the place');
  // 2. a pairing that names the club: the host comes first, whatever the place says
  const roleber = { name: 'BSV Roleber', aliases: ['Bonner SV Roleber'], venues: [{ name: 'Sportplatz Roleber', address: 'Siebengebirgsstraße 181, 53229 Bonn' }] };
  assert.equal(spiel('⚽️ SV Ennert 1911 - Bonner SV Roleber', 'Steinbruchweg, 53227 Bonn', roleber), false, 'a derby in Bonn is away');
  assert.equal(spiel('⚽️ Bonner SV Roleber - SC Rheinbach II', 'Siebengebirgsstr. 181, 53229 Bonn', roleber), true);
  assert.equal(spiel('TTV Viktoria Bonn vs BSV Roleber', 'Halle, 53119 Bonn', roleber), false);
  assert.equal(spiel('BSV Roleber II vs TSV Bonn rrh.', null, roleber), true, 'a team number after the name');
  assert.equal(spiel('Bonner SV Roleber-Telekom Baskets Bonn 5, 107B611 (SpNr. 3)', null, roleber), true, 'a bare hyphen when nothing is spaced');
  assert.equal(spiel('TuS Zülpich-Bonner SV Roleber, 106B501', 'Blayer Straße, 53909, Zülpich', roleber), false);
  const baskets = { name: 'Telekom Baskets Bonn', aliases: ['Telekom Baskets Bonn'] };
  assert.equal(spiel('EWE Baskets Oldenburg vs. Telekom Baskets Bonn - NETTO BBL Pokal', null, baskets), false, 'the first deciding separator');
  assert.equal(spiel('Telekom Baskets Bonn vs. Bnei Herzliya - Basketball Champions League', null, baskets), true);
  assert.equal(spiel('3. Spieltag - Telekom Baskets Bonn - ALBA Berlin', null, baskets), true, 'a label before the pairing is no side');
  assert.equal(spiel('3. Spieltag - ALBA Berlin - Telekom Baskets Bonn', null, baskets), false);
  assert.equal(spiel('Pokal - Achtelfinale: Telekom Baskets Bonn - ALBA Berlin', null, baskets), true);
  assert.equal(spiel('easyCredit BBL - Telekom Baskets Bonn vs. Hamburg Towers', null, baskets), true);
  assert.equal(spiel('Bonner SV Roleber - Bonner SV Roleber II', 'Halle, 53229 Bonn', roleber), true, 'both sides name it: the place decides');
  assert.equal(spiel('Blau-Weiss Bonn-TV Beuel', null, { name: 'Blau-Weiss Bonn' }), true, 'a hyphen inside the name splits in vain');
  // … and only a hyphen at the club's name parts two names: a compound elsewhere in the title is no opponent.
  const bsc = { name: 'Bonner SC', aliases: ['BSC'] };
  assert.equal(spiel('U12-Turnier beim Bonner SC', null, bsc), null, 'was an away game: „U12" the host');
  assert.equal(spiel('Jugend-Hallenturnier des Bonner SC', 'Sportpark Nord, 53117 Bonn', bsc), true, 'the place decides');
  assert.equal(spiel('BSC beim Hallen-Cup in Köln', 'Sporthalle, 50667 Köln', bsc), false, 'was a home game: „BSC beim Hallen" the host');
  assert.equal(spiel('Bonner SC Turnier in Köln-Deutz', null, bsc), false);
  assert.equal(spiel('Bonner SC II-SV Beuel 06', null, bsc), true, 'a team number between the name and the hyphen');
  assert.equal(spiel('Telekom Baskets Bonn 4-Bonner SC', null, bsc), false);
  assert.equal(spiel('SV Beuel 06 U15-Bonner SC', null, bsc), false);
  // The team after the name is a word as well as a number, on either side of the hyphen — and nothing else is.
  assert.equal(spiel('Bonner SC Damen-Fortuna Köln Damen', null, bsc), true, 'was null: only a number was a team');
  assert.equal(spiel('Fortuna Köln Damen-Bonner SC Damen', null, bsc), false);
  assert.equal(spiel('Bonner SC 2. Herren-TuS Pützchen', null, bsc), true);
  assert.equal(spiel('Bonner SC U19-SV Beuel 06 U19', null, bsc), true);
  assert.equal(spiel('SV Beuel 06-Bonner SC II, 106B501 (SpNr. 4)', null, bsc), false, 'the match code after it');
  assert.equal(spiel('Bonner SC Frauen beim Hallen-Cup in Köln', null, bsc), false, 'the place: no pairing');
  assert.equal(spiel('Jugend-BSC Hallenturnier', 'Sportpark Nord, 53117 Bonn', bsc), true, 'was away: anything could follow the name');
  // Behind the hyphen the club's name may take more words: the side before it decides, and a name of a club is one.
  assert.equal(spiel('SC Fortuna Köln-Bonner SC Damen Kreisliga A', null, bsc), false, 'was null: only a team might follow the name');
  assert.equal(spiel('Fortuna Köln-Bonner SC Hallenmasters', null, bsc), false, 'was null');
  // … and not one that joins the club's name to a word of its own: a compound names no opponent, the place decides.
  const bthv = { name: 'Bonner THV', aliases: ['BTHV'] };
  assert.equal(spiel('BTHV-Turnier in Köln', null, bthv), false, 'was a home game: „Turnier in Köln" the guest');
  assert.equal(spiel('BSC-Turnier', null, bsc), null);
  assert.equal(spiel('Bonner SC-Hallenmasters in Troisdorf', null, bsc), false);
  assert.equal(spiel('Bonner SC-Hallenmasters', 'Sportpark Nord, 53117 Bonn', bsc), true, 'the place decides');
  assert.equal(spiel('BSC-Jugend beim Turnier in Köln', null, bsc), false);
  assert.equal(spiel('BTHV-Damen: Pokalspiel in Mülheim', null, bthv), false);
  assert.equal(spiel('BSC-eigenes Turnier in Hennef', null, bsc), false, 'no capital, no name');
  // A club that writes its name in lower case is a name all the same; an inflected word in lower case is none.
  const tbb = { name: 'Telekom Baskets Bonn' };
  for (const t of ['Telekom Baskets Bonn-ratiopharm ulm', 'Telekom Baskets Bonn-ratiopharm Ulm']) assert.equal(spiel(t, null, tbb), true, `${t} (was null: no capital)`);
  assert.equal(spiel('BSC-offener Spieltag in Hennef', null, bsc), false);
  for (const t of ['Bonner SC-Fortuna Köln', 'Bonner SC-Tura Oberdrees', 'BSC-Jugend 07 Bergheim', 'Bonner SC-Cuprum Köln', 'Bonner SC-Spielvereinigung Porz', 'BSC-Turnerschaft Bonn']) {
    assert.equal(spiel(t, null, bsc), true, t);
  }
  assert.equal(spiel('Pokalspiel in Runde 2'), null, 'a capitalised noun after „in" is no place');
  assert.equal(spiel('Meisterschaft in Einzel und Doppel'), null);
  assert.equal(spiel('Turnier in Präsenz'), null);
  assert.equal(spiel('Liga vs. Köln', 'Bonner Talweg 5, Bonn'), true, 'the city survives a street that holds its name');
  // 3. one of the club's venues, even without the city
  assert.equal(spiel('Liga: Herren vs. Köln', 'Martin-Luther-King-Straße 22'), true);
  assert.equal(spiel('Liga: Herren vs. Köln', 'Martin-Luther-King-Straße 22', null), null, 'without the club nothing says');
  // 4. anywhere in Bonn
  assert.equal(spiel('BONNER JSG vs. BTB AACHEN', 'SPORTHALLE PENNENFELD, BONN'), true);
  assert.equal(spiel('Liga vs. Köln', 'Halle Ost, 53229'), true, 'a Bonn postcode');
  // 5. another postcode
  assert.equal(spiel('Touch Rugby German Championship', 'Oeserstraße 84, 65934 Frankfurt am Main'), false);
  assert.equal(spiel('Liga', 'Rugby Club Bonn-Rhein-Sieg e.V., Oeserstraße 84, 65934 Frankfurt'), false, 'a postcode beats the word Bonn');
  assert.equal(spiel('Liga', 'Sportpark Bonn-Rhein-Sieg, 53229 Bonn'), true, 'a Bonn postcode with the word');
  // 6. a place in the title
  assert.equal(spiel("Women's Bundesliga 7s Tourney in Darmstadt"), false);
  assert.equal(spiel('Deutsche Mehrkampfmeisterschaften in Heide', 'Heide'), false);
  assert.equal(spiel('E-team in Bonn - Freundschaftsspiele', 'Sportplatz Schulzentrum Tannenbusch'), true);
  assert.equal(spiel('Turnier in Bad Godesberg'), true);
  assert.equal(spiel('Turnier in Bad Honnef'), false);
  assert.equal(spiel('Turnier in Sporthalle Beuel'), true, 'a Bonn place anywhere in the phrase');
  assert.equal(spiel('Turnier in Lessenich'), null, 'an Ortsteil another town shares says nothing alone');
  assert.equal(spiel('Turnier in Gronau'), null);
  assert.equal(spiel('Turnier in Gronau', null, { venues: [{ name: 'Sporthalle Gronau', address: 'Kurt-Schumacher-Str. 1, 53113 Bonn' }] }), true, 'the club venue names it');
  assert.equal(spiel('Turnier in Südstadt', null, { district: 'Südstadt' }), true, 'the club district names it');
  assert.equal(spiel('Turnier in Bonn-Gronau'), true, 'with Bonn it is ours');
  assert.equal(spiel('Spiel in Gronau-Epe', null, { venues: [{ name: 'Sporthalle Gronau', address: 'Kurt-Schumacher-Str. 1, 53113 Bonn' }] }), false, 'a hyphen makes it the other town');
  assert.equal(spiel('Spiel in Lessenich-Meßdorf', null, { district: 'Lessenich' }), true, 'unless a Bonn place follows it');
  assert.equal(spiel('Spiel in Lessenich-Meßdorf'), null, 'which is still a shared name');
  assert.equal(spiel('Spiel in Grafschaft'), false, 'Grafschaft is a place, no abstract noun');
  assert.equal(spiel('Spiel in Partnerschaft mit X'), null);
  assert.equal(spiel('Spieltag in Schwarzrheindorf'), true);
  assert.equal(spiel('Spiel in Köln - Bonn Gamecocks'), false, 'the phrase ends at a dash');
  assert.equal(spiel('Spiel in Köln, Bonn II'), false, 'at a comma');
  assert.equal(spiel('Spiel in Köln (Bonn II)'), false, 'at a bracket');
  assert.equal(spiel('Spiel in Köln vs. Bonn'), false, 'at vs');
  assert.equal(spiel('Spiel in Köln gegen Bonn'), false, 'at gegen');
  assert.equal(spiel('Lauf in Hardthöhe und Ennert'), true, 'the phrase ends at und');
  assert.equal(spiel('Waldlauf in Ennert'), true);
  assert.equal(spiel('Turnier in der Sporthalle Beuel'), true, 'past an article and a venue word');
  assert.equal(spiel('Turnier in Bonn-Beuel'), true);
  assert.equal(spiel('Turnier in Hallenbad Beuel'), true);
  assert.equal(spiel('Spiel in Köln-Südstadt'), false, 'a Bonn name as the second part of another place');
  assert.equal(spiel('Spiel in Düsseldorf-Oberkassel'), false);
  assert.equal(spiel('Turnier in Siegburg/Bonn'), false, 'only the start of the phrase counts');
  assert.equal(spiel('Turnier in Beuel: Finale'), true, 'punctuation after the place');
  assert.equal(spiel('Turnier in Beuel/Vilich'), true);
  assert.equal(spiel('Spiel in Köln: Bonn Gamecocks vs Cologne'), false, 'at a colon');
  assert.equal(spiel('Lauf in der Kölner Südstadt'), null, 'after an article only a Bonn place says');
  assert.equal(spiel('Spiel in der Halle'), null);
  assert.equal(spiel('Turnier in Turnhalle der Gesamtschule Beuel'), true, 'past venue words and articles');
  assert.equal(spiel('Spieltag in Sporthalle am Brüser Berg'), true);
  assert.equal(spiel('Turnier in Rheinaue-Halle'), true, 'a Bonn place inside a venue word');
  assert.equal(spiel('Turnier in Halle 2 Beuel'), null, 'a venue first is no place elsewhere');
  assert.equal(spiel('Turnier in Kooperation mit dem TV Beuel'), null, 'an abstract noun names no place');
  assert.equal(spiel('Spieltag in Zusammenarbeit mit dem SC Bonn'), null);
  assert.equal(spiel('Spiel in Vorbereitung'), null);
  assert.equal(spiel('Spiel in der Halle'), null, 'no capitalised place');
  // nothing says
  assert.equal(spiel('Hockey: 1. Damen – RTHC Leverkusen'), null);
  assert.equal(spiel('E-team Freundschaftsspiele', 'Sportplatz Schulzentrum Tannenbusch'), null);
  // in normalizeEvent: the owner's venues count
  assert.equal(asClub({ title: 'Hockey: 1. Herren – RW Köln', location: 'Christian-Miesen-Str. 1' }).home, true);
  assert.equal(asClub({ title: 'Training', location: 'Christian-Miesen-Str. 1' }).home, null);
});

test('aliases match whole words, longest first, diacritics folded', () => {
  assert.equal(clubByAlias(ctx, 'Spiel der Telekom Baskets heute')?.id, 'telekom-baskets-bonn');
  assert.equal(clubByAlias(ctx, 'Basketsbonner'), null);
  assert.equal(clubByAlias(ctx, 'Treffen', 'Halle der SSF Dragons Bonn')?.id, 'ssf-bonn');
  assert.equal(fold('Fußball Übungsleiter'), 'fussball ubungsleiter');
  assert.equal(clubByAlias(ctx, 'Rugby Bonn-Rhein-Sieg gegen Köln')?.id, 'rc-bonn-rhein-sieg', 'the longer alias outranks the Bonn Rugby UC\'s "Rugby Bonn"');
  for (const [text, id] of [['Gamecocks-Heimspiel gegen Köln', 'bonn-gamecocks'], ['BTHV-Sommerfest', 'bonner-thv'], ['SSF Bonn-Schwimmfest', 'ssf-bonn']]) {
    assert.equal(clubByAlias(ctx, text)?.id, id, `German compounds keep their club: ${text}`);
  }
  assert.equal(clubByAlias(ctx, 'Heimspiel des RC Bonn-Rhein-Sieg')?.id, 'rc-bonn-rhein-sieg');
  assert.equal(clubByAlias(ctx, 'Rugby Bonn lädt ein')?.id, 'bonn-rugby-union-club');
  assert.equal(clubByAlias(ctx, 'Lauftreff', 'Sportplatz Bonn-Roleber'), null, 'a place name is not a club');
});

test('a description that is only a link becomes the event link', () => {
  const e = asClub({ description: 'https://rcbrs.de/en/teams/youth/' });
  assert.equal(e.url, 'https://rcbrs.de/en/teams/youth/');
  assert.equal(e.description, null);
  const own = asClub({ description: 'https://a.example/x', url: 'https://b.example/y' });
  assert.equal(own.url, 'https://b.example/y', 'an explicit url wins');
});

test('urls: only http(s) survive', () => {
  assert.equal(asClub({ url: 'javascript:alert(1)' }).url, null);
  assert.equal(asClub({ url: 'https://club.example/e/1' }).url, 'https://club.example/e/1');
  assert.equal(safeHttpUrl('bolle-bonn.de'), 'https://bolle-bonn.de/');
  assert.equal(safeHttpUrl('/event/x', 'https://club.example/feed'), 'https://club.example/event/x');
});

test('text helpers: entities, tags, whitespace', () => {
  assert.equal(singleLineText('Herbst&#8211;Camp <b>2026</b>\n'), 'Herbst–Camp 2026');
  assert.equal(singleLineText('&lt;img src=x onerror=alert(1)&gt;'), '<img src=x onerror=alert(1)>');
  assert.equal(htmlToText('<p>Eins</p><p>Zwei<br>Drei</p><ul><li>a</li></ul>'), 'Eins\nZwei\nDrei\n- a');
  assert.equal(decodeEntities('&auml;&szlig;&unknown;'), 'äß&unknown;');
  // Half a character is none: a surrogate's number stays as written, the pair's own number is the character.
  assert.equal(decodeEntities('a&#xD800;b&#55296;c&#xDFFF;d'), 'a&#xD800;b&#55296;c&#xDFFF;d');
  // … but a pair written as its two halves (a CMS that counts in UTF-16) is the character.
  assert.equal(decodeEntities('Lauf &#55356;&#57283; am Rhein'), 'Lauf \u{1F3C3} am Rhein');
  assert.equal(decodeEntities('&#xD83C;&#xDFC3;&#xD83C;x&#xDFC3;'), '\u{1F3C3}&#xD83C;x&#xDFC3;');
  assert.equal(decodeEntities('&#x1F3C9;&#127945;&#xD7FF;&#xE000;'), '🏉🏉\uD7FF\uE000');
});

test('tz: Berlin offsets across DST, gaps, window boundaries', () => {
  assert.equal(toBerlinIso(ms('2026-10-25T00:30:00Z')), '2026-10-25T02:30:00+02:00');
  assert.equal(toBerlinIso(ms('2026-10-25T01:30:00Z')), '2026-10-25T02:30:00+01:00');
  assert.equal(toBerlinIso(zonedToUtc({ year: 2026, month: 3, day: 29, hour: 2, minute: 30 })), '2026-03-29T03:30:00+02:00', 'DST gap → one hour later');
  assert.equal(toBerlinIso(zonedToUtc({ year: 2026, month: 10, day: 25, hour: 2, minute: 30 })), '2026-10-25T02:30:00+02:00', 'DST overlap → the first occurrence (RFC 5545)');
  assert.equal(toBerlinIso(zonedToUtc({ year: 2026, month: 10, day: 25, hour: 3, minute: 0 })), '2026-10-25T03:00:00+01:00');
  assert.equal(toBerlinIso(zonedToUtc({ year: 2026, month: 7, day: 1, hour: 12 }, 'America/New_York')), '2026-07-01T18:00:00+02:00');
  assert.equal(berlinDate(ms('2026-10-13T22:30:00Z')), '2026-10-14');
  assert.deepEqual(windowFor('2026-10-14'), { from: '2026-09-01', to: '2027-11-01' });
  assert.deepEqual(windowFor('2027-01-31'), { from: '2026-12-01', to: '2028-02-01' });
  assert.equal(addMonths('2026-01-31', 1), '2026-02-01');
});

test('tz: results do not depend on the machine time zone', () => {
  const script = fileURLToPath(new URL('./helpers/tz-probe.mjs', import.meta.url));
  const out = (tz) => execFileSync(process.execPath, [script], { env: { ...process.env, TZ: tz } }).toString();
  const berlin = out('Europe/Berlin');
  assert.equal(out('America/New_York'), berlin);
  assert.equal(out('Asia/Kolkata'), berlin);
  assert.match(berlin, /2026-10-27T19:00:00\+01:00/);
});
