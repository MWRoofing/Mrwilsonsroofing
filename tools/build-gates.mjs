#!/usr/bin/env node
// ============================================================
// TRADEUP OS BUILD GATES — the automated checks that run on every push
// (.github/workflows/build-check.yml) and locally after `npm run build`:
//
//   node tools/build-gates.mjs
//
// A gate that isn't automated regresses (playbook §3, §10a). Each check below
// is a line in the §18 launch checklist that once went wrong on a real build:
//
//   1. SEO       every page has a <title> and a meta description ≥ 50 chars;
//                no two indexable pages share a title; exactly one <h1>
//   2. JSON-LD   every <script type="application/ld+json"> parses
//   3. LINKS     every internal href / src / srcset / poster resolves to a
//                file in dist/ or a rule in _redirects (catches the 404s that
//                only show up as a missing logo or a black hero)
//   4. NOTES     no <!-- html comments --> in the shipped pages (§10)
//   5. LEAKS     the §10a white-label sweep: no _astro/, data-astro, <astro-,
//                astro-island, content="Astro, \bvite\b, or *.map files
//   6. SITEMAP   no redirected or noindex URL is advertised in the sitemap
//   7. MANIFEST  if tools/url-manifest.csv exists: every `keep` row resolves
//                in dist/, every `redirect` row is in _redirects (§9)
//   8. VIDEO     Video brief §7 (WCAG 1.2.x, 1.4.2, 2.2.2): every background
//                <video> (no controls) carries data-vhero-video and the page
//                carries a data-vhero-toggle pause control; it is muted; a
//                poster exists. WARNS (does not fail) on a <video> with no
//                captions track — whether footage has speech is a human call.
//
// Exit 1 on any failure, with every failure listed — fix them all in one pass.
// The content lock (§3a/§3b) is a separate step: tools/content-lock.mjs.
// ============================================================
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep, dirname, posix } from 'node:path';

const DIST = process.argv[2] || 'dist';
const failures = [];
const warnings = [];
const fail = (gate, msg) => failures.push(`[${gate}] ${msg}`);
const warn = (gate, msg) => warnings.push(`[${gate}] ${msg}`);

async function* walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}
const exists = async (p) => { try { await stat(p); return true; } catch { return false; } };
const rel = (f) => '/' + relative(DIST, f).split(sep).join('/');
const urlOf = (f) => { const r = rel(f); return r === '/index.html' ? '/' : r.endsWith('/index.html') ? r.slice(0, -'index.html'.length) : r; };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&#38;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

if (!(await exists(DIST))) { console.error(`build folder not found: ${DIST} — run npm run build first`); process.exit(2); }

// ── collect files ────────────────────────────────────────────────────────────
const files = [];
for await (const f of walk(DIST)) files.push(f);
const html = files.filter(f => f.endsWith('.html'));
const distFiles = new Set(files.map(rel));

