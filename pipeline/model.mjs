// Adapter output → events.json entries. Adapters hand over "raw" events:
//
//   { uid, recurrenceId, title, description, allDay,
//     startMs | startDate, endMs | endDate,        // UTC ms, or 'YYYY-MM-DD' when allDay
//     location, url, status, tags }
//
// normalizeEvent applies the contract: Berlin wall-clock times with offset,
// exclusive all-day ends, caps on text, a title without its feed's furniture
// (tidyTitle), the source's `exclude` list, sports
// from tagMap / keywords / club, the club from the owner or an alias, and the
// kind (match, training, event) from title and tags, for a match whether
// it is a home game, and the youth age classes its title names.
import { createHash } from 'node:crypto';
import { MAX_TITLE, MAX_DESCRIPTION, MAX_LOCATION, MAX_URL } from './contract.mjs';
import { toBerlinIso, berlinDate, addDays, berlinMidnight } from './tz.mjs';
import { safeHttpUrl } from './text.mjs';
import { venueIndex } from '../site/venue.js';
import { AGE_IDS } from '../site/kinds.js';

const validMs = (ms) => Number.isFinite(ms) && Math.abs(ms) <= 8.64e15;

/** sha256(source, uid, recurrenceId), first 16 hex digits. */
export function eventId(sourceKey, uid, recurrenceId = '') {
  return createHash('sha256').update(`${sourceKey}\0${uid}\0${recurrenceId}`).digest('hex').slice(0, 16);
}

/**
 * The uid an event's id is made from: the feed's own, unless the feed hands
 * out new ones with every request or cache refresh (`source.uid`, live
 * 2026-11-30: mytischtennis per request, FuPa per refresh). Then the event's
 * own data names it — its link without query and fragment ("link": a match
 * page; an event without one falls back), or its start and its title as the
 * feed wrote it ("start-title"). The values: registry.mjs `UID_FROM`.
 */
function uidOf(raw, source, start) {
  if (!source.uid) return String(raw.uid);
  const link = source.uid === 'link' ? safeHttpUrl(raw.url) : null;
  if (link) {
    const u = new URL(link);
    return `${u.origin}${u.pathname}`;
  }
  return `${start}|${String(raw.title ?? '').trim()}`;
}

/** Lowercase, diacritics folded (ß → ss), for matching. */
export function fold(s) {
  return s.normalize('NFD').replace(/\p{M}+/gu, '').replace(/ß/g, 'ss').toLowerCase();
}

/** Cut to `max` characters at a word boundary when one is near, with an ellipsis. */
export function clip(text, max) {
  if (text.length <= max) return text;
  // Never half a character: a cut inside a surrogate pair would leave a lone surrogate.
  const cut = text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '');
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.–-]+$/, '') + '…';
}

const isWordChar = (c) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** `needle` occurs in `hay` starting at a word start (both already folded). */
function hasWordStart(hay, needle) {
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (!isWordChar(hay[i - 1])) return true;
  }
  return false;
}

/** `needle` occurs in `hay` as whole words (both already folded). */
function hasWhole(hay, needle) {
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (!isWordChar(hay[i - 1]) && !isWordChar(hay[i + needle.length])) return true;
  }
  return false;
}

/** `needle` occurs in `hay` ending at a word end (both already folded). */
function hasWordEnd(hay, needle) {
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) {
    if (!isWordChar(hay[i + needle.length])) return true;
  }
  return false;
}

// Bonn's postcodes, and the city with the districts a title may name ("Turnier in Beuel").
const BONN_POSTCODE = /\b(5311[13579]|5312[13579]|5317[3579]|5322[579])\b/;
const POSTCODE = /\b\d{5}\b/;
const FILLER = /^(der|die|das|dem|den|am|an|im|beim)$/i;
// "in Kooperation mit …", "in Zusammenarbeit …": an abstract noun names no place (Grafschaft is one).
const ABSTRACT = /(ung|heit|keit|(?<!graf)schaft|arbeit|tion|ment|ismus)$/;
const VENUE_WORD = /(halle|platz|park|stadion|zentrum|schule|arena|hallenbad|freibad|schwimmbad)$/;
// "Pokalspiel in Runde 2", "Meisterschaft in Einzel und Doppel", "Turnier in Präsenz": a capitalised noun, no place.
const NO_PLACE = new Set(['runde', 'einzel', 'doppel', 'mixed', 'prasenz', 'gruppe', 'klasse', 'liga', 'staffel', 'teams',
  'etappe', 'saison', 'bestform', 'eigener', 'zwei', 'drei', 'vier', 'kooperation', 'serie', 'folge', 'teil']);
const BONN_PLACES = ['Bonn', 'Bad Godesberg', 'Godesberg', 'Beuel', 'Hardtberg', 'Duisdorf', 'Tannenbusch',
  'Rheinaue', 'Oberkassel', 'Geislar', 'Kessenich', 'Endenich', 'Poppelsdorf', 'Mehlem', 'Plittersdorf',
  'Friesdorf', 'Dottendorf', 'Lengsdorf', 'Ippendorf', 'Röttgen', 'Venusberg', 'Holzlar', 'Pützchen', 'Vilich',
  'Ramersdorf', 'Limperich', 'Küdinghoven', 'Lannesdorf', 'Muffendorf', 'Pennenfeld', 'Brüser Berg', 'Auerberg',
  'Graurheindorf', 'Buschdorf', 'Dransdorf', 'Medinghoven',
  // the rest of Bonn's 51 Ortsteile (Hauptsatzung § 3, as listed by LVR KuLaDig), and the Ennert
  'Heiderhof', 'Hochkreuz', 'Rüngsdorf', 'Schweinheim', 'Hoholz', 'Holtorf', 'Bechlinghoven', 'Schwarzrheindorf',
  'Vilich-Rheindorf', 'Castell', 'Gronau', 'Lessenich', 'Meßdorf', 'Nordstadt', 'Südstadt', 'Weststadt', 'Ückesdorf',
  'Hardthöhe', 'Ennert'].map(fold);
// Ortsteile whose name another town has too (Gronau in Westfalen, Schweinheim near Euskirchen, every
// city's Südstadt): home only when the club's own venue or district names it.
const AMBIGUOUS_PLACES = ['Gronau', 'Schweinheim', 'Lessenich', 'Nordstadt', 'Südstadt', 'Weststadt'].map(fold);
const clubNames = (club, p) => [club?.district, ...(club?.venues ?? []).flatMap((v) => [v.name, v.address])]
  .some((s) => s && hasWhole(fold(s), p));

