#!/usr/bin/env bun
/**
 * TelosLinks — the typed links between TELOS items, and the one reader of them.
 * Concept and format: LIFEOS/DOCUMENTATION/Telos/TelosLinks.md
 *
 * An item in Mission, Problems, Goals, Challenges, Strategies or Projects may carry one annotation line directly
 * under it, an HTML comment holding its id and its links ("<!-- G0 -> solves: P7; helps: M0 -->"). Risks keep their own
 * heading form and their "- links:" line (TelosRisks.ts), where a TELOS id may carry a link word ("hurts:G2").
 * This file parses that into a small graph, holds the table of link words, and answers four questions:
 * is the graph well formed (check), what serves nothing and what nothing serves (focus), why does this exist (why),
 * and what are this item's links (show). It never writes TELOS.md: the pure text transforms here (freezeText,
 * setLinks) are applied by the Telos skill's Update tool, which owns the lock, the backup and the changelog line.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/TelosLinks.ts list [--json]            every link
 *   bun LIFEOS/TOOLS/TelosLinks.ts show <id> [--json]       one item, links out and in
 *   bun LIFEOS/TOOLS/TelosLinks.ts check [--json]           exit 1 on a dangling id, an illegal word, a duplicate id
 *   bun LIFEOS/TOOLS/TelosLinks.ts focus [--json]           the focus picture, one screen
 *   bun LIFEOS/TOOLS/TelosLinks.ts why <id> [--json]        the chain up to a goal and the mission
 *   bun LIFEOS/TOOLS/TelosLinks.ts words                    the link word table
 *
 * Overrides (tests): LIFEOS_TELOS_PATH, TELOS_LINKS_STATE.
 *
 * shortcut: only paragraph-form sections are read (one item per blank-line-separated paragraph); a section written
 * as a bullet list or as ID'd headings is reported by check as unread, upgrade when an install with that form wants links.
 *
 * @version 0.0.1.0
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getClaudeDir } from "./Paths";
import { invariant } from "./Invariant";
import { telosPath } from "./TelosRisks";
import { riskEnds } from "../CASSANDRA/Cassandra";

// ── kinds and words ──────────────────────────────────────────────────────────

export type Kind = "mission" | "problem" | "goal" | "challenge" | "strategy" | "project" | "risk";
/** want: a thing the principal wants (true) or a thing in the way (false). */
export const KINDS: Record<Kind, { prefix: string; section: string; want: boolean }> = {
  mission: { prefix: "M", section: "mission", want: true },
  problem: { prefix: "P", section: "problem", want: false },
  goal: { prefix: "G", section: "goal", want: true },
  challenge: { prefix: "C", section: "challenge", want: false },
  strategy: { prefix: "S", section: "strategy", want: true },
  project: { prefix: "PJ", section: "project", want: true },
  risk: { prefix: "R", section: "risk", want: false },
};
/** The six sections whose items are paragraphs; risks are read through TelosRisks. */
export const PARAGRAPH_KINDS: Kind[] = ["mission", "problem", "goal", "challenge", "strategy", "project"];

export const WORDS = ["delivers", "solves", "helps", "hurts"] as const;
export type Word = (typeof WORDS)[number];

const WANTED: Kind[] = ["mission", "goal", "strategy", "project"];
const pairs = (from: Kind[], to: Kind[]): Array<[Kind, Kind]> => from.flatMap((f) => to.map((t) => [f, t] as [Kind, Kind]));

/**
 * The link word table. A word joins only the kind pairs listed, and each word names the checks and views that read it;
 * a word nothing reads does not belong here (TelosLinks.test.ts "every word is used").
 */
export const VOCABULARY: Record<Word, { sign: 1 | -1; meaning: string; pairs: Array<[Kind, Kind]>; readBy: string[] }> = {
  delivers: {
    sign: 1, meaning: "this is how that gets done",
    pairs: [["project", "goal"], ["project", "strategy"], ["strategy", "goal"], ["goal", "mission"]],
    readBy: ["focus.projects", "focus.goals", "why"],
  },
  solves: {
    sign: 1, meaning: "this reduces a thing in the way",
    pairs: pairs(["goal", "strategy", "project"], ["problem", "challenge", "risk"]),
    readBy: ["focus.obstacles", "why"],
  },
  helps: {
    sign: 1, meaning: "makes it easier, without being how it gets done",
    pairs: pairs(["project", "strategy", "goal"], WANTED),
    readBy: ["focus.helpsOnly"],
  },
  hurts: {
    sign: -1, meaning: "drags on it or competes with it",
    pairs: pairs(["challenge", "risk", "goal", "strategy", "project"], WANTED),
    readBy: ["focus.conflicts"],
  },
};

export const isWord = (w: string): w is Word => (WORDS as readonly string[]).includes(w);
export const allowed = (word: Word, from: Kind, to: Kind): boolean => VOCABULARY[word].pairs.some(([f, t]) => f === from && t === to);

