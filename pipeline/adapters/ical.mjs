// iCalendar adapter, ported from scalendarii (src/ingest/adapters/ical.ts,
// parseIcalFeed) with its DoS caps and expansion rules, plus the timezone fix
// that file left as TODO:
//
//   zone = the TZID on the event's DTSTART.
//   - The time is UTC → ical.js toUnixTime().
//   - Intl knows the TZID → the wall clock is converted with it, whatever the
//     feed's own VTIMEZONE says (one with a STANDARD part only would put the
//     whole summer an hour off).
//   - The feed defines it (a VTIMEZONE with an observance — one without is no
//     definition and is not registered) → ical.js toUnixTime().
//   - Otherwise Europe/Berlin (floating times, Outlook's
//     "W. Europe Standard Time" without VTIMEZONE), and the feed gets a warning.
//
// EXDATE and RECURRENCE-ID in UTC beside a wall-clock DTSTART that ical.js
// reads as floating name no occurrence for it (it compares the wall clocks):
// `localiseUtcMarks` rewrites them to the series' wall clock first. UTC by a
// name (TZID=Etc/UTC) is UTC with a Z (`utcMarksByName`). An RDATE of periods
// is read as its starts, each with its own end (`flattenPeriods`); a series
// with a wall-clock DTSTART and a DTEND in UTC keeps its length (`mixedLength`).
//
// ical.js resolves an undefined TZID as floating and its toUnixTime() then
// reads the wall clock as UTC — hours off. Recurring series stay correct
// across DST because the iterator steps the wall clock and every instance is
// converted on its own.
import ICAL from 'ical.js';
import { createWarningSink, safeHttpUrl, htmlToText, tagsOf, MAX_MARKUP } from '../text.mjs';
import { BERLIN, isKnownZone, wallParts, zonedToUtc } from '../tz.mjs';
import { windowMs } from '../model.mjs';

const MAX_ITERATIONS_PER_SERIES = 100_000;
const MAX_ITERATION_STEPS_PER_FEED = 250_000;
const MAX_INSTANCES_PER_SERIES = 1000;
const MAX_INSTANCES_PER_FEED = 50_000;
const TZ_PROPS = ['dtstart', 'dtend', 'recurrence-id', 'exdate', 'rdate'];

const pad = (n, w = 2) => String(n).padStart(w, '0');

/**
 * How one event's times become instants: `registered` (VTIMEZONE or UTC —
 * trust ical.js) or a zone name for wall-clock conversion.
 */
function zoneHintOf(comp) {
  const prop = comp.getFirstProperty('dtstart');
  const tzid = prop?.getParameter('tzid');
  const value = prop?.getFirstValue();
  if (!value || value.isDate) return { zone: BERLIN, fallback: false };
  if (value.zone && value.zone.tzid === 'UTC') return { registered: true };
  if (typeof tzid === 'string' && isKnownZone(tzid)) return { zone: tzid, fallback: false, label: tzid };
  if (typeof tzid === 'string' && ICAL.TimezoneService.has(tzid)) return { registered: true };
  return { zone: BERLIN, fallback: true, label: typeof tzid === 'string' ? tzid : 'floating' };
}

/** UTC ms of an ICAL.Time under the event's zone hint. */
function toMs(t, hint) {
  if (t.isDate) return zonedToUtc({ year: t.year, month: t.month, day: t.day }, BERLIN);
  if (t.zone && t.zone.tzid === 'UTC') return t.toUnixTime() * 1000;
  if (hint.registered && t.zone && t.zone.tzid !== 'floating') return t.toUnixTime() * 1000;
  return zonedToUtc({ year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute, second: t.second }, hint.zone ?? BERLIN);
}

const isUtc = (t) => Boolean(t && !t.isDate && t.zone && t.zone.tzid === 'UTC');

/**
 * EXDATE, RDATE and RECURRENCE-ID given in UTC, rewritten to the wall clock of a series whose times are converted
 * here and not by ical.js: no TZID, one the feed does not define, or one Intl knows — whatever the feed's
 * VTIMEZONE says. ical.js matches an exclusion and an override against the occurrence as it reads it, so
 * "EXDATE:…T170000Z" beside "DTSTART;TZID=Europe/Berlin:…T190000" would exclude nothing where it reads the
 * DTSTART as floating or by a VTIMEZONE that is an hour off: the excluded date stays, the moved one appears
 * twice or not at all. The rewritten mark takes the DTSTART's zone, so both are read alike.
 */
