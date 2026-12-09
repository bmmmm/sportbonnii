// One run's per-source results + the previous published state → the next
// events.json / status.json. Pure; run.mjs does the I/O.
//
// Per source:
//   ok        → its events replace the previous ones (a drop to 0 from ≥ 5 that are
//               still in the window counts as error; copies that lost a dedup
//               contest count, as long as a published date is there to keep)
//   unchanged → the server answered 304 to our validators: ok, the previous
//               events, `changed` and validators stay as they were
//   partial   → merged with the previous ones, the new version of an id wins
//   error /
//   blocked   → the previous events stay while the failure is ≤ 7 days old, then go
//   disabled  → no events
// `since` moves only when the state changes. `changed` (the last run that
// brought news) moves when a published event of the source is new or differs
// from its published version — measured after dedup, so a removal alone, a
// copy that always loses its dedup contest, or a date that only entered the
// window this month does not move it. `etag` and `lastModified` are the
// response validators of an ok fetch, kept for the next run's conditional
// request. When every fetched source failed, the previous events are kept
// unchanged (a runner outage never wipes data).
//
// Across sources, one event published twice (the club's calendar and a
// platform, or two calendars of one club) is kept once: same club, same start
// minute, normalised titles sharing ≥ 50 % of their tokens. The club's own
// sources beat platforms, earlier sources beat later ones. Never within one
// source.
import { compareEvents, eventKeys, MAX_ETAG, MAX_LAST_MODIFIED } from './contract.mjs';
import { fold, underAge, teamCodes } from './model.mjs';
import { instantOf, addDays, berlinDate } from './tz.mjs';

export const RETENTION_DAYS = 7;
export const DROP_TO_ZERO_FROM = 5;
const FAILED = new Set(['error', 'blocked']);

/** The published form of an event — what a change between runs is measured on. */
const publishedLine = (e) => JSON.stringify(Object.fromEntries(eventKeys(e).map((k) => [k, e[k]])));

/**
 * How many of `events` are new or differ from their version in
 * `previousEvents` (by id). An event starting on or after `until` (the
 * previous window's end) could not have been published before, so it is not
 * news when the window moves on.
 */
export function newsOf(events, previousEvents, until = null) {
  const before = new Map(previousEvents.map((e) => [e.id, publishedLine(e)]));
  let added = 0;
  let modified = 0;
  for (const e of events) {
    const was = before.get(e.id);
    if (was === undefined) { if (!until || e.start.slice(0, 10) < until) added++; }
    else if (was !== publishedLine(e)) modified++;
  }
  return { added, modified };
}

/**
 * How many of a source's dates came back as they were but for their id: new
 * ids whose start and title are those of a previous date that is gone. A
 * feed that hands out new UIDs with every request looks like this on every run.
 */
export function reissued(events, previousEvents) {
  const now = new Set(events.map((e) => e.id));
  const had = new Set(previousEvents.map((e) => e.id));
  const key = (e) => `${e.start}\0${e.title}`;
  const gone = new Set(previousEvents.filter((e) => !now.has(e.id)).map(key));
  return events.filter((e) => !had.has(e.id) && gone.has(key(e))).length;
}
/** From this many re-issued dates on a source gets a warning. */
export const REISSUED_FROM = 3;

const STOP_WORDS = new Set([
  'der', 'die', 'das', 'den', 'dem', 'des', 'und', 'oder', 'mit', 'von', 'vom', 'zum', 'zur', 'fur', 'auf',
  'bei', 'beim', 'gegen', 'ein', 'eine', 'einen', 'the', 'and', 'for', 'tag', 'uhr',
]);

/** Normalised title tokens: folded, ≥ 3 characters, stop words out. */
export function titleTokens(title) {
  return new Set(fold(title).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3 && !STOP_WORDS.has(t)));
}

/** Share of the smaller token set found in the other one. */
export function tokenOverlap(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.min(ta.size, tb.size);
}