const ID_RE = /^(PJ|[MPGCSR])(\d+)$/;
export function kindOf(id: string): Kind | null {
  const m = id.match(ID_RE);
  if (!m) return null;
  return (Object.keys(KINDS) as Kind[]).find((k) => KINDS[k].prefix === m[1]) ?? null;
}

// ── the annotation line ─────────────────────────────────────────────────────

export interface Link { word: string; to: string }

/**
 * An item's annotation: one HTML comment on its own line, directly under the item, carrying the item's id and its
 * links: "<!-- G0 -> solves: P7; helps: M0 -->", "<!-- G0 -->" (id only), "<!-- G0 -> none -->" (no links, on purpose).
 * A comment, because every reader of TELOS.md already drops comments: the sweep of 27 readers on 2026-12-10 found a
 * visible "G0:" prefix shown twice in eight of them and a visible link line read as item text or as an item of its own.
 * The typed arrow "→" reads the same as "->", and a carriage return at the end of the line is ignored.
 */
const ANNOTATION = /^[ \t]*<!--[ \t]*((?:PJ|[MPGCSR])(?:0|[1-9]\d*))[ \t]*(?:(?:->|→)[ \t]*(.*?))?[ \t]*-->[ \t\r]*$/;
/** A comment line that looks meant as an annotation but cannot be read. It is reported, never silently dropped. */
// "(?<!-)->" so the "-->" that closes every comment is never read as an arrow.
const NEAR_MISS = /^[ \t]*<!--[ \t]*(?:[A-Za-z]{1,2}[ \t]*\d+\b|[^>]*?(?:(?<!-)->|→|=>)|[^>]*\b(?:delivers|solves|helps|hurts)[ \t]*:)/i;
/** A section's next-id line: the lowest number no item in the section has held. It travels with the file. */
const NEXT_ID = /^[ \t]*<!--[ \t]*next id:[ \t]*((?:PJ|[MPGCS])(\d+))[ \t]*-->[ \t\r]*$/;

export const isAnnotationLine = (line: string): boolean => ANNOTATION.test(line);
const isOurLine = (line: string): boolean => ANNOTATION.test(line) || NEXT_ID.test(line);
const isNearMiss = (line: string): boolean => !isOurLine(line) && NEAR_MISS.test(line);

export interface Annotation { id: string; links: Link[]; none: boolean; hasLinks: boolean; errors: string[] }

export function annotationOf(line: string): Annotation | null {
  const m = line.match(ANNOTATION);
  if (!m) return null;
  if (m[2] === undefined) return { id: m[1], links: [], none: false, hasLinks: false, errors: [] };
  const p = parseLinks(m[2]);
  return { id: m[1], links: p.links, none: p.none, hasLinks: true, errors: p.errors };
}

/** Remove every annotation and next-id line: the bytes a person wrote, with ours taken out. */
export function stripAnnotations(md: string): string {
  return md.split("\n").filter((l) => !isOurLine(l)).join("\n");
}

/** "solves: P7; helps: M0" → links. "none" → no links, on purpose. Malformed segments come back in errors. */
export function parseLinks(body: string): { links: Link[]; none: boolean; errors: string[] } {
  const text = body.trim();
  if (/^none$/i.test(text)) return { links: [], none: true, errors: [] };
  const links: Link[] = [];
  const errors: string[] = [];
  for (const seg of text.split(/[;|]/).map((s) => s.trim()).filter(Boolean)) {
    const m = seg.match(/^([A-Za-z]+)[ \t]*:[ \t]*(.+)$/);
    if (!m) { errors.push('cannot read "' + seg + '" (expected word: ID, ID)'); continue; }
    const ids = m[2].split(/[,\s]+/).filter(Boolean);
    if (ids.length === 0) errors.push('"' + seg + '" names no id');
    for (const to of ids) if (!links.some((l) => l.word === m[1].toLowerCase() && l.to === to)) links.push({ word: m[1].toLowerCase(), to });
  }
  if (links.length === 0 && errors.length === 0) errors.push(text ? 'no link can be read from "' + text + '"' : "the arrow is followed by nothing");
  return { links, none: false, errors };
}

/** The canonical link text: words in table order, ids in the order given. An empty list reads "none". */
export function formatLinks(links: Link[]): string {
  if (links.length === 0) return "none";
  const order = (w: string) => { const i = (WORDS as readonly string[]).indexOf(w); return i < 0 ? WORDS.length : i; };
  const words = [...new Set(links.map((l) => l.word))].sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  return words.map((w) => w + ": " + links.filter((l) => l.word === w).map((l) => l.to).join(", ")).join("; ");
}

/** The annotation line for an item: links=null writes the id alone. */
export function formatAnnotation(id: string, links: Link[] | null): string {
  return links === null ? "<!-- " + id + " -->" : "<!-- " + id + " -> " + formatLinks(links) + " -->";
}

// ── parsing TELOS.md ─────────────────────────────────────────────────────────

