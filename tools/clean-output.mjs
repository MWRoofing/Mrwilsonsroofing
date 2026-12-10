/**
 * clean-output.mjs (dashboard spec §22.2, playbook §10a) — everything Cloudflare serves is clean.
 *
 * Sweeps a built dist/ with real parsers, never regexes over whole files, so a URL inside a string is
 * not mistaken for a comment:
 *   HTML   parse5: comment nodes, text, element and attribute names, attribute values (class, id, data-*),
 *          inline <script> and <style> extracted and checked as JS, JSON or CSS. The one comment allowed is
 *          Cloudflare's email-obfuscation directive, <!--email_off--> or <!--/email_off--> exactly (the data
 *          trimmed): the edge consumes it and it leaks nothing; any other comment is a finding
 *   CSS    postcss: comment nodes, selectors, at-rules, declaration values, custom property names
 *   JS     acorn: every comment including legal banners, console.* and debugger, string and template
 *          literals, identifiers
 *   SVG    @xmldom/xmldom: comments, <metadata>, editor namespaces and prefixes, text and attributes
 *   XML, JSON, TXT, webmanifest: text and keys
 *   images embedded metadata (exiftool when installed, byte-level markers always)
 *   PDFs   metadata presence (Producer, Creator, Author) is a warning ("pdf-metadata") with the value in the
 *          snippet: a client's own document, a rental agreement, carries its maker's producer string; it is
 *          listed for review and never stops the build. The values of the document-information fields (Producer,
 *          Creator, Author, Title, Subject, Keywords) are term-scanned like any text, with exiftool or from the
 *          bytes (the "( … )" literal or "< … >" hex string after the key), and a banned term there is a hard
 *          finding ("pdf-text") naming the field
 * plus every file name and path, .map files and sourceMappingURL references.
 *
 * Findings: <file>:<line>:<col> <rule> <snippet>. Any hard finding exits 1. Terms come from
 * tools/clean-output-terms.json (hardFail, hardFailBeforeName, warnOnly, exceptions with reasons). A hardFail
 * term is a hit wherever it appears, whole-word. A hardFailBeforeName phrase (one that names a maker; the terms
 * file lists them) is a hit only before a name: after the phrase and whitespace, a token that starts with an
 * uppercase letter, a digit or a symbol (a brand, a heart), a link (<a …>), or nothing (the phrase ends the text);
 * before a lowercase word it is ordinary prose, as in a sentence about older homes and their ductwork. Any other
 * tag after the phrase (<strong>, a closing tag) is read past with its attributes and the first character after it
 * decides the same way. In HTML, when a text node ends with the phrase, the next node in reading order decides:
 * a link is a hit, another element is judged by its first text character, no node is a hit; the search passes
 * through inline parents, so a bold phrase followed by lowercase prose is prose. Both are checked in the same
 * places. A parser that is not installed is itself a hard finding ("parser-missing"): the gate never passes by
 * not looking.
 *
 *   node tools/clean-output.mjs [dist] [--terms tools/clean-output-terms.json]
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, sep, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanImageMetadata, exiftoolAvailable, exiftoolFindings, exiftoolPdfValues, PDF_INFO_TAGS } from './media-check.mjs';

const args = process.argv.slice(2);
const flagValue = (n) => { const i = args.indexOf(n); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
const DIST = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--terms') || 'dist';
const TERMS_PATH = flagValue('--terms') || 'tools/clean-output-terms.json';

const RESIDUE = /(^|[^A-Za-z0-9_])(TODO|FIXME|HACK|XXX)(?=[^A-Za-z0-9_]|$)/g;
const PLACEHOLDER = /(^|[^a-z0-9])(lorem|ipsum|tbd)(?=[^a-z0-9]|$)|(\[insert)/gi;
const TEXT_TYPES = { '.html': 'html', '.htm': 'html', '.css': 'css', '.js': 'js', '.mjs': 'js', '.json': 'json', '.webmanifest': 'json', '.xml': 'xml', '.svg': 'svg', '.txt': 'txt' };
const IMAGE_TYPES = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif']);

const findings = [];
const missingParsers = new Set();
const add = (file, line, col, rule, snippet, hard = true) => findings.push({ file, line: line || 1, col: col || 1, rule, snippet: String(snippet).replace(/\s+/g, ' ').trim().slice(0, 120), hard });

/* ------------------------------------------------------------------ terms */

