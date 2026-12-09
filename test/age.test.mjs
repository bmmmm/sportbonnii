// Youth age classes: read from titles (model.mjs ageOf), carried in
// events.json (`age`), filtered on the page (`alter`), filed in the feeds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ageOf, homeGame, underAge, normalizeEvent, buildContext } from '../pipeline/model.mjs';
import { refreshEvent, acceptPrevious } from '../pipeline/run.mjs';
import { dedupe } from '../pipeline/merge.mjs';
import { checkEvent, eventKeys, formatEventsJson, EVENT_KEYS } from '../pipeline/contract.mjs';
import { parseHash, formatHash, applyFilters, ageCounts, defaultState, subscription } from '../site/state.js';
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
  // an m or w before the U, a team numeral or an ending after the number
  ['Hockey: wU14 – Rot Weiss Köln', ['u15']],
  ['Hockey: mU16 - DHC', ['u17']],
  ['Basketball MU18 Oberliga', ['u19']],
  ['WU16: BG Bonn', ['u17']],
  ['U16II', ['u17']],
  ['U17Junioren', ['u17']],
  ['U11er Turnier', ['u11']],
  ['u14 Training', ['u15']],
  ['u-14 Training', ['u15']],
  ['Minis Spielfest', ['u9']],
  // lists and ranges keep every class; an end beyond the bands is clamped
  ['A- und B-Jugend', ['u19', 'u17']],
  ['A-/B-Jugend', ['u19', 'u17']],
  ['A+B Jugend', ['u19', 'u17']],
  ['C/D-Jugend', ['u15', 'u13']],
  ['E- und F-Junioren', ['u11', 'u9']],
  ['A bis C-Jugend Sichtung', ['u19', 'u17', 'u15']],
  ['U21-U16', ['u19', 'u17']],
  ['U20 bis U16', ['u19', 'u17']],
  ['U4-U8', ['u9', 'u7']],
  ['Kurs 3-6 Jahre', ['u7']],
  // youth by a word alone
  ['Jugendtraining', ['nachwuchs']],
  ['Trainingslager Jugend', ['nachwuchs']],
  ['Open Sunday für Kids', ['nachwuchs']],
  ['Bonner Schülertriathlon', ['nachwuchs']],
  ['Kinderturnen', ['nachwuchs']],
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
  // U20 and older are adults
  'U20 Oberliga: Heimspiel',
  'U21 Länderspiel in Bonn',
  // a youth word in an opponent's name
  'Bonner SC - 1. FC Köln U21',
  'SC Paderborn 07 U21 - Bonner SC',
  'Bonner SC - SC Westfalia Kinderhaus',
  'Bonner SC II - Jugend 07 Bergheim',
  'SSF Bonn vs TTC Jugend 70 Merfeld (E1BL)',
  '1. Herren - DJK Jugendkraft Köln',
  // a date that also names adults or everyone, and compounds about adults or things
  'Tag der offenen Tür für Kinder und Erwachsene',
  'Sportabzeichen-Tag für Kinder, Jugendliche und Erwachsene',
  'Vereinsmeisterschaften Jugend und Erwachsene',
  'Mitgliederversammlung (Erwachsene und Jugend)',
  'Lauftreff (mit Kinderbetreuung)',
  'Familienfest mit Kinderschminken',
  'Trainerfortbildung Kinderschutz',
  'C-Lizenz Jugendtrainer',
  'B-Lizenz Jugend',
  'Jugendleiter-Schulung',
  'Jugendstil-Radtour durch die Südstadt',
  'One of a kind: Charity Run',
  'Vortrag Prof. Schuler: Ernährung',
  'Eltern-Kind-Turnen',
  'Schnuppertraining für alle Kinder',
  // a "u" before a number that is a time or a tram
  'Training Mo u 18:30',
  'Abfahrt u 14 Uhr',
  'Herren 40 - TC BW U 18 Uhr',
  'Linie U 16 Umleitung',
  // a letter that belongs to the word before it, a youth word inside a compound, a code without its number
  'Kreisklasse C Jugendheim',
  'Plan A Jugendarbeit',
  'Damen C Junioren Cup',
  'Kreisliga A Jugend',
  'Vitamin mA',
];

