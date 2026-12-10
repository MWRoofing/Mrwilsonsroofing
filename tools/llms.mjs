// ============================================================
// /llms.txt — the AI-crawler index (playbook §6a).
//
// An emerging convention: a short markdown index of the site's key pages
// with one-line descriptions, so answer engines can orient without crawling
// blind. Generated FROM THE BUILT PAGES on every build — the playbook's
// requirement, because a hand-written llms.txt drifts the first time a page
// is added or a description changes. Title and description come from each
// page's own <title> and meta description, so this file can never disagree
// with the site.
//
// Excluded: noindex pages (thank-you), and the link-map report. Ordered:
// homepage first, then top-level pages, then deeper ones, alphabetical
// within each group.
// ============================================================
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.name === 'index.html') yield p;
  }
}
// Titles arrive HTML-encoded ("Video &amp; Digital…"); llms.txt is markdown,
// so decode the entities a title can plausibly carry.
const decode = (t) => t.replace(/&amp;/g, '&').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const grab = (html, re) => decode(html.match(re)?.[1]?.trim() ?? '');

export default function llms({ name = 'TradeUp Marketing', origin = 'https://tradeupmarketing.com' } = {}) {
  return {
    name: 'tradeup-os-llms',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const root = fileURLToPath(dir);
        const rows = [];
        for await (const file of walk(root)) {
          const rel = relative(root, dirname(file)).split('\\').join('/');
          const url = rel === '' ? '/' : `/${rel}/`;
          if (url.startsWith('/link-map')) continue;
          const html = await readFile(file, 'utf8');
          if (/name="robots"[^>]*noindex/i.test(html)) continue;
          rows.push({
            url,
            depth: url.split('/').filter(Boolean).length,
            title: grab(html, /<title[^>]*>([\s\S]*?)<\/title>/i).replace(/\s*\|\s*TradeUp Marketing\s*$/i, ''),
            desc: grab(html, /<meta\s+name="description"\s+content="([^"]*)"/i),
          });
        }
        rows.sort((a, b) => a.depth - b.depth || a.url.localeCompare(b.url));
        const home = rows.find(r => r.url === '/');
        const lines = [
          `# ${name}`,
          '',
          home?.desc ? `> ${home.desc}` : '',
          '',
          '## Pages',
          '',
          ...rows.map(r => `- [${r.title || r.url}](${origin}${r.url})${r.desc ? `: ${r.desc}` : ''}`),
          '',
        ];
        await writeFile(join(root, 'llms.txt'), lines.filter((l, i) => l !== '' || lines[i - 1] !== '').join('\n'));
        logger.info(`llms.txt: ${rows.length} pages indexed`);
      },
    },
  };
}
