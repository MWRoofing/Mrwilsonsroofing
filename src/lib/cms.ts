// ============================================================
// Helpers that let page copy live in plain-text data files
// instead of markup, so CloudCannon can edit it safely.
//
// THE ASTERISK CONVENTION
// Editors type one field, not HTML:
//     "Video *Production*"  ->  Video <span>Production</span>
// The span is what turns a word green. Everything outside the
// asterisks is escaped, so an editor can never inject markup
// into a page by pasting something odd into a text box.
// ============================================================

function esc(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** *word* -> <span>word</span> (the green accent) */
export function accent(s: string): string {
  return esc(s).replace(/\*([^*]+)\*/g, '<span>$1</span>');
}

/** *word* -> <em>word</em> (italic emphasis, used in the CTA band) */
export function emphasis(s: string): string {
  return esc(s).replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

/** [text](url) -> a link inside body copy. Only site paths ("/…") and
 *  http(s) URLs are turned into links; an outside site opens in a new tab,
 *  as the footer's outside links do. Everything else is escaped. */
export function links(s: string): string {
  return esc(s).replace(/\[([^\]]+)\]\((\/[^\s)"]*|https?:\/\/[^\s)"]+)\)/g, (_, text, href) =>
    href.startsWith('/') ? `<a href="${href}">${text}</a>` : `<a href="${href}" target="_blank" rel="noopener">${text}</a>`);
}

export const CMS_EDIT = import.meta.env.PUBLIC_CMS_EDIT === 'true';

/**
 * Spread onto any element to make its text clickable in CloudCannon:
 *     <p {...ed('hero.intro', 'text')}>{page.hero.intro}</p>
 *
 * `prop` is the path inside the page's JSON file.
 * `type` is how much formatting the editor is allowed:
 *   'span'  plain text, no formatting  (headlines, labels, list items)
 *   'text'  paragraph-level formatting (body copy)
 *   'block' full rich text             (long-form article content)
 */
export function ed(prop: string, type: 'span' | 'text' | 'block' = 'span') {
  return CMS_EDIT ? { 'data-editable': 'text', 'data-prop': prop, 'data-type': type } : {};
}
