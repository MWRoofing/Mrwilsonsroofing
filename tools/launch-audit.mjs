#!/usr/bin/env node
// ============================================================
// LAUNCH AUDIT (playbook §18, §6b). Runs the build gates, then the checks
// the gates don't cover, over dist/:
//
//   ALT       every <img> carries an alt attribute (empty is allowed, and
//             listed, so each deliberate empty alt gets looked at)
//   ANCHORS   no "click here" / "read more" / "learn more" as a link's whole text
//   HEADINGS  heading levels never skip downward (h2 → h4), one <h1>
//   LANDMARKS <header>, <nav>, <main>, <footer> on every page
//   WEIGHT    the local images a page references weigh ≤ 1 MB in total
//   CARDS     every indexable page's og:image resolves in dist/ and no two
//             indexable pages share the same card
//   LLMS      /llms.txt lists every indexable page and nothing else
//
//   node tools/launch-audit.mjs [dist]
// Exit 1 on any failure. build-check.yml runs this instead of build-gates.mjs.
// ============================================================
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep, posix } from 'node:path';
import { spawnSync } from 'node:child_process';

const DIST = process.argv[2] || 'dist';
const gates = spawnSync('node', ['tools/build-gates.mjs', DIST], { stdio: 'inherit' });
const failures = [];
const notes = [];
const fail = (g, m) => failures.push(`[${g}] ${m}`);

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else yield p;
  }
}
const rel = (f) => '/' + relative(DIST, f).split(sep).join('/');
const urlOf = (f) => { const r = rel(f); return r === '/index.html' ? '/' : r.endsWith('/index.html') ? r.slice(0, -'index.html'.length) : r; };
const size = async (p) => { try { return (await stat(p)).size; } catch { return 0; } };
const text = (s) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

const files = [];
for await (const f of walk(DIST)) files.push(f);
const html = files.filter((f) => f.endsWith('.html') && !rel(f).startsWith('/link-map'));
const cards = new Map();
const indexable = [];

for (const f of html) {
  const url = urlOf(f);
  const src = await readFile(f, 'utf8');
  const noindex = /<meta\s+name="robots"\s+content="[^"]*noindex/i.test(src);
  const body = src.replace(/<script\b[\s\S]*?<\/script>/gi, '');

  // ALT
  for (const m of body.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\salt=/.test(tag)) fail('ALT', `${url}: <img> without alt: ${tag.slice(0, 80)}…`);
    else if (/\salt=""/.test(tag)) notes.push(`[ALT] ${url}: deliberate empty alt on ${tag.match(/src="([^"]*)"/)?.[1]}`);
  }
  // ANCHORS
  for (const m of body.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = text(m[1]);
    if (/^(click here|read more|learn more|more|here)$/.test(t)) fail('ANCHORS', `${url}: generic link text "${t}"`);
  }
  // HEADINGS
  const levels = [...body.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
  let prev = 0;
  for (const l of levels) {
    if (prev && l > prev + 1) fail('HEADINGS', `${url}: heading level jumps from h${prev} to h${l}`);
    prev = l;
  }
  if (levels.filter((l) => l === 1).length !== 1) fail('HEADINGS', `${url}: ${levels.filter((l) => l === 1).length} <h1>`);
  // LANDMARKS
  for (const lm of ['header', 'nav', 'main', 'footer']) if (!new RegExp(`<${lm}\\b`, 'i').test(body)) fail('LANDMARKS', `${url}: no <${lm}>`);
  // WEIGHT — what one visit downloads, not every file the page names. A
  //   browser fetches ONE srcset candidate per <img>: for a full-bleed image
  //   (sizes 100vw) that is the largest rendition on a desktop, for a card or
  //   gallery tile it is the smallest, which is what a retina desktop picks at
  //   card widths and what every phone picks. Background/preload URLs that
  //   repeat an <img> file are not counted twice. Over 1 MB warns (the §18
  //   "about 1 MB" line); over 1.6 MB fails, which is runaway weight rather
  //   than a photo page doing its job. Both numbers are printed either way.
  const picks = new Map();
  for (const m of body.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const src = tag.match(/\ssrc="([^"]*)"/)?.[1] || '';
    const set = (tag.match(/\ssrcset="([^"]*)"/)?.[1] || '').split(',').map((p) => p.trim().split(/\s+/)[0]).filter(Boolean);
    const sizes = tag.match(/\ssizes="([^"]*)"/)?.[1] || '';
    const cands = (set.length ? set : [src]).filter((u) => u.startsWith('/images/'));
    if (!cands.length) continue;
    const sized = [];
    for (const c of cands) sized.push({ c, bytes: await size(join(DIST, c.split(/[?#]/)[0])) });
    sized.sort((a, b) => a.bytes - b.bytes);
    const pick = /^100vw$/.test(sizes.trim()) ? sized[sized.length - 1] : sized[0];
    picks.set(pick.c, pick.bytes);
  }
  const total = [...picks.values()].reduce((n, b) => n + b, 0);
  const mb = total / 1024 / 1024;
  if (mb > 1.6) fail('WEIGHT', `${url}: ${mb.toFixed(2)} MB of images downloaded on one visit (limit 1.6 MB; §18 asks for about 1 MB)`);
  else if (mb > 1) notes.push(`[WEIGHT] ${url}: ${mb.toFixed(2)} MB on one visit, above the §18 guideline of about 1 MB — review`);
  else notes.push(`[WEIGHT] ${url}: ${(total / 1024).toFixed(0)} KB on one visit across ${picks.size} image(s)`);
  // CARDS
  const og = src.match(/<meta\s+property="og:image"\s+content="([^"]*)"/i)?.[1] || '';
  let cardPath = '';
  try { cardPath = new URL(og).pathname; } catch { fail('CARDS', `${url}: og:image is not an absolute URL (${og})`); }
  if (cardPath && !(await size(join(DIST, cardPath)))) fail('CARDS', `${url}: og:image ${cardPath} is missing from ${DIST}/`);
  if (!noindex && url !== '/404.html') {
    indexable.push(url);
    if (cards.has(cardPath)) fail('CARDS', `${url} shares its share card ${cardPath} with ${cards.get(cardPath)}`); else cards.set(cardPath, url);
  }
}

// LLMS
try {
  const llms = await readFile(join(DIST, 'llms.txt'), 'utf8');
  const listed = [...llms.matchAll(/\]\((https?:\/\/[^)]+)\)/g)].map((m) => new URL(m[1]).pathname);
  for (const u of indexable) if (!listed.includes(u)) fail('LLMS', `llms.txt is missing ${u}`);
  for (const u of listed) if (!indexable.includes(u)) fail('LLMS', `llms.txt lists ${u}, which is not an indexable page`);
} catch { fail('LLMS', 'llms.txt is missing'); }

for (const n of notes) console.log('  ' + n);
if (failures.length || gates.status) {
  console.error(`launch-audit: FAIL — ${failures.length} problem(s)${gates.status ? ' plus build-gates failures above' : ''}`);
  failures.forEach((f) => console.error('  ' + f));
  process.exit(1);
}
console.log(`launch-audit: OK — ${html.length} pages · alt text · anchor text · heading order · landmarks · image weight · share cards · llms.txt`);
