# sportbonnii — agent instructions

Static GitHub-Pages site: sports clubs in Bonn and every date they publish,
as a filterable table, a month calendar, a map and a club directory. A Node
pipeline (one runtime dependency, `ical.js`) turns the club registry into
`site/data/*.json` + ICS feeds; the page is vanilla ESM with no build step.

## Commands

```sh
pnpm install --frozen-lockfile
pnpm test                 # node --test "test/**/*.test.mjs" (fixtures only; live.test skips itself)
pnpm run test:live        # RUN_LIVE=1: every enabled source, real network — run unsandboxed
pnpm run fetch            # pipeline/run.mjs → site/data/ (+ Markdown summary on stdout) — unsandboxed
pnpm run smoke            # scripts/web-smoke.mjs (site/data/ if present, else test/fixtures/site-data/)
pnpm run serve            # python3 scripts/serve.py 8765 site → http://127.0.0.1:8765/
pnpm run gate:browser     # headless Chrome over CDP on the fixture snapshot — local, unsandboxed
pnpm run detect <url>     # prints a registry source entry for any club URL — unsandboxed
pnpm run registry:fmt     # rewrite registry/**/*.json canonically, validate, regenerate docs/vereine.md
pnpm run fallback         # refresh the fallback copies the registry names (or `<owner>/<source>`) — unsandboxed
scripts/refresh-fallback.sh   # the same on a clean main, then test, commit and push (`--dry-run`: no commit) — unsandboxed
```

pnpm only (preinstall guard); `pnpm add <pkg>@latest`; the 3-day release
cooldown lives in `pnpm-workspace.yaml`. Sandboxed, pnpm itself fails on its
store index — run installs unsandboxed.

## Map

- `registry/clubs/<id>.json` (one club each, optional `venues` ≤ 10 with
  OSM ref/coordinates and `use`), `registry/platforms/<id>.json`,
  `registry/sports.json` — the only input; a source may carry a fallback
  `kind`. `registry/README.md`: every field, the fill-in template.
- `pipeline/registry.mjs` — `readRegistry`, validator, canonical form,
  department guard (`nameKey`, `sameSite`, `departmentConflict`), `--fmt`
  (zero dependencies: the intake bot skips `pnpm install`). Also refused: a
  name or alias mixing Latin with letters of any other script (`mixedScript`)
  or holding fullwidth and other compatibility forms (composed, not its NFKC form),
  an alias under three letters, one source URL twice, a `tagMap` sport the
  club does not have, an `include` text in the `=` form.
- `pipeline/overview.mjs` → `docs/vereine.md` — the generated club overview;
  a test pins it to the registry.
- `pipeline/net.mjs` — the only network door: private-address check on every
  redirect hop, robots.txt only for discovery (detect's probes, RSS item
  pages); a registry URL and the API pages derived from it are fetched like
  a browser loads them — `get(url, { robots: false })`,
  one request per host ≥ 1 s apart, 20 s (an iCal feed 45 s, `FEED_TIMEOUT_MS`)
  / 10 MB / 5 redirects. A robots.txt rule is walked piece by piece
  (`ruleMatches`), never compiled to a pattern. Every answer
  carries `etag`/`lastModified`; `get(url, { ifNoneMatch, ifModifiedSince })`
  is conditional and resolves to `{ notModified: true }` on 304. A 429's
  error names the server's limit policy (`limitNote`: no remaining quota, no
  wait, no partition key — the text is the same on every run). A UTF-8
  character that a feed's line fold cut in two is joined before decoding
  (`joinSplitCharacters`).
- `pipeline/text.mjs` — entities, `htmlToText`, and the one way foreign markup
  is read: `tagsOf` / `elementsOf` / `stripTags`, each one pass over the text.
  No pattern may span a page or a description (`<meta[^>]+…` is quadratic on
  unclosed tags); `detect.mjs`, `rss`, `jsonld` and `ical` read tags through
  them. `ical`'s test for „is this description HTML" (`hasMarkup`) looks the
  last „>" up once instead of matching `<a\b[^>]*>` from every tag.
