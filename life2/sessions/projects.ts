/**
 * Project state reader: PROJECT.md frontmatter, Milestones ladder, Change History.
 *
 * Reads only `<projects>/<slug>/PROJECT.md` under the user root, where `<projects>` is the profile's
 * projects folder (`<vault.prefix>/40_PROJECTS` in the vault layout, `PROJECTS` in the native layout). Never throws on malformed content: a bad table gives
 * `ladder_state: "unreadable"`. No YAML library.
 * Port of the reference implementation's project reader; goldens pin the behaviour.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { DEFAULT_VAULT_PREFIX } from "../lib/profile.ts";

export const STATUSES = ["todo", "doing", "done", "blocked", "dropped"] as const;
export const KNOWN_AGENTS = ["Claude Code", "Claude.ai", "ChatGPT", "Codex", "Antigravity", "Hermes", "Operator"] as const;
/**
 * agentsview stores a project name as parser.NormalizeName(project): every "-" becomes "_"
 * (internal/parser/project.go). Slugs and exported project values are compared in that form.
 */
export const normalizeName = (s: string): string => s.replaceAll("-", "_");

/** The folder that holds one folder per project, inside the vault prefix (vault layout). */
export const PROJECTS_DIR = "40_PROJECTS";

/** Default projects folder relative to the user root: the vault layout with the neutral vault name. */
export const DEFAULT_PROJECTS_REL = `${DEFAULT_VAULT_PREFIX}/${PROJECTS_DIR}`;

/** `<userRoot>/<projects>`, where `projects` is relative to the user root and uses "/" separators. */
export const projectsBase = (userRoot: string, projects: string = DEFAULT_PROJECTS_REL): string =>
  join(userRoot, ...projects.split("/").filter(Boolean));

/** The last segment of the projects folder, for messages. */
export const projectsLabel = (projects: string): string => basename(projects.replace(/\/+$/, "")) || projects;

export const SYSTEM = "System";
export const UNASSIGNED = "Unassigned";

const MILESTONE_HEADER = ["ID", "Stage", "Milestone", "Done when", "Status", "Date"];
const STAGES = ["Build", "Ship", "Run"];
const FILL_IN = "[FILL-IN: milestone ladder]";
const ID_RE = /^M-[A-Z]{2,4}-\d{2,}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface Milestone {
  id: string;
  stage: string;
  title: string;
  status: string;
  /** The Status cell carries an `[INFERRED` marker. */
  unverified: boolean;
  date: string | null;
}

export interface HistoryRow {
  date: string;
  agent: string;
  text: string;
}

export interface Project {
  slug: string;
  /** The first `# ` heading, else the slug. */
  name: string;
  status: string;
  /** Frontmatter `repo:`, or null. */
  repo: string | null;
  /** Frontmatter `sensitivity:`, or null. */
  sensitivity: string | null;
  /** Frontmatter `context_node:`, or null. */
  context_node: string | null;
  updated: string | null;
  /** Frontmatter `repos:` (`owner/name`), the GitHub repositories whose work counts for this project. */
  repos: string[];
  /** Frontmatter `drive_folders:`, folder names whose sessions (for example Cowork) count for this project. */
  drive_folders: string[];
  work_paths: string[];
  match_keywords: string[];
  ladder_state: "ok" | "fill-in" | "none" | "unreadable";
  milestones: Milestone[];
  change_history: HistoryRow[];
  current_status: string;
  next_actions: string[];
}

type FmValue = string | string[];

function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]!))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function unquote(value: string): string {
  value = value.trim();
  if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
    const inner = value.slice(1, -1);
    return value[0] === "'" ? inner.replaceAll("''", "'") : inner;
  }
  return value;
}

function splitInline(body: string): string[] {
  const items: string[] = [];
  let buf = "";
  let quote: string | null = null;
  for (const ch of body) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
    } else if (ch === ",") {
      items.push(buf);
      buf = "";
    } else {
      buf += ch;
    }
  }
  items.push(buf);
  return items.filter((i) => i.trim() !== "").map(unquote);
}