// "gegen" makes a match only next to a team — after a team word ("Herren gegen …") or before a
// number or a club abbreviation within two words ("gegen den 1. FC", "gegen Bonner SC");
// "Yoga gegen Rückenschmerzen" is none.
// A number is no team when it is a time ("gegen 19 Uhr", "gegen 18:30"); an abbreviation is none inside a word
// ("TV-Spot") unless a Bonn place follows the hyphen ("TuS-Pützchen"); a club name that is also a noun
// needs a word after it that is no article and no abstract noun (ABSTRACT; "gegen Eintracht Bonn", not
// "Demo gegen die Union" or "Infoabend gegen Union Investment").
const GEGEN_TEAM = new RegExp('(?:^|\\s)gegen\\s+(?:\\S+\\s+)?(?:\\d(?!\\d*(?:(?:[.:]\\d+)?\\s*uhr|[.:]\\d{2}))'
  + '|(?:tus|tsv|tv|sv|fc|vfl|vfb|vfr|sc|sg|hsg|jsg|bsv|btv|esv|ssv|fsv|djk|spvgg|ttc|ttv|rk|rc|thc|hc|bc|mtv|blau-weiss|rot-weiss|grun-weiss|schwarz-weiss)'
  + `(?:(?![\\p{L}\\p{N}-])|-(?:${BONN_PLACES.join('|')})(?![\\p{L}\\p{N}]))`
  + '|(?:eintracht|borussia|fortuna|union|viktoria|germania|alemannia|concordia)\\s+(?!(?:der|die|das|des|dem|den|und|in|im|am)(?![\\p{L}\\p{N}]))'
  + `(?![\\p{L}\\p{N}-]*${ABSTRACT.source.slice(0, -1)}(?![\\p{L}\\p{N}]))[\\p{L}\\p{N}])`, 'u');
const TEAM_GEGEN = /(?:^|\s)(?:herren|damen|frauen|manner|jugend|mannschaft|team|senioren|u\d{1,2}[mwx]?)\s+gegen\s/;

// A Treff is a training when a sport stands before it ("Lauftreff", "Rad-Treff", "Nordic-Walking-Treff") — each sport
// of registry/sports.json by the stem of its keywords, and a few more; any other is a meeting place for a group, a social date
// ("Jugendtreff", "Fantreff", a bare "Treff").
const TREFF = /(\p{L}+)-?treff(?![\p{L}\p{N}])/gu;
const SPORT_BEFORE_TREFF = new RegExp('(?:lauf|laufer|jogging|joggen|walk|walking|walker|marathon|athletik|rad|radler|radfahrer|bike|biker|mtb|schwimm|schwimmer|freiwasser'
  + '|wander|wanderer|kletter|boulder|skate|skater|skating|ski|paddel|paddling|kanu|kajak|ruder|segel|tennis|padel|badminton|ball|football|hockey|rugby'
  + '|quidditch|cricket|frisbee|ultimate|golf|yoga|pilates|fitness|gymnastik|turn|turnen|tanz|athlon|judo|karate|taekwondo|box|boxen|verteidigung'
  + '|fecht|fechter|bogenschutzen|sport|^kraft|^bogen)$');
// The card game, alone or in a compound ("Preisskat", "Skatturnier") — not "Skate", "Skating", "Muskat".
const SKAT = /(?<!mu)skat(?![ei])/;
// An evening of games, written with a hyphen ("Spieleabend" in one word holds no bare "Spiele").
const GAMES_EVENING = /(?<![\p{L}\p{N}])spiele-(?:abend|nachmittag|treff)/u;

// A word ending in -spiel is a match ("Heimspiel", not "Beispiel"); the bare word is one too, but not as one of
// a pair ("Sport, Spiel und Spaß", "Spiel- und Sportfest", "Spaß & Spiel").
const COMPOUND_SPIEL = /\p{L}(?<!bei)spiele?(?![\p{L}\p{N}])/u;
const BARE_SPIEL = /(?<![\p{L}\p{N}])(?<!(?:und|&|\+)\s{1,3})spiele?(?![\p{L}\p{N}])(?!-?\s{0,3}(?:und(?![\p{L}\p{N}])|&|\+))/u;

// "1. Damen – RTHC Leverkusen": a numbered team, then an opponent after a dash.
const TEAM_VS = /\b\d\.\s?(damen|herren|frauen|manner|mannschaft)\b.*\s[–-]\s/;

/**
 * What a date is for — 'training', 'spiel' or 'veranstaltung' (site/kinds.js)
 * — from its title and tags: a training word wins over a match word, a
 * celebration, trophy handover, board or card game is an event; with neither, the
 * source's own `kind` (a single-purpose feed), else an event.
 */
export function eventKind(title, tags = [], source = null) {
  const t = fold([title, ...tags].join(' \n '));
  if (t.includes('training') || t.includes('practice') || ['gym', 'activate', 'sportshall'].some((w) => hasWhole(t, w))
    || [...t.matchAll(TREFF)].some((m) => SPORT_BEFORE_TREFF.test(m[1]))
    || hasWordStart(t, 'tryout') || hasWordStart(t, 'try-out')) return 'training';
  // A celebration, a trophy handover, a briefing, a party, a board or a card game, a Treff without a sport (a training
  // returned above) is no match, whatever else the title says ("Fantreff vor dem Heimspiel"; "Wir feiern … –
  // Jubiläumsspiel" is still one: a word ending in -spiel outweighs the verb, a bare "Spiel" not).
  if (hasWordEnd(t, 'feier') || /treff(?![\p{L}\p{N}])/u.test(t) || (hasWhole(t, 'feiern') && !/\p{L}spiel(?![\p{L}\p{N}])/u.test(t))
    || ['feierstunde', 'ubergabe', 'besprechung', 'brettspiel', 'kartenspiel', 'gesellschaftsspiel', 'game night', 'doppelkopf'].some((w) => t.includes(w))
    || hasWordEnd(t, 'party') || SKAT.test(t) || GAMES_EVENING.test(t)) return 'veranstaltung';
  if (COMPOUND_SPIEL.test(t) || BARE_SPIEL.test(t)
    || ['spieltag', 'turnier', 'tourney', 'meisterschaft', 'championship', 'pokal', 'wettkampf', 'regatta', 'ligatermin'].some((w) => t.includes(w))
    || hasWordEnd(t, 'liga') || hasWordEnd(t, 'finale') || ['vs', 'derby', 'cup', 'game', 'match', 'friendly', 'friendlies'].some((w) => hasWhole(t, w))
    || TEAM_VS.test(t) || GEGEN_TEAM.test(t) || TEAM_GEGEN.test(t)) return 'spiel';
  return source?.kind ?? 'veranstaltung';
}

