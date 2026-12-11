/**
 * JsMask — one small JavaScript/TypeScript tokenizer for tools that must tell code from comments, strings and regex
 * literals without a parser. Shared by UpdateModels.ts (a model id inside a comment is documentation, not a pin) and
 * lib/DesignCheck.ts (markup inside a comment or a regex literal is not UI).
 *
 * Not a regex: it tracks single- and double-quoted strings, template literals (with nested `${ }` code) and regex
 * literals, so a string like "http://x" or a regex like /a\/\/b/ is never read as the start of a comment. A string or
 * regex that is not closed by the end of its line ends there, so one stray apostrophe (JSX text) cannot swallow the rest
 * of the file. Pure.
 */

export type JsSpanKind = "comment" | "string" | "template" | "regex";
/**
 * One token that is not plain code: [start, end) in the source. A string's text is (start + 1, end - 1) when closed;
 * a template's text is its `parts`, the chunks between its backticks and its `${ }` holes. Literals nested inside a
 * template's holes are spans of their own.
 */
export type JsSpan = { kind: JsSpanKind; start: number; end: number; parts?: [number, number][]; closed: boolean };

const REGEX_PRECEDING_WORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await", "instanceof"]);

/** Every comment, string, template and regex literal in src, in the order each one opens. */
export function jsSpans(src: string): JsSpan[] {
  const spans: JsSpan[] = [];
  const n = src.length;
  const braces: number[] = []; // one entry per open `${`: the brace depth inside it
  const templates: JsSpan[] = []; // the template each open `${` belongs to
  let i = 0;
  let prev = ""; // last significant code character, to tell a regex from a division
  let prevWord = "";
  const inTemplate = (t: JsSpan): void => { // scan template text from i until the closing backtick or a `${`
    const from = i;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { t.parts!.push([from, i]); i++; t.end = i; t.closed = true; prev = "`"; prevWord = ""; return; }
      if (c === "$" && src[i + 1] === "{") { t.parts!.push([from, i]); i += 2; braces.push(0); templates.push(t); return; }
      i++;
    }
    t.parts!.push([from, n]);
    t.end = n;
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") { const s = i; while (i < n && src[i] !== "\n") i++; spans.push({ kind: "comment", start: s, end: i, closed: true }); continue; }
    if (c === "/" && d === "*") {
      const s = i;
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
      spans.push({ kind: "comment", start: s, end: i, closed: end >= 0 });
      continue;
    }
    if (c === '"' || c === "'") {
      const s = i;
      i++;
      while (i < n && src[i] !== c && src[i] !== "\n") i += src[i] === "\\" ? 2 : 1;
      const closed = i < n && src[i] === c;
      i++;
      spans.push({ kind: "string", start: s, end: Math.min(i, n), closed });
      prev = c; prevWord = "";
      continue;
    }
    if (c === "`") {
      const t: JsSpan = { kind: "template", start: i, end: n, parts: [], closed: false };
      spans.push(t);
      i++;
      inTemplate(t);
      continue;
    }
    if (c === "{" && braces.length > 0) { braces[braces.length - 1]++; i++; prev = c; prevWord = ""; continue; }
    if (c === "}" && braces.length > 0) {
      if (braces[braces.length - 1] === 0) { braces.pop(); i++; inTemplate(templates.pop()!); continue; }
      braces[braces.length - 1]--;
    }
    if (c === "/") {
      const divides = /[\w$)\]]/.test(prev) && !REGEX_PRECEDING_WORDS.has(prevWord);
      if (!divides) { // a regex literal: ends at the next unescaped "/" outside a class, or at the line end
        const s = i;
        i++;
        let inClass = false;
        while (i < n && src[i] !== "\n") {
          const r = src[i];
          if (r === "\\") { i += 2; continue; }
          if (r === "[") inClass = true;
          else if (r === "]") inClass = false;
          else if (r === "/" && !inClass) break;
          i++;
        }
        const closed = i < n && src[i] === "/";
        i++;
        spans.push({ kind: "regex", start: s, end: Math.min(i, n), closed });
        prev = "/"; prevWord = "";
        continue;
      }
      i++; prev = "/"; prevWord = "";
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (/[A-Za-z0-9_$]/.test(c)) {
      const s = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i++;
      prevWord = src.slice(s, i);
      prev = "a";
      continue;
    }
    prev = c; prevWord = ""; i++;
  }
  return spans;
}

/** src with every span of the given kinds blanked to spaces: same length, newlines kept, so line and column numbers do not move. */
export function maskSpans(src: string, kinds: readonly JsSpanKind[], spans: JsSpan[] = jsSpans(src)): string {
  const out = src.split("");
  for (const s of spans) {
    if (!kinds.includes(s.kind)) continue;
    for (let k = s.start; k < s.end && k < out.length; k++) if (out[k] !== "\n") out[k] = " ";
  }
  return out.join("");
}

/** src with every JavaScript/TypeScript comment blanked to spaces, same length, newlines kept. */
export function maskComments(src: string): string {
  return maskSpans(src, ["comment"]);
}

/** src with every comment and regex literal blanked: what is left is code and the strings it builds. */
export function maskCommentsAndRegex(src: string): string {
  return maskSpans(src, ["comment", "regex"]);
}
