import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseOverview, fetchEvents, CONDITIONAL } from '../pipeline/adapters/dav.mjs';
import { normalizeEvent, buildContext } from '../pipeline/model.mjs';
import { loadRegistry } from '../pipeline/registry.mjs';
import { checkEvent } from '../pipeline/contract.mjs';

const html = readFileSync(new URL('./fixtures/dav/overview.html', import.meta.url), 'utf8');
const base = 'https://dav-bonn.de/termine/';
const activities = ['10', '11'];

test('DAV: captured activity cards give the selected climbing dates without inventing hours', async () => {
  const registry = await loadRegistry();
  const owner = registry.clubs.find((c) => c.id === 'dav-bonn');
  const source = owner.sources[0];
  const calls = [];
  const r = await fetchEvents(source, { get: async (...args) => { calls.push(args); return { body: html, url: base }; } });
  assert.equal(CONDITIONAL, true);
  assert.deepEqual(calls, [[base, { robots: false }]], 'one request, like a browser, stands for the overview');
  assert.equal(r.events.length, 3);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.partial, undefined);
  for (const raw of r.events) {
    const e = normalizeEvent(raw, { owner, source, kind: 'club', ctx: buildContext(registry), window: { from: '2026-09-01', to: '2027-11-01' } });
    assert.deepEqual(checkEvent(e), []);
    assert.equal(e.timeUnknown, true);
    assert.deepEqual(e.sports, ['klettern']);
  }
  assert.equal(r.events.at(-1).startDate, '2027-05-23');
});

test('DAV: a changed layout fails; broken dates or foreign links make the result partial', () => {
  assert.throws(() => parseOverview('<html>Error</html>', base, activities), /layout changed/);
  for (const changed of [html.replace('23.05.2027', '31.02.2027'), html.replace('href="/termine/2027-5-23/', 'href="https://foreign.example/termine/2027-5-23/')]) {
    const r = parseOverview(changed, base, activities);
    assert.equal(r.events.length, 2);
    assert.ok(r.partial);
    assert.equal(r.warnings.length, 1);
  }
});

test('DAV: the overview is read tag by tag — unclosed tags by the thousand are read once', () => {
  // The cards were cut out by a pattern that spans the page: 500 unclosed card tags (19 KB) took five seconds, 2 000
  // more than five minutes. A run of line ends between two dates was walked once per line end.
  const card = '<div class="col-6 isotope-item activity-10"><h4>Klettersteig</h4><p class="no-m">08.04.2027</p><a class="overlay-link" title="x" href="/termine/2027-4-8/klettersteig/">&nbsp;</a></div>';
  const page = (body) => `<div class="isotope-container">${body}`;
  const started = performance.now();
  for (const [piece, times] of [['<div class="isotope-item activity-10" ', 500], ['<div class="', 8_000], ['<div ', 8_000]]) {
    assert.throws(() => parseOverview(page(piece.repeat(times)), base, activities), /activity cards missing/, piece);
  }
  for (const piece of ['<h4 ', '<p class="no-m" ', '<a class="overlay-link" ', '<h4>', '<p class="no-m">']) {
    const r = parseOverview(page(card + card.replace('</div>', `${piece.repeat(16_000)}</div>`)), base, activities);
    assert.equal(r.events.length, 2, piece);
    assert.equal(r.partial, undefined, piece);
  }
  const spaced = parseOverview(page(card.replace('08.04.2027', `08.04.2027${'\r'.repeat(19_000)}x`).repeat(3)), base, activities);
  assert.equal(spaced.events.length, 0);
  assert.equal(spaced.warnings.length, 3);
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
  // Read as before: the first heading, the dated paragraph, the overlay link — whatever stands around them.
  const odd = card.replace('<h4>', '<p>Neu<H4 class="t">').replace('</h4>', '</H4><h4>Zweite</h4>').replace('08.04.2027', '08.04.2027 – 10.04.2027').replace('<a class', '<a href="/termine/x/">Mehr</a><a class');
  assert.deepEqual(parseOverview(page(odd), base, activities).events.map((e) => [e.title, e.startDate, e.endDate, e.uid]), [['Klettersteig', '2027-04-08', '2027-04-11', '/termine/2027-4-8/klettersteig/']]);
});