function loadTerms() {
  if (!existsSync(TERMS_PATH)) { add(TERMS_PATH, 1, 1, 'config', 'terms file is missing; copy tools/clean-output-terms.json from the kit'); return { hard: [], beforeName: [], warn: [], exceptions: [], svgMarkers: [] }; }
  const raw = JSON.parse(readFileSync(TERMS_PATH, 'utf8'));
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const compile = (t) => new RegExp(`(^|[^a-z0-9])(${escape(t.toLowerCase()).replace(/\s+/g, '\\s+')})(?=[^a-z0-9]|$)`, 'gi');
  // Before a name: the phrase without regard to case (each letter spelled as a class, because the i flag would make
  // \p{Lu} match every letter), then a boundary (whitespace, a tag or the end), any tags but a link opener read
  // past with their attributes, and the decider: an uppercase letter, a digit, a link opener, a symbol (a "<" that
  // opens no tag among them), or the end of the text.
  const LINK_OPENER = 'a(?:\\s|>)';
  const TAG = `<(?:/[A-Za-z]|(?!${LINK_OPENER})[A-Za-z])[^>]*>`;
  const NAME = `(?:\\p{Lu}|\\p{N}|<${LINK_OPENER}|<(?![A-Za-z/])|[^\\p{L}\\s<])`;
  const compileBeforeName = (t) => {
    const words = t.toLowerCase().trim().split(/\s+/).map((w) => escape(w).replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`));
    return new RegExp(`(^|[^A-Za-z0-9])(${words.join('\\s+')})(?=[\\s<]|$)(?=\\s*(?:${TAG}\\s*)*(?:${NAME}|$))`, 'gu');
  };
  const exceptions = [];
  for (const e of raw.exceptions || []) {
    if (!e || !e.term || !e.reason) { add(TERMS_PATH, 1, 1, 'config', `exception ${JSON.stringify(e)} needs a term and a reason`); continue; }
    exceptions.push({ term: e.term.toLowerCase(), paths: (e.paths || []).map(globToRegExp) });
  }
  if (!Array.isArray(raw.hardFail) || !raw.hardFail.length) add(TERMS_PATH, 1, 1, 'config', 'hardFail list is empty');
  if (raw.hardFailBeforeName !== undefined && !Array.isArray(raw.hardFailBeforeName)) add(TERMS_PATH, 1, 1, 'config', 'hardFailBeforeName must be a list of phrases');
  return {
    hard: (raw.hardFail || []).map((t) => ({ term: t.toLowerCase(), re: compile(t) })),
    beforeName: (Array.isArray(raw.hardFailBeforeName) ? raw.hardFailBeforeName : []).map((t) => ({ term: t.toLowerCase(), re: compileBeforeName(t) })),
    warn: (raw.warnOnly || []).map((t) => ({ term: t.toLowerCase(), re: compile(t) })),
    exceptions,
    svgMarkers: (raw.svgEditorMarkers || []).map((m) => m.toLowerCase()),
  };
}

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; } else re += '[^/]*'; }
    else if ('.+?^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

let terms;
const excepted = (term, file) => terms.exceptions.some((e) => e.term === term && (!e.paths.length || e.paths.some((re) => re.test(file))));

function lineCol(text, index, base) {
  let line = 1, last = -1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) { line++; last = i; }
  const col = index - last;
  if (!base) return { line, col };
  return { line: base.line + line - 1, col: line === 1 ? base.col + col - 1 : col };
}

/**
 * Whole-word term scan over a piece of text. `context` names where the text came from. `tail` is what follows the
 * text in reading order (in HTML, the next node), consulted only to judge a maker phrase that ends the text. `rule`
 * names the hard finding (forbidden-term, or pdf-text for a PDF's document-information value).
 */
function scanTerms(text, file, base, context, tail = '', rule = 'forbidden-term') {
  if (!text) return;
  for (const t of terms.hard) {
    t.re.lastIndex = 0;
    let m;
    while ((m = t.re.exec(text))) {
      if (!excepted(t.term, file)) { const p = lineCol(text, m.index + m[1].length, base); add(file, p.line, p.col, rule, `${context}: "${m[2]}" in …${text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30)}…`); }
      if (!t.re.global) break;
    }
  }
  const probe = tail ? text + tail : text;
  for (const t of terms.beforeName) {
    t.re.lastIndex = 0;
    let m;
    while ((m = t.re.exec(probe))) {
      // The phrase itself lies in the text; the tail only decides what follows it.
      if (m.index + m[0].length > text.length) break;
      if (!excepted(t.term, file)) { const p = lineCol(text, m.index + m[1].length, base); add(file, p.line, p.col, rule, `${context}: "${m[2]}" before a name in …${text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30)}…`); }
    }
  }
  for (const t of terms.warn) {
    t.re.lastIndex = 0;
    let m;
    while ((m = t.re.exec(text))) { const p = lineCol(text, m.index + m[1].length, base); add(file, p.line, p.col, 'review-term', `${context}: "${m[2]}" in …${text.slice(Math.max(0, m.index - 30), m.index + m[0].length + 30)}…`, false); }
  }
}

function scanResidue(text, file, base, context) {
  if (!text) return;
  RESIDUE.lastIndex = 0; PLACEHOLDER.lastIndex = 0;
  let m;
  while ((m = RESIDUE.exec(text))) { const p = lineCol(text, m.index + m[1].length, base); add(file, p.line, p.col, 'developer-residue', `${context}: ${m[2]}`); }
  while ((m = PLACEHOLDER.exec(text))) { const p = lineCol(text, m.index + (m[1] || '').length, base); add(file, p.line, p.col, 'placeholder-text', `${context}: ${m[2] || m[3]}`); }
}

const scanAll = (text, file, base, context, tail) => { scanTerms(text, file, base, context, tail); scanResidue(text, file, base, context); };

/* ---------------------------------------------------------------- parsers */

const loaded = new Map();
async function parser(name) {
  if (loaded.has(name)) return loaded.get(name);
  let mod = null;
  try { mod = await import(name); } catch { mod = null; }
  loaded.set(name, mod);
  return mod;
}
const pick = (mod, key) => (mod && (mod[key] ?? (mod.default && mod.default[key]))) || (mod && typeof mod.default === 'function' && key === 'default' ? mod.default : undefined);

function parserMissing(name, file) {
  if (!missingParsers.has(name)) { missingParsers.add(name); add(file, 1, 1, 'parser-missing', `${name} is not installed; add the devDependencies from package.additions.json. ${file} and every file of its kind were not inspected`); }
}

/* -------------------------------------------------------------------- CSS */

async function checkCss(css, file, base) {
  const postcss = await parser('postcss');
  const parse = pick(postcss, 'parse');
  if (!parse) return parserMissing('postcss', file);
  if (/sourceMappingURL/.test(css)) { const i = css.indexOf('sourceMappingURL'); const p = lineCol(css, i, base); add(file, p.line, p.col, 'source-map-reference', 'sourceMappingURL in stylesheet'); }
  let root;
  try { root = parse(css, { from: file }); } catch (err) { const p = base || { line: err.line || 1, col: err.column || 1 }; return add(file, p.line, p.col, 'css-parse-error', err.reason || err.message); }
  const at = (node) => { const s = node.source && node.source.start; if (!s) return base; return base ? { line: base.line + s.line - 1, col: s.line === 1 ? base.col + s.column - 1 : s.column } : { line: s.line, col: s.column }; };
  root.walk((node) => {
    if (node.type === 'comment') add(file, at(node).line, at(node).col, 'css-comment', `/* ${node.text} */`);
    else if (node.type === 'rule') scanTerms(node.selector, file, at(node), 'selector');
    else if (node.type === 'atrule') scanTerms(`${node.name} ${node.params}`, file, at(node), 'at-rule');
    else if (node.type === 'decl') { scanTerms(node.value, file, at(node), `${node.prop}`); if (node.prop.startsWith('--')) scanTerms(node.prop, file, at(node), 'custom property'); }
  });
}

/* --------------------------------------------------------------------- JS */

function walkAst(node, parent, key, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent, key);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'type' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) for (const item of v) walkAst(item, node, k, visit);
    else if (v && typeof v === 'object' && typeof v.type === 'string') walkAst(v, node, k, visit);
  }
}

async function checkJs(code, file, base) {
  const acorn = await parser('acorn');
  const parse = pick(acorn, 'parse');
  if (!parse) return parserMissing('acorn', file);
  if (/sourceMappingURL/.test(code)) { const i = code.indexOf('sourceMappingURL'); const p = lineCol(code, i, base); add(file, p.line, p.col, 'source-map-reference', 'sourceMappingURL in script'); }
  const at = (loc) => (loc ? (base ? { line: base.line + loc.line - 1, col: loc.line === 1 ? base.col + loc.column : loc.column + 1 } : { line: loc.line, col: loc.column + 1 }) : base || { line: 1, col: 1 });
  let comments = [];
  let ast;
  const opts = (sourceType) => ({ ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true, onComment: comments });
  try { ast = parse(code, opts('module')); } catch { comments = []; try { ast = parse(code, opts('script')); } catch (err) { const p = at(err.loc); return add(file, p.line, p.col, 'js-parse-error', err.message); } }
  for (const c of comments) { const p = at(c.loc && c.loc.start); add(file, p.line, p.col, 'js-comment', c.type === 'Block' ? `/*${c.value}*/` : `//${c.value}`); }
  walkAst(ast, null, null, (node, parent, key) => {
    const p = at(node.loc && node.loc.start);
    if (node.type === 'DebuggerStatement') add(file, p.line, p.col, 'debugger', 'debugger statement');
    else if (node.type === 'Identifier') {
      const isMemberProp = parent && parent.type === 'MemberExpression' && key === 'property' && !parent.computed;
      const isObjectKey = parent && parent.type === 'Property' && key === 'key' && !parent.computed;
      if (node.name === 'console' && !isMemberProp && !isObjectKey) add(file, p.line, p.col, 'console-call', 'console.* in shipped script');
      if (!isMemberProp && !isObjectKey) scanTerms(node.name, file, p, 'identifier');
    } else if (node.type === 'Literal' && typeof node.value === 'string') scanAll(node.value, file, p, 'string');
    else if (node.type === 'TemplateElement') scanAll(node.value.cooked ?? node.value.raw, file, p, 'template string');
  });
}

