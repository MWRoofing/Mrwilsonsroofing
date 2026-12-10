/**
 * repo-hygiene.mjs (dashboard spec §22.3, playbook §10b) — the repository surface is neutral.
 *
 *   - no assistant instruction files or editor-agent folders anywhere (tools/repo-hygiene-rules.json forbiddenPaths)
 *   - package.json has "author": "TradeUp OS" and "private": true
 *   - README.md starts with "TradeUp OS site:" (a leading heading marker is fine)
 *   - workflow names carry no tool or framework name (tools/clean-output-terms.json hardFail)
 *
 *   node tools/repo-hygiene.mjs [--root <dir>]
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const args = process.argv.slice(2);
const flagValue = (n) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
const ROOT = flagValue('--root') || process.cwd();
const abs = (p) => join(ROOT, p);
const rel = (p) => relative(ROOT, p).split(sep).join('/');
const problems = [];

const rules = JSON.parse(readFileSync(abs('tools/repo-hygiene-rules.json'), 'utf8'));
const terms = existsSync(abs('tools/clean-output-terms.json')) ? JSON.parse(readFileSync(abs('tools/clean-output-terms.json'), 'utf8')) : { hardFail: [] };
const ignore = new Set(rules.ignoreDirectories || ['node_modules', 'dist', '.git']);
const BUILD_DIRS = new Set(['node_modules', '.git', 'dist', '.astro', '.wrangler']);
const termPatterns = (terms.hardFail || []).map((t) => ({ term: t, re: new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?=[^a-z0-9]|$)`, 'i') }));
const termIn = (text) => termPatterns.find((p) => p.re.test(text))?.term;

const forbiddenDirs = new Set((rules.forbiddenPaths || []).filter((p) => p.endsWith('/')).map((p) => p.slice(0, -1).split('/').pop()));
const forbiddenFiles = new Set((rules.forbiddenPaths || []).filter((p) => !p.endsWith('/')).map((p) => p.split('/').pop()));
const forbiddenExact = new Set((rules.forbiddenPaths || []).map((p) => p.replace(/\/$/, '')));

function walk(dir, depth) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const r = rel(p);
    const isDir = statSync(p).isDirectory();
    // Dependency and build directories are skipped anywhere; the other ignored names (a content inbox such as
    // "incoming") only at the repository root, so a forbidden file cannot hide under a nested directory of that name.
    const skip = isDir && (BUILD_DIRS.has(name) || (depth === 0 && ignore.has(name)));
    if (skip) continue;
    if (forbiddenExact.has(r) || (isDir && forbiddenDirs.has(name)) || (!isDir && forbiddenFiles.has(name))) problems.push(`${r}${isDir ? '/' : ''}: assistant or editor-agent file is not allowed in a client repository`);
    if (isDir) walk(p, depth + 1);
  }
}
walk(ROOT, 0);

if (existsSync(abs('package.json'))) {
  try {
    const pkg = JSON.parse(readFileSync(abs('package.json'), 'utf8'));
    if (pkg.author !== rules.packageAuthor) problems.push(`package.json: "author" must be "${rules.packageAuthor}" (is ${JSON.stringify(pkg.author ?? null)})`);
    if (pkg.private !== true) problems.push('package.json: "private" must be true');
  } catch (err) { problems.push(`package.json: invalid JSON (${err.message})`); }
} else problems.push('package.json: missing');

if (existsSync(abs('README.md'))) {
  const first = readFileSync(abs('README.md'), 'utf8').split(/\r?\n/).find((l) => l.trim()) || '';
  if (!first.replace(/^#+\s*/, '').startsWith(rules.readmeFirstLinePrefix)) problems.push(`README.md: first line must start with "${rules.readmeFirstLinePrefix}"`);
} else problems.push('README.md: missing');

const wfDir = abs('.github/workflows');
if (existsSync(wfDir)) {
  for (const f of readdirSync(wfDir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = readFileSync(join(wfDir, f), 'utf8');
    const m = /^name:\s*(.+)$/m.exec(text);
    const name = m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
    const hit = name && termIn(name);
    if (hit) problems.push(`.github/workflows/${f}: workflow name "${name}" contains the forbidden term "${hit}"`);
  }
}

if (problems.length) {
  console.error(`repo-hygiene: ${problems.length} problem(s)`);
  for (const p of problems) console.error(`  ✗ ${p}`);
  process.exit(1);
}
console.log('repo-hygiene: clean');