const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** Explicit pairings outweigh generic shared words such as club, league and matchday. */
function pairing(title) {
  const text = fold(title).replace(/^\d+\.\s*spieltag[, :]\s*/, '')
    .replace(/\s+\(\d+\.\s*fbl\b[^)]*\)$/, '')
    .replace(/\s+\((?:auswarts|heim|away|home)\)$/, '');
  const sides = text.split(/\s(?:[-–—:]|vs\.?)\s/);
  if (sides.length !== 2) return null;
  return sides.map((s) => s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
}

// What tells two teams of one club apart, and what the token overlap cannot see (tokens under three characters
// are dropped): a team number or an age group ("Herren 1" / "Herren 2", "U12" / "U14"), and the men's or the women's side.
// Age groups are read by model.mjs, the one place that knows them: the under-age number as written, the event's
// own `age` ("A-Jugend" / "B-Jugend"), and handball's team codes, whose first letter is the side and whose digit
// the team ("mC1" / "wC1" and "mC1" / "mC2" on one evening are two games each).
const TEAM_NUMBER = /^(?:\d{1,2}|[ivx]{1,3})$/;
const MEN = new Set(['herren', 'manner', 'jungen', 'men', 'mens', 'mannlich']);
const WOMEN = new Set(['damen', 'frauen', 'madchen', 'women', 'womens', 'weiblich']);
function teamMarks(e) {
  const words = fold(e.title).replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const codes = teamCodes(e.title);
  return {
    numbers: new Set([...words.filter((w) => TEAM_NUMBER.test(w) || underAge(w) !== null), ...codes.map((c) => c.number).filter(Boolean)]),
    // Youth without a class says nothing about which class: "Jugendtraining" and "Jugendtraining U14" are one date.
    ages: (e.age ?? []).filter((a) => a !== 'nachwuchs'),
    men: words.some((w) => MEN.has(w)) || codes.some((c) => c.sex === 'm'),
    women: words.some((w) => WOMEN.has(w)) || codes.some((c) => c.sex === 'w'),
  };
}
function differentTeams(a, b) {
  const x = teamMarks(a);
  const y = teamMarks(b);
  if (x.numbers.size && y.numbers.size && ![...x.numbers].some((n) => y.numbers.has(n))) return true;
  if (x.ages.length && y.ages.length && !x.ages.some((c) => y.ages.includes(c))) return true;
  return (x.men && !x.women && y.women && !y.men) || (x.women && !x.men && y.men && !y.women);
}

/** Two dates of two teams, whatever else they share. */
function twoTeams(a, b, kinds) {
  // Two league schedules of one club are two teams: the men's and the women's feed write the same pairing.
  const [ownerA] = a.source.split('/');
  if (ownerA === b.source.split('/')[0] && kinds?.get(a.source) === 'spiel' && kinds.get(b.source) === 'spiel') return true;
  return differentTeams(a, b);
}

function compatibleEvents(a, b, kinds) {
  if (twoTeams(a, b, kinds)) return false;
  // A club-wide date is sonstiges in the club's own calendar but carries the
  // club's sports on a platform (model.mjs): within one club, sonstiges fits any sport.
  const general = a.sports.includes('sonstiges') || b.sports.includes('sonstiges');
  if (!general && !a.sports.some((s) => b.sports.includes(s))) return false;
  const pa = pairing(a.title);
  const pb = pairing(b.title);
  // Be conservative when both sources identify the teams. Numbers and age
  // groups are significant, even where one name is a subset of the other.
  return !pa || !pb || pa.join('|') === pb.join('|');
}

/** Precedence of a source for an event of `club`: lower wins. */
function rankOf(sourceKey, club, order) {
  const [owner] = sourceKey.split('/');
  const own = owner === club ? 0 : 1;
  return own * 10_000 + (order.get(sourceKey) ?? 9_999);
}

/** A previous event fitted to today's registry: unknown sports dropped (→ sonstiges), an unknown club unset. */
function reconcile(e, known) {
  if (!known) return e;
  const sports = e.sports.filter((s) => known.sportIds.has(s));
  const club = e.club && known.clubIds.has(e.club) ? e.club : null;
  if (sports.length === e.sports.length && club === e.club) return e;
  return { ...e, sports: sports.length ? sports : ['sonstiges'], club };
}