// Titles as events.json of 2026-11-30 holds them, with the club the registry names: the classes they had before
// the reading learned about pairings must stay.
const club = (id) => JSON.parse(readFileSync(new URL(`../registry/clubs/${id}.json`, import.meta.url), 'utf8'));
const REAL = [
  ['hsg-geislar-oberkassel', 'mE1 HSG vs. TSV / BJSG', ['u11']],
  ['hsg-geislar-oberkassel', 'TV ALDEKERK II vs. wB1 (auswärts)', ['u17']],
  ['hsg-geislar-oberkassel', 'HSG Sieg mC2 vs. mC2 HSG (auswärts)', ['u15']],
  ['hsg-geislar-oberkassel', 'gE3 HSG vs. HV Erftstadt', ['u11']],
  ['hsg-geislar-oberkassel', 'HSG Siebengebirge-Thomasberg II vs. mB4 TSV/HSG2 (auswärts)', ['u17']],
  ['hsg-geislar-oberkassel', 'INTERAKTIV.HANDBALL DÜSSELDORF/RATINGEN A1J vs. mA1 (auswärts)', ['u19']],
  ['hsg-geislar-oberkassel', 'Turnerkreis Nippes wB vs. wB3 (auswärts)', ['u17']],
  ['hsg-geislar-oberkassel', 'wD2 TSV/HSG vs. TUS NIEDERPLEIS', ['u13']],
  ['hsg-geislar-oberkassel', 'HSG GEISLAR-OBERKASSEL III vs. TSV Bonn rrh. 4. Männer', []],
  ['hsg-geislar-oberkassel', 'HSG GEISLAR-OBERKASSEL vs. HSV-Troisdorf Damen 1 (Verbandsliga)', []],
  ['hsg-geislar-oberkassel', 'JSG HANDBALL KÖLN II vs. HSG GEISLAR-OBERKASSEL (auswärts)', []],
  ['ssf-bonn', 'TuS Zülpich vs SSF Bonn II (J19-2BL)', ['u19']],
  ['ssf-bonn', 'SSF Bonn vs TSV Bonn rrh. (J13-2BL)', ['u13']],
  ['ssf-bonn', 'SSF Bonn vs TTC indeland Jülich (J19VL)', ['u19']],
  ['ssf-bonn', 'TTC Vernich vs SSF Bonn II (J15-2BL)', ['u15']],
  ['ssf-bonn', 'FC RW Lessenich IV vs SSF Bonn IV (E3BK)', []],
  ['ssf-bonn', 'SSF Bonn vs FC Junkersdorf (ELL)', []],
  ['ssf-bonn', 'Heimspiel der Tischtennis-Jungen in der Verbandsliga', ['nachwuchs']],
  ['ssf-bonn', 'Nikolausfeier für SSF Mitglieder (6-10 Jahre)', ['u11', 'u9', 'u7']],
  ['ssf-bonn', 'Bonner Schülertriathlon', ['nachwuchs']],
  ['rc-bonn-rhein-sieg', 'U6-U14 Training', ['u15', 'u13', 'u11', 'u9', 'u7']],
  ['rc-bonn-rhein-sieg', 'U10W/U12W/U15W/U18W Home Tourney', ['u19', 'u15', 'u13', 'u11']],
  ['rc-bonn-rhein-sieg', 'U16M/U18M Sichtungstraining in Köln', ['u19', 'u17']],
  ['rc-bonn-rhein-sieg', 'U8/U10/U12 Tourney in Düsseldorf', ['u13', 'u11', 'u9']],
  ['rc-bonn-rhein-sieg', 'Try-Outs for Girls NRW U15 and U18 in Bonn', ['u19', 'u15']],
  ['rc-bonn-rhein-sieg', "Men's Training", []],
  ['bonner-bogenschuetzen', 'Jugendtraining', ['nachwuchs']],
  ['bsv-roleber', 'Open Sunday für Kids', ['nachwuchs']],
];

test('ageOf: the classes real titles name, sport by sport', () => {
  for (const [title, want] of READ) assert.deepEqual(ageOf(title), want, title);
});