// A pairing "Home - Away" / "Home vs. Away" / "Home : Away"; league feeds write the host first.
// Read on the title as written (the age classes need its capitals), so "VS" is matched as such.
const PAIR_SEP = /\s(?:[-–—:]|vs\.?)\s/gi;
const BARE_HYPHEN = /(?<=[\p{L}\p{M}\p{N}.])-(?=\p{L})/gu;
// What may stand between a club's name and a bare hyphen after it: its team, a number or a word ("Telekom Baskets
// Bonn 4-…", "Bonner SC II-…", "Bonner SC Damen-…", "Bonner SC 2. Herren-…").
const TEAM_WORD = '(?:\\s+(?:damen|herren|frauen|manner|madchen|jungen|jugend|junior(?:en|innen)|senior(?:en|innen)|mixed))?';
const TEAM_MARK = `${TEAM_WORD}(?:\\s+\\S{1,4})?${TEAM_WORD}\\s*`;
const TEAM_BEFORE_HYPHEN = new RegExp(`^${TEAM_MARK}$`);
// Each hyphen tried reads the whole title: only the first few are (a real pairing holds one or two before its own).
const MAX_HYPHENS = 8;
const ALNUM = /[\p{L}\p{N}]/u;
// What a club's name is joined to in a compound of its own ("BTHV-Turnier in Köln", "Bonner SC-Hallenmasters",
// "BSC-Jugend beim Cup"): a date or a group of the club, no opponent ("Jugend 07 Bergheim" is one).
const COMPOUND_TAIL = /^\p{L}*(?:turnier|tourney|cup|pokal|masters|open|camp|fest|feier|party|tag|treff|training|spiele?|meisterschaft(?:en)?|liga|lauf|mannschaft|jugend(?!\s*\d)|nachwuchs|damen|herren|frauen|manner|junior(?:en|innen)|senior(?:en|innen)|mitglieder|fans|versammlung|fahrt|abend|event|challenge|trophy|kurs|lehrgang|workshop|lager)(?![\p{L}\p{N}])/u;
// What a feed puts before or after the pairing: the matchday, the round, the competition.
const PAIR_LABEL = /spieltag|pokal|liga|league|finale|runde|cup|bbl|meisterschaft|play-?off|testspiel|freundschaftsspiel/;

const VS = /\svs\.?\s/i;
const BRACKETS = /\([^()]*\)/g;
// What stands beside a spaced dash and is no team (folded): a time, a venue, a training, a group, a date of the
// club's own, a word that calls it off. Towns end like some of them ("Bergheim", "Krefeld"): -heim and -feld are none.
const NO_TEAM = new RegExp('\\d{1,2}[:.]\\d{2}|\\d\\s*uhr(?![\\p{L}\\p{N}])|(?<![\\p{L}\\p{N}])(?:mo|di|mi|do|fr|sa|so)\\.?\\s+\\d|(?:mon|diens|donners|frei|sams|sonn)tag|mittwoch'
  + '|halle\\s*\\d|\\p{L}(?:halle|platz|bad|zentrum|stadion|schule|raum|saal)(?![\\p{L}\\p{N}])|(?:vereins|club|sport)heim'
  + '|training|turnen|gruppe|anfanger|fortgeschritten|ferien|anmeldung|sitzung|versammlung|workshop|lehrgang|turnier|ausflug'
  + '|(?:kurs|treff|camp|feier|fest|lager|tag|fahrt|cup|pokal|termin)(?![\\p{L}\\p{N}])|fallt|abgesagt|ausfall|absage', 'u');
// A half that is a group and nothing else ("Jugend", "Kinder", "Mädchen und Jungen"): no team's name.
const GROUP_ALONE = /^[\s&/+,-]*(?:(?:jugend|kinder|kids|nachwuchs|madchen|jungen|junior(?:en|innen)?|schuler(?:innen)?|knaben|youth|bambini|minis|und)[\s&/+,-]*)+$/;

/**
 * The pairing a title holds, or null: `sides` — the two halves as written,
 * split where only one of them names the club (its name or an alias) —,
 * `own` — the index of the club's half —, `labels` — what stands before or
 * after the pairing ("3. Spieltag - Bonner SC - Fortuna Köln", "A vs. B -
 * easyCredit BBL": a label at either end is no side). A title with a spaced
 * separator that no split decides is a pairing without sides (`own` null).
 * Without a spaced separator a bare hyphen between two names is tried
 * ("Bonner SV Roleber-Telekom Baskets Bonn 5"), so "Blau-Weiss Bonn" is
 * split in vain — and is no pairing. Only a hyphen at the club's name parts
 * two names (the name, at most its team, the hyphen — or the hyphen, the
 * name): "U12-Turnier beim Bonner SC" and "BTHV beim Hallen-Cup in Köln"
 * hold a hyphen of their own and are no pairing. Nor is the club's name in a
 * compound ("BTHV-Turnier in Köln", "Jugend-BSC Hallenturnier", COMPOUND_TAIL).
 */
function pairingOf(title, club) {
  const names = [club?.name, ...(club?.aliases ?? [])].filter(Boolean).map(fold);
  const named = (s) => names.some((n) => hasWhole(fold(s), n));
  const parts = title.split(PAIR_SEP);
  const labels = [];
  const label = (s) => PAIR_LABEL.test(fold(s)) && !named(s);
  while (parts.length > 2 && label(parts[0])) labels.push(parts.shift());
  while (parts.length > 2 && label(parts.at(-1))) labels.push(parts.pop());
  const decided = (sides) => {
    const before = named(sides[0]);
    return before !== named(sides[1]) ? { sides, own: before ? 0 : 1, labels } : null;
  };
  if (parts.length > 1) {
    for (let i = 1; names.length && i < parts.length; i++) {
      const found = decided([parts.slice(0, i).join(' - '), parts.slice(i).join(' - ')]);
      if (found) return found;
    }
    // No split decides. Two names still make a pairing — a half that is a hall, a time, a group or a date of its
    // own makes none ("Jugendtraining - Halle 2"): that dash parts no teams. Unless another half is a team: neither
    // such a half nor a group alone ("TSV Bonn - Jugend 07 Bergheim, 3. Spieltag" is a pairing, "Jugend - Kreispokal" none).
    const half = (s) => fold(s.replace(BRACKETS, ' '));
    const team = (s) => !NO_TEAM.test(half(s)) && !GROUP_ALONE.test(half(s));
    return VS.test(title) || !parts.some((s) => NO_TEAM.test(half(s))) || parts.some(team) ? { sides: null, own: null, labels } : null;
  }
  if (!names.length) return null;
  const atHyphen = (side, first) => names.some((n) => {
    const s = fold(side);
    if (!first) return s.startsWith(n) && !ALNUM.test(s.charAt(n.length));
    const at = s.lastIndexOf(n);
    return at >= 0 && !ALNUM.test(s.charAt(at - 1)) && TEAM_BEFORE_HYPHEN.test(s.slice(at + n.length));
  });
  // On the other side of the hyphen stands a name: a capital or a word in lower case that is not inflected
  // ("ratiopharm ulm", not "BSC-eigenes Turnier"), and no word the club's own compound is made of
  // ("Bonner SC-Hallenmasters", "Jugend-BSC Hallenturnier").
  const opponent = (side) => (/^\p{Lu}/u.test(side) || !/^\p{Ll}*(?:e|es|er|en|em)(?![\p{L}\p{N}])/u.test(side)) && !COMPOUND_TAIL.test(fold(side));
  let tried = 0;
  for (const m of parts[0].matchAll(BARE_HYPHEN)) {
    if (++tried > MAX_HYPHENS) break;
    const found = decided([parts[0].slice(0, m.index), parts[0].slice(m.index + 1)]);
    if (found && atHyphen(found.sides[found.own], found.own === 0) && opponent(found.sides[1 - found.own])) return found;
  }
  return null;
}