export type Status = "active" | "parked" | "dropped" | "achieved";
export interface Item {
  id: string;
  kind: Kind;
  text: string;
  /** The id is written in the file, so it holds still when items move. */
  explicit: boolean;
  status: Status;
  links: Link[];
  /** The item says on purpose that it has no links ("-> none"). */
  noLinks: boolean;
  /** The item's annotation says something about links: some, or none on purpose. */
  hasLinkLine: boolean;
  /** Where the item sits among its section's items, from 0. A written id that differs from it has been moved. */
  position: number;
  /** 1-based first and last line of the item in TELOS.md (its annotation line included). */
  line: number;
  endLine: number;
  /** The item has an annotation line, or one that looks meant as one: freeze leaves it alone. */
  annotated: boolean;
}
export interface Graph {
  items: Item[];
  byId: Map<string, Item>;
  /** Parse-level problems: a malformed annotation, a duplicate id, an annotation with no item above it. */
  problems: string[];
}

/**
 * An item's status, by the summary generator's rules for goals (GenerateTelosSummary.ts parseGoals): an explicit marker
 * only, never prose. Markers: a leading [DROPPED…] tag; an UPPERCASE token no "not"/"un" negates; a bracketed tag; a
 * "Status:" field; a ✅ or [x] for achieved.
 */
export function statusOf(text: string): Status {
  const upper = (tokens: string[]) => tokens.some((tok) => {
    const re = new RegExp("(^|[^A-Za-z])([Nn][Oo][Tt]\\s+|[Uu][Nn])?" + tok + "(?![A-Za-z])", "g");
    for (const m of text.matchAll(re)) if (!m[2]) return true;
    return false;
  });
  const status = text.match(/(?:^|[\s*])status\s*:\s*\**\s*([A-Za-z ]+)/i)?.[1].trim().toLowerCase().replace(/\s+/g, "") ?? null;
  if (/^\[DROPPED\b/i.test(text) || (status && ["dropped", "retired", "abandoned", "cancelled", "canceled"].includes(status)) ||
      upper(["DROPPED", "RETIRED", "ABANDONED", "CANCELLED", "CANCELED"])) return "dropped";
  if (status && ["completed", "complete", "done", "achieved"].includes(status)) return "achieved";
  if (status && ["deferred", "paused", "blocked", "onhold", "parked"].includes(status)) return "parked";
  if (/(?:^|[\s(—–-])(?:✅|\[[xX]\])/.test(text) || upper(["ACHIEVED", "COMPLETED", "DONE", "SHIPPED", "FINISHED"])) return "achieved";
  if (/\[(?:PARKED|DEFERRED|PAUSED|BLOCKED|ON HOLD)\b[^\]]*\]/i.test(text) || upper(["PARKED", "DEFERRED", "PAUSED", "BLOCKED"])) return "parked";
  return "active";
}

/** The same normalization the summary generator uses for an H2 title, then singular. */
function sectionKey(heading: string): string {
  return heading.replace(/\s*\(.*\)\s*$/, "").replace(/\s+[—–-]\s+.*$/, "").trim().toLowerCase().replace(/ies$/, "y").replace(/s$/, "");
}

/** Blank out HTML comments, keeping every newline so line numbers hold; our lines and near misses are kept as written. */
function blankComments(md: string): string[] {
  const raw = md.split("\n");
  const blanked = md.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, "")).split("\n");
  return blanked.map((l, i) => (isOurLine(raw[i]) || isNearMiss(raw[i]) ? raw[i] : l));
}

const isScaffolding = (line: string): boolean => {
  const l = line.trim();
  return l === "" || /^-{3,}$/.test(l) || l.startsWith(">") || /^#{1,6}\s/.test(l) || /^[*_].*[*_]$/.test(l) ||
    /^\|.*\|$/.test(l) || /^\|?[\s:|-]+\|?$/.test(l);
};
const isPlaceholder = (p: string): boolean => /\(sample\b/i.test(p) || /^\[[^\]]*\]$/.test(p.trim());

interface Para { lines: string[]; start: number }

function paragraphs(lines: string[], from: number, to: number): Para[] {
  const out: Para[] = [];
  let cur: Para | null = null;
  for (let i = from; i < to; i++) {
    if (lines[i].trim() === "" || NEXT_ID.test(lines[i])) { if (cur) out.push(cur); cur = null; continue; }
    (cur ??= { lines: [], start: i }).lines.push(lines[i]);
  }
  if (cur) out.push(cur);
  return out;
}

/** Is this paragraph (our lines set aside) an item, by the summary generator's own rules? */
export function isItemText(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && !/^-{3,}$/.test(t) && !t.startsWith("#") && !t.split("\n").every(isScaffolding) && !isPlaceholder(t);
}

