/**
 * GitHub evidence: commits and pull requests in each project's listed repositories.
 *
 * Cloud and web sessions (Claude Code on the web, Codex Cloud) leave no local file for agentsview, but they leave
 * commits and pull requests. This module reads them with the GitHub CLI (`gh api`), scans their text in memory for
 * milestone IDs, and keeps only content-free facts: an item ID (`commit:<sha7>` or `pr:<number>`), its date and the
 * milestone IDs it names. Messages, titles, bodies and branch names are dropped.
 *
 * Matching, first rule wins:
 *   1. step IDs: an item that names milestone IDs counts for every project whose ladder holds one of them (an ID two
 *      ladders share goes to the ones that list the item's repository, when any do);
 *   2. repository: otherwise it counts for the one project whose `repos:` lists its repository;
 *   3. otherwise it is unassigned.
 *
 * The result is an Evidence record for the pseudo-machine `github`, merged by buildLedger like a computer's.
 * Limits: commits are read from each repository's default branch only; pull requests are the 100 most recently
 * updated. Nothing here writes to disk.
 */
import type { Evidence, LedgerConfig, ProjectEvidence, RecentSession } from "./ledger.ts";
import type { Project } from "./projects.ts";

export const GITHUB_MACHINE = "github";
export const GITHUB_AGENT = "GitHub";
/** Same ID shape as the PROJECT.md parser and the session source. */
const MILESTONE_RE = /\bM-[A-Z]{2,4}-\d{2,}\b/g;
/** `owner/name`; neither part may be `.` or `..`, so a name can never walk out of `repos/`. */
export const REPO_RE = /^(?!\.\.?\/)[\w.-]+\/(?!\.\.?$)[\w.-]+$/;

export interface GithubItem {
  repo: string;
  /** `commit:<sha7>` or `pr:<number>`. */
  id: string;
  /** ISO time: the commit's committer date, or the pull request's last update. */
  date: string | null;
  /** Milestone IDs named in the item's text. The text itself is not kept. */
  ids: string[];
}

/** Runs `gh` with the given arguments. Returns null when gh cannot be started. */
export type GhRunner = (args: string[]) => { code: number; stdout: string } | null;

export type GithubResult =
  | { status: "ok"; items: GithubItem[]; repos: number }
  | { status: "not tracked"; code: "gh-missing" | "gh-request-failed"; reason: string; since: string };

export const defaultGh: GhRunner = (args) => {
  try {
    const p = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GH_PROMPT_DISABLED: "1" } });
    return { code: p.exitCode ?? 1, stdout: p.stdout.toString() };
  } catch {
    return null;
  }
};

const idsIn = (...texts: (string | null | undefined)[]): string[] =>
  [...new Set(texts.flatMap((t) => [...String(t ?? "").matchAll(MILESTONE_RE)].map((m) => m[0])))].sort();

/** One JSON object per line, as `gh api --jq '.[] | {...}'` prints them. Bad lines are skipped. */
function lines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const ln of stdout.split(/\r?\n/)) {
    if (ln.trim() === "") continue;
    try {
      const v = JSON.parse(ln);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) out.push(v as Record<string, unknown>);
    } catch {
      // not an object line
    }
  }
  return out;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/** Every repository named by a project, de-duplicated case-insensitively, in first-seen order. */
export function listedRepos(projects: Project[]): string[] {
  const seen = new Map<string, string>();
  for (const p of projects) for (const r of p.repos) if (REPO_RE.test(r) && !seen.has(r.toLowerCase())) seen.set(r.toLowerCase(), r);
  return [...seen.values()];
}

/**
 * Commits since `since` and pull requests updated since then, for each repository. Any failed request makes the whole
 * source not tracked, so a project never shows a partial count as if it were complete.
 */
