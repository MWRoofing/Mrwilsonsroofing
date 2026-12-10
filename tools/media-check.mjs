/**
 * media-check.mjs (dashboard spec §9.2, §12.4, playbook §14) — new and changed media files are clean.
 *
 * Every added or changed file under paths.media (tradeup.site.json) must:
 *   - be .webp or .svg, or be listed with a reason in tools/media-exceptions.txt (an exception covers this
 *     format rule only)
 *   - have a lowercase, hyphenated, descriptive basename: on a pull request this is asked of added files only,
 *     because a modified file's name predates the branch
 *   - carry no metadata: EXIF, XMP, IPTC and comment blocks in images; comments, <metadata> and editor
 *     namespaces in SVG. exiftool is used when installed; the byte-level marker scan always runs.
 * maxBytes from tools/media-policy.json (default 307200) is a performance target: larger files emit a warning
 * with their size and the target in every mode. Size alone never fails this check, including new or growing
 * files and files whose previous size cannot be read. A modified file's previous size is included when known.
 * The format and metadata rules are the same in every mode. --all and --files apply the name rule to every file.
 * Housekeeping files under the media folder are not media and are
 * skipped in every mode: the basenames in NOT_MEDIA_NAMES (.gitkeep, .gitignore, README.md, README.txt and
 * their lowercase twins).
 *
 * Pull-request mode diffs `<base>...HEAD`, where the base is `origin/<base>` when that ref exists (a pull-request
 * checkout fetches the base branch there and makes no local branch of its name, whatever its spelling, slash or
 * not) and the name itself otherwise. The file list is read NUL-separated (`git diff -z`), so a path git would
 * otherwise quote (a non-ASCII letter, a double quote, a backslash) is checked like any other.
 *
 *   node tools/media-check.mjs                 changed files against the PR base (GITHUB_BASE_REF or main)
 *   node tools/media-check.mjs --all           every file under paths.media
 *   node tools/media-check.mjs --files list.txt   explicit list, one path per line
 */
import { readFileSync, readdirSync, existsSync, statSync, realpathSync } from 'node:fs';
import { join, relative, sep, extname, basename } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DEFAULT_POLICY = { maxBytes: 307200, allowedExtensions: ['.webp', '.svg'], svgEditorMarkers: ['inkscape', 'sodipodi', 'adobe.com/adobeillustrator', 'ns.adobe.com/xap'] };
const METADATA_GROUPS = new Set(['EXIF', 'XMP', 'IPTC', 'Photoshop', 'MakerNotes']);
/** Housekeeping files under the media folder: not media, skipped in every mode. */
export const NOT_MEDIA_NAMES = ['.gitkeep', '.gitignore', 'README.md', 'README.txt', 'readme.md', 'readme.txt'];
export const isHousekeeping = (path) => NOT_MEDIA_NAMES.includes(basename(path));

export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; } else re += '[^/]*';
    } else if ('.+?^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

/** Byte-level scan for embedded metadata. Returns human-readable findings; empty when clean. */
export function scanImageMetadata(buf, ext) {
  const out = [];
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 4 <= buf.length && buf[i] === 0xff) {
      const marker = buf[i + 1];
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      const payload = buf.subarray(i + 4, Math.min(buf.length, i + 2 + len));
      if (marker === 0xe1) {
        if (payload.subarray(0, 6).toString('latin1') === 'Exif\0\0') out.push('JPEG APP1 Exif block');
        if (payload.subarray(0, 28).toString('latin1').startsWith('http://ns.adobe.com/xap/')) out.push('JPEG APP1 XMP block');
      }
      if (marker === 0xed) out.push('JPEG APP13 Photoshop/IPTC block');
      if (marker === 0xfe) out.push('JPEG comment block');
      i += 2 + len;
    }
    return out;
  }
  if (buf.length >= 8 && buf.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n') {
    let i = 8;
    while (i + 8 <= buf.length) {
      const len = buf.readUInt32BE(i);
      const type = buf.subarray(i + 4, i + 8).toString('latin1');
      if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') out.push(`PNG ${type} text chunk`);
      if (type === 'eXIf') out.push('PNG eXIf chunk');
      if (type === 'IEND') break;
      i += 12 + len;
    }
    return out;
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    let i = 12;
    while (i + 8 <= buf.length) {
      const type = buf.subarray(i, i + 4).toString('latin1');
      const len = buf.readUInt32LE(i + 4);
      if (type === 'EXIF') out.push('WebP EXIF chunk');
      if (type === 'XMP ' || type === 'XMP\0') out.push('WebP XMP chunk');
      i += 8 + len + (len % 2);
    }
    return out;
  }
  if (ext === '.gif' && buf.subarray(0, 3).toString('latin1') === 'GIF') {
    if (buf.includes(Buffer.from('XMP DataXMP', 'latin1'))) out.push('GIF XMP block');
    if (buf.includes(Buffer.from([0x21, 0xfe]))) out.push('GIF comment extension');
  }
  return out;
}

