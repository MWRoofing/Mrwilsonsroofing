/**
 * data-validate.mjs (dashboard spec §6.1, §6.2, §9.2) — the data files behind every page are sound.
 *
 * For every data file of a page type declared in tradeup.site.json:
 *   - fields match the page type's schema (schemas/*.json): type, required, maxLength, nested items
 *   - no placeholder text anywhere (lorem, ipsum, TBD, XXX, "[insert")
 *   - a blog post's author is a team member slug in the client data file (contract paths.clientData); the contract
 *     may declare none, and then the author is not checked (a notice says so); a declared file that is missing fails
 *   - a location page carries at least one genuine local-proof item (playbook §6)
 * and across the whole repository:
 *   - no data-driven URL collides with a static route in src/pages, a _redirects source, or another data entry
 *   - the site menu file (contract "menu"), when declared, matches its schema and links only to pages that exist
 *
 * The changed set diffs `<base>...HEAD`, where the base is `origin/<base>` when that ref exists (a pull-request checkout
 * fetches the base branch there and makes no local branch of its name, whatever its spelling, slash or not) and the
 * name itself otherwise; the list is read NUL-separated (`git diff -z`), so a path git would otherwise quote (a
 * non-ASCII letter, a double quote, a backslash) is validated like any other.
 *
 *   node tools/data-validate.mjs                 changed data files against the PR base (GITHUB_BASE_REF or main), collisions over all
 *   node tools/data-validate.mjs --all           every data file
 *   node tools/data-validate.mjs --base main     explicit base ref
 *   node tools/data-validate.mjs --root <dir>    repository root (default: current directory)
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative, sep, extname } from 'node:path';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const flagValue = (name) => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
const ROOT = flagValue('--root') || process.cwd();
const CONTRACT = flagValue('--contract') || 'tradeup.site.json';
const PLACEHOLDER = /\b(lorem|ipsum|tbd|xxx)\b|\[insert/i;
const errors = [];
const notices = [];
const fail = (file, message) => errors.push(`${file}: ${message}`);
const rel = (p) => p.split(sep).join('/');
const abs = (p) => join(ROOT, p);

function readJson(path) {
  try { return JSON.parse(readFileSync(abs(path), 'utf8')); } catch (err) { fail(path, `invalid JSON (${err.message})`); return undefined; }
}

/** git's trimmed stdout, or null when the command fails. `raw` keeps the output as written, for NUL-separated lists. */
function git(gitArgs, raw = false) {
  try { const out = execFileSync('git', gitArgs, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); return raw ? out : out.trim(); } catch { return null; }
}

/* ------------------------------------------------------------- data files */

function splitPattern(dataPath) {
  const i = dataPath.indexOf('{slug}');
  if (i < 0) return null;
  const prefix = dataPath.slice(0, i), suffix = dataPath.slice(i + 6);
  const dir = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix.slice(0, prefix.lastIndexOf('/'));
  return { prefix, suffix, dir };
}

function listDataFiles(def) {
  const parts = splitPattern(def.dataPath);
  if (!parts || !existsSync(abs(parts.dir))) return [];
  return readdirSync(abs(parts.dir))
    .map((name) => `${parts.dir}/${name}`)
    .filter((p) => p.startsWith(parts.prefix) && p.endsWith(parts.suffix) && statSync(abs(p)).isFile())
    .map((p) => ({ path: p, slug: p.slice(parts.prefix.length, p.length - parts.suffix.length) }))
    .filter((f) => f.slug && !f.slug.includes('/'));
}

/** Minimal front matter reader: "key: value", quoted strings, numbers, booleans, [a, b] and "- item" lists. */
function parseFrontmatter(src) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(src);
  if (!m) return { frontmatter: {}, body: src };
  const frontmatter = {};
  let currentKey = null;
  const scalar = (v) => {
    const t = v.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return t;
  };
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && currentKey) {
      if (!Array.isArray(frontmatter[currentKey])) frontmatter[currentKey] = [];
      frontmatter[currentKey].push(scalar(item[1]));
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    currentKey = kv[1];
    const v = kv[2].trim();
    if (v === '') frontmatter[currentKey] = undefined;
    else if (v.startsWith('[') && v.endsWith(']')) frontmatter[currentKey] = v.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean).map(scalar);
    else frontmatter[currentKey] = scalar(v);
  }
  return { frontmatter, body: m[2] };
}

