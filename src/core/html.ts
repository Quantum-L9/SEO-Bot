/* L9_META
 * layer: core
 * role: html_escaping
 * status: active
 */

/**
 * HTML-escape any interpolated value. DB/LLM-derived strings (client names,
 * keywords, action descriptions, LLM rationales/options) must never be placed
 * into the operator dashboard markup unescaped — a client registered with a
 * `<script>`/`<img onerror>` name would otherwise inject into the operator's
 * session. Numbers/enums pass through harmlessly.
 */
export function escapeHtml(value: unknown): string {
  let str: string;
  if (value == null) str = "";
  else if (typeof value === "object") str = JSON.stringify(value);
  else if (typeof value === "string") str = value;
  // Symbol and function are the two `unknown` cases a bare String() handles
  // badly: it throws on the first and emits an entire function body into the
  // page for the second (typescript:S6551).
  else if (typeof value === "symbol") str = value.description ?? "";
  else if (typeof value === "function") str = "";
  else str = String(value);
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