function normaliseNewlines(text: string): string {
  return text.replace(/^﻿/, "").replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** Scalar keys and lists (block and inline) from the leading --- block. */
export function parseFrontmatter(text: string): Record<string, FmValue> {
  const lines = normaliseNewlines(text).split("\n");
  if (lines.length === 0 || lines[0]!.trim() !== "---") return {};
  let end = -1;
  for (let i = 1; i < lines.length; i++)
    if (lines[i]!.trim() === "---") {
      end = i;
      break;
    }
  if (end < 0) return {};
  const data: Record<string, FmValue> = {};
  let i = 1;
  while (i < end) {
    const line = lines[i]!;
    i++;
    if (line.trim() === "" || " \t#".includes(line[0]!) || !line.includes(":")) continue;
    const at = line.indexOf(":");
    const key = line.slice(0, at).trim();
    const raw = stripComment(line.slice(at + 1)).trim();
    if (raw.startsWith("[") && raw.endsWith("]")) {
      data[key] = splitInline(raw.slice(1, -1));
    } else if (raw === "") {
      const items: string[] = [];
      while (i < end && (/^[ \t]/.test(lines[i]!) || lines[i]!.trimStart().startsWith("- "))) {
        const stripped = stripComment(lines[i]!).trim();
        i++;
        if (stripped.startsWith("- ")) items.push(unquote(stripped.slice(2)));
      }
      data[key] = items.length ? items : "";
    } else {
      data[key] = unquote(raw);
    }
  }
  return data;
}

function asList(value: FmValue | undefined): string[] {
  if (Array.isArray(value)) return value.filter((v) => v);
  return typeof value === "string" && value ? [value] : [];
}

function asString(value: FmValue | undefined): string {
  return typeof value === "string" ? value : "";
}

function sections(lines: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      current = [];
      out.set(line.slice(3).trim(), current);
    } else if (current) {
      current.push(line);
    }
  }
  return out;
}

function splitRow(line: string): string[] {
  let cells = line.trim().split("|").map((c) => c.trim());
  if (cells.length && cells[0] === "") cells = cells.slice(1);
  if (cells.length && cells[cells.length - 1] === "") cells = cells.slice(0, -1);
  return cells;
}

const tableLines = (section: string[]): string[] => section.filter((ln) => ln.trimStart().startsWith("|"));

interface Ladder {
  state: Project["ladder_state"];
  milestones: Milestone[];
}

function parseLadder(section: string[] | undefined): Ladder {
  if (section === undefined) return { state: "unreadable", milestones: [] };
  const rows = tableLines(section);
  if (rows.length === 0) {
    return { state: section.some((ln) => ln.includes(FILL_IN)) ? "fill-in" : "unreadable", milestones: [] };
  }
  const head = splitRow(rows[0]!);
  if (head.length !== MILESTONE_HEADER.length || head.some((c, i) => c !== MILESTONE_HEADER[i]))
    return { state: "unreadable", milestones: [] };
  if (rows.length < 2 || !splitRow(rows[1]!).every((c) => /^:?-+:?$/.test(c)))
    return { state: "unreadable", milestones: [] };
  const milestones: Milestone[] = [];
  let problems = 0;
  const seen = new Set<string>();
  for (const raw of rows.slice(2)) {
    const cells = splitRow(raw);
    if (cells.length !== MILESTONE_HEADER.length) {
      problems++;
      continue;
    }
    const [mid, stage, name, , status, date] = cells as [string, string, string, string, string, string];
    const firstWord = status ? status.split(" ")[0]! : "";
    if (!ID_RE.test(mid) || seen.has(mid) || !STAGES.includes(stage) || !(STATUSES as readonly string[]).includes(firstWord)) {
      problems++;
      continue;
    }
    seen.add(mid);
    milestones.push({ id: mid, stage, title: name, status: firstWord, unverified: status.includes("[INFERRED"), date: DATE_RE.test(date) ? date : null });
  }
  return { state: problems ? "unreadable" : "ok", milestones };
}

