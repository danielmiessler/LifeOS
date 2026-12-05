/**
 * Session to project matching. Deterministic, no model.
 * Precedence, first rule wins: agentsview-rule (the session's project is a known slug), cwd, touched paths, written paths,
 * receipt (the session's RECEIPT blocks name exactly one known project), repo (the session's project is a repository or
 * Drive folder named in exactly one PROJECT.md), ids (every step ID the session names belongs to one project's ladder),
 * keyword, then System or Unassigned. Port of the reference implementation's matcher, plus the receipt, repo and ids rules.
 *
 * Known differences from the reference (accepted, the session source is content-free):
 *  - keywords are matched against the title only (a session row carries no first prompt);
 *  - no "suggested" milestone tier: only IDs seen in the session, present in the matched
 *    project's ladder, are confirmed.
 */
import type { Project } from "./projects.ts";
import { normalizeName, SYSTEM, UNASSIGNED } from "./projects.ts";
import type { SessionRow } from "./source.ts";

export type MatchRule = "agentsview-rule" | "cwd" | "touched" | "written" | "receipt" | "repo" | "ids" | "keyword" | "system" | "none";

export interface MatchResult {
  project: string;
  rule: MatchRule;
  milestones_confirmed: string[];
}

export interface MatchOptions {
  /** Roots of the user's tree. The first is where mounted copies of the tree are mapped. */
  lifeRoots: string[];
  /** Folders inside a root whose sessions are System. A cwd equal to a root is System too. */
  systemDirs?: string[];
  /** Names of the tree as a VM mounts it (`$HOME/mnt/<name>`, `/sessions/<id>/mnt/<name>`). */
  mountNames?: string[];
  /** Folder inside a root that holds one folder per project, for the written rule. Default `PROJECTS`. */
  projectsDir?: string;
  /** Folders inside a root that are never System, even when a systemDirs folder contains them. */
  systemExclude?: string[];
}

