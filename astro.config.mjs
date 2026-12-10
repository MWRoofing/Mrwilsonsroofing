import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import whitelabel from './tools/whitelabel.mjs';
import linkmap from './tools/linkmap.mjs';
import llms from './tools/llms.mjs';

// `site` is the single source of truth for absolute URLs: the canonical tag,
// the sitemap and the social preview images all build from it, so there is
// nothing to change by hand at launch (playbook §11).
export default defineConfig({
  site: 'https://mrwilsonsroofing.com',
  trailingSlash: 'always',
  build: {
    // One small stylesheet, inlined: nothing render-blocking to fetch before
    // first paint. The critical block in Base.astro still comes first in <head>.
    inlineStylesheets: 'always',
    // White label: no "_astro" folder in the output (playbook §10).
    assets: 'tradeup_os',
  },
  vite: {
    // No console output in shipped scripts (tools/clean-output.mjs).
    esbuild: { drop: ['console', 'debugger'] },
  },
  integrations: [
    // Renames the scope attributes to data-tradeup-os-* in the built output.
    whitelabel(),
    // /link-map-tradeupos7151/ — noindexed, unlinked record of every internal link.
    // House convention: the last four digits of the client's main number.
    linkmap({ slug: 'link-map-tradeupos7151' }),
    // /llms.txt — the AI-crawler index, generated from the built pages (§6a).
    llms({ name: "Mr. Wilson's Roofing", origin: 'https://mrwilsonsroofing.com' }),
    sitemap({
      // Never advertise a noindex page or a redirect: /thank-you/ exists for
      // the no-JS form path and /leave-review/ was noindex on the old site too.
      filter: (page) => !page.endsWith('/thank-you/') && !page.endsWith('/leave-review/'),
    }),
  ],
});
