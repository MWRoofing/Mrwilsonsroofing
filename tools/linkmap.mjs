// ============================================================
// INTERNAL LINK MAP — the record of every page and every internal link,
// regenerated on every build. This is the answer to "I don't know what I
// don't know": WordPress needs a plugin crawling a live database to produce
// this, and the runs are manual; here it falls out of the build for free,
// so it is always exactly as current as the deployed site.
//
// WHAT IT EMITS
//   /link-map/          a self-contained visual report: force-directed graph
//                       of every page and its links, an orphan list, a
//                       dead-end list, per-page in/out link detail with
//                       anchor text, and same-section pages that don't link
//                       to each other (candidates for a human to consider).
//   /link-map/data.json the same data machine-readable, for audits/diffing.
//
// THE TOOL DESCRIBES; IT NEVER DECIDES. Nothing here inserts a link or
// rewrites copy — the "candidates" table is a list of pairs a human might
// connect, in the human's own words, or might deliberately leave apart.
// That is the difference from the WP plugins that auto-link and never
// sound natural.
//
// BODY LINKS vs CHROME LINKS — the distinction that makes orphans honest.
// Every page is "linked" from the nav and footer, so counting those would
// hide every real orphan. A link inside <main> is a body link — an
// editorial choice on a specific page. Links in the header/nav/footer are
// chrome. Orphan = a page with ZERO incoming body links: reachable only
// through menus, invisible to the "every page gets linked from body copy"
// rule (§6) and weaker for it.
//
// PRIVACY: the report page carries noindex,nofollow, is never linked from
// the site, and isn't in the sitemap (it's written after the sitemap is
// generated). It reveals nothing non-public anyway — every link it maps is
// visible in the site's own HTML — but it's a working tool, not a page.
// ============================================================
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

// ── THE SECRET PATH ─────────────────────────────────────────────────────────
// House convention: link-map-tradeupos{last 4 digits of the client's main
// phone number} — e.g. TradeUp's own 727-955-3902 → /link-map-tradeupos3902/.
// Memorable for us (it's on their letterhead), unguessable for anyone else,
// and different on every client site so one leaked URL exposes one site.
// Pass it per site: linkmap({ slug: 'link-map-tradeupos3902' }).
// Never link to it, never put it in robots.txt (a Disallow line would
// ADVERTISE it — the page's own noindex meta does the search-engine work).
const DEFAULT_SLUG = 'link-map';

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.name === 'index.html') yield p;
  }
}

const strip = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// A link counts as an internal page link when it's root-relative and not an
// asset. Query strings and fragments are cut so /contact/?x and /contact/#y
// both resolve to /contact/.
function normalize(href) {
  if (!href || !href.startsWith('/')) return null;
  const clean = href.split('#')[0].split('?')[0];
  if (/\.(xml|txt|webp|jpg|jpeg|png|svg|gif|css|js|pdf|ico|woff2?)$/i.test(clean)) return null;
  if (clean.startsWith('/images/') || clean.startsWith('/fonts/') || clean.startsWith('/tradeup_os/')) return null;
  return clean.endsWith('/') ? clean : clean + '/';
}

function extractLinks(fragment) {
  const out = [];
  for (const m of fragment.matchAll(/<a\s([^>]*?)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    const href = attrs.match(/href="([^"]*)"/)?.[1];
    const url = normalize(href);
    if (!url) continue;
    const anchor = strip(m[2]) || attrs.match(/aria-label="([^"]*)"/)?.[1] || '(icon)';
    out.push({ to: url, anchor });
  }
  return out;
}

