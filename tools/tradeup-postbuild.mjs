/**
 * postbuild.mjs (TradeUp OS kit postbuild; playbook 10a, dashboard spec 8 and 22.2): runs after the static build,
 * as the last step of the package.json "build" script, from tools/postbuild.mjs or, beside a repository's own
 * postbuild, from tools/tradeup-postbuild.mjs. It never edits the build configuration; everything it needs is done
 * over dist/.
 *  1. Remove any *.map files (the config turns source maps off; this is the second check)
 *  2. Strip comments from inline scripts so no comment reaches the browser (clean-output gate): parse5
 *     locates every inline script, acorn's onComment ranges are removed, the result is re-parsed, and the
 *     step fails if a parser is missing or a script boundary moved
 *  3. Preview builds (CF_PAGES_BRANCH other than the production branch in tradeup.site.json): frame-ancestors
 *     for the dashboard and noindex in _headers, and the build stamp /_tradeup/build.json
 *  4. Fingerprint sweep: fail the build if tooling names leak into dist/
 * A repository's own build integrations (a single sitemap, a link map, /llms.txt) stay in its own tools.
 */
import { readdirSync, readFileSync, writeFileSync, statSync, unlinkSync, existsSync, mkdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { previewHeaders, isPreviewBranch, STAMP_PATH } from './preview-headers.mjs';

const DIST = 'dist';

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const files = walk(DIST);

// 1. source maps
for (const f of files.filter((f) => f.endsWith('.map'))) unlinkSync(f);

// 2. comments in inline scripts (parser-based: acorn finds them, nothing else in the script moves)
const { parse: parseHtml } = await import('parse5');
const acorn = await import('acorn');
const XHTML = 'http://www.w3.org/1999/xhtml';
const LINE_TERMINATOR = new RegExp("[" + String.fromCharCode(10, 13, 0x2028, 0x2029) + "]"); // newline, carriage return, line and paragraph separators
function jsComments(code) {
  const comments = [];
  const opts = (sourceType) => ({ ecmaVersion: 'latest', sourceType, onComment: comments });
  try { acorn.parse(code, opts('module')); } catch { comments.length = 0; acorn.parse(code, opts('script')); }
  return comments;
}
function stripJsComments(code) {
  const comments = jsComments(code);
  if (!comments.length) return code;
  let out = code;
  // A block comment that spans lines counts as a line break to the parser (automatic semicolons), so it becomes one; a same-line one becomes a space.
  for (const c of [...comments].sort((a, b) => b.start - a.start)) {
    const gap = c.type === 'Block' ? (LINE_TERMINATOR.test(c.value) ? '\n' : ' ') : '';
    out = out.slice(0, c.start) + gap + out.slice(c.end);
  }
  jsComments(out);
  return out;
}
// Inline scripts the browser runs as JavaScript: HTML namespace only (inside SVG the browser decodes entities first, so the raw text is not the script).
function inlineScripts(html) {
  const doc = parseHtml(html, { sourceCodeLocationInfo: true });
  const found = [];
  (function visit(node) {
    if (node.tagName === 'script') {
      const type = ((node.attrs || []).find((a) => a.name === 'type') || {}).value || '';
      const js = !type || /javascript|module|ecmascript|^text\/js/i.test(type);
      const text = (node.childNodes || []).find((c) => c.nodeName === '#text');
      if (js && node.namespaceURI === XHTML && text && text.sourceCodeLocation) {
        const { startOffset, endOffset, startLine } = text.sourceCodeLocation;
        found.push({ startOffset, endOffset, line: startLine, code: html.slice(startOffset, endOffset) });
      }
      return;
    }
    for (const c of node.childNodes || []) visit(c);
    if (node.content) visit(node.content);
  })(doc);
  return found;
}
function stripInlineScriptComments(html, file) {
  const scripts = inlineScripts(html);
  const edits = new Map();
  for (const s of scripts) {
    let stripped;
    try { stripped = stripJsComments(s.code); } catch (err) { throw new Error(`${file}: the inline script at line ${s.line} cannot be parsed as JavaScript (${err.message})`); }
    if (stripped !== s.code) edits.set(s.startOffset, stripped);
  }
  if (!edits.size) return { html, edits: 0 };
  let out = html;
  for (const s of [...scripts].sort((a, b) => b.startOffset - a.startOffset)) if (edits.has(s.startOffset)) out = out.slice(0, s.startOffset) + edits.get(s.startOffset) + out.slice(s.endOffset);
  // Removing a comment such as <!-- can move where the HTML tokenizer ends a script, so the page is parsed again and every script must still begin and end where it did.
  const after = inlineScripts(out);
  const same = after.length === scripts.length && after.every((s, i) => s.code === (edits.get(scripts[i].startOffset) ?? scripts[i].code));
  if (!same) throw new Error(`${file}: stripping inline script comments moved a script boundary; the build stops rather than ship a changed script`);
  return { html: out, edits: edits.size };
}
let strippedScripts = 0;
for (const f of files.filter((f) => f.endsWith('.html'))) {
  const r = stripInlineScriptComments(readFileSync(f, 'utf8'), f);
  if (r.edits) { writeFileSync(f, r.html); strippedScripts += r.edits; }
}
console.log(`inline scripts stripped of comments: ${strippedScripts}`);

// 3. preview builds: the dashboard frames the page, search engines skip it, and the stamp says which commit it is.
// The production branch (tradeup.site.json) is untouched: its _headers is byte for byte the file under public/.
const productionBranch = (existsSync('tradeup.site.json') && JSON.parse(readFileSync('tradeup.site.json', 'utf8')).site?.productionBranch) || 'main';
const branch = process.env.CF_PAGES_BRANCH || '';
if (isPreviewBranch(branch, productionBranch)) {
  const headersFile = join(DIST, '_headers');
  if (existsSync(headersFile)) writeFileSync(headersFile, previewHeaders(readFileSync(headersFile, 'utf8'), branch, productionBranch));
  const stampFile = join(DIST, ...STAMP_PATH.split('/').filter(Boolean));
  mkdirSync(join(DIST, '_tradeup'), { recursive: true });
  writeFileSync(stampFile, JSON.stringify({ sha: process.env.CF_PAGES_COMMIT_SHA || '', branch, builtAt: new Date().toISOString() }) + '\n');
  console.log(`preview build of ${branch}: _headers rewritten for the dashboard frame (noindex), stamp written to ${STAMP_PATH}`);
} else console.log(`production build (${branch || 'no CF_PAGES_BRANCH'}): _headers unchanged, no stamp`);

// 4. fingerprint sweep (§10a gate)
const leaks = [];
const RX = [/_astro\//i, /data-astro/i, /<astro-/i, /astro-island/i, /content="Astro/i, /\bvite\b/i];
for (const f of walk(DIST)) {
  if (!['.html', '.css', '.js'].includes(extname(f))) continue;
  const s = readFileSync(f, 'utf8');
  for (const rx of RX) if (rx.test(s)) leaks.push(`${f}: ${rx}`);
}
if (walk(DIST).some((f) => f.endsWith('.map'))) leaks.push('source map present');
if (leaks.length) { console.error('WHITE-LABEL GATE FAILED:\n' + leaks.join('\n')); process.exit(1); }
console.log('white-label sweep: clean');
