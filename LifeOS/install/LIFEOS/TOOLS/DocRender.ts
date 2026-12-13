#!/usr/bin/env bun
/**
 * DocRender.ts — render any Markdown document to a designed, readable HTML page.
 *
 * Every document (an analysis, report, list or write-up) gets one theme, `LIFEOS/TOOLS/DocRender/theme.css`:
 * a single centred sheet on a dark navy ground, a cover with the title, lede and meta line, a contents
 * list when there are three or more sections, one reading column, ruled tables and plain lists.
 * One layout, two voices, set on <body data-kind>: "reading" sets prose and headings in the serif
 * (essays, narrative write-ups) and "technical" sets them in the sans (documents carried by tables,
 * code and figures). In both, tables, navigation, labels and metadata are sans and code is mono.
 * detectKind picks the voice; a "kind:" frontmatter key or --kind overrides it. ISAs keep the
 * technical ISA theme through ISARender.ts; the two are separate on purpose.
 *
 * Brand (name, byline, licensed fonts) comes from the private USER config
 * `LIFEOS/USER/CUSTOMIZATIONS/DocRender/brand.json` and its fonts/ folder;
 * without it the page falls back to system faces and a plain "LifeOS" label.
 *
 * Usage:
 *   bun DocRender.ts <markdown-path> [--title "…"] [--label "…"] [--output <path>] [--stdout] [--allow-remote-images] [--kind reading|technical] [--share [--expire 30d]]
 *
 * --title   overrides the H1 (default: the document's first `# ` heading)
 * --label   the context word in the top bar (default: "Document", e.g. "Report")
 * --output  output HTML path (default: sibling .html next to the input)
 * --stdout  write HTML to stdout instead of a file
 * --allow-remote-images  let the viewer's browser load remote HTTPS images
 * --kind    force the voice: reading | technical (default: detectKind, or a "kind:" key in the
 *           document's YAML frontmatter)
 * --share   after rendering, upload the page with the `share` CLI and print its link: one step from a Markdown
 *           document to a designed page someone can open. --expire passes through (7d, 30d, 2w).
 */

