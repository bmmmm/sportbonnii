// Source detection, ported from scalendarii (src/ingest/detect.ts,
// detectSource): any URL of a club — homepage, .ics link, JSON endpoint — to
// the richest machine-readable endpoint behind it; a webcal:// address is
// read as the https:// one it stands for. Ladder, first match wins:
//
//   1. the body is iCalendar                  → ical at the given URL
//   2. JSON: a Gancio event array             → gancio
//            The Events Calendar response     → tec
//   3. XML <rss>/<feed>                       → rss
//   4. HTML: origin/feed/json is Gancio       → gancio there
//            WordPress marker + TEC REST API  → tec there
//            a linked iCal export (on WordPress only one on another host — TEC's own export is the
//            current list page only)          → ical there
//            schema.org Event JSON-LD         → jsonld at the given URL
//            <link rel=alternate rss>         → rss there
//
// Zero dependencies (net.mjs and text helpers only): the intake bot runs it
// without `pnpm install`. The URL the user gave is fetched like a browser
// would; the probes behind it honour robots.txt.
//
// CLI: node pipeline/detect.mjs <url>   → prints a registry source entry
import { fileURLToPath } from 'node:url';
import { createNet } from './net.mjs';
import { decodeEntities, tagsOf } from './text.mjs';
import { EVENT_SUBTYPES, ldJsonBlocks } from './adapters/jsonld.mjs';

const MAX_NOTE = 600;
const SUBTYPES = [...EVENT_SUBTYPES].join('|');
// A list of types is short: with no end to it, the pattern walks back over every quote of the rest of the block,
// from every list a hostile block opens.
const EVENT_TYPE_RE = new RegExp(`"@type"\\s*:\\s*(?:"[^"]*Event"|"(?:${SUBTYPES})"|\\[[^\\]]{0,400}"(?:[^"]{0,100}Event|${SUBTYPES})")`);

const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
const tryJson = (s) => { try { return JSON.parse(s); } catch { return undefined; } };

function isGancioPath(url) {
  try {
    const p = new URL(url).pathname.replace(/\/+$/, '');
    return p === '/feed/json' || p === '/api/events';
  } catch {
    return false;
  }
}

function isGancio(json, url) {
  if (!Array.isArray(json)) return false;
  if (json.length === 0) return isGancioPath(url);
  const o = json[0];
  return !!o && typeof o === 'object' && 'start_datetime' in o && ('slug' in o || 'ap_id' in o || 'place' in o);
}

function isTec(json) {
  return !!json && typeof json === 'object' && !Array.isArray(json) && Array.isArray(json.events) && typeof json.rest_url === 'string' && json.rest_url.includes('tribe/events');
}

function xmlRoot(text) {
  const m = /^<([a-zA-Z][\w:-]*)/.exec(text.replace(/^<\?xml[^>]*\?>\s*/i, '').replace(/^(?:<!--[\s\S]*?-->\s*)+/, ''));
  return m ? m[1].toLowerCase() : null;
}

const looksLikeHtml = (t) => /^<!doctype\s+html/i.test(t) || /<html[\s>]/i.test(t) || /<body[\s>]/i.test(t);
// The page comes from anyone (the intake bot reads what an issue names): its tags are read one by one
// (text.mjs tagsOf, linear), never with a pattern spanning the page — <meta[^>]+… is quadratic on unclosed tags.
const metaTags = (html) => [...tagsOf(html)].map(({ tag }) => tag).filter((tag) => /^<meta(?![\w:-])/i.test(tag));
const hasWordpress = (html) => /wp-content|wp-json/i.test(html)
  || metaTags(html).some((tag) => /\bname=["']generator["']/i.test(tag) && /\bcontent=["'][^"']*WordPress/i.test(tag));

function links(html) {
  const out = [];
  for (const { tag } of tagsOf(html)) {
    if (!/^<(?:a|link)(?![\w:-])/i.test(tag)) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!href) continue;
    out.push({ href: decodeEntities(href[1]), type: /\btype\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1], rel: /\brel\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] });
  }
  return out;
}