const GITBASH_DRIVE_RE = /^\/(?:mnt\/)?([a-z])(?=\/|$)/;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function collapseDots(low: string): string {
  const out: string[] = [];
  for (const part of low.split("/")) {
    if (part === ".") continue;
    if (part === ".." && out.length && out[out.length - 1] !== "" && out[out.length - 1] !== "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

/**
 * Lower-case, slash-normalised path with `.`/`..` collapsed and Git Bash drives mapped.
 * With `mount`, a VM-mount prefix is replaced by the (already normalised) tree root.
 */
export function normPath(
  value: string | null | undefined,
  mount?: { names: string[]; root: string },
  keepCase = false,
): string {
  let text = String(value ?? "").trim().replaceAll("\\", "/");
  text = text.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  let low = collapseDots(keepCase ? text : text.toLowerCase());
  if (mount && mount.names.length) {
    const re = new RegExp(
      "^(?:\\$home|~|/sessions/[^/]+|/home/[^/]+|/root)/mnt/(?:" + mount.names.map((n) => escapeRe(n.toLowerCase())).join("|") + ")(?=/|$)",
    );
    const hit = low.match(re);
    if (hit) return mount.root + low.slice(hit[0].length);
  }
  // keepCase is for rule prefixes, which stay as the user wrote them: /a/b is a POSIX path there, not drive a.
  const m = keepCase ? null : low.match(GITBASH_DRIVE_RE);
  if (m && low.length > m[0].length) low = `${m[1]}:${low.slice(m[0].length)}`;
  else if (m) low = `${m[1]}:`;
  return low;
}

const isAbsolute = (low: string): boolean => low.startsWith("/") || /^[a-z]:/.test(low) || low.startsWith("$home") || low.startsWith("~");
const under = (path: string, base: string): boolean => base !== "" && (path === base || path.startsWith(base + "/"));

type Index = [slug: string, wp: string][];

function bestPrefix(path: string, index: Index): [number, string] | null {
  let best: [number, string] | null = null;
  for (const [slug, wp] of index) if (under(path, wp) && (best === null || wp.length > best[0])) best = [wp.length, slug];
  return best;
}

type Mount = { names: string[]; root: string };

function resolve(path: string, cwd: string | null, root: string, mount: Mount): string {
  const low = normPath(path, mount);
  if (isAbsolute(low)) return low;
  const base = cwd ? normPath(cwd, mount) : root;
  return base + "/" + low.replace(/^\.\//, "");
}


/**
 * `userRoot` entries of `lifeRoots` also hold `<projectsDir>/<slug>/` folders: a session that
 * wrote into one of them belongs to that project (most writes wins; a tie gives none).
 */
function writtenRule(s: SessionRow, slugs: string[], lifeRoots: string[], mount: Mount, projectsDir: string): string | null {
  const writes = new Map<string, number>();
  for (const rootRaw of lifeRoots) {
    const root = normPath(rootRaw);
    const prefix = normPath(root + "/" + projectsDir) + "/";
    for (const p of s.written_paths ?? []) {
      const low = resolve(p, s.cwd, root, mount);
      if (!low.startsWith(prefix)) continue;
      const rest = low.slice(prefix.length);
      const dir = rest.split("/")[0]!;
      const slug = slugs.find((x) => x.toLowerCase() === dir);
      if (slug && rest.includes("/")) writes.set(slug, (writes.get(slug) ?? 0) + 1);
    }
  }
  if (writes.size === 0) return null;
  const top = Math.max(...writes.values());
  const leaders = [...writes].filter(([, n]) => n === top).map(([k]) => k);
  return leaders.length === 1 ? leaders[0]! : null;
}

export interface SlugCollision {
  normalised: string;
  slugs: string[];
}

/** Slugs that agentsview's name normalisation makes identical (`a-b`, `a_b`). Such a project value is ambiguous. */
export function slugCollisions(projects: Project[]): SlugCollision[] {
  const by = new Map<string, string[]>();
  for (const p of projects) by.set(normalizeName(p.slug), [...(by.get(normalizeName(p.slug)) ?? []), p.slug]);
  return [...by].filter(([, slugs]) => slugs.length > 1).map(([normalised, slugs]) => ({ normalised, slugs }));
}

/** The name agentsview gives a checkout or folder, compared case-insensitively in its normalised form. */
const folderKey = (name: string): string => normalizeName(name.trim().toLowerCase());

/**
 * The repo rule: the session's agentsview project equals the name part of one `repos:` entry (`owner/<name>`) or one
 * `drive_folders:` entry. A name claimed by two projects matches neither.
 */
function repoRule(s: SessionRow, projects: Project[]): string | null {
  const key = folderKey(s.project ?? "");
  if (key === "") return null;
  const hits = projects.filter(
    (p) => p.repos.some((r) => folderKey(r.split("/").pop() ?? "") === key) || p.drive_folders.some((d) => folderKey(d) === key),
  );
  return hits.length === 1 ? hits[0]!.slug : null;
}

/** The receipt rule: the session's receipts name exactly one known project. Receipts for two projects match neither. */
function receiptRule(s: SessionRow, projects: Project[]): string | null {
  const named = new Set((s.receipts_seen ?? []).map((r) => r.project).filter((slug) => projects.some((p) => p.slug === slug)));
  return named.size === 1 ? [...named][0]! : null;
}

/**
 * The ids rule: of the step IDs the session names, every one that some ladder holds belongs to the same project. An
 * ID two ladders share, or IDs from two projects, match neither. It does not apply to a session in a System folder.
 */
function idsRule(s: SessionRow, projects: Project[]): string | null {
  const owners = new Set<string>();
  for (const id of s.milestone_ids_seen ?? []) {
    const hits = projects.filter((p) => p.milestones.some((m) => m.id === id));
    if (hits.length > 1) return null;
    if (hits.length === 1) owners.add(hits[0]!.slug);
  }
  return owners.size === 1 ? [...owners][0]! : null;
}

export function matchSession(s: SessionRow, projects: Project[], opts: MatchOptions): MatchResult {
  const mount: Mount = { names: opts.mountNames ?? [], root: normPath(opts.lifeRoots[0] ?? "") };
  const done = (project: string, rule: MatchRule): MatchResult => {
    const found = projects.find((p) => p.slug === project);
    const own = new Set((found?.milestones ?? []).map((m) => m.id));
    return {
      project,
      rule,
      milestones_confirmed: found ? (s.milestone_ids_seen ?? []).filter((i) => own.has(i)) : [],
    };
  };
  const ruled = normalizeName(s.project ?? "");
  if (ruled !== "") {
    const hits = projects.filter((p) => normalizeName(p.slug) === ruled);
    if (hits.length === 1) return done(hits[0]!.slug, "agentsview-rule");
  }
  const index: Index = projects.flatMap((p) => p.work_paths.map((wp): [string, string] => [p.slug, normPath(wp, mount)]));

  const cwd = s.cwd ? normPath(s.cwd, mount) : "";
  const cwdHit = cwd ? bestPrefix(cwd, index) : null;
  if (cwdHit) return done(cwdHit[1], "cwd");

  let best: [number, string] | null = null;
  for (const p of s.touched_paths ?? []) {
    const found = bestPrefix(normPath(p, mount), index);
    if (found && (best === null || found[0] > best[0])) best = found;
  }
  if (best) return done(best[1], "touched");

  const written = writtenRule(s, projects.map((p) => p.slug), opts.lifeRoots, mount, opts.projectsDir ?? "PROJECTS");
  if (written) return done(written, "written");

  const receipt = receiptRule(s, projects);
  if (receipt) return done(receipt, "receipt");

  const repo = repoRule(s, projects);
  if (repo) return done(repo, "repo");

  const systemDirs = opts.systemDirs ?? [];
  const exclude = opts.systemExclude ?? [];
  const isSystem = opts.lifeRoots.some((r) => {
    const root = normPath(r);
    if (exclude.some((d) => under(cwd, normPath(root + "/" + d)))) return false;
    return cwd === root || systemDirs.some((d) => under(cwd, normPath(root + "/" + d)));
  });

  // Step IDs named in maintenance of the tree itself (a System folder) are not work on that project.
  const ids = cwd && isSystem ? null : idsRule(s, projects);
  if (ids) return done(ids, "ids");

  const text = (s.title ?? "").toLowerCase();
  const hits = new Map<string, number>();
  for (const p of projects) {
    let n = 0;
    for (const kw of new Set(p.match_keywords.map((k) => k.toLowerCase()))) {
      if (kw && new RegExp("(?<![\\p{L}\\p{N}_])" + escapeRe(kw) + "(?![\\p{L}\\p{N}_])", "u").test(text)) n++;
    }
    if (n) hits.set(p.slug, n);
  }
  if (hits.size) {
    const top = Math.max(...hits.values());
    const leaders = [...hits].filter(([, n]) => n === top).map(([k]) => k);
    if (leaders.length === 1) return done(leaders[0]!, "keyword");
  }

  if (cwd && isSystem) return { project: SYSTEM, rule: "system", milestones_confirmed: [] };
  return { project: UNASSIGNED, rule: "none", milestones_confirmed: [] };
}
