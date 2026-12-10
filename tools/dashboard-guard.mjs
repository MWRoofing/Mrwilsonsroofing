/**
 * dashboard-guard.mjs (dashboard spec §8.4, §9.2) — a dashboard branch may only touch contentPaths.
 *
 * Branches named dash/* are written by TradeUp Web. Every path they change against the PR base must
 * match one of the contentPaths globs declared in tradeup.site.json. Any other branch passes with a
 * notice: the guard is about the dashboard's lane, structural work by a person is reviewed as code.
 *
 *   node tools/dashboard-guard.mjs                       branch from GITHUB_HEAD_REF or git, base from GITHUB_BASE_REF
 *   node tools/dashboard-guard.mjs --base main           compare against a given base ref (origin/<base> when it exists)
 *   node tools/dashboard-guard.mjs --branch dash/x --files changed.txt   check an explicit list (one path per line)
 *
 * Glob rules match shared/contract.ts in the dashboard: "**" crosses directories, "*" stays inside one,
 * anything else is literal; paths with "..", a leading "/" or a backslash are never allowed.
 */
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const flagValue = (name) => { const i = args.indexOf(name); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
const CONTRACT = flagValue('--contract') || 'tradeup.site.json';

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if ('.+?^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

export function pathAllowed(path, contentPaths) {
  if (path.includes('..') || path.startsWith('/') || path.includes('\\')) return false;
  return contentPaths.some((g) => globToRegExp(g).test(path));
}

function git(gitArgs) {
  try { return execFileSync('git', gitArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}

function currentBranch() {
  return flagValue('--branch') || process.env.GITHUB_HEAD_REF || git(['rev-parse', '--abbrev-ref', 'HEAD']) || '';
}

function baseRef(contract) {
  const base = flagValue('--base') || process.env.GITHUB_BASE_REF || contract?.site?.productionBranch || 'main';
  if (base.includes('/')) return base;
  return git(['rev-parse', '--verify', '-q', `origin/${base}`]) ? `origin/${base}` : base;
}

function changedPaths(contract) {
  const listFile = flagValue('--files');
  if (listFile) return readFileSync(listFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const ref = baseRef(contract);
  // --no-renames: a file moved out of (or into) contentPaths must show both its old and its new path.
  const out = git(['diff', '--name-only', '--no-renames', `${ref}...HEAD`]);
  if (out === null) { console.error(`dashboard-guard: cannot diff against ${ref} (fetch the base branch, e.g. actions/checkout with fetch-depth: 0)`); process.exit(1); }
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

const branch = currentBranch();
if (!branch.startsWith('dash/')) {
  console.log(`dashboard-guard: "${branch || '(detached)'}" is not a dashboard branch; nothing to enforce`);
  process.exit(0);
}
if (!existsSync(CONTRACT)) { console.error(`dashboard-guard: ${CONTRACT} is missing; a dashboard branch needs the site contract`); process.exit(1); }
const contract = JSON.parse(readFileSync(CONTRACT, 'utf8'));
const contentPaths = Array.isArray(contract.contentPaths) ? contract.contentPaths : [];
if (!contentPaths.length) { console.error(`dashboard-guard: ${CONTRACT} declares no contentPaths`); process.exit(1); }
const paths = changedPaths(contract);
const outside = paths.filter((p) => !pathAllowed(p, contentPaths));
if (outside.length) {
  console.error(`dashboard-guard: ${outside.length} path(s) outside contentPaths on ${branch}:`);
  for (const p of outside) console.error(`  ✗ ${p}`);
  console.error(`allowed: ${contentPaths.join(', ')}`);
  process.exit(1);
}
console.log(`dashboard-guard: ${paths.length} changed path(s) on ${branch}, all inside contentPaths`);