/* ------------------------------------------------------------------- JSON */

function checkJson(text, file, base) {
  let data;
  try { data = JSON.parse(text); } catch (err) { return add(file, base ? base.line : 1, base ? base.col : 1, 'json-parse-error', err.message); }
  (function walk(v, path) {
    if (typeof v === 'string') scanAll(v, file, base, path || 'value');
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { scanTerms(k, file, base, `key ${path}.${k}`); walk(x, `${path}.${k}`); }
  })(data, '$');
}

/* ------------------------------------------------------------------- HTML */

/** Cloudflare's email-obfuscation directives: the edge reads and removes them, so they are not comments that leak. */
const EMAIL_OFF_DIRECTIVES = new Set(['email_off', '/email_off']);
const isEmailOffDirective = (data) => EMAIL_OFF_DIRECTIVES.has(String(data ?? '').trim());

/** Elements that continue a line of text: a phrase ending inside one is judged by what follows the element. */
const INLINE = new Set(['a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'del', 'dfn', 'em', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'samp', 'small', 'span', 'strong', 'sub', 'sup', 'time', 'u', 'var']);
const tagOf = (n) => (n && n.tagName ? n.tagName.toLowerCase() : null);

/** The first character a reader meets inside an element ("<a>" for a link met first), or "" when it holds no text. */
function firstTextOf(el) {
  for (const c of el.childNodes || []) {
    if (c.nodeName === '#text') { const ch = (c.value || '').trimStart().charAt(0); if (ch) return ch; continue; }
    if (tagOf(c) === 'a') return '<a>';
    if (c.tagName) { const ch = firstTextOf(c); if (ch) return ch; }
  }
  return '';
}

/**
 * What follows a text node in reading order, for a maker phrase that ends it: the next node, through inline parents.
 * A link reads as "<a>", another element as "<x>" and its first text character, text as its first character (after a
 * space when it opened with whitespace); nothing when the phrase ends the block.
 */
function continuationOf(node) {
  let n = node;
  let space = '';
  while (n.parentNode) {
    const siblings = n.parentNode.childNodes || [];
    for (let i = siblings.indexOf(n) + 1; i < siblings.length; i++) {
      const s = siblings[i];
      if (s.nodeName === '#text') {
        const t = s.value || '';
        if (/^\s/.test(t)) space = ' ';
        const ch = t.trimStart().charAt(0);
        if (ch) return space + ch;
        continue;
      }
      if (!s.tagName) continue;
      return tagOf(s) === 'a' ? `${space}<a>` : `${space}<x>${firstTextOf(s)}`;
    }
    if (!INLINE.has(tagOf(n.parentNode))) break;
    n = n.parentNode;
  }
  return space;
}

async function checkHtml(html, file) {
  const parse5 = await parser('parse5');
  const parse = pick(parse5, 'parse');
  if (!parse) return parserMissing('parse5', file);
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const at = (node) => { const l = node.sourceCodeLocation; return l ? { line: l.startLine, col: l.startCol } : { line: 1, col: 1 }; };
  const jobs = [];
  const visit = (node) => {
    if (node.nodeName === '#comment') { if (!isEmailOffDirective(node.data)) add(file, at(node).line, at(node).col, 'html-comment', `<!--${node.data}-->`); return; }
    if (node.nodeName === '#text') { scanAll(node.value, file, at(node), 'text', continuationOf(node)); return; }
    if (node.tagName) {
      const tag = node.tagName.toLowerCase();
      scanTerms(tag, file, at(node), 'element');
      for (const a of node.attrs || []) {
        const loc = node.sourceCodeLocation && node.sourceCodeLocation.attrs && node.sourceCodeLocation.attrs[a.name];
        const p = loc ? { line: loc.startLine, col: loc.startCol } : at(node);
        scanTerms(a.name, file, p, `attribute name <${tag}>`);
        if (a.name === 'style') jobs.push(checkCss(`x{${a.value}}`, file, p));
        else scanAll(a.value, file, p, `<${tag} ${a.name}>`);
      }
      const inner = (node.childNodes || []).filter((c) => c.nodeName === '#text').map((c) => c.value).join('');
      const innerLoc = node.childNodes && node.childNodes[0] ? at(node.childNodes[0]) : at(node);
      if (tag === 'script') {
        const type = ((node.attrs || []).find((a) => a.name === 'type') || {}).value || '';
        if (/json|importmap|speculationrules/i.test(type)) checkJson(inner, file, innerLoc);
        else if (!type || /javascript|module|ecmascript|^text\/js/i.test(type)) jobs.push(checkJs(inner, file, innerLoc));
        else scanAll(inner, file, innerLoc, `<script type="${type}">`);
        return;
      }
      if (tag === 'style') { jobs.push(checkCss(inner, file, innerLoc)); return; }
      if (tag === 'template' && node.content) for (const c of node.content.childNodes || []) visit(c);
    }
    for (const c of node.childNodes || []) visit(c);
  };
  visit(doc);
  await Promise.all(jobs);
}

/* --------------------------------------------------------------- XML/SVG */

async function checkXml(text, file, isSvg) {
  const xmldom = await parser('@xmldom/xmldom');
  const DOMParser = pick(xmldom, 'DOMParser');
  if (!DOMParser) return parserMissing('@xmldom/xmldom', file);
  const errors = [];
  const dom = new DOMParser({ onError: (level, message) => { if (level !== 'warning') errors.push(message); } });
  const doc = dom.parseFromString(text, isSvg ? 'image/svg+xml' : 'text/xml');
  for (const e of errors) add(file, 1, 1, 'xml-parse-error', e);
  const at = (n) => ({ line: n.lineNumber || 1, col: n.columnNumber || 1 });
  const marker = (s) => terms.svgMarkers.find((m) => String(s || '').toLowerCase().includes(m));
  const visit = (node) => {
    if (!node) return;
    if (node.nodeType === 8) add(file, at(node).line, at(node).col, isSvg ? 'svg-comment' : 'xml-comment', `<!--${node.data}-->`);
    else if (node.nodeType === 3 || node.nodeType === 4) scanAll(node.data, file, at(node), 'text');
    else if (node.nodeType === 1) {
      const name = node.nodeName || '';
      if (isSvg && (node.localName || name).toLowerCase() === 'metadata') add(file, at(node).line, at(node).col, 'svg-metadata', '<metadata> element');
      const m = marker(node.namespaceURI) || marker(name);
      if (m) add(file, at(node).line, at(node).col, 'svg-editor-namespace', `element ${name} (${m})`);
      scanTerms(name, file, at(node), 'element');
      for (const a of Array.from(node.attributes || [])) {
        const am = marker(a.name) || marker(a.value) || marker(a.namespaceURI);
        if (am) add(file, at(node).line, at(node).col, 'svg-editor-namespace', `${a.name}="${a.value}" (${am})`);
        scanTerms(a.name, file, at(node), `attribute name <${name}>`);
        scanAll(a.value, file, at(node), `<${name} ${a.name}>`);
      }
    }
    for (const c of Array.from(node.childNodes || [])) visit(c);
  };
  visit(doc);
}

/* ---------------------------------------------------------------- binary */

function checkImage(buf, file, abs, haveExiftool) {
  for (const f of scanImageMetadata(buf, extname(file).toLowerCase())) add(file, 1, 1, 'image-metadata', f);
  if (haveExiftool) for (const f of exiftoolFindings(abs)) add(file, 1, 1, 'image-metadata', `exiftool: ${f}`);
}

/** The fields whose presence is listed for review: the ones a maker writes. */
const PDF_WARNED_TAGS = ['Producer', 'Creator', 'Author'];

/** A PDF text string's bytes as text: UTF-16 big-endian behind a byte-order mark, otherwise one byte per character. */
function decodePdfText(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const body = Buffer.from(bytes.subarray(2, 2 + Math.floor((bytes.length - 2) / 2) * 2));
    return body.swap16().toString('utf16le');
  }
  return bytes.toString('latin1');
}

/** The "( … )" literal that starts at `start` (after the opening parenthesis): escapes and nested parentheses honoured; null when it never closes. */
function pdfLiteral(text, start) {
  const bytes = [];
  let depth = 1;
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      const n = text[i + 1];
      i += 2;
      if (n === undefined) break;
      if (n === 'n') bytes.push(10);
      else if (n === 'r') bytes.push(13);
      else if (n === 't') bytes.push(9);
      else if (n === 'b') bytes.push(8);
      else if (n === 'f') bytes.push(12);
      else if (n === '\r') { if (text[i] === '\n') i++; }
      else if (n === '\n') { /* a line continuation adds nothing */ }
      else if (/[0-7]/.test(n)) { let oct = n; while (oct.length < 3 && /[0-7]/.test(text[i] || '')) oct += text[i++]; bytes.push(parseInt(oct, 8) & 0xff); }
      else bytes.push(n.charCodeAt(0));
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') { depth--; if (depth === 0) return decodePdfText(Buffer.from(bytes)); }
    bytes.push(c.charCodeAt(0));
    i++;
  }
  return null;
}