function loadDoc(path) {
  const src = readFileSync(abs(path), 'utf8');
  if (extname(path) === '.md' || extname(path) === '.mdx') return parseFrontmatter(src);
  try { return JSON.parse(src); } catch (err) { fail(path, `invalid JSON (${err.message})`); return undefined; }
}

/* ------------------------------------------------------------ schema rules */

function resolvePointer(doc, pointer) {
  if (pointer === '' || pointer === '/') return doc;
  let cur = doc;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = Array.isArray(cur) ? cur[Number(key)] : cur[key];
    if (cur === undefined) return undefined;
  }
  return cur;
}

const isEmpty = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

function typeProblem(type, v) {
  switch (type) {
    case 'string': case 'text': case 'html': case 'image': return typeof v === 'string' ? null : 'must be a string';
    case 'url': return typeof v === 'string' && (v.startsWith('/') || /^https?:\/\//.test(v)) ? null : 'must be a URL path or absolute URL';
    case 'slug': return typeof v === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) ? null : 'must be a lowercase hyphenated slug';
    case 'date': return (v instanceof Date) || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) ? null : 'must be a date (YYYY-MM-DD)';
    case 'number': return typeof v === 'number' && Number.isFinite(v) ? null : 'must be a number';
    case 'boolean': return typeof v === 'boolean' ? null : 'must be true or false';
    case 'images': case 'blocks': case 'list': return Array.isArray(v) ? null : 'must be a list';
    case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v) ? null : 'must be an object';
    default: return null;
  }
}

function validateFields(file, fields, doc, where = '') {
  for (const field of fields) {
    const label = `${where}${field.path}`;
    const v = resolvePointer(doc, field.path);
    if (isEmpty(v)) {
      if (field.required) fail(file, `${label} is required`);
      continue;
    }
    const problem = typeProblem(field.type, v);
    if (problem) { fail(file, `${label} ${problem}`); continue; }
    if (field.maxLength && typeof v === 'string' && v.length > field.maxLength) fail(file, `${label} is ${v.length} characters (max ${field.maxLength})`);
    if (field.type === 'object' && Array.isArray(field.fields)) validateFields(file, field.fields, v, `${label}`);
    if (Array.isArray(v) && field.item) {
      v.forEach((element, i) => {
        if (field.item.type === 'object' && Array.isArray(field.item.fields)) {
          if (element === null || typeof element !== 'object') { fail(file, `${label}/${i} must be an object`); return; }
          validateFields(file, field.item.fields, element, `${label}/${i}`);
        } else {
          const p = typeProblem(field.item.type, element);
          if (p) fail(file, `${label}/${i} ${p}`);
        }
      });
    }
    if (field.type === 'blocks') {
      v.forEach((b, i) => { if (!b || typeof b !== 'object' || typeof b.type !== 'string') fail(file, `${label}/${i} must be a block with a type`); });
    }
  }
}

