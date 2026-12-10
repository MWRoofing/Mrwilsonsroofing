// ============================================================
// Responsive image helper. The Fetch images workflow writes <name>.webp at a
// folder's first width and <name>-<w>.webp for the others, but never a
// rendition wider than the original (tools/optimize-images.mjs). So a photo
// whose original was 1000px wide has only <name>.webp. These helpers look at
// public/ at build time and reference only files that exist, so a narrow
// original can never produce a broken srcset or a 404 in the LINKS gate.
// ============================================================
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const PUBLIC = join(process.cwd(), 'public');
const exists = (p: string) => existsSync(join(PUBLIC, p));

export interface Responsive { src: string; srcset?: string; sizes?: string }

/**
 * `base` is the image path without extension. `defaultWidth` is the width the
 * folder's default file was written at (1920 for heroes, 1200 for projects);
 * `extra` lists the suffixed widths to look for.
 */
export function responsive(base: string, defaultWidth: number, extra: number[], sizes: string): Responsive {
  // Library uploads already include an extension and have no generated legacy widths.
  if (/\.(?:webp|png|jpe?g|avif|svg)$/i.test(base)) return { src: base };
  const main = `${base}.webp`;
  const found = extra.filter((w) => exists(`${base}-${w}.webp`)).sort((a, b) => a - b);
  if (!found.length) return { src: main };
  const smallest = `${base}-${found[0]}.webp`;
  const set = [...found.map((w) => `${base}-${w}.webp ${w}w`), `${main} ${defaultWidth}w`].join(', ');
  return { src: smallest, srcset: set, sizes };
}

/** Full-bleed hero: 1200 for phones, the 1920 default for everything else. */
export const hero = (base: string) => responsive(base, 1920, [1200], '100vw');
/** Card / gallery / split photo: 800 for phones, the 1200 default above. */
export const photo = (base: string, sizes: string) => responsive(base, 1200, [800], sizes);