/**
 * Drops cross-source duplicates; returns { events, dropped }. `kinds` (optional) maps a source to its
 * registry `kind`.
 */
export function dedupe(events, order, kinds = null) {
  const groups = new Map();
  for (const e of events) {
    if (!e.club) continue;
    const key = `${e.club}|${Math.floor(instantOf(e.start) / 60_000)}`;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(e);
  }
  const drop = new Set();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => rankOf(a.source, a.club, order) - rankOf(b.source, b.club, order) || (a.id < b.id ? -1 : 1));
    for (let i = 0; i < group.length; i++) {
      if (drop.has(group[i].id)) continue;
      // One date stands for one team's: of two copies that are two teams (the men's and the women's game, which a
      // calendar entry without a side fits both) it takes the place of the first only.
      const taken = [];
      for (let j = i + 1; j < group.length; j++) {
        const lo = group[j];
        if (drop.has(lo.id) || lo.source === group[i].source) continue;
        if (!compatibleEvents(group[i], lo, kinds) || taken.some((t) => twoTeams(t, lo, kinds))) continue;
        if (tokenOverlap(group[i].title, lo.title) >= 0.5) { drop.add(lo.id); taken.push(lo); }
      }
    }
  }
  return { events: events.filter((e) => !drop.has(e.id)), dropped: drop.size };
}

/**
 * results: Map sourceKey → { state, events, error?, validators?, unchanged? }
 * for every registry source (state 'ok' | 'partial' | 'error' | 'blocked' |
 * 'disabled'; validators = { etag, lastModified } of an ok fetch; unchanged =
 * the server answered 304). previous: { events, status } | null. order: Map
 * sourceKey → registry position. window: { from, to }. today: 'YYYY-MM-DD'
 * (Berlin). known: { sportIds, clubIds } (Sets) — previous events are
 * re-checked against today's registry. kinds: Map sourceKey → the source's
 * registry `kind` (optional, for dedup).
 * Returns { events, status, warnings, dropped, allFailed, news } where news
 * maps a fetched source to { added, modified, unchanged? } for the summary.
 */
