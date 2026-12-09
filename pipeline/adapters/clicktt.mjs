// click-TT adapter: a table-tennis club's matches from its federation's
// portal (nuLiga), where the schedules are made — mytischtennis.de only
// shows them again, and refuses automated readers (HTTP 429 behind a
// verification page: GitHub's runners from 2026-11-04, a second address
// within a day).
//
// The source URL is the club's page of matches,
//   https://<federation>.click-tt.de/cgi-bin/WebObjects/nuLigaTTDE.woa/wa/clubMeetings?club=<id>
// (<id> is the portal's own number, as in the club search's links — not the
// federation's club number). Its search form, sent as a GET with the fetch
// window as "von"/"bis", answers with every team's matches in one table:
//
//   Tag | Datum | Zeit | Ort | Liga | Heimmannschaft | Gastmannschaft | Spiele | …
//
// The columns are found by their headings: a cup match in the range adds one
// ("Nr.") before the league.
// A row without a date belongs to the day above it. "19:30 v" is a moved
// match; the cell's title says from when. "Ort" is the number of the home
// club's venue, "(1)", with a link to that club. For the source's own club
// those numbers are read from its page (clubInfoDisplay, "Spiellokal 1 …"):
// one more request, and only when a home match is in the window. An away
// match carries no place — reading every opponent's page for it would be a
// request per club and run.
//
// robots.txt of the portal (2026-11-30) disallows the portrait pages
// (playerPortrait, teamPortrait, groupPortrait, clubPortrait) and the match
// reports; clubMeetings and clubInfoDisplay are open. Nothing here reads a
// person's name.
import { elementsOf, singleLineText, decodeEntities, stripTags, createWarningSink } from '../text.mjs';
import { zonedToUtc, addDays } from '../tz.mjs';

/** A league match of four to six singles and doubles: the portal names no end. */
export const MATCH_MS = 3 * 3_600_000;

const german = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** The club id of a clubMeetings / clubInfoDisplay address, or null. */
export function clubIdOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const id = u.searchParams.get('club') ?? '';
  return /^\d{1,9}$/.test(id) ? id : null;
}

/** The source URL with the search form filled in: every team, the window as "von"/"bis" (`to` exclusive). */
export function requestUrl(sourceUrl, window) {
  const u = new URL(sourceUrl);
  u.searchParams.set('searchType', '1');
  u.searchParams.set('searchTimeRangeFrom', german(window.from));
  u.searchParams.set('searchTimeRangeTo', german(addDays(window.to, -1)));
  u.searchParams.set('selectedTeamId', 'WONoSelectionString');
  u.searchParams.set('searchMeetings', 'Suchen');
  return u.toString();
}

/** The club's own page on the same portal. */
export function clubPageUrl(sourceUrl) {
  const u = new URL(sourceUrl);
  u.pathname = u.pathname.replace(/[^/]*$/, 'clubInfoDisplay');
  u.search = `?club=${clubIdOf(sourceUrl)}`;
  return u.toString();
}

const attr = (tag, name) => {
  const at = tag.indexOf(`${name}="`);
  if (at === -1) return null;
  const end = tag.indexOf('"', at + name.length + 2);
  return end === -1 ? null : decodeEntities(tag.slice(at + name.length + 2, end));
};

/** The one table of matches on the page, or null. */
function resultTable(html) {
  const at = html.indexOf('<table class="result-set"');
  if (at === -1) return null;
  const end = html.indexOf('</table>', at);
  return end === -1 ? null : html.slice(at, end);
}

/** The longest page title an error message quotes. */
export const MAX_TITLE = 80;

// What changes with every request in a title: a request or ray id, a timestamp, a session token. Each is a run of
// one character class, so the title is read once per pattern.
const VOLATILE = [/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, /[0-9a-f]{16,}/gi, /\d{6,}/g];

/**
 * What a page that is not the portal's says about itself, for the error: its title — one line, at most MAX_TITLE
 * characters. (A verification page, a maintenance notice and an empty answer read alike otherwise.) The message
 * goes into status.json, which moves only when the source does: nothing in it may differ between two answers of
 * one outage — so no length of the page, and in the title "…" for a UUID, a hex token of 16+ characters and a run
 * of 6+ digits.
 */
function pageNote(html) {
  let title = singleLineText(elementsOf(html, 'title')[0]?.body ?? '');
  for (const token of VOLATILE) title = title.replace(token, '…');
  return title ? `title "${[...title].slice(0, MAX_TITLE).join('')}"` : 'no title';
}

/**
 * Parse a clubMeetings page: raw events without places, each with `home` (the home club's id on the portal, or
 * null) and `venue` (the number of that club's venue, or null) for fetchEvents to resolve.
 */
