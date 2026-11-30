// Fallback copies: the answer of a source, kept in the registry for the runs
// in which the source does not answer.
//
// Why: a server may refuse the build's address and serve everyone else (live
// 2026-11: mytischtennis.de answers a GitHub runner with 429 on every run and
// any other address at once). Such a source gets `fallback` in the registry —
// the day its copy was taken — and the copy under
// registry/fallback/<owner>/<source>.ics. The run still asks the source first
// and reads the copy only when that fails (run.mjs), saying so beside the
// source (health.mjs, code `fallback`).
//
//   pnpm run fallback                    refresh every copy the registry names
//   pnpm run fallback <owner>/<source>   take (or refresh) the copy of one source
//
// Run it from an address the source serves, then commit the registry. A copy
// that does not parse, or holds no date in the window, is not written. Nor is
// one whose dates equal the copy's while that copy is under a week old: such a
// feed issues new UIDs and stamps with every request, and a refresh that
// rewrote every line for no news would bury the one that matters. So a run
// that changes nothing leaves nothing to commit (scripts/refresh-fallback.sh).
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegistry, canonicalJson, fallbackPath, FALLBACK_TYPES, REGISTRY_DIR } from './registry.mjs';
import { loadAdapter } from './adapters/index.mjs';
import { createNet } from './net.mjs';
import { windowFor } from './run.mjs';
import { berlinDate } from './tz.mjs';

/** A copy this many days old is written again even when its dates are the same: the day beside the source stays near the truth. */
export const KEEP_DAYS = 7;
const DAY_MS = 86_400_000;
// What a copy says, without the ids its feed makes up per request.
const said = (events) => JSON.stringify(events.map(({ uid, ...rest }) => rest).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)));

/**
 * Takes the copies. opts: registryDir, now, keys (['owner/source'], default: every source with `fallback`),
 * net (a createNet() client), log. Returns [{ key, events, written }] per source (`written` false: same dates, copy
 * under KEEP_DAYS old — nothing touched); throws on the first source
 * that cannot be copied, before anything of it is written.
 */
export async function takeFallbacks(opts = {}) {
  const { registryDir = REGISTRY_DIR, now = new Date(), keys = null, log = (m) => console.error(m) } = opts;
  const net = opts.net ?? createNet();
  const today = berlinDate(now.getTime());
  const window = windowFor(today);
  const { texts } = await readRegistry(registryDir);
  const all = texts.files.flatMap((file) => (Array.isArray(file.doc.sources) ? file.doc.sources : []).map((source) => ({ file, source, key: `${file.doc.id}/${source.id}` })));
  const wanted = keys?.length ? keys.map((key) => all.find((s) => s.key === key) ?? key) : all.filter((s) => s.source.fallback !== undefined);
  const unknown = wanted.filter((w) => typeof w === 'string');
  if (unknown.length) throw new Error(`no such source: ${unknown.join(', ')} (owner/source, as in status.json)`);
  const done = [];
  for (const { file, source, key } of wanted) {
    if (!FALLBACK_TYPES.includes(source.type)) throw new Error(`${key}: a fallback copy is for ${FALLBACK_TYPES.join(', ')} sources only`);
    const adapter = await loadAdapter(source.type);
    let body;
    // The adapter fetches as it does in a run; its one answer is the copy.
    const { events } = await adapter.fetchEvents(source, { window, today, get: async (url, o) => { const res = await net.get(url, o); body = res.body; return res; } });
    if (!events.length) throw new Error(`${key}: the answer holds no date between ${window.from} and ${window.to} — no copy written`);
    const path = join(registryDir, fallbackPath(file.doc.id, source.id));
    const age = typeof source.fallback === 'string' ? (Date.parse(today) - Date.parse(source.fallback)) / DAY_MS : Infinity;
    if (age >= 0 && age < KEEP_DAYS) {
      const kept = await readFile(path, 'utf8').then((text) => adapter.fetchEvents(source, { window, today, get: async () => ({ body: text }) }), () => null).catch(() => null);
      if (kept && said(kept.events) === said(events)) {
        log(`${key}: ${events.length} dates, unchanged since the copy of ${source.fallback}`);
        done.push({ key, events: events.length, written: false });
        continue;
      }
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    source.fallback = today;
    await writeFile(join(registryDir, file.path), canonicalJson(file.doc));
    log(`${key}: ${events.length} dates copied (${today})`);
    done.push({ key, events: events.length, written: true });
  }
  return done;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const done = await takeFallbacks({ keys: process.argv.slice(2) });
    if (!done.length) console.error('no source names a fallback — pass owner/source to take a first copy');
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
