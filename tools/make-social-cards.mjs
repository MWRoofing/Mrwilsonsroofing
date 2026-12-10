// ============================================================
// make-social-cards.mjs — one 1200x630 share card per page (playbook §18: the share preview
// shows the right image PER PAGE, not the same one everywhere).
//
//   node tools/make-social-cards.mjs [--force]
//
// Each card in tools/social-cards.json is a real project photo cover-cropped to 1200x630 and
// nothing else: no scrim, no logo, no text, so the preview shows the work itself ("trim": true on a
// card first removes a uniform border baked into the photo, such as letterbox bars). Written as
// JPEG (what link previewers are served; listed in tools/media-exceptions.txt) with no metadata,
// stepping the quality down until the file is under the media cap. A card whose photo has not
// been fetched yet is skipped, never faked. Cards that already exist are left alone unless
// --force is passed.
// ============================================================
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

let sharp;
try { sharp = (await import('sharp')).default; } catch {
  console.error('make-social-cards: sharp is not installed. Run `npm i --no-save sharp@0.33.5` first.');
  process.exit(1);
}
const FORCE = process.argv.includes('--force');
const spec = JSON.parse(readFileSync('tools/social-cards.json', 'utf8'));
const W = 1200, H = 630;

const CAP = 307200; // tools/media-policy.json maxBytes

let made = 0, skipped = 0;
for (const card of spec.cards) {
  if (!existsSync(card.photo)) { console.log(`skip ${card.out}: ${card.photo} not fetched yet`); skipped++; continue; }
  if (existsSync(card.out) && !FORCE) { skipped++; continue; }
  mkdirSync(dirname(card.out), { recursive: true });
  // "trim": true removes a uniform border baked into the photo (a video still's black letterbox bars) before the crop.
  let base = sharp(card.photo).rotate();
  if (card.trim) base = base.trim({ threshold: 30 });
  base = base.resize(W, H, { fit: 'cover', position: card.position || 'attention' });
  let buf = null;
  for (const quality of [84, 80, 76, 72, 68, 64]) {
    buf = await base.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
    if (buf.length <= CAP) break;
  }
  if (buf.length > CAP) { console.error(`make-social-cards: ${card.out} is ${Math.round(buf.length / 1024)} KB even at the lowest quality; pick a simpler photo`); process.exit(1); }
  writeFileSync(card.out, buf);
  made++;
  console.log(`wrote ${card.out}  ${Math.round(buf.length / 1024)} KB`);
}
console.log(`make-social-cards: ${made} card(s) written, ${skipped} skipped`);