/** The "< … >" hex string that starts at `start` (after the opening bracket); null when malformed. */
function pdfHex(text, start) {
  const end = text.indexOf('>', start);
  if (end < 0) return null;
  const hex = text.slice(start, end).replace(/\s+/g, '');
  if (!/^[0-9A-Fa-f]*$/.test(hex)) return null;
  return decodePdfText(Buffer.from(hex.length % 2 ? `${hex}0` : hex, 'hex'));
}

/**
 * The document-information strings a PDF carries in plain bytes: for each of PDF_INFO_TAGS, the distinct values of
 * every `/Tag ( … )` literal or `/Tag < … >` hex string. A field written another way (an indirect object, a
 * compressed object stream) is not read here; exiftool reads those.
 */
function pdfInfoStrings(text) {
  const out = new Map();
  for (const tag of PDF_INFO_TAGS) {
    const values = new Set();
    const re = new RegExp(`/${tag}(?![A-Za-z0-9])\\s*([(<])`, 'g');
    let m;
    while ((m = re.exec(text))) {
      const start = m.index + m[0].length;
      const value = m[1] === '(' ? pdfLiteral(text, start) : pdfHex(text, start);
      if (value !== null && value !== '') values.add(value);
    }
    if (values.size) out.set(tag, [...values]);
  }
  return out;
}

