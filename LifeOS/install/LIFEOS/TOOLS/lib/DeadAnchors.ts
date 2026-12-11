/**
 * Dead-anchor detector (the /ic `dead-anchors` lane, IntegrityCheck.ts).
 *
 * Fault line E of the 2026-11-10 /al: every section move leaves dead anchors because the straggler
 * guard was a list of past offenders. This detects the CLASS, never the offenders. On every live
 * surface it checks that
 *   1. section  — a cited `Name § Section` (or a bare `§ Section`) resolves to a heading, or a bold
 *                 paragraph lead-in, in the file the citation names (bare: the citing file or a doctrine file);
 *   2. path     — a cited repo path (LIFEOS/..., skills/..., hooks/..., ~/.claude/...) exists on disk;
 *   3. tool     — a cited tool file (a PascalCase .ts/.tsx/.sh/.mjs name) exists somewhere in the live tree.
 *
 * Live surfaces: CONSTITUTION.md, PREFERENCES.md, SHORTCUTS.md, DA_IDENTITY.md, skills/{star}/SKILL.md and
 * skills/{star}/Intents/**, commands/{star}.md, LIFEOS/DOCUMENTATION/**, and the system ISAs
 * (LIFEOS/**\/ISA.md). The walk prunes install payloads, release copies, backups and LIFEOS/MEMORY.
 *
 * What is NOT a finding (so the check is quiet enough to be believed):
 *   - text inside a fenced code block;
 *   - history: a section whose heading is Log / Changelog / Decisions / History / Provenance, and any line that
 *     itself says the thing was retired, removed, renamed, moved, replaced or "no longer" (an old name quoted on
 *     purpose is a record, not a straggler);
 *   - a path with a placeholder or glob (`*`, `<`, `{`, `$`, `YYYY`, `NNN`, `...`) or under MEMORY/ (runtime state);
 *   - a name before `§` that resolves to no file and carries no `.md` (it is prose: "is § Context map");
 *   - a nickname before `§` ("Output format § Causes", "run § Bump gate") when the citing file itself carries that
 *     heading, or that is the tail of exactly one file's name ("Backstop" for WritingStyleBackstop.md), and a prose word or nested sign ("§ Ideas page § Traps", "no § Tracked links") that inherits the file
 *     the same line named earlier (`Surfaces.md` § ...);
 *   - a year or date after `§` ("History.md § 2026-07"): a pointer into a dated log, not a heading;
 *   - a path or tool the line itself marks as planned, as optional ("if it exists", "may not exist"), as written at
 *     run time ("appends to"), or as a runtime lock; an example name under a naming-convention line; a placeholder
 *     ("your-da", "A_YOUR_ACTION");
 *   - in a system ISA, a line that carries a retirement marker (DORMANT, DROPPED, retired, gone), and the
 *     Test Strategy row of a criterion carrying one; a path or tool on an open (`- [ ]`) criterion or its
 *     Test Strategy row, or anywhere in an ISA still in phase scoping, marking or building: planned, not yet built.
 *
 * Pure over a root directory: the test builds a fixture tree and points this at it.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export type AnchorKind = "section" | "path" | "tool";
export interface DeadAnchor {
  kind: AnchorKind;
  file: string;      // repo-relative, the citing file
  line: number;      // 1-based
  ref: string;       // the dead reference as cited
  detail: string;    // why it is dead
  suggest?: string;  // the likely right target, when one is found
}
export interface DeadAnchorScan {
  findings: DeadAnchor[];
  surfaces: number;      // files checked
  citations: number;     // sections + paths + tools examined
  historical: number;    // citations skipped as history
}

const PRUNE = new Set(["node_modules", ".git", "install", "LIFEOS_RELEASES", "Backups", "Archive", "dist", ".next", "MEMORY"]); // generic tree names, not private project names
const TREE_ROOTS = ["LIFEOS", "skills", "hooks", "commands", "agents", "workflows", "Plugins"];
const PATH_ROOTS = new Set(TREE_ROOTS);
const DOCTRINE = new Set(["constitution.md", "preferences.md", "da_identity.md", "shortcuts.md"]);
const HISTORY_HEADING = /^(?:change ?log|log|decisions?|history|provenance|release notes|migration notes|retired)\b/i;
const HISTORY_LINE = /\b(?:retired|removed|deleted|renamed|formerly|used to|no longer|previously|replaced|superseded|moved (?:from|to|into|out)|was moved|were moved|dropped|deprecated|legacy|obsolete|old name|ex-|gone(?![\w/-]|\.\w)|DORMANT|DROPPED|until \d{4}-\d{2})\b|\[DROPPED/i; // "gone" as a word, not a file called Gone.ts
const PLACEHOLDER = /[*<>{}$]|YYYY|NNN|\.\.\.|\bXXX\b|\bfoo\b|\bbar\b|\bexample\b|<name>|\b(?:Tool|Skill|My|Your|Some)[_-]?Name\b|(?:^|[/_-])your(?:[/_.-]|$)/i;
// a path or tool the line says is not there yet, may not be there, or is created at run time
const PLANNED_LINE = /\(planned\)|\bplanned\b|\bnot yet (?:built|written|implemented)\b|\bto be built\b|\bnamed follow-up\b/i;
const OPTIONAL_PATH_LINE = /\b(?:may not exist|does not exist yet|if it exists|if (?:the file|it) is (?:missing|absent)|if (?:the file )?(?:is )?missing|if absent|appends? to|written to|starts empty)\b/i;
const RUNTIME_PATH = /\.(?:lock|pid|sock)$/;
// a line that teaches a naming convention uses example names on purpose ("TitleCase | `ManageServer.ts`")
const NAMING_LINE = /\b(?:TitleCase|PascalCase|camelCase|kebab-case|snake_case|naming convention)\b/i;
const TOOL_EXT = "ts|tsx|sh|mjs";

// ── walking ────────────────────────────────────────────────────────────────

/** Every regular file under the tree roots, repo-relative, following symlinked directories once (realpath-guarded). */
export function walkTree(root: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (abs: string, rel: string): void => {
    let real: string;
    try { real = realpathSync(abs); } catch { return; }
    if (seen.has(real)) return;
    seen.add(real);
    let names: string[];
    try { names = readdirSync(abs); } catch { return; }
    for (const n of names) {
      if (PRUNE.has(n)) continue;
      const a = join(abs, n);
      const r = rel ? `${rel}/${n}` : n;
      let st;
      try { st = statSync(a); } catch { continue; }
      if (st.isDirectory()) visit(a, r);
      else if (st.isFile()) out.push(r);
    }
  };
  for (const t of TREE_ROOTS) {
    const a = join(root, t);
    if (existsSync(a)) visit(a, t);
  }
  return out;
}

