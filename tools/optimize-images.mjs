// ============================================================
// optimize-images.mjs — WebP at display size (playbook §14).
//
//   node tools/optimize-images.mjs            convert every raster original under public/images
//   node tools/optimize-images.mjs --dry-run  list what would be written
//
// Walks public/images for JPEG, PNG, AVIF, GIF and TIFF originals (the files the Fetch images
// workflow downloads from the manifest), writes <name>.webp at the first width of the matching
// rule in tools/image-sizes.json and <name>-<width>.webp for every further width, then deletes
// the original so nothing heavier than the display size is ever committed or served.
//
// Rules: longest matching path prefix wins; an image narrower than a target width is never
// upscaled; metadata (EXIF, XMP, ICC comments) is dropped, which tools/media-check.mjs requires;
// quality steps down until the file is under the policy cap (tools/media-policy.json maxBytes,
// default 300 KB). Transparent PNGs keep their alpha channel.
//
// Needs sharp (not a project dependency: the workflow installs it with
// `npm i --no-save sharp@0.33.5`, do the same locally).
// ============================================================
import { readdirSync, statSync, readFileSync, unlinkSync, existsSync } from 'node:fs';
import { join, extname, basename, dirname, sep } from 'node:path';

const ROOT = process.cwd();
const MEDIA = 'public/images';
const DRY = process.argv.includes('--dry-run');
const RASTER = new Set(['.jpg', '.jpeg', '.png', '.avif', '.gif', '.tif', '.tiff']);
const SKIP_DIRS = new Set(['og']);   // social cards are JPEG by design (tools/make-social-cards.mjs)

let sharp;
try { sharp = (await import('sharp')).default; } catch {
  console.error('optimize-images: sharp is not installed. Run `npm i --no-save sharp@0.33.5` first.');
  process.exit(1);
}

const sizes = JSON.parse(readFileSync(join(ROOT, 'tools/image-sizes.json'), 'utf8'));
const policy = existsSync(join(ROOT, 'tools/media-policy.json')) ? JSON.parse(readFileSync(join(ROOT, 'tools/media-policy.json'), 'utf8')) : {};
const CAP = policy.maxBytes || 307200;
const rel = (p) => p.split(sep).join('/');

function ruleFor(file) {
  const r = rel(file);
  return [...sizes.rules].filter((x) => r.startsWith(x.prefix)).sort((a, b) => b.prefix.length - a.prefix.length)[0]
    || { widths: [1200], quality: 74 };
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (!SKIP_DIRS.has(name)) walk(p, out); }
    else if (RASTER.has(extname(name).toLowerCase())) out.push(p);
  }
  return out;
}

async function encode(input, width, quality, alpha) {
  // Never upscale: a narrower original is written at its own width. Quality
  // steps down to 40 to get under the policy cap; if a very busy photo is
  // still over it, the width steps down 15% at a time (a smaller sharp file
  // beats a blurry one at the full width).
  let q = quality, w = width;
  for (;;) {
    const buf = await sharp(input, { failOn: 'none' })
      .rotate()                                  // bake EXIF orientation in, then strip EXIF
      .resize({ width: w, withoutEnlargement: true })
      .webp({ quality: q, effort: 5, alphaQuality: alpha ? 90 : 100, smartSubsample: true })
      .toBuffer();
    if (buf.length <= CAP) return { buf, q, w };
    if (q > 40) { q -= 8; continue; }
    if (w <= 640) return { buf, q, w };
    w = Math.round(w * 0.85); q = 62;
  }
}

const files = walk(join(ROOT, MEDIA));
if (!files.length) { console.log('optimize-images: no originals to convert'); process.exit(0); }
let written = 0, removed = 0;
for (const file of files) {
  const r = ruleFor(join(MEDIA, rel(file).split(`${MEDIA}/`)[1] || ''));
  const base = join(dirname(file), basename(file, extname(file)));
  const meta = await sharp(file, { failOn: 'none' }).metadata();
  const alpha = Boolean(r.alpha || meta.hasAlpha);
  const outs = r.widths.map((w, i) => ({ w, path: i === 0 ? `${base}.webp` : `${base}-${w}.webp` }));
  if (DRY) { console.log(`${rel(file)} (${meta.width}x${meta.height}) → ${outs.map((o) => rel(o.path)).join(', ')}`); continue; }
  for (const o of outs) {
    // A rendition that would only duplicate the default file (the original is
    // no wider than it) is skipped.
    if (o.w >= (meta.width || 0) && o.path !== outs[0].path) continue;
    const { buf, q, w } = await encode(file, o.w, r.quality, alpha);
    const { writeFileSync } = await import('node:fs');
    writeFileSync(o.path, buf);
    written++;
    console.log(`wrote ${rel(o.path).replace(`${ROOT}/`, '')}  ${Math.round(buf.length / 1024)} KB  (w≤${w}, q${q})`);
  }
  unlinkSync(file); removed++;
}
console.log(`optimize-images: ${written} WebP file(s) written, ${removed} original(s) removed`);
