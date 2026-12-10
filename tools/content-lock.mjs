/**
 * content-lock.mjs (v2.5, playbook §3a/§3b) — snapshots and verifies page content in dist/.
 *
 * Fields per page — orthogonal by construction:
 *   title  <title>
 *   meta   meta description
 *   h1     visible H1 text
 *   main   hash of all visible <main> text EXCEPT the H1 and link anchor text
 *   links  every body link: href | anchor text
 *   page   the page exists (added/removed)
 *
 *   node tools/content-lock.mjs                        strict verify — dist/ must match the lock exactly
 *   node tools/content-lock.mjs --allow "/about-us/:h1" scoped verify — pass only if every difference is inside the scope
 *   node tools/content-lock.mjs --allow-file scope.txt one scope entry per line
 *   node tools/content-lock.mjs --write                snapshot (a HUMAN action — the AI never blesses its own change)
 *
 * v2.1 additions (TradeUp Web, dashboard spec §8.4 and §9.2):
 *   --json                   print { baseLockSha, diffs: [{ url, field, detail }] } and exit 0 whatever the drift,
 *                            so CI can upload it as the lock-diff.json artifact. baseLockSha is the git blob sha
 *                            of the lock the comparison ran against (null when there is no git or no lock).
 *   --lock <path>            the lock file to read and, with --write, to write (default tools/content-lock.json).
 *                            CI writes the proposed lock to a temporary path and uploads it as proposed-lock.json.
 *   --allow-from-pr-body     read PR_BODY from the environment and accumulate every "Content-scope:" line declared
 *                            since the lock file last changed (PR body plus commit messages), exactly as build-check
 *                            did in shell. With no scope found this runs the strict verify.
 *
 * v2.2: anchors are read whatever their case or quoting (<A HREF='...'> counts as a link), <main> runs to the LAST
 *   </main>, and a page with more than one <main> is a structure error: the verify fails and --json reports lockError.
 *
 * v2.3 (TradeUp Web review):
 *   - Comments, scripts, styles, templates and noscript blocks are removed before anything is read, so a commented-out
 *     <main>, a "</main>" string inside a script or an <h1> inside a comment cannot move a field.
 *   - <title> and the description <meta> are parsed tolerantly: any attribute order, single or double quotes.
 *   - On a pull request (GITHUB_BASE_REF set, or --base-lock <ref>) every comparison runs against the lock on the PR
 *     base, never against the lock in the working tree: a branch cannot pass by re-snapshotting its own lock. On the
 *     production branch itself (no base) the working-tree lock is the reference, as before.
 *   - On a dashboard branch (GITHUB_HEAD_REF dash/*, or --dashboard-branch) the scope comes from the pull request body
 *     only: exactly one Content-scope line, and a Content-scope line in any commit of the branch fails the check.
 *
 * v2.5: migration. When the production branch has no v2 lock yet (none, not JSON, or the pre-3.4 format), a pull request
 *   has no live reference to compare with, so the branch's own v2 lock, written by a person through the Refresh content
 *   lock workflow, is the reference and the verify is strict (scope lines are ignored). --json reports "migration".
 *   Once a v2 lock is on the production branch this path never runs again.
 * v2.4: on a pull request the accumulated scope (--allow-from-pr-body) spans every commit the branch adds (BASE..HEAD),
 *   so a lock refresh committed on the branch no longer hides the Content-scope lines declared before it; on the
 *   production branch the range is still "since the lock file last changed".
 *
 * Scope grammar: "<path>:<field>", field ∈ title|meta|h1|main|links|page|*; path may end in * (prefix).
 */
import { readdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const flagValue = (name) => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
const DIST = 'dist', LOCK = flagValue('--lock') || 'tools/content-lock.json';
const FIELDS = ['title', 'meta', 'h1', 'main', 'links'];
const HEAD_REF = flagValue('--head-ref') ?? process.env.GITHUB_HEAD_REF ?? '';
const BASE_REF = flagValue('--base-lock') ?? process.env.GITHUB_BASE_REF ?? '';
const DASHBOARD_BRANCH = args.includes('--dashboard-branch') || HEAD_REF.startsWith('dash/');

function walk(d, o = []) { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p, o) : o.push(p); } return o; }
const decode = (s) => s.replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#38;/g, '&').replace(/&nbsp;/g, ' ');
const strip = (s) => decode(s.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
/** Markup the browser never shows as text, removed before any field is read. */
const clean = (s) => s
  .replace(/<!--[\s\S]*?-->/g, ' ')
  .replace(/<script\b[\s\S]*?<\/script\s*>/gi, ' ')
  .replace(/<style\b[\s\S]*?<\/style\s*>/gi, ' ')
  .replace(/<template\b[\s\S]*?<\/template\s*>/gi, ' ')
  .replace(/<noscript\b[\s\S]*?<\/noscript\s*>/gi, ' ');

const ANCHOR = /<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a\s*>/gi;
const ATTR = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;

/** Attributes of one tag, lower-cased names, whatever the order or quoting. */
function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(ATTR)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}
function metaDescription(s) {
  for (const m of s.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if ((a.name ?? a.property ?? '').toLowerCase() === 'description') return a.content ?? '';
  }
  return '';
}

function snapshot() {
  const snap = {}, errors = [];
  for (const f of walk(DIST).filter((f) => f.endsWith('.html')).sort()) {
    const url = f.replace(/^dist/, '').replace(/index\.html$/, '');
    if (/link-map/.test(url)) continue;
    const s = clean(readFileSync(f, 'utf8'));
    // One <main> per page; its content runs to the LAST </main>, so a stray </main> inside the copy cannot hide what follows.
    const opens = [...s.matchAll(/<main\b[^>]*>/gi)], closes = [...s.matchAll(/<\/main\s*>/gi)];
    if (opens.length > 1 || closes.length > 1) errors.push(`${url}: expected exactly one <main> element, found ${opens.length} opening and ${closes.length} closing tags`);
    const open = opens[0], close = closes[closes.length - 1];
    let main = open && close && close.index > open.index ? s.slice(open.index + open[0].length, close.index) : '';
    const h1raw = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i.exec(main)?.[0] || '';
    const links = [...main.matchAll(ANCHOR)].map((m) => ({ href: (m[1] ?? m[2] ?? '').trim(), text: m[3] })).filter((a) => !a.href.startsWith('tel:')).map((a) => `${a.href} | ${strip(a.text)}`);
    // main = everything visible except the H1 and the link anchor text (those are their own fields)
    let body = main.replace(h1raw, ' ').replace(/<a\s[^>]*>[\s\S]*?<\/a\s*>/gi, ' ');
    snap[url] = {
      title: decode(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(s)?.[1]?.replace(/\s+/g, ' ').trim() || ''),
      meta: decode(metaDescription(s)),
      h1: strip(h1raw),
      main: createHash('sha256').update(strip(body)).digest('hex').slice(0, 16),
      links,
    };
  }
  return { snap, errors };
}

function diff(lock, snap) {
  const out = []; // { url, field, detail }
  for (const url of new Set([...Object.keys(lock), ...Object.keys(snap)])) {
    const a = lock[url], b = snap[url];
    if (!a) { out.push({ url, field: 'page', detail: 'new page (not in lock)' }); continue; }
    if (!b) { out.push({ url, field: 'page', detail: 'page missing from build' }); continue; }
    for (const k of ['title', 'meta', 'h1']) if (a[k] !== b[k]) out.push({ url, field: k, detail: `"${a[k]}" → "${b[k]}"` });
    if (a.main !== b.main) out.push({ url, field: 'main', detail: 'body copy changed' });
    const la = new Set(a.links || []), lb = new Set(b.links || []);
    for (const l of la) if (!lb.has(l)) out.push({ url, field: 'links', detail: `removed → ${l}` });
    for (const l of lb) if (!la.has(l)) out.push({ url, field: 'links', detail: `added → ${l}` });
  }
  return out;
}

