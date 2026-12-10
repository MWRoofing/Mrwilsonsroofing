#!/usr/bin/env node
// ============================================================
// LINK INVENTORY CRAWLER — for websites we are REBUILDING.
//
//   node tools/crawl-inventory.mjs https://client-old-site.com [maxPages]
//
// Before a migration, the playbook's §9 gate needs the full picture of the
// site as it exists today: every URL, every internal link, and the words
// each link uses. This crawls the LIVE site (usually WordPress) and writes
// everything to tools/inventory/:
//
//   urls.csv        one row per URL: status, redirect target, title, meta
//                   description, H1, canonical, robots — the §9 census
//   links.csv       one row per internal link: from, to, anchor text, and
//                   whether it's a template link or an editorial one
//   inventory.json  the same, machine-readable
//   link-map.html   the same visual report the build-time link map produces,
//                   for the OLD site — open it in a browser, find the
//                   orphans and the linking patterns before deciding
//                   anything's disposition
//
// TEMPLATE vs EDITORIAL LINKS. On our own builds the link map separates
// body links from nav/footer by markup. An arbitrary WordPress theme can't
// be trusted to use <main>, so this uses a frequency heuristic instead:
// the same target with the same anchor text appearing on 60%+ of crawled
// pages is template chrome — menus, footers, sidebars, site-wide CTAs —
// and everything else is editorial.
// Both are recorded; orphan math uses editorial links only.
//
// WHERE TO RUN IT. Not in the Claude sandbox (no outbound network) — run it
// on your own machine (any Node 18+, no npm installs needed) or via the
// crawl-inventory GitHub workflow, which commits the results to the repo.
// Remember the two Actions gotchas from the image robot: the workflow file
// must be on the DEFAULT branch before its Run button appears, and
// Settings → Actions → Workflow permissions must be "Read and write".
//
// It is polite by default: serial requests, 300ms apart, identifying
// User-Agent, 500-page cap unless told otherwise.
// ============================================================
import { writeFile, mkdir } from 'node:fs/promises';

const START = process.argv[2];
const MAX = Number(process.argv[3] || 500);
if (!START || !START.startsWith('http')) {
  console.error('usage: node tools/crawl-inventory.mjs https://site-to-crawl.com [maxPages]');
  process.exit(1);
}
const ORIGIN = new URL(START).origin;
const UA = 'TradeUpOS-inventory/1.0 (+https://tradeupmarketing.com)';

const strip = (h) => h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();

function normalize(raw, base) {
  try {
    const u = new URL(raw, base);
    if (u.origin !== ORIGIN) return null;
    u.hash = ''; u.search = '';                       // /page/?utm=x and /page/#top are /page/
    let p = u.pathname;
    if (/\.(xml|txt|webp|jpe?g|png|svg|gif|css|js|pdf|ico|woff2?|mp4|zip)$/i.test(p)) return null;
    if (/\/wp-(content|admin|json|includes)\//.test(p)) return null;
    if (!/\.\w+$/.test(p) && !p.endsWith('/')) p += '/';
    return ORIGIN + p;
  } catch { return null; }
}

const meta = (html, re) => html.match(re)?.[1]?.trim() ?? '';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const seen = new Map();       // url -> row
const linkRows = [];          // {from, to, anchor}
const queue = [normalize(START, START)];

while (queue.length && seen.size < MAX) {
  const url = queue.shift();
  if (!url || seen.has(url)) continue;
  seen.set(url, { url, status: 0 });
  let res;
  try {
    res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) });
  } catch (e) { seen.get(url).status = 'ERR ' + (e.cause?.code || e.name); continue; }
  const row = seen.get(url);
  row.status = res.status;

  if (res.status >= 300 && res.status < 400) {
    // Redirects are first-class inventory: they're existing equity routing.
    const loc = normalize(res.headers.get('location') || '', url);
    row.redirectTo = res.headers.get('location') || '';
    if (loc && !seen.has(loc)) queue.push(loc);
    continue;
  }
  if (res.status !== 200 || !(res.headers.get('content-type') || '').includes('html')) continue;

  const html = await res.text();
  row.title = strip(meta(html, /<title[^>]*>([\s\S]*?)<\/title>/i));
  row.metaDescription = meta(html, /<meta\s+name="description"\s+content="([^"]*)"/i)
    || meta(html, /<meta\s+content="([^"]*)"\s+name="description"/i);
  row.h1 = strip(meta(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i));
  row.canonical = meta(html, /<link\s+rel="canonical"\s+href="([^"]*)"/i);
  row.robots = meta(html, /<meta\s+name="robots"\s+content="([^"]*)"/i);

  for (const m of html.matchAll(/<a\s([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const href = m[1].match(/href="([^"]*)"/)?.[1];
    const to = normalize(href, url);
    if (!to || to === url) continue;
    const anchor = strip(m[2]) || m[1].match(/aria-label="([^"]*)"/)?.[1] || '(image/icon)';
    linkRows.push({ from: url, to, anchor });
    if (!seen.has(to) && queue.length + seen.size < MAX * 3) queue.push(to);
  }
  await sleep(300);
}