- `pipeline/adapters/{ical,tec,gancio,jsonld,rss,dav,amphicms,clicktt}.mjs` + `index.mjs` —
  `fetchEvents(source, ctx) → { events, warnings, partial? }` with raw events
  (`startMs`/`endMs` UTC or `startDate`/`endDate` for all-day), plus
  `CONDITIONAL` (true only when one request stands for the source). A v2
  portal adapter is one file plus one entry in `ADAPTER_TYPES`.
  `dav` reads the DAV Bonn activity overview, restricted to the registry's
  activity ids; multi-session courses are not treated as continuous tours.
  `amphicms` reads the endpoint an amphicms calendar page loads
  (ssfbonn.de); its ids change per request, so the uid is start + title;
  the place is a description line, `params.page` every event's link, and a
  multi-day timed range with daily hours becomes an all-day range.
  `clicktt` reads a table-tennis club's matches from its federation's portal
  (click-TT / nuLiga, `…/clubMeetings?club=<id>`): the search form as a GET
  with the window as von/bis, every team in one table whose columns are
  found by their headings (a cup match adds one); the title is
  „Heim vs Gast (Liga)", the uid start + title, a match lasts `MATCH_MS` (one without a time yet
  is a date with `timeUnknown`). A
  home match takes its place from the club's page (a second request, only
  when there is one); an away match has none. An answer that is not the
  portal's page is an error naming what came instead: the page's title (one
  line, at most `MAX_TITLE` characters, or „no title") — and nothing that
  differs between two answers of one outage, since the message is kept in
  status.json: no length of the page, and „…" for a UUID, a hex token of 16+
  characters and a run of 6+ digits in the title.
  `ical` takes an event's link from an HTML description when the feed gives
  none, unwrapping Google's redirect (`google.com/url?q=`). `tec` follows
  `next_rest_url` on the source's site, with or without `www.`.
- `pipeline/model.mjs` — raw → events.json entry: Berlin times, caps,
  the published title (`tidyTitle`: no leading emoji with its separator, no
  trailing DBB `, CODE (SpNr. n)` — everything read from a title reads this one),
  `exclude` (substring, `=` for a whole title/tag), sports (tagMap →
  keywords → club; a keyword counts at a word start, one of 8+ letters also
  inside a compound — but for `NEVER_IN_COMPOUND` („Lesemarathon") —; a
  multi-sport club source: title or tags, else
  sonstiges, never the description; `ALSO_IN_COMPOUND` lets schwimm, kletter,
  turnen and boulder count inside a compound too, „…lauf" at a word's end is a
  run but for `LAUF_END`'s Ablauf, Verlauf …), club from aliases, ids (`uidOf`: the
  feed's UID, or for a source with `uid` the event's link or its start and
  title), `tidyLocation`
  (geocoder tails go — a town named again only as a whole word, „Bonns 5."
  keeps its „, Bonn" —; at most `MAX_LOCATION` characters, a link over
  `MAX_URL` is dropped; a place in capitals throughout is set in title case,
  never with a guessed ß; a word of up to three letters is a code and stays
  unless `CAPS_SMALL`/`CAPS_SHORT` name it).
  `eventKind`: training (a Treff only with a sport before it, „Lauftreff",
  „Rad-Treff"; a „Fantreff" is none) > celebration veto (also board and card
  games, a Spiele-Treff, a Besprechung) > spiel from title/tags (a compound like Heimspiel, or
  a bare „Spiel" that is not „Spiel und Spaß" / „Spiel- und Sportfest"), else
  the source's `kind`, else veranstaltung.
  `ageOf(title, club)` (the optional `age`, youth classes oldest first):
  two-year bands stored by their upper under-age number and labelled by
  letter — u19 A-Jugend (U18/U19) … u7 G-Jugend (U6/U7, Bambini; handball's
  „Minis", up to 8 years, are u9) —, `nachwuchs` for youth without a readable
  class; adults — U20 and older too — and dates for everyone carry none, and
  every doubt ends there (a date wrongly called youth leaves the opening
  view). The title alone decides, never the tags, read with its own capitals
  (folded, „Ü40" would be U40, „Prof. Schuler" a Schüler, and click-TT's
  adult league „E1BL" football's E-Jugend): U-numbers (`U12`, `U-16`,
  `U15W`, `wU14`, `MU18`, `U16II`, `U11er`; apart — „U 18" — only with the
  capital and not before a time or after „Linie"; lowercase only tight,
  `u14`), ranges filled in between and clamped to the bands (`U6-U14`,
  `U21-U16` → u19, u17), click-TT's `J19…` codes, a letter bound to a youth
  word (B-Junioren, „Jugend C", lists like „A- und B-Jugend", „C/D-Jugend";
  apart — „F Jugend" — only before the whole word and not after
  `LETTER_OWNER`'s „Kreisliga A", „Damen C"), handball's team codes with
  their number (`mA1`, `wB2`, `gE3`; a bare „mA" is none, `wJB` is one),
  „(6-10 Jahre)" (a lower end under the bands is clamped), else a youth word
  alone — unless the title also names adults or everyone (`NOT_YOUTH_ALONE`:
  Erwachsene, Senioren, Herren, Damen, Männer, Frauen, Familie, Eltern,
  Mitglieder, „für alle"; that veto never touches a class or an age range)
  or a Lizenz; compounds about adults or things are no youth word
  (Jugendleiter, Jugendheim, Kinderbetreuung …). A pairing is read through
  `pairingOf`, which `homeGame` reads too: in one, a youth word alone never
  counts (an opponent is called „Jugend 07", „Kinderhaus"; a spaced dash
  that no side decides and that stands beside a hall, a time, a group or a
  date of the club's own is no pairing — `NO_TEAM`: „Jugendtraining - Halle
  2" is youth — unless another side is a team, neither such a half nor a
  group alone: „TSV Bonn - Jugend 07 Bergheim, 3. Spieltag" is none), and where
  exactly one side names the club only that side counts, with what stands
  outside the pairing — a label, a lead up to a colon, a league code in
  brackets: „Telekom Baskets Bonn vs. FC Bayern München U19" is the adults'
  game. Without a spaced separator a bare hyphen parts two names only at the
  club's name — before the hyphen with at most its team —, the other side a
  name and no compound of the club's („Bonner SC U15-SV Beuel 06": u15;
  „U12-Turnier beim Bonner SC" is no pairing, its class counts), among the
  title's first `MAX_HYPHENS`. So every caller passes the club (`normalizeEvent`, `refreshEvent`);
  dedup reads the event's stored `age`.
  `status` cancelled also from an un-negated cancel word in the title
  (German — also the split verb „fällt … aus", ausgefallen, Ausfall, „kein
  Training(sbetrieb)", the noun „Absage" at the title's start or end, not where
  the words after it ask for one, „Absage möglich bis …" —, or cancelled/canceled/postponed — not „postponed from"). `homeGame` (games only): the title's marker (auswärts / away, then
  Heim / home, then „Gast bei(m) …": away — home when the host named is the
  club itself, „Fortuna Köln zu Gast beim Bonner SC"), then a pairing
  „A - B" / „A vs. B" naming the club on one side (host first; a label before
  or after it, „3. Spieltag - " or „ - Pokal", is no side; nothing spaced: a
  bare hyphen at the club's name, „Bonner SC-SV Beuel 06" — not the club's own
  compound, „BTHV-Turnier in Köln", `COMPOUND_TAIL`), then the place
  (club venue via `venueIndex` or Bonn postcode home, other postcode away,
  the word Bonn home), then „… in <Ort>" (a Bonn Ortsteil home — a shared
  one like Gronau only when the club's venue or district names it —, another
  capitalised place away, but for `NO_PLACE`: „in Runde 2", „in Präsenz"), else null.
- `pipeline/merge.mjs` — per-source state rules (ok / unchanged on 304 /
  partial / error / blocked / disabled, 7-day retention, drop-to-zero (0
  events after ≥ 5 that are still in the window — dedup losers count, by the
  status count, while a published date is there to keep), all-failed — the
  previous events stay, each source's count says what is published, nothing
  expires on such a run), `changed` = the last run with a new or modified event (a
  removal alone does not count), validators kept for ok answers, and
  cross-source dedup (own club source > platform, earlier > later). Different
  sports (sonstiges, a club-wide date, fits any) and different explicit
  pairings are never collapsed; team numbers, age groups and men/women
  (`teamMarks`) remain significant even when the shared club words dominate
  the titles — two events' `age` without a class in common are two teams
  (`nachwuchs` fits any class: „Jugendtraining" and „Jugendtraining U14" are
  one date), and a handball code's first letter is the side, its digit the
  team (mC1 / wC1, mC1 / mC2) —, and two league schedules (sources of `kind` spiel) never merge
  into each other. Nor through a third date: a calendar entry that fits two
  teams' dates takes the place of one.
  Three or more dates that come back under new ids with their start and
  title unchanged are a warning (`reissued`): the mark of a feed whose UIDs
  do not last.
- `pipeline/run.mjs` — window (1st of last month … 1st of month +13), the
  feeds (`site/data/ics/`, named and filled by `site/state.js`),
  previous state (local or `$PREVIOUS_STATE_URL` — read up to three times,
  a 404 is the first deploy —, with meta.json's `build`; the line under the
  summary's heading names the state the run started from — and when its
  three files are not of one run —, or the read-back that failed),
  conditional requests, outputs. A run in which every source failed with no
  previous state to keep throws before anything is written: no empty site is
  ever deployed. The first request of a source carries the
  previous validators only when `$BUILD_ID` (pages.yml: `github.sha`) equals
  the previous build and the window is unchanged; a 304 keeps
  its events. Locally (no `BUILD_ID`) every run fetches in full.
  A previous state from another build (or none known) is classified again
  (`refreshEvent`, see Known limits), so kept events follow today's rules.
- `pipeline/contract.mjs` — the exact text form of `site/data/*.json` and
  `checkSiteData` (meta.json's `state` is held to the two files it names), plus `knownEvent` for reading a previous state a later
  build wrote (see Rollback); `pipeline/tz.mjs` — Berlin wall clock via Intl;
  `pipeline/detect.mjs` — detection ladder + CLI; a leading `webcal://` /
  `webcals://` is read and stored as `https://` (`webcalToHttps`, shared
  with the intake).
- `pipeline/health.mjs` — advisory empty/ending schedule and `reviewAfter`
  warnings, recalculated on every run (including 304), in meta.json and the
  CI summary; the club directory shows them beside the source. A source read
  from its fallback copy gets `fallback` instead, with the copy's day.
- `pipeline/fallback.mjs` + `registry/fallback/<owner>/<source>.ics` — the
  answer of a source that refuses the build's address, kept in the registry
  (`fallback`: the day it last agreed with the source; iCal sources only). The run asks the
  source first and reads the copy only when that fails — never for a blocked
  address; the source's state is then ok, and the warning says which day is
  shown. The validator refuses a `fallback` without its file and a file
  without its source. `pnpm run fallback` writes both, and nothing when the
  answer holds no date in the window; dates equal to the copy's leave the
  file alone and move only the day. `scripts/refresh-fallback.sh` is the
  scheduled form: fast-forward main from every remote, refresh, and when the
  registry changed (once a day: the day) test, commit and push; no force, no
  merge, and no start from a main that holds a commit no remote has (the
  push would publish it).
- `site/` — shipped byte for byte: `index.html`, `404.html`, `style.css`,
  `app.js` (wiring), `data.js` (the only `fetch`), `state.js` (hash codec,
  filters, chip counts, the feed set and `subscription`, `alsoInBonn`, sole `history` writer; the search via `clipQuery` —
  trimmed, whole characters, blanks alone are no filter —; `isAnchor`: a
  fragment without `=` names a place, so the skip link moves the focus and
  never touches the address), `store.js` (kept filter
  choices), `dates.js`, `table.js` (rows, cards — cards below 1000 px, the
  columns tighten up to 1180 px; only the form CSS shows is built, the other
  when the window crosses the breakpoint or the page is printed —, a detail opened in place by `setDetail`
  with a one-event .ics; „Weitere" appends via `extendTable`, nothing shown
  is rebuilt; a venue place opens the Karte), `calendar.js` (calqrii's `monthGrid`),
  `clubs.js`, `ics.js` (feed writer shared with the pipeline; a youth date's
  CATEGORIES name „Jugend" and its classes), `kinds.js`
  (event kinds, venue uses and the age classes `AGES`, shared with the pipeline), `venue.js`
  (OpenStreetMap link, `venueIndex` shared with the pipeline, `eventVenue`),
  `map.js` (the Karte: its own slippy map on OSM tiles, venue
  markers — identical coordinates fan out, `fanOut` —, `mapPlaces`), `archivo.woff2` (the typeface, OFL: NOTICE), favicon,
  robots, sitemap. `site/data/` is generated and gitignored.
- `scripts/web-smoke.mjs` — static gate; `PAGE_GRAPH` pins the module set
  and the page's `modulepreload` links (every module but the entry, each
  once); a referrer policy anywhere in `site/` fails it.
  `scripts/browser-gate/run.mjs` — the browser gate (browser in
  America/New_York; only `Date` is frozen, at 2026-10-14 — timers and
  animation frames run), also required by tests.yml and, on a push, by
  pages.yml (a scheduled or manual run is a commit that passed: it fetches and
  smokes only, so a flaky gate never stops the data). It waits
  for conditions, never for time: a load for its own document (`?load=N`, a
  mark across the reload) being `is-ready` with the typeface loaded, a click
  for two animation frames; a wait that runs out is a FAIL. It writes
  synthetic dates and a shared venue into its scratch copy for paging and the
  fan-out, holds `data/meta.json` back once to measure the page before its
  first render, and checks the layout at 390, 820, 1000 and 1100 px
  („Auch in Bonn“ also at 320 px).
  tests.yml's job `deploy-actions` fails on Dependabot's pull request for
  the three Pages actions (group `deploy` in `.github/dependabot.yml`): no
  check runs them, so the fleet's automerge leaves that one for a review.
  `scripts/browser-gate/cdp.mjs` — the CDP client: a call rejects when the
  connection ends or after 30 s, never hangs. `.forgejo/workflows/ci.yml`
  runs test and smoke only (its runner image has no Chrome).
- `.github/scripts/club-intake.mjs` + `.github/workflows/club-intake.yml` +
  `.github/ISSUE_TEMPLATE/verein-hinzufuegen.yml` — issue form → PR with the
  club file and the regenerated overview (path allowlist in `publishableFiles`).
  A name with control or format characters, and a website or calendar
  address with whitespace, invisible characters or credentials, get
  needs-info; both addresses are stored as their parsed href (`formUrl`).
  An address detection found on the page is held to the same rules, and to
  no internal host. needs-info closes the PR an earlier version of the issue
  opened; a comment lists at most twelve problems; a validate step that broke
  or timed out still gets the issue a „checked by hand" answer.
  Live on GitHub (`INTAKE_ENABLED=true`, Actions may create PRs, labels
  `verein-vorschlag` / `needs-info`). A bot PR's CI waits for approval —
  merge locally: fetch the PR head from `github`, merge, `pnpm test`, push
  both remotes.
- `test/` — `node:test`; captured live payloads under `test/fixtures/<adapter>/`,
  the page snapshot under `test/fixtures/site-data/`, the pinned feed
  `test/fixtures/ics/alle.ics`.

## Invariants

- `site/data/` is never committed. The Pages build fetches and reads the last
  good state back from the live site, so a failing source keeps its dates.
  The read-back is tried three times; only a 404 counts as a first deploy,
  any other failure is named in the summary and the run goes on as one.
  The Pages CDN keeps a file for ten minutes and ignores a query (measured
  2026-11-30: a never-seen `?t=…` is a cache hit), so no cache-buster: a run
  within ten minutes of a deploy may start from the state before it.
- Output is deterministic: events.json, status.json and the ICS feeds carry
  no run timestamp (DTSTAMP = window start); meta.json is the only file with
  one. status.json's `changed`, `etag` and `lastModified` describe the source,
  not the run: `lastModified` is the server's validator echoed verbatim, and
  all three move only when the source does.
- Only sources with news are re-read: a 304 is honoured only against a state
  the same build produced for the same window — its three files of one run:
  meta.json's `state` is the hash of the events.json and status.json written
  with it (`stateHash`, contract.mjs), and a read-back that does not match
  (the CDN keeps each file on its own, so two runs can mix) is read as
  another build's: a full fetch, the kept events classified again. A build
  from before `state` never reads it —, only for single-request
  adapters (`CONDITIONAL = true`: ical, gancio, jsonld, dav, amphicms — a 304 on TEC page 1
  or an RSS feed would hide changes behind it), and only when events.json
  holds the source's whole delivery (a dedup loser is read in full). A push
  or a manual run with `full` refetches everything.
  bonn.jetzt answers 304 only with fetch's `no-cache` mode (net.mjs; live
  ETags on 2026-11-30: bonn.jetzt and SSF Bonn's three floorball feeds);
  `changed` compares content, no server needed.
  Known limits: a server with volatile validators makes status.json move
  with it; `changed` is measured on what is published, so it also moves for
  a source that delivered nothing new when one of its copies begins to win
  its dedup contest (the club's own calendar drops the date, or fails past
  the retention) — the copy is published for the first time, and
  events.json holds no dedup loser to compare it with, only their number
  (status `count`); and `changed` also moves when our own normalisation changes
  (title furniture, kind, home, age and cancellation excepted: `refreshEvent`
  tidies the title and re-derives the others on both sides — the title's kind only where it outranks the stored one, a
  cancellation only ever added, the age always replaced by the title's (a stored class the title does not give goes) —; a rule that lowers a kind or narrows
  cancel words reaches kept events when their source answers, moving `changed` once).
  A previous state without `kind` is upgraded from the titles alone
  (`upgradeLegacyEvent` in run.mjs), so `changed` moves once for a source
  whose kind needs its tags or the source's `kind`; one without `home` gets
  it from `homeGame` as in a fresh run.
- A fallback copy is as old as its last refresh: a match moved since then
  shows its old time until `scripts/refresh-fallback.sh` runs from an address
  the source serves (not a GitHub runner; a daily scheduled task on the
  maintainer's machine does it). The day beside the source is the day of
  the last refresh that reached the source, whether or not a date had moved.
  No source names a copy today: mytischtennis.de, the reason for them,
  answered the Pages runner with 429 from 2026-11-04 and on 2026-11-30 the
  refreshing machine too (a verification page after a dozen requests), so
  the two `spiele-tischtennis` sources read click-TT instead. A feed that
  issues new UIDs and stamps per request is compared without them.
- An event's id (`sha256(source, uid, recurrenceId)`) must survive a
  re-fetch: `changed` and the UIDs of our own feeds are made from it. A feed
  whose UIDs do not last gets `uid` in the registry (live 2026-11-30: FuPa
  issues new ones with every refresh of its cache → `link`; click-TT names
  none → `start-title`, with the title in the form mytischtennis gave it, so
  the ids outlived the change of source). Setting or changing `uid` moves the
  source's ids once. Two dates a feed delivers under one UID are both kept
  (`normalizeAll`, with a warning): the earliest keeps the plain id, each
  later one gets `sha256(source, id, start)` — no other id moves, the order
  of delivery does not count. Known limits: such a later date gets a new id
  when it is moved, or when the earliest leaves the window (the next one
  takes the plain id); two of them at one start are one too many — the
  second is left out, named in the warning.
- Times in events.json are Europe/Berlin wall clock with offset; all-day
  events are dates with an exclusive end. The page slices strings and never
  does timezone maths — the browser gate runs it in New York to prove it
  (the snapshot's 00:30 night run is the day-mapping probe).
  Optional keys follow `status` in `OPTIONAL_KEYS` order: `age`, then
  `timeUnknown`. `timeUnknown: true` distinguishes a date without a
  confirmed time from a full-day event. Only an explicitly configured
  source (`midnightTimeUnknown`) turns midnight placeholders into these
  dates. ICS exports them as tentative, transparent date entries with a
  note; a cancellation still wins. The event id is unchanged.
  `include` selects a club's dates from league feeds before `exclude`;
  retained events can reapply title exclusions (on the tidied title, as a
  fresh run does), but cannot recover tags.
- A TZID without VTIMEZONE, a Windows TZID or a floating time is Berlin wall
  clock, never UTC (ical.js would read it as UTC). A TZID Intl knows is
  converted with Intl whatever the feed's VTIMEZONE says; a VTIMEZONE without
  an observance is taken out of the calendar. EXDATE, RDATE and RECURRENCE-ID in UTC
  (a Z, or a TZID that names it: Etc/UTC, UTC, GMT) are rewritten to the series' wall clock wherever the times are converted
  here and not by ical.js (`localiseUtcMarks`: a floating DTSTART, or a TZID
  Intl knows) — else the exclusion would not apply and a moved date would
  appear twice or, by a VTIMEZONE an hour off, not at all. An
  `RDATE;VALUE=PERIOD` is read as its starts, each period with its own end
  (ical.js expands none); a series with a wall-clock DTSTART and a DTEND in
  UTC keeps the length between the two instants (`mixedLength`).
- The page opens on the home games of the next seven days (`art=spiel`,
  `ort=heim`, `zeit=woche`; an unknown side counts as home); `art=alle` and
  `zeit=alle` lift a filter. Home/away only ever touches games. Old links
  without them open so too (accepted). Every range starts today but
  `naechster-monat`, the whole next month (on a month's last day „Dieser
  Monat“ is today alone). `woche` is „7 Tage“, today and six more — once
  „Diese Woche“ to Sunday, which on a Sunday opened the page on that day
  alone; the id stayed, so old links and kept choices still hold. The five range buttons: up to 640 px a long label breaks after
  its first word, up to 1179 px the range has a row of its own.
- Youth teams are a group of their own and not in the default view: `alter`
  is `erwachsene` by default (every date without `age`), `alter=jugend` shows
  the youth dates alone, `alter=u17,u15` single classes (a date naming several
  matches any of them), `alter=alle` both. The class chips show only while
  „Jugend" is chosen, and only classes the data holds; the club directory
  filters no dates, so the whole „Alter" field is hidden there, like the
  kind field (gate-checked). A date whose class
  cannot be read counts as adult or general and is never hidden by the
  default. The search finds a youth date by „Jugend", its class label and
  its U-numbers whatever the title says.
  Known limits: a class only a tag or the description names is not read
  (the title alone decides); hockey's „Knaben A" letters mean other years,
  so they are youth without a class; a youth word beside a pairing
  („Jugend: Bonner SC - Fortuna Köln") names none, and a pairing in which
  the club's own youth team stands on a side that does not name the club
  loses its class; U20 and older are adults.
  Rollback: a build from before `age` rejects this events.json as previous
  state (its key check), so a revert to one of those starts as a first
  deploy — every source must answer on that run, a failing one has no dates
  to keep; nothing here can change that for builds already made. From the
  build that brought `knownEvent` (contract.mjs) on, a revert keeps the
  state: reading the PREVIOUS state, `acceptPrevious` drops an event's keys
  the build does not know and accepts the event, the dropped key is no news
  (`changed` stays) and the kept events are written without it. What a
  build writes is judged as before — `checkEvent` allows no key it does not
  name. Not covered: a known key whose value an older build does not know
  (a new age class, a new kind) still fails that build's check, as does a
  key that is taken away.
- A subscription delivers what the view shows, or says that it does not.
  The feeds are a set (`site/state.js`: `feedVariants`): a scope (`alle`,
  `sport-<id>`, `verein-<id>`) × an age (every age, `_ohne-jugend`,
  `_jugend`, `_jugend-<class>`) × a cut (everything, `_spiele`,
  `_heimspiele`, `_ohne-auswaerts`) — `alle_ohne-jugend_heimspiele.ics` is
  the opening view. `_` parts the name because no id holds one. The pipeline
  and the page share `feedFile` (the name), `feedEvents` (the dates:
  `applyFilters` on the variant's state, past dates of the window included)
  and `feedOffered`. Every variant is written on every run (`writeFeeds` in
  run.mjs) — one without a date as an empty, valid calendar: the header of
  its full form and, since RFC 5545 §3.6 wants at least one component, the
  VTIMEZONE of Europe/Berlin as its body (`EMPTY_BODY` in `site/ics.js`; a
  feed with dates has none and keeps its bytes; ical.js reads every empty
  variant, test-pinned — no calendar app was tried) —, because an
  address is subscribed to for good: when a variant's dates run out, the
  subscriber's calendar empties instead of failing on a 404. The plain feeds
  (`alle.ics`, `sport-…`, `verein-…`) keep every date, youth and away games
  included. The page offers a variant only while it holds a date (the plain
  ones always), so no link leads to an empty calendar. A state outside the
  set (a search, two sports or classes, trainings alone, away games alone, a
  club with a sport) gets the nearest broader feed, a hint naming the
  filters it does not follow (`pageOnly`) and the one-off download of
  exactly the dates shown. A filter is named only when it takes a date out
  of that feed (each one laid alone over the feed's dates, time range
  aside): the sport of a club that has no other is not named, and when no
  filter takes one the feed is exact today and the hint is dropped. An
  empty feed proves nothing and keeps the names the state gives. The time range is never a feed's (it rolls on, the
  hint says so). An event has the same UID and body in every variant.
  What the age classes changed for an existing subscriber of a plain feed:
  the dates, their UIDs and every other line are as before; a youth date
  gained a CATEGORIES entry („Jugend" and its classes) — once, and accepted
  (test-pinned: a date without a class has the bytes it had). A client that
  shows or filters by category sees it; nothing is added or removed.
  Measured 2026-11-30: 2288 files, 12.5 MB, 1832 of them empty calendars
  (the 12.5 MB reckoned from that run: 11.9 MB written plus 344 bytes of
  zone in each empty one; 475 files, 11.4 MB while empty variants were left out; 52 plain ones,
  1.6 MB, before the variants). The smoke gate holds a fetched
  `site/data/ics` to exactly that set, each file to a valid calendar with
  its view's event ids, and the offered ones to the non-empty ones.
- „Auch in Bonn“ (`alsoInBonn`, the `#also` strip above the table view's
  list, between the view bar and the sheet): the next date of each sport the list does not hold, the sport with
  the fewest upcoming dates first, at most `ALSO_MAX` (6) — the league
  sports never fill it. The next date is one that starts today or later; a
  running one (a season, a course that began weeks ago) only when the sport
  has no other. It follows the age filter only (kind, side and range are
  what hides those sports); no cancelled date, no meeting (`MEETING`:
  Versammlung, Sitzung, Besprechung, Vorstand), no „sonstiges“, no date
  twice: a sport whose date another sport took gets its next other one, and
  when it has none it joins that entry — one date under both labels, the
  link opens both sports. No strip while a sport, a club or a search is
  chosen, nor when nothing is missing. An entry is a link to the sport's
  dates with kind, side and range lifted; the strip goes with the click, so
  the count takes the focus. It stands above the list so that the unusual
  sports are seen, and must not make the page jump: `render` writes it in
  the pass that writes the list (never a frame later — the gate measures the
  first row at the first paint and again afterwards, at 320, 390, 820, 1000,
  1100 and 1280 px), and every line of an entry is one line cut with an ellipsis,
  so its height does not depend on the titles. Up to 640 px the entries are
  one row that scrolls inside the strip, like the sport chips; above that a
  grid within the page: three entries to a row, from 1000 px one row whose
  entries share its width (each at most 22rem) — no room stays free beside
  a text that is cut (gate-checked). In reading and tab order it
  follows the filters and the count and precedes the list; it is a labelled
  `aside` and no live region (the count announces a filter change).
- A club's whole calendar is always one click away: every club link
  (directory, table, calendar, map panel) opens it unfiltered
  (`art=alle&ort=alle&alter=alle&zeit=alle`, no sport or search), and an empty view —
  the table, a calendar month, the map — says how many dates the filters
  hide and offers them.
- The page: no external resources except OpenStreetMap tiles in the Karte
  view (`img-src` admits `https://tile.openstreetmap.org` only; no tile before
  the tab opens — the tabs open on click, Enter or Space, the arrow keys only
  move the focus —; no `referrer` meta and no `referrerpolicy`, smoke-pinned:
  the tile policy needs the Referer), the
  meta CSP pinned per directive, `createElement`/`textContent` only, sport
  colours via `style.setProperty`. Foreign text is always text.
- `index.html` preloads every module of its graph but the entry: a new import
  is a line in `PAGE_GRAPH` and a `modulepreload` link (smoke-pinned).
  `404.html` is served at any depth, so its references name the site's path
  (`/sportbonnii/`, smoke-pinned against `sitemap.xml`); under
  `pnpm run serve` it is therefore unstyled.
- Focus and announcements: a control that rebuilds or hides what it sits in
  keeps or hands on the focus (detail toggle, month steps, „Weitere", a
  released chip, the clear and reset links, the footer's „Quellen" →
  `#quellen`). `#result` is written only when its text changes; the calendar
  title is a persistent `aria-live` node. The map panel is not live, nor is
  its title: a chosen venue's name is read out by a `role="status"` line that
  is there from the start and written only when the name changes (a live
  region that appears together with its text is often not announced).
- First paint: until `body.is-ready` `#main` holds a screen's height, so the
  footer does not jump; a load that failed sets `is-failed` and holds no
  room. Below 360 px the tabs and segments tighten and the calendar's
  „Heute" takes its own row — nothing scrolls sideways at 320 px.
- Cards (`.card-list > .card`) are `content-visibility: auto`: nothing may
  overflow a card (it is clipped), and list code appends rather than
  rebuilds while the visitor is scrolled into it.
- Storage: `store.js` only, one key: sport, kind, side, age, range (no club,
  search, month, view). A bare address opens on it, a link decides alone,
  reset and the brand forget; index.html's privacy note says so.
- Changing the data contract means changing `pipeline/contract.mjs`, the
  snapshot under `test/fixtures/site-data/` and the pinned feed together.
  The snapshot's meta.json carries `state`, the hash of its events.json and
  status.json (`stateHash`): an edit of either means recomputing it
  (test-pinned by `checkSiteData`). The snapshot keeps at least five sports with upcoming dates (the gate's
  sport-chip check fails below that).
- The issue-form sport options equal the taxonomy labels (test-pinned); a
  label must not contain ", ".
- A department lives inside its club: a sport in the club's `sports` (a
  department calendar is a source with `sports`), never an entry of its own.
  The validator refuses equal names/aliases, the same alias twice within one
  club, a name that starts with another club's name, and the same website (subdomains included); the intake bot
  answers such a suggestion with needs-info. A merge conflict in
  `docs/vereine.md`: take either side, then `pnpm run registry:fmt`.
- UI copy is German (the generated `docs/vereine.md` counts as UI copy);
  code, comments, commits and other docs are English.
- No machine-local paths and no private hostnames in any tracked file
  (`test/repo.test.mjs`: macOS and Linux home paths, the forge host).
- License GPL-3.0-or-later.