test('ageOf: adults, general dates and look-alikes carry none — click-TT\'s E is not football\'s E-Jugend', () => {
  for (const title of NONE) assert.deepEqual(ageOf(title), [], title);
  assert.deepEqual(ageOf('E-Jugend: BSV Roleber - SV Beuel 06'), ['u11'], 'the football E');
  assert.deepEqual(ageOf('SSF Bonn V vs TTC BW Alfter III (E3BK)'), [], 'the click-TT E');
});

test('ageOf: a house, a charity or an office named after children or youth is no youth date', () => {
  for (const t of ['Spendenlauf für die Kinderkrebshilfe', 'Benefizturnier zugunsten des Kinderhospizes', 'Tanzabend im Jugendzentrum',
    'Turnier im Jugendhaus', 'Spende ans Kinderheim', 'Benefizspiel für das Kinderdorf', 'Lauf für das Kinderhilfswerk', 'Termin beim Jugendamt',
    'Sommerfest der Kinderklinik', 'Vortrag der Jugendhilfe', 'Spendenlauf für das Kinder- und Jugendhospiz', 'Vortrag Kinder- und Jugendhilfe',
    'Tanzabend im Kinder- und Jugendhaus', 'Turnier im Kinder- und Jugendzentrum', 'Benefizlauf Jugendhospiz Bonn', 'Spende an die Kinder- und Jugendklinik',
    'Turnier im CJD Jugenddorf']) assert.deepEqual(ageOf(t), [], t);
  // … and the words beside them still are
  for (const t of ['Kinderturnen', 'Kinderhandball', 'Kinder-Weihnachtsfeier', 'Kinderklettern', 'Kinderschwimmen', 'Jugendtraining',
    'Jugendfeuerwehr-Lauf', 'Jugendzeltlager', 'Jugend-Hallenturnier', 'Jugendabteilung', 'Kinder- und Jugendturnier', 'Kinder- und Jugendtraining',
    'Schwimmkurs für Kinder- und Jugendliche',
    'Kinder-Turnier']) assert.deepEqual(ageOf(t), ['nachwuchs'], t);
});

test('ageOf: years of membership are no ages', () => {
  for (const t of ['Ehrung für 10-15 Jahre Mitgliedschaft', 'Jubilarehrung (10 bis 15 Jahre Mitgliedschaft)', 'Ehrung: 10-15 Jahre Vereinszugehörigkeit',
    'Ehrung 10 – 15 Jahre im Verein', 'Ehrung der Mitglieder mit 10 bis 15 Jahren Mitgliedschaft', 'Ehrung für 10-15 Jahre BSC-Mitgliedschaft',
    'Ehrung für 10-15 Jahre Clubmitgliedschaft']) assert.deepEqual(ageOf(t), [], t);
  assert.deepEqual(ageOf('Turnen für Kinder von 6 bis 10 Jahren'), ['u11', 'u9', 'u7']);
  assert.deepEqual(ageOf('Nikolausfeier für SSF Mitglieder (6-10 Jahre)'), ['u11', 'u9', 'u7']);
  assert.deepEqual(ageOf('Kinderturnen für 3-6 Jahre'), ['u7']);
  assert.deepEqual(ageOf('Feriencamp 8-12 Jahre, Mitglieder frei'), ['u13', 'u11', 'u9']);
});

test('ageOf: real titles keep their classes when the club is known', () => {
  for (const [id, title, want] of REAL) assert.deepEqual(ageOf(title, club(id)), want, `${id}: ${title}`);
});