function localiseUtcMarks(vevents) {
  const startOf = (v) => v.getFirstProperty('dtstart')?.getFirstValue();
  // An override follows its series: the wall clock its RECURRENCE-ID names is the master's.
  const masters = new Map(vevents.filter((v) => !v.hasProperty('recurrence-id')).map((v) => [String(v.getFirstPropertyValue('uid')), v]));
  for (const v of vevents) {
    const series = masters.get(String(v.getFirstPropertyValue('uid'))) ?? v;
    const start = startOf(series);
    const { zone } = zoneHintOf(series);
    if (!start || start.isDate || !zone) continue;
    const local = (t) => new ICAL.Time({ ...wallParts(t.toUnixTime() * 1000, zone), isDate: false }, start.zone);
    // An RDATE in UTC is a mark as well: the exclusion and the override that name it are matched against it.
    for (const p of [...v.getAllProperties('exdate'), ...v.getAllProperties('rdate')]) {
      const values = p.getValues();
      if (values.some(isUtc)) p.setValues(values.map((t) => (isUtc(t) ? local(t) : t)));
    }
    const rid = v.getFirstProperty('recurrence-id');
    if (rid && isUtc(rid.getFirstValue())) rid.setValue(local(rid.getFirstValue()));
  }
}

// UTC by a name ("EXDATE;TZID=Etc/UTC:…T170000"): ical.js knows "UTC" and "GMT" alone and reads the others as floating.
const UTC_TZID = /^(?:etc\/)?(?:utc|gmt|uct|zulu)$/i;

/** EXDATE, RDATE and RECURRENCE-ID whose TZID names UTC, rewritten to UTC times — the marks localiseUtcMarks reads. */
function utcMarksByName(vevents) {
  const utc = (t) => (t instanceof ICAL.Time && !t.isDate
    ? new ICAL.Time({ year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute, second: t.second, isDate: false }, ICAL.Timezone.utcTimezone) : t);
  for (const v of vevents) {
    for (const p of [...v.getAllProperties('exdate'), ...v.getAllProperties('rdate'), ...v.getAllProperties('recurrence-id')]) {
      if (p.type === 'period' || !UTC_TZID.test(String(p.getParameter('tzid') ?? ''))) continue;
      if (p.name === 'recurrence-id') p.setValue(utc(p.getFirstValue()));
      else p.setValues(p.getValues().map(utc));
      p.removeParameter('tzid');
    }
  }
}

// Where an "RDATE;VALUE=PERIOD" was: the series' component → its periods (start, and end or duration).
const periodsOf = new WeakMap();

/**
 * "RDATE;VALUE=PERIOD:start/end,start/duration" becomes a plain RDATE of the starts — ical.js expands no periods
 * (the event was skipped: "Invalid time value") —, and the periods are kept for the ends (expandSeries).
 */
function flattenPeriods(vevents) {
  for (const v of vevents) {
    for (const p of v.getAllProperties('rdate')) {
      if (p.type !== 'period') continue;
      const periods = p.getValues().filter((x) => x instanceof ICAL.Period && x.start);
      periodsOf.set(v, [...(periodsOf.get(v) ?? []), ...periods]);
      p.resetType('date-time');
      p.setValues(periods.map((x) => x.start));
    }
  }
}

/** How long each period of a series lasts, by the instant it starts at. */
function periodLengths(master, hint) {
  const lengths = new Map();
  for (const x of periodsOf.get(master.component) ?? []) {
    const at = toMs(x.start, hint);
    const ms = x.end ? toMs(x.end, hint) - at : x.duration ? x.duration.toSeconds() * 1000 : null;
    if (ms !== null && ms > 0) lengths.set(at, ms);
  }
  return lengths;
}

/**
 * The length of a series' dates where its DTSTART is a wall clock and its DTEND a UTC time: ical.js takes the
 * difference of the two as it reads them — the wall clock as UTC — and every date ends hours off, or before it
 * starts. Null where both are of one kind: ical.js adds its own duration to the wall clock then.
 */
