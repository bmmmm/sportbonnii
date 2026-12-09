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

// scripts/refresh-fallback.sh in a throwaway checkout with two bare remotes; `pnpm` and `node` are stubs
// (the refresh writes one file), so nothing here reaches a network or a real remote.
async function scheduledCheckout() {
  const { execFileSync } = await import('node:child_process');
  const { chmod } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'sportbonnii-refresh-'));
  const work = join(dir, 'work');
  const bin = join(dir, 'bin');
  const quiet = ['-c', 'user.name=test', '-c', 'user.email=test@example.org', '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false'];
  // No GIT_DIR and the like from outside (a hook, `git rebase -x`): every git here must mean the throwaway checkout.
  const outside = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (cwd, ...args) => execFileSync('git', [...quiet, ...args], { cwd, env: outside, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  await mkdir(join(work, 'scripts'), { recursive: true });
  await mkdir(join(work, 'registry'), { recursive: true });
  await mkdir(bin);
  await copyFile(fileURLToPath(new URL('../scripts/refresh-fallback.sh', import.meta.url)), join(work, 'scripts/refresh-fallback.sh'));
  await chmod(join(work, 'scripts/refresh-fallback.sh'), 0o755);
  await writeFile(join(work, 'registry/copy.ics'), 'old\n');
  await writeFile(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n');
  await writeFile(join(bin, 'node'), '#!/bin/sh\n[ "$1" = pipeline/fallback.mjs ] && echo new >> registry/copy.ics\nexit 0\n');
  await chmod(join(bin, 'pnpm'), 0o755);
  await chmod(join(bin, 'node'), 0o755);
  git(work, 'init', '--quiet', '--initial-branch=main');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'start');
  for (const remote of ['first', 'second']) {
    git(dir, 'init', '--quiet', '--bare', '--initial-branch=main', `${remote}.git`);
    git(work, 'remote', 'add', remote, join(dir, `${remote}.git`));
    git(work, 'push', '--quiet', remote, 'main');
  }
  const refresh = (...args) => {
    const env = { ...outside, PATH: `${bin}:${process.env.PATH}`, GIT_CONFIG_COUNT: '4', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'test', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: 'test@example.org', GIT_CONFIG_KEY_2: 'core.hooksPath', GIT_CONFIG_VALUE_2: '/dev/null', GIT_CONFIG_KEY_3: 'commit.gpgsign', GIT_CONFIG_VALUE_3: 'false' };
    try {
      return { code: 0, out: execFileSync(join(work, 'scripts/refresh-fallback.sh'), args, { cwd: work, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (err) {
      return { code: err.status, out: `${err.stdout}${err.stderr}` };
    }
  };
  const head = (remote) => git(join(dir, `${remote}.git`), 'rev-parse', 'main');
  return { work, git, refresh, head };
}

test('refresh-fallback.sh publishes its own commit and nothing else: a main with a commit no remote has is refused', async () => {
  const { work, git, refresh, head } = await scheduledCheckout();
  const start = git(work, 'rev-parse', 'HEAD');

  // An unpublished commit on main (work in progress, a merge not pushed yet): nothing is refreshed or pushed.
  await writeFile(join(work, 'notes.txt'), 'not for publishing\n');
  git(work, 'add', '.');
  git(work, 'commit', '--quiet', '-m', 'local only');
  for (const args of [[], ['--dry-run']]) {
    const refused = refresh(...args);
    assert.equal(refused.code, 1, refused.out);
    assert.match(refused.out, /main holds 1 commit\(s\) that no remote has/);
    assert.equal(git(work, 'status', '--porcelain'), '', 'the refresh never ran');
  }
  assert.equal(head('first'), start);
  assert.equal(head('second'), start);

  // Without it: one commit on top of what the remotes had, on both.
  git(work, 'reset', '--quiet', '--hard', start);
  const dry = refresh('--dry-run');
  assert.equal(dry.code, 0, dry.out);
  assert.equal(head('first'), start, 'a dry run pushes nothing');
  git(work, 'checkout', '--quiet', '--', '.');
  const done = refresh();
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /new copies published/);
  const published = git(work, 'rev-parse', 'HEAD');
  assert.equal(git(work, 'rev-parse', 'HEAD~1'), start);
  assert.equal(head('first'), published);
  assert.equal(head('second'), published);

  // A remote that lags behind the other is no local-only commit: it is brought up to the published main.
  git(work, 'push', '--quiet', '--force', 'second', `${start}:main`);
  const lagging = refresh();
  assert.equal(lagging.code, 0, lagging.out);
  assert.equal(git(work, 'rev-parse', 'HEAD~2'), start);
  assert.equal(head('second'), git(work, 'rev-parse', 'HEAD'));

  git(work, 'remote', 'remove', 'first');
  git(work, 'remote', 'remove', 'second');
  const alone = refresh();
  assert.equal(alone.code, 1, alone.out);
  assert.match(alone.out, /no remote to publish to/);
});
