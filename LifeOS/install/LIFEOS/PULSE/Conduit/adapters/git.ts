/**
 * git-commit adapter — new commits across configured repos since the last poll.
 *
 * execFile (no shell). Each repo is isolated in its own try/catch so one bad path
 * never blocks the others, and each repo has its own cursor (`gitCursors` in state.json), so a
 * repo that keeps failing holds back only itself. Commits carry their author-date as the event
 * timestamp, so they file under the day they were actually made.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { invariant } from "../../../TOOLS/Invariant.ts";
import type { ConduitConfig } from "../config.ts";
import { readState, writeState } from "../store.ts";
import type { ConduitEvent } from "../types.ts";

const UNIT = "\x1f"; // ASCII unit separator — safe field delimiter for --pretty

/**
 * The repos to scan this poll: every listed repo, plus each git repo directly under a
 * `repoRoots` folder whose reflog (`.git/logs/HEAD`) changed since the cursor. The
 * hand-kept list sat empty, so every day read zero commits; a root picks up new projects
 * by itself, and the reflog stat keeps a folder of hundreds of repos to cheap stats.
 */
export function reposToScan(
  config: Pick<ConduitConfig, "repos" | "repoRoots">,
  sinceMs: number,
  cursors: Record<string, string> = {},
): string[] {
  const out = new Set(config.repos);
  for (const root of config.repoRoots ?? []) {
    let names: string[] = [];
    try { names = readdirSync(root); } catch { continue; }
    for (const n of names) {
      const repo = join(root, n);
      // A repo holding its own cursor is judged against that cursor: a transient failure must
      // not let its older commits fall out of the shared window before the next clean scan.
      const cursorMs = Date.parse(cursors[repo] ?? "") - 60_000;
      const floor = Number.isFinite(cursorMs) ? Math.min(sinceMs, cursorMs) : sinceMs;
      try { if (statSync(join(repo, ".git", "logs", "HEAD")).mtimeMs >= floor) out.add(repo); } catch { /* not a repo */ }
    }
  }
  return [...out];
}

/** One repo's new commits since `since`. Throws when git cannot read the repo. */
type RepoScan = (repo: string, since: string) => ConduitEvent[];

/**
 * Scan each repo from its own cursor. A repo that scans cleanly moves only its own cursor to
 * `now`; one that throws keeps the cursor it had (or none), so its window is read once it
 * works again and every other repo is polled from its own cursor, never re-read. Pure: the
 * caller supplies the scanner and persists the returned cursors.
 */
export function scanRepos(
  repos: string[],
  cursors: Record<string, string>,
  fallbackSince: string,
  now: string,
  scan: RepoScan,
): { events: ConduitEvent[]; cursors: Record<string, string> } {
  const events: ConduitEvent[] = [];
  const next: Record<string, string> = {};
  for (const repo of repos) {
    const held = cursors[repo];
    try {
      events.push(...scan(repo, held ?? fallbackSince));
      next[repo] = now;
    } catch {
      if (held) next[repo] = held; // failed scan — keep polling the rest, hold only this cursor
    }
  }
  return { events, cursors: next };
}

/** Parse commits out of `git log` output formatted with UNIT-separated sha, subject, author date. */
export function parseGitLog(out: string, repo: string): ConduitEvent[] {
  const events: ConduitEvent[] = [];
  for (const line of out.split("\n")) {
    const [sha, subject, authorDate] = line.split(UNIT);
    if (!sha) continue;
    events.push({
      ts: authorDate || new Date().toISOString(),
      type: "git-commit",
      source: "git",
      repo: basename(repo),
      detail: { sha: sha.slice(0, 10), subject },
    });
  }
  return events;
}

function gitLog(repo: string, since: string): ConduitEvent[] {
  const out = execFileSync(
    "git",
    ["-C", repo, "log", `--since=${since}`, "--no-merges", `--pretty=format:%H${UNIT}%s${UNIT}%aI`],
    { encoding: "utf8", timeout: 8000 },
  ).trim();
  return out ? parseGitLog(out, repo) : [];
}

/** Cursors worth keeping: valid dates, for a configured repo or one under a configured root. */
export function liveCursors(
  stored: unknown,
  config: Pick<ConduitConfig, "repos" | "repoRoots">,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return out;
  const roots = new Set(config.repoRoots ?? []);
  for (const [repo, ts] of Object.entries(stored)) {
    if (typeof ts !== "string" || !Number.isFinite(Date.parse(ts))) continue;
    if (config.repos.includes(repo) || roots.has(dirname(repo))) out[repo] = ts;
  }
  return out;
}

export function capture(config: ConduitConfig): ConduitEvent[] {
  if (!config.repos.length && !config.repoRoots?.length) return [];
  const state = readState();
  const cursors = liveCursors(state.gitCursors, config);
  // A repo with no cursor yet starts at the old shared cursor (an install upgrading), else at
  // the fresh-start window of two poll intervals.
  const legacy = typeof state.lastGitPollTs === "string" && Number.isFinite(Date.parse(state.lastGitPollTs))
    ? state.lastGitPollTs
    : "";
  const fallbackSince = legacy || new Date(Date.now() - config.pollIntervalSec * 2000).toISOString();
  const now = new Date().toISOString();

  // A minute of slack so a commit landing during the previous poll is not skipped. The stat
  // floor is the fallback window; a repo with its own older cursor is judged against that.
  const repos = reposToScan(config, Date.parse(fallbackSince) - 60_000, cursors);
  const scanned = scanRepos(repos, cursors, fallbackSince, now, gitLog);
  // Repos not scanned this poll (an unchanged repo under a root) keep their cursors.
  const next = { ...cursors, ...scanned.cursors };
  invariant(
    Object.values(next).every((ts) => Number.isFinite(Date.parse(ts))),
    "git adapter: every persisted cursor is a parseable timestamp",
  );
  // The re-scan overlap is de-duped by SHA at rollup. lastGitPollTs is retired: undefined drops the key.
  writeState({ gitCursors: next, lastGitPollTs: undefined });
  return scanned.events;
}
