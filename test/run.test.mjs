// End-to-end: a temporary registry served by a fake network → site/data
// files that honour the contract, byte-identical across runs and across the
// order in which sources answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { run, normalizeAll, acceptPrevious } from '../pipeline/run.mjs';
import { firstPageUrl } from '../pipeline/adapters/tec.mjs';
import { loadRegistry } from '../pipeline/registry.mjs';
import { buildContext } from '../pipeline/model.mjs';
import { canonicalJson } from '../pipeline/registry.mjs';
import { checkSiteData, checkEvent, knownEvent, stateHash } from '../pipeline/contract.mjs';
import { feedVariants, feedOffered, feedEvents, feedFile } from '../site/state.js';

const fixture = (p) => readFile(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const NOW = new Date('2026-10-14T10:23:00Z');

/** A registry directory with the given clubs/platforms (one file each) and the real taxonomy. */
export async function tempRegistry(doc) {
  const dir = await mkdtemp(join(tmpdir(), 'sb-reg-'));
  for (const kind of ['clubs', 'platforms']) {
    await mkdir(join(dir, kind));
    for (const o of doc[kind] ?? []) await writeFile(join(dir, kind, `${o.id}.json`), canonicalJson(o));
  }
  await copyFile(join(ROOT, 'registry/sports.json'), join(dir, 'sports.json'));
  return dir;
}

/** fetch over a url → body table; optional per-url delay to shuffle completion order. */
export function servingFetch(table, delays = {}) {
  return async (url) => {
    const key = String(url);
    if (delays[key]) await new Promise((r) => setTimeout(r, delays[key]));
    if (key.endsWith('/robots.txt')) return new Response('', { status: 404 });
    const body = table[key];
    if (body === undefined) return new Response('nope', { status: 404 });
    if (body instanceof Error) throw body;
    return new Response(body);
  };
}

const REG = {
  clubs: [
    { id: 'rc-test', name: 'RC Test', sports: ['rugby'], website: 'https://rc.example/', aliases: ['RC Test'],
      sources: [{ id: 'kalender', type: 'ical', url: 'https://rc.example/k.ics' }, { id: 'zweit', type: 'ical', url: 'https://other.example/z.ics' }] },
    { id: 'off-test', name: 'Off Test', sports: ['tennis'], website: 'https://off.example/',
      sources: [{ id: 'aus', type: 'ical', url: 'https://off.example/a.ics', enabled: false }] },
  ],
  platforms: [],
};
const opts = (outDir, registryDir, fetchImpl) => ({
  registryDir, outDir, now: NOW, fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  sleep: async () => {}, minGapMs: 0, previousStateUrl: undefined, build: null, log: () => {},
});

async function readOut(dir) {
  const files = {};
  for (const n of await readdir(dir)) if (n.endsWith('.json')) files[n] = await readFile(join(dir, n), 'utf8');
  for (const n of await readdir(join(dir, 'ics'))) files[`ics/${n}`] = await readFile(join(dir, 'ics', n), 'utf8');
  return files;
}

test('a run writes contract-conform data and every feed', async () => {
  const reg = await tempRegistry(REG);
  const out = await mkdtemp(join(tmpdir(), 'sb-out-'));
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const res = await run(opts(out, reg, servingFetch(table)));
  const files = await readOut(out);
  assert.deepEqual(checkSiteData(files), []);
  assert.equal(res.status['rc-test/kalender'].state, 'ok');
  assert.equal(res.status['off-test/aus'].state, 'disabled');
  assert.ok(files['ics/alle.ics'].startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(files['ics/sport-rugby.ics'] && files['ics/verein-rc-test.ics'] && files['ics/sport-sonstiges.ics']);
  assert.equal((files['ics/verein-off-test.ics'].match(/BEGIN:VEVENT/g) || []).length, 0);
  assert.match(res.summary, /\| rc-test\/kalender \| ok \| \d+ \| new \|/);
  assert.equal(JSON.parse(files['meta.json']).checkedAt, NOW.toISOString());
  assert.deepEqual(JSON.parse(files['meta.json']), { checkedAt: NOW.toISOString(), sourcesOk: 2, sourcesTotal: 2, state: stateHash(files['events.json'], files['status.json']) });
});

test('a run writes every feed of the set: a variant without a date is an empty calendar, not a missing file', async () => {
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const outs = [];
  for (let i = 0; i < 2; i++) {
    const out = await mkdtemp(join(tmpdir(), 'sb-out-'));
    await run(opts(out, await tempRegistry(REG), servingFetch(table)));
    outs.push(await readOut(out));
  }
  const [files, again] = outs;
  const ids = (n, key) => JSON.parse(files[n])[key].map((x) => x.id);
  const { events } = JSON.parse(files['events.json']);
  const want = feedVariants(ids('sports.json', 'sports'), ids('clubs.json', 'clubs'));
  assert.deepEqual(Object.keys(files).filter((n) => n.startsWith('ics/')).sort(), want.map((v) => `ics/${feedFile(v)}`).sort());
  const empty = want.filter((v) => !feedEvents(events, v).length);
  assert.ok(empty.length > 0 && empty.length < want.length && empty.some((v) => !feedOffered(events, v)), 'some variants hold no date and are not offered');
  for (const v of empty) {
    const text = files[`ics/${feedFile(v)}`];
    assert.ok(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n') && text.endsWith('END:VCALENDAR\r\n') && !text.includes('BEGIN:VEVENT'), `${feedFile(v)}: a valid calendar without events`);
  }
  for (const v of want) {
    const uids = (files[`ics/${feedFile(v)}`].match(/^UID:[0-9a-f]{16}/gm) ?? []).map((l) => l.slice(4)).sort();
    assert.deepEqual(uids, feedEvents(events, v).map((e) => e.id).sort(), feedFile(v));
  }
  const { 'meta.json': m1, ...first } = files;
  const { 'meta.json': m2, ...second } = again;
  assert.deepEqual(first, second, 'the same bytes on a second run');
});

test('two runs on unchanged sources are byte-identical, whatever order the sources answer in', async () => {
  const reg = await tempRegistry(REG);
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const a = await mkdtemp(join(tmpdir(), 'sb-a-'));
  const b = await mkdtemp(join(tmpdir(), 'sb-b-'));
  await run(opts(a, reg, servingFetch(table, { 'https://rc.example/k.ics': 30 })));
  const first = await readOut(a);
  await run(opts(a, reg, servingFetch(table)));
  await run({ ...opts(b, reg, servingFetch(table, { 'https://other.example/z.ics': 30 })), now: new Date('2026-10-14T16:23:00Z') });
  const again = await readOut(a);
  const other = await readOut(b);
  for (const name of Object.keys(first)) {
    if (name === 'meta.json') continue;
    assert.equal(again[name], first[name], `${name} changed on a second run`);
    assert.equal(other[name], first[name], `${name} depends on answer order or run time`);
  }
  assert.notEqual(other['meta.json'], first['meta.json'], 'only meta.json carries the clock');
});

test('a failing source keeps its previous events (local previous state)', async () => {
  const reg = await tempRegistry(REG);
  const out = await mkdtemp(join(tmpdir(), 'sb-prev-'));
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const first = await run(opts(out, reg, servingFetch(good)));
  const count = first.status['rc-test/kalender'].count;
  const broken = { ...good, 'https://rc.example/k.ics': new Error('connect ECONNREFUSED') };
  const second = await run({ ...opts(out, reg, servingFetch(broken)), now: new Date('2026-10-15T10:00:00Z') });
  assert.equal(second.status['rc-test/kalender'].state, 'error');
  assert.equal(second.status['rc-test/kalender'].count, count);
  assert.equal(second.status['rc-test/kalender'].since, '2026-10-15');
  assert.equal(second.events.length, first.events.length);
  assert.match(second.summary, /\| rc-test\/kalender \| error \| \d+ \| ±0 \|/);
});

test('a failing source\'s kept events follow today\'s rules, unless the same build made them', async () => {
  const reg = await tempRegistry(REG);
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const broken = { ...good, 'https://rc.example/k.ics': new Error('connect ECONNREFUSED') };
  const kinds = (events) => events.filter((e) => e.source === 'rc-test/kalender').map((e) => e.kind);
  for (const [build, next, refreshed] of [[null, null, true], ['abc123', 'abc123', false], ['abc123', 'def456', true]]) {
    const out = await mkdtemp(join(tmpdir(), 'sb-refresh-'));
    const first = await run({ ...opts(out, reg, servingFetch(good)), build });
    // An older rule set read every kept training as a home game.
    const doc = JSON.parse(await readFile(join(out, 'events.json'), 'utf8'));
    for (const e of doc.events) if (e.source === 'rc-test/kalender' && e.kind === 'training') Object.assign(e, { kind: 'spiel', home: true });
    await writeFile(join(out, 'events.json'), JSON.stringify(doc));
    // meta.json vouches for the two files it was written with: the older rule set's run wrote this one too.
    const meta = JSON.parse(await readFile(join(out, 'meta.json'), 'utf8'));
    await writeFile(join(out, 'meta.json'), JSON.stringify({ ...meta, state: stateHash(JSON.stringify(doc), await readFile(join(out, 'status.json'), 'utf8')) }));
    const second = await run({ ...opts(out, reg, servingFetch(broken)), build: next, now: new Date('2026-10-15T10:00:00Z') });
    assert.equal(second.status['rc-test/kalender'].state, 'error');
    assert.ok(kinds(first.events).includes('training'), 'the fixture has trainings');
    assert.deepEqual(kinds(second.events), refreshed ? kinds(first.events) : kinds(first.events).map((k) => (k === 'training' ? 'spiel' : k)), `build ${build} → ${next}`);
  }
});

test('previous state from PREVIOUS_STATE_URL, shape-checked', async () => {
  const reg = await tempRegistry(REG);
  const site = await mkdtemp(join(tmpdir(), 'sb-site-'));
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  await run(opts(site, reg, servingFetch(good)));
  const live = { 'https://live.example/data/events.json': await readFile(join(site, 'events.json'), 'utf8'), 'https://live.example/data/status.json': await readFile(join(site, 'status.json'), 'utf8') };
  const down = { 'https://rc.example/k.ics': new Error('down'), 'https://other.example/z.ics': new Error('down'), ...live };
  const fresh = await mkdtemp(join(tmpdir(), 'sb-fresh-'));
  const r = await run({ ...opts(fresh, reg, servingFetch(down)), previousStateUrl: 'https://live.example/data/' });
  assert.equal(r.events.length > 0, true, 'events survive a total outage on a fresh runner');
  // One source answers, so the run has something to write (with none it fails: see the test below).
  const garbage = { ...down, 'https://other.example/z.ics': good['https://other.example/z.ics'], 'https://live.example/data/events.json': '{"version":2}' };
  const empty = await mkdtemp(join(tmpdir(), 'sb-empty-'));
  const g = await run({ ...opts(empty, reg, servingFetch(garbage)), previousStateUrl: 'https://live.example/data/' });
  assert.equal(g.events.some((e) => e.source === 'rc-test/kalender'), false, 'a previous state of the wrong shape is ignored');
  assert.match(g.summary, /^previous state: the published one failed the shape check — treated as a first run$/m);
});

test('no source answers and no previous state is there to keep: the run fails and writes nothing', async () => {
  const reg = await tempRegistry(REG);
  const down = { 'https://rc.example/k.ics': new Error('down'), 'https://other.example/z.ics': new Error('down') };
  // A first run, and a read-back that fails too (the runner has no network): an empty site must not deploy.
  for (const previousStateUrl of [undefined, 'https://live.example/data/']) {
    const out = await mkdtemp(join(tmpdir(), 'sb-none-'));
    const fetchImpl = async (url, init) => (String(url).startsWith('https://live.example/') ? new Response('', { status: 502 }) : servingFetch(down)(url, init));
    await assert.rejects(run({ ...opts(out, reg, fetchImpl), previousStateUrl }),
      previousStateUrl ? /all 2 sources failed and there is no previous state to keep \(not available after 3 attempts: HTTP 502 for events\.json\) — nothing written/
        : /all 2 sources failed and there is no previous state to keep \(none was found\) — nothing written/);
    assert.deepEqual(await readdir(out), []);
  }
});

test('the published previous state: a 404 is the first deploy, any other failure is tried three times and then named', async () => {
  const reg = await tempRegistry(REG);
  const site = await mkdtemp(join(tmpdir(), 'sb-site-'));
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const published = await run(opts(site, reg, servingFetch(good)));
  const live = { 'https://live.example/data/events.json': await readFile(join(site, 'events.json'), 'utf8'), 'https://live.example/data/status.json': await readFile(join(site, 'status.json'), 'utf8') };
  const down = { 'https://rc.example/k.ics': new Error('down'), 'https://other.example/z.ics': new Error('down'), ...live };
  // `file` answers from `answers` in turn (a status, an Error to throw, or 200 for the real body) and stays on the last one.
  // In `partly` one source answers: a run without any answer and without a previous state fails.
  const partly = { ...down, 'https://other.example/z.ics': good['https://other.example/z.ics'] };
  const go = async (answers, file = 'events.json', table = down) => {
    const inner = servingFetch(table);
    const pauses = [];
    const logged = [];
    let attempts = 0;
    const fetchImpl = async (url, init) => {
      if (String(url) !== `https://live.example/data/${file}`) return inner(url, init);
      const answer = answers[Math.min(attempts++, answers.length - 1)];
      if (answer instanceof Error) throw answer;
      return answer === 200 ? inner(url, init) : new Response('', { status: answer });
    };
    const res = await run({ ...opts(await mkdtemp(join(tmpdir(), 'sb-fresh-')), reg, fetchImpl), previousStateUrl: 'https://live.example/data/',
      sleep: async (ms) => { pauses.push(ms); }, log: (line) => logged.push(line) });
    return { res, attempts, pauses, logged };
  };

  for (const file of ['events.json', 'status.json']) {
    const none = await go([404], file, partly);
    assert.equal(none.attempts, 1, `a 404 for ${file} is not asked again`);
    assert.deepEqual(none.pauses, []);
    assert.equal(none.res.events.some((e) => e.source === 'rc-test/kalender'), false);
    assert.match(none.res.summary, /^previous state: none \(first run\)$/m);
    assert.ok(none.logged.includes('previous state: none (first run)'));
  }

  const third = await go([503, new Error('fetch failed'), 200]);
  assert.equal(third.attempts, 3);
  assert.deepEqual(third.pauses, [3000, 3000]);
  assert.equal(third.res.events.length, published.events.length, 'the third answer is the state the failing sources keep');
  assert.match(third.res.summary, new RegExp(`^previous state: ${published.events.length} events from https://live\\.example/data/$`, 'm'));
  assert.deepEqual(third.logged.filter((l) => l.includes('attempt')),
    ['previous state: attempt 1 of 3 failed (HTTP 503 for events.json)', 'previous state: attempt 2 of 3 failed (fetch failed)']);

  const never = await go([503], 'events.json', partly);
  assert.equal(never.attempts, 3, 'three attempts, not more');
  assert.deepEqual(never.pauses, [3000, 3000]);
  assert.equal(never.res.events.some((e) => e.source === 'rc-test/kalender'), false);
  assert.match(never.res.summary, /^previous state: not available after 3 attempts \(`HTTP 503 for events\.json`\) — treated as a first run$/m);
  assert.doesNotMatch(never.res.summary, /first run\)/);
  assert.ok(never.logged.includes('previous state: not available after 3 attempts (HTTP 503 for events.json) — treated as a first run'));
});

test('a kept title with feed furniture comes out tidy under another build, and that alone is no news', async () => {
  const reg = await tempRegistry(REG);
  const out = await mkdtemp(join(tmpdir(), 'sb-tidy-'));
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const first = await run({ ...opts(out, reg, servingFetch(good)), build: 'abc123' });
  // An earlier build published the titles as the feed wrote them.
  const untidy = async () => {
    const doc = JSON.parse(await readFile(join(out, 'events.json'), 'utf8'));
    for (const e of doc.events) if (e.source === 'rc-test/kalender') e.title = `⚽️ ${e.title}`;
    await writeFile(join(out, 'events.json'), JSON.stringify(doc));
    // meta.json vouches for the two files it was written with: the older rule set's run wrote this one too.
    const meta = JSON.parse(await readFile(join(out, 'meta.json'), 'utf8'));
    await writeFile(join(out, 'meta.json'), JSON.stringify({ ...meta, state: stateHash(JSON.stringify(doc), await readFile(join(out, 'status.json'), 'utf8')) }));
  };
  await untidy();
  const answered = await run({ ...opts(out, reg, servingFetch(good)), build: 'def456', now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(answered.events, first.events);
  assert.deepEqual(answered.status, first.status, '`changed` does not move: both sides are tidied');
  assert.match(answered.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \|/);
  await untidy();
  const broken = { ...good, 'https://rc.example/k.ics': new Error('connect ECONNREFUSED') };
  const kept = await run({ ...opts(out, reg, servingFetch(broken)), build: 'ghi789', now: new Date('2026-10-16T10:00:00Z') });
  assert.equal(kept.status['rc-test/kalender'].state, 'error');
  assert.deepEqual(kept.events, first.events);
});

test('a previous state from a later build is kept: an event\'s unknown keys are dropped, and that is no news', async () => {
  const reg = await tempRegistry(REG);
  const good = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const broken = { ...good, 'https://rc.example/k.ics': new Error('connect ECONNREFUSED') };
  const read = async (dir) => Object.fromEntries(await Promise.all(['events.json', 'status.json', 'clubs.json', 'sports.json', 'meta.json'].map(async (n) => [n, await readFile(join(dir, n), 'utf8')])));
  // A later build wrote a key this one does not know after the others, on some events of each source.
  const later = async (dir) => {
    const doc = JSON.parse(await readFile(join(dir, 'events.json'), 'utf8'));
    let marked = 0;
    for (const [i, e] of doc.events.entries()) if (i % 2 === 0) { e.foo = { any: ['thing', i] }; marked++; }
    assert.ok(marked > 1 && marked < doc.events.length && doc.events.some((e) => e.foo && e.source === 'rc-test/kalender'));
    const text = JSON.stringify(doc);
    await writeFile(join(dir, 'events.json'), text);
    // …and wrote meta.json with it: the three files are of one run.
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    meta.state = stateHash(text, await readFile(join(dir, 'status.json'), 'utf8'));
    await writeFile(join(dir, 'meta.json'), JSON.stringify(meta));
    return doc;
  };
  for (const [build, next] of [['abc123', 'def456'], ['abc123', 'abc123'], [null, null]]) {
    const out = await mkdtemp(join(tmpdir(), 'sb-later-'));
    const first = await run({ ...opts(out, reg, servingFetch(good)), build });
    const doc = await later(out);
    assert.ok(checkEvent(doc.events[0]).some((m) => /keys must be exactly/.test(m)), 'what this build writes stays as strict: the key is no part of the contract');
    assert.ok(acceptPrevious(doc, first.status).events.every((e) => !('foo' in e)), 'read as previous state it is accepted, without the key');
    // The sources answer as before: the state is the one the run starts from, nothing is new.
    const answered = await run({ ...opts(out, reg, servingFetch(good)), build: next, now: new Date('2026-10-15T10:00:00Z') });
    assert.match(answered.summary, new RegExp(`^previous state: ${first.events.length} events from local$`, 'm'), `build ${build} → ${next}`);
    assert.deepEqual(answered.events, first.events);
    assert.deepEqual(answered.status, first.status, '`changed` does not move for a dropped key');
    assert.match(answered.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \|/);
    // A source fails: its dates are kept — without the key, in the form the contract wants.
    await later(out);
    const kept = await run({ ...opts(out, reg, servingFetch(broken)), build: next, now: new Date('2026-10-16T10:00:00Z') });
    assert.equal(kept.status['rc-test/kalender'].state, 'error');
    assert.equal(kept.status['rc-test/kalender'].changed, first.status['rc-test/kalender'].changed);
    assert.deepEqual(kept.events, first.events);
    const files = await read(out);
    assert.ok(!files['events.json'].includes('"foo"'));
    assert.deepEqual(checkSiteData(files), []);
  }
  // Only unknown keys go: the known ones keep their values and their order, and a broken event is still refused.
  const e = JSON.parse((await read(await (async () => { const d = await mkdtemp(join(tmpdir(), 'sb-one-')); await run(opts(d, reg, servingFetch(good))); return d; })()))['events.json']).events[0];
  assert.equal(knownEvent(e), e, 'an event of this build is handed back as it is');
  assert.deepEqual(Object.entries(knownEvent({ bar: 1, ...e, foo: 2 })), Object.entries(e));
  assert.equal(acceptPrevious({ version: 1, events: [{ ...e, foo: 1, title: '' }] }, {}), null, 'an unknown key excuses nothing else');
  assert.equal(acceptPrevious({ version: 1, events: [{ ...e, age: ['u99'] }] }, {}), null, 'a known key with a value this build does not know is still refused');
  const { status, ...short } = e;
  assert.equal(acceptPrevious({ version: 1, events: [{ ...short, foo: 1 }] }, {}), null, 'nor does it stand in for a missing one');
  assert.ok(status);
});

test('an invalid registry stops the run', async () => {
  const dir = await tempRegistry(REG);
  // A second file carrying an id that is taken.
  await writeFile(join(dir, 'clubs', 'zz-test.json'), canonicalJson({ ...REG.clubs[1], id: 'rc-test', name: 'ZZ Test' }));
  await assert.rejects(run(opts(await mkdtemp(join(tmpdir(), 'sb-bad-')), dir, servingFetch({}))), /invalid registry:[^]*duplicate id "rc-test"/);
});

test('one hostile item in a feed costs that item, not the run', async () => {
  const reg = await tempRegistry({
    clubs: [{ id: 'g-club', name: 'G Club', sports: ['radsport'], website: 'https://g.example/', sources: [{ id: 'termine', type: 'gancio', url: 'https://g.example/api/events' }] }],
    platforms: [],
  });
  const items = [
    { id: 1, title: 'Kaputt', slug: 'kaputt', start_datetime: 1e16 },
    { id: 2, title: 'Ausfahrt', slug: 'ausfahrt', start_datetime: Date.parse('2026-10-20T16:00:00Z') / 1000 },
  ];
  const fetchImpl = async (url) => (String(url).endsWith('/robots.txt') ? new Response('', { status: 404 }) : new Response(JSON.stringify(items)));
  const r = await run(opts(await mkdtemp(join(tmpdir(), 'sb-hostile-')), reg, fetchImpl));
  assert.equal(r.status['g-club/termine'].state, 'ok');
  assert.deepEqual(r.events.map((e) => e.title), ['Ausfahrt']);
});

test('normalizeAll: an item that throws is skipped with a warning, duplicates collapse', async () => {
  const registry = await loadRegistry();
  const owner = registry.clubs.find((c) => c.id === 'bsv-roleber');
  const good = { uid: 'g', recurrenceId: '', title: 'Training', allDay: false, startMs: Date.parse('2026-10-20T17:00:00Z'), endMs: null, tags: [] };
  const broken = { ...good, uid: 'b', tags: 'not-a-list' }; // .map on a string throws inside normalizeEvent
  const r = normalizeAll({ events: [good, broken, good], warnings: ['w0'] }, { owner, kind: 'club', source: owner.sources[0], ctx: buildContext(registry), window: { from: '2026-09-01', to: '2027-11-01' } });
  assert.deepEqual(r.events.map((e) => e.title), ['Training']);
  assert.equal(r.warnings[0], 'w0');
  assert.match(r.warnings[1], /skipped an event \(b\)/);
  assert.equal(r.warnings.length, 2, 'the same date twice is no news');
});

test('normalizeAll: two dates under one UID are both kept — the earliest under the id it had, the others under one of their own', async () => {
  const registry = await loadRegistry();
  const owner = registry.clubs.find((c) => c.id === 'bsv-roleber');
  const opts = { owner, kind: 'club', source: owner.sources[0], ctx: buildContext(registry), window: { from: '2026-09-01', to: '2027-11-01' } };
  const at = (day, title, uid = 'x') => ({ uid, recurrenceId: '', title, allDay: false, startMs: Date.parse(`2026-10-${day}T17:00:00Z`), endMs: null, tags: [] });
  const alone = normalizeAll({ events: [at(20, 'Turnier A')] }, opts).events[0].id;
  // A feed without UIDs, or one that gives the same to every event.
  const feed = [at(20, 'Turnier A'), at(27, 'Turnier B'), at(28, 'Turnier C'), at(20, 'Turnier A'), at(21, 'Training', 'other')];
  const r = normalizeAll({ events: feed }, opts);
  assert.deepEqual(r.events.map((e) => e.title), ['Turnier A', 'Turnier B', 'Turnier C', 'Training'], 'the same date twice is still one');
  const id = Object.fromEntries(r.events.map((e) => [e.title, e.id]));
  assert.equal(id['Turnier A'], alone, 'the first keeps the id it has without the others');
  assert.equal(new Set(Object.values(id)).size, 4);
  assert.equal(id.Training, normalizeAll({ events: [at(21, 'Training', 'other')] }, opts).events[0].id, 'no other id moves');
  assert.deepEqual(r.warnings, ['2 dates share the UID of an earlier date: each is kept under an id made from that UID and its start — a feed without lasting UIDs needs `uid` in the registry']);
  // The ids do not depend on the order of delivery, nor on what else the feed holds.
  const again = normalizeAll({ events: [at(28, 'Turnier C'), at(27, 'Turnier B'), at(20, 'Turnier A')] }, opts);
  assert.deepEqual(Object.fromEntries(again.events.map((e) => [e.title, e.id])), { 'Turnier C': id['Turnier C'], 'Turnier B': id['Turnier B'], 'Turnier A': alone });
  assert.equal(normalizeAll({ events: [at(20, 'Turnier A'), at(28, 'Turnier C')] }, opts).events[1].id, id['Turnier C']);
  // Two more at one start cannot be told apart by it: the one left over is lost, and the warning says so.
  const same = normalizeAll({ events: [at(20, 'Turnier A'), at(27, 'Turnier B'), at(27, 'Turnier D')] }, opts);
  assert.deepEqual(same.events.map((e) => e.title), ['Turnier A', 'Turnier B']);
  assert.match(same.warnings.join('\n'), /1 date left out: it has the UID and the start of another date/);
  assert.deepEqual(normalizeAll({ events: [at(20, 'Turnier A', 'a'), at(27, 'Turnier B', 'b')] }, opts).warnings, []);
  for (const e of r.events) assert.deepEqual(checkEvent(e), []);
});

test('a new build applies placeholder exclusions and unknown times even when a source fails', async () => {
  const doc = { clubs: [{ ...REG.clubs[0], sources: [REG.clubs[0].sources[0]] }], platforms: [] };
  const reg = await tempRegistry(doc);
  const out = await mkdtemp(join(tmpdir(), 'sb-quality-'));
  const body = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + ['Heimspiel', 'Heimspiel gegen PLATZHALTER'].map((title, i) => `BEGIN:VEVENT\r\nUID:quality-${i}\r\nDTSTART;TZID=Europe/Berlin:20261020T000000\r\nDTEND;TZID=Europe/Berlin:20261020T013000\r\nSUMMARY:${title}\r\nEND:VEVENT\r\n`).join('') + 'END:VCALENDAR\r\n';
  const first = await run({ ...opts(out, reg, servingFetch({ 'https://rc.example/k.ics': body })), build: 'old' });
  assert.equal(first.events.length, 2);
  const owner = doc.clubs[0];
  Object.assign(owner.sources[0], { exclude: ['platzhalter'], midnightTimeUnknown: true });
  await writeFile(join(reg, 'clubs', `${owner.id}.json`), canonicalJson(owner));
  const next = await run({ ...opts(out, reg, servingFetch({})), build: 'new' });
  assert.equal(next.status['rc-test/kalender'].state, 'error');
  assert.equal(next.events.length, 1);
  assert.equal(next.events[0].title, 'Heimspiel');
  assert.equal(next.events[0].timeUnknown, true);
  assert.equal(next.events[0].start, '2026-10-20');
  assert.deepEqual(checkSiteData(await readOut(out)), []);
});

test('a kept title loses its furniture before the exclusions are replayed', async () => {
  const doc = { clubs: [{ ...REG.clubs[0], sources: [REG.clubs[0].sources[0]] }], platforms: [] };
  const reg = await tempRegistry(doc);
  const out = await mkdtemp(join(tmpdir(), 'sb-replay-'));
  const body = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + ['Training', 'Heimspiel'].map((title, i) => `BEGIN:VEVENT\r\nUID:replay-${i}\r\nDTSTART;TZID=Europe/Berlin:2026102${i}T170000\r\nDTEND;TZID=Europe/Berlin:2026102${i}T183000\r\nSUMMARY:${title}\r\nEND:VEVENT\r\n`).join('') + 'END:VCALENDAR\r\n';
  const first = await run({ ...opts(out, reg, servingFetch({ 'https://rc.example/k.ics': body })), build: 'old' });
  assert.equal(first.events.length, 2);
  // An earlier build published the feed's emoji; today's registry excludes the whole title.
  const stored = JSON.parse(await readFile(join(out, 'events.json'), 'utf8'));
  for (const e of stored.events) e.title = `⚽️ ${e.title}`;
  await writeFile(join(out, 'events.json'), JSON.stringify(stored));
  const owner = doc.clubs[0];
  Object.assign(owner.sources[0], { exclude: ['=Training'] });
  await writeFile(join(reg, 'clubs', `${owner.id}.json`), canonicalJson(owner));
  const next = await run({ ...opts(out, reg, servingFetch({})), build: 'new' });
  assert.equal(next.status['rc-test/kalender'].state, 'error');
  assert.deepEqual(next.events.map((e) => e.title), ['Heimspiel']);
});

test('a season warning is re-evaluated on a 304 without changing status, events or feeds', async () => {
  const owner = { ...REG.clubs[0], sources: [{ ...REG.clubs[0].sources[0], reviewAfter: '2026-11-14' }] };
  const reg = await tempRegistry({ clubs: [owner], platforms: [] });
  const out = await mkdtemp(join(tmpdir(), 'sb-health-'));
  const fetchImpl = conditionalFetch({ 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics') });
  const options = { ...opts(out, reg, fetchImpl), build: 'same' };
  await run(options);
  const before = await readOut(out);
  assert.equal(JSON.parse(before['meta.json']).warnings, undefined);
  const next = await run({ ...options, now: new Date('2026-10-15T10:23:00Z') });
  const after = await readOut(out);
  assert.match(next.summary, /Kalender zum Saisonwechsel prüfen/);
  assert.equal(JSON.parse(after['meta.json']).warnings[0].code, 'review');
  for (const file of Object.keys(before).filter((f) => f !== 'meta.json')) assert.equal(after[file], before[file], file);
});

/** fetch over a url → body table that tags every body with an ETag and answers 304 to a matching If-None-Match. */
function conditionalFetch(table, log = []) {
  return async (url, init) => {
    const key = String(url);
    log.push({ url: key, headers: init?.headers ?? {} });
    if (key.endsWith('/robots.txt')) return new Response('', { status: 404 });
    const body = table[key];
    if (body === undefined) return new Response('nope', { status: 404 });
    const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 8)}"`;
    if (init?.headers?.['if-none-match'] === etag) return new Response(null, { status: 304, headers: { etag } });
    return new Response(body, { headers: { etag } });
  };
}

test('a 304 keeps a source untouched; validators are reused only for the same build and window', async () => {
  const reg = await tempRegistry(REG);
  const out = await mkdtemp(join(tmpdir(), 'sb-cond-'));
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const log = [];
  const base = { ...opts(out, reg, conditionalFetch(table, log)), build: 'abc123' };
  const conditional = () => log.filter((l) => l.headers['if-none-match']).map((l) => l.url).sort();

  const first = await run(base);
  const files1 = await readOut(out);
  assert.deepEqual(checkSiteData(files1), []);
  assert.equal(JSON.parse(files1['meta.json']).build, 'abc123');
  assert.match(first.status['rc-test/kalender'].etag, /^"[0-9a-f]{8}"$/);
  assert.equal(first.status['rc-test/kalender'].changed, '2026-10-14');
  assert.match(first.summary, /\| rc-test\/kalender \| ok \| \d+ \| new \| \d+ new, 0 modified \|/);
  // zweit shares two dates with kalender and loses them to dedup: its delivery is not fully published.
  const published = (res, key) => res.events.filter((e) => e.source === key).length;
  assert.ok(published(first, 'rc-test/zweit') < first.status['rc-test/zweit'].count, 'the fixture pair must produce a dedup loser');
  assert.equal(published(first, 'rc-test/kalender'), first.status['rc-test/kalender'].count);

  // Same build, same window, next day: kalender is asked conditionally and answers 304;
  // zweit is read in full (a 304 could not bring its dropped copies back) and is still not news.
  log.length = 0;
  const second = await run({ ...base, now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(conditional(), ['https://rc.example/k.ics']);
  assert.deepEqual(second.status, first.status, 'nothing moves in status.json — not even for the dedup loser');
  assert.equal(second.events.length, first.events.length);
  assert.match(second.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \(304\) \|/);
  assert.match(second.summary, /\| rc-test\/zweit \| ok \| \d+ \| ±0 \| unchanged \|/);
  assert.match(second.summary, /2 of 2 fetched source\(s\) without news/);
  const files2 = await readOut(out);
  for (const name of Object.keys(files1)) if (name !== 'meta.json') assert.equal(files2[name], files1[name], `${name} changed on a run without news`);

  // The feed changes: the ETag no longer matches, the modified event moves `changed`.
  log.length = 0;
  const edited = { ...table, 'https://rc.example/k.ics': table['https://rc.example/k.ics'].replace('SUMMARY:', 'SUMMARY:Neu – ') };
  const third = await run({ ...base, fetchImpl: conditionalFetch(edited, log), now: new Date('2026-10-15T16:00:00Z') });
  assert.deepEqual(conditional(), ['https://rc.example/k.ics']);
  assert.equal(third.status['rc-test/kalender'].changed, '2026-10-15');
  assert.equal(third.status['rc-test/zweit'].changed, '2026-10-14', 'the untouched feed keeps its date');
  assert.notEqual(third.status['rc-test/kalender'].etag, first.status['rc-test/kalender'].etag);
  assert.match(third.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| 0 new, [1-9]\d* modified \|/);

  // Another build (a push): a full fetch, no validators sent, identical content is not news.
  log.length = 0;
  const fourth = await run({ ...base, fetchImpl: conditionalFetch(edited, log), build: 'def456', now: new Date('2026-10-15T22:00:00Z') });
  assert.deepEqual(conditional(), []);
  assert.equal(fourth.status['rc-test/kalender'].changed, '2026-10-15');
  assert.match(fourth.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \|/);

  // Same build, but the window moved (a new month): a full fetch (the window-extension rule for `changed` is pinned in merge.test).
  log.length = 0;
  await run({ ...base, fetchImpl: conditionalFetch(edited, log), build: 'def456', now: new Date('2026-11-02T10:00:00Z') });
  assert.deepEqual(conditional(), []);

  // No build known (a local run): never conditional, also not against a previous local run.
  log.length = 0;
  await run({ ...base, fetchImpl: conditionalFetch(edited, log), build: null, now: new Date('2026-11-02T16:00:00Z') });
  assert.deepEqual(conditional(), []);
  assert.equal(JSON.parse((await readOut(out))['meta.json']).build, undefined);
  log.length = 0;
  await run({ ...base, fetchImpl: conditionalFetch(edited, log), build: null, now: new Date('2026-11-02T22:00:00Z') });
  assert.deepEqual(conditional(), []);
});

test('validators from the live site (PREVIOUS_STATE_URL) are reused on the same build', async () => {
  const reg = await tempRegistry(REG);
  const site = await mkdtemp(join(tmpdir(), 'sb-live-site-'));
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  await run({ ...opts(site, reg, conditionalFetch(table)), build: 'abc123' });
  const live = {};
  for (const n of ['events.json', 'status.json', 'meta.json']) live[`https://live.example/data/${n}`] = await readFile(join(site, n), 'utf8');
  const log = [];
  const fresh = await mkdtemp(join(tmpdir(), 'sb-live-fresh-'));
  const conditional = () => log.filter((l) => l.headers['if-none-match']).map((l) => l.url);
  const same = await run({ ...opts(fresh, reg, conditionalFetch({ ...table, ...live }, log)), previousStateUrl: 'https://live.example/data/', build: 'abc123', now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(conditional(), ['https://rc.example/k.ics']);
  assert.match(same.summary, /\| rc-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \(304\) \|/);
  log.length = 0;
  const other = await mkdtemp(join(tmpdir(), 'sb-live-other-'));
  await run({ ...opts(other, reg, conditionalFetch({ ...table, ...live }, log)), previousStateUrl: 'https://live.example/data/', build: 'def456', now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(conditional(), [], 'another build reads everything again');
});

test('a read-back whose three files are not of one run is no state to ask conditionally against', async () => {
  // The Pages CDN keeps each file for ten minutes on its own: meta.json and status.json can be a run ahead of events.json.
  const reg = await tempRegistry(REG);
  const table = { 'https://rc.example/k.ics': await fixture('ical/edge-cases.ics'), 'https://other.example/z.ics': await fixture('ical/vtimezone.ics') };
  const edited = { ...table, 'https://rc.example/k.ics': table['https://rc.example/k.ics'].replace('SUMMARY:', 'SUMMARY:Neu – ') };
  const before = await mkdtemp(join(tmpdir(), 'sb-mixed-before-'));
  const after = await mkdtemp(join(tmpdir(), 'sb-mixed-after-'));
  const older = await run({ ...opts(before, reg, conditionalFetch(table)), build: 'abc123' });
  const newer = await run({ ...opts(after, reg, conditionalFetch(edited)), build: 'abc123' });
  const titles = (events) => events.filter((e) => e.source === 'rc-test/kalender').map((e) => e.title).sort();
  assert.notDeepEqual(titles(newer.events), titles(older.events), 'the two runs differ');
  const file = async (dir, name) => readFile(join(dir, name), 'utf8');
  const conditional = (log) => log.filter((l) => l.headers['if-none-match']).map((l) => l.url);

  for (const [label, from] of [
    ['events.json a run behind', { 'events.json': before, 'status.json': after, 'meta.json': after }],
    ['status.json a run behind', { 'events.json': after, 'status.json': before, 'meta.json': after }],
    ['meta.json a run behind', { 'events.json': after, 'status.json': after, 'meta.json': before }],
  ]) {
    const live = {};
    for (const [name, dir] of Object.entries(from)) live[`https://live.example/data/${name}`] = await file(dir, name);
    const log = [];
    const lines = [];
    const out = await mkdtemp(join(tmpdir(), 'sb-mixed-'));
    const res = await run({ ...opts(out, reg, conditionalFetch({ ...edited, ...live }, log)), previousStateUrl: 'https://live.example/data/', build: 'abc123', now: new Date('2026-10-15T10:00:00Z'), log: (l) => lines.push(l) });
    assert.deepEqual(conditional(log), [], label);
    assert.deepEqual(titles(res.events), titles(newer.events), `${label}: the source's dates of today are published`);
    const why = /^previous state: \d+ events from https:\/\/live\.example\/data\/ — events\.json, status\.json and meta\.json are not of one run/m;
    assert.ok(lines.some((l) => why.test(l)), `${label}: the log says why`);
    assert.match(res.summary, why, `${label}: the CI summary says why`);
  }

  // The same from a local state.
  const local = await mkdtemp(join(tmpdir(), 'sb-mixed-local-'));
  for (const [name, dir] of Object.entries({ 'events.json': before, 'status.json': after, 'meta.json': after })) await writeFile(join(local, name), await file(dir, name));
  const fromLocal = await run({ ...opts(local, reg, conditionalFetch(edited)), build: 'abc123', now: new Date('2026-10-15T10:00:00Z') });
  assert.match(fromLocal.summary, /^previous state: \d+ events from local — events\.json, status\.json and meta\.json are not of one run/m, 'a local state: the CI summary says why');

  // A mixed local state that fails the shape check, then a read-back without meta.json: that one is no mixed state.
  const broken = await mkdtemp(join(tmpdir(), 'sb-mixed-broken-'));
  await writeFile(join(broken, 'events.json'), await file(before, 'events.json'));
  await writeFile(join(broken, 'status.json'), '[]');
  await writeFile(join(broken, 'meta.json'), await file(after, 'meta.json'));
  const backed = { 'https://live.example/data/events.json': await file(after, 'events.json'), 'https://live.example/data/status.json': await file(after, 'status.json') };
  const fromRemote = await run({ ...opts(broken, reg, conditionalFetch({ ...edited, ...backed })), previousStateUrl: 'https://live.example/data/', build: 'abc123', now: new Date('2026-10-15T10:00:00Z') });
  assert.match(fromRemote.summary, /^previous state: \d+ events from https:\/\/live\.example\/data\/$/m, 'the local mix does not carry over to the read-back');

  // All three of one run: asked conditionally, as before.
  const live = {};
  for (const name of ['events.json', 'status.json', 'meta.json']) live[`https://live.example/data/${name}`] = await file(after, name);
  const log = [];
  await run({ ...opts(await mkdtemp(join(tmpdir(), 'sb-mixed-')), reg, conditionalFetch({ ...edited, ...live }, log)), previousStateUrl: 'https://live.example/data/', build: 'abc123', now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(conditional(log), ['https://rc.example/k.ics']);

  // meta.json names the hash of the two files it was written with, and the contract holds it to them.
  const texts = {};
  for (const name of ['events.json', 'status.json', 'clubs.json', 'sports.json', 'meta.json']) texts[name] = await file(after, name);
  assert.match(JSON.parse(texts['meta.json']).state, /^[0-9a-f]{64}$/);
  assert.deepEqual(checkSiteData(texts), []);
  assert.deepEqual(checkSiteData({ ...texts, 'events.json': await file(before, 'events.json') }), ['meta.json: state is not the hash of events.json and status.json']);
});

test('a multi-request adapter is never asked conditionally', async () => {
  const reg = await tempRegistry({
    clubs: [{ id: 'bsv-test', name: 'BSV Test', sports: ['fussball'], website: 'https://bsv.example/', sources: [{ id: 'tec', type: 'tec', url: 'https://bsv.example/wp-json/tribe/events/v1/events' }] }],
    platforms: [],
  });
  const out = await mkdtemp(join(tmpdir(), 'sb-tec-'));
  const table = { [firstPageUrl('https://bsv.example/wp-json/tribe/events/v1/events', { from: '2026-09-01', to: '2027-11-01' })]: await fixture('tec/bsvroleber.json') };
  const log = [];
  const base = { ...opts(out, reg, conditionalFetch(table, log)), build: 'abc123' };
  const first = await run(base);
  assert.equal(first.status['bsv-test/tec'].state, 'ok');
  assert.equal(first.status['bsv-test/tec'].etag, undefined, 'no validators are kept: page 1 does not describe the source');
  log.length = 0;
  const second = await run({ ...base, now: new Date('2026-10-15T10:00:00Z') });
  assert.equal(log.filter((l) => l.headers['if-none-match']).length, 0);
  assert.match(second.summary, /\| bsv-test\/tec \| ok \| \d+ \| ±0 \| unchanged \|/);
});

/** fetch that validates with Last-Modified only, like a static file server without ETags. */
function lastModifiedFetch(table, log = []) {
  const stamp = 'Mon, 05 Oct 2026 10:00:00 GMT';
  return async (url, init) => {
    const key = String(url);
    log.push({ url: key, headers: init?.headers ?? {} });
    if (key.endsWith('/robots.txt')) return new Response('', { status: 404 });
    const body = table[key];
    if (body === undefined) return new Response('nope', { status: 404 });
    if (init?.headers?.['if-modified-since'] === stamp) return new Response(null, { status: 304, headers: { 'last-modified': stamp } });
    return new Response(body, { headers: { 'last-modified': stamp } });
  };
}

test('a source that validates with Last-Modified only is asked conditionally too', async () => {
  const reg = await tempRegistry({
    clubs: [{ id: 'lm-test', name: 'LM Test', sports: ['rugby'], website: 'https://lm.example/', sources: [{ id: 'kalender', type: 'ical', url: 'https://lm.example/k.ics' }] }],
    platforms: [],
  });
  const out = await mkdtemp(join(tmpdir(), 'sb-lm-'));
  const table = { 'https://lm.example/k.ics': await fixture('ical/edge-cases.ics') };
  const log = [];
  const base = { ...opts(out, reg, lastModifiedFetch(table, log)), build: 'abc123' };
  const first = await run(base);
  assert.equal(first.status['lm-test/kalender'].lastModified, 'Mon, 05 Oct 2026 10:00:00 GMT');
  assert.equal(first.status['lm-test/kalender'].etag, undefined);
  log.length = 0;
  const second = await run({ ...base, now: new Date('2026-10-15T10:00:00Z') });
  assert.deepEqual(log.filter((l) => l.headers['if-modified-since']).map((l) => l.url), ['https://lm.example/k.ics']);
  assert.equal(log.some((l) => l.headers['if-none-match']), false, 'no ETag, no If-None-Match');
  assert.match(second.summary, /\| lm-test\/kalender \| ok \| \d+ \| ±0 \| unchanged \(304\) \|/);
  assert.deepEqual(second.status, first.status);
});

const SINGLE = {
  clubs: [{ id: 'rc-test', name: 'RC Test', sports: ['rugby'], website: 'https://rc.example/', aliases: ['RC Test'], sources: [{ id: 'kalender', type: 'ical', url: 'https://rc.example/k.ics' }] }],
  platforms: [],
};
const vcal = (vevents) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...vevents, 'END:VCALENDAR', ''].join('\r\n');
const vevent = (uid, summary, dtstart = null) => ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260901T000000Z', ...(dtstart ? [`DTSTART:${dtstart}`] : []), `SUMMARY:${summary}`, 'END:VEVENT'].join('\r\n');

test('skipped records are named in the job summary', async () => {
  const reg = await tempRegistry(SINGLE);
  const out = await mkdtemp(join(tmpdir(), 'sb-skip-'));
  const day = (i) => `2026-10-${String(20 + i)}`.replace(/-/g, '') + 'T180000';
  const good = Array.from({ length: 8 }, (_, i) => vevent(`good-${i}@test`, `Training ${i}`, day(i)));
  const first = await run(opts(out, reg, servingFetch({ 'https://rc.example/k.ics': vcal(good) })));
  assert.equal(first.status['rc-test/kalender'].count, 8);
  const second = [...good.slice(0, 3), ...Array.from({ length: 5 }, (_, i) => vevent(`nodate-${i}@test`, `Ohne Datum ${i}`))];
  const res = await run({ ...opts(out, reg, servingFetch({ 'https://rc.example/k.ics': vcal(second) })), now: new Date('2026-10-15T10:00:00Z') });
  assert.equal(res.status['rc-test/kalender'].state, 'ok');
  assert.match(res.summary, /### Warnungen/);
  assert.match(res.summary, /nodate-0@test/);
});

test('the job summary names at most 50 warnings and counts the rest', async () => {
  const reg = await tempRegistry(SINGLE);
  const feed = vcal([vevent('good@test', 'Training', '20261020T180000'), ...Array.from({ length: 60 }, (_, i) => vevent(`nodate-${i}@test`, `Ohne Datum ${i}`))]);
  const res = await run(opts(await mkdtemp(join(tmpdir(), 'sb-cap-')), reg, servingFetch({ 'https://rc.example/k.ics': feed })));
  const section = res.summary.split('### Warnungen')[1];
  assert.equal((section.match(/^- `/gm) || []).length, 50);
  assert.match(section, /\(\+[1-9]\d* weitere\)/);
});

test('a JSON-LD page without any ld+json block is an error and keeps the previous events', async () => {
  const reg = await tempRegistry({
    clubs: [{ id: 'j-club', name: 'J Club', sports: ['radsport'], website: 'https://j.example/', sources: [{ id: 'termine', type: 'jsonld', url: 'https://j.example/termine/' }] }],
    platforms: [],
  });
  const out = await mkdtemp(join(tmpdir(), 'sb-ld-'));
  const ev = (i) => ({ '@type': 'Event', name: `Ausfahrt ${i}`, startDate: `2026-10-${20 + i}T18:00:00+02:00`, url: `https://j.example/e/${i}` });
  const page = (body) => `<html><body>${body}</body></html>`;
  const good = page(`<script type="application/ld+json">${JSON.stringify([ev(0), ev(1), ev(2)])}</script>`);
  const first = await run(opts(out, reg, servingFetch({ 'https://j.example/termine/': good })));
  assert.equal(first.status['j-club/termine'].count, 3);
  const challenge = page('<h1>Just a moment...</h1>');
  const second = await run({ ...opts(out, reg, servingFetch({ 'https://j.example/termine/': challenge })), now: new Date('2026-10-15T10:00:00Z') });
  assert.equal(second.status['j-club/termine'].state, 'error');
  assert.match(second.status['j-club/termine'].error, /ld\+json/);
  assert.equal(second.status['j-club/termine'].count, 3);
  assert.equal(second.events.length, 3);
  // Blocks that hold no events are still an empty schedule, not an error.
  const empty = page('<script type="application/ld+json">{"@type":"Organization","name":"J Club"}</script>');
  const third = await run({ ...opts(out, reg, servingFetch({ 'https://j.example/termine/': empty })), now: new Date('2026-10-16T10:00:00Z') });
  assert.equal(third.status['j-club/termine'].state, 'ok');
});

test('a truncated local events.json is logged, a missing one is a quiet first run', async () => {
  const reg = await tempRegistry(SINGLE);
  const table = { 'https://rc.example/k.ics': vcal([vevent('a@test', 'Training', '20261020T180000')]) };
  const lines = [];
  const broken = await mkdtemp(join(tmpdir(), 'sb-trunc-'));
  await writeFile(join(broken, 'events.json'), '{"window":{"from":"2026-09-01","to":"2027-1');
  await writeFile(join(broken, 'status.json'), '{}');
  await run({ ...opts(broken, reg, servingFetch(table)), log: (l) => lines.push(l) });
  assert.ok(lines.some((l) => l.includes('events.json') && / in JSON at position \d+|Unexpected end of JSON input/.test(l)), `no line names the unreadable file: ${lines.join(' | ')}`);
  lines.length = 0;
  await run({ ...opts(await mkdtemp(join(tmpdir(), 'sb-none-')), reg, servingFetch(table)), log: (l) => lines.push(l) });
  assert.equal(lines.some((l) => l.includes('events.json')), false, 'a first run is not an error');
});

test('normalizeAll: events dropped for an empty title or an invalid date are counted in one warning, out-of-window and excluded ones are not', async () => {
  const registry = await loadRegistry();
  const owner = registry.clubs.find((c) => c.id === 'bsv-roleber');
  const o = { owner, kind: 'club', source: owner.sources[0], ctx: buildContext(registry), window: { from: '2026-09-01', to: '2027-11-01' } };
  const raw = (i, over = {}) => ({ uid: `u${i}`, recurrenceId: '', title: `Training ${i}`, allDay: false, startMs: Date.parse('2026-10-20T17:00:00Z') + i * 864e5, endMs: null, tags: [], ...over });
  const events = [raw(0), raw(1), raw(2), ...[3, 4, 5, 6].map((i) => raw(i, { title: '  ' })), raw(7, { startMs: NaN }), raw(8, { allDay: true, startDate: 'kein Datum' }), raw(9, { startMs: Date.parse('2020-01-01T10:00:00Z') })];
  const r = normalizeAll({ events, warnings: [] }, o);
  assert.equal(r.events.length, 3);
  assert.deepEqual(r.warnings, ['6 events dropped: empty title or invalid date']);
  assert.deepEqual(normalizeAll({ events: [raw(0), raw(1, { title: '' })], warnings: [] }, o).warnings, ['1 event dropped: empty title or invalid date']);
  assert.deepEqual(normalizeAll({ events: [raw(0), raw(9, { startMs: Date.parse('2020-01-01T10:00:00Z') })], warnings: [] }, o).warnings, []);
  assert.deepEqual(normalizeAll({ events: [raw(0), raw(9, { title: '', startMs: Date.parse('2020-01-01T10:00:00Z') }), raw(10, { title: '  ', allDay: true, startDate: '2030-05-01' })], warnings: [] }, o).warnings, [], 'an untitled event outside the window is no loss');
});
