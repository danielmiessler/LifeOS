/**
 * Projects Pulse module — read-only surface over the project source files. Holds
 * ZERO data: parses the USER files on every request and serves them grouped by
 * source. Edit a source file → the view changes with no code change and no rebuild.
 *
 * Route: GET /api/projects → { count, source, generatedAt, projects, groups }
 *   - Top-level count/source/projects mirror the "live" group (back-compat).
 *   - groups: one entry per source — live apps (PROJECTS.md), Apple apps (only
 *     when a row's repo builds one), TELOS projects (TELOS.md ## Projects),
 *     retired (PROJECTS_RETIRED.md).
 *   - A source file that does not exist yet answers `configured: false` with a
 *     plain-words `reason` and no `error`; `error` is kept for a file that is
 *     there and could not be read or parsed.
 *
 * Data/code separation: no project name, path, URL, or stack is hardcoded here.
 * Every field is derived from the markdown at request time.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { conform } from "../../TOOLS/lib/IsaTemplate";
import { cacheDir, isStale, readCopy, type Saved } from "./apple-apps";
import { isSampleEntry } from "../lib/scaffold";
import { getClaudeDir } from "../../TOOLS/Paths";

const MODULE_NAME = "projects";
const USER_DIR = join(getClaudeDir(), "LIFEOS", "USER");
export const PROJECTS_PATH = join(USER_DIR, "PROJECTS.md");

/** Every project source Pulse knows about — one tab each on the dashboard. */
const SOURCES: { key: string; label: string; path: string; source: string; kind: "table" | "telos" | "apps" }[] = [
  { key: "live", label: "Live Apps", path: PROJECTS_PATH, source: "USER/PROJECTS.md", kind: "table" },
  { key: "apps", label: "Apple Apps", path: PROJECTS_PATH, source: "USER/PROJECTS.md (rows whose repo holds an Apple app)", kind: "apps" },
  { key: "telos", label: "TELOS", path: join(USER_DIR, "TELOS", "TELOS.md"), source: "USER/TELOS/TELOS.md § Projects", kind: "telos" },
  { key: "retired", label: "Retired", path: join(USER_DIR, "PROJECTS_RETIRED.md"), source: "USER/PROJECTS_RETIRED.md", kind: "table" },
];
const state = { running: false };

export type Badge =
  | "system-of-record"
  | "sensitive"
  | "in-design"
  | "decommissioned"
  | "concept";

export interface Project {
  name: string; // clean display name (markup, emoji, status stripped)
  rawName: string; // original first-cell text
  path: string; // local path, backticks stripped
  url: string; // display text of the URL cell
  href: string | null; // real https:// link, or null when not a URL ("—", notes)
  deploy: string; // deploy command/text, backticks stripped
  stack: string; // stack / description
  badges: Badge[]; // derived status flags
  openSession: boolean; // has a matching "Open Sessions to Resume" row
  /**
   * The project ISA's standing against the current ISA template, computed from
   * <path>/ISA.md at request time. null when the project has no local path or
   * no ISA.md there. Optional so the pure parsers stay unchanged; read() fills it.
   */
  isa?: ProjectIsa | null;
  /** Set only on the Apple Apps group: what the repo builds and what this Mac has installed. */
  app?: AppInfo;
}

/** One of our Apple apps, read from its repo and this Mac at request time (Pulse ISA F48). */
export interface AppInfo {
  bundle: string | null; // CFBundleIdentifier, or null when the repo leaves it to the build
  platform: "macos" | "ios" | "tvos";
  version: string | null; // CFBundleShortVersionString in the repo, null when templated
  ships: "testflight" | "direct"; // TestFlight when the repo has apple-release.json, or a device app
  installed: { path: string; version: string | null } | null; // this Mac only
  build?: string | null; // CURRENT_PROJECT_VERSION from an XcodeGen project.yml (F52)
}

