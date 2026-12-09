// Browser gate (local and CI): the shipped page in
// headless Chrome on the committed snapshot test/fixtures/site-data/, with
// the clock frozen at 2026-10-14 14:00 Berlin and the browser in
// America/New_York — the page must still show Bonn dates and times.
//
// Checks: before the data is in, the footer already waits below the fold;
// rows per sport chip (with every other filter lifted, and at least five
// sports that list dates) and per kind chip equal what state.js computes
// in Node, with the kind badges; "Alle Sportarten", "Alle Arten" and "Filter
// zurücksetzen" hand the focus on; the page opens on the next seven days' home games and
// "Auswärts" shows the away games; the visitor's filter choices come back on a
// bare address, a link decides alone, a club link and a tampered value leave
// them be; a club the filters empty offers its whole calendar — in the table,
// in the calendar's month and on the map —, a club link opens it unfiltered;
// a title opens its detail in place (the table and the count stay as they
// are) with a one-event .ics, a place at a club venue opens the map there; a
// day's further rows keep their date for screen readers, a time in words is
// marked; „Nächster Monat“ lists the next month's dates; the hash restores
// a view after a reload; the
// weekly training after the DST end lands on Tuesday 19:00; the calendar
// keeps the keyboard focus (month steps, the window's edge, "Heute", the
// month list, the arrow keys); 390 px shows
// cards, the agenda and the subscribe panel within the screen; 820 px shows
// cards, 1000 and 1100 px the table with at least 200 px for its titles, none
// of them wider than the page; „Auch in Bonn“ stands above the list from the
// first paint on, at 320 px too, its entries sharing the row's width above 640 px; an <img onerror> title stays text; the .ics download
// carries exactly the shown dates; the stale banner appears after 48 h; the
// club directory, the footer's „Quellen“ lands on its sources; the tabs open
// on Enter, so the arrow keys pass the Karte without a tile; the map: no tile
// before its tab opens, a marker per venue
// with the dates state.js and map.js compute, zoom and drag, the venue name
// as the only live text; with more dates than one page (written into the
// scratch copy), "Weitere … anzeigen" appends the next ones where it stood,
// in the table and the cards, and two venues on one spot fan out; no console error,
// CSP violation, exception or request beyond the dev server (OSM tiles are
// answered inside the browser with a 1×1 PNG, so the gate stays offline).
//
// Nothing waits for time to pass: a load is awaited by its own document being
// ready (never the one before it), a click by two animation frames, a moving
// target by its rest. A wait that runs out is a failure, and a browser that
// went away ends every pending call (cdp.mjs).
//
// Needs Chrome and Node ≥ 22, outside a command sandbox (loopback server).
// Usage: node scripts/browser-gate/run.mjs [--keep]    CHROME=<path> overrides the binary
// (else the macOS app, a Chrome/Chromium on PATH, or the headless shell T3 Code installs).
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, cp, mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTarget } from './cdp.mjs';
import { applyFilters, defaultState, alsoInBonn, subscription, parseHash } from '../../site/state.js';
import { mapPlaces, eventVenue, TILE_URL } from '../../site/map.js';
import { PAGE } from '../../site/table.js';
import { KIND_IDS } from '../../site/kinds.js';
import { eventDays } from '../../site/dates.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const KEEP = process.argv.includes('--keep');
const NOW = Date.parse('2026-10-14T12:00:00Z'); // 14:00 in Bonn
const TODAY = '2026-10-14';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** `promise`, or an error once it has not settled within `ms`. */
const within = (promise, ms, what) => new Promise((done, bad) => {
  const timer = setTimeout(() => bad(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
  promise.then(done, bad).finally(() => clearTimeout(timer));
});
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const failures = [];
const fail = (msg) => { failures.push(msg); console.log('FAIL', msg); };
const ok = (msg) => console.log('ok  ', msg);
const check = (cond, good, bad) => (cond ? ok(good) : fail(bad));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function waitHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await sleep(100);
  }
  throw new Error(`not reachable within ${ms} ms: ${url}`);
}

/** CHROME=<path>, else the first usable browser: the macOS app, a binary on PATH, the newest headless shell under ~/.t3/tools. */
async function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const ls = (dir) => readdir(dir).catch(() => []);
  const newestFirst = (names) => names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome-headless-shell'];
  const candidates = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ...(process.env.PATH ?? '').split(delimiter).flatMap((d) => names.map((n) => join(d, n)))];
  const shells = join(homedir(), '.t3/tools/chrome-headless-shell');
  for (const platform of await ls(shells)) for (const version of newestFirst(await ls(join(shells, platform)))) candidates.push(join(shells, platform, version, 'chrome-headless-shell'));
  for (const path of candidates) if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
  throw new Error('no Chrome found: install one or set CHROME=<path>');
}

const children = [];
let stopping = false;
function start(cmd, args, label) {
  const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let tail = '';
  p.stderr.on('data', (d) => { tail = (tail + d).slice(-1500); });
  p.on('exit', (code, sig) => { if (!stopping) log(label, `exited (${code ?? sig})`, tail.trim().split('\n').slice(-3).join(' | ')); });
  children.push(p);
  return p;
}
const temp = [];
async function cleanup() {
  if (KEEP) return;
  stopping = true;
  for (const p of children) { try { p.kill(); } catch {} }
  for (const d of temp) await rm(d, { recursive: true, force: true }).catch(() => {});
}
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

/**
 * The init script: frozen clock, alert/print traps. Runs before the page's own scripts (and outside its CSP).
 * Only `Date` stands still: timers, animation frames and performance.now() run, so the waits below use those.
 */
const initScript = (now) => `(() => {
  const NOW = ${now};
  const Real = Date;
  class Frozen extends Real { constructor(...a) { super(...(a.length ? a : [NOW])); } static now() { return NOW; } }
  globalThis.Date = Frozen;
  globalThis.__alerts = 0;
  globalThis.alert = () => { globalThis.__alerts++; };
})();`;

// --- expectations, computed in Node from the same modules the page runs
const json = async (n) => JSON.parse(await readFile(join(ROOT, 'test/fixtures/site-data', n), 'utf8'));
const events = (await json('events.json')).events;
const clubs = (await json('clubs.json')).clubs;
const sports = (await json('sports.json')).sports;
const ctx = { today: TODAY, clubsById: new Map(clubs.map((c) => [c.id, c])), sportsById: new Map(sports.map((s) => [s.id, s])) };
const hashState = (hash) => parseHash(hash, { sportIds: new Set(sports.map((x) => x.id)), clubIds: new Set(clubs.map((x) => x.id)) });
const expectRows = (patch) => applyFilters(events, { ...defaultState(), ...patch }, ctx).length;