/** The club's side in a pairing title: true when it is named first, false when second, null when no split decides. */
function pairingSide(title, club) {
  const own = pairingOf(title, club)?.own ?? null;
  return own === null ? null : own === 0;
}

/**
 * Whether a match is a home game: true, false, or null when nothing says.
 * Only games have one. The title's own word wins ("(auswärts)" in a Bonn hall
 * is still away), then a pairing that names the club ("SV Ennert - Bonner SV
 * Roleber" in Bonn is away), then the place: one of the club's venues or a Bonn postcode
 * is home, another postcode is away, else the word Bonn is home; last, a title
 * "… in <Ort>" (an Ortsteil another town shares counts only when the club's
 * venue or district names it).
 */
export function homeGame(title, location, club, kind) {
  if (kind !== 'spiel') return null;
  const t = fold(title);
  if (hasWordStart(t, 'auswarts') || hasWhole(t, 'away')) return false;
  if (hasWhole(t, 'heim') || hasWhole(t, 'home') || hasWordStart(t, 'heimspiel') || hasWordStart(t, 'heimturnier')) return true;
  // "zu Gast bei(m) …": away (a home word before it wins: „Kita zu Gast beim Heimspiel") — unless the host named is the club itself ("Fortuna Köln zu Gast beim Bonner SC").
  const host = /(?<![\p{L}\p{N}])gast beim? (.+)/u.exec(t)?.[1];
  if (host) return [club?.name, ...(club?.aliases ?? [])].some((n) => n && hasWhole(host, fold(n)));
  const side = pairingSide(title, club);
  if (side !== null) return side;
  if (location) {
    if (venueIndex(location, club?.venues) >= 0) return true;
    const l = fold(location);
    if (BONN_POSTCODE.test(l)) return true;
    if (POSTCODE.test(l)) return false;
    if (hasWhole(l, 'bonn')) return true;
  }
  // "… in <Ort>": a Bonn place at the start or past articles and venue words ("in der Turnhalle
  // der Gesamtschule Beuel") is home ("Bonn-Beuel" too, "Köln-Südstadt" not); a capitalised
  // first word that is no venue is a place elsewhere.
  const phrase = /(?:^|\s)in\s+(.+)/u.exec(title)?.[1];
  if (phrase) {
    const ws = phrase.split(/\s+/);
    for (let i = 0; i < ws.length; i++) {
      const rest = `${fold(ws.slice(i).join(' ')).replace(/[^\p{L}\p{N}\s-]/gu, ' ')} `;
      // A shared Ortsteil continued by a hyphen is the other town's ("Gronau-Epe"), unless Bonn's ("Lessenich-Meßdorf").
      const p = BONN_PLACES.find((q) => rest.startsWith(`${q} `) || (rest.startsWith(`${q}-`)
        && (!AMBIGUOUS_PLACES.includes(q) || BONN_PLACES.some((r) => rest.startsWith(`${q}-${r} `)))));
      if (p) return AMBIGUOUS_PLACES.includes(p) && !clubNames(club, p) ? null : true;
      if (!FILLER.test(ws[i]) && !VENUE_WORD.test(fold(ws[i]))) break;
    }
    if (/^\p{Lu}/u.test(phrase) && !VENUE_WORD.test(fold(ws[0])) && !ABSTRACT.test(fold(ws[0]))
      && !NO_PLACE.has(fold(ws[0]).replace(/[^\p{L}]+$/u, ''))) return false;
  }
  return null;
}

const LOCATION_NOISE = /^(deutschland|germany|nordrhein[- ]westfalen|nrw|stadtbezirk .+|regierungsbezirk .+)$/i;
// Parts taken up at most. Five are kept; the rest is room for a postcode that joins its city or drops out. Each
// part is compared with every one taken before it, so without an end a place of thousands of parts takes minutes.
const LOCATION_PARTS = 20;

// A place written in capitals throughout ("SPORTHALLE BEUEL-OST GESAMTSCHULE, BONN") is set in title case. Only
// then (ß has no capital in such a feed): in mixed text a capital word is a name ("EWE ARENA"). A short word is a
// code and stays (TSV, GWN, DU), unless it is a common one or an abbreviation with its dot ("STR.", "ST.").
const CAPS_SMALL = new Set(['AM', 'AN', 'AUF', 'BEI', 'DAS', 'DEM', 'DEN', 'DER', 'DES', 'DIE', 'IM', 'IN', 'UM', 'UND', 'VON', 'VOR', 'ZU', 'ZUM', 'ZUR']);
const CAPS_SHORT = new Set(['ALT', 'AUE', 'BAD', 'DOM', 'HOF', 'NEU', 'OST', 'SEE', 'SÜD', 'TAL', 'TOR', 'UNI', 'WEG']);
const ROMAN = /^[IVX]+$/;
const capsOnly = (text) => !/[^\P{Ll}ß]/u.test(text);
function titleCase(part) {
  let lead = true;
  return part.replace(/[\p{L}\p{M}]+/gu, (w, at) => {
    const first = lead;
    lead = false;
    const title = w[0] + w.slice(1).toLowerCase();
    if (CAPS_SMALL.has(w)) return first ? title : w.toLowerCase();
    // A Roman numeral stays, with its dot too ("II. GYMNASIUM"); four letters are a word when a vowel is among
    // them (not BTHV, DLRG).
    if (ROMAN.test(w)) return w;
    if (w.length >= 4 ? /[AEIOUYÄÖÜ]/.test(w) : CAPS_SHORT.has(w) || (w.length > 1 && part[at + w.length] === '.')) return title;
    return w;
  });
}

/**
 * Readable place text: geocoder tails (country, state, "Stadtbezirk …") and
 * repeated parts dropped, a bare postcode merged into the following city
 * ("53113, Bonn" → "53113 Bonn") or dropped, at most five parts; a place in
 * capitals throughout comes out in title case ("SS" stays: never a guessed ß).
 */
