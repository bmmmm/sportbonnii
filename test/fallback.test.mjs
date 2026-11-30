// Fallback copies: a source that does not answer the build is read from the
// copy the registry keeps of it, and the run says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../pipeline/run.mjs';
import { takeFallbacks } from '../pipeline/fallback.mjs';
import { createNet } from '../pipeline/net.mjs';
import { canonicalJson, readRegistry, validateRegistry, loadRegistry, fallbackPath } from '../pipeline/registry.mjs';
import { sourceWarnings } from '../pipeline/health.mjs';
import { checkSiteData } from '../pipeline/contract.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const fixture = (p) => readFile(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const NOW = new Date('2026-10-14T10:23:00Z');
const FEED = 'https://tt.example/k.ics';
const club = (source = {}) => ({ id: 'tt-test', name: 'TT Test', sports: ['tischtennis'], website: 'https://tt.example/',
  sources: [{ id: 'spiele', type: 'ical', url: FEED, ...source }] });

/** A registry directory with one club; `copy` is its fallback file's text (none: no file). */
async function tempRegistry(source, copy) {
  const dir = await mkdtemp(join(tmpdir(), 'sb-fallback-'));
  await mkdir(join(dir, 'clubs'));
  await writeFile(join(dir, 'clubs', 'tt-test.json'), canonicalJson(club(source)));
  await copyFile(join(ROOT, 'registry/sports.json'), join(dir, 'sports.json'));
  if (copy !== undefined) {
    await mkdir(join(dir, 'fallback', 'tt-test'), { recursive: true });
    await writeFile(join(dir, fallbackPath('tt-test', 'spiele')), copy);
  }
  return dir;
}

const answering = (table) => async (url) => {
  const key = String(url);
  if (key.endsWith('/robots.txt')) return new Response('', { status: 404 });
  const r = table[key];
  return r ? r() : new Response('nope', { status: 404 });
};
const refused = () => new Response('', { status: 429, statusText: 'Too Many Requests' });
const opts = (registryDir, outDir, fetchImpl) => ({ registryDir, outDir, now: NOW, fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
  sleep: async () => {}, minGapMs: 0, previousStateUrl: undefined, build: null, log: () => {} });
const outDir = () => mkdtemp(join(tmpdir(), 'sb-fallback-out-'));
const meta = async (dir) => JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));

