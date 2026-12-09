// Club intake: the issue form "Verein hinzufügen" → a pull request that adds
// the club's file, registry/clubs/<id>.json, and regenerates the club
// overview, docs/vereine.md (a test pins that file to the registry, so the
// pull request must carry both).
//
//   node .github/scripts/club-intake.mjs validate   (no token; the issue text arrives only via env ISSUE_BODY)
//   node .github/scripts/club-intake.mjs publish    (GH_TOKEN; reads nothing but the validate step's JSON)
//
// validate parses the form, derives the club id, checks it against the
// registry (departmentConflict: id, name or alias, a department of a listed
// club, website host; https, known sports), refuses names with invisible
// characters and addresses with whitespace or credentials (formUrl: only the
// parsed href is stored), runs the
// source detection on the calendar URL (https/443 only, private-address
// guard per hop, four lookups — their redirects and robots.txt not counted —
// 10 s and 2 MB each) and validates the patched
// registry. It writes $RUNNER_TEMP/intake.json and exits 0 unless it broke.
//
// A detected address (a calendar the club's page links, a Google embed) is
// held to the same rules as a typed one before it is stored. A check that
// broke still answers: publish finds no result and says so on the issue.
// A suggestion that no longer passes closes the pull request an earlier
// version of it opened.
//
// publish rebuilds the branch intake/issue-<n> from main with validate's
// files (each path checked against PUBLISH_PATH), opens or updates the PR,
// and comments the result on the issue — user text only ever inside a code
// fence longer than any backtick run in it.
// Every gh call is an execFile argument array; nothing reaches a shell.
//
// Zero dependencies: it runs on the runner's Node without `pnpm install`.
import { readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  validateRegistry, readRegistry, canonicalJson, canonicalClubs, departmentConflict, nameKey, siteOf, mixedScript, compatibilityForm, DISTRICTS, REGISTRY_DIR,
} from '../../pipeline/registry.mjs';
import { renderOverview } from '../../pipeline/overview.mjs';
import { detectSource, sourceSnippet, webcalToHttps } from '../../pipeline/detect.mjs';
import { createNet, hostLooksPrivate } from '../../pipeline/net.mjs';

export const FIELDS = {
  name: 'Vereinsname',
  parent: 'Abteilung von',
  sports: 'Sportart(en)',
  website: 'Website',
  calendar: 'Kalender-/Termin-URL',
  district: 'Stadtbezirk',
  contact: 'Kontakt',
  consent: 'Bestätigung',
};
export const UNKNOWN_DISTRICT = 'Weiß nicht';
export const LABEL_NEEDS_INFO = 'needs-info';
const MAX_NAME = 80;
// What a comment lists: GitHub refuses a body over 65 536 characters, and nobody reads fifty problems.
const MAX_PROBLEMS = 12;
const MAX_PROBLEM = 400;
export const MAX_COMMENT = 60_000;
export const CHECK_FAILED = 'Danke für den Vorschlag! Die automatische Prüfung ist diesmal nicht durchgelaufen – das liegt nicht an dir. Das Projekt sieht sich den Vorschlag von Hand an.';

/** `### Label` sections of an issue-form body → { label: text }; "_No response_" is empty. */
export function parseIssueForm(body) {
  const out = {};
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const parts = text.split(/^###[ \t]+/m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf('\n');
    const label = (nl === -1 ? part : part.slice(0, nl)).trim();
    const value = (nl === -1 ? '' : part.slice(nl + 1)).trim();
    if (!(label in out)) out[label] = value === '_No response_' ? '' : value;
  }
  return out;
}