test('ageOf: in a pairing only the club\'s own side names its class, and a youth word alone names none', () => {
  const bsc = { name: 'Bonner SC', aliases: ['BSC'] };
  const baskets = { name: 'Telekom Baskets Bonn' };
  const roleber = { name: 'Bonner SV Roleber', aliases: ['BSV Roleber'] };
  assert.deepEqual(ageOf('Telekom Baskets Bonn vs. FC Bayern München U19 - Testspiel', baskets), [], 'the opponent\'s class');
  assert.deepEqual(ageOf('FC Bayern München U19 vs. Telekom Baskets Bonn', baskets), []);
  assert.deepEqual(ageOf('Telekom Baskets Bonn U16 - RheinStars Köln', baskets), ['u17'], 'the club\'s own');
  assert.deepEqual(ageOf('RheinStars Köln U14 - Telekom Baskets Bonn U16', baskets), ['u17']);
  assert.deepEqual(ageOf('Bonner SC - FC Hennef 05 U17', bsc), []);
  assert.deepEqual(ageOf('FC Hennef 05 A-Jugend - Bonner SC', bsc), []);
  assert.deepEqual(ageOf('Bonner SC-SV Beuel 06 U15', bsc), [], 'a bare hyphen between two names parts them too');
  // … but only at the club's name: a compound's hyphen makes no pairing, and the class before it is the club's.
  assert.deepEqual(ageOf('U12-Turnier beim Bonner SC', bsc), ['u13']);
  assert.deepEqual(ageOf('C-Jugend-Turnier des BSV Roleber', roleber), ['u15']);
  assert.deepEqual(ageOf('Jugend-Hallenturnier des Bonner SC', bsc), ['nachwuchs']);
  assert.deepEqual(ageOf('Bonner SC U15-SV Beuel 06', bsc), ['u15'], 'the club\'s own team before the hyphen');
  assert.deepEqual(ageOf('BSC-Jugend beim Turnier in Köln', bsc), ['nachwuchs'], 'a compound with the club\'s name is no pairing');
  assert.deepEqual(ageOf('BSC-Jugend 07 Bergheim', bsc), [], 'an opponent called „Jugend 07" is one');
  // What stands outside the pairing counts whoever comes first: a lead up to a colon, a label, a league code in brackets.
  assert.deepEqual(ageOf('U14w: BG Bonn 2 - Bonner SV Roleber', roleber), ['u15']);
  assert.deepEqual(ageOf('B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', roleber), ['u17']);
  assert.deepEqual(ageOf('SV Beuel 06 - BSV Roleber (U13 Kreisliga)', roleber), ['u13']);
  assert.deepEqual(ageOf('U17 Pokal - SV Beuel 06 - BSV Roleber', roleber), ['u17']);
  assert.deepEqual(ageOf('SV Beuel 06 - BSV Roleber - C-Junioren Kreispokal', roleber), ['u15']);
  // No side names the club, or both do: every class of the title counts — a youth word alone still does not.
  assert.deepEqual(ageOf('wB3 vs. HV Erftstadt', bsc), ['u17']);
  assert.deepEqual(ageOf('Bonner SC U17 - Bonner SC U16', bsc), ['u17']);
  assert.deepEqual(ageOf('TuS Dransdorf - Jugend 07 Bergheim'), []);
  assert.deepEqual(ageOf('Jugendtraining', bsc), ['nachwuchs'], 'without a pairing the word counts');
  // A spaced dash before a hall, a time, a group or a festivity parts no teams: the youth word counts …
  for (const t of ['Jugendtraining - Halle 2', 'Kindertraining – 17:00 Uhr', 'Jugend - Weihnachtsfeier', 'Kinderturnen - Gruppe 1', 'Jugendtraining - fällt aus',
    'Kids Camp - Herbstferien', 'Schwimmkurs für Kinder - Anfänger', 'Nachwuchs - Sichtungstag', 'Jugend – Sportplatz Roleber', 'Kinder - Sa 10 Uhr', 'Jugend - Hallenturnier',
    'Jugend - Sporthalle Beuel-Ost', 'Mädchen – ab 18 Uhr', 'Jugend - Kreispokal']) {
    assert.deepEqual(ageOf(t, bsc), ['nachwuchs'], t);
    assert.deepEqual(ageOf(t), ['nachwuchs'], t);
  }
  // … and between two names it still does not, whatever a name holds.
  for (const t of ['TuS Dransdorf - Jugend 07 Bergheim', 'Herren - Jugend 07 Bergheim', 'SC Westfalia Kinderhaus - Preußen Münster II', 'JSG Beuel - Kinderhaus Münster',
    '1. Herren – Jugend 07 Bergheim (Kreispokal)', 'SV Halle - Jugend 07 Bergheim', 'TV Mülheim - Jugend 07 Bergheim', 'Jugend 07 Bergheim vs. Sportplatz-Elf', 'Jugend 07 Bergheim - Marienfeld',
    'FC Hennef 05 - Jugend 07 Bergheim 2:1', 'Tura Oberdrees - Jugend 07 Bergheim', 'Jugend: SV Beuel 06 - Fortuna Köln']) {
    assert.deepEqual(ageOf(t, bsc), [], t);
    assert.deepEqual(ageOf(t), [], t);
  }
  // A label in one half parts no teams only when the other half is no team either: was youth, a label cancelled the pairing.
  for (const t of ['TSV Bonn - Jugend 07 Bergheim, 3. Spieltag', 'Jugend 07 Bergheim - SV Ennert Hallenturnier', 'SV Halle 2 - Jugend Eintracht']) {
    assert.deepEqual(ageOf(t), [], t);
  }
});