function isSurface(rel: string): boolean {
  if (!rel.endsWith(".md")) return false;
  const b = basename(rel).toLowerCase();
  if (DOCTRINE.has(b)) return true;
  if (/^skills\/[^/]+\/SKILL\.md$/.test(rel)) return true;
  if (/^skills\/[^/]+\/Intents\/.+\.md$/.test(rel)) return true;
  if (/^commands\/[^/]+\.md$/.test(rel)) return true;
  if (rel.startsWith("LIFEOS/DOCUMENTATION/") || rel.startsWith("LIFEOS/USER/DOCUMENTATION/")) return true;
  if (b === "isa.md" && rel.startsWith("LIFEOS/") && !rel.startsWith("LIFEOS/USER/")) return true;
  return false;
}

// ── anchors (headings and bold lead-ins) ───────────────────────────────────

const FENCE = /^\s*(```+|~~~+)(.*)$/;
/** CommonMark fences: a fence closes on the same character, at least as many of them, and no info string. */
type Fence = { ch: string; len: number } | null;
function stepFence(line: string, fence: Fence): { fence: Fence; isFence: boolean } {
  const f = FENCE.exec(line);
  if (!f) return { fence, isFence: false };
  const ch = f[1][0], len = f[1].length;
  if (fence === null) return { fence: { ch, len }, isFence: true };
  if (fence.ch === ch && len >= fence.len && f[2].trim() === "") return { fence: null, isFence: true };
  return { fence, isFence: false };
}
/** Lowercase words with markup, numbering punctuation and trailing parentheticals stripped. */
export function words(s: string): string[] {
  return s
    .replace(/['’]s\b/g, "") // "Routing's rules" cites the Routing section
    .replace(/[`*_"“”'‘’]/g, "")
    .replace(/&amp;/g, "&")
    .toLowerCase()
    .split(/[^a-z0-9&-]+/)
    .filter((w) => /[a-z0-9]/.test(w));
}

