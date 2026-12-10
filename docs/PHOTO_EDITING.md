# Photo editing

The dashboard can place a reviewed image and its description in 21 existing standard records through `/hero/image` and `/hero/imageAlt`. Page records without this real source/alt pair are excluded from the destination picker. The website's existing review and publication process applies.

Readonly URL metadata records the exact existing Astro route for each page, including nested service and location URLs, so the dashboard finds the data at the actual preview URL. An explicit hero slot selects the rendered hero pair instead of the separate social share card. Existing extensionless photograph bases retain their current responsive renditions. An uploaded path that includes an image extension is used verbatim, so a .webp upload cannot become .webp.webp. The social card and unrelated page photos retain their current behavior.

## Verification

- Production build, data validation, content-lock verification, full media scan, repository hygiene, preview-header self-test and output scan.
- Actual dashboard schema parsing and image/alt operations accepted for every listed existing destination.
- Temporary replacements verified the real rendered image and safely escaped descriptions containing quotes, an ampersand and literal markup. Unrelated text, links, photos and layout markup were compared and retained. Temporary photo and content edits were restored.
- Initial rendered HTML was compared with the unchanged production baseline. Existing nondeterministic Turnstile IDs and sitemap build timestamps are normalized where applicable. Current photographs and page content remain unchanged in the initial build.