test('ageOf: the title alone decides — a tag names no class', () => {
  assert.equal(ageOf.length, 1, 'the title, and optionally the club');
  assert.ok(!('age' in fresh('Heimspiel gegen RK Heusenstamm', { tags: ['Jugend', 'U14'] })));
  assert.deepEqual(fresh('U18 Training', { tags: ['Jugend', 'U16'] }).age, ['u19']);
  assert.deepEqual([underAge('u17'), underAge('u15w'), underAge('u'), underAge('unter')], [17, 15, null, null]);
});

test('ageOf: a long hostile title costs no more than a short one', () => {
  const pieces = ['A- und ', 'U 1', 'A-/', 'Jugend ', 'U12-', ' - ', '(', 'mA', 'J1', '6-', 'Kreisliga A Jugend ', 'u', ' vs ', '1 bis '];
  const start = performance.now();
  for (const p of pieces) ageOf(p.repeat(Math.ceil(200 / p.length)).slice(0, 200), { name: 'Bonner SC', aliases: ['BSC'] });
  for (const p of pieces) ageOf(p.repeat(20000));
  // … with the club too: only the first hyphens of a title are tried as the one between two names.
  ageOf('ab-'.repeat(20000), { name: 'Bonner SC', aliases: ['BSC'] });
  assert.equal(homeGame(`${'Hallen-'.repeat(20)}Bonner SC-SV Beuel 06`, null, { name: 'Bonner SC' }, 'spiel'), null, 'past the hyphens that are tried');
  assert.ok(performance.now() - start < 2000, `${Math.round(performance.now() - start)} ms`);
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
  const refreshed = accepted.events.map((e) => refreshEvent(e, ctx.clubsById));
  assert.deepEqual(refreshed, events, 'the refresh restores the snapshot');
  for (const e of refreshed) assert.deepEqual(Object.keys(e), eventKeys(e), `${e.title}: keys in contract order`);
  for (const e of events) assert.equal(refreshEvent(e, ctx.clubsById), e, `${e.title}: nothing moves under unchanged rules`);
  // The stored classes are never kept: what the title does not name today goes, what it names comes.
  const stale = { ...events.find((e) => !e.age && !e.timeUnknown), title: 'Bonner SC - Westfalia Rhynern', age: ['nachwuchs'] };
  assert.deepEqual(Object.keys(refreshEvent(stale)), EVENT_KEYS, 'a stale class is dropped, key and all');
  assert.deepEqual(refreshEvent({ ...stale, title: 'U18 Heimspiel' }).age, ['u19']);
  assert.ok(!('age' in refreshEvent({ ...stale, title: 'Telekom Baskets Bonn vs. FC Bayern München U19', club: 'tbb', age: ['u19'] }, new Map([['tbb', { name: 'Telekom Baskets Bonn' }]]))), 'the club tells the sides apart');
  const dated = { ...events.find((e) => e.timeUnknown), title: 'U12 Turnier' };
  assert.deepEqual(Object.keys(refreshEvent(dated)).slice(-2), ['age', 'timeUnknown']);
});