try {
  // Site + snapshot data in a scratch directory: site/data/ (a real fetch) never enters the gate.
  const dir = await mkdtemp(join(tmpdir(), 'sportbonnii-gate-site-'));
  temp.push(dir);
  const liveData = join(ROOT, 'site', 'data');
  await cp(join(ROOT, 'site'), dir, { recursive: true, filter: (src) => src !== liveData && !src.startsWith(`${liveData}/`) });
  await mkdir(join(dir, 'data'), { recursive: true });
  await cp(join(ROOT, 'test/fixtures/site-data'), join(dir, 'data'), { recursive: true });

  const httpPort = await freePort();
  const cdpPort = await freePort();
  const BASE = `http://127.0.0.1:${httpPort}/`;
  start('python3', [join(ROOT, 'scripts/serve.py'), String(httpPort), dir], 'serve.py');
  await waitHttp(`${BASE}index.html`, 5000);
  const profile = await mkdtemp(join(tmpdir(), 'sportbonnii-gate-chrome-'));
  temp.push(profile);
  start(await findChrome(), ['--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-dev-shm-usage', '--disable-background-networking', 'about:blank'], 'chrome');
  // Hosted runners can need more than ten seconds to start Chrome. Use disk
  // instead of their small shared-memory mount; keep the browser sandbox on.
  await waitHttp(`http://127.0.0.1:${cdpPort}/json/version`, 30000);

  const t = await openTarget(cdpPort);
  const requests = [];
  const loud = [];
  const exceptions = [];
  t.on('Network.requestWillBeSent', (p) => requests.push(p.request.url));
  t.on('Log.entryAdded', (p) => { if (p.entry.level === 'error' || p.entry.level === 'warning') loud.push(p.entry.text); });
  t.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error' || p.type === 'warning') loud.push(p.args.map((a) => a.value ?? a.description).join(' ')); });
  t.on('Runtime.exceptionThrown', (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
  for (const d of ['Page.enable', 'Runtime.enable', 'Log.enable', 'Network.enable']) await t.send(d);
  // OSM tiles never leave the machine: the browser gets a 1×1 PNG for each.
  const served = new Set();
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const TILES = { urlPattern: `${TILE_URL}*` };
  const isTile = (u) => u.startsWith(TILE_URL);
  /** Set while a check keeps a data file waiting (1b): called with the paused request's id. */
  let held = null;
  t.on('Fetch.requestPaused', (p) => {
    if (!isTile(p.request.url)) {
      if (held) held(p.requestId);
      else t.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {});
      return;
    }
    served.add(p.request.url);
    t.send('Fetch.fulfillRequest', { requestId: p.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'image/png' }], body: PNG }).catch(() => {});
  });
  await t.send('Fetch.enable', { patterns: [TILES] });
  await t.send('Network.setCacheDisabled', { cacheDisabled: true });
  await t.send('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  let initId = (await t.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript(NOW) })).identifier;

  const evaluate = (expr) => t.evaluate(expr);
  // --- waiting: always for a condition in the page, never for time. A wait that runs out fails the gate; none passes in silence.
  /** Polls `expr` in the page until it holds; false once `ms` are over. An evaluation that throws (no document yet, its context gone with a navigation) is "not yet". */
  async function poll(expr, ms) {
    const end = Date.now() + ms;
    for (;;) {
      if (await evaluate(expr).catch((e) => { if (t.gone) throw e; return false; })) return true;
      if (Date.now() >= end) return false;
      await sleep(15);
    }
  }
  /** Waits for `expr` to hold. Running out of time is a failure of its own, whatever the check after it says. */
  async function waitFor(expr, what, ms = 4000) {
    if (await poll(expr, ms)) return true;
    fail(`timed out after ${ms} ms waiting for ${what}`);
    return false;
  }
  const ready = `document.body?.classList.contains('is-ready') === true`;
  /**
   * The document `mine` names is there, rendered, and its typeface is in. `mine` matters: the document before a
   * navigation or a reload is ready too and would answer for the new one. A face that arrived after the first render
   * would move what the checks measure (font-display: swap), so every declared face is loaded first.
   */
  async function arrive(mine, what) {
    if (!await poll(`${mine} && ${ready}`, 8000)) {
      const why = [...exceptions, ...loud].slice(-3).join(' | ') || await evaluate(`document.getElementById('load-error').textContent`).catch(() => '?');
      throw new Error(`page did not become ready (${what}): ${why}`);
    }
    await evaluate(`Promise.all([...document.fonts].map((f) => f.load())).then(() => true)`).catch((e) => { throw t.gone ? e : new Error(`the page's typeface did not load (${what}): ${e.message}`); });
  }
  let loads = 0;
  // A fresh query per load: navigating to the same document with another hash would only fire hashchange.
  // The query also names the load's document (see arrive); the page keeps it in every address it writes.
  // The kept filter choices belong to the browser profile, not to a load: each load starts with none unless it is about them (`keep`).
  /** Starts a load; resolves to the page expression that holds in its document only. */
  async function navigate(hash = '', { keep = false } = {}) {
    if (!keep) await evaluate(`try { localStorage.clear(); } catch {} true`);
    const search = `?load=${++loads}`;
    await t.send('Page.navigate', { url: `${BASE}index.html${search}${hash}` });
    return `location.search === '${search}'`;
  }
  async function open(hash = '', opts) {
    await arrive(await navigate(hash, opts), hash || 'no hash');
  }
  const rows = () => evaluate(`document.querySelectorAll('#table tbody tr').length`);
  /**
   * Two animation frames in the page. The page answers a click or a key within its handler, so the DOM is already what
   * it will be; after two frames the browser has also rendered it, and what the page leaves to its next frame (the
   * map's redraw after a drag) has run. Throws when no frame comes.
   */
  const settle = () => evaluate(`new Promise((done, bad) => {
    const late = setTimeout(() => bad(new Error('no animation frame within 2 s')), 2000);
    requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); done(true); }));
  })`);
  /**
   * Resolves once the element `expr` names and the page's scroll position have not moved for six frames; `centre`
   * scrolls the element to the middle first, and again whenever it moved. Cards are laid out lazily
   * (content-visibility): they take their real height a few frames after a jump. Throws when nothing comes to rest.
   */
  const rest = (expr, { centre = false } = {}) => evaluate(`(async () => {
    const n = ${expr};
    const place = () => Math.round(n.getBoundingClientRect().top) + '/' + Math.round(scrollY);
    for (let still = 0, at = null, i = 0; still < 6; i++) {
      if (i === 120) throw new Error('no rest within 120 frames: ' + ${JSON.stringify(expr)});
      if (place() === at) still++;
      else { still = 0; ${centre ? `n.scrollIntoView({ block: 'center' });` : ''} at = place(); }
      await new Promise((r) => { requestAnimationFrame(r); setTimeout(r, 50); });
    }
    const r = n.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, scrollY: Math.round(scrollY) };
  })()`);
  /** A real key press on the focused element. */
  const key = async (name, code, text) => {
    await t.send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code: name, windowsVirtualKeyCode: code, ...(text ? { text } : {}) });
    await t.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code: name, windowsVirtualKeyCode: code });
  };
  /** A real left click on the middle of the element `expr` names, brought into view and at rest first; resolves to the scroll position it was clicked at. */
  const clickAt = async (expr) => {
    const p = await rest(expr, { centre: true });
    await t.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await settle();
    return p.scrollY;
  };
  /**
   * A tile that must not load needs no waiting: the request log is in order with the answers (a request the page
   * started is announced before a later evaluate answers), and a map that was never drawn holds no tile element.
   */
  const tilesAsked = async () => requests.filter(isTile).length + await evaluate(`document.querySelectorAll('#map .map-tile').length`);
  const tabNow = `document.querySelector('[role=tab][aria-selected=true]').dataset.view`;

  // --- 1. first load, the visitor's zone is New York
  await open();
  check(await evaluate(`new Date().getTimezoneOffset()`) === 240, 'browser runs in America/New_York (UTC−4)', 'timezone override did not apply');
  const firstRows = await rows();
  check(firstRows === expectRows({}), `table shows ${firstRows} upcoming dates, as state.js computes`, `table shows ${firstRows} rows, expected ${expectRows({})}`);
  const firstTime = await evaluate(`document.querySelector('#table tbody tr .col-zeit .time').textContent`);
  const firstEvent = applyFilters(events, defaultState(), ctx)[0];
  check(firstTime.startsWith(firstEvent.start.slice(11, 16)), `times stay Bonn wall clock (${firstTime})`, `first time ${firstTime}, expected ${firstEvent.start.slice(11, 16)}`);
  check(await evaluate(`document.getElementById('checked').textContent.includes('heute, 12:23 Uhr')`), 'check time in Bonn time, relative ("heute, 12:23 Uhr")', `header says ${await evaluate(`document.getElementById('checked').textContent`)}`);
  check(await evaluate(`document.getElementById('stale').hidden`), 'no stale banner for fresh data', 'stale banner shown for fresh data');

  // --- 1b. before the data is in, the page already has its height: the footer waits below the fold and is not pushed there
  // One data file is kept waiting, so the document stands as it is before its first render for as long as the measuring takes.
  const asked = new Promise((got) => { held = got; });
  await t.send('Fetch.enable', { patterns: [TILES, { urlPattern: `${BASE}data/meta.json*` }] });
  const early = await navigate();
  const heldId = await within(asked, 8000, 'the page to ask for data/meta.json');
  const before = await evaluate(`({ mine: ${early}, ready: ${ready}, footer: Math.round(document.querySelector('.site-footer').getBoundingClientRect().top), height: innerHeight })`);
  held = null;
  await t.send('Fetch.continueRequest', { requestId: heldId });
  await t.send('Fetch.enable', { patterns: [TILES] });
  await arrive(early, 'after the kept data file');
  check(before.mine && !before.ready && before.footer >= before.height, `before the data is in, the footer stays below the fold (at ${before.footer} px of ${before.height})`, `footer before the first render: ${JSON.stringify(before)}`);

  // --- 2. every sport chip narrows the table to what state.js computes
  // Under no other filter: the default view (the next seven days' home games) leaves most sports without a date, and 0 rows = 0 expected proves nothing.
  const ALL = { art: [], ort: 'alle', zeit: 'alle' };
  const MIN_FILLED = 5;
  await open('#art=alle&ort=alle&zeit=alle');
  await evaluate(`document.querySelector('#sport-chips [data-more]')?.click(), true`);
  await settle();
  const chipIds = await evaluate(`[...document.querySelectorAll('#sport-chips [data-sport]')].map((b) => b.dataset.sport)`);
  const mismatches = [];
  const filled = [];
  for (const id of chipIds) {
    await evaluate(`document.querySelector('#sport-chips [data-sport="${id}"]').click(), true`);
    await settle();
    const got = await evaluate(`document.querySelector('#table .empty') ? 0 : document.querySelectorAll('#table tbody tr').length`);
    const want = expectRows({ ...ALL, sport: [id] });
    const label = Number(await evaluate(`document.querySelector('#sport-chips [data-sport="${id}"] .count').textContent`));
    if (got !== Math.min(want, PAGE) || label !== want) mismatches.push(`${id}: ${got} rows, chip says ${label}, expected ${want}`);
    if (got) filled.push(id);
    await evaluate(`document.querySelector('#sport-chips [data-sport="${id}"]').click(), true`);
    await settle();
  }
  check(chipIds.length === sports.length && !mismatches.length, `${chipIds.length} sport chips: rows and counts match state.js`, `chip counts: ${mismatches.join('; ') || `${chipIds.length} chips`}`);
  // The loop above only proves something where a chip lists dates: the snapshot must hold enough such sports, and the page must show each.
  const wantFilled = sports.filter((s) => expectRows({ ...ALL, sport: [s.id] }) > 0).map((s) => s.id);
  check(wantFilled.length >= MIN_FILLED && [...filled].sort().join() === [...wantFilled].sort().join(), `${filled.length} of them list dates (${filled.join(', ')})`,
    wantFilled.length < MIN_FILLED ? `the fixture no longer exercises the sport chips: ${wantFilled.length} sports have upcoming dates (${wantFilled.join(', ') || 'none'}), the check needs ${MIN_FILLED}`
      : `sport chips with dates: ${filled.join(', ') || 'none'}, expected ${wantFilled.join(', ')}`);
  // Every kind chip likewise, starting from "Alle Arten" (the page opens on games); a match or training row carries its badge, an event none.
  await open();
  await evaluate(`document.getElementById('kind-clear').click(), true`);
  await settle();
  check(await evaluate('location.hash') === '#art=alle' && await rows() === expectRows({ art: [] }), '"Alle Arten" lifts the default kind filter (#art=alle)', `kind clear: ${await evaluate('location.hash')}`);
  const kindIds = await evaluate(`[...document.querySelectorAll('#kind-chips [data-kind]')].map((b) => b.dataset.kind)`);
  const kindMismatches = [];
  for (const id of kindIds) {
    await evaluate(`document.querySelector('#kind-chips [data-kind="${id}"]').click(), true`);
    await settle();
    const got = await evaluate(`document.querySelector('#table .empty') ? 0 : document.querySelectorAll('#table tbody tr').length`);
    const want = expectRows({ art: [id] });
    const label = Number(await evaluate(`document.querySelector('#kind-chips [data-kind="${id}"] .count').textContent`));
    const badges = await evaluate(`[...document.querySelectorAll('#table tbody tr')].map((tr) => tr.querySelector('.badge-kind')?.textContent ?? '')`);
    const badge = { spiel: 'Spiel', training: 'Training', veranstaltung: '' }[id];
    const hash = await evaluate('location.hash');
    if (got !== want || label !== want || !want || badges.some((b) => b !== badge) || hash !== (id === 'spiel' ? '' : `#art=${id}`)) kindMismatches.push(`${id}: ${got} rows, chip says ${label}, expected ${want}, badges ${[...new Set(badges)].join('/')}, hash ${hash}`);
    await evaluate(`document.querySelector('#kind-chips [data-kind="${id}"]').click(), true`);
    await settle();
  }
  check(kindIds.join() === KIND_IDS.join() && !kindMismatches.length, `${kindIds.length} kind chips: rows, counts and badges match state.js`, `kind chips: ${kindMismatches.join('; ') || kindIds.join()}`);
  // A pressed sport without dates folds away when it is released: the focus goes to the toggle that now holds it.
  const idle = sports.find((s) => !events.some((e) => e.sports.includes(s.id))).id;
  await open(`#sport=${idle}`);
  await evaluate(`(() => { const b = document.querySelector('#sport-chips [data-sport="${idle}"]'); b.focus(); b.click(); return true; })()`);
  await settle();
  const folded = await evaluate(`({ gone: !document.querySelector('#sport-chips [data-sport="${idle}"]'), more: document.activeElement?.dataset?.more === '1', inChips: document.getElementById('sport-chips').contains(document.activeElement), hash: location.hash })`);
  check(folded.gone && folded.more && folded.inChips && folded.hash === '', 'a released sport chip without dates folds away and hands the focus to the chip toggle', `folded chip (${idle}): ${JSON.stringify(folded)}`);
  // "Alle Sportarten", "Alle Arten" and "Filter zurücksetzen" hide themselves with the click (a real one: the button has
  // the focus when it goes): their chips, or the count, take the focus over — it never falls back to the page.
  const focusNow = () => evaluate(`(() => { const a = document.activeElement; return { tag: a?.tagName ?? null, id: a?.id ?? '', chip: a?.dataset?.sport ?? a?.dataset?.kind ?? null,
    inSports: document.getElementById('sport-chips').contains(a), inKinds: document.getElementById('kind-chips').contains(a), hash: location.hash,
    shown: ['sport-clear', 'kind-clear', 'reset'].filter((id) => !document.getElementById(id).hidden) }; })()`);
  await open('#sport=rugby');
  const allShown = await focusNow();
  await clickAt(`document.getElementById('sport-clear')`);
  const sportCleared = await focusNow();
  check(allShown.shown.includes('sport-clear') && sportCleared.hash === '' && !sportCleared.shown.includes('sport-clear') && sportCleared.inSports && sportCleared.tag !== 'BODY',
    `"Alle Sportarten" hands the focus to the sport chips (${sportCleared.chip})`, `focus after "Alle Sportarten": ${JSON.stringify({ allShown, sportCleared })}`);
  await clickAt(`document.getElementById('kind-clear')`);
  const kindCleared = await focusNow();
  check(allShown.shown.includes('kind-clear') && kindCleared.hash === '#art=alle' && !kindCleared.shown.includes('kind-clear') && kindCleared.inKinds && kindCleared.tag !== 'BODY',
    `"Alle Arten" hands the focus to the kind chips (${kindCleared.chip})`, `focus after "Alle Arten": ${JSON.stringify({ allShown, kindCleared })}`);
  await clickAt(`document.getElementById('reset')`);
  const wasReset = await focusNow();
  check(kindCleared.shown.includes('reset') && wasReset.hash === '' && !wasReset.shown.includes('reset') && wasReset.id === 'result' && wasReset.tag !== 'BODY',
    '"Filter zurücksetzen" hands the focus to the count', `focus after "Filter zurücksetzen": ${JSON.stringify({ kindCleared, wasReset })}`);

  // --- 2b. home/away: the page opens on games without the recognised away games
  await open();
  const ortInfo = async () => evaluate(`({ hidden: document.getElementById('ort-field').hidden, pressed: document.querySelector('#f-ort [aria-pressed=true]')?.dataset.ort, hash: location.hash, reset: !document.getElementById('reset').hidden, titles: [...document.querySelectorAll('#table tbody tr .col-titel .title')].map((x) => x.textContent) })`);
  const home = await ortInfo();
  check(!home.hidden && home.pressed === 'heim' && home.hash === '' && !home.reset && home.titles.length === expectRows({}) && !home.titles.some((x) => x.includes('(auswärts)'))
    && home.titles.length === expectRows({ art: ['spiel'], ort: 'heim' }),
  `default view: ${home.titles.length} games, "Heimspiele" pressed, no away game, no hash`, `ort default: ${JSON.stringify(home)}`);
  await evaluate(`document.querySelector('#f-ort [data-ort="auswaerts"]').click(), true`);
  await settle();
  const away = await ortInfo();
  check(away.pressed === 'auswaerts' && away.hash === '#ort=auswaerts' && away.reset && away.titles.length === expectRows({ ort: 'auswaerts' }) && away.titles.length > 0 && away.titles.every((x) => x.includes('(auswärts)')),
    `"Auswärts" shows the ${away.titles.length} away game(s) only (#ort=auswaerts)`, `ort away: ${JSON.stringify(away)}`);
  await evaluate(`document.getElementById('reset').click(), true`);
  await settle();
  check((await ortInfo()).hash === '', '"Filter zurücksetzen" returns to the default (games, home)', `reset: ${(await ortInfo()).hash}`);
  await open('#art=training');
  check((await ortInfo()).hidden, 'the home/away switch hides while games are not among the kinds', 'ort field shown for trainings only');
  // --- 2b'. age classes: the page opens without the youth teams; "Jugend" shows them as a group, a chip one class
  await open();
  const ageInfo = async () => evaluate(`({ hidden: document.getElementById('alter-field').hidden, pressed: document.querySelector('#f-alter [aria-pressed=true]')?.dataset.alter, hash: location.hash,
    chipsShown: !document.getElementById('age-chips').hidden, chips: [...document.querySelectorAll('#age-chips .chip')].map((c) => c.dataset.age), on: [...document.querySelectorAll('#age-chips .chip[aria-pressed=true]')].map((c) => c.dataset.age),
    clear: !document.getElementById('age-clear').hidden, rows: document.querySelectorAll('#table tbody tr:not(.detail-row)').length, badges: document.querySelectorAll('#table tbody tr .badge-age').length,
    focus: document.activeElement?.dataset?.age ?? document.activeElement?.dataset?.alter ?? document.activeElement?.id ?? null })`);
  const adults = await ageInfo();
  check(!adults.hidden && adults.pressed === 'erwachsene' && adults.hash === '' && !adults.chipsShown && adults.badges === 0 && adults.rows === expectRows({}) && expectRows({ alter: 'alle' }) > adults.rows,
    `default view: "Ohne Jugend" pressed, none of the ${expectRows({ alter: 'alle' }) - adults.rows} youth games of the week, no class chips`, `age default: ${JSON.stringify(adults)}`);
  await clickAt(`document.querySelector('#f-alter [data-alter="jugend"]')`);
  const youth = await ageInfo();
  check(youth.pressed === 'jugend' && youth.hash === '#alter=jugend' && youth.chipsShown && youth.chips.length >= 3 && youth.on.length === 0 && youth.rows === expectRows({ alter: 'jugend' }) && youth.rows > 0 && youth.badges === youth.rows && youth.focus === 'jugend',
    `"Jugend" shows the ${youth.rows} youth games as one group (#alter=jugend), each with its class, and offers ${youth.chips.length} classes`, `age group: ${JSON.stringify(youth)}`);
  await clickAt(`document.querySelector('#age-chips [data-age="u17"]')`);
  const single = await ageInfo();
  check(single.hash === '#alter=u17' && single.on.join() === 'u17' && single.clear && single.rows === expectRows({ alter: 'jugend', klasse: ['u17'] }) && single.rows > 0 && single.focus === 'u17',
    `one class alone: the B-Jugend chip shows its ${single.rows} games (#alter=u17), focus stays on the chip`, `age class: ${JSON.stringify(single)}`);
  await clickAt(`document.getElementById('age-clear')`);
  const group = await ageInfo();
  check(group.hash === '#alter=jugend' && group.on.length === 0 && !group.clear && group.rows === youth.rows && group.focus !== null && await evaluate(`document.activeElement !== document.body`),
    '"Alle Jugendklassen" returns to the whole group and keeps the focus', `age clear: ${JSON.stringify(group)}`);
  await open('#art=alle&ort=alle&alter=u15,u13&zeit=alle');
  const linked = await ageInfo();
  check(linked.pressed === 'jugend' && linked.on.join() === 'u15,u13' && linked.rows === expectRows({ art: [], ort: 'alle', alter: 'jugend', klasse: ['u15', 'u13'], zeit: 'alle' }) && linked.rows > 0,
    `a link names classes (#alter=u15,u13): ${linked.rows} dates`, `age link: ${JSON.stringify(linked)}`);
  await open('#alter=u7');
  const noneLeft = await evaluate(`({ rows: document.querySelectorAll('#table tbody tr').length, hidden: document.querySelector('.empty .empty-hidden')?.textContent ?? null, offer: !!document.querySelector('.empty [data-unfiltered]'), chip: document.querySelector('#age-chips [data-age="u7"]')?.getAttribute('aria-pressed') ?? null })`);
  check(noneLeft.rows === 0 && /ausgeblendet/.test(noneLeft.hidden ?? '') && noneLeft.offer && noneLeft.chip === 'true',
    'a class without dates says how many dates the filters hide and offers them; its chip stays to be released', `empty class: ${JSON.stringify(noneLeft)}`);
  await open('#ansicht=vereine');
  const ageInDirectory = await evaluate(`({ hidden: document.getElementById('alter-field').hidden, boxes: document.getElementById('f-alter').getClientRects().length, label: document.getElementById('alter-label').getClientRects().length })`);
  check(ageInDirectory.hidden === true && ageInDirectory.boxes === 0 && ageInDirectory.label === 0,
    'the club directory shows no age switch: the field is hidden like the kind field', `age switch in the directory: ${JSON.stringify(ageInDirectory)}`);
  await open('#ansicht=tabelle');
  const ageInTable = await evaluate(`({ hidden: document.getElementById('alter-field').hidden, boxes: document.getElementById('f-alter').getClientRects().length })`);
  check(ageInTable.hidden === false && ageInTable.boxes > 0, 'the age switch is back in the table', `age switch in the table: ${JSON.stringify(ageInTable)}`);
  for (const width of [320, 390]) {
    await t.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 2, mobile: true });
    await open('#art=alle&ort=alle&alter=jugend&zeit=alle');
    const narrow = await evaluate(`(() => { const w = document.documentElement.clientWidth; const out = [...document.querySelectorAll('#f-alter, #f-alter *, #age-chips, #age-clear, .card .badge-age, #f-zeit, #f-zeit button')].filter((n) => { const r = n.getBoundingClientRect(); return r.width > 0 && (r.left < -1 || r.right > w + 1); }).map((n) => n.tagName + '.' + n.className + '#' + n.id + ':' + Math.round(n.getBoundingClientRect().left) + '-' + Math.round(n.getBoundingClientRect().right)).join(' ');
      const clipped = [...document.querySelectorAll('.card')].filter((c) => c.scrollWidth > c.clientWidth + 1).length;
      return { out, clipped, overflow: document.documentElement.scrollWidth > innerWidth + 1, chips: document.querySelectorAll('#age-chips .chip').length, cards: document.querySelectorAll('.cards .card').length }; })()`);
    check(narrow.out === '' && narrow.clipped === 0 && !narrow.overflow && narrow.chips > 0 && narrow.cards > 0, `${width} px: the age switch and the five ranges stay within the screen, its ${narrow.chips} class chips in their own strip like the sports, no card is clipped`, `${width} px age controls: ${JSON.stringify(narrow)}`);
  }
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  // --- 2c. a club's whole calendar is never out of reach
  // The Gamecocks publish one training: the default view (home games) shows nothing, and says how to see it.
  // The default range (seven days) is lifted by the all-dates button as well; no button of its own.
  await open('#verein=bonn-gamecocks');
  const gcAll = expectRows({ verein: 'bonn-gamecocks', art: [], ort: 'alle', alter: 'alle', zeit: 'alle' });
  const gcEmpty = await evaluate(`({ rows: document.querySelectorAll('#table tbody tr').length, hidden: document.querySelector('#table .empty-hidden')?.textContent, button: document.querySelector('#table [data-unfiltered]')?.textContent, actions: [...document.querySelectorAll('#table .empty-actions button')].map((b) => b.textContent) })`);
  check(gcAll === 1 && gcEmpty.rows === 0 && gcEmpty.hidden === '1 Termin ist durch Filter ausgeblendet.' && gcEmpty.button === '1 Termin von Bonn Gamecocks zeigen'
    && gcEmpty.actions.join('|') === '1 Termin von Bonn Gamecocks zeigen|Filter zurücksetzen',
    'a club view the filters empty says how many dates they hide and offers them (two buttons: all dates, reset)', `empty club view: ${JSON.stringify({ gcEmpty, gcAll })}`);
  await evaluate(`document.querySelector('#table [data-unfiltered]').click(), true`);
  await settle();
  check(await evaluate('location.hash') === '#art=alle&ort=alle&alter=alle&verein=bonn-gamecocks&zeit=alle' && await rows() === gcAll && await evaluate(`document.activeElement?.id`) === 'result',
    'its button shows the club\'s whole calendar (#art=alle&ort=alle&alter=alle&zeit=alle), focus on the count', `unfiltered: ${await evaluate('location.hash')} / ${await rows()} / ${await evaluate('document.activeElement?.id')}`);
  // The calendar likewise, for its month: October holds the training, November nothing the filters could hide.
  const emptyMonth = () => evaluate(`({ title: document.querySelector('#calendar .empty-title')?.textContent ?? null, hidden: document.querySelector('#calendar .empty-hidden')?.textContent ?? null, actions: [...document.querySelectorAll('#calendar .empty-actions button')].map((b) => b.textContent), result: document.getElementById('result').textContent })`);
  await open('#ansicht=kalender&verein=bonn-gamecocks&monat=2026-11');
  const gcNovember = await emptyMonth();
  await open('#ansicht=kalender&verein=bonn-gamecocks');
  const gcMonth = await emptyMonth();
  check(gcMonth.title === 'In diesem Monat stehen für diese Auswahl keine Termine an.' && gcMonth.hidden === '1 Termin ist durch Filter ausgeblendet.' && gcMonth.result === '0 Termine im Oktober'
    && gcMonth.actions.join('|') === '1 Termin von Bonn Gamecocks zeigen|Filter zurücksetzen' && gcNovember.title === gcMonth.title && gcNovember.hidden === null && gcNovember.actions.join('|') === 'Filter zurücksetzen',
    'a calendar month the filters empty says how many of its dates they hide and offers them; a month without any offers only the reset', `empty month: ${JSON.stringify({ gcMonth, gcNovember })}`);
  await evaluate(`(() => { const b = document.querySelector('#calendar [data-unfiltered]'); b?.focus(); b?.click(); return true; })()`);
  await settle();
  const gcShown = await evaluate(`({ hash: location.hash, cards: [...document.querySelectorAll('#calendar .agenda .card .title')].map((x) => x.textContent), result: document.getElementById('result').textContent, focus: document.activeElement?.id })`);
  check(gcShown.hash === '#ansicht=kalender&art=alle&ort=alle&alter=alle&verein=bonn-gamecocks&zeit=alle' && gcShown.cards.length === 1 && gcShown.result === '1 Termin im Oktober' && gcShown.focus === 'result',
    'its button shows the club\'s dates in the calendar, focus on the count', `unfiltered month: ${JSON.stringify(gcShown)}`);
  // A club name in the table opens all of that club's dates, whatever the filters were.
  await open('#sport=rugby&q=heim');
  await evaluate(`document.querySelector('#table tbody [data-club="rc-bonn-rhein-sieg"]').click(), true`);
  await settle();
  const rcAll = expectRows({ verein: 'rc-bonn-rhein-sieg', art: [], ort: 'alle', alter: 'alle', zeit: 'alle' });
  check(await evaluate('location.hash') === '#art=alle&ort=alle&alter=alle&verein=rc-bonn-rhein-sieg&zeit=alle' && await rows() === rcAll && rcAll > expectRows({ verein: 'rc-bonn-rhein-sieg' }) && await evaluate(`document.getElementById('f-q').value`) === ''
    && await evaluate(`document.activeElement?.id`) === 'result',
    `a club name in the table opens all ${rcAll} of its dates (sport, search and range cleared, focus on the count)`, `club button: ${await evaluate('location.hash')} / ${await rows()}`);

  // --- 2d. every title opens its detail; a place at a club venue opens the map there
  await open();
  const game = 'Heimspiel gegen RK Heusenstamm';
  const detailInfo = () => evaluate(`(() => {
    const row = [...document.querySelectorAll('#table tbody tr:not(.detail-row)')].find((r) => r.querySelector('.col-titel .title')?.textContent === ${JSON.stringify(game)});
    const toggle = row.querySelector('.col-titel [data-detail]');
    const next = row.nextElementSibling;
    const open = next?.classList.contains('detail-row') ? next : null;
    return { tag: toggle?.tagName, expanded: toggle?.getAttribute('aria-expanded'), focused: document.activeElement === toggle,
      text: open?.textContent ?? null, ics: Boolean(open?.querySelector('[data-ics]')),
      links: document.querySelectorAll('#table tbody tr:not(.detail-row) a.title').length,
      linked: [...document.querySelectorAll('#table tbody tr:not(.detail-row)')].filter((r) => r.querySelector('a.title')).every((r) => r.querySelector('.detail-toggle')?.textContent === 'Details'
        && r.querySelector('.detail-toggle').getAttribute('aria-label') === 'Details: ' + r.querySelector('a.title').firstChild.textContent) };
  })()`);
  const closed = await detailInfo();
  // Marks for the in-place check below: the table node, and every write to the count (a live region).
  await evaluate(`(() => { document.querySelector('#table table').__gate = 'kept'; globalThis.__resultWrites = 0; new MutationObserver((r) => { globalThis.__resultWrites += r.length; }).observe(document.getElementById('result'), { childList: true, characterData: true, subtree: true }); return true; })()`);
  await evaluate(`[...document.querySelectorAll('#table tbody .title-button')].find((b) => b.textContent === ${JSON.stringify(game)}).focus(), true`);
  await evaluate(`document.activeElement.click(), true`);
  await settle();
  const opened = await detailInfo();
  // `linked` alone holds for a view without a linked title: there must be one.
  check(closed.tag === 'BUTTON' && closed.expanded === 'false' && closed.text === null && closed.links > 0 && closed.linked
    && opened.expanded === 'true' && opened.focused && opened.ics && ['Regionalliga West. Eintritt frei', 'Rugbyplatz Rheinaue', 'Rugby Club Bonn-Rhein-Sieg', 'Samstag, 17. Oktober 2026, 15:00–17:00'].every((x) => opened.text.includes(x)),
    'a title without link is a button that opens its detail (time, place, club, description), focus kept; a linked title has "Details"', `detail: ${JSON.stringify({ closed, opened })}`);
  const one = await evaluate(`(async () => {
    let blob = null, name = null;
    const create = URL.createObjectURL;
    URL.createObjectURL = (b) => { blob = b; return create.call(URL, b); };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { name = this.download; };
    document.querySelector('#table .detail-row [data-ics]').click();
    HTMLAnchorElement.prototype.click = click;
    URL.createObjectURL = create;
    const text = blob ? await blob.text() : '';
    return { name, vevents: (text.match(/BEGIN:VEVENT/g) || []).length, summary: text.includes('SUMMARY:Heimspiel gegen RK Heusenstamm') };
  })()`);
  check(one.vevents === 1 && one.summary && one.name === 'sportbonnii-heimspiel-gegen-rk-heusenstamm.ics', '"In meinen Kalender" saves exactly that one date', `one-event ics: ${JSON.stringify(one)}`);
  // The toggle changes its own row and card: the table is the node it was, another title closes the first detail, a second click its own.
  const inPlace = await evaluate(`(() => {
    const now = (toggle) => ({ kept: document.querySelector('#table table').__gate === 'kept', open: [...document.querySelectorAll('#table tbody [aria-expanded="true"]')].map((b) => b.closest('tr').querySelector('.title').textContent),
      rows: document.querySelectorAll('#table tr.detail-row').length, cards: document.querySelectorAll('#table .card .detail').length, focused: document.activeElement === toggle, writes: globalThis.__resultWrites });
    const first = now(document.querySelector('#table tbody [aria-expanded="true"]'));
    const other =[...document.querySelectorAll('#table tbody [data-detail]')].find((b) => b.getAttribute('aria-expanded') === 'false');
    const title = other.closest('tr').querySelector('.title').textContent;
    other.focus(); other.click();
    const second = { ...now(other), below: other.closest('tr').nextElementSibling?.className ?? null };
    other.click();
    return { first, title, second, closed: now(other) };
  })()`);
  await settle();
  const writes = await evaluate('globalThis.__resultWrites');
  // A wide window builds the table alone: the cards come with a narrow window or the printer (checked at 390 px below).
  check(inPlace.first.kept && inPlace.first.focused && inPlace.first.open.join() === game && inPlace.first.rows === 1 && inPlace.first.cards === 0
    && inPlace.second.kept && inPlace.second.focused && inPlace.second.open.join() === inPlace.title && inPlace.second.rows === 1 && inPlace.second.cards === 0 && inPlace.second.below === 'detail-row'
    && inPlace.closed.kept && inPlace.closed.focused && !inPlace.closed.open.length && inPlace.closed.rows === 0 && inPlace.closed.cards === 0 && writes === 0,
    'a detail opens and closes in place: the table is not rebuilt, one detail at a time, the count is not written again', `detail in place: ${JSON.stringify({ inPlace, writes })}`);
  // A place that is no club venue stays text; one that is opens the Karte with that venue selected.
  await open('#art=alle');
  const places2 = await evaluate(`[...document.querySelectorAll('#table tbody tr:not(.detail-row) .col-ort')].map((td) => [td.textContent, td.querySelector('[data-place]')?.dataset.place ?? null])`);
  const wantPlaces = applyFilters(events, { ...defaultState(), art: [] }, ctx).map((e) => [e.location, eventVenue(e, ctx.clubsById.get(e.club)) === -1 ? null : `${e.club}/${eventVenue(e, ctx.clubsById.get(e.club))}`]);
  check(JSON.stringify(places2.map(([, id]) => id).sort()) === JSON.stringify(wantPlaces.map(([, id]) => id).sort()) && places2.some(([, id]) => id === null) && places2.some(([, id]) => id),
    'a place is a map button exactly where map.js finds a club venue', `places: ${JSON.stringify({ places2, wantPlaces })}`);
  // Every row carries its date: a day's further rows keep it for screen readers only. A time in words is marked for the stylesheet.
  await open('#art=alle&ort=alle&alter=alle&zeit=alle');
  const hooks = await evaluate(`(() => {
    const trs = [...document.querySelectorAll('#table tbody tr')];
    const dates = trs.map((tr) => tr.querySelector('.col-datum .date')?.textContent ?? '');
    const repeats = trs.filter((tr) => !tr.classList.contains('day-start'));
    const tiny = (n) => { const r = n.getBoundingClientRect(); return r.width <= 1 && r.height <= 1; };
    return { label: document.querySelector('#table table').getAttribute('aria-label'), rows: trs.length, dated: dates.filter(Boolean).length, days: new Set(dates).size, repeats: repeats.length,
      hidden: repeats.every((tr) => { const d = tr.querySelector('.col-datum .date.visually-hidden'); return d && tiny(d) && !tr.querySelector('.rel') && d.textContent === tr.previousElementSibling.querySelector('.date').textContent; }),
      shown: trs.filter((tr) => tr.classList.contains('day-start')).every((tr) => !tiny(tr.querySelector('.col-datum .date'))),
      mismarked: [...document.querySelectorAll('#table .time')].filter((x) => x.classList.contains('time-word') === /^\\d/.test(x.textContent)).length,
      words: [...new Set([...document.querySelectorAll('#table tbody .time-word')].map((x) => x.textContent))].sort() };
  })()`);
  check(hooks.label === 'Termine' && hooks.rows === expectRows({ art: [], ort: 'alle', alter: 'alle', zeit: 'alle' }) && hooks.dated === hooks.rows && hooks.repeats > 0 && hooks.rows - hooks.repeats === hooks.days && hooks.hidden && hooks.shown
    && hooks.mismarked === 0 && hooks.words.join('|') === 'Uhrzeit noch offen|ganztägig',
    `the table is named; all ${hooks.rows} rows carry their date, hidden from the eye on a day's ${hooks.repeats} further rows; times in words are marked`, `table hooks: ${JSON.stringify(hooks)}`);
  // --- 2d. „Nächster Monat“: the whole next month (near a month's end „Dieser Monat“ is a day or two)
  await open('#art=alle&ort=alle&alter=alle');
  await evaluate(`document.querySelector('#f-zeit [data-zeit="naechster-monat"]').click(), true`);
  await settle();
  const nextMonth = applyFilters(events, { ...defaultState(), art: [], ort: 'alle', alter: 'alle', zeit: 'naechster-monat' }, ctx);
  const next = await evaluate(`({ hash: location.hash, pressed: document.querySelector('#f-zeit [aria-pressed=true]')?.textContent, rows: document.querySelectorAll('#table tbody tr').length })`);
  check(next.hash === '#art=alle&ort=alle&alter=alle&zeit=naechster-monat' && next.pressed === 'Nächster Monat' && next.rows === nextMonth.length && next.rows > 0
    && nextMonth.every((e) => { const [first, last] = eventDays(e); return last >= '2026-11-01' && first <= '2026-11-30'; }),
  `"Nächster Monat" lists November's ${next.rows} dates (#zeit=naechster-monat)`, `next month: ${JSON.stringify(next)}, expected ${nextMonth.length}`);

  await open();
  await evaluate(`document.getElementById('kind-clear').click(), true`);
  await settle();

  // --- 3. the hash restores a view after a reload
  await evaluate(`document.querySelector('#sport-chips [data-sport="rugby"]').click(), true`);
  await settle();
  await evaluate(`document.querySelector('#kind-chips [data-kind="training"]').click(), true`);
  await settle();
  await evaluate(`document.querySelector('#f-zeit [data-zeit="monat"]').click(), true`);
  await settle();
  await evaluate(`document.getElementById('tab-kalender').click(), true`);
  await settle();
  await evaluate(`document.querySelector('.cal-nav [data-nav]:not(:disabled)[aria-label^="Nächster"]').click(), true`);
  await settle();
  const hash = await evaluate('location.hash');
  check(hash === '#ansicht=kalender&sport=rugby&art=training&zeit=monat&monat=2026-11', `filters write the hash (${hash})`, `hash after clicks: ${hash}`);
  // The document that is reloaded carries a mark the new one lacks: without it the old one, ready as it is, would answer.
  await evaluate(`globalThis.__gateBeforeReload = true`);
  await t.send('Page.reload', { ignoreCache: true });
  await arrive('!globalThis.__gateBeforeReload', 'after the reload');
  const restored = await evaluate(`({ title: document.querySelector('.cal-title')?.textContent, tab: document.querySelector('[role=tab][aria-selected=true]').dataset.view, pressed: [...document.querySelectorAll('#sport-chips [aria-pressed=true]')].map((b) => b.dataset.sport), kinds: [...document.querySelectorAll('#kind-chips [aria-pressed=true]')].map((b) => b.dataset.kind), chips: [...document.querySelectorAll('.cal-ev')].map((c) => c.className), hash: location.hash })`);
  check(restored.title === 'November 2026' && restored.tab === 'kalender' && restored.pressed.join() === 'rugby' && restored.kinds.join() === 'training' && restored.hash === hash
    && restored.chips.length > 0 && restored.chips.every((c) => c.split(' ').includes('cal-ev-training')),
  'a reload restores view, month, sport and kind chips from the hash; the calendar marks the trainings', `after reload: ${JSON.stringify(restored)}`);
  await open('#ansicht=kalender&sport=quidditch&art=foo&monat=1999-01&verein=nope');
  check(await evaluate(`location.hash === '#ansicht=kalender&monat=1999-01' && document.querySelector('.cal-title').textContent === 'September 2026'`), 'unknown hash values are dropped, an out-of-window month clamps to the data', `stale link gives ${await evaluate('location.hash')} / ${await evaluate(`document.querySelector('.cal-title').textContent`)}`);

  // --- 3b. the visitor's choices are kept in this browser; a bare address opens on them, a link decides alone
  const KEPT_KEY = 'sportbonnii:auswahl';
  const stored = () => evaluate(`localStorage.getItem(${JSON.stringify(KEPT_KEY)})`);
  const choices = () => evaluate(`({ hash: location.hash, tab: document.querySelector('[role=tab][aria-selected=true]').dataset.view, zeit: document.querySelector('#f-zeit [aria-pressed=true]')?.dataset.zeit, ort: document.querySelector('#f-ort [aria-pressed=true]')?.dataset.ort, sports: [...document.querySelectorAll('#sport-chips [aria-pressed=true]')].map((b) => b.dataset.sport), rows: document.querySelectorAll('#table tbody tr').length, reset: !document.getElementById('reset').hidden })`);
  await open();
  const first = await choices();
  check(first.zeit === 'woche' && first.hash === '' && first.rows === expectRows({}) && await stored() === null, 'a first visit opens on the next seven days and keeps nothing', `first visit: ${JSON.stringify({ first, stored: await stored() })}`);
  await evaluate(`document.querySelector('#f-zeit [data-zeit="monat"]').click(), true`);
  await evaluate(`document.querySelector('#f-ort [data-ort="alle"]').click(), true`);
  await settle();
  const keptText = await stored();
  check(keptText === '#ort=alle&zeit=monat', 'a chosen range and side are kept under one key', `kept: ${keptText}`);
  await open('', { keep: true });
  const back = await choices();
  check(back.hash === '#ort=alle&zeit=monat' && back.zeit === 'monat' && back.ort === 'alle' && back.tab === 'tabelle' && back.rows === expectRows({ ort: 'alle', zeit: 'monat' }) && back.reset,
    'a bare address opens on the kept choices and spells them out in the address', `return visit: ${JSON.stringify(back)}`);
  await open('#sport=rugby', { keep: true });
  const link = await choices();
  check(link.hash === '#sport=rugby' && link.zeit === 'woche' && link.ort === 'heim' && link.sports.join() === 'rugby' && await stored() === keptText,
    'a link decides alone: it ignores the kept choices and does not overwrite them', `link visit: ${JSON.stringify({ link, stored: await stored() })}`);
  await open('', { keep: true });
  await evaluate(`document.querySelector('#table tbody [data-club]').click(), true`);
  await settle();
  check(await evaluate('location.hash').then((h) => h.includes('&verein=') && h.includes('&zeit=alle')) && await stored() === keptText,
    'a club link is a shortcut, not a choice: the kept choices stay', `after club link: ${await evaluate('location.hash')} / ${await stored()}`);
  await open('', { keep: true });
  await evaluate(`document.getElementById('reset').click(), true`);
  await settle();
  check(await stored() === null && await evaluate('location.hash') === '', '"Filter zurücksetzen" forgets the kept choices', `after reset: ${await stored()} / ${await evaluate('location.hash')}`);
  await evaluate(`document.querySelector('#f-zeit [data-zeit="alle"]').click(), true`);
  await settle();
  const wide = await stored();
  await evaluate(`document.querySelector('.brand').click(), true`);
  await settle();
  check(wide === '#zeit=alle' && await stored() === null && await evaluate('location.hash') === '', 'a click on the page name returns to the default and forgets too', `brand: ${wide} → ${await stored()} / ${await evaluate('location.hash')}`);
  await evaluate(`localStorage.setItem(${JSON.stringify(KEPT_KEY)}, '#ansicht=karte&sport=quidditch&q=x&verein=nope&zeit=jahr'), true`);
  await open('', { keep: true });
  const tampered = await choices();
  check(tampered.hash === '' && tampered.tab === 'tabelle' && tampered.zeit === 'woche' && !tampered.sports.length && await tilesAsked() === 0,
    'a tampered value gives the default: no view, search, club or unknown id is taken from it, no map tile loads', `tampered: ${JSON.stringify({ tampered, tiles: await tilesAsked() })}`);

  // --- 4. the DST end: the Tuesday training stays on Tuesday 19:00
  await open('#ansicht=kalender&sport=rugby&art=alle');
  const dst = await evaluate(`(() => {
    const day = (d) => [...document.querySelectorAll('[data-date="' + d + '"] .cal-ev')].map((c) => c.textContent);
    return { d20: day('2026-10-20'), d26: day('2026-10-26'), d27: day('2026-10-27'), d28: day('2026-10-28') };
  })()`);
  check(dst.d27.includes('19:00Training Herren') && dst.d20.includes('19:00Training Herren') && !dst.d26.some((x) => x.includes('Training Herren')) && !dst.d28.some((x) => x.includes('Training Herren')),
    'after the DST end the training is on Tuesday 27 Oct, 19:00 (and 20 Oct, 19:00 before it)', `DST days: ${JSON.stringify(dst)}`);
  // 00:30 in Bonn = 19:30 the day before in New York: the night run belongs to Saturday 31 Oct.
  await open('#ansicht=kalender&art=alle');
  const night = await evaluate(`(() => {
    const at = (d) => [...document.querySelectorAll('[data-date="' + d + '"] .cal-ev')].map((c) => c.textContent).filter((x) => x.includes('Mitternachtslauf'));
    return { d30: at('2026-10-30'), d31: at('2026-10-31') };
  })()`);
  await open('#q=Mitternachtslauf&art=alle&zeit=alle');
  const nightRow = await evaluate(`({ date: document.querySelector('#table tbody tr .col-datum .date')?.textContent, time: document.querySelector('#table tbody tr .col-zeit .time')?.textContent })`);
  check(night.d30.length === 0 && night.d31.join() === '00:30Mitternachtslauf durch die Rheinaue' && nightRow.date === 'Sa., 31. Okt.' && nightRow.time === '00:30–02:00',
    'a 00:30 Bonn date stays on its Bonn day in New York (calendar and table)', `night probe: ${JSON.stringify({ night, nightRow })}`);
  await open('#ansicht=kalender&sport=rugby&art=alle');
  const busy = await evaluate(`(() => { const b = document.querySelector('[data-date="2026-10-17"]'); return { chips: b.querySelectorAll('.cal-ev').length, more: b.querySelector('.cal-more')?.textContent }; })()`);
  await open('#ansicht=kalender&art=alle&ort=alle');
  const busyAll = await evaluate(`(() => { const b = document.querySelector('[data-date="2026-10-17"]'); return { chips: b.querySelectorAll('.cal-ev').length, more: b.querySelector('.cal-more')?.textContent }; })()`);
  check(busyAll.chips === 3 && busyAll.more === '+1 weitere' && busy.chips === 1, 'a day with four dates shows three chips and "+1 weitere"', `busy day: ${JSON.stringify({ busy, busyAll })}`);
  await evaluate(`document.querySelector('[data-date="2026-10-26"]').click(), true`);
  await settle();
  const dayList = await evaluate(`({ title: document.querySelector('.cal-list-title').textContent, items: [...document.querySelectorAll('.cal-list .card .title')].map((x) => x.textContent) })`);
  check(dayList.title === 'Montag, 26. Oktober 2026' && dayList.items.some((x) => x.startsWith('Herbst: Fußballcamp')), 'a day click lists that day (the camp on its first day)', `day list: ${JSON.stringify(dayList)}`);

  // --- 4b. the calendar keeps the keyboard focus through its rebuilds; its title is one node, a live region
  const calNow = () => evaluate(`(() => { const a = document.activeElement; const t = document.querySelector('.cal-title'); return { step: a?.dataset?.step ?? null, date: a?.dataset?.date ?? null, cls: a?.className ?? null, text: a?.textContent ?? null, title: t.textContent, kept: t.__gate === 'kept', live: t.getAttribute('aria-live'), hash: location.hash, prevOff: document.querySelector('.cal-nav [data-step="prev"]')?.disabled ?? null }; })()`);
  const press = async (sel) => { await evaluate(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); b?.focus(); b?.click(); return true; })()`); await settle(); return calNow(); };
  await evaluate(`document.querySelector('.cal-title').__gate = 'kept', true`);
  const monthHead = await press('.cal-list [data-month-list]');
  check(monthHead.cls === 'cal-list-title' && monthHead.text === 'Termine im Oktober', '"Ganzen Oktober zeigen" hands the focus to the heading of the month\'s list', `month list: ${JSON.stringify(monthHead)}`);
  const stepNext = await press('.cal-nav [data-step="next"]');
  const stepPrev = await press('.cal-nav [data-step="prev"]');
  const atEdge = await press('.cal-nav [data-step="prev"]');
  check(stepNext.step === 'next' && stepNext.title === 'November 2026' && stepPrev.step === 'prev' && stepPrev.title === 'Oktober 2026'
    && atEdge.title === 'September 2026' && atEdge.prevOff && atEdge.step === 'next' && atEdge.kept && atEdge.live === 'polite',
    'a month step keeps the focus on its button, at the window\'s edge the other step takes it; the title stays one live node', `month steps: ${JSON.stringify({ stepNext, stepPrev, atEdge })}`);
  // The arrow keys: beyond the window nothing moves, inside it the next month opens on the day they reached.
  await evaluate(`document.querySelector('.cal-grid .cal-day').focus(), true`);
  const firstDay = await evaluate(`document.activeElement.dataset.date ?? null`);
  await key('ArrowUp', 38);
  await settle();
  const beyond = await calNow();
  await evaluate(`[...document.querySelectorAll('.cal-grid .cal-day')].at(-1).focus(), true`);
  await key('ArrowDown', 40);
  await settle();
  const across = await calNow();
  check(firstDay === '2026-08-31' && beyond.date === firstDay && beyond.title === 'September 2026' && beyond.hash === atEdge.hash && across.date === '2026-10-18' && across.title === 'Oktober 2026',
    'an arrow key beyond the data window leaves month and focus alone; within it, it opens the next month on that day', `calendar keys: ${JSON.stringify({ firstDay, beyond, across })}`);
  await press('.cal-nav [data-step="next"]');
  const toToday = await press('.cal-nav [data-step="today"]');
  check(toToday.title === 'Oktober 2026' && toToday.date === TODAY, '"Heute" returns to this month with the focus on today', `Heute: ${JSON.stringify(toToday)}`);

  // --- 5. foreign text stays text
  await open('#q=PSV&zeit=alle');
  const xss = await evaluate(`({ text: document.querySelector('#table .col-titel .title')?.textContent ?? '', imgs: document.querySelectorAll('#table img, .cards img').length, alerts: globalThis.__alerts })`);
  check(xss.text.startsWith('<img src=x onerror=alert(1)>') && xss.imgs === 0 && xss.alerts === 0, 'an <img onerror> title renders as text, nothing executes', `xss probe: ${JSON.stringify(xss)}`);

  // --- 6. the download carries exactly what is shown
  await open('#sport=rugby&art=alle');
  const dl = await evaluate(`(async () => {
    let blob = null, name = null;
    const create = URL.createObjectURL;
    URL.createObjectURL = (b) => { blob = b; return create.call(URL, b); };
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { name = this.download; };
    document.getElementById('download').click();
    HTMLAnchorElement.prototype.click = click;
    URL.createObjectURL = create;
    const text = blob ? await blob.text() : '';
    return { name, vevents: (text.match(/BEGIN:VEVENT/g) || []).length, crlf: text.includes('\\r\\n'), rows: document.querySelectorAll('#table tbody tr').length };
  })()`);
  const subHint = await evaluate(`document.getElementById('sub-hint').textContent`);
  check(subHint === 'Das Abo enthält genau diese Auswahl – fortlaufend, nicht nur den gewählten Zeitraum.', 'the subscription hint says the feed is the view, and that it runs past the week', `sub hint: ${subHint}`);
  check(dl.name === 'sportbonnii-rugby-ohne-auswartsspiele.ics' && dl.vevents === dl.rows && dl.rows === expectRows({ sport: ['rugby'], art: [] }) && dl.crlf, `.ics download: ${dl.vevents} VEVENTs = ${dl.rows} rows, ${dl.name}`, `download: ${JSON.stringify(dl)}`);
  const sub = await evaluate(`({ hidden: document.getElementById('subscribe').hidden, webcal: document.getElementById('sub-webcal').getAttribute('href'), url: document.getElementById('sub-url').value })`);
  check(!sub.hidden && sub.webcal === `webcal://127.0.0.1:${httpPort}/data/ics/sport-rugby_ohne-jugend_ohne-auswaerts.ics` && sub.url === `${BASE}data/ics/sport-rugby_ohne-jugend_ohne-auswaerts.ics`, 'one sport offers the feed of its view (no youth, no away games), derived from the page location', `subscribe: ${JSON.stringify(sub)}`);
  // The file name says which side it holds: games only, or everything but the other side's games.
  const dlName = async (hash) => {
    await open(hash);
    return evaluate(`(() => { let name = null; const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { name = this.download; }; const create = URL.createObjectURL; URL.createObjectURL = () => 'blob:x'; document.getElementById('download').click(); HTMLAnchorElement.prototype.click = click; URL.createObjectURL = create; return name; })()`);
  };
  const names = [await dlName('#sport=rugby'), await dlName('#ort=auswaerts'), await dlName('#art=alle&ort=auswaerts')];
  check(JSON.stringify(names) === JSON.stringify(['sportbonnii-rugby-spiele-wettkampfe-heimspiele.ics', 'sportbonnii-spiele-wettkampfe-auswartsspiele.ics', 'sportbonnii-ohne-heimspiele.ics']),
    'the download name names the side: Heimspiele, Auswärtsspiele, ohne Heimspiele', `download names: ${JSON.stringify(names)}`);
  await open('#sport=rugby,fussball');
  const sportsHint = await evaluate(`document.getElementById('sub-hint').textContent`);
  check(sportsHint === 'Für genau diese Auswahl gibt es kein Abo. Dieses enthält mehr: Sportart gilt nur hier auf der Seite. Genau die angezeigten Termine gibt es einmalig als Datei („.ics“).', 'a feed that holds more than the two sports chosen says the sport is page-only', `sports sub hint: ${sportsHint}`);
  // A club with one sport: its feed holds exactly what the view shows, so no hint claims otherwise.
  await open('#verein=rc-bonn-rhein-sieg&sport=rugby');
  const clubHint = await evaluate(`document.getElementById('sub-hint').textContent`);
  check(/^Das Abo enthält genau diese Auswahl/.test(clubHint), 'a broader feed that holds exactly the dates of the view is called exact', `club sub hint: ${clubHint}`);
  // The subscription follows the filter: the feed of exactly the view where the pipeline writes one, else a broader one that says so.
  const offered = async (hash) => {
    await open(hash);
    return evaluate(`({ title: document.getElementById('sub-title').textContent, file: document.getElementById('sub-url').value.split('/data/ics/')[1], webcal: document.getElementById('sub-webcal').getAttribute('href').split('/data/ics/')[1],
      hint: document.getElementById('sub-hint').textContent, hidden: document.getElementById('subscribe').hidden, download: !document.getElementById('download').disabled })`);
  };
  const EXACT = /^Das Abo enthält genau diese Auswahl/;
  const BROADER = /^Für genau diese Auswahl gibt es kein Abo\. Dieses enthält mehr: /;
  const feeds = [
    ['', 'alle_ohne-jugend_heimspiele.ics', 'Heimspiele aller Vereine – ohne Jugend', EXACT, 'the default view'],
    ['#alter=jugend', 'alle_jugend_heimspiele.ics', 'Heimspiele aller Vereine – nur Jugend', EXACT, '"Jugend"'],
    ['#alter=u17', 'alle_jugend-u17_heimspiele.ics', 'Heimspiele aller Vereine – nur B-Jugend', EXACT, 'one class'],
    ['#sport=rugby&art=alle&ort=alle&alter=jugend&zeit=alle', 'sport-rugby_jugend.ics', 'Rugby: Termine – nur Jugend', EXACT, 'a sport and "Jugend"'],
    ['#art=alle&ort=alle&alter=alle&zeit=alle', 'alle.ics', 'Alle Termine aller Vereine', EXACT, 'everything'],
    ['#q=Roleber', 'alle_ohne-jugend_heimspiele.ics', 'Heimspiele aller Vereine – ohne Jugend', /Suche gilt nur hier auf der Seite\. Genau die angezeigten Termine gibt es einmalig als Datei/, 'a search'],
    ['#sport=tennis&alter=jugend', 'sport-tennis.ics', 'Alle Tennis-Termine', /Art, Spielort und Alter gelten nur hier/, 'a sport without youth dates (no such file)'],
    ['#alter=u19,u13', 'alle_jugend_heimspiele.ics', 'Heimspiele aller Vereine – nur Jugend', /Alter gilt nur hier/, 'two classes'],
    ['#alter=u17,u13', 'alle_jugend_heimspiele.ics', 'Heimspiele aller Vereine – nur Jugend', EXACT, 'two classes that are all the youth feed holds'],
  ];
  for (const [hash, file, title, hint, what] of feeds) {
    const got = await offered(hash);
    const exact = hint === EXACT;
    check(!got.hidden && got.file === file && got.webcal === file && got.title === title && hint.test(got.hint) && (exact || BROADER.test(got.hint))
      && subscription(hashState(hash), ctx, events).file === file,
    `subscription for ${what}: ${file}${exact ? '' : ' — broader, and the hint says in what'}`, `subscription ${hash || '(default)'}: ${JSON.stringify(got)}`);
  }
  const searched = await offered('#q=Roleber');
  check(searched.download, 'with a search the one-off download of the dates shown stays on offer', `download with a search: ${JSON.stringify(searched)}`);


  // --- 7. clubs
  await open('#art=alle&ort=alle&alter=alle&zeit=alle&q=Jugendturnier');
  check(await evaluate(`document.getElementById('table').textContent.includes('Uhrzeit noch offen')`), 'an unknown throw-off time is labelled in the table', 'unknown time label missing from the table');
  await open('#ansicht=kalender&art=alle&ort=alle&alter=alle&zeit=alle&monat=2026-10&q=Jugendturnier');
  check(await evaluate(`[...document.querySelectorAll('.cal-ev')].some((c) => c.textContent.includes('Uhrzeit offen'))`), 'the month calendar labels an unknown throw-off time', 'unknown time label missing from the calendar');
  await open('#ansicht=vereine');
  check(await evaluate(`document.querySelector('table.sources').textContent.includes('Spielplan reicht nur bis 2026-11-06')`), 'source warnings are visible in the club directory', 'source warning missing');
  const dirInfo = await evaluate(`({ result: document.getElementById('result').textContent, cards: document.querySelectorAll('.club').length, sources: document.querySelectorAll('table.sources tbody tr').length, zeit: document.getElementById('zeit-field').hidden, kind: document.getElementById('kind-field').hidden, actions: document.getElementById('view-actions').hidden })`);
  check(dirInfo.result === `${clubs.length} Vereine` && dirInfo.cards >= clubs.length && dirInfo.sources === 5 && dirInfo.zeit && dirInfo.kind && dirInfo.actions, `club directory: ${clubs.length} clubs, 5 sources listed, no range or kind filter`, `clubs: ${JSON.stringify(dirInfo)}`);
  // Venues sit on the club card as OpenStreetMap links: the mapped object when the registry names one, else a marker; the prefix says what the venue is for.
  const venues = await evaluate(`(() => {
    const links = (name) => { const card = [...document.querySelectorAll('.club')].find((c) => c.querySelector('.club-name').textContent === name); return [...(card?.querySelectorAll('.club-venues a.club-venue') ?? [])].map((a) => [a.textContent, a.getAttribute('href'), a.rel, a.title]); };
    return { gamecocks: links('Bonn Gamecocks'), rugby: links('Rugby Club Bonn-Rhein-Sieg'), roleber: links('BSV Roleber'), none: links('Bonner SC') };
  })()`);
  check(JSON.stringify(venues) === JSON.stringify({
    gamecocks: [
      ['📍 Spiele: Sportpark Pennenfeld', 'https://www.openstreetmap.org/way/26839678', 'noopener', 'Sportpark Pennenfeld, Mallwitzstraße, 53177 Bonn – in OpenStreetMap öffnen'],
      ['📍 Training: Sportplatz Brüser Berg', 'https://www.openstreetmap.org/?mlat=50.7029&mlon=7.04837#map=18/50.7029/7.04837', 'noopener', 'Sportplatz Brüser Berg, Schießstandweg 25, 53125 Bonn – in OpenStreetMap öffnen'],
    ],
    rugby: [['📍 Rugbyplatz Rheinaue', 'https://www.openstreetmap.org/way/123977272', 'noopener', 'Rugbyplatz Rheinaue, Martin-Luther-King-Str. 22, 53175 Bonn – in OpenStreetMap öffnen']],
    roleber: [['📍 Sportplatz Roleber', 'https://www.openstreetmap.org/way/50752096', 'noopener', 'Sportplatz Roleber, Siebengebirgsstraße 181, 53229 Bonn – in OpenStreetMap öffnen']],
    none: [],
  }), 'club cards link their venues to OpenStreetMap (object or marker, "Spiele:"/"Training:" prefix, none without venues)', `venues: ${JSON.stringify(venues)}`);
  // The "Neues zuletzt" column shows status.json's `changed` as a short date, a dash without one (the two disabled sources).
  const newsCol = await evaluate(`(() => { const th = [...document.querySelectorAll('table.sources thead th')].map((t) => t.textContent); const i = th.indexOf('Neues zuletzt'); return { i, cells: [...document.querySelectorAll('table.sources tbody tr')].map((tr) => [tr.children[0].textContent, tr.children[i]?.textContent]) }; })()`);
  const jetzt = newsCol.cells.find(([name]) => name === 'bonn.jetzt')?.[1];
  check(newsCol.i === 4 && jetzt === 'Mo., 12. Okt.' && newsCol.cells.filter(([, c]) => c === '–').length === 2 && newsCol.cells.filter(([, c]) => /^\w{2}\., \d{1,2}\. /.test(c)).length === 3, 'sources table: "Neues zuletzt" shows the changed date (bonn.jetzt: Mo., 12. Okt.), a dash for disabled sources', `news column: ${JSON.stringify(newsCol)}`);
  await evaluate(`document.querySelector('[data-show-club="bsv-roleber"]').click(), true`);
  await settle();
  check(await evaluate(`location.hash === '#art=alle&ort=alle&alter=alle&verein=bsv-roleber&zeit=alle' && document.getElementById('f-club').value === 'BSV Roleber'`) && await rows() === expectRows({ verein: 'bsv-roleber', art: [], ort: 'alle', alter: 'alle', zeit: 'alle' }), '"Termine" on a club card filters the table to all its dates', `club jump: ${await evaluate('location.hash')}`);
  // The footer's „Quellen“ leads to the sources at the end of the directory, from any view; Back returns.
  await open();
  await clickAt(`document.getElementById('footer-sources')`);
  const landed = await evaluate(`(() => { const h = document.getElementById('quellen'); const r = h?.getBoundingClientRect(); return { hash: location.hash, tab: ${tabNow}, focus: document.activeElement?.id, text: h?.textContent, top: r ? Math.round(r.top) : null, height: innerHeight }; })()`);
  // Back is a traversal: the page hears of it in a later task.
  await evaluate(`history.back(), true`);
  await waitFor(`${tabNow} !== 'vereine'`, 'Back to leave the club directory');
  const returned = await evaluate(`({ hash: location.hash, tab: ${tabNow} })`);
  check(landed.hash === '#ansicht=vereine' && landed.tab === 'vereine' && landed.focus === 'quellen' && landed.text === 'Quellen und ihr Zustand' && landed.top >= 0 && landed.top < landed.height
    && returned.hash === '' && returned.tab === 'tabelle',
    'the footer\'s "Quellen" opens the club directory at its sources, heading focused and in view; Back returns to the table', `footer sources: ${JSON.stringify({ landed, returned })}`);

  // --- 7a. the tabs: the arrow keys move the focus, a view opens on Enter (or Space, or a click)
  await open();
  await evaluate(`document.getElementById('tab-tabelle').focus(), true`);
  for (let i = 0; i < 3; i++) await key('ArrowRight', 39);
  await settle();
  const tabsNow = () => evaluate(`({ focus: document.activeElement?.id, view: ${tabNow}, hash: location.hash, order: [...document.querySelectorAll('[role=tab]')].filter((t) => t.tabIndex === 0).map((t) => t.id).join() })`);
  const walked = await tabsNow();
  check(walked.focus === 'tab-vereine' && walked.view === 'tabelle' && walked.hash === '' && walked.order === 'tab-vereine' && await tilesAsked() === 0,
    'the arrow keys walk the tabs without opening one: past the Karte, no tile is requested', `tabs after three arrows: ${JSON.stringify({ walked, tiles: await tilesAsked() })}`);
  await key('ArrowRight', 39);
  const wrapped = await tabsNow();
  await key('End', 35);
  await key('Enter', 13, '\r');
  await settle();
  const entered = await tabsNow();
  check(wrapped.focus === 'tab-tabelle' && wrapped.view === 'tabelle' && entered.focus === 'tab-vereine' && entered.view === 'vereine' && entered.hash === '#ansicht=vereine' && entered.order === 'tab-vereine',
    'the arrows wrap around; Enter opens the focused tab', `tabs: ${JSON.stringify({ wrapped, entered })}`);

  // --- 7b. the map: venues with their dates, tiles only once it is open
  check(await tilesAsked() === 0, 'no map tile is requested before the Karte tab opens', `tiles before the map: ${await tilesAsked()}`);
  // A place in the table that is a club venue opens the Karte there.
  await open();
  await evaluate(`document.querySelector('#table tbody .col-ort [data-place="rc-bonn-rhein-sieg/0"]').click(), true`);
  await settle();
  const atPlace = await evaluate(`({ hash: location.hash, tab: document.querySelector('[role=tab][aria-selected=true]').dataset.view, pressed: document.querySelector('#map [data-marker="rc-bonn-rhein-sieg/0"]')?.getAttribute('aria-pressed'), focused: document.activeElement?.dataset?.marker, title: document.querySelector('.map-panel-title')?.textContent })`);
  check(atPlace.hash === '#ansicht=karte' && atPlace.tab === 'karte' && atPlace.pressed === 'true' && atPlace.focused === 'rc-bonn-rhein-sieg/0' && atPlace.title === 'Rugbyplatz Rheinaue',
    'a place opens the Karte at its venue, the marker pressed and focused', `place → map: ${JSON.stringify(atPlace)}`);
  await open('#ansicht=karte');
  await waitFor(`document.querySelectorAll('#map .map-tile').length > 0 && [...document.querySelectorAll('#map .map-tile')].every((i) => i.complete)`, 'the map\'s tiles to load', 6000);
  const every = { ...defaultState() };
  const { places } = mapPlaces(applyFilters(events, every, ctx), clubs, every);
  const mapInfo = await evaluate(`({
    markers: [...document.querySelectorAll('#map .map-marker')].map((b) => [b.dataset.marker, b.textContent, b.getAttribute('aria-label')]),
    tiles: [...document.querySelectorAll('#map .map-tile')].map((i) => [i.getAttribute('src'), i.naturalWidth]),
    list: document.querySelectorAll('#map .map-list-item').length,
    result: document.getElementById('result').textContent,
    zeit: document.getElementById('zeit-field').hidden, kind: document.getElementById('kind-field').hidden, actions: document.getElementById('view-actions').hidden,
    attrib: document.querySelector('#map .map-attrib a')?.getAttribute('href'),
  })`);
  const wantMarkers = places.map((p) => [p.id, p.events.length ? String(p.events.length) : '']);
  const located = places.reduce((n, p) => n + p.events.length, 0);
  check(JSON.stringify(mapInfo.markers.map(([id, n]) => [id, n])) === JSON.stringify(wantMarkers) && mapInfo.list === places.length
    && mapInfo.result === `${located} ${located === 1 ? 'Termin' : 'Termine'} auf der Karte` && !mapInfo.zeit && !mapInfo.kind && mapInfo.actions
    && mapInfo.attrib === 'https://www.openstreetmap.org/copyright',
  `map: ${places.length} venue markers with the dates map.js computes (${located} on the map), filters shown, OSM attribution`, `map: ${JSON.stringify({ mapInfo, wantMarkers, located })}`);
  check(mapInfo.tiles.length > 0 && mapInfo.tiles.every(([src, w]) => src.startsWith(TILE_URL) && /\/\d+\/\d+\/\d+\.png$/.test(src) && w === 1),
    `${mapInfo.tiles.length} tiles from tile.openstreetmap.org (answered locally)`, `tiles: ${JSON.stringify(mapInfo.tiles.slice(0, 4))}`);
  // A marker opens its venue: name, club, the next dates.
  const roleber = places.find((p) => p.id === 'bsv-roleber/0');
  const quiet = await evaluate(`(() => { const t = document.querySelector('#map .map-panel-title'); const s = document.querySelector('#map .map-panel [role=status]'); if (s) s.__gate = 'kept'; return { hidden: t ? t.closest('[hidden]') !== null : null, text: t?.textContent ?? null, status: s ? { text: s.textContent, shown: s.closest('[hidden]') === null } : null, hint: document.querySelector('#map .map-hint')?.textContent ?? null }; })()`);
  await evaluate(`document.querySelector('#map [data-marker="bsv-roleber/0"]').click(), true`);
  await settle();
  const panel = await evaluate(`({ title: document.querySelector('.map-panel-title')?.textContent, club: document.querySelector('.map-panel-where [data-club]')?.textContent, dates: [...document.querySelectorAll('.map-dates .card .title')].map((x) => x.textContent), pressed: document.querySelector('#map [data-marker="bsv-roleber/0"]').getAttribute('aria-pressed') })`);
  check(panel.title === 'Sportplatz Roleber' && panel.club === 'BSV Roleber' && panel.pressed === 'true' && panel.dates.length === Math.min(5, roleber.events.length) && panel.dates.every((d, i) => d.startsWith(roleber.events[i].title)),
    `a marker opens its venue with its ${panel.dates.length} next dates`, `panel: ${JSON.stringify({ panel, want: roleber.events.map((e) => e.title) })}`);
  // Picking a place from the list keeps the keyboard focus on it.
  await evaluate(`(() => { const b = document.querySelector('#map [data-place="rc-bonn-rhein-sieg/0"]'); b.focus(); b.click(); return true; })()`);
  await settle();
  const kept = await evaluate(`({ focus: document.activeElement?.dataset?.place, title: document.querySelector('.map-panel-title')?.textContent })`);
  check(kept.focus === 'rc-bonn-rhein-sieg/0' && kept.title === 'Rugbyplatz Rheinaue', 'choosing a place in the list keeps the focus on it', `focus after pick: ${JSON.stringify(kept)}`);
  // Only the venue's name is announced, by a status line that was there (empty, never hidden) before any venue was chosen; the panel and its title are not live.
  const live = await evaluate(`(() => { const s = document.querySelector('#map .map-panel [role=status]'); return { kept: s?.__gate === 'kept', text: s?.textContent ?? null, shown: s ? s.closest('[hidden]') === null : null, around: document.querySelectorAll('#map .map-panel[aria-live], #map .map-panel [aria-live]').length }; })()`);
  check(quiet.hidden && quiet.text === '' && quiet.hint && quiet.status?.text === '' && quiet.status.shown && live.kept && live.text === 'Rugbyplatz Rheinaue' && live.shown && live.around === 0,
    'the venue name is the map panel\'s only live text, in a status line that stays one node and is never hidden', `map live region: ${JSON.stringify({ quiet, live })}`);
  await evaluate(`document.querySelector('#map [data-marker="bsv-roleber/0"]').click(), true`);
  await settle();
  // Zoom and drag move the map.
  const zOf = () => evaluate(`Math.max(...[...document.querySelectorAll('#map .map-tile')].map((i) => Number(i.getAttribute('src').split('/').at(-3))))`);
  const z0 = await zOf();
  await evaluate(`document.querySelector('#map .map-zoom-in').click(), true`);
  await settle();
  const z1 = await zOf();
  const markerAt = () => evaluate(`document.querySelector('#map [data-marker="bsv-roleber/0"]').getBoundingClientRect().x`);
  await rest(`document.querySelector('#map .map')`, { centre: true });
  const box = await evaluate(`(() => { const r = document.querySelector('#map .map').getBoundingClientRect(); return { x: r.x + 60, y: r.y + 80 }; })()`);
  const x0 = await markerAt();
  await t.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  for (let i = 1; i <= 5; i++) await t.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + i * 20, y: box.y, button: 'left', buttons: 1 });
  await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x + 100, y: box.y, button: 'left', clickCount: 1 });
  await settle();
  const x1 = await markerAt();
  check(z1 === z0 + 1 && Math.abs(x1 - x0 - 100) <= 2, `zoom in loads z${z1} tiles; a 100 px drag moves the markers by ${Math.round(x1 - x0)} px`, `zoom/drag: z ${z0}→${z1}, marker ${x0}→${x1}`);
  // A marker off the box leaves the tab order; one inside stays in it.
  const tabs = await evaluate(`(() => { const r = document.querySelector('#map .map').getBoundingClientRect(); return [...document.querySelectorAll('#map .map-marker')].map((b) => { const m = b.getBoundingClientRect(); const x = m.x + m.width / 2, y = m.y + m.height / 2; const d = Math.min(x - r.left, r.right - x, y - r.top, r.bottom - y); return [Math.round(d), b.tabIndex]; }); })()`);
  check(tabs.some(([d]) => d < -2) && tabs.every(([d, i]) => (d < -2 ? i === -1 : d > 2 ? i === 0 : true)),
    `after zooming in, ${tabs.filter(([, i]) => i === -1).length} of ${tabs.length} markers off the box are out of the tab order`, `marker tab order: ${JSON.stringify(tabs)}`);
  // At the closest zoom a wheel step further in scrolls the page; a step out zooms the map.
  const wheelAtMax = await evaluate(`(() => { const m = document.querySelector('#map .map'); const zin = m.querySelector('.map-zoom-in'); while (!zin.disabled) zin.click(); const r = m.getBoundingClientRect(); const wheel = (deltaY) => { const ev = new WheelEvent('wheel', { deltaY, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, bubbles: true, cancelable: true }); m.dispatchEvent(ev); return ev.defaultPrevented; }; return { inward: wheel(-100), outward: wheel(100), zoomOut: zin.disabled }; })()`);
  check(!wheelAtMax.inward && wheelAtMax.outward && !wheelAtMax.zoomOut, 'at the closest zoom the wheel scrolls the page; a step out still zooms the map', `wheel at max zoom: ${JSON.stringify(wheelAtMax)}`);
  // At the farthest zoom too; a pinch (ctrl) or a sideways swipe never reaches the page; a throttled step is still the map's.
  const wheelMore = await evaluate(`(() => { const m = document.querySelector('#map .map'); const zout = m.querySelector('.map-zoom-out'); while (!zout.disabled) zout.click(); const r = m.getBoundingClientRect(); const wheel = (o) => { const ev = new WheelEvent('wheel', { clientX: r.x + r.width / 2, clientY: r.y + r.height / 2, bubbles: true, cancelable: true, ...o }); m.dispatchEvent(ev); return ev.defaultPrevented; }; const out = { outward: wheel({ deltaY: 100 }), pinch: wheel({ deltaY: 100, ctrlKey: true }), sideways: wheel({ deltaX: 100 }), inward: wheel({ deltaY: -100 }), throttled: wheel({ deltaY: -100 }) }; return { ...out, zoomOut: zout.disabled }; })()`);
  // The pinch took the step, so the step in right after it is throttled: the map keeps it, the zoom stays.
  check(!wheelMore.outward && wheelMore.pinch && wheelMore.sideways && wheelMore.inward && wheelMore.throttled && wheelMore.zoomOut,
    'at the farthest zoom the wheel scrolls the page; pinch, sideways and throttled steps stay on the map', `wheel at min zoom: ${JSON.stringify(wheelMore)}`);
  // A right-button drag does not move the map; nor does a move after the pointer capture is lost; the box never scrolls.
  const box2 = await evaluate(`(() => { const r = document.querySelector('#map .map').getBoundingClientRect(); return { x: r.x + 60, y: r.y + 80 }; })()`);
  const mx0 = await markerAt();
  await t.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box2.x, y: box2.y, button: 'right', clickCount: 1 });
  for (let i = 1; i <= 3; i++) await t.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box2.x + i * 20, y: box2.y, button: 'right', buttons: 2 });
  await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box2.x + 60, y: box2.y, button: 'right', clickCount: 1 });
  await settle();
  const mx1 = await markerAt();
  await evaluate(`(() => { document.querySelector('#map .map').addEventListener('pointerdown', (e) => { globalThis.__pid = e.pointerId; }, { once: true }); return true; })()`);
  await t.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box2.x, y: box2.y, button: 'left', clickCount: 1 });
  // Headless Chrome fires no lostpointercapture after releasePointerCapture over CDP, so the loss is dispatched.
  const released = await evaluate(`(() => { const m = document.querySelector('#map .map'); m.dispatchEvent(new PointerEvent('lostpointercapture', { pointerId: globalThis.__pid })); return globalThis.__pid; })()`);
  for (let i = 1; i <= 3; i++) await t.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box2.x + i * 20, y: box2.y, button: 'left', buttons: 1 });
  await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box2.x + 60, y: box2.y, button: 'left', clickCount: 1 });
  await settle();
  const mx2 = await markerAt();
  const scrolled = await evaluate(`new Promise((done) => { const m = document.querySelector('#map .map'); m.scrollTop = 40; m.scrollLeft = 40; requestAnimationFrame(() => requestAnimationFrame(() => done([m.scrollTop, m.scrollLeft, m.scrollHeight > m.clientHeight || m.scrollWidth > m.clientWidth]))); })`);
  check(Math.abs(mx1 - mx0) <= 1 && Math.abs(mx2 - mx0) <= 1 && scrolled[0] === 0 && scrolled[1] === 0 && scrolled[2],
    'a right drag and a move after the capture is lost leave the map; the box itself never scrolls', `pointer guards: marker ${mx0}→${mx1}→${mx2}, released ${released}, scroll ${JSON.stringify(scrolled)}`);
  await evaluate(`document.querySelector('.map-panel-where [data-club]').click(), true`);
  await settle();
  check(await evaluate(`location.hash`) === '#art=alle&ort=alle&alter=alle&verein=bsv-roleber&zeit=alle' && await rows() === expectRows({ verein: 'bsv-roleber', art: [], ort: 'alle', alter: 'alle', zeit: 'alle' }), 'the club in the panel opens all its dates in the table', `map club jump: ${await evaluate('location.hash')}`);
  await open('#ansicht=karte&sport=rugby&ort=auswaerts');
  const rugbyAway = await evaluate(`[...document.querySelectorAll('#map .map-marker')].map((b) => [b.dataset.marker, b.textContent])`);
  check(JSON.stringify(rugbyAway) === JSON.stringify([['rc-bonn-rhein-sieg/0', '']]), 'the filters narrow the map (rugby, away: the venue without dates)', `rugby away: ${JSON.stringify(rugbyAway)}`);
  // A map the filters leave without any date offers the hidden ones like the table does; they open in the table.
  await open('#ansicht=karte&verein=bonn-gamecocks');
  const gcMap = await evaluate(`({ markers: document.querySelectorAll('#map .map-marker').length, hidden: document.querySelector('#map .map-panel .empty-hidden')?.textContent ?? null, actions: [...document.querySelectorAll('#map .map-panel .empty-actions button')].map((b) => b.textContent) })`);
  await evaluate(`(() => { const b = document.querySelector('#map [data-unfiltered]'); b?.focus(); b?.click(); return true; })()`);
  await settle();
  const gcTable = await evaluate(`({ hash: location.hash, tab: ${tabNow}, focus: document.activeElement?.id })`);
  check(gcMap.markers === 2 && gcMap.hidden === '1 Termin ist durch Filter ausgeblendet.' && gcMap.actions.join('|') === '1 Termin von Bonn Gamecocks zeigen|Filter zurücksetzen'
    && gcTable.hash === '#art=alle&ort=alle&alter=alle&verein=bonn-gamecocks&zeit=alle' && gcTable.tab === 'tabelle' && gcTable.focus === 'tab-tabelle' && await rows() === gcAll,
    'a map the filters empty says how many dates they hide; its button opens them in the table, focus on the tab', `empty map: ${JSON.stringify({ gcMap, gcTable })}`);

  // --- 8. phone width: cards and agenda
  await t.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await open();
  const phone = await evaluate(`({ table: getComputedStyle(document.querySelector('.table-wrap')).display, cards: document.querySelectorAll('.cards .card').length, overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
  check(phone.table === 'none' && phone.cards === expectRows({}) && !phone.overflow, `390 px: ${phone.cards} cards instead of the table, no horizontal overflow`, `phone table: ${JSON.stringify(phone)}`);
  // "Abonnieren" opens a panel that hangs off its button on a wide screen; here it spans the row instead of leaving the screen.
  await clickAt(`document.querySelector('#subscribe > summary')`);
  const subPanel = await evaluate(`(() => { const d = document.getElementById('subscribe'); const r = d.querySelector('.subscribe-panel').getBoundingClientRect();
    return { open: d.open, left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), screen: innerWidth, page: document.documentElement.scrollWidth }; })()`);
  check(subPanel.open && subPanel.width > 0 && subPanel.left >= 0 && subPanel.right <= subPanel.screen && subPanel.page <= subPanel.screen,
    `390 px: the subscribe panel opens within the screen (${subPanel.left}–${subPanel.right} of ${subPanel.screen} px)`, `phone subscribe panel: ${JSON.stringify(subPanel)}`);
  await open('#ansicht=kalender');
  const agenda = await evaluate(`({ chips: getComputedStyle(document.querySelector('.cal-evs')).display, dots: getComputedStyle(document.querySelector('.cal-dots')).display, agenda: document.querySelectorAll('.agenda .card').length, overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
  check(agenda.chips === 'none' && agenda.dots === 'flex' && agenda.agenda > 0 && !agenda.overflow, `390 px: the grid shows dots, the agenda lists ${agenda.agenda} dates`, `phone calendar: ${JSON.stringify(agenda)}`);
  await open('#ansicht=karte');
  await waitFor(`document.querySelectorAll('#map .map-tile').length > 0`, 'the phone map to draw its tiles', 6000);
  const phoneMap = await evaluate(`({ w: document.querySelector('#map .map').getBoundingClientRect().width, markers: document.querySelectorAll('#map .map-marker').length, overflow: document.documentElement.scrollWidth > innerWidth + 1 })`);
  check(phoneMap.w > 300 && phoneMap.markers > 0 && !phoneMap.overflow, `390 px: the map spans ${Math.round(phoneMap.w)} px, no horizontal overflow`, `phone map: ${JSON.stringify(phoneMap)}`);
  // --- 8a. „Auch in Bonn“: above the list, the next date of each sport the list does not hold — at every width
  const wantAlso = alsoInBonn(events, defaultState(), ctx, applyFilters(events, defaultState(), ctx));
  // What the first paint shows: measured in the page the moment it calls itself ready (a microtask after the first
  // render, before the browser paints), and again once everything is in. The strip must be there from the start —
  // one that came a frame later would push every painted row down.
  const firstRow = `[...document.querySelectorAll('#table tbody tr, #table .card')].find((n) => n.getClientRects().length)`;
  const placed = `({ strip: !document.getElementById('also').hidden && document.querySelectorAll('#also .also-item').length, row: Math.round((${firstRow})?.getBoundingClientRect().top * 10) / 10 + scrollY })`;
  const probeId = (await t.send('Page.addScriptToEvaluateOnNewDocument', { source: `new MutationObserver((_, o) => {
    if (!document.body?.classList.contains('is-ready')) return;
    o.disconnect();
    window.__firstPaint = ${placed};
  }).observe(document, { attributes: true, subtree: true, attributeFilter: ['class'] });` })).identifier;
  for (const width of [320, 390, 820, 1000, 1100, 1280]) { // 1280: the first width here at which the row has room for more entries than there are
    await t.send('Emulation.setDeviceMetricsOverride', width < 600 ? { width, height: 844, deviceScaleFactor: 2, mobile: true } : { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await open();
    await settle();
    const strip = await evaluate(`(() => { const box = document.getElementById('also'); const w = document.documentElement.clientWidth; const items = [...box.querySelectorAll('.also-item')];
      const row = box.querySelector('.also-list'); const list = document.getElementById('view-tabelle').getBoundingClientRect(); const r = box.getBoundingClientRect();
      const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
      const tops = new Set(items.map((a) => Math.round(a.getBoundingClientRect().top)));
      return { hidden: box.hidden, tag: box.localName, live: box.closest('[aria-live], [role=status]') !== null || box.querySelector('[aria-live], [role=status]') !== null,
        title: box.querySelector('h2').textContent, labelled: box.getAttribute('aria-labelledby') === box.querySelector('h2').id, sports: items.map((a) => a.dataset.sport),
        texts: items.map((a) => [...a.children].map((c) => c.textContent)), coloured: items.every((a) => a.style.getPropertyValue('--sport') !== ''), links: items.every((a) => a.tabIndex === 0 && a.getAttribute('href').startsWith('#sport=')),
        // An entry's own text never spills out of it; the entries stand within the screen, or — one row on a phone — within the row that scrolls.
        spilt: items.filter((a) => a.scrollWidth > a.clientWidth + 1 || a.scrollHeight > a.clientHeight + 1).length,
        out: items.filter((a) => { const q = a.getBoundingClientRect(); return q.left < -1 || q.right > w + 1; }).length,
        // Wider than a phone the entries share the row: a third of it each, from 1000 px all in one row with no room left over (but for entries at their cap of 22rem).
        widths: items.map((a) => Math.round(a.getBoundingClientRect().width)), third: Math.round((row.clientWidth - 16) / 3), cap: 22 * parseFloat(getComputedStyle(document.documentElement).fontSize),
        free: Math.round(row.getBoundingClientRect().right - Math.max(...items.map((a) => a.getBoundingClientRect().right))),
        rows: tops.size, scrolls: row.scrollWidth > row.clientWidth + 1, firstIn: items[0].getBoundingClientRect().left >= 0 && items[0].getBoundingClientRect().right <= w + 1,
        order: before(document.getElementById('filters') ?? document.querySelector('.filters'), box) && before(document.getElementById('result'), box) && before(box, document.getElementById('table')),
        above: r.bottom <= list.top + 1 && r.top >= document.querySelector('.view-bar').getBoundingClientRect().bottom - 1, height: Math.round(r.height),
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        first: window.__firstPaint, now: ${placed} }; })()`);
    const first = wantAlso[0];
    const phone = width <= 640;
    const shared = phone || (width >= 1000
      ? strip.rows === 1 && (strip.free <= 1 || strip.widths.every((w) => w >= strip.cap - 1))
      : strip.rows <= 2 && strip.widths.every((w) => Math.abs(w - strip.third) <= 1));
    check(!strip.hidden && strip.tag === 'aside' && !strip.live && strip.title === 'Auch in Bonn' && strip.labelled && strip.sports.join() === wantAlso.map((x) => x.sport).join() && strip.sports.length > 0 && strip.coloured && strip.links
      && strip.texts[0][0] === ctx.sportsById.get(first.sport).label && strip.texts[0][1] === first.event.title && strip.texts[0][2].includes(ctx.clubsById.get(first.event.club)?.name ?? '')
      && strip.spilt === 0 && (phone ? strip.rows === 1 && strip.firstIn : strip.out === 0 && !strip.scrolls) && strip.order && strip.above && !strip.overflow && shared,
    `${width} px: „Auch in Bonn“ names ${strip.sports.length} sports (${strip.sports.join(', ')}) above the list and after the count, rarest first, ${phone ? `one row${strip.scrolls ? ' that scrolls in itself' : ''}` : `${strip.rows} row(s) within the screen, entries ${strip.widths[0]} px wide`}, ${strip.height} px high, the page not wider than the screen`, `${width} px also: ${JSON.stringify(strip)}`);
    check(strip.first && strip.first.strip === wantAlso.length && strip.now.strip === wantAlso.length && Math.abs(strip.first.row - strip.now.row) <= 0.5,
      `${width} px: the strip is in the first paint, and the first row stays where that paint put it (${strip.now.row} px)`, `${width} px first paint: ${JSON.stringify({ first: strip.first, now: strip.now })}`);
  }
  await t.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: probeId });
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await open();
  await evaluate(`document.querySelector('#also .also-item').focus(), true`);
  const alsoFocus = await evaluate(`document.activeElement?.dataset?.sport ?? null`);
  await clickAt(`document.querySelector('#also .also-item')`);
  const went = await evaluate(`({ hash: location.hash, hidden: document.getElementById('also').hidden, focus: document.activeElement?.id ?? null, rows: document.querySelectorAll('#table tbody tr').length })`);
  check(alsoFocus === wantAlso[0].sport && went.hash === `#sport=${wantAlso[0].sport}&art=alle&ort=alle&zeit=alle` && went.hidden && went.focus === 'result' && went.rows === expectRows({ sport: [wantAlso[0].sport], art: [], ort: 'alle', zeit: 'alle' }) && went.rows > 0,
    `an entry is a link the keyboard reaches; it opens the sport's ${went.rows} date(s) of every kind (${went.hash}), the strip goes, focus on the count`, `also click: ${JSON.stringify({ alsoFocus, went })}`);
  const noStrip = [];
  for (const hash of ['#sport=rugby', '#verein=bsv-roleber', '#q=lauf', '#art=alle&ort=alle&zeit=alle', '#ansicht=kalender', '#ansicht=vereine']) {
    await open(hash);
    if (!(await evaluate(`document.getElementById('also').hidden`))) noStrip.push(hash);
  }
  check(noStrip.length === 0, 'no strip with a sport, a club or a search chosen, with nothing hidden, or beside the calendar and the directory', `strip shown for: ${noStrip.join(', ')}`);
  await open('#alter=jugend');
  const youthAlso = await evaluate(`[...document.querySelectorAll('#also .also-item')].map((a) => a.dataset.sport).join()`);
  const wantYouth = alsoInBonn(events, { ...defaultState(), alter: 'jugend' }, ctx, applyFilters(events, { ...defaultState(), alter: 'jugend' }, ctx));
  check(youthAlso === wantYouth.map((x) => x.sport).join(), `the strip follows the age filter: under "Jugend" ${wantYouth.length ? wantYouth.map((x) => x.sport).join(', ') : 'nothing'}`, `youth strip: ${youthAlso}`);
  // --- 8b. between phone and desktop: cards below 1000 px, the table from there on — and its narrowest form still has room for the titles
  // Every date, so each column holds its longest text. A desktop window has a scrollbar: the page must fit beside it (clientWidth), not just the window.
  const band = async (width) => {
    await t.send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await open('#art=alle&ort=alle&zeit=alle');
    return evaluate(`(() => {
      const wrap = document.querySelector('#table .table-wrap'), table = wrap.querySelector('table'), cards = document.querySelector('#table .cards');
      const wide = (n) => Math.round(n.getBoundingClientRect().width * 10) / 10;
      return { screen: innerWidth, fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        table: getComputedStyle(wrap).display !== 'none', cards: getComputedStyle(cards).display !== 'none', rows: table.querySelectorAll('tbody tr').length, items: cards.querySelectorAll('.card').length,
        wrap: wide(wrap), tableWidth: wide(table), titel: wide(table.querySelector('thead .col-titel')), head: table.querySelector('thead .col-titel').textContent };
    })()`);
  };
  const everyDate = expectRows(ALL);
  const b820 = await band(820);
  check(b820.screen === 820 && !b820.table && b820.cards && b820.items === everyDate && b820.rows === 0 && b820.fits, `820 px: ${b820.items} cards, no table and no row built for it, no horizontal overflow`, `820 px (wanted: cards, no table, no wider than the page): ${JSON.stringify(b820)}`);
  const TITLE_MIN = 200;
  for (const width of [1000, 1100]) {
    const b = await band(width);
    check(b.screen === width && b.table && !b.cards && b.rows === everyDate && b.items === 0 && b.fits && b.tableWidth <= b.wrap + 0.5 && b.head.startsWith('Termin') && b.titel >= TITLE_MIN,
      `${width} px: the table (${b.rows} rows) fits the page, "Termin" is ${b.titel} px wide`, `${width} px (wanted: the table, no wider than the page, "Termin" at least ${TITLE_MIN} px): ${JSON.stringify(b)}`);
  }
  // Only the form CSS shows is built; the other follows on paper and when the window crosses the breakpoint, without a reload.
  const built = () => evaluate(`({ rows: document.querySelectorAll('#table tbody tr').length, cards: document.querySelectorAll('#table .cards .card').length })`);
  await t.send('Emulation.setEmulatedMedia', { media: 'print' });
  await waitFor(`document.querySelectorAll('#table .cards .card').length === ${everyDate}`, 'the cards to be built for paper');
  await t.send('Emulation.setEmulatedMedia', { media: '' });
  const paper = await built();
  await band(820);
  const narrow = await built();
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor(`document.querySelectorAll('#table tbody tr').length === ${everyDate}`, 'the rows to be built once the window is wide');
  const widened = await built();
  check(paper.rows === everyDate && paper.cards === everyDate && narrow.rows === 0 && narrow.cards === everyDate && widened.rows === everyDate && widened.cards === everyDate,
    `the form not shown is built when it is needed: ${paper.cards} cards for paper, ${widened.rows} rows after widening an 820 px window`, `late forms: ${JSON.stringify({ paper, narrow, widened })}`);
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });

  // --- 9. stale data: three days later
  await t.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: initId });
  initId = (await t.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript(NOW + 3 * 86_400_000) })).identifier;
  await open();
  check(await evaluate(`!document.getElementById('stale').hidden && document.getElementById('stale').textContent.includes('14. Okt.')`), 'data older than 48 h raises the stale banner', `stale banner: ${await evaluate(`document.getElementById('stale').outerHTML`)}`);

  // --- 10. fresh check, but no source answered: the page says so
  await t.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: initId });
  initId = (await t.send('Page.addScriptToEvaluateOnNewDocument', { source: initScript(NOW) })).identifier;
  const metaPath = join(dir, 'data', 'meta.json');
  const meta = await readFile(metaPath, 'utf8');
  await writeFile(metaPath, meta.replace(/"sourcesOk": \d+/, '"sourcesOk": 0'));
  await open();
  check(await evaluate(`!document.getElementById('stale').hidden && document.getElementById('stale').textContent.includes('keine Quelle')`), 'a run in which no source answered raises the banner too', `no-source banner: ${await evaluate(`document.getElementById('stale').outerHTML`)}`);
  await writeFile(metaPath, meta);

  // --- 11. more dates than one page, and two venues on one spot (both written into the scratch copy only)
  const eventsPath = join(dir, 'data', 'events.json');
  const clubsPath = join(dir, 'data', 'clubs.json');
  const eventsText = await readFile(eventsPath, 'utf8');
  const clubsText = await readFile(clubsPath, 'utf8');
  const two = (n) => String(n).padStart(2, '0');
  const template = events.find((e) => e.title === game);
  // Ten a day through November, sorted in among the snapshot's own dates.
  const extra = Array.from({ length: PAGE + 30 }, (_, i) => {
    const at = `2026-11-${two(2 + Math.floor(i / 10))}T${two(8 + (i % 10))}`;
    return { ...template, id: `gate-${i}`, title: `Gate-Termin ${i + 1}`, start: `${at}:00:00+01:00`, end: `${at}:45:00+01:00` };
  });
  const snapshot = JSON.parse(eventsText);
  const merged = [...snapshot.events, ...extra].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  await writeFile(eventsPath, JSON.stringify({ ...snapshot, events: merged }));
  const listedAll = applyFilters(merged, { ...defaultState(), art: [], ort: 'alle', zeit: 'alle' }, ctx);
  const total = listedAll.length;
  // "Weitere … anzeigen" leaves with the click: the dates it brought are appended where it stood, the first of them focused, nothing above rebuilt.
  const moreNow = (list) => evaluate(`(() => { const items = [...document.querySelectorAll(${JSON.stringify(list)})]; const a = document.activeElement; const r = a.getBoundingClientRect(); return { items: items.length, at: items.indexOf(a.closest(${JSON.stringify(list)})), toggle: a.dataset?.detail ?? null, inView: r.top >= 0 && r.bottom <= innerHeight, scrollY: Math.round(scrollY), kept: items[0]?.__gate === 'kept', more: document.querySelector('#table [data-more]')?.textContent ?? null }; })()`);
  const mark = (list) => evaluate(`document.querySelector(${JSON.stringify(list)}).__gate = 'kept', true`);
  await open('#art=alle&ort=alle&zeit=alle');
  const paged = await evaluate(`({ rows: document.querySelectorAll('#table tbody tr').length, more: document.querySelector('#table [data-more]')?.textContent ?? null, note: document.querySelector('#table .more-note')?.textContent ?? null, toggle: Boolean(document.querySelector('#sport-chips [data-more]')) })`);
  await mark('#table tbody tr');
  const y0 = await clickAt(`document.querySelector('#table [data-more]')`);
  // Where the page ends up, not where it passes through: what the click appended is laid out over the next frames.
  await rest(`document.activeElement`);
  const more = await moreNow('#table tbody tr');
  check(paged.rows === PAGE && paged.more === `Weitere ${total - PAGE} anzeigen` && paged.note === `${PAGE} von ${total} Terminen angezeigt` && paged.toggle
    && more.items === total && more.at === PAGE && more.toggle === listedAll[PAGE].id && more.inView && more.kept && y0 > 900 && Math.abs(more.scrollY - y0) <= 2 && more.more === null,
    `"Weitere ${total - PAGE} anzeigen" appends the rest in place: no jump (scrollY ${more.scrollY}), the rows above kept, the first new row focused`, `more: ${JSON.stringify({ paged, y0, more, total })}`);
  await t.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await open('#art=alle&ort=alle&zeit=alle');
  await mark('#table .card');
  const y1 = await clickAt(`document.querySelector('#table [data-more]')`);
  await rest(`document.activeElement`);
  const moreCards = await moreNow('#table .card');
  check(moreCards.items === total && moreCards.at === PAGE && moreCards.toggle === listedAll[PAGE].id && moreCards.inView && moreCards.kept && y1 > 900 && Math.abs(moreCards.scrollY - y1) <= 2,
    '390 px: the same among the cards, which keep their height: the first new card focused where the button stood', `more cards: ${JSON.stringify({ y1, moreCards, total })}`);
  await t.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await writeFile(eventsPath, eventsText);
  // Two clubs on one ground: their markers stand side by side, in list order, each within reach.
  const shared = JSON.parse(clubsText);
  const ground = shared.clubs.find((c) => c.id === 'rc-bonn-rhein-sieg').venues[0];
  Object.assign(shared.clubs.find((c) => c.id === 'bsv-roleber').venues[0], { lat: ground.lat, lon: ground.lon });
  await writeFile(clubsPath, JSON.stringify(shared));
  await open('#ansicht=karte');
  // The map places its markers once it knows its size (a ResizeObserver): with the first frame at the latest.
  await settle();
  const fan = await evaluate(`(() => {
    document.querySelector('#map .map').scrollIntoView({ block: 'center' });
    const at = (id) => { const n = document.querySelector('#map [data-marker="' + id + '"]'); const r = n.getBoundingClientRect(); return { n, x: r.x + r.width / 2, y: r.y + r.height / 2 }; };
    const a = at('bsv-roleber/0'), b = at('rc-bonn-rhein-sieg/0'), alone = at('bonn-gamecocks/0');
    const lone = document.querySelector('#map .map').getBoundingClientRect();
    return { dx: Math.round(b.x - a.x), dy: Math.round(b.y - a.y), left: document.elementFromPoint(a.x - 6, a.y) === a.n, right: document.elementFromPoint(b.x + 6, b.y) === b.n, markers: document.querySelectorAll('#map .map-marker').length, inBox: alone.x > lone.left && alone.x < lone.right };
  })()`);
  check(fan.dx === 16 && fan.dy === 0 && fan.left && fan.right && fan.markers === 4 && fan.inBox, 'two venues on one spot fan out: 16 px apart in list order, each one clickable', `fan-out: ${JSON.stringify(fan)}`);
  await writeFile(clubsPath, clubsText);

  // --- hygiene
  const off = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('data:') && !u.startsWith('blob:') && !(isTile(u) && served.has(u)));
  check(!off.length, `${requests.length} requests, all to the dev server or answered locally (${served.size} tiles)`, `requests beyond the dev server: ${off.join(', ')}`);
  check(!loud.length, 'no console error or warning (no CSP violation)', `console: ${loud.join(' | ')}`);
  check(!exceptions.length, 'no uncaught exception', `exceptions: ${exceptions.join(' | ')}`);
  await t.close();
} catch (e) {
  fail(`gate aborted: ${e.message}`);
} finally {
  await cleanup();
}
console.log(failures.length ? `browser gate: ${failures.length} failure(s)` : 'browser gate: all checks passed');
process.exit(failures.length ? 1 : 0);
