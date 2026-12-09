// Registry validator, canonical form, colour contrast, and the committed
// site-data snapshot that freezes the pipeline → page contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateRegistry, loadRegistry, readRegistry, formatRegistry, canonicalJson, relativeLuminance, LUMINANCE, DISTRICTS, REGISTRY_DIR,
  nameKey, sameSite, departmentConflict, UID_FROM,
} from '../pipeline/registry.mjs';
import { checkSiteData } from '../pipeline/contract.mjs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const committed = await readRegistry();
const { texts } = committed;
const docs = () => structuredClone(committed.docs);

/** A scratch copy of the committed registry directory. */
async function registryCopy() {
  const dir = await mkdtemp(join(tmpdir(), 'sb-registry-'));
  await cp(REGISTRY_DIR, dir, { recursive: true });
  return dir;
}

test('the committed registry is valid and canonical', async () => {
  assert.deepEqual(validateRegistry(docs(), { texts }), []);
  const reg = await loadRegistry();
  assert.ok(reg.clubs.length >= 9);
  assert.equal(reg.platforms[0].id, 'bonn-jetzt');
  assert.deepEqual(texts.files.map((f) => f.path), [...reg.clubs.map((c) => `clubs/${c.id}.json`), ...reg.platforms.map((p) => `platforms/${p.id}.json`)]);
});

test('every sport colour keeps 3:1 against #fff and #121212', () => {
  const contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  for (const s of docs().sports.sports) {
    const l = relativeLuminance(s.colour);
    assert.ok(l >= LUMINANCE.min && l <= LUMINANCE.max, `${s.id} ${s.colour} luminance ${l}`);
    assert.ok(contrast(l, 1) >= 3, `${s.id} vs white`);
    assert.ok(contrast(l, relativeLuminance('#121212')) >= 3, `${s.id} vs dark`);
  }
});

test('luminance band: a too-light and a too-dark colour are refused', () => {
  for (const colour of ['#f0f0f0', '#101010']) {
    const d = docs();
    d.sports.sports[0].colour = colour;
    assert.match(validateRegistry(d).join('\n'), /luminance/);
  }
});

/** Applies `mutate` to fresh documents and returns the joined error text. */
function errorsAfter(mutate) {
  const d = docs();
  mutate(d.clubs, d.sports);
  return validateRegistry(d).join('\n');
}

test('season review dates, time policies and league filters reject malformed settings', () => {
  for (const reviewAfter of ['2027-02-30', '2027-13-01', '2027-6-01', 2027]) {
    assert.match(errorsAfter((c) => { c.clubs.find((o) => o.sources.length).sources[0].reviewAfter = reviewAfter; }), /reviewAfter/);
  }
  assert.match(errorsAfter((c) => { c.clubs.find((o) => o.sources.length).sources[0].midnightTimeUnknown = 'true'; }), /midnightTimeUnknown/);
  for (const uid of ['url', 'title', true, '']) assert.match(errorsAfter((c) => { c.clubs.find((o) => o.sources.length).sources[0].uid = uid; }), /uid must be one of link, start-title/);
  for (const uid of UID_FROM) assert.equal(errorsAfter((c) => { c.clubs.find((o) => o.sources.length).sources[0].uid = uid; }), '');
  for (const include of [[], [''], 'Bonn']) assert.match(errorsAfter((c) => { c.clubs.find((o) => o.sources.length).sources[0].include = include; }), /include/);
});

/** A minimal club for the one-club-one-entry mutants. */
const club = (id, name, website = `https://${id}.example/`) => ({ id, name, sports: ['tischtennis'], website, sources: [] });
/** A venue as the registry takes it (Sportpark Pennenfeld, OSM way). */
const venue = (extra = {}) => ({ name: 'Sportpark Pennenfeld', address: 'Mallwitzstraße, 53177 Bonn', lat: 50.66885, lon: 7.17342, osm: 'way/26839678', use: 'spiel', ...extra });
const gamecocks = (c) => c.clubs.find((x) => x.id === 'bonn-gamecocks');
const VENUE_AT = /clubs\[\d+\] \(bonn-gamecocks\)\.venues\[0\]: /;
const DEPARTMENT = /clubs\[\d+\] \(ssf-tt\): "SSF Bonn Tischtennis" looks like a department of ssf-bonn \("SSF Bonn"\) — a department is a sport in ssf-bonn's sports/;