// _redirects → set of source paths (both forms)
const redirects = new Map();
if (await exists(join(DIST, '_redirects'))) {
  for (const line of (await readFile(join(DIST, '_redirects'), 'utf8')).split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const [from, to, code] = t.split(/\s+/);
    if (from && to) redirects.set(from, { to, code: code || '301' });
  }
}
const resolvesLocally = (path) => {
  const p = path.split(/[?#]/)[0];
  if (!p) return true;
  if (distFiles.has(p)) return true;
  if (distFiles.has(posix.join(p, 'index.html'))) return true;
  if (!p.endsWith('/') && distFiles.has(p + '/index.html')) return true;  // trailingSlash:'always' redirects these at the edge
  if (redirects.has(p) || redirects.has(p.replace(/\/$/, '')) || redirects.has(p + '/')) return true;
  return false;
};

// ── per-page checks ──────────────────────────────────────────────────────────
const titles = new Map();
const noindex = new Set();
for (const f of html) {
  const url = urlOf(f);
  const src = await readFile(f, 'utf8');
  const isReport = url.startsWith('/link-map');
  const isNoindex = /<meta\s+name="robots"\s+content="[^"]*noindex/i.test(src);
  if (isNoindex) noindex.add(url);

  // 1. SEO
  const title = decode(src.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim();
  const meta = decode(src.match(/<meta\s+name="description"\s+content="([^"]*)"/i)?.[1] || '').trim();
  if (!isReport) {
    if (!title) fail('SEO', `${url} has no <title>`);
    if (!isNoindex && url !== '/404.html') {
      if (meta.length < 50) fail('SEO', `${url} meta description is ${meta.length} chars (need ≥ 50)`);
      if (title) { if (titles.has(title)) fail('SEO', `duplicate title "${title}" on ${titles.get(title)} and ${url}`); else titles.set(title, url); }
    }
    const h1s = (src.match(/<h1\b/gi) || []).length;
    if (h1s !== 1) fail('SEO', `${url} has ${h1s} <h1> elements (need exactly 1)`);
  }

  // 2. JSON-LD
  for (const m of src.matchAll(/<script\s+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { JSON.parse(m[1]); } catch (e) { fail('JSON-LD', `${url}: invalid JSON — ${e.message}`); }
  }

  // 3. LINKS — internal href/src/poster/srcset that must resolve
  const body = src.replace(/<script\b[\s\S]*?<\/script>/gi, '');
  const seen = new Set();
  for (const m of body.matchAll(/\s(?:href|src|poster|content)="(\/[^"]*)"/g)) seen.add(decode(m[1]));
  for (const m of body.matchAll(/\ssrcset="([^"]*)"/g))
    for (const part of m[1].split(',')) { const u = part.trim().split(/\s+/)[0]; if (u.startsWith('/')) seen.add(decode(u)); }
  for (const p of seen) {
    if (p.startsWith('//')) continue;
    if (!resolvesLocally(p)) fail('LINKS', `${url} → ${p} does not exist in ${DIST}/ and is not in _redirects`);
  }

  // 8. VIDEO — background video needs a user-operable pause control (2.2.2),
  //    must be muted (1.4.2), and should have a poster (§13). Our heroes play
  //    via JS with no `autoplay` attribute, so "background" means "no controls".
  const videoTags = src.match(/<video\b[^>]*>/gi) || [];
  for (const tag of videoTags) {
    const background = !/\bcontrols\b/i.test(tag);
    if (background || /\bautoplay\b/i.test(tag)) {
      // `body` = the page with <script> blocks stripped; the handler's own
      // selector string must not count as a control.
      if (!/data-vhero-video/.test(tag) || !/data-vhero-toggle/.test(body))
        fail('VIDEO', `${url} has a background <video> with no pause control (WCAG 2.2.2, Level A)`);
      if (!/\bmuted\b/i.test(tag)) fail('VIDEO', `${url} autoplays a <video> that is not muted (WCAG 1.4.2, Level A)`);
      // The poster is a sibling <img class="…-still"> on every TradeUp hero (it
      // is the LCP element, so it is a real image, not a poster attribute).
      if (!/\bposter=/i.test(tag) && !/<img\b[^>]*class="[^"]*-still\b/.test(src))
        warn('VIDEO', `${url} has a background <video> with no poster (Playbook §13)`);
    }
  }
  if (videoTags.length && !/<track\b[^>]*kind=["']?captions/i.test(src))
    warn('VIDEO', `${url} has a <video> with no <track kind="captions"> — confirm the footage is silent (WCAG 1.2.2)`);

  // 4. NOTES — html comments (the GTM noscript snippet is comment-free in dist)
  if (!isReport && /<!--(?!\[if)[\s\S]*?-->/.test(src)) fail('NOTES', `${url} ships an HTML comment — use {/* */} in the source`);
}

// 5. LEAKS — white-label sweep over html/css/js
const LEAK = /_astro\/|data-astro|<astro-|astro-island|content="astro|\bvite\b/i;
for (const f of files) {
  if (f.endsWith('.map')) { fail('LEAKS', `source map shipped: ${rel(f)}`); continue; }
  if (!/\.(html|css|js|mjs)$/.test(f)) continue;
  const src = await readFile(f, 'utf8');
  const m = src.match(LEAK);
  if (m) fail('LEAKS', `${rel(f)} contains "${m[0]}" near …${src.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\s+/g, ' ')}…`);
  if (f.endsWith('.html') && !/<meta\s+name="generator"\s+content="TradeUp OS"/.test(src) && !rel(f).startsWith('/link-map'))
    fail('LEAKS', `${rel(f)} is missing <meta name="generator" content="TradeUp OS">`);
}

// 6. SITEMAP — must not advertise a redirect or a noindex page
const sitemaps = files.filter(f => /sitemap.*\.xml$/.test(f) && !/sitemap-index\.xml$/.test(f));
for (const sm of sitemaps) {
  const xml = await readFile(sm, 'utf8');
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    let path; try { path = new URL(m[1]).pathname; } catch { fail('SITEMAP', `unparseable <loc> ${m[1]}`); continue; }
    if (redirects.has(path) || redirects.has(path.replace(/\/$/, ''))) fail('SITEMAP', `${rel(sm)} lists ${path}, which is a redirect`);
    if (noindex.has(path)) fail('SITEMAP', `${rel(sm)} lists ${path}, which is noindex`);
    if (!distFiles.has(posix.join(path, 'index.html')) && !distFiles.has(path)) fail('SITEMAP', `${rel(sm)} lists ${path}, which is not in the build`);
  }
}

// 7. MANIFEST — migration parity, only when the inventory exists (§9)
if (await exists('tools/url-manifest.csv')) {
  const rows = (await readFile('tools/url-manifest.csv', 'utf8')).split(/\r?\n/).slice(1);
  for (const row of rows) {
    if (!row.trim()) continue;
    const cols = row.split(',').map(s => s.trim().replace(/^"|"$/g, ''));
    const path = cols[0], disposition = (cols.find(c => /^(keep|redirect|retire)$/i.test(c)) || '').toLowerCase();
    if (!path?.startsWith('/')) continue;
    if (disposition === 'keep' && !distFiles.has(posix.join(path, 'index.html'))) fail('MANIFEST', `keep row ${path} is missing from ${DIST}/`);
    if (disposition === 'redirect' && !redirects.has(path) && !redirects.has(path.replace(/\/$/, ''))) fail('MANIFEST', `redirect row ${path} is missing from _redirects`);
  }
}

// ── report ───────────────────────────────────────────────────────────────────
const pages = html.filter(f => !urlOf(f).startsWith('/link-map')).length;
if (warnings.length) {
  console.warn(`build-gates: ${warnings.length} warning(s) — these need a human answer, not a code change:`);
  warnings.forEach(w => console.warn('  ' + w));
}
if (failures.length) {
  console.error(`build-gates: FAIL — ${failures.length} problem(s) across ${pages} pages\n`);
  failures.forEach(f => console.error('  ' + f));
  process.exit(1);
}
console.log(`build-gates: OK — ${pages} pages · titles/metas/h1 · JSON-LD · internal links · no comments · white-label clean · sitemap clean · video pause controls`);