/** An item written with its id in the text ("- **G0**: …", "### G0: …"): the summary generator reads those ids itself. */
const TYPED = /^(?:[-*]\s+\**|#{2,4}\s+\**)(?:PJ|[MPGCSR])\d+\**\s*:/;

/**
 * Ids for a section's items in file order: an item whose annotation writes its id keeps it; with no written ids at
 * all the ids are positional, exactly as the summary generator has always numbered ID-less prose; otherwise an
 * unannotated item takes the next number above the highest written one. The generator calls this too, so there is one rule.
 */
export function assignIds(written: Array<string | null>, prefix: string): Array<{ id: string; explicit: boolean }> {
  const nums = written.map((w) => (w && w.startsWith(prefix) && /^(?:0|[1-9]\d*)$/.test(w.slice(prefix.length)) ? Number(w.slice(prefix.length)) : null));
  const have = nums.filter((n): n is number => n !== null);
  let next = have.length ? Math.max(...have) + 1 : 0;
  return nums.map((n, i) => (n !== null ? { id: prefix + n, explicit: true } : { id: prefix + (have.length ? next++ : i), explicit: false }));
}

export interface Section { kind: Kind; heading: number; end: number; next: number | null; nextLine: number | null }

export function parseTelos(source: string): Graph & { sections: Section[] } {
  const md = source.replace(/\r\n/g, "\n");
  const lines = blankComments(md);
  const items: Item[] = [];
  const problems: string[] = [];
  const sections: Section[] = [];
  const heads: Array<{ key: string; line: number }> = [];
  lines.forEach((l, i) => { const m = l.match(/^##\s+(.+?)\s*$/); if (m) heads.push({ key: sectionKey(m[1]), line: i }); });

  for (const kind of PARAGRAPH_KINDS) {
    const h = heads.find((x) => x.key === KINDS[kind].section);
    if (!h) continue;
    const end = heads.find((x) => x.line > h.line)?.line ?? lines.length;
    const prefix = KINDS[kind].prefix;
    let next: number | null = null, nextLine: number | null = null;
    for (let i = h.line + 1; i < end; i++) {
      const m = lines[i].match(NEXT_ID);
      if (!m) continue;
      if (!m[1].startsWith(prefix) || !/^\d+$/.test(m[1].slice(prefix.length))) problems.push("line " + (i + 1) + ": the next-id line names " + m[1] + " in the " + KINDS[kind].section + " section");
      else { next = Number(m[1].slice(prefix.length)); nextLine = i; }
    }
    sections.push({ kind, heading: h.line, end, next, nextLine });
    const paras: Array<Para & { text: string; anns: Annotation[] }> = [];
    for (const p of paragraphs(lines, h.line + 1, end)) {
      const anns = p.lines.map(annotationOf).filter((a): a is Annotation => a !== null);
      p.lines.forEach((l, k) => { if (isNearMiss(l)) problems.push("line " + (p.start + k + 1) + ": looks like an annotation but cannot be read: " + l.trim()); });
      const text = p.lines.filter((l) => !isOurLine(l) && !isNearMiss(l)).join("\n");
      if (!isItemText(text)) {
        for (const a of anns) problems.push(a.id + ": the annotation on line " + (p.start + 1) + " has no item directly above it");
        continue;
      }
      paras.push({ ...p, text, anns });
    }
    if (paras.some((p) => TYPED.test(p.text))) {
      if (paras.some((p) => p.anns.length)) problems.push("section " + KINDS[kind].section + ": its items carry ids in their text, so annotations there are not read");
      continue;
    }
    const ids = assignIds(paras.map((p) => p.anns[0]?.id ?? null), prefix);
    paras.forEach((p, i) => {
      const a = p.anns[0];
      const id = ids[i].id;
      if (a && !ids[i].explicit) problems.push(a.id + ": the annotation on line " + (p.start + p.lines.length) + " sits in the " + KINDS[kind].section + " section, whose ids start with " + prefix);
      for (const e of a?.errors ?? []) problems.push(id + ": " + e);
      if (p.anns.length > 1) problems.push(id + ": more than one annotation line");
      const last = p.lines[p.lines.length - 1];
      if (a && !ANNOTATION.test(last)) problems.push(id + ": the annotation is not the last line of the item");
      const body = p.text.replace(/^\s*[-*+]\s+/, "").replace(/\s*\n\s*/g, " ").replace(/\s+/g, " ").trim();
      const explicit = ids[i].explicit;
      items.push({
        id, kind, text: body, explicit, status: statusOf(body),
        links: explicit ? a!.links : [], noLinks: !!a?.none, hasLinkLine: !!a?.hasLinks, position: i,
        line: p.start + 1, endLine: p.start + p.lines.length,
        annotated: p.anns.length > 0 || p.lines.some(isNearMiss),
      });
    });
    const high = Math.max(-1, ...items.filter((it) => it.kind === kind && it.explicit).map((it) => Number(it.id.slice(prefix.length))));
    if (next !== null && next <= high) problems.push("section " + KINDS[kind].section + ": the next-id line says " + prefix + next + " but " + prefix + high + " is already written");
  }

  // Risks: heading-form items the risk register owns, read through Cassandra; a TELOS id in a risk's links line may carry a link word.
  riskEnds(md).forEach((r, i) => {
    items.push({ id: r.id, kind: "risk", text: r.title, explicit: true, status: "active", links: r.links, noLinks: false, hasLinkLine: r.links.length > 0, position: i, line: r.line, endLine: r.line, annotated: true });
  });

  const byId = new Map<string, Item>();
  for (const it of items) {
    if (byId.has(it.id)) problems.push(it.id + ": the id is written on two items (lines " + byId.get(it.id)!.line + " and " + it.line + ")");
    else byId.set(it.id, it);
  }
  return { items, byId, problems, sections };
}

export function readGraph(path: string = telosPath()): Graph {
  if (!existsSync(path)) return { items: [], byId: new Map(), problems: [] };
  return parseTelos(readFileSync(path, "utf8"));
}

// ── check ────────────────────────────────────────────────────────────────────

export interface CheckResult {
  /** Wrong: a dangling id, a word outside the table, a word between the wrong kinds, a link on an item with no written id, a duplicate id. */
  errors: string[];
  /** Active items with neither links nor "-> none". */
  unlinked: string[];
  /** Items whose written id no longer equals their place in the section: a reader that still numbers by position shows another number. */
  moved: string[];
}

export function check(g: Graph): CheckResult {
  const errors = [...g.problems];
  for (const it of g.items) {
    if (it.links.length && !it.explicit) errors.push(it.id + ": has links but no written id; write the ids first (freeze)");
    for (const l of it.links) {
      const to = g.byId.get(l.to);
      if (!isWord(l.word)) { errors.push(it.id + ": \"" + l.word + "\" is not a link word (" + WORDS.join(", ") + ")"); continue; }
      if (!to) { errors.push(it.id + ": " + l.word + " " + l.to + " points at an id that does not exist"); continue; }
      if (!to.explicit) errors.push(it.id + ": " + l.word + " " + l.to + " points at an item with no written id");
      if (l.to === it.id) errors.push(it.id + ": links to itself");
      else if (!allowed(l.word, it.kind, to.kind)) errors.push(it.id + ": " + l.word + " cannot join a " + it.kind + " to a " + to.kind + " (" + l.to + ")");
    }
  }
  const linking = g.items.some((it) => it.hasLinkLine);
  const unlinked = linking
    ? g.items.filter((it) => it.kind !== "risk" && it.status === "active" && !it.hasLinkLine).map((it) => it.id)
    : [];
  const moved = g.items.filter((it) => it.kind !== "risk" && it.explicit && it.id !== KINDS[it.kind].prefix + it.position).map((it) => it.id);
  return { errors, unlinked, moved };
}

// ── focus ────────────────────────────────────────────────────────────────────

export interface Focus {
  /** Active projects that deliver no active goal or strategy. */
  projects: Item[];
  /** Of those, the ones that only help something. */
  helpsOnly: Array<{ from: string; to: string }>;
  /** Active goals no active project or strategy delivers. */
  goals: Item[];
  /** Active challenges and problems no active item solves. */
  obstacles: Item[];
  /** Links from an active item to a parked, dropped or achieved one. */
  stale: Array<{ from: string; word: string; to: string; status: Status }>;
  /** An active wanted item that hurts another active wanted item. */
  conflicts: Array<{ from: string; to: string }>;
}

export function focus(g: Graph): Focus {
  const active = (id: string) => g.byId.get(id)?.status === "active";
  const valid = (it: Item) => it.links.filter((l) => isWord(l.word) && g.byId.has(l.to) && allowed(l.word as Word, it.kind, g.byId.get(l.to)!.kind));
  const live = g.items.filter((it) => it.status === "active");
  const incoming = (id: string, word: Word) => live.some((it) => valid(it).some((l) => l.word === word && l.to === id));

  const projects = live.filter((it) => it.kind === "project" && !valid(it).some((l) => l.word === "delivers" && active(l.to)));
  const helpsOnly = projects.flatMap((it) => valid(it).filter((l) => l.word === "helps" && active(l.to)).map((l) => ({ from: it.id, to: l.to })));
  const goals = live.filter((it) => it.kind === "goal" && !incoming(it.id, "delivers"));
  const obstacles = live.filter((it) => (it.kind === "challenge" || it.kind === "problem") && !incoming(it.id, "solves"));
  const stale = live.flatMap((it) => valid(it).filter((l) => !active(l.to)).map((l) => ({ from: it.id, word: l.word, to: l.to, status: g.byId.get(l.to)!.status })));
  const conflicts = live.filter((it) => KINDS[it.kind].want)
    .flatMap((it) => valid(it).filter((l) => l.word === "hurts" && active(l.to)).map((l) => ({ from: it.id, to: l.to })));
  return { projects, helpsOnly, goals, obstacles, stale, conflicts };
}

/** The focus picture in one line for a digest, ids only; null when no links are written yet. */
export function focusLine(g: Graph, f: Focus = focus(g)): string | null {
  if (!g.items.some((it) => it.hasLinkLine)) return null;
  const ids = (xs: Array<{ id: string }>) => xs.map((x) => x.id).join(", ");
  const parts = [
    f.projects.length ? "serves nothing " + ids(f.projects) : "",
    f.goals.length ? "nothing delivers " + ids(f.goals) : "",
    f.obstacles.length ? "nothing solves " + ids(f.obstacles) : "",
    f.conflicts.length ? "pulling against each other " + f.conflicts.map((c) => c.from + "→" + c.to).join(", ") : "",
    f.stale.length ? "leaning on inactive items " + f.stale.map((s) => s.from + "→" + s.to).join(", ") : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "every project serves a goal and every goal and obstacle is answered";
}

const short = (s: string, n = 60) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…");

/** The focus picture on one screen: each list capped, with what was left out counted. */
export function renderFocus(g: Graph, f: Focus = focus(g), cap = 5): string[] {
  const linked = g.items.some((it) => it.hasLinkLine);
  if (!linked) return ["No links written yet, so there is nothing to check."];
  const out: string[] = [];
  const list = (title: string, rows: string[]) => {
    out.push(title + ": " + rows.length);
    for (const r of rows.slice(0, cap)) out.push("  " + r);
    if (rows.length > cap) out.push("  +" + (rows.length - cap) + " more");
  };
  const row = (it: Item) => it.id + "  " + short(it.text);
  out.push("SERVES NOTHING");
  list("Projects that deliver no goal or strategy", f.projects.map((it) => {
    const h = f.helpsOnly.filter((x) => x.from === it.id).map((x) => x.to);
    return row(it) + (h.length ? "  (only helps " + h.join(", ") + ")" : "");
  }));
  out.push("NOTHING SERVES");
  list("Goals nothing delivers", f.goals.map(row));
  list("Challenges and problems nothing solves", f.obstacles.map(row));
  if (f.conflicts.length) list("Pulling against each other", f.conflicts.map((c) => c.from + " hurts " + c.to));
  if (f.stale.length) list("Leaning on something no longer active", f.stale.map((s) => s.from + " " + s.word + " " + s.to + " (" + s.status + ")"));
  return out;
}

// ── why ──────────────────────────────────────────────────────────────────────

export interface Why { id: string; chains: string[][]; reachesMission: boolean; reachesGoal: boolean }

/** Every chain from an item upward through delivers and solves links, each as a list of "A word B" steps. */
export function why(g: Graph, id: string): Why | null {
  const start = g.byId.get(id);
  if (!start) return null;
  const chains: string[][] = [];
  let reachesMission = start.kind === "mission";
  let reachesGoal = start.kind === "goal";
  const walk = (it: Item, path: string[], seen: Set<string>) => {
    const ups = it.links.filter((l) => (l.word === "delivers" || l.word === "solves") && g.byId.has(l.to) && !seen.has(l.to));
    if (ups.length === 0) { if (path.length) chains.push(path); return; }
    for (const l of ups) {
      const to = g.byId.get(l.to)!;
      if (to.kind === "mission") reachesMission = true;
      if (to.kind === "goal") reachesGoal = true;
      walk(to, [...path, it.id + " " + l.word + " " + to.id], new Set([...seen, l.to]));
    }
  };
  walk(start, [], new Set([id]));
  return { id, chains, reachesMission, reachesGoal };
}

export function renderWhy(g: Graph, id: string): string[] {
  const w = why(g, id);
  if (!w) return ["No TELOS item has the id " + id + "."];
  const it = g.byId.get(id)!;
  const out = [it.id + "  " + short(it.text, 90)];
  if (w.chains.length === 0) {
    out.push(it.kind === "mission" ? "This is the mission." : "No chain: " + id + " has no delivers or solves link.");
    return out;
  }
  for (const c of w.chains) out.push("  " + c.join("  →  "));
  if (!w.reachesMission) out.push("None of these chains reaches the mission.");
  return out;
}

// ── text transforms (applied by the Update tool, which owns the write) ───────

const toLf = (md: string) => ({ lf: md.replace(/\r\n/g, "\n"), crlf: md.includes("\r\n") });
const back = (md: string, crlf: boolean) => (crlf ? md.replace(/\n/g, "\r\n") : md);

/** Is a comment left open at the end of line \`end\` (1-based) of this item? Then nothing may be inserted after it. */
function openComment(lines: string[], start: number, end: number): boolean {
  const block = lines.slice(start - 1, end).join("\n");
  return (block.match(/<!--/g) ?? []).length > (block.match(/-->/g) ?? []).length;
}

/**
 * Write an id in an annotation line under every item that has none, in the sections named (all six when none are).
 * A section with no written ids gets each item's current positional id, so every existing reference keeps pointing at
 * the same item. Otherwise a new item takes the section's next-id number, which the section keeps on its own line, so a
 * number once used is never issued again, even after an item is deleted by hand. An item with an annotation, or a
 * line that looks meant as one, is left alone; the check reports it.
 */
export function freezeText(source: string, opts: { kinds?: Kind[] } = {}): { next: string; written: string[]; skipped: string[] } {
  const { lf: md, crlf } = toLf(source);
  const g = parseTelos(md);
  const lines = md.split("\n");
  const want = new Set(opts.kinds ?? PARAGRAPH_KINDS);
  // Only written ids are taken: an unwritten item's id is a provisional position, about to be replaced.
  const taken = new Set(g.items.filter((it) => it.explicit).map((it) => it.id));
  const ids = new Map<Item, string>();
  const skipped: string[] = [];
  const markers: Array<{ at: number; replace: boolean; text: string }> = [];
  for (const sec of g.sections) {
    if (!want.has(sec.kind)) continue;
    const all = g.items.filter((it) => it.kind === sec.kind);
    const p = KINDS[sec.kind].prefix;
    const written = all.filter((it) => it.explicit).map((it) => Number(it.id.slice(p.length)));
    const firstFreeze = written.length === 0 && sec.next === null;
    let next = Math.max(sec.next ?? 0, written.length ? Math.max(...written) + 1 : 0, firstFreeze ? all.length : 0);
    for (const it of all) {
      if (it.explicit || it.annotated) { if (!it.explicit) skipped.push(it.id); continue; }
      if (openComment(lines, it.line, it.endLine)) { skipped.push(it.id); continue; }
      let id = firstFreeze ? it.id : p + next++;
      while (taken.has(id) && !firstFreeze) id = p + next++;
      ids.set(it, id);
      taken.add(id);
    }
    if (ids.size === 0 && written.length === 0) continue;
    const top = Math.max(next, ...[...ids.values()].filter((v) => v.startsWith(p) && kindOf(v) === sec.kind).map((v) => Number(v.slice(p.length)) + 1), written.length ? Math.max(...written) + 1 : 0);
    const text = "<!-- next id: " + p + top + " -->";
    if (sec.nextLine !== null) { if (lines[sec.nextLine].trim() !== text) markers.push({ at: sec.nextLine, replace: true, text }); }
    else {
      let at = sec.heading + 1;
      while (at < sec.end && /^\s*<!--\s*updated:/.test(lines[at])) at++;
      markers.push({ at, replace: false, text });
    }
  }
  const edits: Array<{ at: number; replace: boolean; text: string }> = [
    ...[...ids].map(([it, id]) => ({ at: it.endLine, replace: false, text: formatAnnotation(id, null) })),
    ...markers,
  ].sort((a, b) => b.at - a.at || (a.replace ? -1 : 1));
  for (const e of edits) lines.splice(e.at, e.replace ? 1 : 0, e.text);
  const next = lines.join("\n");
  const after = parseTelos(next);
  invariant(after.items.length === g.items.length, "freeze changed the number of items");
  g.items.forEach((it, i) => {
    invariant(after.items[i].text === it.text, "freeze changed the text of an item");
    invariant(after.items[i].id === (ids.get(it) ?? it.id), "freeze gave " + it.id + " an unexpected id");
  });
  invariant(stripAnnotations(next) === stripAnnotations(md), "freeze changed bytes outside annotation and next-id lines");
  return { next: back(next, crlf), written: [...ids.values()], skipped };
}

/** Set several items' links at once; each value is link text ("solves: P7; helps: M0"), "none", or "" to clear. */
export function applyLinks(md: string, byId: Record<string, string>): { next: string; errors: string[] } {
  let next = md;
  const errors: string[] = [];
  for (const [id, text] of Object.entries(byId)) {
    if (typeof text !== "string") { errors.push(id + ": the link text must be a string"); continue; }
    const p = text.trim() === "" ? null : parseLinks(text);
    if (p?.errors.length) { errors.push(...p.errors.map((e) => id + ": " + e)); continue; }
    try { next = setLinks(next, id, p === null ? null : p.links); } catch (e) { errors.push((e as Error).message.replace(/^Invariant violation:\s*/i, "")); }
  }
  // Every problem on an item this write touched blocks it, old or new: a write never lands on a broken item.
  const touched = Object.keys(byId);
  for (const e of check(parseTelos(next)).errors) if (touched.some((id) => e.startsWith(id + ":"))) errors.push(e);
  return { next, errors: [...new Set(errors)] };
}

/** Set or clear one item's links. links=null leaves the id alone with no link text; an empty list writes "-> none". */
export function setLinks(source: string, id: string, links: Link[] | null): string {
  const { lf: md, crlf } = toLf(source);
  const g = parseTelos(md);
  const it = g.byId.get(id);
  invariant(!!it, "no TELOS item has the id " + id);
  invariant(it!.kind !== "risk", "a risk's links live on its own links line (TelosRisks)");
  invariant(it!.explicit, id + " has no written id; write the ids first (freeze)");
  invariant(g.items.filter((x) => x.id === id).length === 1, id + " is written on two items; fix that first");
  const lines = md.split("\n");
  const at = it!.endLine - 1;
  invariant(annotationOf(lines[at])?.id === id, "the annotation for " + id + " is not the last line of its item");
  lines[at] = formatAnnotation(id, links);
  const next = lines.join("\n");
  invariant(parseTelos(next).byId.get(id)?.text === it!.text, "link write changed the text of " + id);
  invariant(stripAnnotations(next) === stripAnnotations(md), "link write changed bytes outside annotation lines");
  return back(next, crlf);
}

// ── drift: an id whose words were replaced wholesale ─────────────────────────

export interface Snapshot { items: Record<string, string> }
/** The drift snapshot lives beside the live TELOS file's state; a check of another file keeps none unless told where. */
export const statePath = (): string | null =>
  process.env.TELOS_LINKS_STATE ?? (process.env.LIFEOS_TELOS_PATH ? null : join(getClaudeDir(), "LIFEOS/MEMORY/STATE/telos-links/ids.json"));

const STOP = new Set(["the", "and", "for", "not", "with", "that", "this", "from", "into", "our", "all", "are", "was", "but", "its", "has", "have", "per", "via", "get", "out", "too", "any"]);
const wordSet = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)));

/** Ids whose text shares under a third of its words with what the id named at the last check. Asked once, never a change. */
export function drift(g: Graph, snap: Snapshot | null): string[] {
  if (!snap) return [];
  const out: string[] = [];
  for (const it of g.items) {
    const before = snap.items[it.id];
    if (!it.explicit || before === undefined) continue;
    const a = wordSet(before), b = wordSet(it.text);
    if (a.size === 0 || b.size === 0) continue;
    const shared = [...a].filter((w) => b.has(w)).length;
    if (shared / Math.min(a.size, b.size) < 1 / 3) out.push(it.id);
  }
  return out;
}

/** The snapshot after this check. The question is asked once; the next check compares against what the id names now. */
export function nextSnapshot(g: Graph): Snapshot {
  const items: Record<string, string> = {};
  for (const it of g.items) if (it.explicit) items[it.id] = it.text;
  return { items };
}

export function readSnapshot(path: string | null = statePath()): Snapshot | null {
  if (!path) return null;
  try { return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Snapshot) : null; } catch { return null; }
}
export function writeSnapshot(s: Snapshot, path: string | null = statePath()): void {
  if (!path) return;
  invariant(Object.values(s.items).every((t) => typeof t === "string"), "snapshot items are text");
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, path);
}