test('each rule goes red on its own mutant', () => {
  const cases = [
    ['duplicate club id', (c) => { c.clubs[1].id = c.clubs[0].id; }, /duplicate id/],
    ['club id shared with a platform', (c) => { c.platforms[0].id = c.clubs[0].id; }, /duplicate id/],
    ['non-slug id', (c) => { c.clubs[0].id = 'Bonn Gamecocks'; }, /lowercase slug/],
    ['double hyphen', (c) => { c.clubs[0].id = 'bonn--gamecocks'; }, /lowercase slug/],
    ['unknown sport', (c) => { c.clubs[0].sports = ['quidditch']; }, /unknown sport "quidditch"/],
    ['no sport', (c) => { c.clubs[0].sports = []; }, /at least one sport/],
    ['bad district', (c) => { c.clubs[0].district = 'Köln'; }, /district must be one of/],
    ['missing website', (c) => { delete c.clubs[0].website; }, /website must be/],
    ['unknown field (typo)', (c) => { c.clubs[0].webiste = 'https://x.de/'; }, /unknown field "webiste"/],
    ['missing sources', (c) => { delete c.clubs[0].sources; }, /sources must be an array/],
    ['http source url', (c) => { c.clubs.find((x) => x.sources.length).sources[0].url = 'http://example.org/x.ics'; }, /must be an https URL/],
    ['an empty =exclude', (c) => { c.clubs.find((x) => x.sources.length).sources[0].exclude = ['Feiertag', '=']; }, /exclude must be a list of non-empty texts/],
    ['unknown adapter type', (c) => { c.clubs.find((x) => x.sources.length).sources[0].type = 'csv'; }, /type must be one of/],
    ['duplicate source id', (c) => { const k = c.clubs.find((x) => x.sources.length); k.sources.push({ ...k.sources[0] }); }, /duplicate source id/],
    ['source sport outside the club', (c) => { const k = c.clubs.find((x) => x.id === 'bsv-roleber'); k.sources[0].sports = ['rugby']; }, /not one of the club's sports/],
    ['tagMap to unknown sport', (c) => { c.platforms[0].sources[0].tagMap.Fahrrad = 'bmx'; }, /unknown sport "bmx"/],
    ['tagMap to a sport the club does not have', (c) => { const k = c.clubs.find((x) => x.id === 'bsv-roleber'); k.sources[0].tagMap = { Rugby: 'rugby' }; }, /tagMap maps "Rugby" to "rugby", which is not one of the (club|source)'s sports/],
    ['a source sport twice', (c) => { const k = c.clubs.find((x) => x.id === 'bsv-roleber'); k.sources[0].sports = [k.sports[0], k.sports[0]]; }, /sources\[0\][^\n]*: sports lists a sport twice/],
    ['the same source url twice', (c) => { const [a, b] = c.clubs.filter((x) => x.sources.length); b.sources[0].url = a.sources[0].url; }, /url is already the source /],
    ['the same source url, written another way', (c) => {
      const [a, b] = c.clubs.filter((x) => x.sources.length);
      const u = new URL(a.sources[0].url);
      b.sources[0].url = `https://${u.host.toUpperCase()}:443${u.pathname}${u.search}#again`;
    }, /url is already the source /],
    ['an include with the = form', (c) => { c.clubs.find((x) => x.sources.length).sources[0].include = ['=Bonner SC']; }, /include takes plain texts/],
    ['a two-letter alias', (c) => { gamecocks(c).aliases.push('SV'); }, /\(bonn-gamecocks\): alias "SV" is too short to name a club/],
    ['a two-letter alias with dots', (c) => { gamecocks(c).aliases.push('S.V.'); }, /alias "S\.V\." is too short to name a club/],
    ['a two-letter alias written apart', (c) => { gamecocks(c).aliases.push('S V'); }, /alias "S V" is too short to name a club/],
    ['a two-letter alias around a hyphen', (c) => { gamecocks(c).aliases.push('T-V'); }, /alias "T-V" is too short to name a club/],
    ['a name in two scripts', (c) => { c.clubs.push(club('ssf-b-nn', 'SSF B\u043Enn', 'https://example.org/')); }, /\(ssf-b-nn\): name mixes Latin letters with those of another script/],
    ['a name with an Armenian letter', (c) => { c.clubs.push(club('ssf-b-nn', 'SSF B\u0585nn', 'https://example.org/')); }, /\(ssf-b-nn\): name mixes Latin letters with those of another script/],
    ['a name in fullwidth letters', (c) => { c.clubs.push(club('ssf-b-nn', 'SSF \uFF22\uFF4F\uFF4E\uFF4E', 'https://example.org/')); }, /\(ssf-b-nn\): name holds fullwidth or other compatibility forms/],
    ['a name with a ligature', (c) => { c.clubs.push(club('ssf-b-nn', 'Sport\uFB01t Bonn', 'https://example.org/')); }, /\(ssf-b-nn\): name holds fullwidth or other compatibility forms/],
    ['an alias with an Armenian letter', (c) => { gamecocks(c).aliases.push('Gamec\u0585cks'); }, /alias "Gamec\u0585cks" mixes Latin letters with those of another script/],
    ['an alias in fullwidth letters', (c) => { gamecocks(c).aliases.push('\uFF27amecocks'); }, /alias "\uFF27amecocks" holds fullwidth or other compatibility forms/],
    ['website with the root dot', (c) => { c.clubs.push(club('ssf-punkt', 'Punkt Bonn', 'https://www.ssfbonn.de./')); }, /\(ssf-punkt\): website https:\/\/www\.ssfbonn\.de\.\/ is the site of ssf-bonn/],
    ['enabled not boolean', (c) => { c.platforms[0].sources[0].enabled = 'yes'; }, /enabled must be true or false/],
    ['duplicate sport id', (_, s) => { s.sports[1].id = s.sports[0].id; }, /duplicate sport id/],
    ['catch-all removed', (_, s) => { s.sports = s.sports.filter((x) => x.id !== 'sonstiges'); }, /sonstiges/],
    ['uppercase keyword', (_, s) => { s.sports[0].keywords = ['Fußball']; }, /keywords must be lowercase/],
    ['alias of another club', (c) => { c.clubs.find((x) => x.id === 'bonner-sc').aliases.push(gamecocks(c).aliases[0]); }, /\(bonner-sc\): "Bonn Gamecocks" is also a name of bonn-gamecocks/],
    ['an alias twice', (c) => { gamecocks(c).aliases.push(gamecocks(c).aliases[0]); }, /\(bonn-gamecocks\): aliases lists "Bonn Gamecocks" twice$/m],
    ['an alias twice but for case and e.V.', (c) => { gamecocks(c).aliases.push('BONN GAMECOCKS e.V.'); }, /\(bonn-gamecocks\): aliases lists "BONN GAMECOCKS e\.V\." twice \(as "Bonn Gamecocks"\)/],
    ['same name but for case, accents and e.V.', (c) => { c.clubs.push(club('ssf-zwei', 'SSF BONN e.V.')); }, /\(ssf-zwei\): "SSF BONN e\.V\." is also a name of ssf-bonn \("SSF Bonn"\)/],
    ['department after its club', (c) => { c.clubs.push(club('ssf-tt', 'SSF Bonn Tischtennis')); }, DEPARTMENT],
    ['department before its club', (c) => { c.clubs.unshift(club('ssf-tt', 'SSF Bonn Tischtennis')); }, DEPARTMENT],
    ['department of a platform', (c) => { c.clubs.push(club('bj-lauf', 'bonn.jetzt Lauftreff')); }, /\(bj-lauf\): "bonn\.jetzt Lauftreff" looks like a department of bonn-jetzt/],
    ['website on a subdomain of a club', (c) => { c.clubs.push(club('lacrosse', 'Lacrosse Bonn', 'https://lacrosse.ssfbonn.de/')); }, /\(lacrosse\): website https:\/\/lacrosse\.ssfbonn\.de\/ is the site of ssf-bonn/],
    ['eleven venues', (c) => { gamecocks(c).venues = Array.from({ length: 11 }, venue); }, /\(bonn-gamecocks\): venues must list 1 to 10 venues/],
    ['no venue', (c) => { gamecocks(c).venues = []; }, /\(bonn-gamecocks\): venues must list 1 to 10 venues/],
    ['venues not a list', (c) => { gamecocks(c).venues = venue(); }, /\(bonn-gamecocks\): venues must be a list/],
    ['unknown venue field', (c) => { gamecocks(c).venues = [venue({ adress: 'x' })]; }, new RegExp(`${VENUE_AT.source}unknown field "adress"`)],
    ['venue without a name', (c) => { const { name, ...rest } = venue(); gamecocks(c).venues = [rest]; }, new RegExp(`${VENUE_AT.source}name must be non-empty text`)],
    ['empty address', (c) => { gamecocks(c).venues = [venue({ address: '' })]; }, new RegExp(`${VENUE_AT.source}address must be non-empty text`)],
    ['lat north of Bonn', (c) => { gamecocks(c).venues = [venue({ lat: 50.9 })]; }, new RegExp(`${VENUE_AT.source}lat must be a number from 50.6 to 50.8`)],
    ['lon west of Bonn', (c) => { gamecocks(c).venues = [venue({ lon: 6.9 })]; }, new RegExp(`${VENUE_AT.source}lon must be a number from 7 to 7.3`)],
    ['lat and lon swapped', (c) => { gamecocks(c).venues = [venue({ lat: 7.17342, lon: 50.66885 })]; }, /lat must be a number[^]*lon must be a number/],
    ['lat as text', (c) => { gamecocks(c).venues = [venue({ lat: '50.7' })]; }, new RegExp(`${VENUE_AT.source}lat must be a number`)],
    ['lon missing', (c) => { const { lon, ...rest } = venue(); gamecocks(c).venues = [rest]; }, new RegExp(`${VENUE_AT.source}lon must be a number`)],
    ['osm id zero', (c) => { gamecocks(c).venues = [venue({ osm: 'way/0' })]; }, new RegExp(`${VENUE_AT.source}osm must be node/<n>, way/<n> or relation/<n>`)],
    ['osm as a URL', (c) => { gamecocks(c).venues = [venue({ osm: 'https://www.openstreetmap.org/way/26839678' })]; }, /osm must be/],
    ['osm unknown type', (c) => { gamecocks(c).venues = [venue({ osm: 'area/26839678' })]; }, /osm must be/],
    ['venue use veranstaltung', (c) => { gamecocks(c).venues = [venue({ use: 'veranstaltung' })]; }, new RegExp(`${VENUE_AT.source}use must be one of spiel, training`)],
    ['source kind match', (c) => { c.platforms[0].sources[0].kind = 'match'; }, /platforms\[0\] \(bonn-jetzt\)\.sources\[0\] \(sport\): kind must be one of spiel, training, veranstaltung/],
  ];
  for (const [name, mutate, want] of cases) assert.match(errorsAfter(mutate), want, name);
});

test('one club, one entry: what stays valid', () => {
  // A hyphen is part of the name: "Rugby Bonn-Rhein-Sieg" is no department of "Rugby Bonn" (both listed today).
  const reg = docs().clubs;
  const [uc, rc] = ['bonn-rugby-union-club', 'rc-bonn-rhein-sieg'].map((id) => reg.clubs.find((c) => c.id === id));
  assert.ok(uc.aliases.includes('Rugby Bonn') && rc.aliases.includes('Rugby Bonn-Rhein-Sieg'));
  assert.equal(departmentConflict(rc, [uc]), null);
  // Shared hosting: the same host with different paths is two clubs.
  assert.equal(errorsAfter((c) => { c.clubs.push(club('tt-a', 'TT A', 'https://sites.google.com/view/tt-a'), club('tt-b', 'TT B', 'https://sites.google.com/view/tt-b')); }), '');
  // A department with its own words in front is no prefix match.
  assert.equal(errorsAfter((c) => { c.clubs.push(club('tt-ssf', 'Tischtennis SSF Bonn')); }), '');
  // An umlaut written as its letter and the dots is no compatibility form (was refused: NFKC composes it).
  assert.equal(errorsAfter((c) => { c.clubs.push(club('buerger-sv', 'Bu\u0308rger SV', 'https://example.org/')); gamecocks(c).aliases.push('Gamecocks Bo\u0308nn'); }), '');
});

test('venues and a source kind: what is valid', () => {
  assert.equal(errorsAfter((c) => {
    gamecocks(c).venues = [venue(), { name: 'Sportplatz Brüser Berg', lat: 50.7029, lon: 7.04837, use: 'training' }, { name: 'Halle', lat: 50.6, lon: 7.3 }];
    c.clubs.filter((x) => x.sources.length).forEach((x, i) => { x.sources[0].kind = ['spiel', 'training', 'veranstaltung'][i % 3]; });
    c.platforms[0].sources[0].kind = 'veranstaltung';
  }), '');
});

test('nameKey: accents, ß, case, e.V. and punctuation do not tell names apart', () => {
  assert.equal(nameKey('Turnverein Kessenich 1898 e.V.'), 'turnverein kessenich 1898');
  assert.equal(nameKey('GROẞE  Straße e. V.'), 'grosse strasse');
  assert.equal(nameKey('Bönnsche Sterntaucher'), 'bonnsche sterntaucher');
  assert.equal(nameKey('HSG Geislar/Oberkassel'), nameKey('HSG Geislar Oberkassel'));
  assert.equal(nameKey('bonn.jetzt'), 'bonn jetzt');
  assert.equal(nameKey('Rugby Bonn-Rhein-Sieg'), 'rugby bonn-rhein-sieg');
  assert.equal(nameKey(' !!! '), '');
});

test('sameSite: a subdomain is the club, a shared host is not', () => {
  assert.equal(sameSite('https://lacrosse.ssfbonn.de/', 'https://ssfbonn.de/'), true);
  assert.equal(sameSite('https://ssfbonn.de/', 'https://www.lacrosse.ssfbonn.de/team'), true);
  assert.equal(sameSite('http://www.ssfbonn.de', 'https://ssfbonn.de/verein/'), true);
  assert.equal(sameSite('https://sites.google.com/view/a', 'https://sites.google.com/view/b'), false);
  assert.equal(sameSite('https://sites.google.com/view/a/termine', 'https://sites.google.com/view/a'), true);
  assert.equal(sameSite('https://a.github.io/', 'https://b.github.io/'), false);
  assert.equal(sameSite('https://notssfbonn.de/', 'https://ssfbonn.de/'), false);
  assert.equal(sameSite('https://www.ssfbonn.de./', 'https://ssfbonn.de/'), true, 'the root dot names the same host');
  assert.equal(sameSite('javascript:alert(1)', 'https://ssfbonn.de/'), false);
  assert.equal(sameSite(undefined, 'https://ssfbonn.de/'), false);
});

test('files: a misnamed or non-canonical club file and unsorted sports keys are refused', () => {
  const withFile = (i, change) => ({ ...texts, files: texts.files.map((f, j) => (j === i ? { ...f, ...change } : f)) });
  const i = texts.files.findIndex((f) => f.path === 'clubs/bsv-roleber.json');
  assert.match(validateRegistry(docs(), { texts: withFile(i, { path: 'clubs/roleber.json' }) }).join(),
    /clubs\/roleber\.json: the file must be named after its id \(clubs\/bsv-roleber\.json\)/);
  assert.match(validateRegistry(docs(), { texts: withFile(i, { path: 'platforms/bsv-roleber.json' }) }).join(), /named after its id/);
  const compact = JSON.stringify(texts.files[i].doc);
  assert.match(validateRegistry(docs(), { texts: withFile(i, { text: compact }) }).join(), /clubs\/bsv-roleber\.json is not in canonical form/);
  const unsortedKeys = texts.sports.replace('"colour": "#208a44",\n      "emoji": "⚽",', '"emoji": "⚽",\n      "colour": "#208a44",');
  assert.notEqual(unsortedKeys, texts.sports);
  assert.match(validateRegistry(docs(), { texts: { sports: unsortedKeys } }).join(), /sports.json is not in canonical form/);
});

test('readRegistry: id order (not file names), only *.json, platforms/ optional', async () => {
  const dir = await registryCopy();
  const club = (id) => ({ active: true, id, name: `Testverein ${id}`, sources: [], sports: ['rugby'], website: `https://${id}.example/` });
  // 'bonn-x.json' sorts before 'bonn.json' ('-' < '.'), yet the id 'bonn' comes first.
  for (const id of ['bonn-x', 'bonn']) await writeFile(join(dir, 'clubs', `${id}.json`), canonicalJson(club(id)));
  await writeFile(join(dir, 'clubs', 'README.txt'), 'not a club');
  await rm(join(dir, 'platforms'), { recursive: true });
  const { docs: d, texts: t } = await readRegistry(dir);
  const ids = d.clubs.clubs.map((c) => c.id);
  assert.deepEqual(ids, [...ids].sort());
  assert.ok(ids.indexOf('bonn') < ids.indexOf('bonn-x'));
  assert.deepEqual(t.files.map((f) => f.doc.id), ids);
  assert.deepEqual(d.clubs.platforms, []);
  const reg = await loadRegistry(dir);
  assert.equal(reg.clubs.length, docs().clubs.clubs.length + 2);
});

test('readRegistry: broken JSON names the file; a club id twice across clubs/ and platforms/ is refused', async () => {
  const broken = await registryCopy();
  await writeFile(join(broken, 'clubs', 'bsv-roleber.json'), '{ "id": "bsv-roleber", }\n');
  await assert.rejects(readRegistry(broken), /invalid registry: clubs\/bsv-roleber\.json is not valid JSON/);
  const twice = await registryCopy();
  const platform = { id: 'bsv-roleber', name: 'Roleber-Plattform', sources: [], website: 'https://plattform.example/' };
  await writeFile(join(twice, 'platforms', 'bsv-roleber.json'), canonicalJson(platform));
  await assert.rejects(loadRegistry(twice), /platforms\[\d+\] \(bsv-roleber\): duplicate id "bsv-roleber"/);
});

test('registry:fmt rewrites a file canonically in place and never renames one', async () => {
  const dir = await registryCopy();
  const path = join(dir, 'clubs', 'bsv-roleber.json');
  const before = await readFile(path, 'utf8');
  await writeFile(path, JSON.stringify(JSON.parse(before)));
  await rename(join(dir, 'clubs', 'ssf-bonn.json'), join(dir, 'clubs', 'ssf.json'));
  assert.deepEqual(await formatRegistry(dir), ['clubs/bsv-roleber.json']);
  assert.equal(await readFile(path, 'utf8'), before);
  await assert.rejects(loadRegistry(dir), (e) => {
    assert.match(e.message, /clubs\/ssf\.json: the file must be named after its id \(clubs\/ssf-bonn\.json\)/);
    assert.doesNotMatch(e.message, /bsv-roleber/);
    return true;
  });
});

test('districts are the four Stadtbezirke', () => {
  assert.deepEqual(DISTRICTS, ['Bonn', 'Bad Godesberg', 'Beuel', 'Hardtberg']);
});

test('the site-data snapshot honours the data contract', () => {
  const files = {};
  for (const n of ['events.json', 'status.json', 'clubs.json', 'sports.json', 'meta.json']) files[n] = read(`test/fixtures/site-data/${n}`);
  assert.deepEqual(checkSiteData(files), []);
  // A timestamp anywhere but meta.json breaks byte-stable output.
  const stamped = { ...files, 'status.json': files['status.json'].replace('{\n', '{\n  "generatedAt": "2026-10-14",\n') };
  assert.match(checkSiteData(stamped).join(), /timestamp/);
  // A disabled source has no news date and no validators.
  const disabled = { ...files, 'status.json': files['status.json'].replace('"bonner-sc/spieltage": {\n', '"bonner-sc/spieltage": {\n    "changed": "2026-10-01",\n') };
  assert.notEqual(disabled['status.json'], files['status.json']);
  assert.match(checkSiteData(disabled).join(), /disabled but carries/);
  // Order is part of the contract.
  const lines = files['events.json'].split('\n');
  const swapped = [lines[0], lines[2].replace(/,$/, ''), lines[1].replace(/,$/, ''), ...lines.slice(3)];
  swapped[1] += ',';
  swapped[2] += ',';
  assert.match(checkSiteData({ ...files, 'events.json': swapped.join('\n') }).join(), /not sorted/);
});