export function tidyLocation(text) {
  const whole = String(text ?? '').replace(/\s+/g, ' ');
  const cased = capsOnly(whole) ? titleCase : (p) => p;
  const parts = whole.split(/\s*,\s*/).map((p) => cased(p.trim())).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (out.length === LOCATION_PARTS) break;
    if (LOCATION_NOISE.test(p)) continue;
    // A part that another one already says, as whole words: "Bonn" after "53113 Bonn", not after "Bonner Talweg 5".
    if (out.some((q) => fold(q) === fold(p) || hasWhole(fold(q), fold(p)))) continue;
    out.push(p);
  }
  for (let i = 0; i < out.length - 1; i++) {
    if (/^\d{5}$/.test(out[i]) && !/\d/.test(out[i + 1])) out.splice(i, 2, `${out[i]} ${out[i + 1]}`);
  }
  // A postcode that found no city to join says nothing a reader needs.
  const kept = out.filter((p, i) => !/^\d{5}$/.test(p) || out.length === 1 || i === 0);
  out.length = 0;
  out.push(...kept);
  return clip(out.slice(0, 5).join(', '), MAX_LOCATION) || null;
}

/**
 * Lookup tables for one registry: sports keywords, club aliases. Built once
 * per run and passed to normalizeEvent.
 */
export function buildContext(registry) {
  const keywords = registry.sports
    .flatMap((s) => (s.keywords ?? []).map((k) => ({ sport: s.id, k: fold(k) })));
  const aliases = registry.clubs
    .filter((c) => c.active !== false)
    .flatMap((c) => [c.name, ...(c.aliases ?? [])].map((a) => ({ club: c, a: fold(a) })))
    .sort((x, y) => y.a.length - x.a.length || (x.club.id < y.club.id ? -1 : 1));
  const order = new Map(registry.sports.map((s, i) => [s.id, i]));
  return { keywords, aliases, order, sportIds: new Set(registry.sports.map((s) => s.id)) };
}

function sportsByTags(tags, tagMap) {
  if (!tagMap) return [];
  const map = new Map(Object.entries(tagMap).map(([t, s]) => [fold(t), s]));
  return tags.map((t) => map.get(fold(t))).filter(Boolean);
}

// A keyword counts at a word start; one of this length also inside a compound ("Hallenfußballturnier").
// A shorter one is another sport's ending: "tennis" in Tischtennis, "hockey" in Unihockey. So is a long one
// that names any long effort ("Lesemarathon", "Radmarathon"); Halbmarathon is a keyword of its own.
const COMPOUND_KEYWORD_FROM = 8;
const NEVER_IN_COMPOUND = new Set(['marathon']);

// Short stems that end a compound of their own sport ("Kinderschwimmen", "Sportklettern", "Kinderturnen").
const ALSO_IN_COMPOUND = new Set(['schwimm', 'kletter', 'turnen', 'boulder']);
// A run by any name ("Silvesterlauf", "des Firmenlaufs") — but for the words that only end in -lauf; "Schaulaufen" is none.
const LAUF_END = /(?<!(?:ab|ver|auf|zu|ein|um|an|durch|probe|test|kreis|zeit|lebens|wasser|aus|vor|uber))lauf(?:e?s)?(?![\p{L}\p{N}])/u;
// Before the keywords are read: another sport written apart, and words that only look like one.
const SPORT_PHRASES = [
  [/tisch[- ]tennis|table tennis/g, 'tischtennis'],
  [/walking football/g, 'gehfussball'],
  [/boxenstopp|lauf(?:bahn|zeit|werk|zettel)/g, ' '],
  // Skating, and table tennis' game round the table — as words of their own: a "Stadtrundlauf" and a "Preislauf" are runs.
  [/(?<!\p{L})(?:eis(?:kunst|schnell)?|rund)lauf/gu, ' '],
];

function sportsByKeywords(folded, keywords) {
  const text = SPORT_PHRASES.reduce((t, [from, to]) => t.replace(from, to), folded);
  const inCompound = (k) => ALSO_IN_COMPOUND.has(k) || (k.length >= COMPOUND_KEYWORD_FROM && !NEVER_IN_COMPOUND.has(k));
  return keywords.filter(({ k }) => (inCompound(k) ? text.includes(k) : hasWordStart(text, k) || (k === 'lauf' && LAUF_END.test(text))))
    .map(({ sport }) => sport);
}

const uniqueInOrder = (ids, order) => [...new Set(ids)].sort((a, b) => order.get(a) - order.get(b));

/** The club a platform event names (longest alias first), or null. */
export function clubByAlias(ctx, ...texts) {
  const hay = fold(texts.filter(Boolean).join(' \n '));
  return ctx.aliases.find(({ a }) => hasWhole(hay, a))?.club ?? null;
}

// A title that calls the date off ("Training fällt aus", "Cancelled!", "POSTPONED to 2027: …") marks it
// cancelled; the page strikes it. "Postponed from …" is the new date, which takes place.
// The split verb takes up to five words between its halves ("fällt wegen Hallensperrung aus"), none of them "nicht"
// and none ending a sentence — a date (also a span of days, "24.-26.12.", or one without its last dot), a day's
// number, a weekday or a month cut short keeps its dot ("fällt am 24.12. aus", "am Mo., 3. Mai", "am 24. Dez.").
const DOTTED = '(?:\\d{1,2}\\.(?:[-–/]\\d{1,2}\\.)?(?:\\d{1,2}(?:\\.(?:\\d{4}|\\d{2})?)?)?'
  + '|(?:mo|di|mi|do|fr|sa|so|wg|jan|feb|mar|apr|jun|jul|aug|sept?|okt|nov|dez)\\.),?';
const CALLED_OFF = new RegExp(`(?<![\\p{L}\\p{N}])(?:fallt\\s+(?:(?!nicht(?![\\p{L}\\p{N}]))(?:[^\\s.!?]+|${DOTTED})\\s+){0,5}aus|entfallt|abgesagt|ausgefallen`
  + '|kein (?:spiel-\\s?und\\s+)?training(?:sbetrieb|s-\\s?und\\s+\\p{L}*betrieb)?|cancell?ed|postponed(?!\\W*from))(?![\\p{L}\\p{N}])|ausfall(?![\\p{L}\\p{N}])', 'u');
// … unless that very phrase says the opposite or looks back ("entfällt nicht", "ursprünglich abgesagt").
const NOT_CALLED_OFF = /\b(?:entfallt nicht|nicht abgesagt|ursprunglich abgesagt|(?:not|nicht) (?:cancell?ed|postponed))\b/g;
// The noun stands for the date only at the title's start or end ("ABSAGE Heimspiel", "Absage: Training", "Training
// (Absage)"); elsewhere, and before a word that asks for one, it is the answer a club wants ("Zu- oder Absage bis
// Mittwoch", "Absage bitte per Mail") — as it is where the word right after it asks ("Absage der Teilnahme bitte
// an …", "Absage möglich bis 1.12.: Turnier") or the noun starts a compound ("Absage-Frist beachten"). Further on
// such a word belongs to the date called off ("Absage Training bis Ende Januar", "… – Teilnahme nicht möglich").
const ABSAGE_ASKS = '(?:bitte|bis(?!\\s+auf\\s+weiteres)|moglich|(?:der\\s+)?teilnahme|frist|spatestens|rechtzeitig|erbeten|erforderlich)(?![\\p{L}\\p{N}])';
const ABSAGE = new RegExp('^[^\\p{L}\\p{N}]*absage(?:\\s*(?:[:!–]|-(?!\\p{L})|$)'
  + `|\\s+(?!(?:an|per|bei|oder|und|nur|unter|via|bzw)(?![\\p{L}\\p{N}]))(?!${ABSAGE_ASKS}))|(?:[-–:]\\s*|\\()absage!*\\)?\\s*$`, 'u');