// ── CLI ──────────────────────────────────────────────────────────────────────

function main(argv: string[]): number {
  const json = argv.includes("--json");
  const [cmd, arg] = argv.filter((a) => !a.startsWith("--"));
  const g = readGraph();
  const print = (v: unknown, lines: string[]) => console.log(json ? JSON.stringify(v, null, 2) : lines.join("\n"));
  switch (cmd) {
    case "words":
      print(VOCABULARY, WORDS.map((w) => w.padEnd(9) + (VOCABULARY[w].sign > 0 ? "+ " : "- ") + VOCABULARY[w].meaning));
      return 0;
    case "list": {
      const rows = g.items.flatMap((it) => it.links.map((l) => ({ from: it.id, word: l.word, to: l.to })));
      print(rows, rows.length ? rows.map((r) => r.from + " " + r.word + " " + r.to) : ["No links written yet."]);
      return 0;
    }
    case "show": {
      const it = arg ? g.byId.get(arg) : undefined;
      if (!it) { console.error("No TELOS item has the id " + (arg ?? "(none given)") + "."); return 1; }
      const into = g.items.flatMap((x) => x.links.filter((l) => l.to === it.id).map((l) => ({ from: x.id, word: l.word })));
      print({ ...it, in: into }, [
        it.id + " (" + it.kind + ", " + it.status + ")  " + short(it.text, 90),
        ...it.links.map((l) => "  " + l.word + " " + l.to + "  " + short(g.byId.get(l.to)?.text ?? "(no such item)", 60)),
        ...(it.noLinks ? ["  no links, on purpose"] : []),
        ...into.map((l) => "  ← " + l.from + " " + l.word + " this"),
      ]);
      return 0;
    }
    case "check": {
      const c = check(g);
      const snap = readSnapshot();
      const flagged = drift(g, snap);
      if (g.items.some((it) => it.explicit && it.kind !== "risk")) writeSnapshot(nextSnapshot(g));
      print({ ...c, drift: flagged }, [
        ...c.errors.map((e) => "✗ " + e),
        ...flagged.map((id) => "? " + id + " now reads very differently from what it named at the last check. Same item reworded, or a new one that needs a new id? (Asked once.)"),
        ...(c.unlinked.length ? ["Active items with no links yet: " + c.unlinked.join(", ")] : []),
        ...(c.moved.length ? ["Moved since their id was written (pages that number by position show another number): " + c.moved.join(", ")] : []),
        c.errors.length ? c.errors.length + " link error(s)" : "Links are well formed (" + g.items.reduce((n, it) => n + it.links.length, 0) + " links, " + g.items.length + " items)",
      ]);
      return c.errors.length ? 1 : 0;
    }
    case "focus": {
      const f = focus(g);
      const ids = (xs: Item[]) => xs.map((x) => x.id);
      print({ projects: ids(f.projects), helpsOnly: f.helpsOnly, goals: ids(f.goals), obstacles: ids(f.obstacles), stale: f.stale, conflicts: f.conflicts }, renderFocus(g, f));
      return 0;
    }
    case "why": {
      if (!arg) { console.error("usage: why <id>"); return 2; }
      print(why(g, arg), renderWhy(g, arg));
      return g.byId.has(arg) ? 0 : 1;
    }
    default:
      console.error("usage: TelosLinks.ts list | show <id> | check | focus | why <id> | words  [--json]");
      return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