/**
 * PDF metadata: the presence of a maker's field (Producer, Creator, Author) is a warning in both branches, a client's
 * own document listed for review and never a stop, with the value in the snippet so a reviewer can tell an office
 * suite from a tool. The values of the document-information fields are term-scanned, and a banned term there is a
 * hard finding, "pdf-text", naming the field.
 */
function checkPdf(buf, file, abs, haveExiftool) {
  const at = { line: 1, col: 1 };
  if (haveExiftool) {
    for (const { tag, value } of exiftoolPdfValues(abs)) {
      if (PDF_WARNED_TAGS.includes(tag)) add(file, 1, 1, 'pdf-metadata', `exiftool: PDF ${tag} "${value}"`, false);
      scanTerms(value, file, at, `PDF ${tag}`, '', 'pdf-text');
    }
    return;
  }
  const text = buf.toString('latin1');
  const strings = pdfInfoStrings(text);
  for (const tag of PDF_INFO_TAGS) {
    const values = strings.get(tag) || [];
    if (PDF_WARNED_TAGS.includes(tag) && new RegExp(`/${tag}(?![A-Za-z0-9])`).test(text)) add(file, 1, 1, 'pdf-metadata', `/${tag} field present${values.length ? `: "${values.join('", "')}"` : ''} (exiftool not installed; byte scan)`, false);
    for (const value of values) scanTerms(value, file, at, `PDF ${tag}`, '', 'pdf-text');
  }
}

