// The one sanitiser for every HTML MultiWell shows as a document: HTML files, and the HTML macOS textutil makes of Word,
// RTF and ODT files. Input is untrusted. Output is a small allowlisted subset and plain text read from that subset.
//
// Kept: headings, paragraphs, line breaks, rules, lists, tables, quotes, preformatted text, code and emphasis.
// Removed, with what is inside them: scripts, styles, titles, frames, objects, embeds, SVG, MathML, templates, forms'
// controls and anything else not listed. Removed from what stays: every attribute except table cell spans. So nothing
// loads (no src, href, srcset, poster, data, style, class, id), nothing runs (no event handler, no javascript: URL), a
// meta refresh or base never survives (they are not listed) and a link keeps its words but no address, so it cannot
// navigate. An image is replaced by its alt text, which may be empty; its address is never kept.
//
// This is one layer. The page's content policy stays unchanged and the window re-checks the result against ALLOWED_TAGS
// when it builds nodes (web/src/document-html-view.ts); neither is a reason to loosen this one.
import sanitizeHtml from 'sanitize-html';
import { Parser } from 'htmlparser2';

export const ALLOWED_TAGS = Object.freeze([
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'div', 'span', 'blockquote', 'pre', 'code',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'ins', 'sub', 'sup', 'small', 'mark', 'cite', 'q', 'abbr', 'kbd', 'samp', 'var',
]);
export const ALLOWED_ATTRIBUTES = Object.freeze({ td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] });
// Tags whose own text is dropped as well as the tag (sanitize-html otherwise keeps the text of a removed tag).
const DROP_WITH_TEXT = ['script', 'style', 'textarea', 'option', 'noscript', 'title', 'template', 'iframe', 'frameset', 'frame', 'object', 'embed', 'applet', 'svg', 'math', 'select', 'button', 'audio', 'video', 'canvas', 'noembed', 'noframes', 'xmp'];
// Link text stays; its address does not. An image stays only as its alt text.
const transformTags = {
  a: () => ({ tagName: 'span', attribs: {} }),
  img: (_tag, attribs) => ({ tagName: 'span', attribs: {}, text: typeof attribs.alt === 'string' && attribs.alt.trim() ? ` ${attribs.alt.trim()} ` : '' }),
};
const OPTIONS = Object.freeze({
  allowedTags: [...ALLOWED_TAGS], allowedAttributes: ALLOWED_ATTRIBUTES, allowedSchemes: [], allowedSchemesAppliedToAttributes: [],
  allowProtocolRelative: false, nonTextTags: DROP_WITH_TEXT, transformTags, disallowedTagsMode: 'discard', parseStyleAttributes: false,
  allowedClasses: {}, allowVulnerableTags: false,
});

const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'tr', 'hr']);

/** The words of already sanitised HTML, with a line break after each block and a tab between table cells. */
export function htmlToText(safeHtml) {
  const out = [];
  let pre = 0;
  const parser = new Parser({
    onopentag(name) { if (name === 'pre') pre++; if (name === 'li') out.push('- '); },
    ontext(text) { out.push(pre ? text : text.replace(/\s+/g, ' ')); },
    onclosetag(name) {
      if (name === 'pre') pre--;
      if (name === 'br' || BLOCKS.has(name)) out.push('\n');
      else if (name === 'td' || name === 'th') out.push('\t');
    },
  }, { decodeEntities: true });
  parser.write(safeHtml);
  parser.end();
  return out.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Sanitised HTML and its text. Never throws on malformed input; empty input gives empty output. */
export function sanitiseDocument(html) {
  const safe = sanitizeHtml(typeof html === 'string' ? html : '', OPTIONS);
  return { html: safe, text: htmlToText(safe) };
}