test('a source that refuses the run is read from its copy, and the run says which day that copy is from', async () => {
  const copy = await fixture('ical/edge-cases.ics');
  const reg = await tempRegistry({ fallback: '2026-10-01' }, copy);
  const live = await outDir();
  const fresh = await run(opts(reg, live, answering({ [FEED]: () => new Response(copy) })));
  assert.equal(fresh.status['tt-test/spiele'].state, 'ok');
  assert.equal((await meta(live)).warnings, undefined, 'a source that answers needs no word about its copy');

  const down = await outDir();
  const logged = [];
  const r = await run({ ...opts(reg, down, answering({ [FEED]: refused })), log: (line) => logged.push(line) });
  assert.deepEqual(r.events, fresh.events, 'the copy gives the dates the source gave');
  assert.equal(r.status['tt-test/spiele'].state, 'ok');
  assert.equal(r.status['tt-test/spiele'].count, fresh.events.length);
  assert.deepEqual((await meta(down)).warnings, [{ source: 'tt-test/spiele', code: 'fallback', message: 'Quelle nicht erreichbar (HTTP 429 Too Many Requests). Gezeigt wird der Stand vom 01.10.2026.' }]);
  assert.match(r.summary, /### Kalender prüfen\n\n- tt-test\/spiele: Quelle nicht erreichbar/);
  assert.ok(logged.includes('tt-test/spiele: error — HTTP 429 Too Many Requests — the fallback copy of 2026-10-01 is used'));
  const files = Object.fromEntries(await Promise.all(['events.json', 'status.json', 'clubs.json', 'sports.json', 'meta.json'].map(async (n) => [n, await readFile(join(down, n), 'utf8')])));
  assert.deepEqual(checkSiteData(files), []);
  // The same copy on the next run: nothing in the published dates or their status moves.
  const again = await run(opts(reg, down, answering({ [FEED]: refused })));
  assert.deepEqual(again.status, r.status);
});

test('no copy, or one that cannot be read: the source fails as it would without', async () => {
  for (const [source, copy] of [[{}, undefined], [{ fallback: '2026-10-01' }, 'not a calendar']]) {
    const reg = await tempRegistry(source, copy);
    await writeFile(join(reg, 'clubs', 'other.json'), canonicalJson({ id: 'other', name: 'Other', sports: ['rugby'], website: 'https://other.example/',
      sources: [{ id: 'k', type: 'ical', url: 'https://other.example/k.ics' }] }));
    const feed = await fixture('ical/vtimezone.ics');
    const r = await run(opts(reg, await outDir(), answering({ [FEED]: refused, 'https://other.example/k.ics': () => new Response(feed) })));
    assert.equal(r.status['tt-test/spiele'].state, 'error');
    assert.equal(r.status['tt-test/spiele'].error, 'HTTP 429 Too Many Requests');
  }
});

test('registry: a fallback is a day, on an iCal source, with its file — and no file without a source', async () => {
  const errors = async (source, copy, extra) => {
    const dir = await tempRegistry(source, copy);
    if (extra) { await mkdir(join(dir, 'fallback', 'tt-test'), { recursive: true }); await writeFile(join(dir, 'fallback', extra), 'x'); }
    const { docs, texts } = await readRegistry(dir);
    return validateRegistry(docs, { texts }).join('\n');
  };
  assert.equal(await errors({ fallback: '2026-10-01' }, 'x'), '');
  assert.equal(await errors({}, undefined), '');
  for (const fallback of ['2026-02-30', '1.10.2026', true]) assert.match(await errors({ fallback }, 'x'), /fallback must be the calendar date/);
  assert.match(await errors({ fallback: '2026-10-01', type: 'rss' }, 'x'), /fallback is for ical sources only/);
  assert.match(await errors({ fallback: '2026-10-01' }, undefined), /fallback\/tt-test\/spiele\.ics is missing/);
  assert.match(await errors({}, 'x'), /fallback\/tt-test\/spiele\.ics belongs to no source/);
  assert.match(await errors({ fallback: '2026-10-01' }, 'x', 'tt-test/alt.ics'), /fallback\/tt-test\/alt\.ics belongs to no source/);
  assert.match(await errors({ fallback: '2026-10-01' }, 'x', 'stray.txt'), /fallback\/stray\.txt belongs to no source/);
});

test('the committed copies parse and hold dates', async () => {
  const registry = await loadRegistry();
  const { loadAdapter } = await import('../pipeline/adapters/index.mjs');
  const named = registry.clubs.flatMap((o) => o.sources.filter((s) => s.fallback).map((s) => [o, s]));
  // None since 2026-11-30 (the mytischtennis schedules moved to click-TT): the check is for the next one.
  for (const [owner, source] of named) {
    const body = await readFile(join(ROOT, 'registry', fallbackPath(owner.id, source.id)), 'utf8');
    const adapter = await loadAdapter(source.type);
    const { events } = await adapter.fetchEvents(source, { window: { from: '2020-01-01', to: '2100-01-01' }, today: source.fallback, get: async () => ({ body }) });
    assert.ok(events.length > 0, `${owner.id}/${source.id}`);
  }
});

test('pnpm run fallback: the answer becomes the copy and the day goes into the registry; an empty answer writes nothing', async () => {
  const feed = await fixture('ical/edge-cases.ics');
  const net = (table) => createNet({ fetchImpl: answering(table), lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], sleep: async () => {}, minGapMs: 0 });
  const reg = await tempRegistry({});
  const quiet = { registryDir: reg, now: NOW, log: () => {} };
  assert.deepEqual(await takeFallbacks({ ...quiet, net: net({ [FEED]: () => new Response(feed) }) }), [], 'no source names a copy yet');
  const done = await takeFallbacks({ ...quiet, keys: ['tt-test/spiele'], net: net({ [FEED]: () => new Response(feed) }) });
  assert.equal(done.length, 1);
  assert.ok(done[0].events > 0 && done[0].written);
  assert.equal(await readFile(join(reg, fallbackPath('tt-test', 'spiele')), 'utf8'), feed);
  assert.equal((await loadRegistry(reg)).clubs[0].sources[0].fallback, '2026-10-14');

  const empty = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n';
  await assert.rejects(takeFallbacks({ ...quiet, now: new Date('2026-10-20T10:00:00Z'), net: net({ [FEED]: () => new Response(empty) }) }), /holds no date between/);
  await assert.rejects(takeFallbacks({ ...quiet, net: net({ [FEED]: refused }) }), /HTTP 429/);
  assert.equal(await readFile(join(reg, fallbackPath('tt-test', 'spiele')), 'utf8'), feed, 'the copy stays');
  assert.equal((await loadRegistry(reg)).clubs[0].sources[0].fallback, '2026-10-14', 'and so does its day');
  await assert.rejects(takeFallbacks({ ...quiet, keys: ['tt-test/nix'], net: net({}) }), /no such source: tt-test\/nix/);
  assert.deepEqual(await readdir(join(reg, 'fallback', 'tt-test')), ['spiele.ics']);
});