function mixedLength(master, hint) {
  const start = master.startDate;
  const end = master.component.getFirstProperty('dtend')?.getFirstValue();
  if (!start || start.isDate || isUtc(start) || !isUtc(end)) return null;
  return Math.max(0, toMs(end, hint) - toMs(start, hint));
}

const dateOf = (t) => `${pad(t.year, 4)}-${pad(t.month)}-${pad(t.day)}`;

function isJcalList(parsed) {
  return Array.isArray(parsed) && Array.isArray(parsed[0]);
}

/**
 * Parse an iCalendar body into raw events overlapping [startMs, endMs).
 * Returns { events, warnings, partial? }.
 */
export function parseIcal(text, { startMs, endMs }) {
  const warnings = createWarningSink();
  let roots;
  try {
    const parsed = ICAL.parse(text);
    roots = (isJcalList(parsed) ? parsed : [parsed]).map((j) => new ICAL.Component(j));
  } catch (err) {
    throw new Error(`invalid iCalendar data: ${err instanceof Error ? err.message : String(err)}`);
  }
  const sub = (name) => roots.flatMap((r) => r.getAllSubcomponents(name));

  // Fresh registry per feed, so one feed's VTIMEZONE never leaks into another.
  ICAL.TimezoneService.reset();
  for (const vtz of sub('vtimezone')) {
    // A VTIMEZONE without an observance defines nothing, yet ical.js would read its times as UTC — and it
    // finds the definition in the calendar itself, registered or not: such a one is taken out.
    if (!vtz.getFirstSubcomponent('standard') && !vtz.getFirstSubcomponent('daylight')) {
      vtz.parent?.removeSubcomponent(vtz);
      continue;
    }
    const tz = new ICAL.Timezone(vtz);
    if (tz.tzid) ICAL.TimezoneService.register(tz);
  }
  try {
    flattenPeriods(sub('vevent'));
    utcMarksByName(sub('vevent'));
    localiseUtcMarks(sub('vevent'));
  } catch (err) {
    warnings.push(`UTC exclusions kept as given: ${err instanceof Error ? err.message : String(err)}`);
  }

  const fallbackZones = new Set();
  const unknownTzids = new Set();
  for (const v of sub('vevent')) {
    for (const name of TZ_PROPS) {
      for (const p of v.getAllProperties(name)) {
        const tzid = p.getParameter('tzid');
        if (typeof tzid === 'string' && tzid !== 'UTC' && !ICAL.TimezoneService.has(tzid) && !isKnownZone(tzid)) unknownTzids.add(tzid);
      }
    }
  }

  const vevents = sub('vevent').map((c) => new ICAL.Event(c));
  const masters = vevents.filter((e) => !e.isRecurrenceException());
  const exceptions = vevents.filter((e) => e.isRecurrenceException());
  const byUid = new Map(masters.map((m) => [m.uid, m]));
  const orphans = [];
  for (const ex of exceptions) {
    const master = byUid.get(ex.uid);
    if (master) master.relateException(ex);
    else orphans.push(ex);
  }

  const events = [];
  const budget = { remaining: MAX_ITERATION_STEPS_PER_FEED, exhausted: false };
  let ceiling = false;
  let seriesTruncated = false;
  const emit = (ev, start, end, rid, hint) => {
    if (hint.fallback) fallbackZones.add(hint.label);
    const raw = toRaw(ev, start, end, rid, hint);
    if (overlaps(raw, startMs, endMs)) events.push(raw);
  };

  for (const master of masters) {
    if (events.length >= MAX_INSTANCES_PER_FEED) { ceiling = true; break; }
    const hint = zoneHintOf(master.component);
    try {
      if (master.isRecurring()) {
        if (budget.exhausted) continue;
        const r = expandSeries(master, hint, startMs, endMs, Math.min(MAX_INSTANCES_PER_SERIES, MAX_INSTANCES_PER_FEED - events.length), budget, warnings);
        for (const raw of r.instances) events.push(raw);
        if (r.instances.length && hint.fallback) fallbackZones.add(hint.label);
        if (r.truncated) seriesTruncated = true;
      } else {
        emit(master, master.startDate, master.endDate, '', hint);
      }
    } catch (err) {
      warnings.push(`skipped event ${master.uid}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const ex of orphans) {
    if (events.length >= MAX_INSTANCES_PER_FEED) { ceiling = true; break; }
    try {
      const hint = zoneHintOf(ex.component);
      emit(ex, ex.startDate, ex.endDate, ex.recurrenceId ? ridOf(ex.recurrenceId, hint) : '', hint);
    } catch (err) {
      warnings.push(`skipped orphan override ${ex.uid}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const head = [];
  const truncations = [];
  if (ceiling) { head.push(`feed reached the ${MAX_INSTANCES_PER_FEED}-instance ceiling`); truncations.push('instance ceiling'); }
  if (budget.exhausted) { head.push(`feed reached the ${MAX_ITERATION_STEPS_PER_FEED}-step expansion budget`); truncations.push('expansion budget'); }
  if (seriesTruncated) { head.push('at least one series hit its own expansion bound — instances are missing'); truncations.push('series bound'); }
  if (fallbackZones.size) head.push(`times without a usable time zone read as Europe/Berlin wall clock (${[...fallbackZones].join(', ')})`);
  if (unknownTzids.size) head.push(`unknown TZID(s): ${[...unknownTzids].join(', ')}`);
  return {
    events,
    warnings: [...head, ...warnings.list()],
    ...(truncations.length ? { partial: { reason: `iCal expansion truncated: ${truncations.join('; ')}` } } : {}),
  };
}

function ridOf(t, hint) {
  return t.isDate ? dateOf(t) : new Date(toMs(t, hint)).toISOString();
}

/**
 * The DTSTART of a series without an RRULE, where ical.js leaves it out: it starts such a series at its first
 * RDATE, though the DTSTART is the first date of every series (RFC 5545 §3.8.5.2). Null when an RDATE names
 * it — ical.js gives it then — or an EXDATE takes it out.
 */
function ownStart(master, hint) {
  const comp = master.component;
  if (comp.hasProperty('rrule')) return null;
  const start = master.startDate;
  const at = toMs(start, hint);
  const names = (name) => comp.getAllProperties(name).some((p) => p.getValues().some((t) => t instanceof ICAL.Time && toMs(t, hint) === at));
  // An EXDATE may name the day alone ("EXDATE;VALUE=DATE:…"): it takes out the date that starts on it.
  const dayOut = () => !start.isDate && comp.getAllProperties('exdate')
    .some((p) => p.getValues().some((t) => t instanceof ICAL.Time && t.isDate && dateOf(t) === dateOf(start)));
  return names('rdate') || names('exdate') || dayOut() ? null : start;
}

function expandSeries(master, hint, startMs, endMs, maxInstances, budget, warnings) {
  const out = [];
  const emitted = new Set();
  const mixed = mixedLength(master, hint);
  const periods = periodLengths(master, hint);
  const durationMs = Math.max(mixed ?? Math.max(0, master.duration.toSeconds() * 1000), ...periods.values());
  const anchor = fastForwardAnchor(master, hint, startMs - durationMs);
  const iter = anchor ? master.iterator(anchor) : master.iterator();
  let first = ownStart(master, hint);
  let iterations = 0;
  let truncated = false;
  let next;
  while ((next = first ?? iter.next())) {
    const own = next === first;
    first = null;
    if (budget.remaining <= 0) { budget.exhausted = true; break; }
    budget.remaining--;
    if (++iterations > MAX_ITERATIONS_PER_SERIES) {
      warnings.push(`series ${master.uid}: stopped after ${MAX_ITERATIONS_PER_SERIES} iterator steps`);
      truncated = true;
      break;
    }
    const slot = toMs(next, hint);
    if (slot > endMs && !own) break; // the ORIGINAL slot is monotonic; overrides are not — nor is a DTSTART after its RDATEs
    if (slot + durationMs < startMs) continue;
    let occ = master.getOccurrenceDetails(next);
    // ical.js relates every recurrence-id sibling of the calendar as an
    // exception without checking the UID; fall back to our own occurrence.
    if (occ.item.uid !== master.uid) {
      const endDate = next.clone();
      endDate.addDuration(master.duration);
      occ = { recurrenceId: next, startDate: next, endDate, item: master };
    }
    const itemHint = occ.item === master ? hint : zoneHintOf(occ.item.component);
    const raw = toRaw(occ.item, occ.startDate, occ.endDate, ridOf(occ.recurrenceId, hint), itemHint);
    // The series' own date ends by its period, or by the length ical.js could not tell.
    const length = occ.item === master && !raw.allDay ? periods.get(slot) ?? mixed : null;
    if (length != null) raw.endMs = raw.startMs + length;
    if (!overlaps(raw, startMs, endMs)) continue;
    if (out.length >= maxInstances) {
      warnings.push(`series ${master.uid}: capped at ${maxInstances} instances`);
      truncated = true;
      break;
    }
    emitted.add(raw.recurrenceId);
    out.push(raw);
  }
  // Overrides whose original slot the loop never reached, moved into the window.
  for (const ex of Object.values(master.exceptions ?? {})) {
    if (ex.uid !== master.uid || !ex.recurrenceId) continue;
    const rid = ridOf(ex.recurrenceId, hint);
    if (emitted.has(rid)) continue;
    const raw = toRaw(ex, ex.startDate, ex.endDate, rid, zoneHintOf(ex.component));
    if (!overlaps(raw, startMs, endMs)) continue;
    if (out.length >= maxInstances) { truncated = true; break; }
    emitted.add(rid);
    out.push(raw);
  }
  return { instances: out, truncated };
}

const FIXED_PERIOD_SECONDS = { SECONDLY: 1, MINUTELY: 60, HOURLY: 3600, DAILY: 86_400, WEEKLY: 604_800 };
const FAST_FORWARD_MARGIN_PERIODS = 2;

/**
 * Start the expansion just before the window instead of at DTSTART, shifting
 * by whole rule periods (wall clock, so the occurrence grid is unchanged).
 * Not for COUNT, RDATE, several RRULEs, MONTHLY/YEARLY.
 */
function fastForwardAnchor(master, hint, notAfter) {
  const comp = master.component;
  if (comp.getAllProperties('rrule').length !== 1 || comp.hasProperty('rdate')) return null;
  const rule = comp.getFirstPropertyValue('rrule');
  if (!(rule instanceof ICAL.Recur) || rule.count) return null;
  const periodSeconds = FIXED_PERIOD_SECONDS[rule.freq];
  if (periodSeconds === undefined) return null;
  const interval = rule.interval > 0 ? rule.interval : 1;
  const stepMs = periodSeconds * interval * 1000;
  const start = master.startDate;
  const target = notAfter - FAST_FORWARD_MARGIN_PERIODS * stepMs;
  let periods = Math.floor((target - toMs(start, hint)) / stepMs);
  for (let attempt = 0; attempt < 4 && periods > 0; attempt++) {
    const anchor = start.clone();
    const n = periods * interval;
    if (rule.freq === 'WEEKLY') anchor.adjust(n * 7, 0, 0, 0);
    else if (rule.freq === 'DAILY') anchor.adjust(n, 0, 0, 0);
    else if (rule.freq === 'HOURLY') anchor.adjust(0, n, 0, 0);
    else if (rule.freq === 'MINUTELY') anchor.adjust(0, 0, n, 0);
    else anchor.adjust(0, 0, 0, n);
    const overshoot = toMs(anchor, hint) - target;
    if (overshoot <= 0) return anchor;
    periods -= Math.max(1, Math.ceil(overshoot / stepMs));
  }
  return null;
}

const HTML_TAG = /<\/?(?:a|p|br|div|span|b|i|u|em|strong|ul|ol|li|h[1-6])\b/gi;
const HTML_ENTITY = /&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i;

/**
 * Does the text hold real markup — a known tag that is closed somewhere, or
 * an entity? What /<\/?(?:a|p|…)\b[^>]*>/ finds, without its cost: that
 * pattern walks to the end of the text from every unclosed "<a " (100 000 of
 * them: a minute). Here the last ">" is looked up once.
 */
export function hasMarkup(text) {
  if (HTML_ENTITY.test(text)) return true;
  const last = text.lastIndexOf('>');
  if (last === -1) return false;
  HTML_TAG.lastIndex = 0;
  const m = HTML_TAG.exec(text);
  return m !== null && m.index + m[0].length <= last;
}

/**
 * Plain text for DESCRIPTION. Google writes HTML there; only real markup
 * switches to HTML mode, so "Anmeldung bei Max <max@verein.de>" survives.
 */
export function descriptionText(raw) {
  const text = String(raw);
  return hasMarkup(text) ? htmlToText(text) : text.trim();
}

/** Google Calendar wraps a description's links in its redirect (google.com/url?q=…): the target, else the href as it is. */
function unwrapRedirect(href) {
  let u;
  try {
    u = new URL(href);
  } catch {
    return href;
  }
  if (!/^(?:www\.)?google\.com$/.test(u.hostname) || u.pathname !== '/url') return href;
  return u.searchParams.get('q') || u.searchParams.get('url') || href;
}

/** The first link of an HTML description — the event's url when the feed gives none. */
function htmlLink(raw) {
  for (const { tag } of tagsOf(String(raw).slice(0, MAX_MARKUP))) {
    const m = /^<a(?![\w:-])[^>]*\bhref\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (m) return safeHttpUrl(unwrapRedirect(m[1].replace(/&amp;/g, '&')));
  }
  return null;
}

function toRaw(ev, start, end, recurrenceId, hint) {
  const comp = ev.component;
  const status = String(comp.getFirstPropertyValue('status') ?? '').toUpperCase() === 'CANCELLED' ? 'cancelled' : 'confirmed';
  const tags = comp.getAllProperties('categories').flatMap((p) => p.getValues()).map((v) => String(v).trim()).filter(Boolean);
  const base = {
    uid: ev.uid,
    recurrenceId,
    title: (ev.summary ?? '').replace(/\s+/g, ' ').trim(),
    // Google Calendar stores DESCRIPTION as HTML (links, <br>); plain text passes untouched.
    description: descriptionText(ev.description ?? ''),
    location: ev.location ?? null,
    url: safeHttpUrl(comp.getFirstPropertyValue('url')) ?? htmlLink(ev.description ?? ''),
    status,
    tags,
  };
  if (start.isDate) {
    return { ...base, allDay: true, startDate: dateOf(start), endDate: end && end.isDate ? dateOf(end) : null };
  }
  return { ...base, allDay: false, startMs: toMs(start, hint), endMs: end ? toMs(end, hint) : null };
}

function overlaps(raw, startMs, endMs) {
  if (raw.allDay) {
    const s = zonedToUtc(ymd(raw.startDate), BERLIN);
    const e = raw.endDate ? zonedToUtc(ymd(raw.endDate), BERLIN) : s + 86_400_000;
    return s < endMs && e > startMs;
  }
  const e = raw.endMs ?? raw.startMs;
  return raw.startMs < endMs && e >= startMs;
}

function ymd(date) {
  const [year, month, day] = date.split('-').map(Number);
  return { year, month, day };
}

/**
 * A feed gets longer than a page: an export that writes a club's whole history answers at once and then takes
 * its time (live 2026-11-30: Artemis Bonn, 1.5 MB in 8 to 19 s — past net.mjs' 20 s from a GitHub runner).
 */
export const FEED_TIMEOUT_MS = 45_000;

/** Adapter entry point. */
export async function fetchEvents(source, ctx) {
  // A subscription feed: fetched the way a calendar client does (see net.mjs).
  const res = await ctx.get(source.url, { accept: 'text/calendar, text/plain;q=0.8, */*;q=0.5', robots: false, timeoutMs: FEED_TIMEOUT_MS });
  const body = res.body.replace(/^\uFEFF/, '');
  if (!/^\s*BEGIN:VCALENDAR/i.test(body)) throw new Error('response is not an iCalendar document (no BEGIN:VCALENDAR)');
  return parseIcal(body, windowMs(ctx.window));
}

/** One request per fetch: a 304 on it means the whole source is unchanged (run.mjs may ask conditionally). */
export const CONDITIONAL = true;