/** webcal:// (what a calendar app shows for a subscription) is https underneath. */
export const webcalToHttps = (url) => String(url).replace(/^webcals?:\/\//i, 'https://');

function resolve(href, base) {
  try {
    const u = new URL(href, base);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function icalLinks(list, base) {
  const out = [];
  for (const l of list) {
    const path = l.href.split('?')[0];
    const isIcal = /\.ics$/i.test(path) || /^webcals?:\/\//i.test(l.href) || /text\/calendar/i.test(l.type ?? '')
      || (l.href.includes('?export') && /dav|calendar/i.test(l.href))
      || /calendar\.google\.com\/calendar\/ical\//i.test(l.href);
    if (!isIcal) continue;
    const r = resolve(webcalToHttps(l.href), base);
    if (r && !out.includes(r)) out.push(r);
  }
  return out;
}

/** A Google Calendar embed (iframe src=…/calendar/embed?src=<id>) → its public ICS URL. */
function googleEmbed(html) {
  const m = /calendar\.google\.com\/calendar\/(?:u\/\d+\/)?embed\?[^"'>]{0,2000}?\bsrc=([^&"'>]{1,500})/i.exec(html);
  if (!m) return null;
  let id;
  try {
    id = decodeURIComponent(decodeEntities(m[1]));
  } catch {
    return null; // a broken escape (%E0%A4%A) names no calendar
  }
  return `https://calendar.google.com/calendar/ical/${encodeURIComponent(id)}/public/basic.ics`;
}

function hasJsonLdEvent(html) {
  for (const block of ldJsonBlocks(html)) {
    if (EVENT_TYPE_RE.test(block) || block.includes('schema.org/Event')) return true;
  }
  return false;
}

const unsupported = (url) => `could not find a supported calendar at ${url} — supported: iCal (.ics/webcal, Google Calendar embeds), Gancio, WordPress The Events Calendar, schema.org Event JSON-LD, RSS`;

/**
 * Detect the richest source behind `url`. opts.net: a createNet() client
 * (default: a fresh one). → { ok: true, type, url, note } | { ok: false, diagnosis }
 */
export async function detectSource(url, opts = {}) {
  url = webcalToHttps(url);
  const net = opts.net ?? createNet();
  // The given URL is fetched like a browser asks for a page: Gancio answers a
  // homepage request that prefers text/calendar with its ICS export.
  const PAGE = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8';
  const API = 'application/json, application/xml;q=0.9, */*;q=0.5';
  const get = (u, robots, accept = API) => net.get(u, { accept, robots });
  let first;
  let pageUrl = url;
  try {
    first = await get(url, false, PAGE);
    // A meta refresh (www.bthv.de → /blog) is followed once.
    const refresh = first.body.length < 4096
      ? metaTags(first.body).map((tag) => /\bhttp-equiv=["']?refresh["']?[^>]+content=["'][^"']*url=([^"'>\s]+)/i.exec(tag)).find(Boolean) : null;
    const target = refresh ? resolve(decodeEntities(refresh[1]), first.url) : null;
    if (target && target !== first.url) {
      first = await get(target, false, PAGE);
      pageUrl = target;
    }
  } catch (e) {
    return { ok: false, diagnosis: `could not fetch ${url}: ${e.message}` };
  }
  let result;
  try {
    result = await ladder(pageUrl, first, get);
  } catch (e) {
    // Whatever a foreign page does to the reading of it: an answer, never a rejection (the intake bot must reply).
    return { ok: false, diagnosis: `could not read ${pageUrl}: ${e.message}` };
  }
  return result.ok && result.note.length > MAX_NOTE ? { ...result, note: `${result.note.slice(0, MAX_NOTE - 1)}…` } : result;
}

async function ladder(url, first, get) {
  const body = first.body;
  const trimmed = stripBom(body).trim();
  const base = first.url;
  if (trimmed.startsWith('BEGIN:VCALENDAR')) return { ok: true, type: 'ical', url, note: 'the URL serves an iCalendar document' };
  const json = tryJson(trimmed);
  if (json !== undefined) {
    if (isGancio(json, url)) return { ok: true, type: 'gancio', url, note: 'JSON array shaped like a Gancio event export' };
    if (isTec(json)) return { ok: true, type: 'tec', url, note: 'The Events Calendar REST response' };
    return { ok: false, diagnosis: `${url} returned JSON, but neither a Gancio event array nor a The Events Calendar response` };
  }
  const root = xmlRoot(trimmed);
  if (root === 'rss' || root === 'feed') return { ok: true, type: 'rss', url, note: `the URL serves an XML <${root}> feed — events come from the item pages' JSON-LD` };
  if (!looksLikeHtml(trimmed)) return { ok: false, diagnosis: unsupported(url) };

  const origin = new URL(base).origin;
  const probe = async (path, test) => {
    const u = new URL(path, origin).toString(); // an absolute path ignores origin
    try {
      const r = await get(u, true);
      const j = tryJson(stripBom(r.body).trim());
      return j !== undefined && test(j, u) ? u : null;
    } catch {
      return null;
    }
  };
  const gancio = await probe('/feed/json', isGancio);
  if (gancio) return { ok: true, type: 'gancio', url: new URL('/api/events', origin).toString(), note: `Gancio instance (found ${gancio})` };
  const wordpress = hasWordpress(body);
  const list = links(body);
  if (wordpress) {
    // WordPress in a subdirectory announces its REST root: <link rel="https://api.w.org/" href="…/wp-json/">.
    const apiRoot = list.find((l) => l.rel === 'https://api.w.org/')?.href;
    const root = (apiRoot && resolve(apiRoot, base)) || new URL('/wp-json/', origin).toString();
    const tec = await probe(new URL('tribe/events/v1/events', root.endsWith('/') ? root : `${root}/`).toString(), (j) => isTec(j));
    if (tec) return { ok: true, type: 'tec', url: tec, note: 'WordPress site with The Events Calendar — its REST API is richer than any export' };
  }
  const google = googleEmbed(body);
  // On WordPress, the site's own .ics links are TEC's export of the current list page only; a Google embed
  // and a calendar linked on another host are not.
  const bareHost = (u) => new URL(u).hostname.toLowerCase().replace(/^www\./, '');
  const linked = icalLinks(list, base).filter((u) => !wordpress || bareHost(u) !== bareHost(base));
  const icals = [...(google ? [google] : []), ...linked].filter((v, i, a) => a.indexOf(v) === i);
  if (icals.length) {
    const others = icals.slice(1, 4).filter((u) => u.length <= 160);
    return {
      ok: true, type: 'ical', url: icals[0],
      note: google && icals[0] === google ? 'the page embeds a public Google Calendar'
        : others.length ? `the page links ${icals.length} iCal exports — took the first; if it is a single-event export, use one of: ${others.join(', ')}`
          : 'the page links an iCal export',
    };
  }
  if (hasJsonLdEvent(body)) return { ok: true, type: 'jsonld', url, note: 'the page embeds schema.org Event JSON-LD' };
  const rss = list.find((l) => /alternate/i.test(l.rel ?? '') && /rss\+xml|atom\+xml/i.test(l.type ?? ''));
  const rssUrl = rss ? resolve(rss.href, base) : null;
  if (rssUrl) return { ok: true, type: 'rss', url: rssUrl, note: 'only an RSS feed found — events come from item pages that carry JSON-LD (often none)' };
  return { ok: false, diagnosis: unsupported(url) };
}

const SOURCE_IDS = { ical: 'kalender', tec: 'termine', gancio: 'termine', jsonld: 'termine', rss: 'feed' };

/** The registry source entry for a detection result. */
export function sourceSnippet(result) {
  return { id: SOURCE_IDS[result.type], type: result.type, url: result.url };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const url = process.argv[2];
  if (!url) {
    console.error('usage: pnpm run detect <url>');
    process.exitCode = 2;
  } else {
    const r = await detectSource(url);
    if (r.ok) {
      console.error(`${r.type}: ${r.note}`);
      console.log(JSON.stringify(sourceSnippet(r), null, 2));
    } else {
      console.error(r.diagnosis);
      process.exitCode = 1;
    }
  }
}