export interface Anchors { headings: string[][]; numbers: Set<string> }
/** A file's citable anchors: every markdown heading, and every bold lead-in at the start of a line or bullet. */
export function anchorsOf(text: string): Anchors {
  const headings: string[][] = [];
  const numbers = new Set<string>();
  let fence: Fence = null;
  for (const line of text.split("\n")) {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (st.isFence || fence !== null) continue;
    let title: string | null = null;
    // a numbered table of sections ("| 15 | `## Features` | ...") makes "§ 15" citable
    const tr = /^\|\s*(\d+)\s*\|\s*`{0,2}#{2,}\s/.exec(line);
    if (tr) numbers.add(tr[1]);
    const h = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) title = h[1];
    else {
      const b = /^\s*(?:[-*+]|\d+[.)])?\s*\*\*(.+?)\*\*/.exec(line);
      if (b) title = b[1];
    }
    if (title === null) continue;
    const num = /^(\d+(?:\.\d+)*)[.)]?\s/.exec(title.replace(/[`*]/g, ""));
    if (num) numbers.add(num[1]);
    headings.push(words(title));
    // A heading with a parenthetical annotation ("Export settings (2031-01-01)") is also citable without it.
    const bare = title.replace(/\s*\([^)]*\)\s*$/, "");
    if (bare !== title) {
      headings.push(words(bare));
      // the parenthetical itself is a citable alias: "The LifeOS Maturity Model (LifeOS-MM)"
      const alias = /\(([^)]{2,40})\)\s*$/.exec(title)?.[1];
      if (alias && !/^\d{4}-\d{2}/.test(alias) && !/^(?:NEW|v\d)/i.test(alias)) headings.push(words(alias));
    }
    // a heading with a dash or colon subtitle ("Intent anatomy — the standard every intent is written to") is
    // citable by its name alone, and prose may run on from it ("§ Intent anatomy is that standard")
    // parentheticals anywhere ("Feature blocks (v2.16.0) — the exact shape") are not part of the name
    const plain = bare.replace(/\s*\([^)]*\)/g, "");
    if (plain !== bare) headings.push(words(plain));
    const lead = plain.split(/\s+[—–]\s+|:\s+/)[0];
    if (lead !== bare) headings.push(words(lead));
    // "Forbidden: Tells Caught After the Fact" is also citable by what follows the category label
    const afterLabel = /^[^:]{1,30}:\s+(.+)$/.exec(bare)?.[1];
    if (afterLabel) headings.push(words(afterLabel));
    // a numbered heading ("11. Channel Translation") is also citable by its name
    const unnumbered = bare.replace(/^[`*]*\d+(?:\.\d+)*[.)]?[`*]*\s+/, "");
    if (unnumbered !== bare) headings.push(words(unnumbered));
  }
  return { headings, numbers };
}