/** Club id from a name: umlauts transliterated, everything else to single hyphens. */
export function slugify(name) {
  return String(name)
    .replace(/Ä/g, 'Ae').replace(/Ö/g, 'Oe').replace(/Ü/g, 'Ue').replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\be\.\s?v\.?$/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

const oneLine = (text) => (text ?? '').replace(/\s+/g, ' ').trim();

// Control and format characters and whatever else renders as nothing: a bidi override, a zero-width space,
// a soft hyphen, a variation selector, a Hangul filler — nothing a reviewer sees.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

/** Adds a problem when a name from the form is too long or carries markup or invisible characters; true when it is fine. */
function nameFits(text, subject, problems) {
  if (text.length > MAX_NAME) problems.push(`${subject} ist länger als ${MAX_NAME} Zeichen.`);
  else if (/[@`<>{}[\]\\|#*_~]/.test(text)) problems.push(`${subject} enthält Zeichen, die in einem Namen nicht vorkommen (@ \` < > { } [ ] \\ | # * _ ~).`);
  else if (INVISIBLE.test(text)) problems.push(`${subject} enthält unsichtbare Zeichen (Steuer- oder Formatzeichen) – bitte neu eintippen.`);
  else if (compatibilityForm(text)) problems.push(`${subject} enthält Sonderformen von Zeichen (etwa Buchstaben in voller Breite oder Ligaturen) – bitte neu eintippen.`);
  else if (mixedScript(text)) problems.push(`${subject} mischt lateinische Buchstaben mit denen einer anderen Schrift – bitte neu eintippen.`);
  else return true;
  return false;
}

/**
 * An address from the form in the spelling the registry stores: the parsed
 * href (host lowercase, a bare origin with its slash, markup percent-encoded
 * — what every listed entry already is). Adds a problem and returns null for
 * text that is no URL of `schemes`, carries whitespace or invisible
 * characters (the parser would drop a line break silently), or credentials.
 */
function formUrl(text, subject, schemes, problems) {
  let u = null;
  try {
    u = new URL(text);
  } catch { /* reported below */ }
  if (!u || !schemes.includes(u.protocol)) problems.push(`${subject} muss eine vollständige Adresse sein (https://…).`);
  else if (/\s/.test(text) || INVISIBLE.test(text)) problems.push(`${subject} enthält Leerzeichen oder unsichtbare Zeichen.`);
  else if (u.username || u.password) problems.push(`${subject} darf keine Zugangsdaten enthalten (name:passwort@…).`);
  else return u.href;
  return null;
}

const DEPARTMENTS_LIVE_IN_THE_CLUB = 'Abteilungen stehen beim Verein – fehlt dort eine Sportart oder ein Kalender, ergänzt das Projekt sie von Hand.';

/**
 * The problem text for a departmentConflict hit. `shown` is the suggested
 * name, quoted, or a neutral subject when the name failed its checks.
 */
function conflictProblem(conflict, { shown, parent, website }) {
  const { owner, reason, names } = conflict;
  if (reason === 'website') {
    const site = siteOf(website);
    return `Ein Verein mit der Website ${site.host}${site.path} steht schon im Verzeichnis (${owner.name}). ${DEPARTMENTS_LIVE_IN_THE_CLUB}`;
  }
  if (reason === 'department' && conflict.parent === owner) return `„${names[0]}“ sieht nach einer Abteilung von ${owner.name} aus. ${DEPARTMENTS_LIVE_IN_THE_CLUB}`;
  if (reason === 'department') return `${owner.name} (Kennung \`${owner.id}\`) sieht nach einer Abteilung von „${names[0]}“ aus. Abteilungen stehen beim Verein, nie als eigener Eintrag – das Projekt prüft das von Hand.`;
  // "Abteilung von" names a club that is listed: the department belongs there.
  if (parent) return `${shown} sieht nach einer Abteilung von ${owner.name} aus. ${DEPARTMENTS_LIVE_IN_THE_CLUB}`;
  if (reason === 'id') return `Den Verein gibt es schon (Kennung \`${owner.id}\`).`;
  return `Den Verein gibt es schon: ${owner.name} (Kennung \`${owner.id}\`).`;
}

// City words every Bonn club may carry: sharing one says nothing about belonging together.
const CITY_WORDS = new Set(['bonn', 'bonner']);

/**
 * A department's own name becomes an alias of its club only when it shares a
 * word with the club's name ("TV Kessenich Handball" of "Turnverein Kessenich
 * 1898"). A bare department name ("Tischtennis") would make every platform
 * date that mentions the sport the club's (model.mjs clubByAlias).
 */
export function departmentAlias(name, parent) {
  const own = new Set(nameKey(parent).split(' ').filter((w) => w && !CITY_WORDS.has(w)));
  return nameKey(name).split(' ').some((w) => own.has(w));
}

/**
 * Form fields + registry → { club, problems, detection, calendarUrl }.
 * `detect(url)` resolves like detectSource (injected in tests). A department
 * ("Abteilung von" filled in) becomes an entry for its club — name = the
 * club, the department's name an alias when departmentAlias allows it —
 * unless the club is listed already.
 */
export async function buildEntry(form, { clubsDoc, sportsDoc, detect }) {
  const problems = [];
  const name = oneLine(form[FIELDS.name]);
  let nameOk = false;
  if (!name) problems.push('Der Vereinsname fehlt.');
  else nameOk = nameFits(name, 'Der Vereinsname', problems);
  const parent = oneLine(form[FIELDS.parent]);
  const parentOk = Boolean(parent) && nameFits(parent, 'Der Name unter „Abteilung von“', problems);

  // The entry stands for the club: the parent when there is one.
  const clubName = parent || name;
  const id = clubName ? slugify(clubName) : '';
  const clubs = clubsDoc.clubs ?? [];
  const owners = [...clubs, ...(clubsDoc.platforms ?? [])];
  if (clubName && !id) problems.push(parent ? 'Aus dem Namen unter „Abteilung von“ lässt sich keine Kennung bilden.' : 'Aus dem Vereinsnamen lässt sich keine Kennung bilden.');
  const aliases = parent && name && nameKey(parent) !== nameKey(name) && departmentAlias(name, parent) ? [parent, name] : [clubName];

  const labelToId = new Map(sportsDoc.sports.map((s) => [s.label.toLowerCase(), s.id]));
  const picked = (form[FIELDS.sports] ?? '').split(/,\s+/).map((s) => s.trim()).filter(Boolean);
  const sports = [];
  for (const label of picked) {
    const sid = labelToId.get(label.toLowerCase());
    if (!sid) problems.push(`Unbekannte Sportart „${label}".`);
    else if (!sports.includes(sid)) sports.push(sid);
  }
  if (!picked.length) problems.push('Bitte mindestens eine Sportart wählen.');

  // http is fine for a website the page only links to (the registry allows it); feeds must be https.
  const website = formUrl((form[FIELDS.website] ?? '').trim(), 'Die Website', ['https:', 'http:'], problems);

  if (id) {
    // Only names and a website that passed their checks take part — nothing unchecked is echoed.
    const checked = [parentOk && parent, nameOk && name].filter(Boolean);
    const probe = { id, name: checked[0], aliases: checked, website: website ?? undefined };
    const conflict = departmentConflict(probe, owners);
    if (conflict) problems.push(conflictProblem(conflict, { shown: nameOk ? `„${name}“` : 'Der Verein', parent, website }));
  }

  const districtRaw = (form[FIELDS.district] ?? '').trim();
  const district = districtRaw && districtRaw !== UNKNOWN_DISTRICT ? districtRaw : null;
  if (district && !DISTRICTS.includes(district)) problems.push(`Unbekannter Stadtbezirk „${districtRaw}".`);

  if (!/^- \[[xX]\]/m.test(form[FIELDS.consent] ?? '')) problems.push('Bitte bestätigen, dass du den Verein eintragen darfst.');

  const calendarUrl = (form[FIELDS.calendar] ?? '').trim();
  let detection = null;
  const sources = [];
  // Checked like the website before anything is fetched: detection hands an address that is a calendar back as given.
  const feedUrl = calendarUrl ? formUrl(webcalToHttps(calendarUrl), 'Die Kalender-Adresse', ['https:'], problems) : null;
  if (feedUrl) {
    detection = await detect(feedUrl);
    if (detection.ok) {
      // What detection found on the page (a linked export, an embed) is foreign text like the form's own.
      const found = detection.url === feedUrl ? feedUrl : formUrl(String(detection.url ?? ''), 'Die erkannte Kalender-Adresse', ['https:'], problems);
      if (found && hostLooksPrivate(found)) problems.push('Die erkannte Kalender-Adresse zeigt auf ein internes Netz.');
      else if (found) sources.push(sourceSnippet({ ...detection, url: found }));
    } else problems.push(`Unter der Kalender-Adresse wurde kein lesbarer Kalender gefunden: ${detection.diagnosis}`);
  }

  const club = {
    id, name: clubName, sports,
    ...(district ? { district } : {}),
    website: website ?? '', aliases, active: true, sources,
  };
  return { club, problems, detection, calendarUrl };
}

/** A code fence longer than any backtick run inside `text` (snapii's quoted()). */
export function quoted(text) {
  const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

/** The issue comment for a validation result. */
export function renderComment(result) {
  const lines = [];
  if (result.ok) {
    lines.push('Danke! Daraus ist ein Pull Request mit diesem Eintrag geworden:', '', quoted(JSON.stringify(result.club, null, 2)));
    if (result.detection?.ok) lines.push('', `Erkannte Kalenderquelle: **${result.detection.type}**`, '', quoted(result.detection.note));
    else lines.push('', 'Ohne Kalender-Adresse erscheint der Verein im Verzeichnis, aber noch ohne Termine.');
    lines.push('', 'Die Aufnahme prüft und übernimmt das Projekt von Hand.');
  } else {
    const cut = (p) => (p.length > MAX_PROBLEM ? `${[...p].slice(0, MAX_PROBLEM - 1).join('')}…` : p);
    const listed = result.problems.slice(0, MAX_PROBLEMS).map((p) => `- ${cut(p)}`);
    const rest = result.problems.length - listed.length;
    if (rest > 0) listed.push(`- … und ${rest} ${rest === 1 ? 'weiterer Punkt' : 'weitere Punkte'}.`);
    lines.push('Danke für den Vorschlag! Bevor daraus ein Eintrag werden kann, fehlt noch etwas:', '', quoted(listed.join('\n')), '', 'Bitte bearbeite das Issue (oben „…" → „Edit"); die Prüfung läuft dann von selbst noch einmal.');
  }
  const text = lines.join('\n');
  // Out of reach with the caps above; a body GitHub would refuse must still not cost the answer.
  return text.length > MAX_COMMENT ? CHECK_FAILED : text;
}

/**
 * The validate step: environment in, intake.json out. `files` holds what the
 * PR writes (paths relative to the repository root): the new club's file and
 * the club overview regenerated from the patched registry.
 */
export async function validate({ body, number, registryDir = REGISTRY_DIR, detect }) {
  const { docs, texts } = await readRegistry(registryDir);
  const form = parseIssueForm(body);
  const entry = await buildEntry(form, { clubsDoc: docs.clubs, sportsDoc: docs.sports, detect });
  let files = null;
  if (!entry.problems.length) {
    const file = { path: `clubs/${entry.club.id}.json`, kind: 'clubs', text: canonicalJson(entry.club), doc: entry.club };
    const clubsDoc = canonicalClubs({ ...docs.clubs, clubs: [...docs.clubs.clubs, entry.club] });
    const errors = validateRegistry({ clubs: clubsDoc, sports: docs.sports }, { texts: { ...texts, files: [...texts.files, file] } });
    if (errors.length) entry.problems.push(...errors.map((e) => `Der Eintrag passt nicht ins Verzeichnis: ${e}`));
    else {
      const overview = renderOverview({ clubs: clubsDoc.clubs, platforms: clubsDoc.platforms, sports: docs.sports.sports });
      files = [{ path: `registry/${file.path}`, text: file.text }, { path: OVERVIEW_FILE, text: overview }];
    }
  }
  const ok = entry.problems.length === 0;
  return { ok, number, club: entry.club, problems: entry.problems, detection: entry.detection, files: ok ? files : null, comment: renderComment({ ok, ...entry }) };
}

// --- publish: GitHub side effects, from the JSON only -------------------------

const run = promisify(execFile);
async function gh(args, input) {
  const pending = run('gh', args, { maxBuffer: 16 * 1024 * 1024, env: process.env });
  pending.child.stdin.end(input ?? '');
  const { stdout } = await pending;
  return stdout;
}
const ghJson = async (args, input) => JSON.parse(await gh(args, input));

/** The club overview, the one fixed path the bot writes besides a club file. */
export const OVERVIEW_FILE = 'docs/vereine.md';
/** The only paths the bot writes: one club file (its id comes from user text) and the overview. */
export const PUBLISH_PATH = /^(registry\/clubs\/[a-z0-9]+(-[a-z0-9]+)*\.json|docs\/vereine\.md)$/;

/**
 * validate's files, refused as a whole unless every path matches PUBLISH_PATH and carries text,
 * and the set is exactly one club file plus the overview.
 */
export function publishableFiles(files) {
  if (!Array.isArray(files) || files.length === 0) throw new Error('nothing to publish');
  for (const f of files) {
    if (typeof f?.path !== 'string' || !PUBLISH_PATH.test(f.path)) throw new Error(`refusing to write ${JSON.stringify(f?.path)}`);
    if (typeof f.text !== 'string') throw new Error(`no text for ${f.path}`);
  }
  const clubFiles = files.filter((f) => f.path !== OVERVIEW_FILE).length;
  if (files.length !== 2 || clubFiles !== 1) throw new Error(`refusing ${files.length} file(s): exactly one club file and ${OVERVIEW_FILE}`);
  return files;
}

/**
 * The bot's own pull requests among those `gh pr list --head <branch>` names: the filter knows the branch's name
 * only, so a pull request from a fork whose branch is called the same is listed too — and is nobody's to edit,
 * close or take for the issue's.
 */
export const PR_FIELDS = 'number,isCrossRepository';
export const ownPulls = (list) => (Array.isArray(list) ? list : []).filter((pr) => pr?.isCrossRepository === false);

/** The gh calls of an outcome that opens no pull request; `call` is gh (injected in tests). */
export async function answerWithoutPr(result, { repo, call = gh }) {
  const n = String(result?.number);
  if (!/^\d+$/.test(n)) throw new Error('issue number missing');
  // validate left no result (it broke or ran out of time): the issue still gets an answer.
  if (result.failed) {
    await call(['issue', 'comment', n, '--repo', repo, '--body-file', '-'], CHECK_FAILED);
    return 'failed';
  }
  await call(['issue', 'comment', n, '--repo', repo, '--body-file', '-'], result.comment);
  await call(['issue', 'edit', n, '--repo', repo, '--add-label', LABEL_NEEDS_INFO]);
  // An earlier version of the suggestion may have opened a pull request: it no longer stands for the issue.
  try {
    const open = ownPulls(JSON.parse(await call(['pr', 'list', '--repo', repo, '--head', `intake/issue-${n}`, '--state', 'open', '--json', PR_FIELDS])));
    for (const pr of open) {
      await call(['pr', 'close', String(pr.number), '--repo', repo, '--comment', `Der Vorschlag in #${n} wurde geändert und besteht die Prüfung nicht mehr.`]);
    }
  } catch (e) {
    console.error(`could not close the open pull request: ${e.message}`);
  }
  return 'needs-info';
}

export async function publish(result, { repo }) {
  const n = String(result.number);
  if (!/^\d+$/.test(n)) throw new Error('issue number missing');
  if (result.failed || !result.ok) return answerWithoutPr(result, { repo });
  const files = publishableFiles(result.files);
  const branch = `intake/issue-${n}`;
  const main = await ghJson(['api', `repos/${repo}/git/ref/heads/main`]);
  const baseCommit = await ghJson(['api', `repos/${repo}/git/commits/${main.object.sha}`]);
  const entries = [];
  for (const f of files) {
    const blob = await ghJson(['api', `repos/${repo}/git/blobs`, '--input', '-'], JSON.stringify({ content: f.text, encoding: 'utf-8' }));
    entries.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const tree = await ghJson(['api', `repos/${repo}/git/trees`, '--input', '-'], JSON.stringify({ base_tree: baseCommit.tree.sha, tree: entries }));
  const message = `feat(registry): add ${result.club.name} (Closes #${n})`;
  const commit = await ghJson(['api', `repos/${repo}/git/commits`, '--input', '-'], JSON.stringify({ message, tree: tree.sha, parents: [main.object.sha] }));
  let exists = true;
  try {
    await gh(['api', `repos/${repo}/git/ref/heads/${branch}`]);
  } catch {
    exists = false;
  }
  if (exists) await gh(['api', '-X', 'PATCH', `repos/${repo}/git/refs/heads/${branch}`, '--input', '-'], JSON.stringify({ sha: commit.sha, force: true }));
  else await gh(['api', `repos/${repo}/git/refs`, '--input', '-'], JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }));
  const prBody = `Adds ${result.club.id} from the issue form: ${files.map((f) => f.path).join(', ')}.\n\nCloses #${n}`;
  try {
    const open = ownPulls(await ghJson(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', PR_FIELDS]));
    if (open.length) await gh(['pr', 'edit', String(open[0].number), '--repo', repo, '--title', message, '--body', prBody]);
    else await gh(['pr', 'create', '--repo', repo, '--head', branch, '--base', 'main', '--title', message, '--body', prBody]);
  } catch (e) {
    // The suggestion is fine; only the bot could not open the PR. Say so, then fail the job.
    await gh(['issue', 'comment', n, '--repo', repo, '--body-file', '-'], `${result.comment}\n\n_Der Pull Request ließ sich nicht automatisch anlegen; der Eintrag wird von Hand übernommen._`);
    throw e;
  }
  await gh(['issue', 'comment', n, '--repo', repo, '--body-file', '-'], result.comment);
  await gh(['issue', 'edit', n, '--repo', repo, '--remove-label', LABEL_NEEDS_INFO]).catch(() => {});
  return 'pr';
}

async function main(mode) {
  const out = join(process.env.RUNNER_TEMP ?? process.cwd(), 'intake.json');
  if (mode === 'validate') {
    // The intake's own network budget: https/443 only, four lookups (redirects and robots.txt ride along), 10 s and 2 MB each.
    const net = createNet({ httpsOnly: true, maxRequests: 4, timeoutMs: 10_000, maxBytes: 2 * 1024 * 1024 });
    const result = await validate({ body: process.env.ISSUE_BODY, number: Number(process.env.ISSUE_NUMBER), detect: (url) => detectSource(url, { net }) });
    await writeFile(out, JSON.stringify(result, null, 2));
    console.log(result.ok ? `ok: ${result.club.id}` : `needs info: ${result.problems.length} problem(s)`);
  } else if (mode === 'publish') {
    let result;
    try {
      result = JSON.parse(await readFile(out, 'utf8'));
    } catch {
      result = { failed: true, number: Number(process.env.ISSUE_NUMBER) };
    }
    console.log(await publish(result, { repo: process.env.REPO }));
    if (result.failed) process.exitCode = 1;
  } else {
    console.error('usage: club-intake.mjs validate|publish');
    process.exitCode = 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main(process.argv[2]);
