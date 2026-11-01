// Puts already sanitised document HTML (shared/document-html.mjs) on screen as nodes. The HTML is parsed in an inert
// document, so nothing in it runs or loads while it is read, and is then checked once more against the same allowlist:
// an element not listed goes with its contents, an attribute not listed goes, and anything that is not an element or
// text (comments, instructions) goes. The sanitiser has nothing left to add here, which is the point: this is the second
// layer, and the page's content policy is the third.
//
// The walk is iterative and bounded: at most NODE_BUDGET nodes and MAX_DEPTH levels are kept, so a document with
// hundreds of thousands of paragraphs or a very deep nesting cannot stall or overflow the window. What is past the budget
// is dropped and the caller is told (`cut`), so it can say the rest is not shown. Nodes reach the slot through a
// DocumentFragment, never as spread arguments, which V8 limits.
import { ALLOWED_ATTRIBUTES, ALLOWED_TAGS } from '../../shared/document-html.mjs';

export const NODE_BUDGET = 60_000;
export const MAX_DEPTH = 100;
const TAGS = new Set<string>(ALLOWED_TAGS.map(tag => tag.toUpperCase()));
const ATTRIBUTES: Record<string, readonly string[] | undefined> = ALLOWED_ATTRIBUTES;

/** Checks `root`'s subtree in place, in document order, so that what fits the budget is the start of the document; true if something was dropped for the budget. */
function check(root: Node, budget: number): boolean {
  let used = 0, cut = false;
  const stack: Array<{ next: ChildNode | null; depth: number }> = [{ next: root.firstChild, depth: 1 }];
  while (stack.length) {
    const frame = stack[stack.length - 1]!, child = frame.next;
    if (!child) { stack.pop(); continue; }
    frame.next = child.nextSibling;
    const element = child.nodeType === Node.ELEMENT_NODE ? child as Element : null;
    if (child.nodeType !== Node.TEXT_NODE && !(element && TAGS.has(element.tagName))) { child.remove(); continue; }
    if (used >= budget || (element && frame.depth >= MAX_DEPTH)) { child.remove(); cut = true; continue; }
    used++;
    if (element) {
      const allowed = ATTRIBUTES[element.tagName.toLowerCase()] ?? [];
      for (const attribute of Array.from(element.attributes)) if (!allowed.includes(attribute.name)) element.removeAttribute(attribute.name);
      stack.push({ next: element.firstChild, depth: frame.depth + 1 });
    }
  }
  return cut;
}

/** Replaces the contents of `slot` with the document and says whether part of it was left out for size. Links carry no address, so none can navigate. */
export function showDocumentHtml(slot: HTMLElement, html: string, budget = NODE_BUDGET): { cut: boolean } {
  const parsed = new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, 'text/html');
  const cut = check(parsed.body, budget);
  const fragment = document.createDocumentFragment();
  while (parsed.body.firstChild) fragment.appendChild(parsed.body.firstChild);
  slot.replaceChildren(fragment);
  return { cut };
}