export function mergeRun({ results, previous, order, window, today, known, kinds = null }) {
  // Last run's events may name a source, sport or club the registry no longer has.
  const prevEvents = (previous?.events ?? []).filter((e) => results.has(e.source)).map((e) => reconcile(e, known)).filter(Boolean);
  const prevStatus = previous?.status ?? {};
  const prevBySource = new Map();
  for (const e of prevEvents) (prevBySource.get(e.source) ?? prevBySource.set(e.source, []).get(e.source)).push(e);
  const inWindow = (e) => {
    const first = e.start.slice(0, 10);
    const last = e.allDay ? addDays(e.end, -1) : e.end ? berlinDate(instantOf(e.end) - 1) : first;
    return last >= window.from && first < window.to;
  };

  const draft = new Map(); // sourceKey → { state, since, events, validators, error, unchanged }
  const kept = [];
  const warnings = [];
  const expired = []; // retention warnings: true only when the run is not an all-failed one
  let fetched = 0;
  let failed = 0;
  for (const [key, r] of results) {
    const prev = prevStatus[key];
    const before = prevBySource.get(key) ?? [];
    const old = before.filter(inWindow);
    // What the last delivery still has in the window: the published dates, or the status count (it also
    // holds the copies that lost a dedup contest) less the published ones that have left the window.
    const expected = Math.max(old.length, (prev?.count ?? 0) - (before.length - old.length));
    let state = r.state;
    let error = r.error;
    let events = r.events ?? [];
    let validators = null;
    if (r.unchanged) {
      // A 304 confirms the previous events: nothing was fetched, nothing moves.
      // (run.mjs asks conditionally only when the published events hold the
      // source's whole delivery, i.e. none of them lost a dedup contest.)
      state = 'ok';
      events = old;
      validators = prev ? { etag: prev.etag, lastModified: prev.lastModified } : null;
    } else if (state === 'ok' && events.length === 0 && old.length > 0 && expected >= DROP_TO_ZERO_FROM) {
      // Only with something to keep: a season that has left the window ends in an honest empty feed.
      state = 'error';
      error = `returned 0 events after ${expected} — kept the previous ones`;
    } else if (state === 'ok') {
      validators = r.validators ?? null;
    }
    // error and blocked are one outage: switching between them keeps its start.
    const same = prev && (prev.state === state || (FAILED.has(prev.state) && FAILED.has(state)));
    const since = same ? prev.since : today;
    if (state !== 'disabled') fetched++;
    if (FAILED.has(state)) {
      failed++;
      events = daysBetween(since, today) <= RETENTION_DAYS ? old : [];
      if (!events.length && old.length) expired.push(`${key}: failing since ${since}, its ${old.length} previous events dropped`);
    } else if (state === 'partial') {
      const byId = new Map(old.map((e) => [e.id, e]));
      for (const e of events) byId.set(e.id, e);
      events = [...byId.values()];
    } else if (state === 'disabled') {
      events = [];
    }
    draft.set(key, { state, since, events, validators, error, unchanged: Boolean(r.unchanged) });
    kept.push(...events);
  }

  // status.json and the news per source. News is measured on the published
  // events (after dedup) against the previously published ones, so a copy that
  // loses its dedup contest every run never counts as new.
  const finish = (published) => {
    const status = {};
    const news = {};
    for (const [key, d] of draft) {
      const prev = prevStatus[key];
      let changed = prev?.changed;
      if (d.state === 'disabled') changed = undefined;
      else if (d.unchanged) news[key] = { added: 0, modified: 0, unchanged: true };
      else if (!FAILED.has(d.state)) {
        const n = newsOf(published.get(key) ?? [], prevBySource.get(key) ?? [], previous?.window?.to ?? null);
        news[key] = n;
        if (n.added || n.modified || !changed) changed = today;
        const again = reissued(published.get(key) ?? [], prevBySource.get(key) ?? []);
        if (again >= REISSUED_FROM) warnings.push(`${key}: ${again} dates came back under new ids, start and title unchanged — if that repeats, the feed's UIDs do not last: set the source's uid (registry/README.md)`);
      }
      const v = d.validators;
      const etag = typeof v?.etag === 'string' && v.etag.length <= MAX_ETAG ? v.etag : null;
      const lastModified = typeof v?.lastModified === 'string' && v.lastModified.length <= MAX_LAST_MODIFIED ? v.lastModified : null;
      status[key] = {
        state: d.state,
        since: d.since,
        count: d.events.length,
        ...(changed ? { changed } : {}),
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(d.error && d.state !== 'ok' && d.state !== 'disabled' ? { error: String(d.error).slice(0, 300) } : {}),
      };
    }
    return { status, news };
  };

  if (fetched > 0 && failed === fetched && prevEvents.length) {
    // Nothing answered, so nothing is dropped, not even past the retention — but for a source switched off
    // in this very run. The status counts what is published.
    const events = prevEvents.filter((e) => inWindow(e) && draft.get(e.source).state !== 'disabled').sort(compareEvents);
    for (const [key, d] of draft) d.events = events.filter((e) => e.source === key);
    warnings.push(`all ${fetched} sources failed — kept the previous ${events.length} events unchanged`);
    const { status, news } = finish(new Map());
    return { events, status, warnings, dropped: 0, allFailed: true, news };
  }
  warnings.push(...expired);

  const unique = new Map();
  for (const e of kept) if (!unique.has(e.id)) unique.set(e.id, e);
  const { events, dropped } = dedupe([...unique.values()], order, kinds);
  const published = new Map();
  for (const e of events) (published.get(e.source) ?? published.set(e.source, []).get(e.source)).push(e);
  const { status, news } = finish(published);
  return { events: events.sort(compareEvents), status, warnings, dropped, allFailed: false, news };
}