const calledOff = (t) => {
  const text = t.replace(NOT_CALLED_OFF, ' ');
  return CALLED_OFF.test(text) || ABSAGE.test(text);
};

/** Whether a title calls its date off. */
export function titleCancels(title) {
  return calledOff(fold(title));
}

// What a feed puts around a title for its own readers: FuPa's leading emoji ("⚽️ A - B"), the DBB's
// trailing match code ("A-B, 107B611 (SpNr. 3)"). A league or team tag in brackets is content and stays.
// The emoji may come with a skin tone and a separator of its own ("🤾🏽 – A"); all of a lead goes at once.
const TITLE_LEAD = /^\s*(?:\p{Extended_Pictographic}[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\s]*(?:[:–-]\s+)?)*/u;
const TITLE_TAIL = /(?:\s*,\s*[0-9A-Z]{5,8}\s*\(SpNr\.\s*\d+\)\s*)+$/;

/**
 * The published title: feed furniture off both ends. Idempotent, so a kept
 * event (run.mjs refreshEvent) and a fresh one agree; a title that is nothing
 * else stays as it is.
 */
export function tidyTitle(title) {
  return title.replace(TITLE_LEAD, '').replace(TITLE_TAIL, '') || title;
}

// --- age classes ----------------------------------------------------------------
//
// Youth teams are named differently by every sport and feed: football and handball by letter ("A-Jugend",
// "E1-Junioren", "mC2", "wJB"), rugby, basketball and hockey by the under-age number ("U12", "U15W", "wU14",
// "U6-U14"), click-TT by its league code ("J15-2BL": Jugend under 15). One class holds two years, as the letters
// do: A = U18/U19, B = U16/U17 … G = U6/U7 (site/kinds.js AGES). Youth without a readable class
// ("Jugendtraining", "Open Sunday für Kids") is `nachwuchs`. Adults carry nothing — a date without an age is the
// general case, and every doubt ends there: a date wrongly called youth leaves the page's opening view.
// All of it is read from the title alone, with its own capitals: folded, "Ü40" would be an under-age class, and
// click-TT's adult codes ("E1BL": Erwachsene) must not meet football's E-Jugend.
const BANDS = ['u7', 'u9', 'u11', 'u13', 'u15', 'u17', 'u19'];
const YOUNGEST = 5;
const OLDEST = 19;
/** The class of an under-age number: 5–19 its two-year band; U20 and older are adults. */
const bandOf = (n) => (n < YOUNGEST || n > OLDEST ? null : BANDS[Math.max(0, Math.ceil((n - 7) / 2))]);
const letterBand = (letter) => BANDS[6 - (letter.charCodeAt(0) - 65)];

/** "u17", "u15w", "u12m" (a folded word): its under-age number, else null. merge.mjs tells teams apart by it. */
export function underAge(word) {
  const m = /^u(\d{1,2})[mwx]?$/.exec(word);
  return m ? Number(m[1]) : null;
}

const NOT_WORD = '(?![\\p{L}\\p{N}])';
const WORD_START = '(?<![\\p{L}\\p{N}])';
// "U12", "U-16", "U 18", "U15W", "wU14", "MU18", "U16II", "U11er", "U17Junioren"; lowercase only tight ("u14",
// "u-14": "Abfahrt u 14 Uhr" is a time); click-TT's "J19VL", "J15-2BL".
const U_TAIL = `(?:[mwxMWX]|[IVX]{1,3}|er|Junior(?:en|innen))?${NOT_WORD}`;
const U_NUMBER = new RegExp(`${WORD_START}(?:[mwMW]?U([- ]?)(\\d{1,2})${U_TAIL}|[mw]?u-?(\\d{1,2})${U_TAIL}|J(\\d{2})(?![\\p{Ll}\\d]))`, 'gu');
// A spaced "U 18" before a time is the conjunction or a typo ("Mo U 18:30", "U 18 Uhr"); "Linie U 16" is a tram.
const TIME_AFTER = /^(?:[:.]\d|\s?(?:Uhr|h)(?![\p{L}\p{N}]))/u;
const TRAM_BEFORE = /linie\s$/i;
// Two numbers that span a range: "U6-U14", "U12 – U18", "U8 bis U12".
const RANGE_GAP = /^\s*(?:[-–]|bis)\s*$/;
const MAX_GAP = 7;
const YOUTH_WORD = '(?:[Jj]ugend|JUGEND|[Jj]unior(?:en|innen)|JUNIOR(?:EN|INNEN)|Jun\\.|Jgd)';
// "A-Jugend", "E1-Junioren", "B-Jun.", "D-Jgd": the letter bound to the youth word, whatever follows.
const LETTER_TIGHT = new RegExp(`${WORD_START}([A-G])(?:\\d-?|-)${YOUTH_WORD}`, 'gu');
// "C Jugend", "F Jugend Spielfest": apart, only before the whole word ("Kreisklasse C Jugendheim" is a place) and
// not after a word the letter belongs to ("Kreisliga A", "Damen C", "Plan A").
const LETTER_SPACED = new RegExp(`${WORD_START}([A-G])\\d? ${YOUTH_WORD}${NOT_WORD}`, 'gu');
const LETTER_OWNER = /(?:klasse|liga|staffel|gruppe|halle|platz|plan|damen|herren|team)\s$/;
// "männliche Jugend B" (not "Sportjugend E.V.").
const LETTER_AFTER = new RegExp(`${YOUTH_WORD}\\s([A-G])\\d?(?!\\.\\s?V)${NOT_WORD}`, 'gu');
// More letters before one: "A- und B-Jugend", "A-/B-Jugend", "A+B Jugend", "C/D-Jugend", "A bis C-Jugend".
const LETTER_BEFORE = /(?<![\p{L}\p{N}])([A-G])\d?-?\s?(?:[/+&,]|und|bis)\s?$/u;
const MAX_LIST = 6;
// Handball's team codes — männlich, weiblich, gemischt, the letter and the team's number: "mA1", "wC2", "gE3";
// with a J the number may be missing ("wJB"). A bare "mA" is no code ("Vitamin mA"): every team of the one
// handball schedule read (2026-11-30, 361 dates) carries its number.
const TEAM_CODE = new RegExp(`${WORD_START}(?:([mwg])([A-G])(\\d)|([mw])J([A-G])(\\d?))${NOT_WORD}`, 'gu');
// "(6-10 Jahre)": the ages themselves; a child of 10 plays under 11. Years in the club are none ("10-15 Jahre Mitgliedschaft").
const YEARS = /(?<![\p{L}\p{N}])(\d{1,2})\s?(?:[-–]|bis)\s?(\d{1,2})\s+Jahren?(?!\p{L})(?!\s+(?:[\p{L}-]*[Mm]itglied|Vereins|im\s+Verein|Zugehörigkeit|Treue))/gu;
// Handball's youngest, up to 8 years: the F-Jugend's band.
const MINIS = new RegExp(`${WORD_START}Minis${NOT_WORD}`, 'u');
// Youth by a word alone. "Jugendliche" in a title is a topic ("Gesundheit von Kindern und Jugendlichen"), as is
// the dative "Kindern"; the compounds left out are about adults or things (a Jugendherberge is a place, a
// Jugendleiter grown up, Kinderbetreuung a service at an adults' date, the Kinderkrebshilfe the cause of a
// charity run, a Jugendzentrum where the dance takes place).
const JUGEND_THING = 'lich|herberge|stil|trainer|leiter|wart|schutz|arbeit|heim|ausschuss|versammlung|vorstand|kraft|zentrum|haus|amt|hilfe|hospiz|krebs|klinik|dorf';
const YOUTH_ANYWHERE = new RegExp(`jugend(?!${JUGEND_THING})|nachwuchs(?!trainer)`);
const YOUTH_WHOLE = ['kids', 'madchen', 'knaben', 'youth'];
// "Kinder- und Jugendhospiz" is one word written in two: its first half says what the second does ("Kinder- und
// Jugendliche" are both: youth).
const KINDER = new RegExp(`(?<![\\p{L}\\p{N}])kinder(?!n(?![\\p{L}\\p{N}])|schutz|betreuung|schminken|garten|krebs|hospiz|hilf|heim|dorf|haus|klinik`
  + `|-\\s?und\\s+jugend(?:${JUGEND_THING.replace('lich|', '')}))`, 'u');