export default function linkmap({ slug = DEFAULT_SLUG } = {}) {
  const REPORT_PATH = slug.replace(/^\/|\/$/g, '');
  return {
    name: 'tradeup-os-linkmap',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const root = fileURLToPath(dir);
        const pages = new Map();   // url -> {title, body:[], chrome:[]}

        for await (const file of walk(root)) {
          const rel = relative(root, dirname(file)).split('\\').join('/');
          const url = rel === '' ? '/' : `/${rel}/`;
          if (url === `/${REPORT_PATH}/`) continue;
          const html = await readFile(file, 'utf8');
          const title = (html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || url).trim();
          const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i)?.[1] ?? '';
          const chromeHtml = main ? html.replace(main, '') : html;
          pages.set(url, {
            title,
            noindex: /name="robots"[^>]*noindex/i.test(html),
            body: extractLinks(main).filter(l => l.to !== url),
            chrome: extractLinks(chromeHtml).filter(l => l.to !== url),
          });
        }

        // Incoming body/chrome links per page.
        const inBody = new Map(), inChrome = new Map();
        for (const [from, p] of pages) {
          for (const l of p.body) {
            if (!inBody.has(l.to)) inBody.set(l.to, []);
            inBody.get(l.to).push({ from, anchor: l.anchor });
          }
          for (const l of p.chrome) {
            if (!inChrome.has(l.to)) inChrome.set(l.to, new Set());
            inChrome.get(l.to).add(from);
          }
        }

        // Links that point at URLs which are not pages in this build —
        // either a typo or a redirect target; both worth seeing.
        const broken = [];
        for (const [from, p] of pages)
          for (const l of p.body) if (!pages.has(l.to)) broken.push({ from, ...l });

        const urls = [...pages.keys()].sort();
        const data = urls.map(url => {
          const p = pages.get(url);
          return {
            url, title: p.title, noindex: p.noindex,
            out: p.body.filter(l => pages.has(l.to)),
            in: inBody.get(url) || [],
            chromeIn: (inChrome.get(url)?.size) || 0,
          };
        });

        const orphans = data.filter(d => d.url !== '/' && !d.noindex && d.in.length === 0);
        const deadEnds = data.filter(d => !d.noindex && d.out.length === 0);

        // Same-section pages with no body link in either direction:
        // candidates for a HUMAN to consider, nothing more.
        const section = u => u.split('/').filter(Boolean)[0] || '(home)';
        const linked = new Set();
        for (const d of data) for (const l of d.out) { linked.add(d.url + '→' + l.to); }
        const candidates = [];
        for (let i = 0; i < data.length; i++) for (let j = i + 1; j < data.length; j++) {
          const a = data[i], b = data[j];
          if (a.noindex || b.noindex || a.url === '/' || b.url === '/') continue;
          if (section(a.url) !== section(b.url) || section(a.url) === '(home)') continue;
          if (!linked.has(a.url + '→' + b.url) && !linked.has(b.url + '→' + a.url))
            candidates.push([a.url, b.url]);
        }

        const payload = { generated: 'build', pages: data, orphans: orphans.map(o => o.url),
          deadEnds: deadEnds.map(o => o.url), candidates, broken };

        await mkdir(join(root, REPORT_PATH), { recursive: true });
        await writeFile(join(root, REPORT_PATH, 'data.json'), JSON.stringify(payload, null, 1));
        await writeFile(join(root, REPORT_PATH, 'index.html'), report(payload));
        logger.info(`link-map: ${urls.length} pages, ${data.reduce((n, d) => n + d.out.length, 0)} body links, ` +
          `${orphans.length} orphan(s), ${deadEnds.length} dead-end(s), ${broken.length} broken → /${REPORT_PATH}/`);
      },
    },
  };
}