/** SVG is markup that the browser executes: anything that can run code, embed foreign content or reach another host fails. */
export function scanSvgText(text, markers) {
  const out = [];
  if (/<!--/.test(text)) out.push('SVG comment');
  if (/<metadata[\s>]/i.test(text)) out.push('SVG <metadata> element');
  if (/<script[\s>]/i.test(text)) out.push('SVG <script> element');
  if (/<(foreignObject|iframe|embed|object)[\s>]/i.test(text)) out.push('SVG embeds foreign content');
  if (/\son[a-z]+\s*=/i.test(text)) out.push('SVG event handler attribute');
  if (/javascript:/i.test(text)) out.push('SVG javascript: URL');
  if (/\bdata:/i.test(text)) out.push('SVG data: URL');
  for (const m of text.matchAll(/(?:xlink:)?href\s*=\s*["']([^"']*)["']|\bsrc\s*=\s*["']([^"']*)["']/gi)) {
    const v = (m[1] ?? m[2] ?? '').trim();
    if (v === '' || v.startsWith('#')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//')) out.push(`SVG external reference (${v.slice(0, 60)})`);
  }
  for (const m of markers) if (text.toLowerCase().includes(m.toLowerCase())) out.push(`SVG editor metadata (${m})`);
  return out;
}

export function exiftoolAvailable() {
  const r = spawnSync('exiftool', ['-ver'], { encoding: 'utf8' });
  return !r.error && r.status === 0;
}

/** exiftool's tags for one file, keyed "Group:Tag", or null when exiftool is unavailable or the file could not be read. */
export function exiftoolTags(path) {
  const r = spawnSync('exiftool', ['-j', '-G0', '-a', '-n', path], { encoding: 'utf8' });
  if (r.error || r.status !== 0) return null;
  try { return JSON.parse(r.stdout)[0] || {}; } catch { return null; }
}

/** The document-information fields of a PDF whose values clean-output scans for terms. */
export const PDF_INFO_TAGS = ['Producer', 'Creator', 'Author', 'Title', 'Subject', 'Keywords'];

/** The PDF document-information values exiftool reads, as { tag, value } in exiftool's order (empty when none or when exiftool is unavailable). */
export function exiftoolPdfValues(path) {
  const data = exiftoolTags(path);
  if (!data) return [];
  const out = [];
  for (const [key, value] of Object.entries(data)) {
    const [group, tag] = key.split(':');
    if (group === 'PDF' && PDF_INFO_TAGS.includes(tag)) out.push({ tag, value: Array.isArray(value) ? value.join(', ') : String(value) });
  }
  return out;
}

/** Metadata findings from exiftool for one file (empty when clean or when exiftool is unavailable). */
export function exiftoolFindings(path) {
  const data = exiftoolTags(path);
  if (!data) return [];
  const out = [];
  for (const key of Object.keys(data)) {
    const [group, tag] = key.split(':');
    if (METADATA_GROUPS.has(group)) out.push(`${group} ${tag}`);
    else if (group === 'File' && tag === 'Comment') out.push('comment');
    else if (group === 'PDF' && ['Author', 'Producer', 'Creator'].includes(tag)) out.push(`PDF ${tag}`);
    else if (group === 'PNG' && ['Comment', 'Software', 'Author', 'Description', 'Copyright', 'CreationTime', 'Title', 'Source', 'Disclaimer', 'Warning', 'Parameters'].includes(tag)) out.push(`PNG text ${tag}`);
  }
  return out;
}

function readExceptions(path, problems) {
  if (!existsSync(path)) return [];
  const out = [];
  readFileSync(path, 'utf8').split(/\r?\n/).forEach((line, n) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const i = t.indexOf('|');
    const pattern = (i < 0 ? t : t.slice(0, i)).trim();
    const reason = i < 0 ? '' : t.slice(i + 1).trim();
    if (!reason) { problems.push(`${path}:${n + 1}: exception "${pattern}" has no reason`); return; }
    out.push({ pattern, reason, re: globToRegExp(pattern) });
  });
  return out;
}

/**
 * The rules over one file. `change` says how the file reached the branch: `{ status: 'added' }` (the default;
 * the name rule applies, as it does for --all and --files) or
 * `{ status: 'modified', base, baseBytes }`, where `base` names the ref compared with and `baseBytes` is the size of
 * the file's version there, null when it could not be read. Returns the problems (each one fails the check) and
 * the warnings (printed, never fatal).
 */
export function checkMediaFile(path, buf, policy, exceptions, change = { status: 'added' }) {
  const problems = [];
  const warnings = [];
  const ext = extname(path).toLowerCase();
  const name = basename(path);
  const modified = change.status === 'modified';
  const exception = exceptions.find((e) => e.re.test(path));
  if (!policy.allowedExtensions.includes(ext) && !exception) problems.push(`format ${ext || '(none)'} is not allowed (WebP or SVG, or list it with a reason in tools/media-exceptions.txt)`);
  if (!modified && !/^[a-z0-9]+(?:-[a-z0-9]+)*\.[a-z0-9]+$/.test(name)) problems.push(`name "${name}" must be lowercase, hyphenated and descriptive (for example drain-cleaning-crew-riverbend.webp)`);
  if (buf.length > policy.maxBytes) {
    const previous = modified && typeof change.baseBytes === 'number' ? ` (previously ${change.baseBytes} bytes on ${change.base})` : '';
    warnings.push(`${buf.length} bytes exceeds the performance target of ${policy.maxBytes} bytes${previous}; optimize when practical; size alone does not fail this check`);
  }
  const findings = ext === '.svg' ? scanSvgText(buf.toString('utf8'), policy.svgEditorMarkers || []) : scanImageMetadata(buf, ext);
  for (const f of findings) problems.push(`metadata present: ${f}`);
  return { problems, warnings };
}