/** Does a cited section (as words) resolve to one of the anchors? Whole-word prefix either way. */
export function resolves(cited: string[], a: Anchors): boolean {
  if (resolvesAs(cited, a)) return true;
  // "§ Category 7": a label word and a number may cite the numbered heading "7. ..."
  return cited.length >= 2 && /^(?:category|section|part|rule|step|item|chapter|criterion)$/.test(cited[0])
    && /^\d+(?:\.\d+)*\+?$/.test(cited[1]) && resolvesAs(cited.slice(1), a);
}
function resolvesAs(cited: string[], a: Anchors): boolean {
  // a trailing noun is prose about the section, not part of its name: "§ Dynamic range paragraph", "§ Thoroughness below"
  const tail = cited.findIndex((w, i) => i > 0 && /^(?:paragraph|section|heading|bullet|row|table|rules?|steps?|block|below|above)$/.test(w));
  if (tail > 0) cited = cited.slice(0, tail);
  if (cited.length === 0) return true;
  // a leading article is not part of a section's name: "§ The articulation layer" is the "Articulation layer" heading
  const bareCited = cited.length > 1 && /^(?:the|a|an)$/.test(cited[0]) ? cited.slice(1) : null;
  if (bareCited && resolvesAs(bareCited, a)) return true;
  if (/^\d+(?:\.\d+)*\+?$/.test(cited[0])) return a.numbers.has(cited[0].replace(/\+$/, "")); // "§ 13", "§ 2 rules"
  return a.headings.some((h0) => {
    const h = h0.length > 1 && /^(?:the|a|an)$/.test(h0[0]) && !/^(?:the|a|an)$/.test(cited[0]) ? h0.slice(1) : h0;
    if (h.length === 0) return false;
    const n = Math.min(h.length, cited.length);
    // the cited text is a whole-word prefix of the heading, or the heading is a whole-word prefix of the cited
    // text (the citation runs on into prose: "§ Context map BEFORE acting").
    for (let i = 0; i < n; i++) if (h[i] !== cited[i]) return false;
    return true;
  });
}

// ── citation extraction ────────────────────────────────────────────────────

export interface SectionCite {
  line: number; name: string | null; section: string; raw: string;
  path?: string;     // an explicit .md path just before the name: `skills/Research/SKILL.md` § X
  inherit?: string;  // the last .md file the line named before this sign
  inheritNear?: boolean; // ...and it was named in the same clause (close, no sentence break between)
  nested?: boolean;  // "§ Ideas page § Traps": the name is the tail of the previous citation
}
export interface PathCite { line: number; path: string }
export interface ToolCite { line: number; tool: string }

// the word just before a section sign: `Foo.md`, Foo.md, PREFERENCES's, Preferences'
const NAME_BEFORE = /([A-Za-z0-9_][A-Za-z0-9_.\-]*)(?:['’]s?)?`?[ \t]*$/;
const PATH_BEFORE = /((?:~\/\.claude\/|\.claude\/)?(?:[A-Za-z0-9_.@+\-]+\/)+[A-Za-z0-9_.@+\-]+\.md)(?:['’]s?)?`?[ \t]*$/;
const MD_TOKEN = /[A-Za-z0-9_][A-Za-z0-9_.@+\-\/]*\.md\b/g;
/** The cited section text: up to the first delimiter, at most 8 words. */
export function sectionText(rest: string): string {
  const cut = rest.search(/[);,|`:(→]|\s[—–]\s|\.(?:\s|$)|\]|\/\/|->|\s\/\s§/);
  const raw = cut === -1 ? rest : rest.slice(0, cut);
  return raw.replace(/[*"“”]/g, "").trim().split(/\s+/).slice(0, 8).join(" ");
}

/** Lines outside fences and outside history sections, 1-based, plus the count of lines skipped as history. */
export function liveLines(text: string): { lines: { n: number; text: string }[]; historicalLines: number } {
  const out: { n: number; text: string }[] = [];
  let fence: Fence = null;
  let skipLevel: number | null = null;
  let historicalLines = 0;
  text.split("\n").forEach((line, i) => {
    const st = stepFence(line, fence);
    fence = st.fence;
    if (st.isFence || fence !== null) return;
    const h = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (h) {
      const level = h[1].length;
      if (skipLevel !== null && level <= skipLevel) skipLevel = null;
      if (skipLevel === null && HISTORY_HEADING.test(h[2].replace(/[`*\d.()\s]+/, "").trim() || h[2])) skipLevel = level;
      if (skipLevel !== null) { historicalLines++; return; }
    }
    if (skipLevel !== null) { historicalLines++; return; }
    out.push({ n: i + 1, text: line });
  });
  return { lines: out, historicalLines };
}

