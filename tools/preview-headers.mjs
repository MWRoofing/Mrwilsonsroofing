/**
 * preview-headers.mjs (dashboard spec 8, playbook 11) — the response headers of a preview build.
 *
 * Cloudflare Pages builds every pushed branch and names it in CF_PAGES_BRANCH. The production
 * branch keeps `X-Frame-Options: SAMEORIGIN`, so no other site can frame a live page. A preview
 * build of any other branch is what the TradeUp OS dashboard shows beside the chat, so its `/*`
 * block changes in exactly two ways: the X-Frame-Options line becomes a Content-Security-Policy
 * whose frame-ancestors lists the site itself and the dashboard origins, and `X-Robots-Tag: noindex`
 * keeps the public pages.dev address out of search. The stamp the dashboard probes to learn which
 * commit a preview serves (`/_tradeup/build.json`, written by the postbuild script) is never cached.
 * Nothing else moves: every other block, comment and blank line stays where it was, and a
 * production build is byte-identical to the file under public/.
 *
 *   import { previewHeaders } from './preview-headers.mjs';
 *   previewHeaders(text, branch, productionBranch = 'main')   the rewritten _headers text
 *   isPreviewBranch(branch, productionBranch = 'main')          true for a branch that is not production
 *
 *   node tools/preview-headers.mjs --self-test     exercises the function and, when public/_headers
 *                                                  exists, the repository's own file; exit 1 on any failure
 */
import { readFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const DASHBOARD_ORIGINS = ['https://os.tradeupmarketing.com', 'https://os-staging.tradeupmarketing.com'];
export const STAMP_PATH = '/_tradeup/build.json';

const FRAME_OPTIONS = /^(\s+)x-frame-options\s*:/i;
const CSP = /^(\s+)content-security-policy\s*:\s*(.*?)\s*$/i;
const ROBOTS = /^(\s+)x-robots-tag\s*:\s*(.*?)\s*$/i;
const FRAME_ANCESTORS = /(^|;)\s*frame-ancestors(?:\s+[^;]*)?/i;

export function isPreviewBranch(branch, productionBranch = 'main') {
  return typeof branch === 'string' && branch.trim() !== '' && branch !== productionBranch;
}

export function frameAncestors(origins = DASHBOARD_ORIGINS) {
  return `frame-ancestors 'self' ${origins.join(' ')}`;
}

/** Splits a _headers text into blocks: a rule line (no leading whitespace) followed by its indented header lines. */
function parseBlocks(lines) {
  const blocks = [];
  let open = null;
  lines.forEach((line, i) => {
    const bare = line.replace(/\r$/, '');
    if (bare.trim() === '' || bare.trimStart().startsWith('#')) return;
    if (!/^\s/.test(bare)) { open = { rule: bare.trim(), start: i, headers: [] }; blocks.push(open); return; }
    if (open) open.headers.push(i);
  });
  return blocks;
}

export function previewHeaders(text, branch, productionBranch = 'main', origins = DASHBOARD_ORIGINS) {
  if (!isPreviewBranch(branch, productionBranch)) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = text.endsWith('\n') || text.trim() === '';
  const lines = text.trim() === '' ? [] : text.split(/\r?\n/);
  if (trailingNewline && lines.length) lines.pop();
  const blocks = parseBlocks(lines);
  const policy = frameAncestors(origins);
  const site = blocks.find((b) => b.rule === '/*');

  if (site) {
    const indent = site.headers.length ? (/^\s+/.exec(lines[site.headers[0]]) || ['  '])[0] : '  ';
    const frame = site.headers.filter((i) => FRAME_OPTIONS.test(lines[i]));
    const csp = site.headers.find((i) => CSP.test(lines[i]));
    const robots = site.headers.filter((i) => ROBOTS.test(lines[i]));
    const insertAt = frame.length ? frame[0] : (site.headers.length ? site.headers[site.headers.length - 1] + 1 : site.start + 1);
    const additions = [];
    if (csp !== undefined) {
      const [, cspIndent, value] = CSP.exec(lines[csp]);
      const next = FRAME_ANCESTORS.test(value) ? value.replace(FRAME_ANCESTORS, (m, lead) => `${lead}${lead ? ' ' : ''}${policy}`) : `${value.replace(/;\s*$/, '')}; ${policy}`;
      lines[csp] = `${cspIndent}Content-Security-Policy: ${next}`;
    } else additions.push(`${indent}Content-Security-Policy: ${policy}`);
    if (!robots.some((i) => /\bnoindex\b/i.test(ROBOTS.exec(lines[i])[2]))) additions.push(`${indent}X-Robots-Tag: noindex`);
    // The X-Frame-Options lines go (SAMEORIGIN or DENY: either refuses the dashboard's frame); the new lines take the first one's place.
    const removed = new Set(frame);
    const out = [];
    lines.forEach((line, i) => {
      if (i === insertAt) out.push(...additions);
      if (!removed.has(i)) out.push(line);
    });
    if (insertAt >= lines.length) out.push(...additions);
    lines.length = 0; lines.push(...out);
  } else {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push('/*', `  Content-Security-Policy: ${policy}`, '  X-Robots-Tag: noindex');
  }

  // The stamp must answer with the commit the deployment really serves, never a cached copy.
  if (!parseBlocks(lines).some((b) => b.rule === `${STAMP_PATH}` || b.rule === '/_tradeup/*')) {
    if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
    lines.push(STAMP_PATH, '  Cache-Control: no-store');
  }
  return lines.join(eol) + (trailingNewline ? eol : '');
}

/* ------------------------------------------------------------- self-test */

const OTHER_BLOCKS = [
  '/tradeup-os/*',
  '  Cache-Control: public, max-age=31536000, immutable',
  '/images/*',
  '  Cache-Control: public, max-age=2592000',
  '',
].join('\n');
const SAMPLE = OTHER_BLOCKS + [
  '/*',
  '  X-Content-Type-Options: nosniff',
  '  X-Frame-Options: SAMEORIGIN',
  '  Referrer-Policy: strict-origin-when-cross-origin',
  '  Permissions-Policy: camera=(), microphone=(), geolocation=()',
  '',
].join('\n');

function siteBlock(text) {
  const lines = text.split(/\r?\n/);
  const b = parseBlocks(lines).find((x) => x.rule === '/*');
  return b ? b.headers.map((i) => lines[i].trim()) : [];
}

export function selfTest(headersFile = 'public/_headers') {
  const failures = [];
  const check = (name, ok) => { if (!ok) failures.push(name); };
  const expectFrameAncestorsLine = `Content-Security-Policy: ${frameAncestors()}`;

  check('production branch: unchanged', previewHeaders(SAMPLE, 'main') === SAMPLE);
  check('unset branch: unchanged', previewHeaders(SAMPLE, '') === SAMPLE && previewHeaders(SAMPLE, undefined) === SAMPLE);
  check('another production branch name: unchanged', previewHeaders(SAMPLE, 'production', 'production') === SAMPLE);

  const preview = previewHeaders(SAMPLE, 'dash-abc');
  const block = siteBlock(preview);
  check('preview: no X-Frame-Options line', !/x-frame-options/i.test(preview));
  check('preview: one frame-ancestors line in the /* block', block.filter((l) => l === expectFrameAncestorsLine).length === 1 && (preview.match(/frame-ancestors/g) || []).length === 1);
  check('preview: frame-ancestors lists the site and every dashboard origin', DASHBOARD_ORIGINS.every((o) => preview.includes(o)) && preview.includes("frame-ancestors 'self'"));
  check('preview: X-Robots-Tag noindex in the /* block', block.includes('X-Robots-Tag: noindex'));
  check('preview: the policy takes the place of X-Frame-Options', block[1] === expectFrameAncestorsLine && block[0] === 'X-Content-Type-Options: nosniff' && block[block.length - 1] === 'Permissions-Policy: camera=(), microphone=(), geolocation=()');
  check('preview: other blocks untouched', preview.startsWith(OTHER_BLOCKS));
  check('preview: the stamp is never cached', preview.includes(`${STAMP_PATH}\n  Cache-Control: no-store`));
  check('preview: applying twice changes nothing more', previewHeaders(preview, 'dash-abc') === preview);
  check('preview: main is a preview when production is another branch', !/x-frame-options/i.test(previewHeaders(SAMPLE, 'main', 'production')));

  const noFrame = SAMPLE.replace('  X-Frame-Options: SAMEORIGIN\n', '');
  check('a /* block without X-Frame-Options still gains the policy and noindex', siteBlock(previewHeaders(noFrame, 'dash-abc')).includes(expectFrameAncestorsLine) && siteBlock(previewHeaders(noFrame, 'dash-abc')).includes('X-Robots-Tag: noindex'));

  const withCsp = SAMPLE.replace('  X-Frame-Options: SAMEORIGIN', "  Content-Security-Policy: default-src 'self'; frame-ancestors 'none'");
  const cspOut = siteBlock(previewHeaders(withCsp, 'dash-abc'));
  check('an existing frame-ancestors directive is replaced, the rest of the policy kept', cspOut.includes(`Content-Security-Policy: default-src 'self'; ${frameAncestors()}`) && cspOut.filter((l) => /content-security-policy/i.test(l)).length === 1);

  const cspNoFrame = SAMPLE.replace('  X-Frame-Options: SAMEORIGIN', "  Content-Security-Policy: default-src 'self'");
  check('an existing policy without frame-ancestors gains the directive', siteBlock(previewHeaders(cspNoFrame, 'dash-abc')).includes(`Content-Security-Policy: default-src 'self'; ${frameAncestors()}`));

  const deny = SAMPLE.replace('SAMEORIGIN', 'DENY');
  check('X-Frame-Options DENY is replaced too', !/x-frame-options/i.test(previewHeaders(deny, 'dash-abc')));

  const robotsAlready = SAMPLE.replace('  X-Frame-Options: SAMEORIGIN', '  X-Frame-Options: SAMEORIGIN\n  X-Robots-Tag: noindex, nofollow');
  check('an X-Robots-Tag that already says noindex is kept once', siteBlock(previewHeaders(robotsAlready, 'dash-abc')).filter((l) => /x-robots-tag/i.test(l)).length === 1);

  const noSiteOut = previewHeaders(OTHER_BLOCKS, 'dash-abc');
  check('a file without a /* block gains one, after the blocks it has', noSiteOut.startsWith(OTHER_BLOCKS) && siteBlock(noSiteOut).includes(expectFrameAncestorsLine) && siteBlock(noSiteOut).includes('X-Robots-Tag: noindex'));
  check('an empty file becomes the two preview blocks', siteBlock(previewHeaders('', 'dash-abc')).includes('X-Robots-Tag: noindex') && !previewHeaders('', 'dash-abc').startsWith('\n'));

  const crlf = SAMPLE.replace(/\n/g, '\r\n');
  const crlfOut = previewHeaders(crlf, 'dash-abc');
  check('CRLF endings are kept', crlfOut.includes('\r\n') && !/[^\r]\n/.test(crlfOut) && !/x-frame-options/i.test(crlfOut));

  if (existsSync(headersFile)) {
    const own = readFileSync(headersFile, 'utf8');
    check(`${headersFile}: production build unchanged`, previewHeaders(own, 'main') === own);
    const ownPreview = previewHeaders(own, 'dash-abc');
    check(`${headersFile}: preview build has no X-Frame-Options`, !/x-frame-options/i.test(ownPreview));
    check(`${headersFile}: preview build has one frame-ancestors line`, (ownPreview.match(/frame-ancestors/g) || []).length === 1);
    check(`${headersFile}: preview build is noindex`, siteBlock(ownPreview).includes('X-Robots-Tag: noindex'));
  }
  return { failures, checkedFile: existsSync(headersFile) ? headersFile : null };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const args = process.argv.slice(2);
  if (!args.includes('--self-test')) {
    console.error('usage: node tools/preview-headers.mjs --self-test');
    process.exit(2);
  }
  const { failures, checkedFile } = selfTest();
  if (failures.length) {
    console.error(`preview-headers: ${failures.length} check(s) failed`);
    for (const f of failures) console.error(`  ✗ ${f}`);
    process.exit(1);
  }
  console.log(`preview-headers: self-test passed${checkedFile ? ` (${checkedFile} rewrites as expected for a preview build)` : ''}`);
}