/** git's trimmed stdout, or null when the command fails. `raw` keeps the output as written, for NUL-separated lists. */
function git(root, gitArgs, raw = false) {
  try { const out = execFileSync('git', gitArgs, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); return raw ? out : out.trim(); } catch { return null; }
}

/** The base ref a pull request diffs against: origin/<base> when that ref exists, else the name itself, whatever its spelling. */
function baseRef(root, base) {
  return git(root, ['rev-parse', '--verify', '-q', `origin/${base}`]) ? `origin/${base}` : base;
}

/** The size in bytes of a file's version on a ref, or null when it cannot be read. */
function baseSize(root, ref, path) {
  const out = git(root, ['cat-file', '-s', `${ref}:${path}`]);
  if (out === null || !/^\d+$/.test(out)) return null;
  return Number(out);
}

function walkFiles(dir, prefix, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkFiles(p, `${prefix}/${name}`, out);
    else out.push(`${prefix}/${name}`);
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const flagValue = (n) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
  const root = flagValue('--root') || process.cwd();
  const abs = (p) => join(root, p);
  const contract = existsSync(abs('tradeup.site.json')) ? JSON.parse(readFileSync(abs('tradeup.site.json'), 'utf8')) : {};
  const mediaDir = (contract.paths && contract.paths.media) || 'public/images';
  const policy = { ...DEFAULT_POLICY, ...(existsSync(abs('tools/media-policy.json')) ? JSON.parse(readFileSync(abs('tools/media-policy.json'), 'utf8')) : {}) };
  const problems = [];
  const exceptions = readExceptions(abs('tools/media-exceptions.txt'), problems);

  // Every file with how it reached the branch: 'added' (the name rule applies) or 'modified' (the name predates
  // the branch; previous weight adds context to an advisory warning). --all and --files treat names as 'added'.
  let files;
  let ref = null;
  const listFile = flagValue('--files');
  if (listFile) files = readFileSync(listFile, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((path) => ({ path, status: 'added' }));
  else if (args.includes('--all')) files = (existsSync(abs(mediaDir)) ? walkFiles(abs(mediaDir), mediaDir) : []).map((path) => ({ path, status: 'added' }));
  else {
    const base = flagValue('--base') || process.env.GITHUB_BASE_REF || (contract.site && contract.site.productionBranch) || 'main';
    ref = baseRef(root, base);
    // NUL-separated "status NUL path NUL" pairs (renames are off, so no third field): a path git would quote on a
    // text line (a non-ASCII letter, a double quote, a backslash) arrives as written.
    const out = git(root, ['diff', '--name-status', '-z', '--no-renames', '--diff-filter=AMR', `${ref}...HEAD`], true);
    if (out === null) { console.error(`media-check: cannot diff against ${ref} (fetch the base branch, e.g. actions/checkout with fetch-depth: 0)`); process.exit(1); }
    const cells = out.split('\0');
    files = [];
    for (let i = 0; i + 1 < cells.length; i += 2) {
      if (!cells[i + 1]) continue;
      files.push({ path: cells[i + 1], status: cells[i].startsWith('A') ? 'added' : 'modified' });
    }
  }
  files = files.filter((f) => f.path === mediaDir || f.path.startsWith(`${mediaDir}/`)).filter((f) => existsSync(abs(f.path)) && statSync(abs(f.path)).isFile()).filter((f) => !isHousekeeping(f.path));

  const warnings = [];
  const haveExiftool = exiftoolAvailable();
  for (const f of files) {
    const buf = readFileSync(abs(f.path));
    const change = f.status === 'modified' ? { status: 'modified', base: ref, baseBytes: baseSize(root, ref, f.path) } : { status: 'added' };
    const found = checkMediaFile(f.path, buf, policy, exceptions, change);
    if (haveExiftool && extname(f.path).toLowerCase() !== '.svg') for (const m of exiftoolFindings(abs(f.path))) found.problems.push(`metadata present (exiftool): ${m}`);
    for (const p of found.problems) problems.push(`${f.path}: ${p}`);
    for (const w of found.warnings) warnings.push(`${f.path}: ${w}`);
  }
  for (const w of warnings) console.log(`warning: ${w}`);
  if (problems.length) {
    console.error(`media-check: ${problems.length} problem(s) in ${files.length} file(s)`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log(`media-check: ${files.length} media file(s) checked${haveExiftool ? ' (exiftool on)' : ' (exiftool not installed; marker scan only)'}, no problems${warnings.length ? `, ${warnings.length} warning(s) to review` : ''}`);
}

const invokedDirectly = (() => {
  try { return process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) main();