function scanPlaceholders(file, value, pointer = '') {
  if (typeof value === 'string') {
    const m = PLACEHOLDER.exec(value);
    if (m) fail(file, `placeholder text "${m[0]}" at ${pointer || '/'}`);
  } else if (Array.isArray(value)) value.forEach((v, i) => scanPlaceholders(file, v, `${pointer}/${i}`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) scanPlaceholders(file, v, `${pointer}/${k}`);
}

function pageUrl(def, doc, slug) {
  if (def.urlField) {
    const v = resolvePointer(doc, `/${def.urlField}`) ?? resolvePointer(doc, `/frontmatter/${def.urlField}`);
    return typeof v === 'string' ? normaliseUrl(v) : null;
  }
  if (def.urlPattern) return normaliseUrl(def.urlPattern.replace('{slug}', slug));
  return null;
}

function normaliseUrl(u) {
  let out = u.trim();
  if (/^https?:\/\//.test(out)) out = out.replace(/^https?:\/\/[^/]+/, '');
  if (!out.startsWith('/')) out = `/${out}`;
  if (!out.endsWith('/')) out += '/';
  return out.replace(/\/{2,}/g, '/');
}

/* ------------------------------------------------------------ static routes */

function staticRoutes() {
  const dir = abs('src/pages');
  const routes = [];
  if (!existsSync(dir)) return routes;
  (function walk(d) {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const r = rel(relative(dir, p));
      if (r.split('/').some((seg) => seg.includes('['))) continue;
      const ext = extname(r);
      if (!['.astro', '.md', '.mdx', '.html'].includes(ext)) continue;
      let url = r.slice(0, -ext.length);
      if (url === '404') continue;
      url = url.endsWith('/index') ? url.slice(0, -'/index'.length) : url === 'index' ? '' : url;
      routes.push({ url: normaliseUrl(url), file: `src/pages/${r}` });
    }
  })(dir);
  return routes;
}

function redirectSources(path) {
  if (!path || !existsSync(abs(path))) return [];
  return readFileSync(abs(path), 'utf8').split(/\r?\n/)
    .map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => ({ url: normaliseUrl(l.split(/\s+/)[0]), file: path }))
    .filter((r) => !r.url.includes('*') && !r.url.includes(':'));
}

/* ------------------------------------------------------------------- main */

if (!existsSync(abs(CONTRACT))) { console.error(`data-validate: ${CONTRACT} is missing`); process.exit(1); }
const contract = readJson(CONTRACT);
if (!contract || !contract.pageTypes || !contract.paths) { console.error(`data-validate: ${CONTRACT} is not a site contract`); process.exit(1); }

// The client data file is optional in the contract: undeclared, there are no team slugs and a blog author is not
// checked (a notice says so); declared but missing is a failure.
const clientPath = contract.paths.clientData;
const client = clientPath && existsSync(abs(clientPath)) ? readJson(clientPath) : undefined;
if (clientPath && !client) fail(clientPath, 'client data file is missing');
const teamSlugs = new Set((client?.team || []).map((t) => (typeof t === 'string' ? t : t?.slug)).filter(Boolean));

