/**
 * Session to project matching. Deterministic, no model.
 * Precedence, first rule wins: cwd, touched paths, written paths, keyword, then
 * System or Unassigned. Port of the reference implementation's matcher.
 */
import type { Project } from "./projects.ts";
import { SYSTEM, UNASSIGNED } from "./projects.ts";
import type { SessionRow } from "./source.ts";

export type MatchRule = "cwd" | "touched" | "written" | "keyword" | "system" | "none";

export interface MatchResult {
  project: string;
  rule: MatchRule;
  milestones_confirmed: string[];
}

const GITBASH_DRIVE_RE = /^\/(?:mnt\/)?([a-z])(?=\/|$)/;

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

/** Lower-case, slash-normalised path with `.`/`..` collapsed and Git Bash drives mapped. */
export function normPath(value: string | null | undefined): string {
  let text = String(value ?? "").trim().replaceAll("\\", "/");
  text = text.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  let low = collapseDots(text.toLowerCase());
  const m = low.match(GITBASH_DRIVE_RE);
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

function resolve(path: string, cwd: string | null, root: string): string {
  const low = normPath(path);
  if (isAbsolute(low)) return low;
  const base = cwd ? normPath(cwd) : root;
  return base + "/" + low.replace(/^\.\//, "");
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `userRoot` entries of `lifeRoots` also hold `projects/<slug>/` folders: a session that
 * wrote into one of them belongs to that project (most writes wins; a tie gives none).
 */
function writtenRule(s: SessionRow, slugs: string[], lifeRoots: string[]): string | null {
  const writes = new Map<string, number>();
  for (const rootRaw of lifeRoots) {
    const root = normPath(rootRaw);
    const prefix = root + "/projects/";
    for (const p of s.written_paths ?? []) {
      const low = resolve(p, s.cwd, root);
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

export function matchSession(s: SessionRow, projects: Project[], opts: { lifeRoots: string[] }): MatchResult {
  const done = (project: string, rule: MatchRule): MatchResult => {
    const found = projects.find((p) => p.slug === project);
    const own = new Set((found?.milestones ?? []).map((m) => m.id));
    return {
      project,
      rule,
      milestones_confirmed: found ? (s.milestone_ids_seen ?? []).filter((i) => own.has(i)) : [],
    };
  };
  const index: Index = projects.flatMap((p) => p.work_paths.map((wp): [string, string] => [p.slug, normPath(wp)]));

  const cwd = s.cwd ? normPath(s.cwd) : "";
  const cwdHit = cwd ? bestPrefix(cwd, index) : null;
  if (cwdHit) return done(cwdHit[1], "cwd");

  let best: [number, string] | null = null;
  for (const p of s.touched_paths ?? []) {
    const found = bestPrefix(normPath(p), index);
    if (found && (best === null || found[0] > best[0])) best = found;
  }
  if (best) return done(best[1], "touched");

  const written = writtenRule(s, projects.map((p) => p.slug), opts.lifeRoots);
  if (written) return done(written, "written");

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

  if (cwd && opts.lifeRoots.some((r) => under(cwd, normPath(r)))) return { project: SYSTEM, rule: "system", milestones_confirmed: [] };
  return { project: UNASSIGNED, rule: "none", milestones_confirmed: [] };
}