// With its umlaut, from the title as written: folded, "Prof. Schuler" would be a pupil.
const SCHUELER = /(?<![\p{L}\p{N}])schüler/iu;
// The boys' team, with its capital: "die jungen Wilden" are grown up.
const JUNGEN = new RegExp(`${WORD_START}Jungen${NOT_WORD}`, 'u');
// A date that also names adults or everyone is general ("Vereinsmeisterschaften Jugend und Erwachsene",
// "Eltern-Kind-Turnen", "Familienfest"); a licence course is for coaches.
const NOT_YOUTH_ALONE = ['erwachsen', 'senior', 'herren', 'damen', 'manner', 'frauen', 'famil', 'eltern', 'mitglied'];

/** The youth word a title names without a class — and no adults beside it. `text` as written, NFC. */
function youthWord(text) {
  const t = fold(text);
  if (NOT_YOUTH_ALONE.some((w) => hasWordStart(t, w)) || hasWhole(t, 'fur alle') || t.includes('lizenz')) return false;
  return YOUTH_ANYWHERE.test(t) || hasWordStart(t, 'junior') || YOUTH_WHOLE.some((w) => hasWhole(t, w))
    || KINDER.test(t) || SCHUELER.test(text) || JUNGEN.test(text);
}

/** The classes `text` names; `bare`: a youth word alone counts as `nachwuchs` when it names none. */
function readAges(text, bare) {
  const found = new Set();
  // Every band from the one of `lo` to the one of `hi` (under-age numbers); an end beyond the bands is clamped:
  // "U21-U16" covers up to the A-Jugend, "U4-U8" starts with the youngest.
  const span = (a, b) => {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    if (hi < YOUNGEST || lo > OLDEST) return;
    for (let i = BANDS.indexOf(bandOf(Math.max(lo, YOUNGEST))); i <= BANDS.indexOf(bandOf(Math.min(hi, OLDEST))); i++) found.add(BANDS[i]);
  };
  let last = null; // the previous number and where it ended
  for (const m of text.matchAll(U_NUMBER)) {
    const end = m.index + m[0].length;
    if (TRAM_BEFORE.test(text.slice(Math.max(0, m.index - 6), m.index))
      || (m[1] === ' ' && TIME_AFTER.test(text.slice(end, end + 5)))) { last = null; continue; }
    const n = Number(m[2] ?? m[3] ?? m[4]);
    if (last && m.index - last.end <= MAX_GAP && RANGE_GAP.test(text.slice(last.end, m.index))) span(last.n, n);
    else span(n, n);
    last = { n, end };
  }
  const letters = (m, from) => {
    found.add(letterBand(m[1]));
    // The letters listed before it, nearest first.
    let at = from;
    let next = m[1];
    for (let i = 0; i < MAX_LIST; i++) {
      const before = LETTER_BEFORE.exec(text.slice(Math.max(0, at - 9), at));
      if (!before) break;
      if (before[0].includes('bis')) for (let c = before[1].charCodeAt(0); c <= next.charCodeAt(0); c++) found.add(letterBand(String.fromCharCode(c)));
      else found.add(letterBand(before[1]));
      next = before[1];
      at -= before[0].length;
    }
  };
  for (const m of text.matchAll(LETTER_TIGHT)) letters(m, m.index);
  // A letter that belongs to the word before it takes its youth word along: "Kreisliga A Jugend" names no class
  // and no youth either.
  const rest = [];
  let kept = 0;
  for (const m of text.matchAll(LETTER_SPACED)) {
    if (LETTER_OWNER.test(fold(text.slice(Math.max(0, m.index - 16), m.index)))) {
      rest.push(text.slice(kept, m.index));
      kept = m.index + m[0].length;
    } else letters(m, m.index);
  }
  rest.push(text.slice(kept));
  for (const m of text.matchAll(LETTER_AFTER)) found.add(letterBand(m[1]));
  for (const m of text.matchAll(TEAM_CODE)) found.add(letterBand(m[2] ?? m[5]));
  for (const m of text.matchAll(YEARS)) if (Number(m[2]) <= 18) span(Number(m[1]) + 1, Number(m[2]) + 1);
  if (MINIS.test(text)) found.add('u9');
  if (hasWordStart(fold(text), 'bambini')) found.add('u7');
  if (!found.size && bare && youthWord(rest.join(' '))) found.add('nachwuchs');
  return AGE_IDS.filter((id) => found.has(id));
}

/** A team's handball code in a title ("mC1", "wJB"): { sex: 'm' | 'w' | 'g', letter, number: '' | '1'… }. For merge.mjs. */
export function teamCodes(title) {
  return [...String(title).matchAll(TEAM_CODE)].map((m) => ({ sex: m[1] ?? m[4], letter: m[2] ?? m[5], number: m[3] ?? m[6] }));
}