export function parseMeetings(html, pageUrl = null) {
  const warnings = createWarningSink();
  const table = resultTable(html);
  if (table === null) {
    if (!html.includes('name="searchTimeRangeFrom"')) throw new Error(`invalid click-TT page: neither a table of matches nor the search form (${pageNote(html)})`);
    return { events: [], warnings: warnings.list() };
  }
  const events = [];
  const rows = elementsOf(table, 'tr');
  const headings = elementsOf(rows[0]?.body ?? '', 'th').map((c) => singleLineText(c.body));
  const col = Object.fromEntries(['Datum', 'Zeit', 'Ort', 'Liga', 'Heimmannschaft', 'Gastmannschaft'].map((name) => [name, headings.indexOf(name)]));
  const missing = ['Datum', 'Zeit', 'Heimmannschaft', 'Gastmannschaft'].filter((name) => col[name] === -1);
  if (missing.length) throw new Error(`invalid click-TT page: the table of matches has no column ${missing.join(', ')}`);
  let day = null;
  for (const row of rows.slice(1)) {
    const cells = elementsOf(row.body, 'td');
    if (cells.length <= Math.max(...Object.values(col))) continue; // the rows under the table: paging, a legend
    const text = cells.map((c) => singleLineText(c.body));
    const cell = (name) => (col[name] === -1 ? '' : text[col[name]]);
    const d = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(cell('Datum'));
    if (d) day = { year: +d[3], month: +d[2], day: +d[1] };
    const [league, home, guest] = [cell('Liga'), cell('Heimmannschaft'), cell('Gastmannschaft')];
    if (!home || !guest) continue;
    if (!day) { warnings.push(`skipped "${home} vs ${guest}": no date above it`); continue; }
    const iso = `${String(day.year).padStart(4, '0')}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
    if (new Date(Date.UTC(day.year, day.month - 1, day.day)).toISOString().slice(0, 10) !== iso) { warnings.push(`skipped "${home} vs ${guest}": unreadable date ${cell('Datum')}`); continue; }
    const title = league ? `${home} vs ${guest} (${league})` : `${home} vs ${guest}`;
    const link = col.Ort === -1 ? null : /club=(\d{1,9})/.exec(cells[col.Ort].body.slice(0, 2000));
    const number = /\((\d{1,2})\)/.exec(cell('Ort'));
    const moved = attr(cells[col.Zeit].tag, 'title');
    const common = { recurrenceId: '', title, description: moved ? singleLineText(moved) : null, location: null, url: pageUrl, status: 'confirmed', tags: [],
      home: link ? link[1] : null, venue: number ? +number[1] : null };
    const t = /^(\d{2}):(\d{2})/.exec(cell('Zeit'));
    if (!t || +t[1] > 23 || +t[2] > 59) {
      // A match without its time yet is no match all day long: the page says the hour is open.
      events.push({ ...common, uid: `${iso}|${title}`, allDay: true, startDate: iso, endDate: null, timeUnknown: true });
      continue;
    }
    const startMs = zonedToUtc({ ...day, hour: +t[1], minute: +t[2] });
    events.push({ ...common, uid: `${iso}T${t[1]}:${t[2]}|${title}`, allDay: false, startMs, endMs: startMs + MATCH_MS });
  }
  return { events, warnings: warnings.list() };
}

/** The venues a club page names: Map(number → "Name, Straße, PLZ Ort"). */
export function parseVenues(html) {
  const venues = new Map();
  const mark = '<h2>Spiellokal ';
  for (let at = html.indexOf(mark); at !== -1; at = html.indexOf(mark, at + mark.length)) {
    const headEnd = html.indexOf('</h2>', at);
    if (headEnd === -1) break;
    const number = /^\d{1,2}$/.exec(html.slice(at + mark.length, headEnd).trim());
    const end = html.indexOf('</p>', headEnd);
    if (!number || end === -1 || end - headEnd > 2000) continue;
    const lines = decodeEntities(stripTags(html.slice(headEnd + 5, end).replace(/<br\s*\/?>/gi, '\n'), ' '))
      .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter((l) => l && l !== 'Routenplaner' && !/^(https?:\/\/|www\.)\S+$/i.test(l)); // a bare web address is no part of a place
    if (lines.length) venues.set(+number[0], lines.join(', '));
  }
  return venues;
}

/** Adapter entry point: the matches, then — for the home ones — the club's venues. */
export async function fetchEvents(source, ctx) {
  const club = clubIdOf(source.url);
  if (club === null) throw new Error('a clicktt source needs the club\'s page of matches: …/clubMeetings?club=<id>');
  const link = `${new URL(source.url).origin}${new URL(source.url).pathname}?club=${club}`;
  const res = await ctx.get(requestUrl(source.url, ctx.window), { accept: 'text/html', robots: false });
  const { events, warnings } = parseMeetings(res.body, link);
  if (events.some((e) => e.home === club && e.venue !== null)) {
    let venues = new Map();
    try {
      venues = parseVenues((await ctx.get(clubPageUrl(source.url), { accept: 'text/html', robots: false })).body);
      if (!venues.size) warnings.push('the club page names no venue — home matches carry no place');
    } catch (e) {
      warnings.push(`the club page could not be read (${e.message}) — home matches carry no place`);
    }
    for (const e of events) if (e.home === club && venues.has(e.venue)) e.location = venues.get(e.venue);
  }
  return { events: events.map(({ home, venue, ...event }) => event), warnings };
}

/** Two requests per fetch: a 304 on the first would not stand for the source. */
export const CONDITIONAL = false;