// ── template-link heuristic ────────────────────────────────────────────────
// A link is template chrome when the SAME target with the SAME anchor text
// appears on 60%+ of pages — that's a menu, footer, or site-wide CTA.
// Keying on target alone was tried first and was wrong: it erased every
// editorial link pointing at any page that also sits in the nav, because
// the nav made the target itself frequent. The anchor text is what
// separates the nav's "Video Production" (identical everywhere) from a
// homepage card's "Explore Video →" (appears once).
const pageCount = [...seen.values()].filter(r => r.status === 200).length;
const fromsPerPair = new Map();
for (const l of linkRows) {
  const key = l.to + '\u0000' + l.anchor;
  if (!fromsPerPair.has(key)) fromsPerPair.set(key, new Set());
  fromsPerPair.get(key).add(l.from);
}
for (const l of linkRows)
  l.template = (fromsPerPair.get(l.to + '\u0000' + l.anchor).size / Math.max(pageCount, 1)) >= 0.6;

// per-page rollup for the report (editorial links only in the graph)
const path = (u) => u.replace(ORIGIN, '') || '/';
const pages = [...seen.values()].filter(r => r.status === 200).map(r => ({
  url: path(r.url), title: r.title || path(r.url), noindex: /noindex/i.test(r.robots || ''),
  out: linkRows.filter(l => l.from === r.url && !l.template && seen.get(l.to)?.status === 200)
    .map(l => ({ to: path(l.to), anchor: l.anchor })),
  in: linkRows.filter(l => l.to === r.url && !l.template).map(l => ({ from: path(l.from), anchor: l.anchor })),
  chromeIn: new Set(linkRows.filter(l => l.to === r.url && l.template).map(l => l.from)).size,
}));
const orphans = pages.filter(p => p.url !== '/' && !p.noindex && p.in.length === 0).map(p => p.url);
const deadEnds = pages.filter(p => !p.noindex && p.out.length === 0).map(p => p.url);

const csv = (rows, cols) => cols.join(',') + '\n' +
  rows.map(r => cols.map(c => `"${String(r[c] ?? '').replaceAll('"', '""')}"`).join(',')).join('\n');

await mkdir('tools/inventory', { recursive: true });
await writeFile('tools/inventory/urls.csv',
  csv([...seen.values()], ['url', 'status', 'redirectTo', 'title', 'metaDescription', 'h1', 'canonical', 'robots']));
await writeFile('tools/inventory/links.csv',
  csv(linkRows, ['from', 'to', 'anchor', 'template']));
await writeFile('tools/inventory/inventory.json',
  JSON.stringify({ origin: ORIGIN, crawled: seen.size, pages, orphans, deadEnds }, null, 1));
await writeFile('tools/inventory/link-map.html', report({
  pages, orphans, deadEnds, candidates: [], broken: [],
  titleNote: `Crawled from ${ORIGIN} — ${pageCount} live pages, ${[...seen.values()].filter(r => r.status >= 300 && r.status < 400).length} redirects, ${[...seen.values()].filter(r => r.status === 404).length} 404s`,
}));
console.log(`inventory: ${seen.size} URLs (${pageCount} pages), ${linkRows.length} links ` +
  `(${linkRows.filter(l => !l.template).length} editorial), ${orphans.length} orphan(s) → tools/inventory/`);