export function readGithub(repos: string[], since: string, run: GhRunner = defaultGh, now: string = new Date().toISOString()): GithubResult {
  const items: GithubItem[] = [];
  for (const repo of repos) {
    if (!REPO_RE.test(repo)) continue;
    const commits = run([
      "api", "-X", "GET", `repos/${repo}/commits`, "-f", `since=${since}`, "-f", "per_page=100", "--paginate",
      "--jq", ".[] | {sha: .sha, date: .commit.committer.date, message: .commit.message}",
    ]);
    if (commits === null) return { status: "not tracked", code: "gh-missing", reason: "the gh command could not be started", since: now };
    if (commits.code !== 0) return { status: "not tracked", code: "gh-request-failed", reason: `gh api ${repo} commits exited ${commits.code}`, since: now };
    for (const c of lines(commits.stdout)) {
      const sha = str(c.sha);
      if (!sha) continue;
      items.push({ repo, id: `commit:${sha.slice(0, 7)}`, date: str(c.date), ids: idsIn(str(c.message)) });
    }
    const pulls = run([
      "api", "-X", "GET", `repos/${repo}/pulls`, "-f", "state=all", "-f", "sort=updated", "-f", "direction=desc", "-f", "per_page=100",
      "--jq", ".[] | {number: .number, date: .updated_at, title: .title, body: .body, branch: .head.ref}",
    ]);
    if (pulls === null) return { status: "not tracked", code: "gh-missing", reason: "the gh command could not be started", since: now };
    if (pulls.code !== 0) return { status: "not tracked", code: "gh-request-failed", reason: `gh api ${repo} pulls exited ${pulls.code}`, since: now };
    for (const p of lines(pulls.stdout)) {
      const n = typeof p.number === "number" ? p.number : null;
      const date = str(p.date);
      if (n === null || (date !== null && date < since)) continue;
      items.push({ repo, id: `pr:${n}`, date, ids: idsIn(str(p.title), str(p.body), str(p.branch)) });
    }
  }
  return { status: "ok", items, repos: repos.length };
}

const dayOf = (ts: string | null): string => (ts && /^\d{4}-\d{2}-\d{2}/.test(ts) ? ts.slice(0, 10) : "");
const gap = (a: string, b: string): number => Math.abs(Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86_400_000;

/** The `github` evidence record: per project, matched commits and pull requests, content dropped. */
export function buildGithubEvidence(result: GithubResult, projects: Project[], today: string, cfg: LedgerConfig): Evidence {
  const base = { machine: GITHUB_MACHINE, generated_at: cfg.now };
  const empty = (slug: string, sessions: number | null): ProjectEvidence => ({
    slug, sessions, last_activity: null, last_tool: null, milestones_seen: [], cost_microdollars: null, cost_partial: false, recent: [],
  });
  if (result.status !== "ok") {
    return { ...base, source: "not tracked", source_reason: result.code, since: result.since, per_project: projects.map((p) => empty(p.slug, null)), unassigned: null, system: null };
  }
  const owners = new Map<string, string[]>();
  for (const p of projects) for (const m of p.milestones) owners.set(m.id, [...(owners.get(m.id) ?? []), p.slug]);
  const byRepo = new Map<string, string[]>();
  for (const p of projects) for (const r of p.repos) byRepo.set(r.toLowerCase(), [...(byRepo.get(r.toLowerCase()) ?? []), p.slug]);
  const by = new Map(projects.map((p) => [p.slug, { e: empty(p.slug, 0), seen: new Set<string>() }]));
  let unassigned = 0;
  for (const it of result.items) {
    const listed = [...new Set(byRepo.get(it.repo.toLowerCase()) ?? [])];
    const named = new Map<string, string[]>();
    for (const id of it.ids) {
      // An ID two ladders share goes to the ones that list this repository, if any do.
      const all = owners.get(id) ?? [];
      const near = all.filter((slug) => listed.includes(slug));
      for (const slug of near.length ? near : all) named.set(slug, [...(named.get(slug) ?? []), id]);
    }
    if (named.size === 0 && listed.length === 1) named.set(listed[0]!, []);
    if (named.size === 0) {
      unassigned++;
      continue;
    }
    const day = dayOf(it.date);
    for (const [slug, ids] of named) {
      const slot = by.get(slug)!;
      const e = slot.e;
      e.sessions = (e.sessions ?? 0) + 1;
      for (const id of ids) slot.seen.add(id);
      if (day && (e.last_activity === null || day > e.last_activity)) {
        e.last_activity = day;
        e.last_tool = GITHUB_AGENT;
      }
      if (day && gap(day, today) < cfg.recent_days) {
        const r: RecentSession = { id: it.id, agent: GITHUB_AGENT, started_at: it.date, duration_seconds: null, cost_microdollars: null, milestones_confirmed: [...ids] };
        e.recent.push(r);
      }
    }
  }
  const per_project = [...by.values()].map(({ e, seen }) => {
    e.milestones_seen = [...seen].sort();
    e.recent.sort((a, b) => ((b.started_at ?? "") < (a.started_at ?? "") ? -1 : (b.started_at ?? "") > (a.started_at ?? "") ? 1 : a.id < b.id ? -1 : 1));
    return e;
  });
  return { ...base, source: "github", per_project, unassigned, system: null };
}
