// HTML → plain text for event fields, ported verbatim from scalendarii
// (src/ingest/adapters/text.ts). Platform adapters receive HTML in titles
// and descriptions (WordPress encodes entities even in titles); events.json
// stores plain text only, so the page can show it with textContent and the
// ICS writer can emit it verbatim.
//
// Contract (every adapter): one-line fields (title) go through
// singleLineText, multi-line descriptions through htmlToText.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bdquo: '„',
  laquo: '«', raquo: '»', auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  euro: '€', copy: '©', trade: '™', reg: '®',
};

// A character's number: not past Unicode's end and not half a pair (a lone surrogate is no text; written to a
// feed it would come out as U+FFFD).
const isCharacter = (cp) => Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);

// A character beyond U+FFFF written as its two halves ("&#55356;&#57283;", a CMS that counts in UTF-16): the high
// half (U+D800–DBFF) directly before the low one (U+DC00–DFFF), each as a hex or a decimal number.
const HIGH = '(x0*d[89ab][0-9a-f]{2}|0*(?:5529[6-9]|55[3-9]\\d\\d|56[0-2]\\d\\d|563[01]\\d))';
const LOW = '(x0*d[c-f][0-9a-f]{2}|0*(?:5632\\d|563[3-9]\\d|56[4-9]\\d\\d|57[0-2]\\d\\d|573[0-3]\\d|5734[0-3]))';
const HALVES = new RegExp(`&#${HIGH};&#${LOW};`, 'gi');
const unit = (n) => (/^x/i.test(n) ? Number.parseInt(n.slice(1), 16) : Number.parseInt(n, 10));

/** Decode numeric (&#8211; / &#x2013;) and common named HTML entities. */
export function decodeEntities(s) {
  return s.replace(HALVES, (_, high, low) => String.fromCharCode(unit(high), unit(low))).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const cp = Number.parseInt(body.slice(2), 16);
      return isCharacter(cp) ? String.fromCodePoint(cp) : match;
    }
    if (body.startsWith('#')) {
      const cp = Number.parseInt(body.slice(1), 10);
      return isCharacter(cp) ? String.fromCodePoint(cp) : match;
    }
    return Object.hasOwn(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : match;
  });
}

/**
 * Accept only http(s) URLs — upstream url values are rendered as hrefs, so
 * javascript:/data:/file: schemes are rejected at ingest. Scheme-less bare
 * domains get https:// prefixed; with a base, relative paths resolve against it.
 */
export function safeHttpUrl(value, base) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  const parse = (input) => {
    try {
      return base ? new URL(input, base) : new URL(input);
    } catch {
      return null;
    }
  };
  let u = parse(s);
  if (!u && !/^[a-z][a-z0-9+.-]*:/i.test(s)) u = parse(`https://${s}`);
  if (!u) return null;
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
}

// Everything below reads foreign markup in linear time. A pattern like <[^>]+> or <tag[^>]*>…</tag> is
// quadratic on a field of "<" without ">" (200 KB: 51 s) — one feed could stall the whole build.

/** A field longer than this is no title and no description: the rest is dropped before it is read. */
export const MAX_MARKUP = 20_000;

/** Every `<…>` replaced by `fill` (as /<[^>]+>/g does); a "<" that no ">" follows is text. */
export function stripTags(s, fill = '') {
  let out = '';
  let at = 0;
  for (;;) {
    const open = s.indexOf('<', at);
    if (open === -1) break;
    const close = s.indexOf('>', open + 1);
    if (close === -1) break;
    out += close === open + 1 ? s.slice(at, close + 1) : s.slice(at, open) + fill;
    at = close + 1;
  }
  return out + s.slice(at);
}

/** The tags of `html` as texts ("<a href=…>"), each from its nearest "<"; one longer than `max` is skipped. */
export function* tagsOf(html, max = 4000) {
  let at = 0;
  for (;;) {
    const first = html.indexOf('<', at);
    if (first === -1) return;
    const close = html.indexOf('>', first + 1);
    if (close === -1) return;
    const open = html.lastIndexOf('<', close);
    if (close - open <= max) yield { tag: html.slice(open, close + 1), end: close + 1 };
    at = close + 1;
  }
}

/**
 * The elements `<name …>…</name>` of `html` in document order: [{ tag, body }] (the opening tag's text, the
 * inner text). An element without its closing tag ends the search — no later one can have one either.
 */
export function elementsOf(html, name) {
  const opener = new RegExp(`<${name}(?![\\w:-])`, 'gi');
  const closer = new RegExp(`</${name}\\s*>`, 'gi');
  const out = [];
  for (let m = opener.exec(html); m; m = opener.exec(html)) {
    const tagEnd = html.indexOf('>', m.index);
    if (tagEnd === -1) break;
    closer.lastIndex = tagEnd + 1;
    const c = closer.exec(html);
    if (!c) break;
    out.push({ tag: html.slice(m.index, tagEnd + 1), body: html.slice(tagEnd + 1, c.index) });
    opener.lastIndex = c.index + c[0].length;
  }
  return out;
}

/** `html` without its <name>…</name> elements (script, style). */
function dropElements(html, name) {
  const opener = new RegExp(`<${name}(?![\\w:-])`, 'gi');
  const closer = new RegExp(`</${name}\\s*>`, 'gi');
  let out = '';
  let at = 0;
  for (let m = opener.exec(html); m; m = opener.exec(html)) {
    const tagEnd = html.indexOf('>', m.index);
    if (tagEnd === -1) break;
    closer.lastIndex = tagEnd + 1;
    const c = closer.exec(html);
    if (!c) break;
    out += `${html.slice(at, m.index)} `;
    at = opener.lastIndex = c.index + c[0].length;
  }
  return out + html.slice(at);
}

/**
 * Strip tags, decode entities, normalize whitespace — block-level elements
 * become newlines so paragraph structure survives as readable plain text.
 */
export function htmlToText(html) {
  const withBreaks = stripTags(dropElements(dropElements(html.slice(0, MAX_MARKUP), 'script'), 'style')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|blockquote)>/gi, '\n')
    .replace(/<li(?:\s[^<>]*)?>/gi, '- '));
  return decodeEntities(withBreaks)
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * One-line text fields: strip tags, decode entities, collapse all whitespace
 * to single spaces. Tags are stripped BEFORE decoding so an encoded literal
 * like "&lt;3" survives as "<3" instead of being eaten as markup.
 */
export function singleLineText(raw) {
  return decodeEntities(stripTags(raw.slice(0, MAX_MARKUP), ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Bounded warning collector: a hostile feed with 100k broken items must not
 * drown the run log. Keeps the first (most diagnostic) warnings and counts
 * the rest.
 */
export function createWarningSink(cap = 50) {
  const warnings = [];
  let suppressed = 0;
  return {
    push(w) {
      if (warnings.length < cap) warnings.push(w);
      else suppressed++;
    },
    list() {
      return suppressed > 0 ? [...warnings, `…${suppressed} further warning(s) suppressed`] : [...warnings];
    },
  };
}