/**
 * The youth age classes of a date (site/kinds.js AGES, oldest first), [] for
 * adults and everything general. The title alone decides — never the tags —,
 * so a kept event, of which only the title is left (run.mjs refreshEvent),
 * reads as a fresh one. `club` (name and aliases) tells the sides of a
 * pairing apart: an opponent's name does not make the club's adults a youth
 * team ("Telekom Baskets Bonn vs. FC Bayern München U19", "Bonner SC II -
 * Jugend 07 Bergheim"). So in a pairing a youth word alone is never
 * `nachwuchs`, and where one side names the club, only that side counts,
 * with what stands outside the pairing: a label before or after it, a lead
 * up to a colon ("U14w: BG Bonn 2 - Bonner SV Roleber"), a league code in
 * brackets ("… (J19VL)").
 */
export function ageOf(title, club = null) {
  const text = String(title).normalize('NFC');
  const pair = pairingOf(text, club);
  if (!pair) return readAges(text, true);
  if (pair.own === null) return readAges(text, false);
  const other = pair.sides[1 - pair.own];
  const outside = [...pair.labels, ...(other.match(BRACKETS) ?? [])];
  const lead = pair.own === 1 ? other.indexOf(': ') : -1;
  if (lead > 0) outside.push(other.slice(0, lead));
  return readAges([pair.sides[pair.own], ...outside].join(' \n '), false);
}

/**
 * The source's exclusion policy on the published title, also applied to
 * retained events after a build change.
 */
export function excludedEvent(title, tags, source) {
  const values = [title, ...tags].map(fold);
  if (source?.include?.length && !source.include.some((x) => values.some((v) => v.includes(fold(x))))) return true;
  return (source?.exclude ?? []).some((x) => x.startsWith('=')
    ? values.includes(fold(x.slice(1).trim()))
    : values.some((v) => v.includes(fold(x))));
}

/** Only a source explicitly known to use midnight for an unset time gets date-only placeholders. */
export function sourceTiming(event, source) {
  if (!source?.midnightTimeUnknown || event.allDay || event.start.slice(11, 19) !== '00:00:00') return event;
  const start = event.start.slice(0, 10);
  return { ...event, start, end: addDays(start, 1), allDay: true, timeUnknown: true };
}

/**
 * One raw adapter event → an events.json entry, or null when it is dropped
 * (excluded, outside the window, unusable — `onUnusable` is called for the
 * last kind alone, an empty title or an invalid date). `owner` is the club or platform,
 * `kind` 'club' | 'platform', `window` { from, to } as Berlin dates.
 */
export function normalizeEvent(raw, { owner, kind: ownerKind, source, ctx, window, onUnusable = null }) {
  const sourceKey = `${owner.id}/${source.id}`;
  // Clipped first, tidied second: a kept event's stored title is the clipped one.
  const title = tidyTitle(clip(String(raw.title ?? '').trim(), MAX_TITLE));
  const tags = (raw.tags ?? []).map((t) => String(t).trim()).filter(Boolean);
  const foldedTitle = fold(title);
  if (excludedEvent(title, tags, source)) return null;

  // --- time
  let start;
  let end;
  if (raw.allDay) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw.startDate ?? '')) { onUnusable?.(); return null; }
    start = raw.startDate;
    end = /^\d{4}-\d{2}-\d{2}$/.test(raw.endDate ?? '') && raw.endDate > start ? raw.endDate : addDays(start, 1);
  } else {
    // ±8.64e15 ms is the Date range; beyond it every formatter throws.
    if (!validMs(raw.startMs)) { onUnusable?.(); return null; }
    start = toBerlinIso(raw.startMs);
    end = validMs(raw.endMs) && raw.endMs > raw.startMs ? toBerlinIso(raw.endMs) : null;
  }
  const firstDay = raw.allDay ? start : berlinDate(raw.startMs);
  const lastDay = raw.allDay ? addDays(end, -1) : end ? berlinDate(raw.endMs - 1) : firstDay;
  if (lastDay < window.from || firstDay >= window.to) return null;
  // Counted last: an untitled event outside the window or excluded is no loss; one with an invalid date cannot be judged and was counted above.
  if (!title) { onUnusable?.(); return null; }

  // --- club and sports
  let club = ownerKind === 'club' ? owner : clubByAlias(ctx, title, raw.location);
  const textForSports = fold([title, ...tags].join(' \n '));
  let sports;
  if (ownerKind === 'club') {
    const candidates = source.sports ?? owner.sports;
    if (candidates.length <= 1) sports = candidates;
    else {
      // A multi-sport club calendar: the sports its title or tags name; a
      // club-wide date (a general meeting, a festival) belongs to none of them.
      // Never the description: its place words ("Schwimmbad") are no sport.
      sports = [...sportsByTags(tags, source.tagMap), ...sportsByKeywords(textForSports, ctx.keywords)].filter((s) => candidates.includes(s));
      if (!sports.length) sports = ['sonstiges'];
    }
  } else {
    sports = [...sportsByTags(tags, source.tagMap), ...sportsByKeywords(textForSports, ctx.keywords)];
    if (!sports.length && club) sports = source.sports ?? club.sports;
    if (!sports.length) sports = source.sports ?? ['sonstiges'];
  }
  sports = uniqueInOrder(sports.filter((s) => ctx.sportIds.has(s)), ctx.order);
  if (!sports.length) sports = ['sonstiges'];

  // The blanks before a line end, looked for at the start of a run only: from every blank of it, a long run
  // without a line end is walked once per blank.
  let description = clip(String(raw.description ?? '').replace(/(?<![ \t])[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), MAX_DESCRIPTION) || null;
  const linkOf = (value) => {
    const u = safeHttpUrl(value);
    return u && u.length <= MAX_URL ? u : null;
  };
  let url = linkOf(raw.url);
  // A description that is nothing but a link (Google calendars do this) is the event's link.
  if (description && /^https?:\/\/\S+$/.test(description)) {
    url ??= linkOf(description);
    description = null;
  }
  const location = tidyLocation(raw.location);
  const kind = eventKind(title, tags, source);
  const age = ageOf(title, club);
  return sourceTiming({
    id: eventId(sourceKey, uidOf(raw, source, start), raw.recurrenceId ?? ''),
    club: club ? club.id : null,
    sports,
    kind,
    home: homeGame(title, location, club, kind),
    title,
    start,
    end,
    allDay: Boolean(raw.allDay),
    location,
    url,
    description,
    source: sourceKey,
    status: raw.status === 'cancelled' || calledOff(foldedTitle) ? 'cancelled' : 'confirmed',
    ...(age.length ? { age } : {}),
    ...(raw.timeUnknown === true && raw.allDay && end === addDays(start, 1) ? { timeUnknown: true } : {}),
  }, source);
}

/** The UTC window an adapter should fetch for `window` (Berlin dates, `to` exclusive). */
export function windowMs(window) {
  return { startMs: berlinMidnight(window.from), endMs: berlinMidnight(window.to) };
}