function parseScope(entries) {
  return entries.map((e) => e.trim()).filter(Boolean).map((e) => {
    const i = e.lastIndexOf(':'); if (i < 0) throw new Error(`bad scope "${e}" — expected <path>:<field>`);
    const path = e.slice(0, i), field = e.slice(i + 1);
    if (!['*', 'page', ...FIELDS].includes(field)) throw new Error(`bad field "${field}" in scope "${e}"`);
    return { path, field, prefix: path.endsWith('*') ? path.slice(0, -1) : null };
  });
}
const inScope = (d, scope) => scope.some((s) => (s.prefix !== null ? d.url.startsWith(s.prefix) : d.url === s.path) && (s.field === '*' || s.field === d.field));
const scopeLines = (text) => text.replace(/\r/g, '').split('\n').map((l) => /^Content-scope:(.*)$/.exec(l)).filter(Boolean).map((m) => m[1].trim());

// ---- git helpers (v2.1): every call is best effort; outside a repository they return null ----
function git(gitArgs) {
  try { return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\r/g, ''); } catch { return null; }
}
/** The ref a base branch name resolves to: origin/<name> when fetched, else <name>; a ref with a slash is used as given. */
function resolveRef(name) {
  if (!name) return null;
  if (name.includes('/')) return name;
  return git(['rev-parse', '--verify', '-q', `origin/${name}`]) ? `origin/${name}` : name;
}
const BASE = resolveRef(BASE_REF);
const blobSha = (ref) => (isAbsolute(LOCK) ? null : (git(['rev-parse', '--verify', '-q', `${ref}:${LOCK}`]) || '').trim() || null);

/**
 * The lock the build is compared with: on a pull request the lock on the base branch (what is live), otherwise the
 * lock file in the working tree. Returns { pages, source, sha } or { error }.
 */
function referenceLock() {
  if (BASE) {
    const text = git(['show', `${BASE}:${LOCK}`]);
    let parsed = null; try { parsed = text === null ? null : JSON.parse(text); } catch { parsed = null; }
    if (parsed && parsed._version === 2) return { pages: parsed.pages, source: `${BASE}:${LOCK}`, sha: blobSha(BASE) };
    // Migration (v2.5): the production branch carries no v2 lock, so there is nothing live to compare with. The
    // branch's own v2 lock, which a person wrote with the Refresh content lock workflow, is the reference instead.
    const reason = text === null ? `no ${LOCK} on ${BASE}` : !parsed ? `${LOCK} on ${BASE} is not JSON` : `content lock on ${BASE} is not v2`;
    if (!existsSync(LOCK)) return { error: `${reason}, and this branch has no ${LOCK} either; a person creates the first v2 lock with the Refresh content lock workflow` };
    let own; try { own = JSON.parse(readFileSync(LOCK, 'utf8')); } catch (err) { return { error: `${reason}, and ${LOCK} on this branch is not JSON: ${err.message}` }; }
    if (own._version !== 2) return { error: `${reason}, and the lock on this branch is not v2 either; a person creates the first v2 lock with the Refresh content lock workflow` };
    return { pages: own.pages, source: LOCK, sha: blobSha('HEAD'), migration: reason };
  }
  if (!existsSync(LOCK)) return { error: `no ${LOCK}` };
  let parsed; try { parsed = JSON.parse(readFileSync(LOCK, 'utf8')); } catch (err) { return { error: `${LOCK} is not JSON: ${err.message}` }; }
  if (parsed._version !== 2) return { error: 'content lock is not v2' };
  return { pages: parsed.pages, source: LOCK, sha: blobSha('HEAD') };
}

/**
 * Every "Content-scope:" line in the PR body and in commit messages (human branches). On a pull request the reference
 * is the base branch's lock, so every commit the branch adds counts (BASE..HEAD), a lock refresh on the branch included;
 * on the production branch itself the messages since the lock file last changed count.
 */
function accumulatedScope(prBody) {
  let range, since;
  if (BASE) { range = `${BASE}..HEAD`; since = `commits since ${BASE}`; }
  else {
    const lastLock = (git(['log', '-1', '--format=%H', '--', LOCK]) || '').trim();
    range = lastLock ? `${lastLock}..HEAD` : 'HEAD';
    since = `since the lock last changed, ${lastLock || 'start of history'}`;
  }
  const messages = git(['log', '--format=%B', range]) || '';
  const entries = [...scopeLines(prBody), ...scopeLines(messages)].join(',').split(',').map((s) => s.trim()).filter(Boolean);
  return { since, entries };
}

