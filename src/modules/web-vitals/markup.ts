/* L9_META
 * layer: module
 * role: web_vitals
 * status: active
 */

/**
 * Reading HTML and XML that other people's servers sent.
 *
 * Everything parsed here is remote content, so nesting depth is the sender's
 * choice. These helpers stay on the parsers directly: cheerio pins releases that
 * take quadratic time or overflow the stack on deeply nested documents
 * (GHSA-wp8c-jm64-5g84, GHSA-42h4-gpjh-8xhf, GHSA-f3vc-4w2g-4762 and others).
 */

import { findAll, removeElement, textContent } from "domutils";
import { parseDocument } from "htmlparser2";
import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";

export type MarkupDocument = ReturnType<typeof parseDocument>;
export type MarkupElement = ReturnType<typeof findAll>[number];
export type MarkupNode = MarkupDocument["children"][number];

/** Parses HTML as a browser does, implied and misplaced tags included. */
export function parseHtml(html: string): MarkupDocument {
  return parse(html, { treeAdapter: adapter });
}

export function parseXml(xml: string): MarkupDocument {
  return parseDocument(xml, { xmlMode: true });
}

/** Every element below `root` with this tag name, in document order. */
export function byTag(root: MarkupDocument, ...names: string[]): MarkupElement[] {
  return findAll((el) => names.includes(el.name), root.children);
}

/** Every element below `root` that carries at least one of these attributes. */
export function byAttr(root: MarkupDocument, ...attrs: string[]): MarkupElement[] {
  return findAll((el) => attrs.some((name) => attr(el, name) !== undefined), root.children);
}

export function isElement(node: MarkupNode): node is MarkupElement {
  return "attribs" in node;
}

export function attr(el: MarkupElement, name: string): string | undefined {
  return Object.hasOwn(el.attribs, name) ? el.attribs[name] : undefined;
}

/** The text of a node and everything in it, script and style source included. */
export const text = textContent;

export const remove = removeElement;
