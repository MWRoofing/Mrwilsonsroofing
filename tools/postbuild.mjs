/**
 * postbuild.mjs — runs after `astro build`.
 *  1. Remove any *.map files.
 *  2. Strip comments from inline scripts so no comment reaches the browser (tools/clean-output.mjs gate).
 * The sitemap, llms.txt and the white-label sweep are Astro integrations in astro.config.mjs.
 */
import { readdirSync, readFileSync, writeFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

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
const { parse: parseHtml } = await import("parse5");
const acorn = await import("acorn");
const XHTML = "http://www.w3.org/1999/xhtml";
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;
function jsComments(code) {
  const comments = [];
  const opts = (sourceType) => ({ ecmaVersion: "latest", sourceType, onComment: comments });
  try { acorn.parse(code, opts("module")); } catch { comments.length = 0; acorn.parse(code, opts("script")); }
  return comments;
}
function stripJsComments(code) {
  const comments = jsComments(code);
  if (!comments.length) return code;
  let out = code;
  // A block comment that spans lines counts as a line break to the parser (automatic semicolons), so it becomes one; a same-line one becomes a space.
  for (const c of [...comments].sort((a, b) => b.start - a.start)) {
    const gap = c.type === "Block" ? (LINE_TERMINATOR.test(c.value) ? "\n" : " ") : "";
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
    if (node.tagName === "script") {
      const type = ((node.attrs || []).find((a) => a.name === "type") || {}).value || "";
      const js = !type || /javascript|module|ecmascript|^text\/js/i.test(type);
      const text = (node.childNodes || []).find((c) => c.nodeName === "#text");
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
for (const f of files.filter((f) => f.endsWith(".html"))) {
  const r = stripInlineScriptComments(readFileSync(f, "utf8"), f);
  if (r.edits) { writeFileSync(f, r.html); strippedScripts += r.edits; }
}
console.log(`inline scripts stripped of comments: ${strippedScripts}`);