test('pnpm run fallback: the same dates under new ids leave the file alone and move only the day', async () => {
  const feed = await fixture('ical/edge-cases.ics');
  const net = (body) => createNet({ fetchImpl: answering({ [FEED]: () => new Response(body) }), lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], sleep: async () => {}, minGapMs: 0 });
  const reg = await tempRegistry({});
  const at = (day) => ({ registryDir: reg, now: new Date(`${day}T10:00:00Z`), log: () => {} });
  const copy = () => readFile(join(reg, fallbackPath('tt-test', 'spiele')), 'utf8');
  const day = async () => (await loadRegistry(reg)).clubs[0].sources[0].fallback;
  await takeFallbacks({ ...at('2026-10-14'), keys: ['tt-test/spiele'], net: net(feed) });
  // What mytischtennis does: every request names every date anew.
  const reissued = feed.replace(/^UID:(.*)$/gm, 'UID:fresh-$1');
  assert.notEqual(reissued, feed);
  assert.deepEqual((await takeFallbacks({ ...at('2026-10-20'), net: net(reissued) })).map((d) => d.written), [false]);
  assert.equal(await copy(), feed);
  assert.equal(await day(), '2026-10-20', 'the day is the one the copy last agreed with its source');
  // The same day again: nothing at all to commit.
  const club = () => readFile(join(reg, 'clubs', 'tt-test.json'), 'utf8');
  const before = await club();
  assert.deepEqual((await takeFallbacks({ ...at('2026-10-20'), net: net(reissued) })).map((d) => d.written), [false]);
  assert.equal(await club(), before);
  assert.equal(await copy(), feed);
  // A date that moved is news on any day.
  const moved = reissued.replace(/^SUMMARY:(.*)$/m, 'SUMMARY:$1 (verlegt)');
  assert.notEqual(moved, reissued);
  assert.deepEqual((await takeFallbacks({ ...at('2026-10-22'), net: net(moved) })).map((d) => d.written), [true]);
  assert.equal(await copy(), moved);
  assert.equal(await day(), '2026-10-22');
});

test('health: the copy outranks the other notes on a source', () => {
  const registry = { clubs: [{ id: 'club', sources: [{ id: 'spiele', kind: 'spiel', reviewAfter: '2026-09-01', fallback: '2026-11-30' }] }], platforms: [] };
  const got = sourceWarnings({ registry, events: [], status: { 'club/spiele': { state: 'ok', count: 0 } }, today: '2026-10-28', fallbacks: new Map([['club/spiele', 'HTTP 429 Too Many Requests']]) });
  assert.deepEqual(got.map((w) => w.code), ['fallback']);
});
