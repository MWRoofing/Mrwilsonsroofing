// ============================================================
// TRADEUP OS WHITE-LABEL — scrubs the generator's name from the built site.
//
// Astro scopes component styles by stamping elements with a generated
// attribute (data-astro-cid-xxxxxxxx) and rewriting the CSS selectors to
// match. The attribute NAME is not functional — it only has to be identical
// in the HTML and the CSS — so it can be renamed to anything, and we rename
// it to data-tradeup-os-xxxxxxxx. A competitor viewing source sees the
// platform's own name, not the tool underneath.
//
// This runs as an Astro integration on the astro:build:done hook, so it is
// part of `npm run build` itself — it runs identically on Cloudflare Pages,
// in the build-check workflow, and locally. There is nothing to remember.
//
// It also acts as a tripwire: after scrubbing, it re-scans every built file
// for any remaining "astro" string and warns loudly in the build log. If a
// future Astro feature (view transitions, islands, the generator meta tag)
// starts leaking the name in output, the next build says so instead of a
// competitor noticing first.
//
// SCOPE IS DELIBERATELY TIGHT. Only the literal token `data-astro-cid-` is
// rewritten. Renaming other data-astro-* attributes (e.g. view-transition
// attributes, if ever adopted) would break them, because Astro's own runtime
// JavaScript queries those at runtime — the scoping attribute is the one
// nothing ever queries.
// ============================================================
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FROM = /data-astro-cid-/g;
const TO = 'data-tradeup-os-';
const EXT = new Set(['.html', '.css', '.js', '.mjs', '.xml', '.txt', '.json', '.webmanifest']);

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (EXT.has(extname(entry.name))) yield p;
  }
}

export default function whitelabel() {
  return {
    name: 'tradeup-os-whitelabel',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const root = fileURLToPath(dir);
        let files = 0, swaps = 0;
        const leaks = [];
        for await (const file of walk(root)) {
          const before = await readFile(file, 'utf8');
          const matches = before.match(FROM);
          const after = matches ? before.replace(FROM, TO) : before;
          if (matches) {
            await writeFile(file, after);
            files++; swaps += matches.length;
          }
          // Tripwire: anything still saying "astro" in shipped output.
          if (/astro/i.test(after)) {
            const hit = after.match(/.{0,40}astro.{0,40}/i)?.[0].trim();
            leaks.push(`${file.replace(root, '')} → …${hit}…`);
          }
        }
        logger.info(`white-label: ${swaps} scope attributes renamed across ${files} files`);
        if (leaks.length) {
          logger.warn(`white-label: "astro" still present in ${leaks.length} file(s) — review these:`);
          for (const l of leaks.slice(0, 20)) logger.warn('  ' + l);
        }
      },
    },
  };
}