let changed = null;
if (!args.includes('--all')) {
  const base = flagValue('--base') || process.env.GITHUB_BASE_REF || contract.site?.productionBranch || 'main';
  // origin/<base> when that ref exists (a pull-request checkout), else the name itself, whatever its spelling.
  const ref = git(['rev-parse', '--verify', '-q', `origin/${base}`]) ? `origin/${base}` : base;
  // NUL-separated paths: one git would quote on a text line (a non-ASCII letter, a double quote) arrives as written.
  const out = git(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=ACMR', `${ref}...HEAD`], true);
  if (out === null) notices.push(`cannot diff against ${ref}; validating every data file`);
  else changed = new Set(out.split('\0').filter(Boolean));
}

const schemas = {};
for (const [type, def] of Object.entries(contract.pageTypes)) {
  if (!def.schema || !existsSync(abs(def.schema))) { fail(def.schema || `pageTypes.${type}.schema`, `schema for page type "${type}" is missing`); continue; }
  const s = readJson(def.schema);
  if (s && !Array.isArray(s.fields)) fail(def.schema, 'schema has no fields array');
  schemas[type] = s;
}

const entries = [];
let checked = 0;
for (const [type, def] of Object.entries(contract.pageTypes)) {
  const schema = schemas[type];
  for (const f of listDataFiles(def)) {
    const doc = loadDoc(f.path);
    if (doc === undefined) continue;
    entries.push({ type, def, file: f.path, url: pageUrl(def, doc, f.slug) });
    if (changed && !changed.has(f.path)) continue;
    checked++;
    if (schema && Array.isArray(schema.fields)) validateFields(f.path, schema.fields, doc);
    scanPlaceholders(f.path, doc);
    const rules = schema?.rules || {};
    if (rules.authorMustBeTeamMember || type === 'blogPost') {
      const author = resolvePointer(doc, '/frontmatter/author') ?? resolvePointer(doc, '/author');
      if (!isEmpty(author)) {
        if (!clientPath) notices.push(`${f.path}: author not checked: no client data file is declared`);
        else if (!teamSlugs.has(String(author))) fail(f.path, `author "${author}" is not a team member slug in ${clientPath}`);
      }
    }
    if (rules.requiresLocalProof || def.requiresLocalProof) {
      const proof = resolvePointer(doc, '/localProof');
      const genuine = Array.isArray(proof) && proof.some((p) => (typeof p === 'string' && p.trim()) || (p && typeof p === 'object' && typeof p.text === 'string' && p.text.trim()));
      if (!genuine) fail(f.path, 'location page needs at least one local-proof item with text (playbook 6); otherwise add the city to the service areas instead');
    }
  }
}

// Route collisions: creatable (data-driven) pages against static routes, redirect sources and each other.
const statics = staticRoutes();
const redirects = redirectSources(contract.paths.redirects);
const seen = new Map();
for (const e of entries) {
  if (!e.url) { if (e.def.creatable) fail(e.file, 'no URL could be determined for this data-driven page'); continue; }
  if (!e.def.creatable) continue;
  const dup = seen.get(e.url);
  if (dup) fail(e.file, `URL ${e.url} is also declared by ${dup}`);
  else seen.set(e.url, e.file);
  for (const s of statics) if (s.url === e.url) fail(e.file, `URL ${e.url} collides with the static route ${s.file} (static routes win, the data page would never render)`);
  for (const r of redirects) if (r.url === e.url) fail(e.file, `URL ${e.url} is a redirect source in ${r.file}`);
}
for (const s of statics) for (const r of redirects) if (s.url === r.url) notices.push(`${r.file}: redirect source ${r.url} is also a static route (${s.file})`);

// The site menu (contract "menu"): the file validates against its schema, carries no placeholder text, and
// every internal link points at a page that exists (a static route or a data-driven page).
if (contract.menu && contract.menu.dataPath) {
  const menuFile = contract.menu.dataPath;
  if (!existsSync(abs(menuFile))) fail(menuFile, 'the menu file declared in tradeup.site.json is missing');
  else {
    const menuDoc = loadDoc(menuFile);
    const menuSchema = contract.menu.schema ? readJson(contract.menu.schema) : null;
    if (menuDoc !== undefined) {
      if (menuSchema && Array.isArray(menuSchema.fields)) validateFields(menuFile, menuSchema.fields, menuDoc);
      scanPlaceholders(menuFile, menuDoc);
      const known = new Set([...statics.map((s) => s.url), ...entries.filter((e) => e.url).map((e) => e.url)]);
      const links = [];
      (function collect(v, pointer) {
        if (Array.isArray(v)) v.forEach((x, i) => collect(x, `${pointer}/${i}`));
        else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
          if (k === 'href' && typeof x === 'string') links.push({ href: x, pointer: `${pointer}/${k}` });
          else collect(x, `${pointer}/${k}`);
        }
      })(menuDoc, '');
      for (const { href, pointer } of links) {
        if (/^https?:\/\//.test(href) || href.startsWith('#') || /^(mailto|tel):/.test(href)) continue;
        if (!href.startsWith('/')) { fail(menuFile, `${pointer}: link "${href}" must be a site path or an absolute URL`); continue; }
        if (!known.has(normaliseUrl(href))) fail(menuFile, `${pointer}: link ${href} points at no page of this site`);
      }
    }
  }
}

for (const n of notices) console.log(`notice: ${n}`);
if (errors.length) {
  console.error(`data-validate: ${errors.length} problem(s)`);
  for (const e of errors) console.error(`  ✗ ${e}`);
  process.exit(1);
}
console.log(`data-validate: ${checked} data file(s) checked, ${entries.length} page(s) indexed, no problems`);