/** Dashboard branches: the pull request body carries exactly one Content-scope line and no commit may carry one. */
function dashboardScope(prBody) {
  const lines = scopeLines(prBody);
  if (lines.length !== 1) {
    console.error(`content lock: a dashboard branch declares exactly one Content-scope line in the pull request body (found ${lines.length})`);
    process.exit(1);
  }
  const range = BASE ? `${BASE}..HEAD` : 'HEAD';
  const messages = git(['log', '--format=%B', range]) || '';
  if (scopeLines(messages).length) {
    console.error('content lock: a commit on a dashboard branch carries a Content-scope line; only the pull request body declares scope');
    process.exit(1);
  }
  return { entries: lines[0].split(',').map((s) => s.trim()).filter(Boolean) };
}

// ---- main ----
const { snap, errors: structureErrors } = snapshot();
if (args.includes('--json')) {
  const reference = referenceLock();
  const result = { baseLockSha: reference.error ? null : reference.sha, diffs: [] };
  if (reference.error) result.lockError = reference.error;
  else { result.diffs = diff(reference.pages, snap); result.lockSource = reference.source; if (reference.migration) result.migration = reference.migration; }
  if (structureErrors.length) result.lockError = structureErrors.join('; ');
  process.stdout.write(JSON.stringify(result, null, 1) + '\n'); process.exit(0);
}
if (structureErrors.length) {
  console.error('content lock: structure error — the built pages cannot be snapshotted reliably:\n' + structureErrors.map((e) => ` - ${e}`).join('\n'));
  process.exit(1);
}
if (args.includes('--write')) {
  writeFileSync(LOCK, JSON.stringify({ _version: 2, pages: snap }, null, 1));
  console.log(`content lock written (v2): ${Object.keys(snap).length} pages`); process.exit(0);
}
const reference = referenceLock();
if (reference.error) { console.error(`${reference.error} — a person creates the lock with --write.`); process.exit(1); }
const diffs = diff(reference.pages, snap);

let scope = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--allow') scope.push(...args[++i].split(','));
  if (args[i] === '--allow-file') scope.push(...readFileSync(args[++i], 'utf8').split('\n'));
}
if (reference.migration) {
  console.log(`content lock: ${reference.migration}; this branch carries the first v2 lock, so the verify is strict against it (migration) and scope lines are ignored`);
  scope = [];
} else if (args.includes('--allow-from-pr-body')) {
  if (DASHBOARD_BRANCH) {
    const found = dashboardScope(process.env.PR_BODY || '');
    console.log(`Dashboard branch ${HEAD_REF || ''}: scope from the pull request body only: ${found.entries.join(', ')}`);
    scope.push(...found.entries);
  } else {
    const found = accumulatedScope(process.env.PR_BODY || '');
    if (found.entries.length) {
      console.log(`Accumulated scope (${found.since}): ${found.entries.join(', ')}`);
      scope.push(...found.entries);
    } else console.log('No Content-scope declared since the last lock refresh — strict verify.');
  }
}
console.log(`reference lock: ${reference.source}`);
if (scope.length) {
  const parsed = parseScope(scope);
  const inside = diffs.filter((d) => inScope(d, parsed)), outside = diffs.filter((d) => !inScope(d, parsed));
  console.log(`scope: ${scope.join(', ')}`);
  console.log(inside.length ? `in scope (${inside.length}):\n` + inside.map((d) => `  ✓ ${d.url} [${d.field}] ${d.detail}`).join('\n') : 'in scope: (no change detected inside the declared scope)');
  if (outside.length) {
    console.error(`OUT OF SCOPE (${outside.length}) — revision is wrong, fix before handing back:\n` + outside.map((d) => `  ✗ ${d.url} [${d.field}] ${d.detail}`).join('\n'));
    process.exit(1);
  }
  console.log('scoped verify: PASS — nothing outside the declared scope changed'); process.exit(0);
}
if (diffs.length) {
  console.error('CONTENT LOCK FAILED — unblessed content change:\n' + diffs.map((d) => ` - ${d.url} [${d.field}] ${d.detail}`).join('\n') + '\n\nDeclare the scope: node tools/content-lock.mjs --allow "<path>:<field>". A person refreshes the lock on merge (--write / Refresh content lock).');
  process.exit(1);
}
console.log(`content lock: ${Object.keys(snap).length} pages verified, no drift`);