export function extractSectionCites(line: string, n: number): SectionCite[] {
  const cites: SectionCite[] = [];
  const signs: number[] = [];
  for (let i = line.indexOf("§"); i !== -1; i = line.indexOf("§", i + 1)) signs.push(i);
  signs.forEach((idx, k) => {
    const end = k + 1 < signs.length ? signs[k + 1] : line.length;
    let section = sectionText(line.slice(idx + 1, end).trimStart());
    if (!section) return;
    const num = /^\d+(?:\.\d+)*\+?(?![\w])/.exec(section);
    if (num) section = num[0]; // "§ 13 holds the rules": the number is the citation
    const before = line.slice(0, idx);
    const nm = NAME_BEFORE.exec(before);
    const name = nm ? nm[1].replace(/[.\-]+$/, "") || null : null;
    const pm = PATH_BEFORE.exec(before);
    const inh = [...before.matchAll(MD_TOKEN)].pop();
    const gap = inh ? before.slice((inh.index ?? 0) + inh[0].length) : "";
    // a table row's later cells talk about the file its first cell names
    const rowFirstCell = !!inh && /^\s*\|/.test(line) && before.slice(0, inh.index ?? 0).split("|").length <= 2;
    const inheritNear = !!inh && (rowFirstCell || (gap.length <= 200 && !/[.!?]\s+[A-Z]/.test(gap)));
    let nested = false;
    if (k > 0 && name && /^[a-z]/.test(name) && !/\.md$/i.test(name)) { // a lowercase word, not a file name
      const seg = line.slice(signs[k - 1] + 1, idx).trim();
      const tail = seg.split(/\s+/).pop() ?? "";
      nested = seg !== "" && !/[);,|`:(→]|\s[—–]\s|\.(?:\s|$)/.test(seg) && tail.toLowerCase() === name.toLowerCase();
    }
    // not a markdown-section citation: a test-file or version name before the sign ("handlers.test.ts § ISC-5",
    // "v2.27.0 § ..."), or a criterion id after it (criterion ids are the ISA lane, not this one)
    if (name && (/\.(?!md$)[A-Za-z0-9]+$/i.test(name) || /^v?\d/.test(name))) return;
    if (/^(?:ISC|ISA|F|AC|ISCs?)-?\d/i.test(section)) return;
    const prev = nested ? cites[cites.length - 1] : undefined;
    cites.push({
      line: n, name: prev ? prev.name : name, section, raw: `${name ? name + " " : ""}§ ${section}`,
      path: prev ? prev.path : pm?.[1].replace(/^~\/\.claude\//, "").replace(/^\.claude\//, ""),
      inherit: prev ? prev.inherit : inh?.[0],
      inheritNear: prev ? prev.inheritNear : inheritNear,
      nested,
    });
  });
  return cites;
}

const PATH_RE = new RegExp(String.raw`(?<![\w./~-])((?:~/\.claude/|\.claude/)?(?:${TREE_ROOTS.join("|")})/[A-Za-z0-9_.@+\-/]+)`, "g");
export function extractPathCites(line: string, n: number): PathCite[] {
  const out: PathCite[] = [];
  PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_RE.exec(line))) {
    let p = m[1].replace(/^~\/\.claude\//, "").replace(/^\.claude\//, "").replace(/[.,:;]+$/, "");
    const after = line.slice(m.index + m[1].length);
    if (/^[*<{$\[]/.test(after) || PLACEHOLDER.test(p)) continue;
    if (/^\.\.\.|\.\.\.$/.test(p)) continue;
    if (!PATH_ROOTS.has(p.split("/")[0])) continue;
    if (p.split("/")[0] === "LIFEOS" && p.startsWith("LIFEOS/MEMORY")) continue;
    if (/\b\d{4}-\d{2}-\d{2}\b|\b\d{8}\b/.test(p)) continue;
    // a file needs an extension; a directory is cited with a trailing slash. Anything else is prose ("skills/foo").
    const last = p.split("/").pop() ?? "";
    if (!/\.[A-Za-z0-9]{1,6}$/.test(last) && !p.endsWith("/")) continue;
    out.push({ line: n, path: p });
  }
  return out;
}

const TOOL_RE = new RegExp(String.raw`(?<![\w./~\-@])([A-Z][A-Za-z0-9_]{2,}\.(?:${TOOL_EXT}))(?![\w])`, "g");
export function extractToolCites(line: string, n: number): ToolCite[] {
  const out: ToolCite[] = [];
  TOOL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOOL_RE.exec(line))) {
    const tool = m[1];
    if (/\.test\.\w+$/.test(tool) || PLACEHOLDER.test(tool)) continue;
    out.push({ line: n, tool });
  }
  return out;
}

// ── the scan ───────────────────────────────────────────────────────────────

/** An ISA's criteria by id: open or closed, and whether the criterion line itself carries a retirement marker. */
const CRITERION = /^\s*[-*]\s+\[([ xX])\]\s+(?:\[[^\]]*\]\s+)?\*{0,2}((?:ISC|R|F|AC)-?\d+(?:\.\d+)?)\b/;
const ROW_ID = /^\|\s*((?:ISC|R|F|AC)-?\d+(?:\.\d+)?)\s*\|/;
export function criterionStates(text: string): Map<string, { open: boolean; retired: boolean }> {
  const out = new Map<string, { open: boolean; retired: boolean }>();
  for (const line of text.split("\n")) {
    const m = CRITERION.exec(line);
    if (m) out.set(m[2], { open: m[1] === " ", retired: HISTORY_LINE.test(line) });
  }
  return out;
}

const stemOf = (rel: string) => basename(rel).replace(/\.[^.]+$/, "").toLowerCase();

export function scanDeadAnchors(root: string): DeadAnchorScan {
  const files = walkTree(root);
  const surfaces = files.filter(isSurface);

  // stem -> files (markdown only) for resolving the name before `§`
  const byStem = new Map<string, string[]>();
  for (const f of files) {
    if (!f.endsWith(".md")) continue;
    const s = stemOf(f);
    (byStem.get(s) ?? byStem.set(s, []).get(s)!).push(f);
  }
  // tool basenames anywhere in the live tree, plus a case-insensitive stem map for "did you mean"
  const toolNames = new Set<string>();
  const toolByStem = new Map<string, string>();
  for (const f of files) {
    const b = basename(f);
    if (!new RegExp(String.raw`\.(${TOOL_EXT})$`).test(b)) continue;
    toolNames.add(b);
    toolByStem.set(b.replace(/\.[^.]+$/, "").toLowerCase(), f);
  }

  const anchorCache = new Map<string, Anchors>();
  const anchorsFor = (rel: string): Anchors => {
    let a = anchorCache.get(rel);
    if (!a) {
      let t = "";
      try { t = readFileSync(join(root, rel), "utf8"); } catch { /* unreadable: no anchors */ }
      a = anchorsOf(t);
      anchorCache.set(rel, a);
    }
    return a;
  };

  // surface headings index, for "likely right target" suggestions
  // The likely right target of a dead section citation: every surface that carries the heading, ranked doctrine
  // files first, then an exact heading over a longer one, then the shorter path.
  const suggestSection = (cited: string[]): string | undefined => {
    const hits: { f: string; rank: number[] }[] = [];
    for (const f of surfaces) {
      if (f.includes("RELEASE_TEMPLATES")) continue;
      const an = anchorsFor(f);
      if (!resolves(cited, an)) continue;
      const exact = an.headings.some((h) => h.length === cited.length && h.every((w, i) => w === cited[i]));
      hits.push({ f, rank: [DOCTRINE.has(basename(f).toLowerCase()) ? 0 : 1, exact ? 0 : 1, f.length] });
    }
    hits.sort((x, y) => x.rank[0] - y.rank[0] || x.rank[1] - y.rank[1] || x.rank[2] - y.rank[2]);
    const top = hits.slice(0, 2);
    return top.length ? top.map((h) => `${basename(h.f, ".md")} § ${cited.join(" ")} (${h.f})`).join(" or ") : undefined;
  };

  const findings: DeadAnchor[] = [];
  let citations = 0;
  let historical = 0;

  for (const rel of surfaces) {
    let text: string;
    try { text = readFileSync(join(root, rel), "utf8"); } catch { continue; }
    const { lines, historicalLines } = liveLines(text);
    historical += historicalLines;
    const here = anchorsFor(rel);
    const skillDir = /^skills\/([^/]+)\//.exec(rel)?.[1]?.toLowerCase();
    const isIsa = basename(rel).toLowerCase() === "isa.md";
    const crit = isIsa ? criterionStates(text) : new Map<string, { open: boolean; retired: boolean }>();
    // an ISA still scoping, marking or building, or a doc whose frontmatter says it is designed and not built
    const unbuilt = (isIsa && /^phase:\s*(?:scoping|marking|building)\b/m.test(text)) || /^status:.*\b(?:not built|unbuilt|planned|design only)\b/im.test(text.slice(0, 600));

    for (const { n, text: line } of lines) {
      const own = CRITERION.exec(line) ?? undefined;
      const rowId = ROW_ID.exec(line)?.[1];
      const state = own ? crit.get(own[2]) : rowId ? crit.get(rowId) : undefined;
      const hist = HISTORY_LINE.test(line) || state?.retired === true;
      const planned = unbuilt || state?.open === true || PLANNED_LINE.test(line);
      const note = (k: AnchorKind, ref: string, detail: string, suggest?: string) => {
        if (hist) { historical++; return; }
        findings.push({ kind: k, file: rel, line: n, ref, detail, suggest });
      };

      for (const c of extractSectionCites(line, n)) {
        const cited = words(c.section);
        if (cited.length === 0) continue;
        if (cited[0].length === 1 && !/\d/.test(cited[0])) continue; // "§ X": a placeholder, not a section
        if (/^20\d\d$/.test(cited[0])) continue; // "History.md § 2026-07": a dated log entry, not a heading
        const numeric = /^\d/.test(cited[0]);
        let targets: string[] | null = null; // null = prose, not a file citation
        let bare = false;
        if (c.name === null) {
          // "`RexDocs.md` § A, § B": a sign with no name of its own belongs to the file the line named
          if (resolves(cited, here)) { citations++; continue; }
          const inh = c.inheritNear ? c.inherit?.replace(/^~\/\.claude\//, "") : undefined;
          const inhFiles = inh ? (files.includes(inh) ? [inh] : byStem.get(stemOf(inh)) ?? []) : [];
          if (inhFiles.length) {
            citations++;
            if (!inhFiles.some((f) => resolves(cited, anchorsFor(f)))) note("section", c.raw, `${inhFiles.join(" / ")} has no heading "${c.section}"`, suggestSection(cited));
            continue;
          }
          bare = true;
        } else {
          const nm = c.name.replace(/\.md$/i, "");
          const lower = nm.toLowerCase();
          let cands = byStem.get(lower) ?? [];
          // a nickname that is the tail of exactly one file's name ("Backstop" for WritingStyleBackstop.md)
          if (!cands.length && lower.length >= 6) {
            const tails = [...byStem.entries()].filter(([st]) => st.endsWith(lower));
            if (tails.length === 1) cands = tails[0][1];
          }
          const explicit = /\.md$/i.test(c.name);
          // a path just before the name ("skills/Research/SKILL.md § X") names exactly that file
          const pathed = c.path && files.includes(c.path) ? [c.path] : null;
          if (pathed) cands = pathed;
          // a nickname ("Output format § Causes") is the citing file's own section when it carries the heading
          // (a capitalised name that is a real file's stem is a citation of that file, not a nickname: "Constitution § Routing"
          // written inside PREFERENCES.md must not pass on PREFERENCES's own Routing heading)
          if (!explicit && !pathed && (!cands.length || /^[a-z]/.test(nm)) && resolves(cited, here)) { citations++; continue; }
          // a prose word or nested sign inherits the file the line named earlier
          if (!explicit && !pathed && !cands.length && c.inherit && c.inheritNear) {
            const inh = c.inherit.replace(/^~\/\.claude\//, "");
            const inhFiles = files.includes(inh) ? [inh] : byStem.get(stemOf(inh)) ?? [];
            if (inhFiles.length) {
              citations++;
              if (!inhFiles.some((f) => resolves(cited, anchorsFor(f)))) note("section", c.raw, `${inhFiles.join(" / ")} has no heading "${c.section}"`, suggestSection(cited));
              continue;
            }
          }
          if (lower === "skill" && !pathed) {
            // "<Skill> SKILL.md § X": the skill named just before, else the citing skill
            const before = line.slice(0, line.indexOf("§")).trim().split(/\s+/);
            const prevWord = (before[before.length - 2] ?? "").replace(/[^A-Za-z0-9_]/g, "").toLowerCase();
            const want = byStem.get("skill")!.filter((f) => f.split("/")[1]?.toLowerCase() === prevWord);
            cands = want.length ? want : byStem.get("skill")!.filter((f) => f.split("/")[1]?.toLowerCase() === skillDir);
            if (!cands.length) continue;
          }
          if (cands.length) targets = cands;
          else if (explicit) {
            citations++;
            note("section", c.raw, `names ${c.name}, which exists nowhere in the live tree`);
            continue;
          } else bare = true; // a prose word, not a file name
        }
        citations++;
        if (bare) {
          // a bare § ("see § Context map") names no file, so it resolves when the heading exists in the citing file
          // or anywhere on a live surface; it is dead only when no surface carries it
          if (resolves(cited, here)) continue;
          if (numeric ? here.numbers.size === 0 : surfaces.some((f) => resolves(cited, anchorsFor(f)))) continue; // a bare number in a file with no numbered headings is prose ("Code § 632")
          note("section", c.raw, `no heading "${c.section}" in ${rel} or on any live surface`);
        } else if (!targets!.some((f) => resolves(cited, anchorsFor(f)))) {
          note("section", c.raw, `${targets!.map((f) => f).join(" / ")} has no heading "${c.section}"`, suggestSection(cited));
        }
      }

      for (const p of extractPathCites(line, n)) {
        citations++;
        const clean = p.path.replace(/\/$/, "");
        if (existsSync(join(root, clean))) continue;
        if (planned || OPTIONAL_PATH_LINE.test(line) || RUNTIME_PATH.test(clean)) { historical++; continue; }
        // relative to the citing skill (e.g. "hooks/stream.ts" inside a skill's SKILL.md) or to the citing file
        const skillRoot = /^(skills\/[^/]+)\//.exec(rel)?.[1];
        if (skillRoot && existsSync(join(root, skillRoot, clean))) continue;
        if (existsSync(join(root, dirname(rel), clean))) continue;
        // relative to a directory the same line changed into: `cd ../../skills/LifeOSHooks && test -f hooks/hooks.json`
        if ([...line.matchAll(/\bcd\s+([^\s&;|`'"]+)/g)].some((m) => existsSync(join(root, dirname(rel), m[1], clean)) || existsSync(join(root, m[1], clean)))) continue;
        const b = basename(clean);
        const same = files.filter((f) => basename(f) === b && f !== clean && !f.startsWith("Plugins/")).slice(0, 2);
        note("path", p.path, "no such path on disk", same.length ? same.join(" or ") : undefined);
      }

      for (const t of extractToolCites(line, n)) {
        citations++;
        if (toolNames.has(t.tool)) continue;
        if (planned || NAMING_LINE.test(line)) { historical++; continue; }
        // a tool cited by path is the path check's; here only bare names
        const near = toolByStem.get(t.tool.replace(/\.[^.]+$/, "").toLowerCase());
        note("tool", t.tool, "no tool file with this name in the live tree", near);
      }
    }
  }
  return { findings, surfaces: surfaces.length, citations, historical };
}