/** One project ISA's template standing and last checkup (ISA 20261012, F4). */
export interface ProjectIsa {
  path: string; // absolute path of the ISA.md that was read
  template: string; // the template it was checked against (ISA_TEMPLATE_VERSION)
  latest: boolean; // computed from the file's own sections, never from its stamp
  missing: string[]; // human-readable: what keeps it off the latest template
  stamp: string | null; // isa_format read as a version (3 → 2.29.0), or null
  checkup: string | null; // frontmatter checkup: value, e.g. "2026-10-11 red 5→2"
}

// ── Cell helpers ─────────────────────────────────────────────────────────────

const stripBackticks = (s: string) => s.replace(/`/g, "").trim();

/**
 * Split a markdown table row `| a | b | c |` into trimmed cell strings. Splits
 * only on UNESCAPED pipes — deploy commands legitimately contain `\|` (e.g.
 * `grep … \| xargs`, `curl … \| sh`), which markdown escapes; those stay in the
 * cell and are unescaped back to a literal `|`.
 */
function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  return inner.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

/** A `|---|:--:|` style separator row (only dashes, colons, pipes, spaces). */
const isSeparator = (line: string) => /^\|[\s:|-]+\|?\s*$/.test(line.trim()) && line.includes("-");

/** Derive status badges from any cell text (name usually carries the flags). */
function deriveBadges(...cells: string[]): Badge[] {
  const hay = cells.join(" ");
  const low = hay.toLowerCase();
  const badges: Badge[] = [];
  if (hay.includes("🎯")) badges.push("system-of-record");
  if (hay.includes("🚨")) badges.push("sensitive");
  if (/\bin[\s-]?design\b/.test(low)) badges.push("in-design");
  if (/\bdecommissioned\b/.test(low)) badges.push("decommissioned");
  if (/\bconcept\b/.test(low)) badges.push("concept");
  return badges;
}

/**
 * Clean a project name cell into its display name. When the cell has a bold span
 * (`**Name** …trailing descriptor…`), the bold content is the name — trailing
 * flag text ("system of record", "HIGHLY SENSITIVE") is descriptor, not name.
 * Falls back to cleaning the whole cell when there's no bold markup.
 */
function cleanName(raw: string): string {
  const bold = raw.match(/\*\*(.+?)\*\*/);
  let s = bold ? bold[1] : raw;
  s = s.replace(/\*\*/g, "").replace(/__/g, ""); // stray bold
  s = s.replace(/_\((?:in design|decommissioned|concept)\)_/gi, ""); // italic status
  s = s.replace(/\((?:in design|decommissioned|concept)\)/gi, "");
  s = s.replace(/[🎯🚨🚧🔧✅🚀]/gu, ""); // status emoji
  s = s.replace(/_([^_]+)_/g, "$1"); // any remaining italic wrap
  return s.replace(/\s+/g, " ").trim();
}

/** Sentence punctuation that follows a URL in a table cell ("a.example; b.example", "see a.example,") is not part of it. */
const stripTrailingPunctuation = (url: string): string => url.replace(/[;,.:]+$/, "");

/** Extract the first real https(s) href from a URL cell, or null. */
function deriveHref(urlCell: string): string | null {
  const cell = urlCell.trim();
  if (!cell || cell === "—" || cell === "-") return null;
  // ~~struck-through~~ URL = dead infra (retired rows) — never link it.
  if (/^~~/.test(cell)) return null;
  // Already a full URL?
  const full = cell.match(/https?:\/\/[^\s)]+/i);
  if (full) return stripTrailingPunctuation(full[0]);
  // A bare domain / host[:port][/path] token — first one wins.
  const domain = cell.match(/\b((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost)(?::\d+)?(?:\/[^\s),]*)?/i);
  if (!domain) return null;
  const host = domain[0];
  const scheme = /^localhost(?::|\/|$)/i.test(host) ? "http://" : "https://";
  return stripTrailingPunctuation(scheme + host);
}

/** Collect the normalized leading labels of every Open Session row. */
function openSessionLabels(md: string): string[] {
  const labels: string[] = [];
  const m = md.match(/##\s+Open Sessions to Resume[\s\S]*?(?=\n##\s|\n#\s|$)/);
  if (!m) return labels;
  for (const raw of m[0].split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (!line.trim().startsWith("|") || isSeparator(line)) continue;
    const cells = splitRow(line);
    if (cells.length < 2 || /^project$/i.test(cells[0])) continue; // header
    const name = cleanName(cells[0]);
    if (name) labels.push(name.toLowerCase());
  }
  return labels;
}

/**
 * A project has an open session when a session label equals its name OR begins
 * with its name followed by a word boundary. Session rows are verbose descriptors
 * ("Example project (book site)", "Another project category review"), so the
 * project name is a PREFIX of the label — exact-only matching under-counts.
 */
function hasOpenSession(name: string, labels: string[]): boolean {
  const n = name.toLowerCase();
  return labels.some((l) => l === n || l.startsWith(n + " ") || l.startsWith(n + ":"));
}

// ── Parser (pure, exported for tests) ────────────────────────────────────────

export function parseProjects(md: string): Project[] {
  const lines = md.split("\n");
  const projects: Project[] = [];
  const sessionLabels = openSessionLabels(md);

  // Find the main projects table header: a row naming Project + Deploy. The last
  // column has been renamed over time (Stack → ISA / detail), so don't pin it.
  let i = 0;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim().startsWith("|") && /\bProject\b/i.test(l) && /\bDeploy\b/i.test(l)) {
      break;
    }
  }
  if (i >= lines.length) return projects; // no table found
  i++; // move past header row

  for (; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (!line.trim().startsWith("|")) break; // table ended
    if (isSeparator(line)) continue;
    const cells = splitRow(line);
    if (cells.length < 5) continue;
    const [rawName, pathCell, urlCell, deployCell, ...rest] = cells;
    const stackCell = rest.join(" | "); // rejoin any stray pipes inside stack prose
    const name = cleanName(rawName);
    if (!name) continue;
    projects.push({
      name,
      rawName: rawName.trim(),
      path: stripBackticks(pathCell),
      url: urlCell.replace(/\*\*/g, "").replace(/~~/g, "").trim(),
      href: deriveHref(urlCell),
      deploy: stripBackticks(deployCell),
      stack: stackCell.replace(/\*\*/g, "").trim(),
      badges: deriveBadges(rawName, urlCell, stackCell),
      openSession: hasOpenSession(name, sessionLabels),
    });
  }
  return projects;
}

/**
 * Parse the `## Projects` section of TELOS.md — prose lines (optionally bulleted),
 * one project per non-empty line. These carry no path/URL/deploy; the whole line
 * is the project statement.
 */
export function parseTelosProjects(md: string): Project[] {
  // (?![\s\S]) = true end-of-string (with /m, $ would match every line end and
  // starve the lazy capture down to nothing).
  const m = md.match(/^##\s+Projects\b[^\n]*\n([\s\S]*?)(?=\n##\s|(?![\s\S]))/m);
  if (!m) return [];
  const projects: Project[] = [];
  for (const raw of m[1].split("\n")) {
    let line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith("<!--")) continue;

    // public issue #2140, @drpaulobernardy: use the same bullet regex as GenerateTelosSummary.ts
    // which correctly parses "- **ID:** text" by extracting ID and name separately.
    // The bullet form accepts "- **M0**: text", "- M0: text", or colon-inside-bold "- **M0:** text".
    // ID-less prose and plain bullets (the live TELOS shape) keep the previous path.
    const bullet = line.match(/^[-*]\s+\*?\*?([A-Z]+\d+\w?)\*?\*?:\s*(.+)/);
    let name: string;
    if (bullet) {
      name = bullet[2].replace(/^\*+\s*/, "").trim();
    } else {
      line = line.replace(/^[-*]\s+/, ""); // tolerate bulleted form
      name = cleanName(line);
    }
    if (!name) continue;
    projects.push({
      name,
      rawName: raw.trim(),
      path: "",
      url: "",
      href: null,
      deploy: "",
      stack: "",
      badges: [],
      openSession: false,
    });
  }
  return projects;
}

// ── ISA standing (read at request time) ─────────────────────────────────────

/** Expand a leading ~ to the home directory. */
function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Read <path>/ISA.md and compute its standing against the current template.
 * Returns null when the path is empty or holds no ISA.md, never latest:false,
 * so "no ISA" and "off-template ISA" stay distinct. A path cell carrying prose
 * after the path ("~/Projects/X (+ worker)") is also tried by its first token.
 * Read-only and fail-soft: an unreadable ISA reads as null with a warning.
 */
export const isaMemo = new Map<string, { mtime: number; isa: ProjectIsa }>();
export function readProjectIsa(pathCell: string): ProjectIsa | null {
  const cell = stripBackticks(pathCell ?? "");
  if (!cell || cell === "—" || cell === "-") return null;
  // Every local path in the cell, then each one's parent (a row may name a subfolder
  // such as Pulse's Observability while the ISA sits one level up).
  for (const c of candidatePaths(cell)) {
    const isaPath = join(expandHome(c), "ISA.md");
    if (!existsSync(isaPath)) continue;
    try {
      // One read per change of the file (ISC-968): the standing is kept against its modification time.
      const mtime = statSync(isaPath).mtimeMs;
      const kept = isaMemo.get(isaPath);
      if (kept && kept.mtime === mtime) return kept.isa;
      const r = conform(readFileSync(isaPath, "utf8"), isaPath);
      const isa: ProjectIsa = {
        path: isaPath,
        template: r.template,
        latest: r.latest,
        missing: r.missing.map((m) => m.detail),
        stamp: r.stamp,
        checkup: r.checkup,
      };
      isaMemo.set(isaPath, { mtime, isa });
      return isa;
    } catch (err) {
      console.warn(`[${MODULE_NAME}] could not read ${isaPath}: ${String(err)}`);
      return null;
    }
  }
  return null;
}


/** Every local path a path cell names, then each one's parent, ~ unexpanded. */
export function candidatePaths(cell: string, withParents = true): string[] {
  const paths = [cell, ...(cell.match(/(?:~|\/)[^\s·,;()]+/g) ?? [])].map((p) => p.replace(/\/+$/, ""));
  return [...new Set([...paths, ...(withParents ? paths.map((p) => p.replace(/\/[^/]+$/, "")) : [])])].filter(Boolean);
}

// ── Apple apps (Pulse ISA F48) ──────────────────────────────────────────────

/** A plist string value from XML source, or null when absent or a build variable like $(X). */
export function plistString(xml: string, key: string): string | null {
  const m = xml.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
  const v = m?.[1]?.trim();
  return v && !v.includes("$(") && !v.includes("${") ? v : null;
}

function readText(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/** The source Info.plist of a repo: at its root, in bundle/, or one folder down. */
function findInfoPlist(repo: string): string | null {
  const direct = ["Info.plist", "bundle/Info.plist", "Resources/Info.plist"].map((p) => join(repo, p));
  for (const p of direct) if (existsSync(p)) return p;
  let entries: string[] = [];
  try { entries = readdirSync(repo); } catch { return null; }
  for (const e of entries) {
    if (e.startsWith(".") || e === "node_modules" || e === "target" || e === "build") continue;
    const p = join(repo, e, "Info.plist");
    try { if (statSync(join(repo, e)).isDirectory() && existsSync(p)) return p; } catch { /* skip */ }
  }
  return null;
}

/** The installed copy on this Mac: by name in /Applications or ~/Applications, its bundle id matching when known. */
export type InstalledLookup = (name: string, bundle: string | null) => { path: string; version: string | null } | null;
const plutil = (key: string, plist: string): string | null => {
  const r = spawnSync("plutil", ["-extract", key, "raw", "-o", "-", plist], { encoding: "utf8", timeout: 2000 });
  return r.status === 0 ? r.stdout.trim() || null : null;
};
export const installedOnThisMac: InstalledLookup = (name, bundle) => {
  for (const dir of ["/Applications", join(homedir(), "Applications")]) {
    const app = join(dir, `${name}.app`);
    const plist = join(app, "Contents", "Info.plist");
    if (!existsSync(plist)) continue;
    if (bundle && plutil("CFBundleIdentifier", plist) !== bundle) continue;
    return { path: app, version: plutil("CFBundleShortVersionString", plist) };
  }
  return null;
};

/** What a repo builds, when it builds an Apple app; null for any other repo. Never throws. */
export function detectApp(repo: string, displayName: string, installed: InstalledLookup = installedOnThisMac): AppInfo | null {
  const releasePath = join(repo, "apple-release.json");
  let release: { name?: string; bundle?: string; platform?: AppInfo["platform"] } | null = null;
  if (existsSync(releasePath)) {
    try { release = JSON.parse(readFileSync(releasePath, "utf8")); } catch { release = {}; }
  }
  const plistPath = findInfoPlist(repo);
  const ymlText = readText(join(repo, "project.yml"));
  const gen = ymlText ? readXcodeGen(ymlText) : null;
  if (!release && !plistPath && !gen) return null;
  const xml = plistPath ? readText(plistPath) ?? "" : "";
  const bundle = release?.bundle ?? plistString(xml, "CFBundleIdentifier") ?? gen?.bundle ?? null;
  const ios = /<key>(UIDeviceFamily|UILaunchScreen|UIApplicationSceneManifest|UIRequiredDeviceCapabilities)<\/key>/.test(xml);
  const platform = release?.platform ?? gen?.platform ?? (ios ? "ios" : "macos");
  const appName = release?.name ?? plistString(xml, "CFBundleName") ?? displayName;
  return {
    bundle,
    platform,
    version: plistString(xml, "CFBundleShortVersionString") ?? gen?.version ?? null,
    ships: release || platform !== "macos" ? "testflight" : "direct",
    installed: platform === "macos" ? safeLookup(installed, appName, bundle) : null,
    ...(gen?.build ? { build: gen.build } : {}),
  };
}

/** The application target of an XcodeGen project.yml: its platform, bundle id, version and build (F52). */
export function readXcodeGen(yml: string): { platform: AppInfo["platform"]; bundle: string | null; version: string | null; build: string | null } | null {
  const lines = yml.split("\n");
  const t = lines.findIndex((l) => /^targets:\s*$/.test(l));
  if (t < 0) return null;
  const blocks: string[][] = [];
  for (const l of lines.slice(t + 1)) {
    if (/^\S/.test(l)) break; // the next top-level key
    if (/^  [^\s#][^:]*:\s*$/.test(l)) blocks.push([]);
    else if (blocks.length) blocks[blocks.length - 1].push(l);
  }
  const val = (b: string[], k: string) => b.map((l) => l.match(new RegExp(`^\\s+${k}:\\s*"?([^"#]+?)"?\\s*$`))?.[1]).find(Boolean) ?? null;
  const target = blocks.find((b) => val(b, "type") === "application");
  if (!target) return null;
  const p = (val(target, "platform") ?? "").toLowerCase();
  const platform: AppInfo["platform"] = p === "ios" ? "ios" : p === "tvos" ? "tvos" : "macos";
  const v = (k: string) => { const x = val(target, k); return x && !x.includes("$(") ? x : null; };
  return { platform, bundle: v("PRODUCT_BUNDLE_IDENTIFIER"), version: v("MARKETING_VERSION"), build: v("CURRENT_PROJECT_VERSION") };
}

function safeLookup(f: InstalledLookup, name: string, bundle: string | null) {
  try { return f(name, bundle); } catch { return null; }
}

/** The live rows whose repo builds an Apple app, each with its app info. */
export function appsFrom(projects: Project[], installed: InstalledLookup = installedOnThisMac): Project[] {
  const out: Project[] = [];
  for (const p of projects) {
    if (!p.path) continue;
    // The row's own paths only: a parent such as ~/Projects holds every other app.
    for (const c of candidatePaths(stripBackticks(p.path), false)) {
      const dir = expandHome(c);
      if (!existsSync(dir)) continue;
      const app = detectApp(dir, p.name, installed);
      if (app) { out.push({ ...p, app, appRepo: dir } as Project); break; }
    }
  }
  return out;
}

/** Attach the ISA standing to every project; a project with no path gets null. */
export function withIsa(projects: Project[]): Project[] {
  return projects.map((p) => ({ ...p, isa: p.path ? readProjectIsa(p.path) : null }));
}

// ── Module contract ──────────────────────────────────────────────────────────

interface Group {
  key: string;
  label: string;
  source: string;
  count: number;
  projects: Project[];
  /** Set (false) when the source file does not exist yet: nothing was set up, so nothing failed. */
  configured?: false;
  reason?: string;
  /** Drift signal: source file has project rows but none parsed, or it could not be read. */
  error?: string;
}

interface ReadResult {
  count: number;
  source: string;
  generatedAt: string;
  projects: Project[];
  groups: Group[];
  configured?: false;
  reason?: string;
  error?: string;
}

/** A table-shaped source whose rows are there but none parsed: the column or heading format has drifted. */
export function tableDrifted(md: string, parsed: number): boolean {
  if (parsed > 0) return false;
  const rows = md.split("\n").filter((l) => l.trim().startsWith("|") && !isSeparator(l));
  return rows.length >= 2; // a header plus at least one row
}

// ── Never set up (Pulse ISA F67, ISC-1327) ──────────────────────────────────

/**
 * The placeholder rows the release seeds the project files with: PROJECTS.md "(interview — first project)",
 * PROJECTS_RETIRED.md "(example — retired project)", and TELOS.md "- **PR0:** (sample) …" (the shared scaffold rule).
 */
const TEMPLATE_ROW = /^\**\s*\((?:interview|example)\b/i;
/** A TELOS bullet's lead: "- **PR0:** " or "- PR0: ". */
const BULLET_LEAD = /^[-*]\s+(?:\*\*)?[A-Z]+\d+\w?(?::\*\*|\*\*:|:)\s*/;

/** True when one project row (its first cell, or its TELOS bullet) is a shipped placeholder, not the reader's. */
export function isTemplateRow(raw: string): boolean {
  const t = raw.trim().replace(BULLET_LEAD, "");
  return isSampleEntry(t) || TEMPLATE_ROW.test(t);
}

/**
 * True when the projects file was never set up: absent (null), or every row in it is a shipped placeholder. A file the
 * reader emptied is set up and empty, never unset.
 */
export function projectsFileNeverSetUp(rows: readonly string[] | null): boolean {
  if (rows == null) return true;
  return rows.length > 0 && rows.every(isTemplateRow);
}

export const PROJECTS_NOT_SET_UP = "Not set up yet. Your projects appear here once USER/PROJECTS.md holds your first one.";
export const APPS_NOT_SET_UP = "Not set up yet. Your apps appear here once USER/PROJECTS.md lists a project whose repo builds a Mac, iPhone or Apple TV app.";

/** PROJECTS.md's rows as written (first cells), or null when the file is absent or unreadable. */
function projectsFileRows(path: string = PROJECTS_PATH): string[] | null {
  try {
    if (!existsSync(path)) return null;
    return parseProjects(readFileSync(path, "utf8")).map((p) => p.rawName);
  } catch {
    return null;
  }
}

/**
 * The whole projects answer was never set up: PROJECTS.md is absent or placeholders only, and no other project source
 * (TELOS projects, retired projects) holds a row of the reader's own. A real row anywhere keeps the answer the reader's.
 */
export function projectsNeverSetUp(groups: readonly Pick<Group, "key" | "configured" | "projects">[]): boolean {
  const live = groups.find((g) => g.key === "live");
  const liveRows = !live || live.configured === false ? null : live.projects.map((p) => p.rawName);
  if (!projectsFileNeverSetUp(liveRows)) return false;
  return groups.every((g) => g.key === "live" || g.projects.every((p) => isTemplateRow(p.rawName)));
}

/** Parse one source file into its group. Fail-soft: never throws. */
function readGroup(src: (typeof SOURCES)[number]): Group {
  const base = { key: src.key, label: src.label, source: src.source };
  try {
    if (!existsSync(src.path)) {
      return { ...base, count: 0, projects: [], configured: false, reason: `Not set up yet. Add your projects to ${src.source}.` };
    }
    const md = readFileSync(src.path, "utf8");
    // The Apple apps are drawn by /apps from the saved copy (F52), so this group carries only their count
    // and no request here walks a repo or reads a plist (ISC-967).
    if (src.kind === "apps") {
      if (!saved) loadCopy();
      return { ...base, count: saved?.cards.length ?? 0, projects: [] };
    }
    const projects = withIsa(src.kind === "telos" ? parseTelosProjects(md) : parseProjects(md));
    const group: Group = { ...base, count: projects.length, projects };
    // Drift signal: a project table with rows in it but nothing parsed → column format changed.
    // An empty table, a TELOS file with no Projects section, and a list with no Apple apps in it are simply empty.
    if (src.kind === "table" && tableDrifted(md, projects.length)) {
      group.error = `${src.source} present but no projects parsed — source format drifted`;
      console.warn(`[${MODULE_NAME}] ${group.error}`);
    }
    return group;
  } catch (err) {
    console.warn(`[${MODULE_NAME}] failed to read/parse ${src.source}: ${String(err)}`);
    return { ...base, count: 0, projects: [], error: String(err) };
  }
}

/**
 * Read + parse every source. Fail-soft per group; top-level fields mirror the
 * "live" group so pre-groups consumers keep working.
 */
function read(): ReadResult {
  const generatedAt = new Date().toISOString();
  // The Apple Apps group exists only when a row's repo builds one; with none there is nothing to show.
  const groups = SOURCES.map(readGroup).filter((g) => g.key !== "apps" || g.count > 0);
  const live = groups.find((g) => g.key === "live") ?? groups[0];
  return {
    count: live.count,
    source: live.source,
    generatedAt,
    projects: live.projects,
    groups,
    // Never set up only when no project source holds a row of the reader's own (F67); a missing PROJECTS.md beside a
    // TELOS with real projects keeps the answer the reader's, its live group still saying configured:false.
    ...(projectsNeverSetUp(groups) ? { configured: false as const, reason: live.configured === false ? live.reason : PROJECTS_NOT_SET_UP } : {}),
    ...(live.error ? { error: live.error } : {}),
  };
}

export async function start(): Promise<void> {
  state.running = true;
  // Warm the Apps copy at boot, in the background, so the first visit is instant too.
  loadCopy();
  if (existsSync(PROJECTS_PATH) && (!saved || isStale(saved))) void rebuild();
  console.log(`[${MODULE_NAME}] started`);
}
export async function stop(): Promise<void> {
  state.running = false;
}
export function health(): { status: string; details?: Record<string, unknown> } {
  if (!state.running) return { status: "stopped" };
  // Report parse failures as degraded so a changed table format cannot look like a healthy empty page.
  let counts: Record<string, number> = {};
  let drift: string[] = [];
  try {
    const r = read();
    counts = Object.fromEntries(r.groups.map((g) => [g.key, g.count]));
    drift = r.groups.filter((g) => g.error).map((g) => g.error!);
  } catch {
    /* ignore */
  }
  return {
    status: drift.length > 0 ? "degraded" : "healthy",
    details: { ...counts, ...(drift.length ? { drift } : {}) },
  };
}
export async function handleRequest(req: Request, pathname: string): Promise<Response | null> {
  const sub = pathname.replace(/^\/api\/projects/, "") || "/";
  if (sub === "/" || sub === "/list") return Response.json(read());
  if (sub === "/status" || sub === "/health") return Response.json(health());
  if (sub === "/apps" || sub.startsWith("/apps/")) return appsRoute(sub, new URL(req.url).search);
  return null;
}

// ── Apps (Pulse ISA F52) ────────────────────────────────────────────────────
// Requests read the saved copy only (ISC-967). A background process rebuilds it when a
// watched file changed or it is over an hour old; the request that notices never waits.

let saved: Saved | null = null;
let savedJson = "";
let building: Promise<void> | null = null;
let lastCheck = 0;

function loadCopy(): void {
  const s = readCopy(PROJECTS_PATH);
  if (!s) return;
  saved = s;
  savedJson = JSON.stringify({ generatedAt: s.builtAt, count: s.cards.length, apps: s.cards });
}

function rebuild(): Promise<void> {
  if (building) return building;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "apple-apps-build.ts")], { stdout: "ignore", stderr: "inherit" });
  building = proc.exited
    .then((code) => { if (code !== 0) console.warn(`[${MODULE_NAME}] apps build exited ${code}`); loadCopy(); })
    .catch((err) => console.warn(`[${MODULE_NAME}] apps build: ${String(err)}`))
    .finally(() => { building = null; });
  return building;
}

/** Start a background rebuild when the copy is out of date; checked at most every 30 s. */
function refreshIfStale(): void {
  const now = Date.now();
  if (building || !saved || now - lastCheck < 30_000) return;
  lastCheck = now;
  if (isStale(saved, now)) void rebuild();
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

async function appsRoute(sub: string, search = ""): Promise<Response> {
  try {
    if (!saved) loadCopy();
    if (sub === "/apps") {
      // Never set up (F67): no projects file, or one that holds only the shipped placeholder row. A file of the reader's
      // own with no Apple app in it is set up and empty.
      if (projectsFileNeverSetUp(projectsFileRows())) return Response.json({ generatedAt: new Date().toISOString(), count: 0, apps: [], configured: false, reason: APPS_NOT_SET_UP });
      if (!saved) await rebuild(); // the very first load on a machine: there is nothing to show yet
      refreshIfStale();
      return new Response(savedJson || JSON.stringify({ generatedAt: new Date().toISOString(), count: 0, apps: [] }), { headers: JSON_HEADERS });
    }
    const m = sub.match(/^\/apps\/([a-z0-9-]+)\/icon$/);
    // The slug only ever selects an entry from the list; it never becomes a path by itself.
    if (!m || !saved?.cards.some((c) => c.slug === m[1])) return new Response("not found", { status: 404 });
    const q = new URLSearchParams(search);
    const layer = q.get("layer");
    if (layer !== null && !/^\d{1,2}$/.test(layer)) return new Response("not found", { status: 404 });
    const f = Bun.file(join(cacheDir(), layer !== null ? `${m[1]}-layer${layer}.png` : `${m[1]}.png`));
    if (!(await f.exists())) return new Response("no icon", { status: 404 });
    // A URL carrying ?v= names one exact build of the icon, so a browser may keep it for good.
    return new Response(f, { headers: { "content-type": "image/png", "cache-control": q.has("v") ? "public, max-age=31536000, immutable" : "max-age=600" } });
  } catch (err) {
    console.warn(`[${MODULE_NAME}] apps: ${String(err)}`);
    return Response.json({ generatedAt: new Date().toISOString(), count: 0, apps: [], error: String(err) });
  }
}