import { readFileSync, existsSync, lstatSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import { lifeosPath } from "./Paths";
import { invariant } from "./Invariant";
import { writeFileNoFollow } from "./lib/NoFollowWrite";

const THEME_CSS = join(lifeosPath("TOOLS"), "DocRender/theme.css");
const BRAND_DIR = lifeosPath("USER", "CUSTOMIZATIONS", "DocRender");

interface Args { input: string; title: string | null; label: string; output: string | null; stdout: boolean; allowRemoteImages: boolean; share: boolean; expire: string | null; kind: string | null; }

/** One layout, two voices. reading: prose set in the Valkyrie serif, for essays and narrative write-ups.
 * technical: prose set in the Concourse sans, for documents carried by tables, code and figures. */
export type Kind = "reading" | "technical";
export const KINDS: readonly Kind[] = ["reading", "technical"];
const isKind = (s: string | null | undefined): s is Kind => !!s && (KINDS as readonly string[]).includes(s);
type FontFile = [file: string, weight: number, style: string];
interface Brand { name: string; byline: string; fonts: Record<string, [family: string, files: FontFile[]]>; }

function parseArgs(argv: string[]): Args {
  const args: Args = { input: "", title: null, label: "Document", output: null, stdout: false, allowRemoteImages: false, share: false, expire: null, kind: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--stdout") args.stdout = true;
    else if (a === "--allow-remote-images") args.allowRemoteImages = true;
    else if (a === "--share") args.share = true;
    else if (a === "--expire" && argv[i + 1]) args.expire = argv[++i];
    else if (a === "--title" && argv[i + 1]) args.title = argv[++i];
    else if (a === "--label" && argv[i + 1]) args.label = argv[++i];
    else if (a === "--output" && argv[i + 1]) args.output = argv[++i];
    else if (a === "--kind" && argv[i + 1]) args.kind = argv[++i];
    else if (!a.startsWith("--") && !args.input) args.input = a;
  }
  return args;
}

function loadBrand(): Brand {
  const p = join(BRAND_DIR, "brand.json");
  if (!existsSync(p)) return { name: "LifeOS", byline: "LifeOS", fonts: {} };
  const b = JSON.parse(readFileSync(p, "utf-8"));
  return { name: b.name ?? "LifeOS", byline: b.byline ?? b.name ?? "LifeOS", fonts: b.fonts ?? {} };
}

/** @font-face blocks (data URIs, so the page stays one self-contained file) plus the --brand-* family vars. */
function brandFontCss(brand: Brand): string {
  const faces: string[] = [];
  const vars: string[] = [];
  for (const [role, [family, files]] of Object.entries(brand.fonts)) {
    let any = false;
    for (const [file, weight, style] of files) {
      const fp = join(BRAND_DIR, "fonts", file + ".woff2");
      if (!existsSync(fp)) continue;
      any = true;
      const b64 = readFileSync(fp).toString("base64");
      faces.push(`@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${b64}) format("woff2");font-weight:${weight};font-style:${style};font-display:swap}`);
    }
    if (any) vars.push(`--brand-${role}:"${family}";`);
  }
  return faces.join("\n") + (vars.length ? `\n:root{${vars.join("")}}` : "");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
const unesc = (s: string) => s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const stripTags = (s: string) => s.replace(/<[^>]+>/g, "");

function renderMarkdown(md: string): string {
  invariant(typeof Bun.markdown?.html === "function", "DocRender requires a Bun installation with built-in Markdown support");
  return Bun.markdown.html(md, { tables: true, tasklists: true, strikethrough: true, autolinks: true });
}

const PREVIEW_ELEMENTS = new Set((
  "a b blockquote br caption code dd del details div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img input kbd " +
  "li mark ol p pre s samp small span strong sub summary sup table tbody td tfoot th thead tr u ul"
).split(" "));
const PREVIEW_ATTRS: Record<string, readonly string[]> = {
  a: ["href", "target"], img: ["src", "alt"], input: ["type", "checked", "disabled"],
  ol: ["start"], td: ["align", "colspan", "rowspan"], th: ["align", "colspan", "rowspan"],
};
const COMMON_ATTRS = new Set(["class", "id", "title", "aria-hidden", "aria-label"]);

function allowedPreviewUrl(value: string, image: boolean, allowRemoteImages: boolean): boolean {
  const url = value.replace(/[\x00-\x20\x7f]/g, "");
  if (image ? allowRemoteImages && /^https:\/\//i.test(url) : /^(?:https?:\/\/|mailto:)/i.test(url)) return true;
  // An ambiguous first segment may contain an encoded scheme or network-path prefix.
  return !url.startsWith("//") && !url.includes("\\") && !/[:&]/.test(url.split(/[/?#]/, 1)[0]!);
}

function sanitizePreview(html: string, allowRemoteImages: boolean): string {
  return new HTMLRewriter().on("*", {
    element(el) {
      const tag = el.tagName;
      if (el.namespaceURI !== "http://www.w3.org/1999/xhtml" || !PREVIEW_ELEMENTS.has(tag)) { el.remove(); return; }
      if (tag === "input" && el.getAttribute("type") !== "checkbox") { el.remove(); return; }
      for (const [name, value] of [...el.attributes]) {
        const allowed = COMMON_ATTRS.has(name) || PREVIEW_ATTRS[tag]?.includes(name);
        const valid = name === "href" || name === "src" ? allowedPreviewUrl(value, tag === "img", allowRemoteImages)
          : name !== "target" || value === "_top" || value === "_blank";
        if (!allowed || !valid) el.removeAttribute(name);
      }
      if (tag === "input") el.setAttribute("disabled", "");
      // A shared page is served sandboxed, where a new-tab link does nothing: every targeted link opens in this tab.
      if (tag === "a" && el.hasAttribute("target")) { el.setAttribute("target", "_top"); el.setAttribute("rel", "noopener noreferrer"); }
    },
  }).onDocument({ comments(comment) { comment.remove(); } }).transform(html);
}

/** A bare URL shown as its readable short form: host plus a trimmed path. */
function shortUrl(href: string): string {
  try {
    const u = new URL(href);
    const host = u.hostname.replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    if (!segs.length) return host;
    const tail = segs[segs.length - 1];
    const path = segs.length > 2 ? `/…/${tail}` : "/" + segs.join("/");
    const full = host + path;
    return full.length > 46 ? host + "/…/" + (tail.length > 22 ? tail.slice(0, 20) + "…" : tail) : full;
  } catch { return href; }
}

/** A title past this length is set smaller and wider, so a full-sentence title stays three lines or fewer on a desktop. */
export const LONG_TITLE_CHARS = 48;
/** The longest line that still reads as a section deck (about two lines at the deck size). */
export const DECK_MAX_CHARS = 160;

const plain = (s: string) => unesc(s).replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
const wordCount = (s: string) => plain(s).split(" ").filter(Boolean).length;

/**
 * Pick the voice from the document's structure alone (the Markdown parser's HTML). Pure.
 * technical: tables and code blocks hold at least 30% of the words. reading: everything else, including messy or empty input.
 */
export function detectKind(html: string): Kind {
  const total = wordCount(html);
  const blocks = html.match(/<table>[\s\S]*?<\/table>|<pre>[\s\S]*?<\/pre>/g) ?? [];
  const inBlocks = blocks.reduce((n, t) => n + wordCount(t), 0);
  return total > 0 && inBlocks / total >= 0.3 ? "technical" : "reading";
}

/** The kind a document asks for in its YAML frontmatter ("kind: technical"), or null. */
export function frontmatterKind(raw: string): string | null {
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  return fm?.[1].match(/^kind:\s*["']?([A-Za-z]+)["']?\s*$/m)?.[1].toLowerCase() ?? null;
}

const NUMERIC_CELL = /^(?:[-+−]?[$€£]?\d[\d,]*(?:\.\d+)?%?|\d+ of \d+|n\/a|—|-)$/i;
/** A column whose cells average past this many characters is running text, not a value. */
const LONG_CELL_CHARS = 60;
/**
 * Mark columns by what they hold. A column of numbers aligns right ("num"), so figures line up on their last digit.
 * A column of running text is "long", and a table of three or more columns that has one is "stack": on a phone each
 * of its rows restacks into a ruled entry, short cells on one line and the long text below.
 */
function markColumns(table: string): string {
  const body = table.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0];
  if (!body) return table;
  const rows = [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(r => [...r[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => plain(c[1])));
  const width = Math.max(0, ...rows.map(r => r.length));
  const cls = new Map<number, "num" | "long">();
  for (let c = 0; c < width; c++) {
    const cells = rows.map(r => r[c] ?? "").filter(Boolean);
    if (!cells.length) continue;
    if (cells.some(v => /\d/.test(v)) && cells.every(v => NUMERIC_CELL.test(v))) cls.set(c, "num");
    else if (cells.reduce((n, v) => n + v.length, 0) / cells.length >= LONG_CELL_CHARS) cls.set(c, "long");
  }
  if (!cls.size) return table;
  const marked = table.replace(/<tr>([\s\S]*?)<\/tr>/g, (_m, inner: string) => {
    let c = 0;
    return "<tr>" + inner.replace(/<(td|th)([^>]*)>/g, (t, tag: string, attrs: string) => {
      const k = cls.get(c++);
      return k ? "<" + tag + ' class="' + k + '"' + attrs + ">" : t;
    }) + "</tr>";
  });
  return width >= 3 && [...cls.values()].includes("long") ? marked.replace("<table>", '<table class="stack">') : marked;
}

function enhance(body: string) {
  let html = body;

  // Links: bare URLs become short labelled links. An outside link opens in the same tab (target="_top"):
  // a shared page is served sandboxed, where a new-tab link does nothing when clicked.
  html = html.replace(/<a href="mailto:([^"]+)">([^<]+)<\/a>/g, (_m, h, t) => '<a class="mail" href="mailto:' + h + '">' + t + "</a>");
  html = html.replace(/<a href="(https?:[^"]+)">([^<]+)<\/a>/g, (m, h, t) => {
    const href = unesc(h), text = unesc(t);
    if (text !== href && text.replace(/\/$/, "") !== href.replace(/\/$/, "")) return m.replace("<a ", '<a target="_top" rel="noopener" ');
    return '<a class="url" href="' + h + '" target="_top" rel="noopener" title="' + h + '">' + esc(shortUrl(href)) + "</a>";
  });

  // Tables: columns marked by what they hold; wrap for scrolling; a ⭐ cell marks a pick row.
  html = html.replace(/<table>[\s\S]*?<\/table>/g, markColumns);
  html = html.replace(/<table([^>]*)>/g, '<div class="table-wrap"><table$1>').replace(/<\/table>/g, "</table></div>");
  html = html.replace(/<tr>([\s\S]*?)<\/tr>/g, (_m, inner: string) => {
    const pick = /<td[^>]*>\s*⭐\s*<\/td>/.test(inner);
    const row = inner
      .replace(/<td( class="num")?([^>]*)>\s*⭐\s*<\/td>/, '<td class="mark"$2><span class="star" aria-label="top pick">★</span></td>')
      .replace(/^(\s*)<td([^>]*)>\s*<\/td>/, '$1<td class="mark"$2></td>')
      .replace(/^(\s*)<th([^>]*)>\s*<\/th>/, '$1<th class="mark"$2></th>');
    return "<tr" + (pick ? ' class="pick"' : "") + ">" + row + "</tr>";
  });
  html = html.replace(/⭐/g, '<span class="star" aria-hidden="true">★</span>');

  // Ordered-list numbers as real DOM text: CSS counters vanish from DOM-render captures and text extraction.
  html = html.replace(/<ol( start="(\d+)")?>([\s\S]*?)<\/ol>/g, (_m, startAttr: string | undefined, start: string | undefined, inner: string) => {
    let k = start ? Number(start) - 1 : 0;
    return "<ol" + (startAttr ?? "") + ">" + inner.replace(/<li>/g, () => '<li><span class="num">' + (++k) + "</span>") + "</ol>";
  });

  // Callouts: a paragraph that opens on 💡, ⚠️ or 🎯. The marker becomes a coloured rule; the words stay as written.
  const kinds: [string, string][] = [["💡", "insight"], ["⚠️", "caution"], ["🎯", "lead"]];
  for (const [icon, cls] of kinds) {
    html = html.replace(new RegExp("<p>\\s*" + icon + "\\s*([\\s\\S]*?)</p>", "g"), (_m, t) => '<div class="callout ' + cls + '"><p>' + t + "</p></div>");
  }

  // Sections: give every H2 an id and build the contents.
  const toc: { id: string; text: string }[] = [];
  let i = 0;
  html = html.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/g, (_m, inner: string) => {
    i++;
    const clean = inner.replace(/^\s*\d+[.)]\s*/, "");
    const text = stripTags(unesc(clean)).trim();
    const id = "s" + i + "-" + text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
    toc.push({ id, text: text.split(/[:—–(]/)[0].trim() || text });
    return '<h2 id="' + id + '">' + clean + "</h2>";
  });

  // Deck: a short line right under a section title is set as its deck; a full paragraph there stays prose.
  html = html.replace(/(<\/h2>\s*)<p>([\s\S]*?)<\/p>/g, (m, lead: string, inner: string) => stripTags(inner).trim().length <= DECK_MAX_CHARS ? lead + '<p class="deck">' + inner + "</p>" : m);

  // Lede: the first paragraph before the first section moves onto the cover.
  let lede = "";
  const firstH2 = html.indexOf("<h2");
  const pre = firstH2 === -1 ? html : html.slice(0, firstH2);
  const pm = pre.match(/^\s*<p>([\s\S]*?)<\/p>/);
  if (pm) { lede = pm[1]; html = html.replace(pm[0], ""); }

  const words = stripTags(body.replace(/<details[\s\S]*?<\/details>/g, "")).split(/\s+/).filter(Boolean).length;
  const rows = (html.match(/<tbody>[\s\S]*?<\/tbody>/g) ?? []).reduce((n, tb) => n + (tb.match(/<tr/g) ?? []).length, 0);
  const picks = (html.match(/<tr class="pick">/g) ?? []).length;
  return { html, toc, lede, words, rows, picks };
}

function buildPage(o: { title: string; label: string; brand: Brand; fontCss: string; css: string; e: ReturnType<typeof enhance>; kind: Kind; allowRemoteImages: boolean }): string {
  const { title, label, brand, fontCss, css, e, kind, allowRemoteImages } = o;
  const date = new Date().toISOString().slice(0, 10);
  const mins = Math.max(1, Math.round(e.words / 230));
  const meta = [
    "<span>" + date + "</span>",
    e.toc.length ? "<span>" + e.toc.length + (e.toc.length === 1 ? " section" : " sections") + "</span>" : "",
    e.rows ? "<span>" + e.rows + (e.rows === 1 ? " table row" : " table rows") + "</span>" : "",
    e.picks ? '<span><span class="star" aria-hidden="true">★</span> ' + e.picks + (e.picks === 1 ? " top pick" : " top picks") + "</span>" : "",
    "<span>" + mins + " min read</span>",
  ].filter(Boolean).join("");
  const nav = e.toc.length >= 3
    ? '<nav class="toc" aria-label="Contents">' + e.toc.map(t => '<a href="#' + t.id + '">' + esc(t.text) + "</a>").join("") + "</nav>"
    : "";
  const m = title.match(/^(.+?)\s+[—–-]\s+(.+)$/);
  const titleHtml = m ? esc(m[1]) + '<span class="sub">' + esc(m[2]) + "</span>" : esc(title);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:${allowRemoteImages ? " https:" : ""}; font-src 'self' file: data: https:; base-uri 'none'; form-action 'none'">
<title>${esc(title)}</title>
<style>
${fontCss}
${css}
</style>
</head>
<body data-kind="${kind}">
<header class="bar"><div class="brand">${esc(brand.name)} <span class="ctx">${esc(label)}</span></div></header>
<div class="page">
<header class="cover">
  <h1${title.length > LONG_TITLE_CHARS ? ' class="long"' : ""}>${titleHtml}</h1>
  ${e.lede ? '<p class="lede' + (plain(e.lede).length > DECK_MAX_CHARS ? " long" : "") + '">' + sanitizePreview(e.lede, allowRemoteImages) + "</p>" : ""}
  <p class="meta">${meta}</p>
</header>
${nav}
<main>
${sanitizePreview(e.html, allowRemoteImages)}
</main>
</div>
<footer><span>${esc(brand.byline)}</span><span>Rendered ${date}</span></footer>
</body>
</html>
`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.input) {
    console.error('Usage: bun DocRender.ts <markdown-path> [--title "…"] [--label "…"] [--output <path>] [--stdout] [--allow-remote-images] [--kind reading|technical] [--share [--expire 30d]]');
    process.exit(1);
  }
  if (args.kind !== null && !isKind(args.kind)) {
    console.error("--kind must be one of " + KINDS.join(", ") + '; got "' + args.kind + '"');
    process.exit(2);
  }
  const inPath = resolve(args.input);
  invariant(existsSync(inPath), `input markdown not found: ${inPath}`);
  invariant(existsSync(THEME_CSS), `document theme missing: ${THEME_CSS}`);

  // Read the frontmatter's kind, then strip the frontmatter before the Markdown parser interprets it as a heading.
  const raw = readFileSync(inPath, "utf-8");
  const fmKind = frontmatterKind(raw);
  const src = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const h1 = src.match(/^#\s+(.+?)\s*$/m)?.[1]?.trim();
  const title = args.title ?? h1 ?? basename(inPath).replace(/\.md$/i, "");

  const body = renderMarkdown(src.replace(/^#\s+.+?\r?\n/m, ""));
  invariant(body.trim().length > 0, "the Markdown parser produced an empty HTML body");
  const kind: Kind = isKind(args.kind) ? args.kind : isKind(fmKind) ? fmKind : detectKind(body);
  const brand = loadBrand();
  const html = buildPage({ title, label: args.label, brand, fontCss: brandFontCss(brand), css: readFileSync(THEME_CSS, "utf-8"), e: enhance(body), kind, allowRemoteImages: args.allowRemoteImages });

  if (args.stdout) { process.stdout.write(html); return; }
  const outPath = args.output ? resolve(args.output) : join(dirname(inPath), basename(inPath).replace(/\.md$/i, "") + ".html");
  const existing = lstatSync(outPath, { throwIfNoEntry: false });
  writeFileNoFollow(outPath, html, { mode: existing ? existing.mode & 0o777 : 0o644 });
  let link: string | undefined;
  if (args.share) {
    // The share CLI prints the link on its first line. Arguments go as an array; nothing here passes through a shell.
    const name = (title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "document") + ".html";
    const up = Bun.spawnSync(["share", outPath, "--name", name, ...(args.expire ? ["--expire", args.expire] : [])], { stdout: "pipe", stderr: "pipe" });
    link = up.stdout.toString().match(/https?:\/\/\S+/)?.[0];
    invariant(up.exitCode === 0 && link !== undefined, `the page rendered to ${outPath} but the share upload failed: ${up.stderr.toString().trim().split("\n")[0] || `exit ${up.exitCode}`}`);
  }
  console.log(JSON.stringify({ status: link ? "shared" : "rendered", path: outPath, bytes: html.length, title, ...(link ? { link } : {}) }, null, 2));
}

if (import.meta.main) main();