// ── the report page (self-contained, noindexed, never linked) ─────────────
function report(d) {
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const row = (cells) => `<tr>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  const pageLink = u => `<a class="pg" data-u="${u}" href="#detail">${u}</a>`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="robots" content="noindex,nofollow">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Internal Link Map</title>
<style>
  *{box-sizing:border-box;margin:0}
  body{background:#0b0b0c;color:#f2f3f4;font:16px/1.6 system-ui,sans-serif;padding:28px}
  h1{font-size:26px} h2{font-size:19px;margin:34px 0 10px} .dim{color:#9aa0a6}
  .stats{display:flex;gap:26px;flex-wrap:wrap;margin:14px 0 6px}
  .stats b{font-size:26px;display:block} .stats span{font-size:13px;color:#9aa0a6}
  canvas{width:100%;height:560px;background:#101012;border:1px solid #232326;border-radius:12px;margin-top:14px;cursor:pointer}
  table{border-collapse:collapse;width:100%;font-size:14.5px}
  td,th{border-bottom:1px solid #232326;padding:7px 10px;text-align:left;vertical-align:top}
  .pg{color:#3bd65b;text-decoration:none} .pg:hover{text-decoration:underline}
  .warn{color:#ffb04d}.bad{color:#ff6b6b}
  #detail{background:#141416;border:1px solid #232326;border-radius:12px;padding:18px;margin-top:14px;min-height:80px}
  .anchor{color:#cfd3d7;font-style:italic}
  .note{font-size:14px;color:#9aa0a6;max-width:900px}
</style></head><body>
<main>
<h1>Internal Link Map</h1>
<p class="note">Regenerated on every deploy from the built HTML. <b>Body links</b> are links inside a page's
main content — editorial choices. Nav and footer links are counted separately as <b>chrome</b>: a page only
reachable through menus is an orphan here even though it's "in the nav". This report describes; the linking
decisions stay yours.</p>
<div class="stats">
  <div><b>${d.pages.length}</b><span>pages</span></div>
  <div><b>${d.pages.reduce((n, p) => n + p.out.length, 0)}</b><span>body links</span></div>
  <div><b class="${d.orphans.length ? 'warn' : ''}">${d.orphans.length}</b><span>orphans (no incoming body link)</span></div>
  <div><b>${d.deadEnds.length}</b><span>dead-ends (no outgoing body link)</span></div>
  <div><b class="${d.broken.length ? 'bad' : ''}">${d.broken.length}</b><span>links to non-pages</span></div>
</div>
<canvas id="c" width="1600" height="1120"></canvas>
<p class="note">Node size = incoming body links · green = homepage · orange = orphan · click a node for its detail.</p>
<div id="detail"><span class="dim">Click a node or a page URL anywhere on this report.</span></div>

<h2>Orphan pages — no page links to these in body copy</h2>
${d.orphans.length ? `<table>${d.orphans.map(u => row([pageLink(u), `<span class="dim">chrome-linked from ${d.pages.find(p => p.url === u).chromeIn} page(s)</span>`])).join('')}</table>` : '<p class="dim">None. Every page has at least one incoming body link.</p>'}

<h2>Dead-end pages — these link out to nothing</h2>
${d.deadEnds.length ? `<table>${d.deadEnds.map(u => row([pageLink(u)])).join('')}</table>` : '<p class="dim">None.</p>'}

<h2>Body links pointing at something that isn't a page</h2>
${d.broken.length ? `<table><tr><th>On page</th><th>Points at</th><th>Anchor</th></tr>${d.broken.map(b => row([pageLink(b.from), `<span class="bad">${b.to}</span>`, `<span class="anchor">${esc(b.anchor)}</span>`])).join('')}</table><p class="note">A target here is either a typo or a redirect — link straight to the destination instead.</p>` : '<p class="dim">None.</p>'}

<h2>Candidates — same section, not linked either way (your call, not the tool's)</h2>
${d.candidates.length ? `<table>${d.candidates.slice(0, 60).map(([a, b]) => row([pageLink(a), pageLink(b)])).join('')}</table>` : '<p class="dim">Every same-section pair is already connected.</p>'}

<script>
const D=${JSON.stringify(d.pages)};const ORPH=new Set(${JSON.stringify(d.orphans)});
const cv=document.getElementById('c'),cx=cv.getContext('2d');
const N=D.map((p,i)=>({i,u:p.url,r:6+Math.min(14,p.in.length*2),o:ORPH.has(p.url),
  x:800+700*Math.cos(i/D.length*6.283),y:560+460*Math.sin(i/D.length*6.283),vx:0,vy:0}));
const byU=new Map(N.map(n=>[n.u,n]));
const E=[];D.forEach(p=>p.out.forEach(l=>{const t=byU.get(l.to);if(t)E.push([byU.get(p.url),t])}));
for(let k=0;k<260;k++){ // simple force layout, run once
  for(const a of N){let fx=(800-a.x)*.002,fy=(560-a.y)*.002;
    for(const b of N){if(a===b)continue;let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+40;
      const f=5200/d2;fx+=dx*f/Math.sqrt(d2);fy+=dy*f/Math.sqrt(d2);}
    a.vx=(a.vx+fx)*.6;a.vy=(a.vy+fy)*.6;}
  for(const[a,b]of E){const dx=b.x-a.x,dy=b.y-a.y,dl=Math.sqrt(dx*dx+dy*dy)||1,f=(dl-190)*.004;
    a.vx+=dx/dl*f*dl*.02;a.vy+=dy/dl*f*dl*.02;b.vx-=dx/dl*f*dl*.02;b.vy-=dy/dl*f*dl*.02;}
  for(const a of N){a.x+=a.vx;a.y+=a.vy;}}
let sel=null;
function draw(){cx.clearRect(0,0,1600,1120);
  cx.strokeStyle='rgba(120,130,140,.28)';cx.lineWidth=1;
  for(const[a,b]of E){cx.beginPath();cx.moveTo(a.x,a.y);cx.lineTo(b.x,b.y);cx.stroke();}
  for(const n of N){cx.beginPath();cx.arc(n.x,n.y,n.r,0,7);
    cx.fillStyle=n===sel?'#fff':n.u==='/'?'#2eb84a':n.o?'#ffb04d':'#4d7ea8';cx.fill();}
  cx.fillStyle='#e7eaec';cx.font='13px system-ui';
  for(const n of N)if(n===sel||n.r>10||n.o)cx.fillText(n.u,n.x+n.r+4,n.y+4);}
draw();
function detail(u){const p=D.find(p=>p.url===u);if(!p)return;sel=byU.get(u);draw();
  const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;');
  document.getElementById('detail').innerHTML='<b>'+u+'</b> <span class="dim">— '+esc(p.title)+'</span>'+
   '<br><br><b>Linked FROM ('+p.in.length+' body / '+p.chromeIn+' chrome):</b><br>'+
   (p.in.map(l=>l.from+' <span class="anchor">“'+esc(l.anchor)+'”</span>').join('<br>')||'<span class="warn">no body links point here</span>')+
   '<br><br><b>Links TO ('+p.out.length+'):</b><br>'+
   (p.out.map(l=>l.to+' <span class="anchor">“'+esc(l.anchor)+'”</span>').join('<br>')||'<span class="dim">none</span>');}
cv.addEventListener('click',e=>{const r=cv.getBoundingClientRect(),
  x=(e.clientX-r.left)*1600/r.width,y=(e.clientY-r.top)*1120/r.height;
  let best=null,bd=1e9;for(const n of N){const d=(n.x-x)**2+(n.y-y)**2;if(d<bd){bd=d;best=n;}}
  if(best&&bd<900)detail(best.u);});
document.addEventListener('click',e=>{const a=e.target.closest('.pg');if(a){detail(a.dataset.u);}});
</script>
</main>
</body></html>`;
}
