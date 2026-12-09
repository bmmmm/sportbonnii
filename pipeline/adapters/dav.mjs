// DAV Bonn publishes a complete, server-rendered overview instead of a feed.
// Import the selected activity cards, linking each to its original details.
// The overview gives dates only: one-day entries explicitly have an unknown
// time; multi-day tours use an exclusive date end. Never invent an hour.
import { htmlToText, decodeEntities, tagsOf } from '../text.mjs';
import { addDays } from '../tz.mjs';

export const CONDITIONAL = true;
export const MAX_EVENTS = 500;

function dateValue(text) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso ? iso : null;
}

// The overview is read tag by tag (text.mjs): a pattern that spans the page walks it once per opening tag, and the
// one that cut the cards out took minutes on 80 KB of unclosed ones.
const CLASS = /\sclass=["']([^"']*)["']/i;
const HREF = /\shref=["']([^"']+)["']/i;
const classOf = (tag) => CLASS.exec(tag)?.[1] ?? '';

/** The overview's cards: [{ id, html }], each from its opening tag up to the next card's. */
function cardsOf(html) {
  const cards = [];
  for (const { tag, end } of tagsOf(html)) {
    if (!/^<div\b/i.test(tag)) continue;
    const names = classOf(tag).split(/\s+/);
    const ids = names.flatMap((name) => /^activity-(\d+)$/.exec(name)?.[1] ?? []);
    if (!names.includes('isotope-item') || !ids.length) continue;
    if (cards.length) cards.at(-1).to = end - tag.length;
    cards.push({ id: ids.at(-1), from: end, to: html.length });
  }
  return cards.map(({ id, from, to }) => ({ id, html: html.slice(from, to) }));
}

/** The inner markup of the first element `name` whose opening tag passes `wanted`, up to its closing tag. */
function innerOf(html, name, wanted = () => true) {
  const opener = new RegExp(`^<${name}\\b`, 'i');
  for (const { tag, end } of tagsOf(html)) {
    if (!opener.test(tag) || !wanted(tag)) continue;
    const closer = new RegExp(`</${name}>`, 'gi');
    closer.lastIndex = end;
    const close = closer.exec(html);
    return close ? html.slice(end, close.index) : '';
  }
  return '';
}

/** A card's dates: one, or two around a dash. Two dates are short — a longer text is none, and is not split. */
const MAX_DATES = 100;

export function parseOverview(html, baseUrl, activities) {
  if (!/\bisotope-container\b/.test(html)) throw new Error('DAV calendar layout changed: event container missing');
  const cards = cardsOf(html);
  const events = [];
  const warnings = [];
  let broken = false;
  for (const { id, html: card } of cards) {
    if (!activities.includes(id)) continue;
    if (events.length >= MAX_EVENTS) { broken = true; warnings.push(`DAV overview capped at ${MAX_EVENTS} events`); break; }
    const title = htmlToText(innerOf(card, 'h4')).trim();
    const dated = htmlToText(innerOf(card, 'p', (tag) => classOf(tag) === 'no-m')).trim();
    const dates = dated.length > MAX_DATES ? [] : dated.split(/\s+[–-]\s+/);
    const start = dateValue(dates[0] ?? '');
    const last = dates.length === 2 ? dateValue(dates[1]) : start;
    let href;
    for (const { tag } of tagsOf(card)) {
      if (!/^<a\b/i.test(tag) || classOf(tag) !== 'overlay-link') continue;
      href = HREF.exec(tag)?.[1];
      if (href) break;
    }
    let url;
    try { url = new URL(decodeEntities(href ?? ''), baseUrl); } catch { /* rejected below */ }
    if (!title || !start || !last || last < start || dates.length > 2 || !href || !url || url.origin !== new URL(baseUrl).origin || !url.pathname.startsWith('/termine/')) {
      broken = true;
      warnings.push('DAV overview: skipped an invalid activity card');
      continue;
    }
    events.push({ uid: url.pathname, title, allDay: true, startDate: start, endDate: addDays(last, 1),
      ...(last === start ? { timeUnknown: true } : {}), url: url.href, tags: [], location: null, description: null, status: 'confirmed' });
  }
  if (!cards.length && !/Keine Termine in der ausgewählten Kategorie/.test(html)) throw new Error('DAV calendar layout changed: activity cards missing');
  return { events, warnings, ...(broken ? { partial: { reason: 'DAV overview contains invalid or truncated cards' } } : {}) };
}

export async function fetchEvents(source, { get }) {
  const response = await get(source.url, { robots: false });
  return parseOverview(response.body, response.url, source.params?.activities ?? ['10', '11']);
}