export function normaliseAgent(value: string | undefined): string {
  const text = (value ?? "").trim();
  if (text === "" || text === "-" || text === "—" || text === "–") return "unknown";
  for (const known of KNOWN_AGENTS) if (text.toLowerCase() === known.toLowerCase()) return known;
  if (text.toLowerCase() === "claude") return "Claude (any surface)";
  return text;
}

function parseChangeHistory(section: string[] | undefined): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const raw of tableLines(section ?? [])) {
    const cells = splitRow(raw);
    if (cells.length < 3) continue;
    const date = cells[0]!;
    if (date.toLowerCase() === "date" || /^:?-+:?$/.test(date)) continue;
    rows.push({ date, agent: normaliseAgent(cells[1]), text: cells.slice(2).join(" | ") });
  }
  return rows;
}

function statusLine(section: string[] | undefined): string {
  const paragraph: string[] = [];
  for (const ln of section ?? []) {
    if (ln.trim() === "") {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(ln.trim());
  }
  let text = paragraph.join(" ");
  const bold = text.match(/^\*\*(.+?)\*\*/);
  if (bold) text = bold[1]!;
  text = text.replace(/\s*·\s*Updated\b.*$/, "");
  return text.replaceAll("**", "").trim();
}

function nextActions(section: string[] | undefined): string[] {
  const items: string[] = [];
  for (const ln of section ?? []) {
    const m = ln.match(/^\s*\d+\.\s+(.*)$/);
    if (m) items.push(m[1]!.trim());
    else if (items.length && ln.trim() !== "" && /^[ \t]/.test(ln)) items[items.length - 1] += " " + ln.trim();
  }
  return items.map((i) => i.replaceAll("**", ""));
}

/** Parse one PROJECT.md. Never throws. */
export function parseProject(slug: string, text: string): Project {
  const norm = normaliseNewlines(text);
  const fm = parseFrontmatter(norm);
  const secs = sections(norm.split("\n"));
  const ladder = parseLadder(secs.get("Milestones"));
  const updated = asString(fm.updated);
  const repo = asString(fm.repo);
  const sensitivity = asString(fm.sensitivity).trim();
  const contextNode = asString(fm.context_node).trim();
  const heading = norm.split("\n").find((ln) => ln.startsWith("# "));
  return {
    slug,
    name: heading === undefined ? slug : heading.slice(2).trim(),
    status: asString(fm.status),
    repo: repo === "" ? null : repo,
    sensitivity: sensitivity === "" ? null : sensitivity,
    context_node: contextNode === "" ? null : contextNode,
    updated: updated === "" ? null : updated,
    repos: asList(fm.repos).map((r) => r.trim()).filter((r) => /^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/.test(r)),
    drive_folders: asList(fm.drive_folders).map((d) => d.trim()).filter(Boolean),
    work_paths: asList(fm.work_paths),
    match_keywords: asList(fm.match_keywords),
    ladder_state: ladder.state,
    milestones: ladder.milestones,
    change_history: parseChangeHistory(secs.get("Change History")),
    current_status: statusLine(secs.get("Current Status")),
    next_actions: nextActions(secs.get("Next Actions")),
  };
}

/** Every `<projects>/<slug>/PROJECT.md` under the user root, sorted by slug. */
export function loadProjects(userRoot: string, projects: string = DEFAULT_PROJECTS_REL): Project[] {
  const base = projectsBase(userRoot, projects);
  let names: string[];
  try {
    if (!statSync(base).isDirectory()) return [];
    names = readdirSync(base).sort();
  } catch {
    return [];
  }
  const out: Project[] = [];
  for (const slug of names) {
    const file = join(base, slug, "PROJECT.md");
    try {
      if (!statSync(join(base, slug)).isDirectory() || !existsSync(file) || !statSync(file).isFile()) continue;
    } catch {
      continue;
    }
    try {
      out.push(parseProject(slug, readFileSync(file, "utf8")));
    } catch {
      out.push({
        slug, name: slug, status: "", repo: null, sensitivity: null, context_node: null, updated: null, repos: [], drive_folders: [],
        work_paths: [], match_keywords: [], ladder_state: "unreadable",
        milestones: [], change_history: [], current_status: "", next_actions: [],
      });
    }
  }
  return out;
}