// ── the same visual report the build-time link map ships ───────────────────
function report(d) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const row = (cells) => `<tr>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  const pageLink = u => `<a class="pg" data-u="${u}" href="#detail">${u}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="robots" content="noindex,nofollow"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Link Inventory</title>
<style>*{box-sizing:border-box;margin:0}body{background:#0b0b0c;color:#f2f3f4;font:16px/1.6 system-ui,sans-serif;padding:28px}
h1{font-size:26px}h2{font-size:19px;margin:34px 0 10px}.dim{color:#9aa0a6}
.stats{display:flex;gap:26px;flex-wrap:wrap;margin:14px 0 6px}.stats b{font-size:26px;display:block}.stats span{font-size:13px;color:#9aa0a6}
canvas{width:100%;height:560px;background:#101012;border:1px solid #232326;border-radius:12px;margin-top:14px;cursor:pointer}
table{border-collapse:collapse;width:100%;font-size:14.5px}td,th{border-bottom:1px solid #232326;padding:7px 10px;text-align:left;vertical-align:top}
.pg{color:#3bd65b;text-decoration:none}.pg:hover{text-decoration:underline}.warn{color:#ffb04d}
#detail{background:#141416;border:1px solid #232326;border-radius:12px;padding:18px;margin-top:14px;min-height:80px}
.anchor{color:#cfd3d7;font-style:italic}.note{font-size:14px;color:#9aa0a6;max-width:900px}</style></head><body>
<h1>Link Inventory</h1>
<p class="note">${d.titleNote || ''} · Template links (menus/footers, detected by frequency) are counted separately; the graph and orphan math use editorial links only.</p>
<div class="stats"><div><b>${d.pages.length}</b><span>pages</span></div>
<div><b>${d.pages.reduce((n, p) => n + p.out.length, 0)}</b><span>editorial links</span></div>
<div><b class="${d.orphans.length ? 'warn' : ''}">${d.orphans.length}</b><span>orphans</span></div>
<div><b>${d.deadEnds.length}</b><span>dead-ends</span></div></div>
<canvas id="c" width="1600" height="1120"></canvas>
<div id="detail"><span class="dim">Click a node or a page URL.</span></div>
<h2>Orphan pages — nothing links to these editorially</h2>
${d.orphans.length ? `<table>${d.orphans.map(u => row([pageLink(u)])).join('')}</table>` : '<p class="dim">None.</p>'}
<h2>Dead-end pages</h2>
${d.deadEnds.length ? `<table>${d.deadEnds.map(u => row([pageLink(u)])).join('')}</table>` : '<p class="dim">None.</p>'}
<script>
const D=${JSON.stringify(d.pages)};const ORPH=new Set(${JSON.stringify(d.orphans)});
const cv=document.getElementById('c'),cx=cv.getContext('2d');
const N=D.map((p,i)=>({i,u:p.url,r:6+Math.min(14,p.in.length*2),o:ORPH.has(p.url),
x:800+700*Math.cos(i/D.length*6.283),y:560+460*Math.sin(i/D.length*6.283),vx:0,vy:0}));
const byU=new Map(N.map(n=>[n.u,n]));
const E=[];D.forEach(p=>p.out.forEach(l=>{const t=byU.get(l.to);if(t)E.push([byU.get(p.url),t])}));
for(let k=0;k<260;k++){for(const a of N){let fx=(800-a.x)*.002,fy=(560-a.y)*.002;
for(const b of N){if(a===b)continue;let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+40;
const f=5200/d2;fx+=dx*f/Math.sqrt(d2);fy+=dy*f/Math.sqrt(d2);}a.vx=(a.vx+fx)*.6;a.vy=(a.vy+fy)*.6;}
for(const[a,b]of E){const dx=b.x-a.x,dy=b.y-a.y,dl=Math.sqrt(dx*dx+dy*dy)||1;
a.vx+=dx/dl*(dl-190)*.00008*dl;a.vy+=dy/dl*(dl-190)*.00008*dl;b.vx-=dx/dl*(dl-190)*.00008*dl;b.vy-=dy/dl*(dl-190)*.00008*dl;}
for(const a of N){a.x+=a.vx;a.y+=a.vy;}}
let sel=null;
function draw(){cx.clearRect(0,0,1600,1120);cx.strokeStyle='rgba(120,130,140,.28)';cx.lineWidth=1;
for(const[a,b]of E){cx.beginPath();cx.moveTo(a.x,a.y);cx.lineTo(b.x,b.y);cx.stroke();}
for(const n of N){cx.beginPath();cx.arc(n.x,n.y,n.r,0,7);
cx.fillStyle=n===sel?'#fff':n.u==='/'?'#2eb84a':n.o?'#ffb04d':'#4d7ea8';cx.fill();}
cx.fillStyle='#e7eaec';cx.font='13px system-ui';
for(const n of N)if(n===sel||n.r>10||n.o)cx.fillText(n.u,n.x+n.r+4,n.y+4);}
draw();
function detail(u){const p=D.find(p=>p.url===u);if(!p)return;sel=byU.get(u);draw();
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
document.getElementById('detail').innerHTML='<b>'+u+'</b> <span class="dim">— '+esc(p.title)+'</span>'+
'<br><br><b>Linked FROM ('+p.in.length+' editorial / '+p.chromeIn+' template):</b><br>'+
(p.in.map(l=>l.from+' <span class="anchor">“'+esc(l.anchor)+'”</span>').join('<br>')||'<span class="warn">nothing links here editorially</span>')+
'<br><br><b>Links TO ('+p.out.length+'):</b><br>'+
(p.out.map(l=>l.to+' <span class="anchor">“'+esc(l.anchor)+'”</span>').join('<br>')||'<span class="dim">none</span>');}
cv.addEventListener('click',e=>{const r=cv.getBoundingClientRect(),
x=(e.clientX-r.left)*1600/r.width,y=(e.clientY-r.top)*1120/r.height;
let best=null,bd=1e9;for(const n of N){const d=(n.x-x)**2+(n.y-y)**2;if(d<bd){bd=d;best=n;}}
if(best&&bd<900)detail(best.u);});
document.addEventListener('click',e=>{const a=e.target.closest('.pg');if(a)detail(a.dataset.u);});
</script></body></html>`;
}
