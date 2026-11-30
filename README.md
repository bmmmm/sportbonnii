# sportbonnii

**Live: <https://bmmmm.github.io/sportbonnii/>**

One page for sports in Bonn: which sports exist, which clubs offer them, and
every date those clubs publish — matches, training, camps, club events — in a
filterable table, a month calendar, a map of the clubs' venues and a club
directory. Sports are the primary filter; every view narrows as you pick
them. The page opens on matches and competitions at home.

The site is static. A scheduled build reads each club's own published
calendar (iCalendar, WordPress *The Events Calendar*, Gancio, schema.org
JSON-LD, RSS, the DAV Bonn activity overview, amphicms calendar pages,
click-TT match schedules),
normalises everything into one `events.json` and publishes
the result to GitHub Pages. There is no server and no database, and the page
loads nothing from third parties — except the OpenStreetMap tiles of the map
view, once it is opened.

## Use

- **Filter** by sport (chips), kind of date, home or away games, age, club,
  free text and time range (today, the next seven days, this month, next
  month or everything). The page opens on the next seven days' home games
  without the youth teams: „Jugend" shows those as a group, with a chip per
  class (A-Jugend / U19 … G-Jugend / U7; `#alter=jugend`, `#alter=u17,u15`),
  „Alle" both. The
  filter lives in the address
  (`#ansicht=karte&sport=rugby&ort=alle&zeit=monat`), so a view can be
  shared as a link. The choices of sport, kind, home/away, age and range are
  also kept in the visitor's browser (nothing leaves the device), so a
  bare address opens on them the next time.
- **Subscribe** as an `.ics` feed to what the filter shows: everything, one
  sport or one club, with or without the youth teams (or one class alone),
  all dates, games or home games. A filter no feed exists for (a search,
  several sports) gets the nearest broader feed and says so; the dates
  shown can always be downloaded as a file.
- **Auch in Bonn**: under the list, the next date of each sport the current
  selection does not show — the rarest sports first.
- **Suggest a club** through the issue form *Verein hinzufügen*; a workflow
  checks the calendar link and opens a pull request with the registry entry.

## Develop

Node ≥ 22 and pnpm (the version is pinned in `package.json`; corepack picks
it up). One runtime dependency: [`ical.js`](https://github.com/kewisch/ical.js).

```sh
pnpm install
pnpm test               # unit tests on captured fixtures
pnpm run fetch          # fetch every enabled source into site/data/
pnpm run smoke          # static gate over site/ (CSP, no external resources, …)
pnpm run serve          # http://127.0.0.1:8765/
pnpm run detect <url>   # find the richest calendar endpoint behind a URL
pnpm run gate:browser   # headless Chrome on the fixture snapshot (also GitHub CI)
```

`site/data/` is generated and never committed. Without it, `smoke` checks the
snapshot in `test/fixtures/site-data/`; the browser gate always runs on that
snapshot, with a frozen clock and the browser set to New York time.
The test workflow and, on a push, the Pages build run the browser gate with
the Chrome already installed on GitHub's Ubuntu runner; a scheduled build
only fetches and runs the static gate. A build in which every source failed
with no earlier data to keep stops before writing anything.

Unconfirmed throw-off times are labelled explicitly and exported as
tentative date entries, without reserving a midnight time slot. Source
warnings flag empty or ending match schedules and season-specific URLs
that need review; they appear in the club directory and the build summary.
The remaining source gaps are recorded in [docs/calendar-sources.md](docs/calendar-sources.md).

### Add a club

Add a file `registry/clubs/<id>.json` (field reference and a fill-in template:
[`registry/README.md`](registry/README.md)), run `pnpm run registry:fmt` and
`pnpm test`.

## License

GPL-3.0-or-later — see [LICENSE](LICENSE). Third-party notices and the origin
of ported code: [NOTICE](NOTICE).
