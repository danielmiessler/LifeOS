/**
 * GitHub collector — repos via the gh CLI (already authenticated on this machine).
 *
 * `gh repo list` with no owner reads only the ACTIVE account. With several accounts logged in, an active account that
 * owns nothing returns `[]` with exit 0, which would read as a complete run of zero repos and sweep every repo of the
 * other accounts out of the graph (issue 3206). So each logged-in github.com account is listed by its own login with its
 * own token, and the run is complete only when every account was read in full.
 */

import type { CollectResult, Collector } from "../Store";

const LIMIT = 300;

interface Repo {
  name: string; owner: { login: string }; url: string; visibility: string; isArchived: boolean; pushedAt: string;
}

/** What one gh call printed, or null when gh is not installed. */
async function gh(args: string[], env?: Record<string, string>): Promise<{ code: number; out: string } | null> {
  try {
    const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe", ...(env ? { env: { ...process.env, ...env } } : {}) });
    const out = await new Response(proc.stdout).text();
    return { code: await proc.exited, out };
  } catch {
    return null; // ENOENT — gh not installed
  }
}

/** The logins gh holds a working github.com credential for; null when gh cannot say (older gh, not logged in). */
async function loggedInAccounts(): Promise<string[] | null> {
  const r = await gh(["auth", "status", "--json", "hosts"]);
  if (!r || r.code !== 0) return null;
  try {
    const entries = (JSON.parse(r.out) as { hosts?: Record<string, Array<{ login?: unknown; state?: unknown }>> }).hosts?.["github.com"];
    if (!Array.isArray(entries)) return null;
    return [...new Set(entries.flatMap((e) => (e.state === "success" && typeof e.login === "string" && e.login.length > 0 ? [e.login] : [])))];
  } catch {
    return null;
  }
}

/**
 * One `gh repo list`: the active account's repos when `owner` is absent, otherwise `owner`'s, read with that account's token.
 * Null when gh is absent or unusable (not logged in, API down, no token for that account); throws on output it cannot parse.
 */
async function listRepos(owner?: string): Promise<Repo[] | null> {
  let env: Record<string, string> | undefined;
  if (owner) {
    const token = await gh(["auth", "token", "--hostname", "github.com", "--user", owner]);
    if (!token || token.code !== 0 || token.out.trim() === "") return null;
    env = { GH_TOKEN: token.out.trim() };
  }
  const r = await gh(["repo", "list", ...(owner ? [owner] : []), "--limit", String(LIMIT), "--json", "name,owner,url,visibility,isArchived,pushedAt"], env);
  if (!r || r.code !== 0) return null; // gh present but unusable: not logged in, API down
  // Zero exit with nothing to say is still the absent-source class.
  if (r.out.trim() === "") return null;
  // But zero exit with output we cannot parse is NOT: gh ran, succeeded, and
  // returned something unexpected, which means its contract changed or our
  // query is wrong. Degrading here would convert a schema regression into
  // permanent silent incompleteness — `complete: false` stops the sweeper, so
  // nothing is deleted and nothing complains, and the graph just quietly stops
  // tracking repos. That is worse than a loud failure, so this one throws.
  try {
    return JSON.parse(r.out) as Repo[];
  } catch (error) {
    throw new Error(`gh repo list exited 0 but returned unparseable output (contract regression?): ${(error as Error).message}`);
  }
}

export const github: Collector = {
  name: "github",
  async collect(): Promise<CollectResult> {
    // Absent source ⇒ degrade, never throw (ratchet gate 3, from the v7.15.0
    // Forge finding on the `secrets` collector). `atlas sync` runs every
    // collector and turns the failure count into its exit code, so throwing
    // because `gh` is missing or unauthenticated makes sync exit non-zero
    // forever on any machine without an authenticated gh — most public
    // installs. Absent/unusable tool is a normal state here, not a fault.
    // A PRESENT and working gh that returns garbage is still a fault, but
    // there is no way to tell that apart from "not logged in" at this layer,
    // so incompleteness is reported rather than raised: `complete: false`
    // keeps the sweeper from deleting real assets on an empty read.
    const DEGRADED: CollectResult = { complete: false, assets: [], edges: [] };
    const accounts = await loggedInAccounts();
    // One account (or gh cannot say): the active account is the only one there is, as before.
    const reads = accounts && accounts.length > 1 ? await Promise.all(accounts.map((login) => listRepos(login))) : [await listRepos()];
    const read = reads.filter((r): r is Repo[] => r !== null);
    if (read.length === 0) return DEGRADED;
    const byKey = new Map<string, Repo>();
    for (const r of read.flat()) byKey.set(`github:repo:${r.owner.login}/${r.name}`, r);
    return {
      // An account that could not be read, or one that hit the limit (possibly truncated), means the repos seen are not all of them: never sweep on it.
      complete: read.length === reads.length && read.every((r) => r.length < LIMIT),
      assets: [...byKey].map(([key, r]) => ({
        kind: "repo",
        key,
        name: `${r.owner.login}/${r.name}`,
        attrs: { url: r.url, visibility: r.visibility.toLowerCase(), archived: r.isArchived, pushed_at: r.pushedAt },
      })),
      edges: [],
    };
  },
};