/* ------------------------------------------------------------------ main */

function walkDist(dir, out = []) {
  for (const name of readdirSync(dir)) { const p = join(dir, name); statSync(p).isDirectory() ? walkDist(p, out) : out.push(p); }
  return out;
}

/** robots.txt names crawlers on its User-agent lines; a crawler's name there is not a tool mention. */
const isRobots = (file) => /(^|\/)robots\.txt$/i.test(file);
/** The agent names are blanked to spaces of the same length, so every other line, comment and position is scanned as text. */
function blankRobotsAgents(text) {
  return text.replace(/^([ \t]*user-agent[ \t]*:[ \t]*)([^\r\n#]*)/gim, (m, head, value) => head + ' '.repeat(value.length));
}

async function main() {
  terms = loadTerms();
  if (!existsSync(DIST)) { console.error(`clean-output: ${DIST} does not exist; build first`); process.exit(1); }
  const files = walkDist(DIST).sort();
  const haveExiftool = exiftoolAvailable();
  for (const abs of files) {
    const file = relative(dirname(DIST) || '.', abs).split(sep).join('/');
    const ext = extname(file).toLowerCase();
    for (const seg of relative(DIST, abs).split(sep)) scanTerms(seg, file, { line: 1, col: 1 }, 'path');
    if (ext === '.map') { add(file, 1, 1, 'source-map', 'source map shipped'); continue; }
    const kind = TEXT_TYPES[ext];
    if (kind) {
      const text = readFileSync(abs, 'utf8');
      if (kind === 'html') await checkHtml(text, file);
      else if (kind === 'css') await checkCss(text, file, null);
      else if (kind === 'js') await checkJs(text, file, null);
      else if (kind === 'json') checkJson(text, file, null);
      else if (kind === 'svg') await checkXml(text, file, true);
      else if (kind === 'xml') await checkXml(text, file, false);
      else scanAll(isRobots(file) ? blankRobotsAgents(text) : text, file, null, 'text');
      continue;
    }
    if (IMAGE_TYPES.has(ext)) checkImage(readFileSync(abs), file, abs, haveExiftool);
    else if (ext === '.pdf') checkPdf(readFileSync(abs), file, abs, haveExiftool);
  }
  const hard = findings.filter((f) => f.hard);
  const warnings = findings.filter((f) => !f.hard);
  for (const f of findings.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.col - b.col))) {
    const line = `${f.file}:${f.line}:${f.col} ${f.rule} ${f.snippet}`;
    if (f.hard) console.error(line); else console.log(`warning ${line}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::${f.hard ? 'error' : 'warning'} file=${f.file},line=${f.line},col=${f.col}::${f.rule}: ${f.snippet}`);
  }
  if (hard.length) { console.error(`clean-output: ${hard.length} finding(s) in ${files.length} file(s)${warnings.length ? `, ${warnings.length} warning(s)` : ''}${haveExiftool ? '' : ' (exiftool not installed; marker scan only)'}`); process.exit(1); }
  console.log(`clean-output: ${files.length} file(s) clean${warnings.length ? `, ${warnings.length} warning(s) to review` : ''}${haveExiftool ? '' : ' (exiftool not installed; marker scan only)'}`);
}

await main();
