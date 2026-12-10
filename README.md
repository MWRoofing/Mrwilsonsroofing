# TradeUp OS site: Mr. Wilson's Roofing

mrwilsonsroofing.com, rebuilt on TradeUp OS (Astro 5 · GitHub · Cloudflare Pages) from the
WordPress/Elementor site. Six public pages plus /thank-you/ and the 404, a sitemap, `llms.txt`, a
noindexed link map, and the build gates that keep every push honest.

The rules for working on this repo are the **TradeUp OS Build Playbook** (the `tradeup-os-build`
skill carries the same content). Section numbers below (§) refer to the playbook.

---

## Working on the site

```
npm ci                 install (once)
npm run dev            local preview at http://localhost:4321
npm run build          production build into dist/, exactly what Cloudflare runs
npm run audit          the build gates alone (titles, metas, links, JSON-LD, white-label, manifest parity)
npm run gates          dashboard guard + data validation + media check + repo hygiene
```

Every pull request runs **`.github/workflows/build-check.yml`**: the real build, then
`tools/build-gates.mjs` and the content lock (`tools/content-lock.mjs`). A red X on the commit
means don't deploy; the log names the page and the field.

## Where everything lives

```
src/
  data/client.json          the client data file (§5): NAP, hours, services, team, integration IDs.
                            NAP matches the Google Business Profile character for character.
  data/pages/<page>.json    every page's copy, titles and metas (carried verbatim from the old site)
  lib/schema.ts             JSON-LD builders generated from client.json (§7)
  layouts/Base.astro        page shell: SEO head, critical CSS, header, mobile menu, action bar, footer
  components/               ImageHero, PageHero, ServiceCard, BeforeAfter, Faq, ContactForm, ReviewForm,
                            CtaBand, Footer, ServicePage (the shell every /services/<slug>/ page uses)
  pages/                    one file = one URL (about.astro → /about/, services/roof-repair.astro →
                            /services/roof-repair/, service-areas/tate-ga.astro → /service-areas/tate-ga/)
  styles/global.css         the whole design system; brand tokens in :root
public/
  images/                   the media library (WebP at display size); images/og/ = 1200x630 share cards
  fonts/                    self-hosted Montserrat, normal and italic (variable woff2, SIL OFL)
  _headers / _redirects / robots.txt
tools/
  url-manifest.csv          the migration inventory (§9): every old URL and its disposition
  image-manifest.txt        URL → destination list for the Fetch images workflow (§14)
  image-sizes.json          display-size caps for tools/optimize-images.mjs
  social-cards.json         which photo makes each page's share card (tools/make-social-cards.mjs)
  build-gates.mjs · content-lock.mjs · clean-output.mjs · media-check.mjs · … (the gates)
```

## Images

Never hand-download images. Add a line to `tools/image-manifest.txt` and push: the **Fetch images**
workflow runs on any push to a working branch that changes the manifest (never on `main`), or start it
by hand from **Actions → Fetch images → Run workflow**. It downloads the originals, converts them to
WebP at display size (`tools/image-sizes.json`), composes the social cards, and commits only the
converted files. Note that GitHub only lists a dispatch-only workflow after a push to the default
branch has happened with Actions enabled; the push trigger is what makes the first run possible on a
brand-new repository.

## Deploy

Cloudflare Pages builds from this repo on every commit (framework preset **Astro**, build command
`npm run build`, output `dist`). Stage on a `dev` branch and use its branch preview URL, never the
project's main `pages.dev` URL, which is indexable (§11). Set `PUBLIC_OG_ORIGIN` on a preview
deployment only if share previews need to work from the preview host (see `Base.astro`).

Search Console sitemap: `https://mrwilsonsroofing.com/sitemap-index.xml` (what `robots.txt` points at).

## Per-client setup still needed before launch

All of these are dashboard values, filled in `src/data/client.json → integrations`:

- **Turnstile site key** (`turnstileSiteKey`): create the widget for mrwilsonsroofing.com once the
  domain is on Cloudflare, paste the secret in Forminit → Form Settings → CAPTCHA, the site key here.
  Until it is set the form posts without a challenge, so leave Forminit's CAPTCHA off until then.
- **Forminit redirect**: Form Settings → Redirect to `https://mrwilsonsroofing.com/thank-you/`;
  notification Reply-to `{{sender.email}}`; SMTP2GO sender `noreply@mrwilsonsroofing.com` (§16.2).
- **Google Tag Manager** container ID (`gtmId`): nothing loads until it is set.
- **Trustindex** widget IDs (`trustindexBadgeId`, `trustindexReviewsId`).
- **Termageddon** embeds: /privacy-policy/, /terms-of-service/ and /disclaimer/ exist with a hero and
  heading only. Paste each policy's embed as the child of `LegalPage` in that page file (the
  component's comment shows the shape); the policy band renders only once an embed is present.
- **Google Business Profile** URL and the direct review link (`gbpUrl`, `reviewUrl`): the review
  link powers the "Review us on Google" button on /leave-review/ and /thank-you/.
- **Owner photo, license number and founding year** for the About page (§6 minimum bar) and the
  `geo` coordinates from the GBP pin.

Built on TradeUp OS · Mr. Wilson's Roofing
