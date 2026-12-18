// The ingest run: registry → every enabled source → normalised, merged,
// deduplicated → site/data/{events,status,clubs,sports,meta}.json and the
// ICS feeds site/data/ics/{alle,sport-<id>,verein-<id>}[_<age>][_<cut>].ics (site/state.js: feedVariants).
//
// Window: the 1st of the previous month up to the 1st of the month 13 months
// ahead (Berlin), so it moves monthly and two runs in one month agree.
// Previous state: site/data/ when present, else $PREVIOUS_STATE_URL (the live
// site, read up to three times; a 404 there is the first deploy); anything
// that fails the shape check is ignored. Events published before the `kind`
// or `home` field get them first (upgradeLegacyEvent).
//
// Only sources with news are re-read in full. A single-request adapter
// (CONDITIONAL: ical, gancio, jsonld, dav, amphicms) whose last ok answer carried an ETag or
// Last-Modified is asked conditionally, and a 304 keeps its previous events
// untouched. That reuse needs a previous state produced by the same build
// ($BUILD_ID, the commit — set by the Pages workflow, unset locally and on a
// manual full run) for the same window, read back as one run's three files
// (meta.json's `state`, the hash of the other two), and events.json holding the source's
// whole delivery (a dedup loser is read in full). A registry or code change
// is a new build and refetches everything. Change detection itself (`changed`
// in status.json) compares the published events with their previous version
// and therefore works for servers without validators too.
//
// Prints a Markdown summary (the CI job summary, with the previous state it
// started from) on stdout, warnings on stderr. Exits non-zero only for an invalid registry or a write error.
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRegistry, REGISTRY_DIR, fallbackPath } from './registry.mjs';
import { loadAdapter } from './adapters/index.mjs';
import { createNet, NetError } from './net.mjs';
import { buildContext, normalizeEvent, eventId, eventKind, homeGame, titleCancels, tidyTitle, excludedEvent, sourceTiming, ageOf } from './model.mjs';
import { sourceWarnings } from './health.mjs';
import { mergeRun } from './merge.mjs';
import { formatEventsJson, formatJson, checkEvent, knownEvent, EVENT_KEYS, OPTIONAL_KEYS, eventKeys, STATES, stateHash } from './contract.mjs';
import { addMonths, berlinDate } from './tz.mjs';
import { serializeFeed } from '../site/ics.js';
import { feedVariants, feedEvents, feedFile, feedName } from '../site/state.js';

export const DEFAULT_OUT = fileURLToPath(new URL('../site/data/', import.meta.url));
export const MAX_PARALLEL = 4;
export const WARN_ABOVE = 5000;
// Reading the last good state back from the live site: one bad answer must not cost every failing source its dates.
export const PREVIOUS_ATTEMPTS = 3;
const PREVIOUS_PAUSE_MS = 3_000;

