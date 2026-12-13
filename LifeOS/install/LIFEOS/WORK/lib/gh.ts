/**
 * gh adapter for the Work board. Every call is an argument array through an injectable runner; no shell, no string
 * interpolation. Tests inject a fake runner so nothing ever reaches the real repo.
 *
 * @version 1.0.0.0
 */
import { verifyPrivateRepo } from "../../TOOLS/lib/PrivateRepo.ts";

export interface GhResult { code: number; stdout: string; stderr: string }
export type GhRunner = (args: string[], stdin?: string) => Promise<GhResult>;

/** The first non-empty line of gh's stderr, cut short: what a log line or a run record shows. */
const firstLine = (s: string): string => (s.split("\n").map((l) => l.trim()).find(Boolean) ?? "").slice(0, 200);

/**
 * A failed gh call, stated in one short line (Work ISA ISC-1393). The raw result stays on the error for a caller that
 * asks, but it is not enumerable, so an uncaught error prints the line and never the page of JSON gh had read.
 */
export class GhError extends Error {
  declare readonly result: GhResult;
  constructor(public args: string[], result: GhResult, attempts = 1) {
    super(`gh ${args.slice(0, 3).join(" ")} failed (exit ${result.code}${attempts > 1 ? `, ${attempts} attempts` : ""}): ${firstLine(result.stderr) || "no stderr"}`);
    this.name = "GhError";
    Object.defineProperty(this, "result", { value: result, enumerable: false });
  }
}

/**
 * An answer worth asking again: GitHub's side broke for a moment (a 5xx or a rate refusal, a body that is not JSON,
 * a dropped or refused connection, a timeout). A 4xx, an auth failure or a bad argument is final.
 */
export function isTransientGh(r: GhResult): boolean {
  if (r.code === 0) return false;
  return /invalid character .* (looking for|in literal)|unexpected end of JSON|cannot unmarshal|HTTP 5\d\d|HTTP 429|Bad Gateway|Service Unavailable|Gateway Time-?out|secondary rate limit|ECONNRESET|connection reset|unexpected EOF|i\/o timeout|TLS handshake timeout|no route to host|connection refused|network is unreachable|Client\.Timeout|context deadline exceeded/i.test(r.stderr);
}

/** A call that only reads: `gh api` with no method, field or input flag that would make it a write. Only these are retried. */
export function isReadCall(args: string[]): boolean {
  if (args[0] !== "api") return false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-X" || a === "--method") { if ((args[i + 1] ?? "").toUpperCase() !== "GET") return false; i++; continue; }
    if (a.startsWith("--method=")) { if (a.slice(9).toUpperCase() !== "GET") return false; continue; }
    if (["-f", "-F", "--field", "--raw-field", "--input"].includes(a) || /^--(raw-field|field|input)=/.test(a)) return false;
  }
  return true;
}

/** How many times a transient read is tried in all, and the wait before each retry (doubling from baseMs). */
export interface GhRetry { attempts: number; baseMs: number; sleep: (ms: number) => Promise<void> }
export const DEFAULT_GH_RETRY: GhRetry = { attempts: 3, baseMs: 2_000, sleep: (ms) => Bun.sleep(ms) };