test('dedup: two youth classes at the same minute are two teams, a youth word alone fits any class', () => {
  const ev = (source, title) => {
    const age = ageOf(title);
    return { id: `${source}${title}`, club: 'c', sports: ['handball'], title, start: '2026-10-17T15:00:00+02:00', source, ...(age.length ? { age } : {}) };
  };
  const apart = (a, b) => dedupe([ev('c/a', a), ev('c/b', b)], new Map([['c/a', 0], ['c/b', 1]])).dropped === 0;
  assert.ok(apart('Heimspieltag A-Jugend', 'Heimspieltag B-Jugend'));
  assert.ok(apart('mC1 Heimspiel gegen HV Erftstadt', 'wB1 Heimspiel gegen HV Erftstadt'));
  assert.ok(apart('Heimspiel U12', 'Heimspiel U14'));
  assert.ok(!apart('Heimspieltag A-Jugend', 'A-Jugend: Heimspieltag'), 'the same class still merges');
  assert.ok(!apart('Heimspiel U18', 'Heimspiel A-Jugend U18'), 'so do two names of one class');
  assert.ok(!apart('Sommerfest der Jugend', 'Sommerfest'), 'a date only one side calls youth is still one date');
  // One side names the class, the other only youth: one date.
  assert.ok(!apart('Open Sunday für Kids', 'Open Sunday für Kids (6-10 Jahre)'));
  assert.ok(!apart('Jugendtraining', 'Jugendtraining U14'));
  // Handball's codes: the first letter is the side, the digit the team.
  assert.ok(apart('mC1 Heimspiel gegen HV Erftstadt', 'wC1 Heimspiel gegen HV Erftstadt'), 'boys and girls of one class');
  assert.ok(apart('mC1 Heimspiel gegen HV Erftstadt', 'mC2 Heimspiel gegen HV Erftstadt'), 'two teams of one class');
  assert.ok(!apart('mC1 Heimspiel gegen HV Erftstadt', 'Handball mC1: Heimspiel gegen HV Erftstadt'), 'one team, two sources');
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
  // The opening view: the next seven days' home games — the two youth games of those days are not in it.
  const week = (o) => titles(applyFilters(events, state(o), ctx));
  assert.deepEqual(week({ alter: 'jugend' }), ['B-Junioren Kreisliga: BSV Roleber – SV Beuel 06', 'U16/U18 Heimturnier']);
  assert.equal(week({}).length + 2, week({ alter: 'alle' }).length);
  assert.ok(!week({}).some((t) => /Junioren|U16/.test(t)));
  // Classes on `alle` or `erwachsene` are no filter: they belong to „Jugend“.
  assert.equal(applyFilters(events, every({ alter: 'alle', klasse: ['u17'] }), ctx).length, all.length);
});

test('adults, general dates and look-alikes get no class and stay in the default view', () => {
  for (const title of NONE) {
    const e = fresh(title);
    assert.ok(e && !('age' in e), `${title}: ${e?.age}`);
    assert.deepEqual(applyFilters([e], every({ alter: 'erwachsene' }), ctx), [e], `${title}: shown by default`);
    assert.deepEqual(applyFilters([e], every({ alter: 'jugend' }), ctx), [], `${title}: not among the youth dates`);
  }
  for (const [title, want] of READ) {
    const e = fresh(title);
    assert.deepEqual(e.age, want, title);
    assert.deepEqual(applyFilters([e], every({ alter: 'erwachsene' }), ctx), [], `${title}: out of the default view`);
  }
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

test('feed: a youth date is filed under „Jugend“ and its classes — and differs from its form before `age` in that line alone', () => {
  for (const e of events.filter((x) => x.age)) {
    const { age, ...old } = e;
    const [now, then] = [e, old].map((x) => veventLines(x, { dtstamp: '20260901T000000Z', labels: { rugby: 'Rugby', fussball: 'Fußball' } }));
    assert.equal(now.length, then.length, e.title);
    const moved = now.filter((line, i) => line !== then[i]);
    assert.ok(moved.length === 1 && moved[0].startsWith('CATEGORIES:') && moved[0].includes(',Jugend'), `${e.title}: ${moved.join(' | ')}`);
    const at = now.indexOf(moved[0]);
    assert.equal(now[at].slice(0, then[at].length), then[at], 'the old categories lead the line');
  }

  const opts = { dtstamp: '20260901T000000Z', labels: { rugby: 'Rugby', fussball: 'Fußball' } };
  const by = (title) => veventLines(events.find((e) => e.title === title), opts).find((l) => l.startsWith('CATEGORIES:'));
  assert.equal(by('U16/U18 Heimturnier'), 'CATEGORIES:Rugby,Spiel,Jugend,A-Jugend,B-Jugend');
  assert.equal(by('Trainingslager Jugend'), 'CATEGORIES:Rugby,Training,Jugend');
  assert.equal(by('Training Herren'), 'CATEGORIES:Rugby,Training');
});