/** The data window for the Berlin day `today`. */
export function windowFor(today) {
  return { from: addMonths(today, -1), to: addMonths(today, 13) };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
// Earlier contract versions: before `kind` and `home`, and before `home`.
const LEGACY_SHAPES = [['kind', 'home'], ['home']].map((missing) => EVENT_KEYS.filter((k) => !missing.includes(k)).join());

/**
 * An event published before events carried a `kind` or `home` gets them from
 * its title (and, for `home`, its location and the club's venues), keys in
 * contract order; anything else is returned as it is. Known limit: tags and
 * the source's `kind` are not in events.json, so on the first run after the
 * upgrade `changed` moves for a source whose fresh kind needs them.
 * `clubsById` maps registry club ids to clubs (for their venues).
 */
export function upgradeLegacyEvent(e, clubsById = new Map()) {
  if (!e || typeof e !== 'object' || !LEGACY_SHAPES.includes(Object.keys(e).filter((k) => !OPTIONAL_KEYS.includes(k)).join()) || typeof e.title !== 'string') return e;
  const kind = 'kind' in e ? e.kind : eventKind(e.title, [], null);
  const home = homeGame(e.title, e.location, clubsById.get(e.club) ?? null, kind);
  return Object.fromEntries(eventKeys(e).map((k) => [k, k === 'kind' ? kind : k === 'home' ? home : e[k]]));
}

const KEEP = 'keep';
// eventKind's precedence: a training word beats a celebration, which beats a match word.
const KIND_RANK = { spiel: 1, veranstaltung: 2, training: 3 };

/**
 * A previous event under today's rules: the title is tidied (model.mjs
 * tidyTitle), kind, home and a title's cancellation
 * are derived again, so a rule change reaches the events a failing source
 * keeps (and the comparison behind `changed` sees the same rules on both
 * sides). Only the title is left of the raw event, and tags only ever raise
 * the kind (training over a celebration over a match): the title's kind
 * replaces the old one only where it ranks higher, so under unchanged rules
 * nothing moves (known limit: a rule that lowers a kind waits for the
 * source to answer);
 * a cancellation is only ever added: events.json cannot tell the feed's
 * from the title's, so a rule that narrows cancel words waits for the source.
 * The age classes are the title's alone (model.mjs ageOf, with the club for
 * the sides of a pairing): they are read again and replace the stored ones,
 * so an event published before `age` existed gets it here and a class a
 * rule no longer reads goes.
 */
export function refreshEvent(e, clubsById = new Map()) {
  const title = tidyTitle(e.title);
  const byTitle = eventKind(title, [], { kind: KEEP });
  const kind = byTitle === KEEP || KIND_RANK[e.kind] > KIND_RANK[byTitle] ? e.kind : byTitle;
  const home = homeGame(title, e.location, clubsById.get(e.club) ?? null, kind);
  const status = e.status === 'cancelled' || titleCancels(title) ? 'cancelled' : 'confirmed';
  const age = ageOf(title, clubsById.get(e.club) ?? null);
  if (title === e.title && kind === e.kind && home === e.home && status === e.status && age.join() === (e.age ?? []).join()) return e;
  const next = { ...e, title, kind, home, status, ...(age.length ? { age } : {}) };
  if (!age.length) delete next.age;
  // Keys in contract order: an added `age` belongs before `timeUnknown`.
  return Object.fromEntries(eventKeys(next).map((k) => [k, next[k]]));
}

/**
 * Previous events/status if they pass the shape check, else null. The window
 * and the build (meta.json, optional) decide whether validators may be reused.
 * An event's keys this build does not know are dropped first (contract.mjs
 * knownEvent): the state a later build published is kept after a revert.
 */
export function acceptPrevious(eventsDoc, statusDoc, metaDoc = null, clubsById = new Map()) {
  if (!eventsDoc || eventsDoc.version !== 1 || !Array.isArray(eventsDoc.events)) return null;
  const events = eventsDoc.events.map((e) => upgradeLegacyEvent(knownEvent(e), clubsById));
  if (events.some((e) => checkEvent(e).length)) return null;
  if (!statusDoc || typeof statusDoc !== 'object' || Array.isArray(statusDoc)) return null;
  for (const s of Object.values(statusDoc)) {
    if (!s || !STATES.includes(s.state) || !DATE.test(s.since)) return null;
  }
  const w = eventsDoc.window;
  const window = w && DATE.test(w.from) && DATE.test(w.to) ? { from: w.from, to: w.to } : null;
  const build = typeof metaDoc?.build === 'string' && metaDoc.build ? metaDoc.build : null;
  return { events, status: statusDoc, window, build };
}

/**
 * { previous, failure }: the previous state (with `from`), or null — and then
 * `failure` says why when one was expected: { what, error? }. A local state
 * comes first. The remote one is read up to PREVIOUS_ATTEMPTS times; a 404 for
 * events.json or status.json is the first deploy and no failure, a wrong shape
 * is final at once.
 */
async function readPrevious({ outDir, previousStateUrl, fetchImpl, log, clubsById, sleep }) {
  const text = (name) => readFile(join(outDir, name), 'utf8');
  // meta.json counts only with the two files it was written with: its build is what allows conditional requests.
  // `mixed` marks a state whose three files are not of one run, for previousLine.
  let mixed = false;
  const ofOneRun = (evText, stText, metaText) => {
    let meta = null;
    try { meta = metaText === null ? null : JSON.parse(metaText); } catch { /* an unreadable meta.json is none */ }
    mixed = false;
    if (!meta || meta.state === stateHash(evText, stText)) return meta;
    mixed = typeof meta.state === 'string';
    return null;
  };
  let failure = null;
  try {
    const [evText, stText, metaText] = [await text('events.json'), await text('status.json'), await text('meta.json').catch(() => null)];
    const ok = acceptPrevious(JSON.parse(evText), JSON.parse(stText), ofOneRun(evText, stText, metaText), clubsById);
    if (ok) return { previous: { ...ok, from: 'local', mixed }, failure: null };
    log(`previous state in ${outDir} failed the shape check — ignored`);
    failure = { what: 'the local one failed the shape check' };
  } catch (e) {
    // No file is a first run; a file that is there and cannot be read or parsed (truncated, unreadable) is not.
    if (e?.code !== 'ENOENT') log(`local previous state in ${outDir} (events.json, status.json) is unusable: ${e instanceof Error ? e.message : e}`);
  }
  if (!previousStateUrl) return { previous: null, failure };
  const base = previousStateUrl.endsWith('/') ? previousStateUrl : `${previousStateUrl}/`;
  const get = async (name) => {
    const r = await fetchImpl(new URL(name, base), { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} for ${name}`), { status: r.status });
    return r.text();
  };
  let last;
  for (let attempt = 1; attempt <= PREVIOUS_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(PREVIOUS_PAUSE_MS);
    try {
      const [evText, stText, metaText] = [await get('events.json'), await get('status.json'), await get('meta.json').catch(() => null)];
      const ok = acceptPrevious(JSON.parse(evText), JSON.parse(stText), ofOneRun(evText, stText, metaText), clubsById);
      if (ok) return { previous: { ...ok, from: base, mixed }, failure: null };
      log(`previous state at ${base} failed the shape check — ignored`);
      return { previous: null, failure: { what: 'the published one failed the shape check' } };
    } catch (e) {
      if (e.status === 404) return { previous: null, failure };
      last = e;
      log(`previous state: attempt ${attempt} of ${PREVIOUS_ATTEMPTS} failed (${e.message})`);
    }
  }
  return { previous: null, failure: { what: `not available after ${PREVIOUS_ATTEMPTS} attempts`, error: last.message } };
}

/**
 * What the run started from, for the log and the CI job summary: a state that
 * was expected and could not be read must not look like a first run. `quote`
 * wraps the foreign error text.
 */
function previousLine(previous, failure, quote = (text) => text) {
  if (previous) return `previous state: ${previous.events.length} events from ${previous.from}${previous.mixed ? ' — events.json, status.json and meta.json are not of one run: read as another build\'s (no conditional requests, kept events classified again)' : ''}`;
  if (!failure) return 'previous state: none (first run)';
  return `previous state: ${failure.what}${failure.error ? ` (${quote(failure.error)})` : ''} — treated as a first run`;
}

/** Thrown by a source's first request when the server answered 304 to our validators. */
class NotModified extends Error {
  constructor() {
    super('not modified');
    this.name = 'NotModified';
  }
}

/**
 * A `get` for one source: its first request carries the previous validators
 * when `validators` is set and throws NotModified on a 304; the validators of
 * the first answer are recorded in `box.validators` for the next run.
 */
function sourceGet(get, validators, box) {
  let first = true;
  return async (url, opts = {}) => {
    if (!first) return get(url, opts);
    first = false;
    const res = await get(url, { ...opts, ...(validators ? { ifNoneMatch: validators.etag, ifModifiedSince: validators.lastModified } : {}) });
    if (res.notModified) throw new NotModified();
    box.validators = { etag: res.etag, lastModified: res.lastModified };
    return res;
  };
}

/** Interleave tasks by host so the parallel slots hit different hosts. */
function interleaveByHost(tasks) {
  const byHost = new Map();
  for (const t of tasks) {
    const host = new URL(t.source.url).host;
    (byHost.get(host) ?? byHost.set(host, []).get(host)).push(t);
  }
  const queues = [...byHost.values()];
  const out = [];
  while (queues.some((q) => q.length)) for (const q of queues) if (q.length) out.push(q.shift());
  return out;
}

async function pool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/**
 * Run the pipeline. Options (all optional): registryDir, outDir, now (Date),
 * fetchImpl, lookupImpl, sleep, minGapMs, previousStateUrl, build (the
 * commit producing this data; default $BUILD_ID), log.
 * Returns { events, status, summary, warnings, window }.
 */
export async function run(opts = {}) {
  const {
    registryDir = REGISTRY_DIR,
    outDir = DEFAULT_OUT,
    now = new Date(),
    fetchImpl = globalThis.fetch,
    previousStateUrl = process.env.PREVIOUS_STATE_URL,
    build = process.env.BUILD_ID || null,
    log = (m) => console.error(m),
  } = opts;
  const registry = await loadRegistry(registryDir);
  const today = berlinDate(now.getTime());
  const window = windowFor(today);
  const net = createNet({ fetchImpl, lookupImpl: opts.lookupImpl, sleep: opts.sleep, minGapMs: opts.minGapMs });
  const ctx = buildContext(registry);
  const clubsById = new Map(registry.clubs.map((c) => [c.id, c]));
  const sourcesByKey = new Map([...registry.clubs, ...registry.platforms].flatMap((o) => o.sources.map((s) => [`${o.id}/${s.id}`, s])));
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const { previous, failure } = await readPrevious({ outDir, previousStateUrl, fetchImpl, log, clubsById, sleep });
  log(previousLine(previous, failure));
  const started = previousLine(previous, failure, codeQuote);
  // Another build may have other rules: the previous events are classified again (the same build's are as it left them).
  if (previous && !(build && previous.build === build)) previous.events = previous.events
    .map((e) => refreshEvent(e, clubsById))
    // Retained events have no tags: only title exclusions can safely be replayed (on the tidied title, as a fresh run does).
    .filter((e) => !excludedEvent(e.title, [], { exclude: sourcesByKey.get(e.source)?.exclude }))
    .map((e) => sourceTiming(e, sourcesByKey.get(e.source)));
  // Validators may be reused only against a state the very same build produced for the same window.
  const reusable = Boolean(build && previous && previous.build === build && previous.window
    && previous.window.from === window.from && previous.window.to === window.to);
  log(`conditional requests: ${reusable ? 'on' : 'off'} (build ${build ?? 'unknown'}, previous ${previous?.build ?? 'unknown'}, window ${previous?.window ? `${previous.window.from}…${previous.window.to}` : 'unknown'} → ${window.from}…${window.to})`);

  const owners = [
    ...registry.clubs.map((o) => ({ owner: o, kind: 'club' })),
    ...registry.platforms.map((o) => ({ owner: o, kind: 'platform' })),
  ];
  const order = new Map();
  const tasks = [];
  const results = new Map();
  const warnings = [];
  const fallbacks = new Map(); // source key → the error its fallback copy stood in for
  for (const { owner, kind } of owners) {
    for (const source of owner.sources) {
      const key = `${owner.id}/${source.id}`;
      order.set(key, order.size);
      results.set(key, null); // keeps registry order in status.json-independent output
      if (source.enabled === false || owner.active === false) results.set(key, { state: 'disabled', events: [] });
      else tasks.push({ key, owner, kind, source });
    }
  }

  await pool(interleaveByHost(tasks), MAX_PARALLEL, async ({ key, owner, kind, source }) => {
    const prev = previous?.status[key];
    const box = { validators: null };
    let conditional = false;
    let r;
    let adapter;
    try {
      adapter = await loadAdapter(source.type);
      conditional = adapter.CONDITIONAL === true;
      // Ask conditionally only where a 304 can stand for the whole source: a
      // single-request adapter, validators from the last ok answer, and a
      // published state that holds the source's entire delivery (an event
      // that lost a dedup contest is not in events.json and could not be
      // brought back from a 304).
      const complete = prev && prev.count === previous.events.filter((e) => e.source === key).length;
      const validators = reusable && conditional && complete && (prev.etag || prev.lastModified)
        ? { etag: prev.etag, lastModified: prev.lastModified }
        : null;
      r = await adapter.fetchEvents(source, { window, today, get: sourceGet(net.get, validators, box) });
    } catch (e) {
      if (e instanceof NotModified) {
        results.set(key, { state: 'ok', events: [], unchanged: true });
        log(`${key}: not modified — previous events kept (its normalisation warnings are not re-checked on a 304)`);
        return;
      }
      const blocked = e instanceof NetError && e.kind === 'blocked';
      // A source that does not answer this runner (live 2026-11: mytischtennis.de refused GitHub's addresses with 429)
      // is read from its copy in the registry. The copy is the answer of another day, so the run says so (health.mjs).
      r = null;
      if (!blocked && adapter && source.fallback) {
        try {
          const body = await readFile(join(registryDir, fallbackPath(owner.id, source.id)), 'utf8');
          r = await adapter.fetchEvents(source, { window, today, get: async () => ({ body }) });
          fallbacks.set(key, e.message);
          log(`${key}: error — ${e.message} — the fallback copy of ${source.fallback} is used`);
        } catch (inner) {
          r = null;
          log(`${key}: the fallback copy could not be used (${inner.message})`);
        }
      }
      if (!r) {
        results.set(key, { state: blocked ? 'blocked' : 'error', events: [], error: e.message });
        log(`${key}: ${blocked ? 'blocked' : 'error'} — ${e.message}`);
        return;
      }
    }
    const { events, warnings: sink } = normalizeAll(r, { owner, kind, source, ctx, window });
    for (const w of sink) warnings.push(`${key}: ${w}`);
    // Validators are kept only where they can be used: a multi-request adapter's first answer does not describe the source.
    results.set(key, { state: r.partial ? 'partial' : 'ok', events, validators: conditional ? box.validators : null, ...(r.partial ? { error: r.partial.reason } : {}) });
  });

  const known = { sportIds: new Set(registry.sports.map((s) => s.id)), clubIds: new Set(registry.clubs.map((c) => c.id)) };
  const kinds = new Map([...sourcesByKey].map(([key, s]) => [key, s.kind]));
  const merged = mergeRun({ results, previous, order, window, today, known, kinds });
  warnings.push(...merged.warnings);
  // No source answered and no previous date is there to keep (a first run, or the read-back failed too): an
  // empty site would pass every gate and replace the last good deployment. Nothing is written; the run fails.
  const tried = Object.values(merged.status).filter((s) => s.state !== 'disabled');
  if (tried.length && merged.events.length === 0 && tried.every((s) => s.state === 'error' || s.state === 'blocked')) {
    throw new Error(`all ${tried.length} sources failed and there is no previous state to keep (${failure ? [failure.what, failure.error].filter(Boolean).join(': ') : 'none was found'}) — nothing written`);
  }
  if (merged.events.length > WARN_ABOVE) warnings.push(`${merged.events.length} events — above ${WARN_ABOVE}, the table starts to get heavy`);

  // The health warnings have their own section below; what is named here is what the run itself dropped or skipped.
  const notes = [...warnings];
  const health = sourceWarnings({ registry, events: merged.events, status: merged.status, today, fallbacks });
  warnings.push(...health.map((w) => `${w.source}: ${w.message}`));
  await writeOutputs({ outDir, registry, window, events: merged.events, status: merged.status, now, build, health });
  const summary = summarize({ results, merged, previous, order, started }) + (health.length ? '\n\n### Kalender prüfen\n\n' + health.map((w) => `- ${w.source}: ${w.message}`).join('\n') : '')
    + (notes.length ? '\n\n### Warnungen\n\n' + notes.slice(0, MAX_SUMMARY_WARNINGS).map((w) => `- ${codeQuote(w)}`).join('\n') + (notes.length > MAX_SUMMARY_WARNINGS ? `\n- (+${notes.length - MAX_SUMMARY_WARNINGS} weitere)` : '') : '');
  for (const w of warnings) log(`warning: ${w}`);
  return { events: merged.events, status: merged.status, summary, warnings, window };
}

/**
 * An adapter result → unique events.json entries plus warnings. One broken
 * item costs that item, never the source or the run. Two dates under one id
 * (a feed that gives one UID to several events) are both kept: the earliest
 * keeps the id — the one it has when it comes alone —, each later one gets
 * an id made from that id and its own start, whatever the order of delivery.
 */
export function normalizeAll(result, opts) {
  const byId = new Map(); // id → the dates normalised under it
  const events = [];
  const warnings = [...(result.warnings ?? [])];
  let unusable = 0; // dropped for an empty title or an invalid date — a date outside the window or an excluded one is no loss
  const counting = { ...opts, onUnusable: () => { unusable++; } };
  for (const raw of result.events) {
    let e;
    try {
      e = normalizeEvent(raw, counting);
    } catch (err) {
      warnings.push(`skipped an event (${String(raw?.uid ?? '?').slice(0, 60)}): ${err.message}`);
      continue;
    }
    if (!e) continue;
    const group = byId.get(e.id) ?? byId.set(e.id, []).get(e.id);
    // The same date twice is a repetition.
    if (group.some((g) => g.start === e.start && g.title === e.title)) continue;
    group.push(e);
    events.push(e);
  }
  const taken = new Set(byId.keys());
  const lost = new Set();
  let shared = 0;
  for (const group of byId.values()) {
    if (group.length === 1) continue;
    const [, ...later] = group.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.title < b.title ? -1 : 1));
    for (const e of later) {
      const id = eventId(e.source, e.id, e.start);
      // Two of them at one start: the start tells them apart no more.
      if (taken.has(id)) lost.add(e);
      else {
        taken.add(id);
        e.id = id;
        shared++;
      }
    }
  }
  if (unusable) warnings.push(`${unusable} event${unusable === 1 ? '' : 's'} dropped: empty title or invalid date`);
  const needsUid = 'a feed without lasting UIDs needs `uid` in the registry';
  if (shared) warnings.push(`${shared} date${shared === 1 ? ' shares' : 's share'} the UID of an earlier date: each is kept under an id made from that UID and its start — ${needsUid}`);
  if (lost.size) warnings.push(`${lost.size} date${lost.size === 1 ? ' left out: it has' : 's left out: each has'} the UID and the start of another date — ${needsUid}`);
  return { events: lost.size ? events.filter((e) => !lost.has(e)) : events, warnings };
}

/** Registry copy for the page: notes stripped. */
export function publicRegistry(registry) {
  const strip = (o) => ({ ...o, sources: o.sources.map(({ note, ...s }) => s) });
  return { clubs: registry.clubs.map(strip), platforms: registry.platforms.map(strip) };
}

async function writeOutputs({ outDir, registry, window, events, status, now, build, health }) {
  const icsDir = join(outDir, 'ics');
  await mkdir(icsDir, { recursive: true });
  await Promise.all((await readdir(icsDir)).filter((f) => f.endsWith('.ics')).map((f) => rm(join(icsDir, f))));
  const enabled = Object.values(status).filter((s) => s.state !== 'disabled');
  const eventsText = formatEventsJson({ window, events });
  const statusText = formatJson(status);
  const files = {
    'events.json': eventsText,
    'status.json': statusText,
    'clubs.json': formatJson(publicRegistry(registry)),
    'sports.json': formatJson({ sports: registry.sports }),
    'meta.json': formatJson({
      checkedAt: now.toISOString(),
      sourcesOk: enabled.filter((s) => s.state === 'ok' || s.state === 'partial').length,
      sourcesTotal: enabled.length,
      ...(build ? { build } : {}),
      state: stateHash(eventsText, statusText),
      ...(health.length ? { warnings: health } : {}),
    }),
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(outDir, name), text);

  await writeFeeds({ icsDir, registry, window, events });
}

const WRITE_BATCH = 64;

/**
 * Every feed of the set (site/state.js feedVariants) into `icsDir`, on every
 * run: an address is subscribed to for good, so a variant whose dates ran
 * out is an empty calendar, never a missing file. (The page offers a variant
 * only while it holds a date: feedOffered.) → the number of files.
 */
export async function writeFeeds({ icsDir, registry, window, events }) {
  const labels = Object.fromEntries(registry.sports.map((s) => [s.id, s.label]));
  const clubNames = Object.fromEntries(registry.clubs.map((c) => [c.id, c.name]));
  const names = { sportsById: new Map(registry.sports.map((s) => [s.id, s])), clubsById: new Map(registry.clubs.map((c) => [c.id, c])) };
  const variants = feedVariants(registry.sports.map((s) => s.id), registry.clubs.map((c) => c.id));
  // A few thousand small files: written side by side, a handful at a time.
  for (let i = 0; i < variants.length; i += WRITE_BATCH) {
    await Promise.all(variants.slice(i, i + WRITE_BATCH).map((v) =>
      writeFile(join(icsDir, feedFile(v)), serializeFeed(feedEvents(events, v), { name: feedName(v, names), windowFrom: window.from, labels, clubNames }))));
  }
  return variants.length;
}

// Foreign text goes into the CI job summary: code-quote it so it cannot become markup.
const MAX_SUMMARY_WARNINGS = 50;
const codeQuote = (text) => `\`${String(text).replace(/[\`|\r\n]/g, ' ').slice(0, 200)}\``;

function summarize({ results, merged, previous, order, started }) {
  let unchanged = 0;
  const rows = [...order.keys()].map((key) => {
    const s = merged.status[key];
    // Delivered count against delivered count (events.json holds the dedup survivors only).
    const before = previous?.status[key]?.count ?? 0;
    const delta = s.count - before;
    const sign = delta > 0 ? `+${delta}` : delta < 0 ? `−${-delta}` : '±0';
    const n = merged.news[key];
    const news = !n ? '' : n.unchanged ? 'unchanged (304)' : n.added || n.modified ? `${n.added} new, ${n.modified} modified` : 'unchanged';
    if (n && !n.added && !n.modified) unchanged++;
    const note = String(s.error ?? results.get(key)?.error ?? '');
    return `| ${key} | ${s.state} | ${s.count} | ${previous ? sign : 'new'} | ${news} | ${note ? codeQuote(note) : ''} |`;
  });
  const total = merged.events.length;
  const before = previous?.events.length ?? 0;
  const fetched = Object.values(merged.status).filter((s) => s.state !== 'disabled').length;
  return [
    `## sportbonnii fetch — ${total} events${previous ? ` (${total - before >= 0 ? '+' : '−'}${Math.abs(total - before)})` : ''}`,
    '',
    started,
    '',
    '| source | state | events | change | news | note |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    `${merged.dropped} cross-source duplicate(s) dropped · ${unchanged} of ${fetched} fetched source(s) without news${merged.allFailed ? ' · ALL SOURCES FAILED — previous events kept' : ''}`,
  ].join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const { summary } = await run();
    console.log(summary);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