/** The real runner: Bun.spawn with an argument array. */
export const realGhRunner: GhRunner = async (args, stdin) => {
  const proc = Bun.spawn(["gh", ...args], {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  return { code, stdout, stderr };
};

export interface RestIssue {
  id: number;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  url: string;
  labels: string[];
  assignees: string[];
  createdAt: string;
  updatedAt: string;
  isPullRequest: boolean;
  subIssues: { total: number; completed: number } | null;
  /** Login of the account that opened the issue; empty when GitHub gives none. */
  author: string;
}

function toIssue(j: any): RestIssue {
  return {
    id: Number(j.id),
    number: Number(j.number),
    title: String(j.title ?? ""),
    body: String(j.body ?? ""),
    state: j.state === "closed" ? "closed" : "open",
    url: String(j.html_url ?? j.url ?? ""),
    labels: (j.labels ?? []).map((l: any) => (typeof l === "string" ? l : String(l?.name ?? ""))).filter(Boolean),
    assignees: (j.assignees ?? []).map((a: any) => String(a?.login ?? a)).filter(Boolean),
    createdAt: String(j.created_at ?? ""),
    updatedAt: String(j.updated_at ?? ""),
    isPullRequest: j.pull_request != null,
    author: String(j.user?.login ?? ""),
    subIssues: j.sub_issues_summary ? { total: Number(j.sub_issues_summary.total ?? 0), completed: Number(j.sub_issues_summary.completed ?? 0) } : null,
  };
}

/** The answer a write gate gives: the repo may take private material, or the reason it may not. */
export type WriteGate = () => { ok: true } | { ok: false; reason: string };

export class GhAdapter {
  private labelsKnown = new Set<string>();
  /**
   * `gate` decides, before every write, whether the repo may take private material (ISC-15). The default is the shared
   * private-repo check; the Work context passes its own bound-repo check so one answer governs every write.
   */
  constructor(public readonly repo: string, private run: GhRunner = realGhRunner, private gate: WriteGate = () => verifyPrivateRepo(repo), private retry: GhRetry = DEFAULT_GH_RETRY) {}

  /** Refuse a write to a repo the gate does not confirm private. Runs before the write's gh call. */
  private assertPrivate(): void {
    const g = this.gate();
    if (!g.ok) throw new Error(`refusing to write to ${this.repo}: it failed its private check (${g.reason})`);
  }

  /**
   * Run one gh call and return its stdout. A read that met a transient answer is tried again, up to retry.attempts
   * in all with a doubling wait, so one bad page from GitHub does not fail a tick (Work ISA ISC-1393). A write is
   * never retried: a create or a comment that GitHub took before the connection dropped would land twice.
   */
  private async ok(args: string[], stdin?: string): Promise<string> {
    const tries = isReadCall(args) ? Math.max(1, this.retry.attempts) : 1;
    let r = await this.run(args, stdin);
    let n = 1;
    while (r.code !== 0 && n < tries && isTransientGh(r)) {
      await this.retry.sleep(this.retry.baseMs * 2 ** (n - 1));
      r = await this.run(args, stdin);
      n++;
    }
    if (r.code !== 0) throw new GhError(args, r, n);
    return r.stdout;
  }

  async login(): Promise<string> {
    return (await this.ok(["api", "user", "--jq", ".login"])).trim();
  }

  async createIssue(title: string, body: string, labels: string[]): Promise<{ number: number; url: string }> {
    this.assertPrivate();
    for (const l of labels) await this.ensureLabel(l);
    const args = ["issue", "create", "--repo", this.repo, "--title", title, "--body-file", "-"];
    for (const l of labels) args.push("--label", l);
    const out = (await this.ok(args, body)).trim();
    const m = out.match(/\/issues\/(\d+)\s*$/m);
    if (!m) throw new Error(`gh issue create returned no issue url: ${out.slice(0, 200)}`);
    return { number: Number(m[1]), url: out.split("\n").pop()!.trim() };
  }

  async getIssue(n: number): Promise<RestIssue> {
    return toIssue(JSON.parse(await this.ok(["api", `repos/${this.repo}/issues/${n}`])));
  }

  /** The issue numbers GitHub links as sub-issues of `parent`. Linking needs write access, so unlike a "Parent:" line
   *  in a body, which anyone who can open an issue can type, this is proof a child belongs to its parent. */
  async listSubIssues(parent: number): Promise<number[]> {
    const out = await this.ok(["api", `repos/${this.repo}/issues/${parent}/sub_issues?per_page=100`, "--jq", ".[].number"]);
    return out.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 0);
  }

  /** Issues (no pull requests) in one state, newest first. */
  async listIssues(state: "open" | "closed" | "all" = "open"): Promise<RestIssue[]> {
    const out = await this.ok(["api", "--paginate", `repos/${this.repo}/issues?state=${state}&per_page=100`, "--jq", ".[]"]);
    return out.split("\n").filter((l) => l.trim()).map((l) => toIssue(JSON.parse(l))).filter((i) => !i.isPullRequest);
  }

  /** Open issues carrying one label: one page, never the whole board (Work ISA ISC-143). */
  async listOpenWithLabel(label: string, limit = 100): Promise<RestIssue[]> {
    const q = `repos/${this.repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=${Math.min(Math.max(1, limit), 100)}`;
    const out = await this.ok(["api", q, "--jq", ".[]"]);
    return out.split("\n").filter((l) => l.trim()).map((l) => toIssue(JSON.parse(l))).filter((i) => !i.isPullRequest);
  }

  /** The most recently updated closed issues carrying one label: one page, never the whole closed history. */
  async listRecentClosed(label: string, limit = 30): Promise<RestIssue[]> {
    const q = `repos/${this.repo}/issues?state=closed&labels=${encodeURIComponent(label)}&sort=updated&direction=desc&per_page=${Math.min(Math.max(1, limit), 100)}`;
    const out = await this.ok(["api", q, "--jq", ".[]"]);
    return out.split("\n").filter((l) => l.trim()).map((l) => toIssue(JSON.parse(l))).filter((i) => !i.isPullRequest);
  }

  async editLabels(n: number, add: string[], remove: string[]): Promise<void> {
    if (add.length === 0 && remove.length === 0) return;
    this.assertPrivate();
    for (const l of add) await this.ensureLabel(l);
    const args = ["issue", "edit", String(n), "--repo", this.repo];
    if (add.length) args.push("--add-label", add.join(","));
    if (remove.length) args.push("--remove-label", remove.join(","));
    await this.ok(args);
  }

  async editBody(n: number, body: string): Promise<void> {
    this.assertPrivate();
    await this.ok(["issue", "edit", String(n), "--repo", this.repo, "--body-file", "-"], body);
  }

  async comment(n: number, body: string): Promise<void> {
    this.assertPrivate();
    await this.ok(["issue", "comment", String(n), "--repo", this.repo, "--body-file", "-"], body);
  }

  async close(n: number): Promise<void> {
    this.assertPrivate();
    await this.ok(["issue", "close", String(n), "--repo", this.repo]);
  }

  async reopen(n: number): Promise<void> {
    this.assertPrivate();
    await this.ok(["issue", "reopen", String(n), "--repo", this.repo]);
  }

  /** Add `childId` (the child's REST id, not its number) as a sub-issue of `parent`. */
  async addSubIssue(parent: number, childId: number): Promise<void> {
    this.assertPrivate();
    await this.ok(["api", "-X", "POST", `repos/${this.repo}/issues/${parent}/sub_issues`, "-F", `sub_issue_id=${childId}`]);
  }

  async ensureLabel(name: string): Promise<void> {
    if (this.labelsKnown.has(name)) return;
    this.assertPrivate();
    const r = await this.run(["label", "create", name, "--repo", this.repo]);
    if (r.code !== 0 && !/already exists/i.test(r.stderr)) throw new GhError(["label", "create", name], r);
    this.labelsKnown.add(name);
  }
}
