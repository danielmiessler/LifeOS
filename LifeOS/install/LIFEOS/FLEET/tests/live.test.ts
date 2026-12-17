import "./offline";
import { attribute } from "../../TOOLS/AgentComment";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type BuildLook } from "../lib/live-worker";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { attribute } from "../../TOOLS/AgentComment";
import { act, type Runner } from "../lib/act";
import { questionId, readSlots } from "../lib/gates";
import { Ledger } from "../lib/ledger";
import { runRecordFor, saveRun } from "../lib/run-record";
import { saveRoster } from "../lib/roster";
import { digest } from "../lib/digest";
import { gitSource } from "../lib/repo";
import { checkedProof, validWalk } from "../lib/close-proof";
import { claimWalk, finishWalk, walkQueue } from "../lib/walk";
import { beforeCommand, reverseSetup, proves, verification, verifyCommand, type VerifyPlan } from "../lib/verify";
import { answerPark, type Builds, type Gates, judgmentAsked, livePass, livePlace, type LiveDeps, type Placement, PR_QUERY, RUN_LEASE_MS, waitingOnPrincipal } from "../lib/live";
import type { RepoOrchestration } from "../lib/orchestrate-config";
import { orchestrateCli } from "../lib/orchestrator";
import { blocksReview, qualityProblems } from "../lib/pr-evidence";
import { judgeRun, spawnExec } from "../lib/quality";
import { fingerprint } from "../lib/refusal";
import { answerFor } from "../lib/ruling";
import { transcriptSources } from "../lib/transcript";
import { decide } from "../lib/policy";
import { withDecisionSession } from "./policy-tty";

// The principal's ruling for the live loop (fleet-policy.sample.json): org/project pushes, opens PRs, answers reviews and
// comments on its own; merging asks.
const POLICY = { repos: { "org/project": { push: "auto", "open-pr": "auto", "answer-review": "auto", comment: "auto", merge: "ask" } } };
const SLUG = "org/project";
const KEY = `${SLUG}#42`;
const PR_URL = `https://github.com/${SLUG}/pull/501`;
const PRINCIPAL = "the-principal";
const CODEX = "chatgpt-codex-connector";
const CART = "export function cartTotal() {\n  return applyCoupon(0);\n}\n";
const PATCH = "diff --git a/apps/web/cart.ts b/apps/web/cart.ts\n--- a/apps/web/cart.ts\n+++ b/apps/web/cart.ts\n@@ -1,3 +1,3 @@\n export function cartTotal() {\n-  return applyCoupon(0);\n+  return applyCoupon(1);\n }\n";
/** A repair on top of PATCH: what a run placed in the reviewed checkout hands back. */
const REPAIR = "diff --git a/apps/web/cart.ts b/apps/web/cart.ts\n--- a/apps/web/cart.ts\n+++ b/apps/web/cart.ts\n@@ -1,3 +1,3 @@\n export function cartTotal() {\n-  return applyCoupon(1);\n+  return applyCoupon(1) ?? 0;\n }\n";
/** PATCH, and a change to the API's orders as well. */
const WITH_ORDERS = PATCH + "diff --git a/apps/api/orders.ts b/apps/api/orders.ts\n--- a/apps/api/orders.ts\n+++ b/apps/api/orders.ts\n@@ -1 +1 @@\n-export const orderTotal = () => roundCents(0);\n+export const orderTotal = () => roundCents(1);\n";
const ISSUE = { number: 42, title: "Cart total ignores the coupon", body: "`applyCoupon(0)` drops every coupon.\n\n## Done when\nThe cart total includes the coupon.", createdAt: "2026-12-01T00:00:00Z" };
const ENV = ["CLAUDE_CONFIG_DIR", "LIFEOS_DIR", "FLEET_ROSTER", "FLEET_POLICY", "FLEET_POLICY_ASKS", "FLEET_LEDGER", "FLEET_QUALITY_DIR", "FLEET_QUESTIONS", "FLEET_PRINCIPAL", "FLEET_REPOS", "FLEET_DIGEST_DIR", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));

let dir: string, now: number, ledger: Ledger, repo: RepoOrchestration, hub: FakeGitHub, worker: FakeWorker;

/** Real git for the local clone and checkouts; anything that would reach a network is faked here and never run. */
function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => execFile("git", args, { cwd }, (error, stdout, stderr) => {
    if (!error) return resolve(stdout);
    reject(Object.assign(new Error(`git ${args.join(" ")}: ${stderr}`), { code: typeof error.code === "number" ? error.code : 128 }));
  }));
}

type Thread = { id: string; isResolved: boolean; login: string; body: string; path?: string; line?: number };

/** GitHub as state, behind the one runner the loop and act share. Every gh call is kept in order. */
class FakeGitHub {
  gh: string[][] = [];
  pushed = new Map<string, string>();
  prs = new Map<string, { head: string; state: string; branch: string; base: string }>();
  /** PR creations GitHub performs whose reply is then lost, as a dropped connection would. */
  loseCreateReplies = 0;
  threads: Thread[] = [];
  reviews = 2;
  prAuthor = "owner";
  reviewNodes?: { author: { login: string }; commit: { oid: string } | null }[];
  prComments: { author: { login: string }; body: string }[] = [];
  requestedReviews: string[][] = [];
  followUps: { title: string; body: string; url: string }[] = [];
  queued?: number;
  required: string[] = [];
  checks: Record<string, unknown>[] = [];
  jobLog = "";
  checkHead?: string;
  comments: { author: { login: string }; body: string; url: string }[] = [];
  issues = [ISSUE];
  merged: { number: number; url: string; title: string; body: string }[] = [];
  mergedFiles = [{ path: "cart.ts" }];
  mergeSha = "";
  deployStatus = "success";
  deployOutput = "Production deployment successful";
  deployBranch = "main";
  deployName = "Publish shop-staging";
  deploySha = "";
  closed = 0;
  labels: { name: string }[] = [];
  /** Reads of the issue's comments that fail before one succeeds, as a GitHub outage would. */
  failCommentReads = 0;
  open: { number: number; url: string; headRefName: string; headRefOid: string; files: { path: string }[]; author?: { login: string } }[] = [];

  constructor(public originMain: string) {}

  runner: Runner = async (file, args, cwd) => {
    if (file === "git") {
      if (args.includes("fetch") && args.includes("refs/pull/501/head"))
        return git(["-C", args[1]!, "fetch", "--quiet", ".", this.prs.get(PR_URL)!.head]);
      if (args.includes("fetch")) return "";
      if (args.includes("push")) {
        const [sha, ref] = args.at(-1)!.split(":");
        this.pushed.set(ref!.replace("refs/heads/", ""), sha!);
        for (const pr of this.prs.values()) if (ref === "refs/heads/" + pr.branch) pr.head = sha!;
        for (const pr of this.open) if (ref === "refs/heads/" + pr.headRefName) pr.headRefOid = sha!;
        return "";
      }
      if (args[0] === "ls-remote") return `${args.at(-1)}\n`;
      if (args[0] === "config" && args.includes("--get-regexp")) throw Object.assign(new Error("no keys"), { code: 1 });
      return git(args, cwd);
    }
    this.gh.push(args);
    const json = (v: unknown) => JSON.stringify(v);
    const [a, b] = args, last = args.at(-1)!;
    if (a === "run" && b === "view" && last === "--log-failed") return this.jobLog;
    if (a === "pr" && b === "merge") return "";
    if (a === "issue" && b === "list") return json(this.issues.map(i => ({ ...i, labels: this.labels, url: `https://github.com/${SLUG}/issues/${i.number}` })));
    if (a === "pr" && b === "list" && args.includes("merged")) return json(this.merged.map(pr => ({ ...pr, mergeCommit: { oid: this.mergeSha } })));
    if (a === "pr" && b === "view" && args[2] === PR_URL && last === "files") return json({ files: this.mergedFiles });
    if (a === "pr" && b === "list" && args.includes("open")) return json(this.open);
    if (a === "pr" && b === "list" && args.includes("--head")) {
      const branch = args[args.indexOf("--head") + 1];
      return json([...this.prs].filter(([, pr]) => pr.branch === branch).map(([url, pr]) => ({ url, headRefOid: pr.head, headRefName: pr.branch, baseRefName: pr.base, state: pr.state, isCrossRepository: false })));
    }
    if (a === "pr" && b === "view" && last === "state,headRefName,headRefOid") {
      const parent = this.open.find(pr => pr.url === args[2]);
      return json(parent ? { state: "OPEN", ...parent } : { state: "MERGED" });
    }
    if (a === "pr" && b === "view") return json(args.includes("comments") ? { comments: [] } : { state: this.prs.get(args[2]!)?.state ?? "OPEN" });
    if (a === "issue" && b === "view") {
      if (last === ".title") return `${ISSUE.title}\n`;
      if (last === "comments") {
        if (this.failCommentReads-- > 0) throw new Error("gh: HTTP 502");
        return json({ comments: this.comments });
      }
      return json({ ...ISSUE, url: `https://github.com/${SLUG}/issues/42`, author: { login: "reporter" }, comments: this.comments });
    }
    if (a === "pr" && b === "create") {
      const branch = args[args.indexOf("--head") + 1]!;
      const base = args[args.indexOf("--base") + 1]!;
      if ([...this.prs.values()].some(pr => pr.branch === branch && pr.base === base && pr.state === "OPEN")) throw new Error(`a pull request for branch "${branch}" into branch "${base}" already exists`);
      this.prs.set(PR_URL, { head: this.pushed.get(branch)!, state: "OPEN", branch, base });
      if (this.loseCreateReplies-- > 0) throw new Error("gh: connection reset by peer");
      return `${PR_URL}\n`;
    }
    if (a === "api") {
      const at = args[1] === "--hostname" ? 3 : 1, endpoint = args[at]!;
      if (endpoint === `repos/${SLUG}` && last === ".default_branch") return "main";
      if (endpoint === `repos/${SLUG}/commits/${this.mergeSha}/check-runs?filter=all&per_page=100`) {
        return json([{ total_count: 1, check_runs: [{ name: this.deployName, head_sha: this.deploySha || this.mergeSha,
          output: { title: this.deployOutput }, check_suite: { head_branch: this.deployBranch },
          status: "completed", conclusion: this.deployStatus }] }]);
      }
      if (endpoint === `repos/${SLUG}/git/ref/heads/main`) return `${this.originMain}\n`;
      if (endpoint.startsWith(`repos/${SLUG}/git/ref/heads/`)) return `${this.pushed.get(endpoint.slice(`repos/${SLUG}/git/ref/heads/`.length))}\n`;
      if (endpoint === `repos/${SLUG}/pulls/501` && last === ".head.sha") return `${this.prs.get(PR_URL)!.head}\n`;
      if (endpoint === `repos/${SLUG}/pulls/501` && last === ".base.ref") return this.prs.get(PR_URL)!.base;
      if (endpoint === `repos/${SLUG}/pulls/501/requested_reviewers` && args.includes("POST")) {
        this.requestedReviews.push(args.filter(arg => arg.startsWith("reviewers[]=")).map(arg => arg.slice("reviewers[]=".length)));
        return PR_URL;
      }
      if (endpoint === `repos/${SLUG}/issues`) {
        const url = `https://github.com/${SLUG}/issues/${600 + this.followUps.length}`;
        this.followUps.push({ title: args.find(a => a.startsWith("title="))!.slice(6), body: args.find(a => a.startsWith("body="))!.slice(5), url });
        return url;
      }
      if (endpoint === `repos/${SLUG}/issues/501/comments`) {
        this.prComments.push({ author: { login: "fleet-bot" }, body: args.find(a => a.startsWith("body="))!.slice(5) });
        return `${PR_URL}#issuecomment-${this.prComments.length}`;
      }
      if (endpoint === `repos/${SLUG}/pulls/501`) {
        const pr = this.prs.get(PR_URL)!;
        return json({ state: pr.state.toLowerCase(), head: { repo: { full_name: SLUG }, ref: pr.branch, sha: pr.head }, base: { ref: pr.base } });
      }
      if (endpoint === `repos/${SLUG}/issues/42` && args.includes("PATCH") && args.includes("state=closed")) {
        const verified = new Ledger(process.env.FLEET_LEDGER!).peek()[0]!;
        if (verified.walk) expect(verified.walk.record.passed).toBe(true);
        else expect(verified.attempts.at(-1)?.verification?.status).toBe("pass");
        this.closed++;
        return "closed";
      }
      if (endpoint === `repos/${SLUG}/issues/42/comments`) {
        const body = args.find(x => x.startsWith("body="))!.slice(5);
        this.comments.push({ author: { login: "fleet-bot" }, body, url: `https://github.com/${SLUG}/issues/42#issuecomment-${this.comments.length + 1}` });
        return `${this.comments.at(-1)!.url}\n`;
      }
      if (endpoint === "graphql") {
        if (last === ".data.repository.mergeQueue.id // empty") return this.queued === undefined ? "" : "MQ_main";
        if (args.includes("--paginate") && last.includes("isInMergeQueue")) return String(this.queued);
        if (last === ".data.repository.pullRequest.mergeQueueEntry.state // empty") return "QUEUED";
        const query = args.find(x => x.startsWith("query="))!.slice(6);
        const id = args.find(x => x.startsWith("id="))?.slice(3);
        const thread = this.threads.find(t => t.id === id);
        if (query === PR_QUERY) {
          const pr = this.prs.get(PR_URL)!;
          const page = <T>(nodes: T[], key: string) => {
            const start = Number(args.find(a => a.startsWith(key + "="))?.split("=")[1] ?? 0);
            return { pageInfo: { hasNextPage: nodes.length > start + 100, endCursor: String(start + 100) }, nodes: nodes.slice(start, start + 100) };
          };
          const end = Number(args.find(a => a.startsWith("reviews="))?.slice(8) ?? this.reviewNodes?.length ?? 0);
          const start = Math.max(0, end - 100);
          return json({ state: pr.state, isInMergeQueue: false, isCrossRepository: false, headRefOid: pr.head, headRefName: pr.branch, baseRefName: pr.base,
            baseRef: { branchProtectionRule: { requiredStatusCheckContexts: this.required } }, author: { login: this.prAuthor },
            reviews: { totalCount: this.reviewNodes?.length ?? this.reviews, nodes: this.reviewNodes?.slice(start, end),
              pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) } },
            comments: args.includes("withVerdicts=true") ? page(this.prComments, "comments") : undefined,
            commits: { nodes: [{ commit: { oid: this.checkHead ?? pr.head, statusCheckRollup: { contexts: page(this.checks, "checks") } } }] },
            reviewThreads: page(this.threads.map(t => ({ id: t.id, path: t.path ?? "apps/web/cart.ts", line: t.line ?? 2, isResolved: t.isResolved,
              comments: { nodes: [{ author: { login: t.login }, body: t.body }] } })), "threads") });
        }
        if (last === ".data.node") return json({ isResolved: thread!.isResolved, pullRequest: { url: PR_URL, state: "OPEN", headRefOid: this.prs.get(PR_URL)!.head } });
        if (last === ".data.node.pullRequest.url") return `${thread ? PR_URL : ""}\n`;
        if (last.startsWith(".data.node.comments.nodes[0]")) return `PRRC_${id}\t${thread!.login}\n`;
        if (last === ".data.addPullRequestReviewThreadReply.comment.url") return `${PR_URL}#discussion_r1\n`;
        if (last === ".data.resolveReviewThread.thread.isResolved") { thread!.isResolved = true; return "true\n"; }
        if (last === ".data.addReaction.reaction.content") return `${args.find(x => x.startsWith("content="))!.slice(8)}\n`;
      }
    }
    throw new Error(`not a call this fake GitHub serves: gh ${args.join(" ")}`);
  };
}

/** Worker.ts as files: a started build is alive until the test finishes it the way CodexProgress does. */
class FakeWorker implements Builds {
  started: (Parameters<Builds["start"]>[0] & { placement: Placement })[] = [];
  states = new Map<string, BuildLook>();
  constructor(readonly root: string) {}
  dir = (slug: string) => join(this.root, slug);
  /** What the run folder said about the launch at the moment of the spawn. */
  async start(o: Parameters<Builds["start"]>[0]) {
    const placed = join(this.dir(o.slug), "orchestrator.json");
    this.started.push({ ...o, placement: existsSync(placed) ? JSON.parse(readFileSync(placed, "utf8")) : null });
    this.states.set(o.slug, { kind: "running" });
  }
  async look(slug: string, lane: string): Promise<BuildLook> {
    const file = join(this.dir(slug), `${lane}-result.json`);
    if (existsSync(file)) return { kind: "result", result: JSON.parse(readFileSync(file, "utf8")) };
    return this.states.get(slug)!;
  }
  /** The run ends: its result, its patch beside it, and the patch applied to the checkout. `result`: more of the result line. */
  async finish(o: { verdict?: string; final?: string; patch?: string; reason?: string; result?: Record<string, unknown> } = {}, run = this.started.at(-1)!) {
    this.states.delete(run.slug);
    const patch = o.patch ?? PATCH;
    if (patch) {
      writeFileSync(join(this.dir(run.slug), `${run.lane}-run.patch`), patch);
      writeFileSync(join(dir, "applied.patch"), patch);
      await git(["apply", join(dir, "applied.patch")], run.cwd);
    }
    writeFileSync(join(this.dir(run.slug), `${run.lane}-result.json`), JSON.stringify({
      verdict: o.verdict ?? "success", final_message: o.final ?? "Coupon applied; `bun test` green.", model: "claude-opus-4-1", co_authored_by: "Claude Opus", ...(o.reason && { reason: o.reason }), ...o.result,
    }));
  }
}

type Review = { verdict: string; findings: unknown[] };
/**
 * The real gates (`fleet quality --checkout`) with the review lane and the test runner faked; `review` is what the
 * reviewer replies, or one reply per review in turn. `patches` keeps the patch each review judged.
 */
function gatesWith(review: Review | Review[] = { verdict: "pass", findings: [] }) {
  const reviews: string[][] = [], patches: string[] = [];
  const replies = Array.isArray(review) ? review : [review];
  const gates: Gates = async o => {
    const judged = await judgeRun({ runDir: o.runDir, checkout: o.checkout, base: o.base, agent: o.lane, repoUrl: o.repoUrl, builtOn: o.builtOn }, {
      exec: spawnExec,
      boxTests: async () => { throw new Error("no test should run for this patch"); },
      runWorker: async argv => {
        const reply = replies[Math.min(reviews.length, replies.length - 1)];
        reviews.push(argv);
        return { code: 0, err: "", out: JSON.stringify({ verdict: "success", final_message: `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\`` }) };
      },
      accounts: () => ({ accounts: [] }), now: () => now, repoQuality: () => ({ review: true }), localHost: () => null,
    });
    if (judged.published) patches.push(judged.published.patch.toString());
    return { retry: judged.result.retry, ok: judged.result.ok && judged.recorded !== null, problems: qualityProblems(judged.result), findings: judged.result.review.findings.filter(blocksReview) };
  };
  return { gates, reviews, patches };
}

function deps(extra: Partial<LiveDeps> = {}): LiveDeps {
  return { runner: hub.runner, builds: worker, gates: gatesWith().gates, principal: () => PRINCIPAL, maxUnits: 1, now: () => now, questionsPath: join(dir, "questions.jsonl"), ...extra };
}

const orchestration = () => ({ pollIntervalSec: 300, digestAt: "18:00", repos: [repo] });

beforeEach(async () => {
  dir = mkdtempSync(join(import.meta.dir, ".live-test-"));
  process.env.CLAUDE_CONFIG_DIR = join(dir, ".claude");
  process.env.LIFEOS_DIR = dir;
  now = Date.UTC(2026, 11, 16, 12);
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.FLEET_POLICY = join(dir, "policy.json");
  process.env.FLEET_POLICY_ASKS = join(dir, "asks.jsonl");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_QUALITY_DIR = join(dir, "quality");
  process.env.FLEET_QUESTIONS = join(dir, "questions.jsonl");
  process.env.FLEET_REPOS = join(dir, "fleet-repos.json");
  writeFileSync(process.env.FLEET_POLICY, JSON.stringify(POLICY));
  const origin = join(dir, "origin.git"), seed = join(dir, "seed"), clone = join(dir, "project");
  mkdirSync(join(seed, "apps", "web"), { recursive: true });
  writeFileSync(join(seed, "release.toml"), 'name = "shop"\n[env.staging]\nname = "shop-staging"\n');
  writeFileSync(join(seed, "apps", "web", "cart.ts"), CART);
  writeFileSync(join(seed, "apps/web/package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1" } }));
  mkdirSync(join(seed, "apps/app-b/server"), { recursive: true });
  writeFileSync(join(seed, "apps/app-b/package.json"), JSON.stringify({ devDependencies: { "@playwright/test": "1", vitest: "1" } }));
  mkdirSync(join(seed, "apps/app-b/scripts"));
  writeFileSync(join(seed, nodeFile), `import { test } from "node:test";
import assert from "node:assert/strict";
const manifest = { schema: 1 };
test("schema survives serialization", () => assert.deepEqual(JSON.parse(JSON.stringify(manifest)), manifest));
test("schema keys are unique", () => assert.equal(Object.keys(manifest).length, 1));
`);
  writeFileSync(join(seed, "apps/app-b/vitest.config.ts"), "export default { test: { dir: 'server' } };");
  writeFileSync(join(seed, "apps/app-b/server/package.json"), JSON.stringify({ devDependencies: { jest: "1" } }));
  writeFileSync(join(seed, "apps/app-b/server/vitest.d1.config.ts"), "export default { test: { include: ['**/*.d1.test.ts'] } };");
  writeFileSync(join(seed, "apps/app-b/server/x.test.ts"), `import { test, expect } from "vitest";
test("audit actor survives serialization", () => {
  const event = { actor: "operator" };
  expect(JSON.parse(JSON.stringify(event)).actor).toBe(event.actor);
});
`);
  writeFileSync(join(seed, "apps", "web", "checkout.spec.ts"), `import { test, expect } from "@playwright/test";
test("checkout loads", async ({ page }) => { await page.goto("/checkout"); await expect(page).toHaveTitle("Checkout"); });
`);
  writeFileSync(join(seed, "cart.test.ts"), `import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
test("cart implementation installed", () => expect(existsSync("apps/web/cart.ts")).toBe(true));
`);
  mkdirSync(join(seed, "apps", "api"), { recursive: true });
  writeFileSync(join(seed, "apps", "api", "orders.ts"), "export const orderTotal = () => roundCents(0);\n");
  await git(["init", "-q", "-b", "main", seed]);
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "-C", seed, "add", "."]);
  await git(["-c", "user.name=t", "-c", "user.email=t@t", "-C", seed, "commit", "-q", "-m", "seed"]);
  await git(["clone", "-q", "--bare", seed, origin]);
  await git(["clone", "-q", origin, clone]);
  await git(["-C", clone, "remote", "set-url", "origin", `https://github.com/${SLUG}.git`]);
  for (const [k, v] of [["user.name", "fleet"], ["user.email", "fleet@localhost"]]) await git(["-C", clone, "config", k!, v!]);
  hub = new FakeGitHub((await git(["-C", clone, "rev-parse", "origin/main"])).trim());
  hub.mergeSha = hub.originMain;
  worker = new FakeWorker(join(dir, "work"));
  ledger = new Ledger(process.env.FLEET_LEDGER, { now: () => now, onCorrupt: m => { throw new Error(m); } });
  repo = { repo: SLUG, clone, priority: ["apps/web"], hold: [], slots: [], proof: checkedProof({
    classes: { interactive: "hosted-walk", logic: "fail-before" }, defaultClass: "logic",
    uiPaths: ["**/print.ts"], rules: [{ class: "interactive", paths: ["**/print.ts"], issue: "printing" },
      { class: "logic", allPaths: true, paths: ["**/*.ts", "**/*.js"] }],
    hostedLane: "mac", deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 45000, files: ["release.toml"] },
  }) };
  writeFileSync(process.env.FLEET_REPOS, JSON.stringify({ orchestrate: orchestration() }));
});

afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

const asks = () => existsSync(process.env.FLEET_POLICY_ASKS!) ? readFileSync(process.env.FLEET_POLICY_ASKS!, "utf8").trim().split("\n").map(l => JSON.parse(l)) : [];
/** A gh call as the test reads it: GraphQL documents shortened to their first word and field. */
const shown = (args: string[]) => args.map(a => a.startsWith("query=") ? `query=${a.slice(6).split(/[\s(]/)[0]}` : a);
const branchOf = (head: string) => `fleet/project-42-${head.slice(0, 12)}`;

function answersPatch(answers: unknown[]) {
  return "diff --git a/thread-answers.json b/thread-answers.json\nnew file mode 100644\n--- /dev/null\n+++ b/thread-answers.json\n@@ -0,0 +1 @@\n+" + JSON.stringify(answers) + "\n";
}

function followPatch(items: unknown[]) {
  return answersPatch(items).replaceAll("thread-answers.json", "follow-ups.json");
}

function threadReply(id: string) {
  return hub.gh.find(args => args.includes("id=" + id) && args.some(a => a.startsWith("body=")))
    ?.find(a => a.startsWith("body="))?.slice(5);
}

async function openForReview(d = deps()) {
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  await worker.finish({ result: { checks_status: "pass" } });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  return { ...hub.prs.get(PR_URL)! };
}

test("a merged PR releases the build and its box leftover before placing verification", async () => {
  const { branch, head } = await openForReview();
  const run = worker.started[0]!;
  await git(["branch", branch, head], repo.clone);
  const host = { name: "test", ssh: "box" };
  process.env.FLEET_ROSTER = join(dir, "roster.json");
  saveRoster({ machines: [{ ...host, os: "linux", owned: true, enrolled: new Date(now).toISOString() }] });
  const box = join(dir, "fleet", "worker", "box-run");
  mkdirSync(join(box, "work"), { recursive: true });
  const record = runRecordFor({ host, id: "box-run", runner: "claude", shipped: [], stayed: [], bytes: 0 },
    { agent: "Opus", model: "opus", effort: "high", timeoutMs: 60000, net: "off" },
    { cwd: run.cwd, build: true, binding: null, startMs: 1, startCommit: null, eventsStart: 0, localBytes: 0, promptBytes: 20 });
  const checkpoint = join(worker.dir(run.slug), "fleet-run-opus.json");
  saveRun(checkpoint, record);
  const d = deps({ cleanupTransport: (machine, command) => {
    expect(machine.ssh).toBe("box");
    return { argv: ["/bin/sh", "-c", command], env: { HOME: dir } };
  } });
  await livePass(repo, ledger, d);
  expect(existsSync(run.cwd) && existsSync(box)).toBe(true);
  await git(["merge", "--ff-only", branch], repo.clone);
  hub.prs.get(PR_URL)!.state = "MERGED";
  hub.merged = [mergedFix];
  const pass = await livePass(repo, ledger, d);
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  expect(worker.started[1]!.readOnly).toBe(true);
  expect(existsSync(worker.started[1]!.cwd)).toBe(true);
  expect(existsSync(run.cwd)).toBe(false);
  expect(await git(["worktree", "list"], repo.clone)).not.toContain(run.cwd);
  expect(await git(["branch", "--list", branch], repo.clone)).toBe("");
  expect(existsSync(box)).toBe(false);
  expect(existsSync(checkpoint)).toBe(false);
});

test("closing a PR removes earlier clean runs, keeps dirty work and explains Git's refusal", async () => {
  await livePass(repo, ledger, deps());
  const first = worker.started[0]!;
  worker.states.set(first.slug, { kind: "gone", why: "lost worker" });
  now += RUN_LEASE_MS + 1;
  await livePass(repo, ledger, deps());
  const last = worker.started[1]!;
  await worker.finish();
  await livePass(repo, ledger, deps());
  await git(["worktree", "add", "--detach", first.cwd, "main"], repo.clone);
  const repair = join(worker.dir(first.slug), "repair.json");
  writeFileSync(repair, JSON.stringify({ worktree: first.cwd }));
  const pr = hub.prs.get(PR_URL)!;
  await git(["branch", pr.branch, pr.head], repo.clone);
  writeFileSync(join(last.cwd, "notes.txt"), "unfinished");
  pr.state = "CLOSED";
  const pass = await livePass(repo, ledger, deps());
  expect((await ledger.get(KEY))!.state).toBe("blocked");
  expect(existsSync(first.cwd)).toBe(false);
  expect(existsSync(repair)).toBe(false);
  expect(readFileSync(join(last.cwd, "notes.txt"), "utf8")).toBe("unfinished");
  expect(await git(["branch", "--list", pr.branch], repo.clone)).toContain(pr.branch);
  const refusal = pass.errors.find(r => r.what.includes(last.cwd));
  expect(refusal?.what).toMatch(/modified|untracked|uncommitted/);
});

test("a PR closing during repair cannot force-remove its shared checkout", async () => {
  await openForReview();
  hub.threads = [{ id: "T", login: CODEX, isResolved: false, body: "Missing fallback." }];
  await livePass(repo, ledger, deps());
  const [build, repair] = worker.started;
  expect(repair!.cwd).toBe(build!.cwd);
  await worker.finish({ patch: REPAIR, result: { checks_status: "pass" } });
  const notes = join(build!.cwd, "notes.txt");
  writeFileSync(notes, "uncommitted");
  hub.prs.get(PR_URL)!.state = "CLOSED";
  const result = await livePass(repo, ledger, deps());
  expect(result.errors).toHaveLength(1);
  expect(readFileSync(notes, "utf8")).toBe("uncommitted");
  rmSync(notes);
  const retry = await livePass(repo, ledger, deps());
  expect(retry.errors).toEqual([]);
  expect(retry.rows.filter(r => r.what.includes(build!.cwd))).toHaveLength(1);
  expect(existsSync(build!.cwd)).toBe(false);
});

test("sweep previews bytes, respects repo and PR state, and cleans a previously reconciled verify unit", async () => {
  worker = new FakeWorker(join(dir, "MEMORY", "WORK"));
  await openForReview();
  const run = worker.started[0]!;
  const repair = join(worker.dir(run.slug), "repair.json");
  writeFileSync(repair, JSON.stringify({ worktree: run.cwd }));
  const other = { ...repo, repo: "org/other", clone: join(dir, "other") };
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: { ...orchestration(), repos: [repo, other] } }));
  const out: string[] = [];
  const log = spyOn(console, "log").mockImplementation(line => { out.push(line); });
  try {
    expect(await orchestrateCli(["sweep"], hub.runner)).toBe(0);
    expect(existsSync(run.cwd)).toBe(true);
    hub.prs.get(PR_URL)!.state = "MERGED";
    hub.merged = [mergedFix];
    expect(await orchestrateCli(["poll", "--dry", "--repo", SLUG], hub.runner)).toBe(0);
    expect((await ledger.get(KEY))!.triage.verdict).toBe("verify");
    expect(await orchestrateCli(["sweep", "--repo", other.repo], hub.runner)).toBe(0);
    out.length = 0;
    expect(await orchestrateCli(["sweep", "--repo", SLUG, "--dry-run"], hub.runner)).toBe(0);
    expect(out.join("\n")).toContain(run.cwd);
    expect(out.join("\n")).toMatch(/[1-9]\d* bytes/);
    expect(existsSync(run.cwd) && existsSync(repair)).toBe(true);
    expect(await orchestrateCli(["sweep"], hub.runner)).toBe(0);
    expect(existsSync(run.cwd)).toBe(false);
    expect(existsSync(repair)).toBe(false);
    expect(await orchestrateCli(["sweep"], hub.runner)).toBe(0);
  } finally { log.mockRestore(); }
});

async function dependencyUpdate() {
  hub.issues = [];
  repo.dependencyPrs = { branchPrefixes: ["updates/"], authors: [PRINCIPAL] };
  const branch = "updates/test-runner", path = "apps/web/package.json";
  const manifest = JSON.stringify({ devDependencies: { "@playwright/test": "2" } });
  writeFileSync(join(repo.clone, path), manifest);
  await git(["commit", "-qm", "Update test runner", "--", path], repo.clone);
  const head = (await git(["rev-parse", "HEAD"], repo.clone)).trim();
  hub.prs.set(PR_URL, { head, branch, base: "main", state: "OPEN" });
  hub.open = [{ number: 501, url: PR_URL, headRefName: branch, headRefOid: head, files: [{ path }], author: { login: PRINCIPAL } }];
  return { key: `${SLUG}#501`, head, branch, path, manifest };
}

test("repair a dependency PR from its own head, gate the whole change and answer through act", async () => {
  const { key, head, branch, path, manifest } = await dependencyUpdate();
  const { gates, patches } = gatesWith();
  const d = deps({ gates });
  hub.required = ["tests"];
  hub.checks = [{ context: "tests", state: "FAILURE", isRequired: true, description: "old API removed" }];
  hub.threads = [{ id: "T", login: CODEX, isResolved: false, body: "Fix the caller." }];
  const first = await livePass(repo, ledger, d);
  expect(first.errors).toEqual([]);
  expect(first.placed).toEqual([key]);
  const repair = worker.started[0]!;
  expect(repair.placement).toMatchObject({ key, base: head, start: hub.originMain });
  expect(readFileSync(join(repair.cwd, path), "utf8")).toBe(manifest);
  for (const text of ["Dependency update", "Fix our code so the new version works", "Never revert", "pin the dependency back",
    "lockfiles only on the Linux box", "pinned package manager", "old API removed", "Fix the caller.", PR_URL, branch])
    expect(repair.brief).toContain(text);
  expect((await livePass(repo, ledger, d)).placed).toEqual([]);
  expect(asks()).toEqual([]);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], push: "ask" } } }));
  await worker.finish({ patch: PATCH + answersPatch([{ threadId: "T", action: "fixed", reply: "Updated the caller and tested it." }]),
    result: { checks_status: "pass" } });
  const waiting = await livePass(repo, ledger, d);
  expect(waiting.errors).toEqual([]);
  expect(waiting.rows).toContainEqual({ key, what: expect.stringContaining("push waits for the principal") });
  expect(hub.pushed.size).toBe(0);
  expect(hub.threads[0]!.isResolved).toBe(false);
  expect(patches[0]).toContain(path);
  expect(patches[0]).toContain("applyCoupon(1)");
  expect(patches[0]).not.toContain("thread-answers");
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  const next = hub.prs.get(PR_URL)!.head;
  expect(next).not.toBe(head);
  expect([...hub.pushed]).toEqual([[branch, next]]);
  expect((await git(["rev-parse", next + "^"], repair.cwd)).trim()).toBe(head);
  expect(hub.threads[0]!.isResolved).toBe(true);
  expect((await ledger.get(key))?.state).toBe("pr-open");
  hub.checks = [{ context: "tests", state: "PENDING", isRequired: true }];
  expect((await livePass(repo, ledger, d)).rows[0]!.what).toContain("waiting for required CI");
  hub.checks[0]!.state = "SUCCESS";
  hub.reviews = 1;
  expect((await livePass(repo, ledger, d)).rows[0]!.what).toContain("1/2");
  expect(asks().some(a => a.action === "merge")).toBe(false);
  hub.reviews = 2;
  await livePass(repo, ledger, d);
  expect(asks().at(-1)).toMatchObject({ action: "merge", state: "pending", subject: "#501@" + next });
  expect(hub.gh.some(a => a.includes("edit") || a.includes("create") || a.includes("PATCH") || a.includes("merge") ||
    a.some(s => s.includes("updatePullRequest")) || a[0] === "issue" && a[1] === "view")).toBe(false);
  hub.open = [];
  hub.prs.get(PR_URL)!.state = "MERGED";
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect((await ledger.get(key))?.state).toBe("merged");
  expect(existsSync(repair.cwd)).toBe(false);
});

test("a review alone triggers a repair and a rebuttal resolves it without a push", async () => {
  const { key, head } = await dependencyUpdate();
  hub.threads = [{ id: "T", login: CODEX, isResolved: false, body: "Is the new version pinned?" }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([key]);
  expect(asks()).toEqual([]);
  await worker.finish({ patch: answersPatch([{ threadId: "T", action: "rebutted", reply: "The manifest requires version 2." }]),
    result: { checks_status: "pass" } });
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect(pass.rows).toContainEqual({ key, what: "resolved T (rebutted)" });
  expect(hub.prs.get(PR_URL)!.head).toBe(head);
  expect(hub.pushed.size).toBe(0);
  delete repo.dependencyPrs;
  expect((await livePass(repo, ledger, deps())).held[0]?.key).toBe(key);
  expect(asks()).toEqual([]);
});

test("a dependency hold stops adoption, a stale snapshot stops merge, and merge off stays off", async () => {
  const { key, head, path } = await dependencyUpdate();
  repo.offLimits = [path];
  expect((await livePass(repo, ledger, deps())).held).toEqual([{ key, what: expect.stringContaining(path) }]);
  expect(await ledger.list()).toEqual([]);
  repo.offLimits = [];
  hub.open[0]!.headRefOid = hub.originMain;
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("changed since polling");
  hub.open[0]!.headRefOid = head;
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], merge: "off" } } }));
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("merge is off");
  expect(asks()).toEqual([]);
  expect(worker.started).toEqual([]);
});

test("a dependency PR closed during repair ends without publishing or closing an issue", async () => {
  const { key } = await dependencyUpdate();
  hub.checks = [{ context: "build", state: "FAILURE", isRequired: true }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([key]);
  hub.open = [];
  hub.prs.get(PR_URL)!.state = "CLOSED";
  await livePass(repo, ledger, deps());
  expect((await ledger.get(key))?.state).toBe("dispatched");
  await worker.finish({ patch: "", verdict: "failed" });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect((await ledger.get(key))?.state).toBe("closed");
  expect(existsSync(worker.started[0]!.cwd)).toBe(false);
  expect(hub.closed).toBe(0);
  expect(hub.pushed.size).toBe(0);
});

test("a new off-limits path during a dependency repair prevents publication", async () => {
  const { key } = await dependencyUpdate();
  hub.checks = [{ context: "build", state: "FAILURE", isRequired: true }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([key]);
  repo.offLimits = ["auth"];
  hub.open[0]!.files.push({ path: "auth/session.ts" });
  await worker.finish({ result: { checks_status: "pass" } });
  expect((await livePass(repo, ledger, deps())).held).toEqual([{ key, what: expect.stringContaining("auth/session.ts") }]);
  expect((await ledger.get(key))?.state).toBe("held");
  expect(hub.pushed.size).toBe(0);
  expect(asks()).toEqual([]);
});

test("PR repair batches duplicate findings and a test warning, carries rulings and pushes once before replying", async () => {
  const { gates, patches } = gatesWith();
  const d = deps({ gates });
  const { branch, head } = await openForReview(d);
  const quote = "Keep the zero-value coupon valid.";
  await ledger.ask(KEY, "coupon", "Is zero valid?");
  const answer = answerFor("coupon", quote, [{ kind: "transcript", role: "user", text: quote }]);
  if (!answer.ok) throw new Error(answer.reason);
  await ledger.resume(KEY, answer.ruling);
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: { ...orchestration(), repos: [{ ...repo, codexLoginPattern: "^custom-review$" }] } }));
  hub.threads = [
    { id: "A", login: "custom-review", isResolved: false, path: "apps/web/cart.ts", line: 2, body: "A missing coupon yields undefined." },
    { id: "B", login: "second-bot", isResolved: false, path: "apps/web/cart.ts", line: 2, body: "Return zero for a missing coupon." },
    { id: "C", login: "test-review", isResolved: false, path: "cart.test.ts", line: 3, body: "Exercise the missing coupon." },
  ];
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  const repair = worker.started[1]!;
  expect(repair.cwd).toBe(worker.started[0]!.cwd);
  expect(repair.placement.base).toBe(head);
  for (const t of hub.threads) for (const s of [t.id, t.login, t.body, t.path!, '"line":' + t.line]) expect(repair.brief).toContain(s);
  for (const s of [quote, "regression test", "HIGH or CRITICAL", "Deferred to a follow-up issue", "thread-answers.json", "rebutted", "react"]) expect(repair.brief).toContain(s);
  expect((await livePass(repo, ledger, d)).placed).toEqual([]);
  expect(worker.started).toHaveLength(2);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], push: "ask" } } }));
  await worker.finish({ patch: REPAIR + answersPatch([
    { threadId: "A", action: "fixed", reply: "Added a fallback.", react: "up" },
    { threadId: "B", action: "fixed", reply: "Covered in the same fix.", react: "down" },
    { threadId: "C", action: "rebutted", reply: " " },
    { threadId: "unrelated", action: "fixed", reply: "Different PR." },
  ]), result: { checks_status: "pass" } });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect(asks()).toMatchObject([{ action: "push", state: "pending" }]);
  expect(hub.pushed.get(branch)).toBe(head);
  expect(hub.threads.some(t => t.isResolved)).toBe(false);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  const pass = await livePass(repo, ledger, d);
  expect(pass.errors).toEqual([]);
  expect(pass.rows.at(-1)!.what).toContain("thread C by test-review waits");
  const next = hub.prs.get(PR_URL)!.head;
  expect(next).not.toBe(head);
  expect([...hub.pushed]).toEqual([[branch, next]]);
  expect((await git(["rev-parse", next + "^"], repair.cwd)).trim()).toBe(head);
  expect(await git(["status", "--porcelain"], repair.cwd)).toBe("");
  expect(patches).toHaveLength(2);
  expect(patches[1]).toContain("applyCoupon(1) ?? 0");
  expect(patches[1]).not.toContain("thread-answers");
  expect(hub.threads.map(t => t.isResolved)).toEqual([true, true, false]);
  expect(hub.gh.flat().filter(a => a.startsWith("content="))).toEqual(["content=THUMBS_UP"]);
  expect(hub.gh.filter(a => a.includes("create"))).toHaveLength(1);
  const history = asks();
  expect(history.filter(a => a.state === "pending")).toHaveLength(1);
  const before = readFileSync(process.env.FLEET_LEDGER!, "utf8");
  now += 120_000;
  expect((await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), d)).placed).toEqual([]);
  expect(readFileSync(process.env.FLEET_LEDGER!, "utf8")).toBe(before);
  expect(asks()).toEqual(history);
  hub.threads.push({ id: "D", login: "someone", isResolved: false, body: "One more case." });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  expect(worker.started[2]!.placement.base).toBe(next);
  expect(worker.started[2]!.brief).not.toContain(hub.threads[2]!.body);
});

test("PR repair retries a gated reply without a second push or resolving omitted and newly arrived threads", async () => {
  const { head } = await openForReview();
  const closed = Array.from({ length: 100 }, (_, i) => ({ id: "old" + i, login: CODEX, isResolved: true, body: "Resolved" }));
  hub.threads = [...closed, { id: "late", login: CODEX, isResolved: false, body: "Missing fallback." },
    { id: "omitted", login: "reviewer", isResolved: false, body: "Missing test." }];
  expect((await livePass(repo, ledger, deps({ maxUnits: 0 }))).rows[0]!.what).toContain("free build slot");
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect(worker.started[1]!.brief).toContain("Missing fallback.");
  hub.threads.push({ id: "new", login: CODEX, isResolved: false, body: "Arrived during the repair." });
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "answer-review": "ask" } } }));
  await worker.finish({ patch: REPAIR + answersPatch([
    { threadId: "late", action: "fixed", reply: "Added a fallback." },
    { threadId: "new", action: "fixed", reply: "Not assigned to me." },
  ]) });
  let pushes = 0;
  const d = deps({ runner: async (file, args, cwd) => {
    if (file === "git" && args.includes("push")) pushes++;
    return hub.runner(file, args, cwd);
  } });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  const next = hub.prs.get(PR_URL)!.head;
  expect(next).not.toBe(head);
  expect(asks()).toMatchObject([{ action: "answer-review", subject: expect.stringContaining(next + " thread late") }]);
  const before = readFileSync(process.env.FLEET_LEDGER!, "utf8");
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect(readFileSync(process.env.FLEET_LEDGER!, "utf8")).toEqual(before);
  expect(hub.threads[100]!.isResolved).toBe(false);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  const answered = await livePass(repo, ledger, d);
  expect(answered.errors).toEqual([]);
  expect(answered.rows.some(r => r.what.includes("thread omitted"))).toBe(true);
  expect(hub.threads.slice(100).map(t => t.isResolved)).toEqual([true, false, false]);
  expect(pushes).toBe(1);
  expect(worker.started).toHaveLength(2);
});

test("PR merge waits for required checks on this head and submitted reviews across the PR", async () => {
  const { head } = await openForReview();
  const before = readFileSync(process.env.FLEET_LEDGER!, "utf8");
  hub.required = ["build"];
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("waiting for required CI: build");
  hub.checks = [{ isRequired: true, name: "build", status: "IN_PROGRESS" }, { isRequired: false, context: "lint", state: "FAILURE" }];
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("waiting for required CI: build");
  hub.checks[0] = { isRequired: true, name: "build", status: "COMPLETED", conclusion: "SUCCESS" };
  hub.checkHead = hub.originMain;
  expect((await livePass(repo, ledger, deps())).errors[0]!.what).toContain("head changed");
  hub.checkHead = head;
  hub.reviews = 1;
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("1/2");
  expect(asks()).toEqual([]);
  expect(readFileSync(process.env.FLEET_LEDGER!, "utf8")).toBe(before);
  expect(worker.started).toHaveLength(1);
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: { ...orchestration(), repos: [{ ...repo, minReviews: 1 }] } }));
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
  expect(PR_QUERY).toContain("states:[APPROVED, CHANGES_REQUESTED, COMMENTED]");
  expect(PR_QUERY).toContain("nodes { author { login } commit { oid } }");
  expect(PR_QUERY).toContain("comments(first:100, after:$comments) @include(if:$withVerdicts)");
  expect(hub.gh.some(args => args.includes("withVerdicts=true"))).toBe(false);
  expect(PR_QUERY).toContain("isRequired(pullRequestNumber:$number)");
});

const submitted = (login: string, oid: string | null) => ({ author: { login }, commit: oid ? { oid } : null });
const verdict = (login: string, body: string) => ({ author: { login }, body });

test("review rounds survive ledger replay, defer each finding once, then limit new repairs to CI", async () => {
  repo.mergeGate = { maxRounds: 2 };
  const { patches, gates } = gatesWith();
  const d = deps({ gates });
  await openForReview(d);
  hub.threads = [{ id: "A", login: CODEX, isResolved: false, body: "Missing fallback." }];
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  expect(worker.started.at(-1)!.brief).toContain("round 1");
  expect(worker.started.at(-1)!.brief).toContain("HIGH or CRITICAL");
  await worker.finish({ patch: REPAIR + answersPatch([{ threadId: "A", action: "fixed", reply: "Added fallback." }]) });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);

  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  hub.threads.push({ id: "B", login: CODEX, isResolved: false, body: "Extract helper." },
    { id: "C", login: CODEX, isResolved: false, body: "Rename total." });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  const repair = worker.started.at(-1)!;
  for (const text of ["round 2", "HIGH or CRITICAL", "MEDIUM", "small and safe", "LOW", "nit",
    "follow-ups.json", "Never re-request"]) expect(repair.brief).toContain(text);
  const finding = { title: "Extract helper", body: "Move the fallback to a helper.", threadId: "B" };
  const patch = followPatch([finding, finding, { ...finding, threadId: "C", title: "Rename total" }, { ...finding, threadId: "unassigned" }])
    + answersPatch([{ threadId: "B", action: "rebutted", reply: "Separate cleanup." }]);
  await worker.finish({ patch });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect(hub.followUps).toEqual([]);
  expect(asks().map(a => a.action)).toEqual(["open-issue", "open-issue"]);
  for (const ask of asks()) withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, ask.id, true));
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "answer-review": "ask" } } }));
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect(hub.followUps.map(i => i.title)).toEqual(["Extract helper", "Rename total"]);
  expect(hub.followUps[0]!.body).toContain(attribute(finding.body));
  expect(hub.threads.slice(1).every(t => !t.isResolved)).toBe(true);
  const replies = asks().filter(a => a.action === "answer-review");
  expect(replies).toHaveLength(2);
  for (const ask of replies) withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, ask.id, true));
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  expect(hub.followUps).toHaveLength(2);
  expect(hub.threads.every(t => t.isResolved)).toBe(true);
  for (const [i, id] of ["B", "C"].entries()) {
    expect(hub.gh.some(args => args.includes("id=" + id) && args.some(a => a.startsWith("body=") && a.includes(hub.followUps[i]!.url)))).toBe(true);
  }
  expect(await git(["status", "--porcelain"], repair.cwd)).toBe("");
  expect(readFileSync(join(worker.dir(repair.slug), "handback.patch"), "utf8")).toBe(patch);
  expect(patches.join("")).not.toContain("follow-ups.json");
  expect((await ledger.get(KEY))!.state).toBe("pr-open");

  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "open-issue": "auto" } } }));
  hub.threads.push({ id: "D", login: CODEX, isResolved: false, body: "Improve error text." });
  const limit = await livePass(repo, ledger, d);
  expect(limit.errors).toEqual([]);
  expect(limit.rows[0]!.what).toContain("rounds exhausted (2/2)");
  expect(limit.placed).toEqual([]);
  expect(hub.followUps[2]!.body).toContain("Improve error text.");
  expect(threadReply("D")).toContain("repair rounds exhausted (2/2)");
  expect(threadReply("D")).toContain(hub.followUps[2]!.url);
  expect(hub.threads.at(-1)!.isResolved).toBe(true);
  expect(asks().at(-1).action).toBe("merge");
  hub.threads.push({ id: "E", login: CODEX, isResolved: false, body: "Change color." });
  hub.checks = [{ isRequired: true, context: "compile", state: "FAILURE", description: "Broken build" }];
  const ci = await livePass(repo, ledger, d);
  expect(ci.placed).toEqual([KEY]);
  expect(worker.started.at(-1)!.brief).not.toContain("Change color.");
  expect((await ledger.get(KEY))!.attempts.at(-1)!.prRepair).toMatchObject({ threadIds: [], checks: ["compile"] });
});

test("a mixed repair publishes only code and links the deferred issue on the new head", async () => {
  repo.mergeGate = { maxRounds: 2 };
  const { gates, patches } = gatesWith();
  const d = deps({ gates });
  const { head } = await openForReview(d);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "open-issue": "auto" } } }));
  hub.threads = [{ id: "incorrect", login: CODEX, isResolved: false, body: "Old behavior required." }];
  await livePass(repo, ledger, d);
  await worker.finish({ patch: answersPatch([{ threadId: "incorrect", action: "rebutted", reply: "The requirement changed." }]) });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  hub.threads.push({ id: "fix", login: CODEX, isResolved: false, body: "Fallback required." },
    { id: "nit", login: CODEX, isResolved: false, body: "Format total." });
  await livePass(repo, ledger, d);
  await worker.finish({ patch: REPAIR + followPatch([{ threadId: "nit", title: "Format total", body: "Use the shared formatter." }])
    + answersPatch([{ threadId: "fix", action: "fixed", reply: "Added fallback." }]) });
  const pass = await livePass(repo, ledger, d);
  expect(pass.errors).toEqual([]);
  const next = hub.prs.get(PR_URL)!.head;
  expect(next).not.toBe(head);
  expect(hub.followUps).toHaveLength(1);
  expect(hub.followUps[0]!.body).toContain(next);
  expect(hub.threads.every(t => t.isResolved)).toBe(true);
  expect(patches.at(-1)).toContain("applyCoupon(1) ?? 0");
  expect(patches.at(-1)).not.toContain("follow-ups.json");
  expect(patches.at(-1)).not.toContain("thread-answers.json");
  expect(await git(["diff", "--name-only", head, next], repo.clone)).toBe("apps/web/cart.ts\n");
});

const deltaReview = { lane: "sol", name: "Release" };

test("stale adopted reviews request both actions once per head, then use a delta after an external push", async () => {
  const { key, head } = await dependencyUpdate();
  const reviewers = ["copilot-pull-request-reviewer[bot]", "alpha"];
  const comment = "@codex review";
  repo.mergeGate = { exactHead: true, maxRounds: 2, requestReview: { comment, reviewers }, deltaReview };
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "request-review": "auto" } } }));
  hub.reviewNodes = [submitted("alpha", hub.originMain), submitted("beta", hub.originMain)];
  const pollHead = async (oid: string) => {
    hub.open[0]!.headRefOid = hub.prs.get(PR_URL)!.head = oid;
    const pass = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
    expect(pass.errors).toEqual([]);
    return pass;
  };
  const first = "a".repeat(40), second = "a".repeat(39) + "b";
  expect((await pollHead(first)).rows).toContainEqual({ key, what: `requested review round 1 at ${first.slice(0, 12)}` });
  expect((await pollHead(first)).placed).toEqual([]);
  expect(hub.prComments.map(c => c.body)).toEqual([attribute(comment)]);
  expect(hub.requestedReviews).toEqual([reviewers]);
  expect((await pollHead(second)).rows).toContainEqual({ key, what: `requested review round 2 at ${second.slice(0, 12)}` });
  expect(worker.started).toHaveLength(0);
  expect((await pollHead(head)).placed).toEqual([key]);
  expect(worker.started[0]).toMatchObject({ readOnly: true, placement: { base: head } });
  expect(worker.started[0]!.brief).toContain(`git diff ${hub.originMain} ${head}`);
  await worker.finish({ patch: "", final: "APPROVE" });
  await pollHead(head);
  await pollHead(head);
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
  expect(hub.requestedReviews).toEqual([reviewers, reviewers]);
  expect(hub.prComments.map(c => c.body)).toEqual([attribute(comment), attribute(comment), attribute(`Release review at ${head}\n\n**APPROVE**`)]);
});

test("stale requests wait for eligible history and skip a partially reviewed head even without deltaReview", async () => {
  const { head } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 2, reviewers: ["alpha", "beta"], requestReview: { comment: "@audit check" } };
  hub.reviewNodes = [submitted("Owner", hub.originMain), submitted("other", hub.originMain), submitted("alpha", null)];
  const waiting = `waiting for post-PR reviews at ${head.slice(0, 12)}: 0/2 (none), need 2 more, missing: alpha, beta`;
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toBe(waiting);
  hub.reviewNodes.push(submitted("Alpha", hub.originMain), submitted("beta", head));
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("1/2");
  expect(hub.prComments).toEqual([]);
  hub.reviewNodes.pop();
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toBe(`requested review round 1 at ${head.slice(0, 12)}`);
  expect(hub.prComments.map(c => c.body)).toEqual([attribute("@audit check")]);
  expect(asks()).toEqual([]);
});

test("stale requests resume only the pending action after approval, even on the final round", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { exactHead: true, maxRounds: 1, requestReview: { comment: "@audit check", reviewers: ["beta"] } };
  hub.reviewNodes = [submitted("Alpha", hub.originMain)];
  const first = await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "request-review", state: "pending" }]);
  expect(first.rows.map(r => r.what)).toEqual([`requested review round 1 at ${head.slice(0, 12)}`,
    `request-review waits: fleet policy decide ${asks()[0].id} yes`]);
  expect(hub.requestedReviews).toEqual([]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  const replay = new Ledger(process.env.FLEET_LEDGER!);
  expect((await livePass(repo, replay, deps())).errors).toEqual([]);
  await livePass(repo, replay, deps());
  expect(hub.prComments.map(c => c.body)).toEqual([attribute("@audit check")]);
  expect(hub.requestedReviews).toEqual([["beta"]]);
  expect(asks().at(-1)).toMatchObject({ action: "request-review", subject: expect.stringContaining(head), consumedAt: expect.any(String) });
});

test("stale requests bind even a repeated comment to the approved head", async () => {
  const { head, key } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 1, requestReview: { comment: "@audit check" } };
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { comment: "ask" } } }));
  hub.reviewNodes = [submitted("alpha", hub.originMain)];
  await livePass(repo, ledger, deps());
  expect(asks()[0].subject).toContain(head);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  const next = "b".repeat(40);
  hub.open[0]!.headRefOid = hub.prs.get(PR_URL)!.head = next;
  await livePass(repo, ledger, deps());
  expect(asks().at(-1)).toMatchObject({ action: "comment", state: "pending", subject: expect.stringContaining(next) });
  expect(hub.prComments).toEqual([]);
  expect((await ledger.get(key))?.requestedReviews).toBeUndefined();
});

test("stale requests spend nothing on a pending policy ask and never repeat a POST after a lost response", async () => {
  const { key, head } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 1, requestReview: { reviewers: ["alpha"] }, deltaReview };
  hub.reviewNodes = [submitted("alpha", hub.originMain), submitted("beta", hub.originMain)];
  for (let pass = 0; pass < 2; pass++) {
    expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
    expect((await ledger.get(key))?.requestedReviews).toBeUndefined();
  }
  expect(asks()).toHaveLength(1);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  const lost = await livePass(repo, ledger, deps({ runner: async (file, args, cwd) => {
    const response = await hub.runner(file, args, cwd);
    if (args.includes(`repos/${SLUG}/pulls/501/requested_reviewers`)) throw new Error("lost POST response");
    return response;
  } }));
  expect(lost.errors).toEqual([{ key, what: "lost POST response" }]);
  expect((await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps())).placed).toEqual([key]);
  expect(worker.started[0]).toMatchObject({ readOnly: true, placement: { base: head } });
  expect(hub.requestedReviews).toEqual([["alpha"]]);
});

test("stale requests share the thread repair budget and take precedence over an early Fleet delta", async () => {
  repo.mergeGate = { exactHead: true, maxRounds: 2, requestReview: { comment: "@audit check" }, deltaReview };
  const { head } = await openForReview();
  hub.reviewNodes = [submitted("alpha", head), submitted("beta", head)];
  hub.threads = [{ id: "fix", login: CODEX, isResolved: false, body: "Fix fallback." }];
  await livePass(repo, ledger, deps());
  await worker.finish({ patch: REPAIR + answersPatch([{ threadId: "fix", action: "fixed", reply: "Fixed fallback." }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const next = hub.prs.get(PR_URL)!.head;
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toBe(`requested review round 2 at ${next.slice(0, 12)}`);
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect(worker.started.at(-1)).toMatchObject({ readOnly: true });
  expect(hub.prComments).toHaveLength(1);
});

test("a Fleet repair alone triggers one read-only delta at the published head and its attributed approval covers earlier reviews", async () => {
  repo.mergeGate = { maxRounds: 2, exactHead: true, deltaReview, reviewers: ["alpha", "beta"],
    verdicts: [{ pattern: "^Release review at", name: "Release" }] };
  const { head } = await openForReview();
  hub.reviewNodes = [submitted("alpha", head), submitted("beta", head)];
  hub.threads = [{ id: "fix", login: CODEX, isResolved: false, body: "Fix fallback." }];
  await livePass(repo, ledger, deps());
  await worker.finish({ patch: REPAIR + answersPatch([{ threadId: "fix", action: "fixed", reply: "Fixed fallback." }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const next = hub.prs.get(PR_URL)!.head;
  expect(next).not.toBe(head);
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  const review = worker.started.at(-1)!;
  expect(review).toMatchObject({ lane: "sol", readOnly: true, localReview: true, placement: { base: next } });
  expect(review.brief).toContain(`git diff ${head} ${next}`);
  expect((await git(["rev-parse", "HEAD"], review.cwd)).trim()).toBe(next);
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], comment: "ask" } } }));
  await worker.finish({ patch: "", final: "APPROVE" });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.prComments).toEqual([]);
  expect(asks()).toMatchObject([{ action: "comment" }]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.prComments.map(c => c.body)).toEqual([attribute(`Release review at ${next}\n\n**APPROVE**`)]);
  const merged = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
  expect(merged.errors).toEqual([]);
  expect(merged.rows[0]!.what).toContain("Release@" + next.slice(0, 12));
  expect(asks().at(-1)).toMatchObject({ action: "merge", subject: "#501@" + next });
  expect(worker.started).toHaveLength(3);
  expect(hub.gh.flat().some(arg => arg.includes("requested_reviewers"))).toBe(false);
});

for (const fault of ["BLOCK", "dirty", "moved", "invalid"]) {
  test(`exhausted rounds allow one delta only after eligible reviews, fail closed on ${fault}`, async () => {
    const { head } = await openForReview();
    repo.mergeGate = { exactHead: true, maxRounds: 1, deltaReview: { ...deltaReview, lane: "sonnet" }, reviewers: ["alpha", "beta"] };
    hub.reviewNodes = [submitted("alpha", hub.originMain), submitted("beta", head)];
    expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
    repo.mergeGate.maxRounds = 0;
    hub.reviewNodes = [submitted("owner", hub.originMain), submitted("other", hub.originMain), submitted("beta", head)];
    expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
    hub.reviewNodes.push(submitted("alpha", hub.originMain));
    expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
    expect(worker.started.at(-1)).toMatchObject({ lane: "sonnet", readOnly: true, localReview: false });
    await worker.finish({ patch: fault === "dirty" ? REPAIR : "", final: fault === "BLOCK" ? "**BLOCK**" : fault === "invalid" ? "uncertain" : "APPROVE" });
    if (fault === "moved") hub.prs.get(PR_URL)!.head = hub.originMain;
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    hub.prs.get(PR_URL)!.head = head;
    expect(hub.prComments.map(c => c.body)).toEqual(fault === "BLOCK" ? [attribute(`Release review at ${head}\n\n**BLOCK**`)] : []);
    const again = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
    expect(again.placed).toEqual([]);
    expect(again.rows[0]!.what).toContain(fault === "BLOCK" ? "blocked merge" : "already placed");
    expect(asks()).toEqual([]);
    expect(hub.prs.get(PR_URL)!.head).toBe(head);
  });
}

test("queue depth waits at the limit and passes the exact reviewed head when room returns", async () => {
  repo.mergeGate = { queueDepth: 8, exactHead: true };
  const { head } = await openForReview();
  hub.reviewNodes = [submitted("alpha", head), submitted("beta", head)];
  hub.queued = 8;
  const full = await livePass(repo, ledger, deps());
  expect(full.errors).toEqual([]);
  expect(full.rows[0]!.what).toContain("waiting for queue room (8/8)");
  expect(asks()).toEqual([]);
  hub.queued = 7;
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], merge: "auto" } } }));
  const changed = await livePass(repo, ledger, deps({ runner: async (file, args, cwd) =>
    args.at(-1) === ".head.sha" ? hub.originMain : hub.runner(file, args, cwd) }));
  expect(changed.rows[0]!.what).toContain("PR head changed");
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.gh.filter(args => args[0] === "pr" && args[1] === "merge")).toEqual([["pr", "merge", "501", "--repo", SLUG, "--match-head-commit", head]]);
});

test("the default gate counts distinct non-authors across commits and shows the reviewed heads", async () => {
  const { head } = await openForReview();
  hub.reviewNodes = [submitted("Owner", head), submitted("One", hub.originMain), submitted("ONE", hub.originMain), submitted("Two", head)];
  const pass = await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
  expect(pass.rows[0]!.what).toContain(`post-PR reviews at ${head.slice(0, 12)}: 2/2 (One@${hub.originMain.slice(0, 12)}, Two@${head.slice(0, 12)})`);
});

test("only listed logins with a full matching review commit count on an exact head", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { reviewers: ["ALPHA", "Beta"], exactHead: true };
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("0/2");
  hub.reviewNodes = [submitted("Alpha", head), submitted("alpha", head), submitted("Beta", hub.originMain),
    submitted("Beta", head.slice(0, 12)), submitted("Beta", null), submitted("other", head)];
  const waiting = await livePass(repo, ledger, deps());
  expect(waiting.rows[0]!.what).toContain(`at ${head.slice(0, 12)}: 1/2 (alpha@${head.slice(0, 12)}), need 1 more, missing: Beta`);
  expect(asks()).toEqual([]);
  hub.reviewNodes = [submitted("beta", head), ...Array.from({ length: 100 }, () => submitted("Alpha", head))];
  const passed = await livePass(repo, ledger, deps());
  expect(passed.rows[0]!.what).toContain(`beta@${head.slice(0, 12)}`);
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
});

test("verdicts from any author share reviewer identities and always require the current head", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { reviewers: ["alpha"], verdicts: [
    { name: "ALPHA", pattern: "^secondary: pass" }, { name: "Audit", pattern: "^audit v[0-9]+: pass" },
  ] };
  hub.reviewNodes = [submitted("Alpha", hub.originMain), submitted("Audit", head)];
  const prefix = head.slice(0, 12);
  const stale = prefix + (head[12] === "0" ? "1" : "0") + head.slice(13);
  hub.prComments = [verdict("anyone", `secondary: pass ${head}`),
    ...["", head.slice(0, 11), hub.originMain, stale, head + "0", `${prefix} block`, `${head}\nRequest Changes`]
      .map(sha => verdict("owner", `audit v4: pass ${sha}`)),
    verdict("owner", `quoted audit v4: pass ${head}`)];
  const waiting = await livePass(repo, ledger, deps());
  expect(waiting.rows[0]!.what).toContain(`1/2 (ALPHA@${prefix}), need 1 more, missing: Audit`);
  expect(asks()).toEqual([]);
  while (hub.prComments.length < 100) hub.prComments.push(verdict("other", "audit v4: pass"));
  hub.prComments.push(verdict(hub.prAuthor, `Audit v4: PASS \`${prefix.toUpperCase()}\``));
  const pass = await livePass(repo, ledger, deps());
  expect(pass.rows[0]!.what).toContain(`2/2 (ALPHA@${prefix}, Audit@${prefix})`);
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
});

test("verdicts alone can meet the threshold with a full SHA or a longer prefix", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { reviewers: [], exactHead: true, verdicts: [{ name: "First", pattern: "^first" }, { name: "Second", pattern: "^second" }] };
  hub.reviewNodes = [submitted("unlisted", head)];
  hub.prComments = [verdict("other", `first ${head}`), verdict("owner", `first ${head.slice(0, 16)}`)];
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toContain("1/2");
  expect(asks()).toEqual([]);
  hub.prComments.push(verdict("other", `second ${head.slice(0, 16)}`));
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + head }]);
});

test("an untagged Copilot defect waits for a builder and carries the principal's approval into repair", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { blockingSeverity: ["P[01]", "HIGH"], maxRounds: 2 };
  const quote = "Yes, fix Copilot's missing coupon fallback.";
  await ledger.ask(KEY, "coupon", "Fix Copilot's finding?");
  const answer = answerFor("coupon", quote, [{ kind: "transcript", role: "user", text: quote }]);
  if (!answer.ok) throw new Error(answer.reason);
  await ledger.resume(KEY, answer.ruling);
  hub.threads = [{ id: "coupon", isResolved: false, login: "Copilot", body: "Missing coupons yield undefined." },
    { id: "old", isResolved: true, login: CODEX, body: "P0: Wrong price." }];
  const pass = await livePass(repo, ledger, deps({ maxUnits: 0 }));
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([]);
  expect(pass.rows[0]!.what).toContain("free build slot");
  expect(threadReply("coupon")).toBeUndefined();
  expect(hub.threads[0]!.isResolved).toBe(false);
  expect(asks()).toEqual([]);
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect((await ledger.get(KEY))!.attempts.at(-1)!.prRepair?.threadIds).toEqual(["coupon"]);
  const brief = worker.started.at(-1)!.brief;
  expect(brief).toContain(quote);
  expect(brief).toContain(hub.threads[0]!.body);
  expect(brief).not.toContain(hub.threads[1]!.body);
  const reply = "Added a fallback and tested the missing coupon.";
  await worker.finish({ patch: REPAIR + answersPatch([{ threadId: "coupon", action: "fixed", reply }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.prs.get(PR_URL)!.head).not.toBe(head);
  expect(threadReply("coupon")).toBe(attribute(reply));
  expect(hub.threads[0]!.isResolved).toBe(true);
});

test("unlimited rounds judge a non-blocking batch and never invent an omitted answer", async () => {
  await openForReview();
  repo.mergeGate = { blockingSeverity: [] };
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "open-issue": "auto" } } }));
  hub.threads = [{ id: "nit", isResolved: false, login: CODEX, body: "LOW: Rename total." },
    { id: "later", isResolved: false, login: CODEX, body: "MEDIUM: Reconcile historical totals." },
    { id: "omitted", isResolved: false, login: "Copilot", body: "Check rounding." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect(worker.started.at(-1)!.brief).toContain("follow-ups.json");
  const nit = "Nit only. The name matches the public API.";
  await worker.finish({ patch: answersPatch([{ threadId: "nit", action: "rebutted", reply: nit },
    { threadId: "later", action: "rebutted", reply: "Historical changes need a migration." }])
    + followPatch([{ threadId: "later", title: "Reconcile totals", body: "Plan the historical migration." }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(threadReply("nit")).toBe(attribute(nit));
  expect(threadReply("later")).toContain("Historical changes need a migration.");
  expect(threadReply("later")).toContain(hub.followUps[0]!.url);
  const waiting = await livePass(repo, ledger, deps());
  expect(waiting.rows[0]!.what).toContain("thread omitted");
  expect(waiting.placed).toEqual([]);
  expect(threadReply("omitted")).toBeUndefined();
  expect(hub.threads.map(t => t.isResolved)).toEqual([true, true, false]);
  expect(asks()).toEqual([]);
});

test("after zero rounds a pending non-blocking reply can stay open without bypassing CI", async () => {
  const { head } = await openForReview();
  repo.mergeGate = { blockingSeverity: [], maxRounds: 0 };
  hub.threads = [{ id: "note", isResolved: false, login: CODEX, body: "P0" }];
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "open-issue": "auto", "answer-review": "ask" } } }));
  hub.required = ["build"];
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "answer-review" }]);
  hub.checks = [{ isRequired: true, context: "build", state: "SUCCESS" }];
  await livePass(repo, ledger, deps());
  expect(hub.threads[0]!.isResolved).toBe(false);
  expect(asks()).toMatchObject([{ action: "answer-review" }, { action: "merge", subject: "#501@" + head }]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.followUps).toHaveLength(1);
  expect(threadReply("note")).toContain("repair rounds exhausted (0/0)");
  expect(threadReply("note")).toContain(hub.followUps[0]!.url);
  expect(threadReply("note")).not.toContain("No change is required");
  expect(worker.started).toHaveLength(1);
});

test("a mixed repair waits for its non-blocking reply while rounds remain", async () => {
  await openForReview();
  repo.mergeGate = { blockingSeverity: ["P1"], maxRounds: 2 };
  hub.threads = [{ id: "note", isResolved: false, login: CODEX, body: "P2: Simplify this." },
    { id: "urgent", isResolved: false, login: CODEX, body: "P1: Wrong price." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  const reply = "The fallback handles an empty cart.";
  await worker.finish({ patch: answersPatch([{ threadId: "note", action: "rebutted", reply, react: "down" },
    { threadId: "urgent", action: "rebutted", reply: "The cart already applies this discount." }]) });
  hub.threads[1]!.isResolved = true;
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "answer-review": "ask" } } }));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(asks()).toMatchObject([{ action: "answer-review" }]);
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "answer-review" }]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.gh.some(args => args.includes("id=note") && args.includes("body=" + attribute(reply)))).toBe(true);
  expect(hub.gh.flat()).toContain("content=THUMBS_DOWN");
  expect(hub.threads[0]!.isResolved).toBe(true);
});

test("only blocking threads awaiting issue approval hold merge after the last round", async () => {
  await openForReview();
  repo.mergeGate = { blockingSeverity: ["P[01]", "HIGH"], maxRounds: 1 };
  hub.threads = [{ id: "first", isResolved: false, login: "Copilot", body: "Check rounding." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  await worker.finish({ patch: answersPatch([{ threadId: "first", action: "rebutted", reply: "Rounding is covered." }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  hub.threads.push({ id: "late", isResolved: false, login: "Copilot", body: "Extract a helper." },
    { id: "urgent", isResolved: false, login: CODEX, body: "Severity: high" });
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
  expect(asks().map(a => a.action)).toEqual(["open-issue", "open-issue"]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[1].id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(threadReply("urgent")).toContain("repair rounds exhausted (1/1)");
  expect(threadReply("urgent")).toContain(hub.followUps[0]!.url);
  expect(threadReply("late")).toBeUndefined();
  expect(hub.threads[1]!.isResolved).toBe(false);
  expect(asks().at(-1).action).toBe("merge");
});

test("after the last round retry the worker's nit and deferral with the original issue link", async () => {
  await openForReview();
  repo.mergeGate = { blockingSeverity: [], maxRounds: 1 };
  hub.threads = [{ id: "nit", isResolved: false, login: CODEX, body: "Rename total." },
    { id: "later", isResolved: false, login: "Copilot", body: "Recheck historical totals." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  const reply = "Nit only. The name follows the public API.";
  const deferred = "Deferred to a follow-up issue because historical changes need a migration.";
  await worker.finish({ patch: answersPatch([{ threadId: "nit", action: "rebutted", reply },
    { threadId: "later", action: "rebutted", reply: deferred }])
    + followPatch([{ threadId: "later", title: "Reconcile totals", body: "Plan the historical migration." }]) });
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "open-issue": "auto", "answer-review": "ask" } } }));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const issue = hub.followUps[0]!.url;
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(asks()).toMatchObject([{ action: "answer-review" }, { action: "answer-review" }, { action: "merge" }]);
  for (const ask of asks().slice(0, 2)) withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, ask.id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(threadReply("nit")).toBe(attribute(reply));
  expect(threadReply("later")).toBe(attribute(`${deferred}\n\nDeferred to ${issue}`));
  expect(hub.followUps).toHaveLength(1);
});

test("an incomplete repair keeps omitted threads open while rounds remain", async () => {
  await openForReview();
  repo.mergeGate = { blockingSeverity: ["P[01]", "HIGH"] };
  hub.threads = [{ id: "low", isResolved: false, login: CODEX, body: "P2: Simplify this." },
    { id: "high", isResolved: false, login: "other", body: "Severity: high" },
    { id: "urgent", isResolved: false, login: CODEX, body: "[P1] Wrong price." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect(worker.started.at(-1)!.brief).toContain("P2: Simplify this.");
  await worker.finish({ patch: answersPatch([{ threadId: "low", action: "rebutted", reply: "The fallback handles an empty cart." }]) });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.threads[0]!.isResolved).toBe(true);
  const waiting = await livePass(repo, ledger, deps());
  expect(waiting.rows.map(r => r.what)).toEqual([expect.stringContaining("thread high"), expect.stringContaining("thread urgent")]);
  expect(asks()).toEqual([]);
  hub.threads[1]!.isResolved = hub.threads[2]!.isResolved = true;
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "merge" }]);
});

test("PR repair for a failed commit status includes its description and retries after an unsuccessful handback", async () => {
  await openForReview();
  hub.checks = [{ isRequired: true, state: "FAILURE", context: "validation", description: "The build could not compile cart.ts" }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect(worker.started[1]!.brief).toContain("The build could not compile cart.ts");
  await worker.finish({ patch: "", verdict: "unavailable", reason: "Fleet unit failed: signal (ExecMainStatus=9)" });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  expect(worker.started.at(-1)!.oomRetry).toBeFalsy();
  expect((await ledger.get(KEY))!.attempts.some(a => a.transport || a.outcome === "failed")).toBe(false);
  expect(asks()).toEqual([]);
});

test("a refused placement does not spend the OOM retry, and a completed retry keeps its CI reservation", async () => {
  await openForReview();
  hub.checks = [{ isRequired: true, state: "FAILURE", context: "build" }];
  const pass = () => livePass(repo, ledger, deps());
  expect((await pass()).placed).toEqual([KEY]);
  for (const [verdict, reason] of [["error", "Fleet unit failed: oom-kill (ExecMainStatus=9)"], ["unavailable", "no idle host"]] as const) {
    await worker.finish({ patch: "", verdict, reason });
    expect((await pass()).errors).toEqual([]);
    expect((await pass()).placed).toEqual([KEY]);
    expect(worker.started.at(-1)!.oomRetry).toBe(true);
  }
  await worker.finish({ patch: "", result: { checks_status: "pass" } });
  expect((await pass()).errors).toEqual([]);
  const done = await pass();
  expect(done.placed).toEqual([]);
  expect(done.rows[0]!.what).toContain("repair already placed");
});

test("exhausted staging fails a PR repair without starting another staging cycle", async () => {
  await openForReview();
  hub.checks = [{ isRequired: true, state: "FAILURE", context: "build" }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  const reason = "Staging on box failed twice: linking dependencies failed (exit 2)";
  await worker.finish({ patch: "", verdict: "error", reason, result: { stagingFailed: true } });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(await ledger.get(KEY)).toMatchObject({ state: "escalated", note: { reason: expect.stringContaining(reason) } });
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
});

for (const repair of [false, true]) test(`${repair ? "PR repair" : "build"} retries an OOM once at the host ceiling, then escalates`, async () => {
  if (repair) {
    await openForReview();
    hub.checks = [{ isRequired: true, state: "FAILURE", context: "CI Passed" }];
    hub.threads = [{ id: "T", login: CODEX, isResolved: false, body: "Missing fallback." }];
    repo.mergeGate = { maxRounds: 1 };
  }
  const pass = () => livePass(repo, ledger, deps());
  expect((await pass()).placed).toEqual([KEY]);
  const first = worker.started.at(-1)!;
  expect(first.oomRetry).toBeFalsy();
  const reason = "Fleet unit failed: oom-kill (ExecMainStatus=9, ExecMainCode=2)";
  await worker.finish({ patch: "", verdict: "error", reason });
  const collected = await pass();
  expect(collected.errors).toEqual([]);
  const retry = repair ? await pass() : collected;
  expect(retry.placed).toEqual([KEY]);
  expect(worker.started.at(-1)).toMatchObject({ oomRetry: true, placement: { base: first.placement.base } });
  if (repair) expect((await ledger.get(KEY))!.attempts.at(-1)!.prRepair).toMatchObject({ threadIds: ["T"], checks: ["CI Passed"] });
  await worker.finish({ patch: "", verdict: "error", reason });
  expect((await pass()).errors).toEqual([]);
  expect(await ledger.get(KEY)).toMatchObject({ state: "escalated", note: { reason: expect.stringContaining(reason) } });
  expect((await pass()).placed).toEqual([]);
  expect(worker.started).toHaveLength(repair ? 3 : 2);
});

test("PR repair collects required CI failures on later pages, bounds the job log and preserves the existing branch", async () => {
  const { branch, head } = await openForReview();
  hub.checks = Array.from({ length: 100 }, () => ({ isRequired: false, state: "FAILURE", context: "optional" }));
  hub.checks.push({ isRequired: true, name: "build", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: PR_URL + "/actions/runs/6/job/99" });
  hub.jobLog = "discard this line\n" + "x".repeat(8000) + "\nBuild failed at cart.ts:2";
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  expect(hub.gh).toContainEqual(["run", "view", "--repo", SLUG, "--job", "99", "--log-failed"]);
  const brief = worker.started[1]!.brief;
  expect(brief).toContain("Build failed at cart.ts:2");
  expect(brief).not.toContain("discard this line");
  expect(brief).not.toContain("optional");
  expect(asks()).toEqual([]);
  await worker.finish({ patch: REPAIR, result: { checks_status: "pass" } });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.pushed.get(branch)).not.toBe(head);
  hub.checks = [{ isRequired: true, context: "build", state: "SUCCESS" }];
  await livePass(repo, ledger, deps());
  expect(asks()).toMatchObject([{ action: "merge", subject: "#501@" + hub.pushed.get(branch) }]);
});

for (const fault of ["checks", "quality", "moved", "gone"]) {
  test(`PR repair stops on ${fault} without a push, reply or build strike and releases the thread`, async () => {
    const { head, branch } = await openForReview();
    hub.threads = [{ id: "T", login: CODEX, isResolved: false, body: "Missing fallback." }];
    const d = deps({ gates: async () => ({ ok: fault !== "quality", problems: ["review failed"], findings: [] }) });
    expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
    if (fault === "gone") worker.states.set(worker.started[1]!.slug, { kind: "gone", why: "box stopped" });
    else await worker.finish({ patch: REPAIR + answersPatch([{ threadId: "T", action: "fixed", reply: "Added fallback." }]),
      result: { checks_status: fault === "checks" ? "fail" : "pass" } });
    if (fault === "moved") hub.prs.get(PR_URL)!.head = hub.originMain;
    const result = await livePass(repo, ledger, d);
    expect(result.errors).toEqual([]);
    expect(result.rows[0]!.what).toContain("PR repair stopped");
    expect((await ledger.get(KEY))!.state).toBe("pr-open");
    expect((await ledger.get(KEY))!.attempts.map(a => a.outcome)).toEqual(["pr-open", "pr-open"]);
    hub.prs.get(PR_URL)!.head = head;
    expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
    expect(hub.pushed.get(branch)).toBe(head);
    expect(hub.threads[0]!.isResolved).toBe(false);
    expect(asks()).toEqual([]);
  });
}

const spec = "apps/web/checkout.spec.ts";
const check = verifyCommand(spec, { sha: "", targets: { [spec]: { dir: "apps/web", runner: "playwright" } } });
const mergedFix = { number: 501, url: PR_URL, title: "Keep coupon", body: `Refs #42. Regression: ${spec}` };

// Playwright names files relative to its configured root. The first line anchors it to the checkout.
function playwrightReport(files: string[], root = ".", status = "passed") {
  const cwd = join(dir, "apps/web");
  return dir + "\n" + JSON.stringify({
    config: { rootDir: join(cwd, root) }, errors: [],
    stats: { expected: files.length * 2, unexpected: 0, skipped: 0, flaky: 0 },
    suites: files.map(file => ({ file, specs: [], suites: [{ file, specs: [{ file, tests: [
      { status: "expected", results: [{ status }] }, { status: "expected", results: [{ status: "passed" }] },
    ] }] }] })),
  });
}

function failedPlaywrightReport(file: string) {
  return playwrightReport([file], ".", "failed")
    .replace('"expected":2,"unexpected":0', '"expected":1,"unexpected":1').replace('"status":"expected"', '"status":"unexpected"')
    .replace('"status":"failed"', '"status":"failed","errors":[{"message":"Error: expect(page).toHaveTitle(expected) failed"}]');
}

function jsonDigest(file: string, success = true) {
  return JSON.stringify({ file, success, total: 2, passed: 2, failed: 0, skipped: 0, todo: 0 });
}

async function placeVerification() {
  hub.merged = [mergedFix];
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  return worker.started[0]!;
}

function bashEvents(command: string, output: string, error = false) {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "check", name: "Bash", input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "check", is_error: error, content: output }] } },
  ];
}

async function finishVerification(output = playwrightReport(["checkout.spec.ts"]), command = check, error = false) {
  const run = worker.started.at(-1)!;
  const events = bashEvents(command, output, error);
  const plan = ledger.peek()[0]?.triage.evidence?.verifyPlan;
  const file = plan && Object.keys(plan.targets).find(file => verifyCommand(file, plan) === command);
  if (file && plan?.close && !error) {
    const red = command === check ? failedPlaywrightReport("checkout.spec.ts")
      : JSON.stringify({ file, total: 2, passed: 1, failed: 1, assertions: 1, success: false, skipped: 0, todo: 0, ...(file === nodeFile && { cancelled: 0 }) });
    events.push(...bashEvents(beforeCommand(file, plan), "Exit code 1\n" + red, true));
  }
  writeFileSync(join(worker.dir(run.slug), `${run.lane}-events.jsonl`), events.map(e => JSON.stringify(e)).join("\n"));
  await worker.finish({ patch: "", final: "All tests passed" });
}

for (const runner of ["vitest", "jest", "playwright"] as const) {
  test(`${runner} must report only the exact planned file, including on replay`, () => {
    const runDir = runner === "vitest" ? "apps/app-b" : "apps/web";
    const file = `${runDir}/a.test.ts`;
    const plan: VerifyPlan = { sha: hub.originMain, targets: { [file]: { dir: runDir, runner } } };
    const command = verifyCommand(file, plan);
    const path = join(dir, "events.jsonl");
    const collect = (...outputs: string[]) => {
      const events = outputs.flatMap(output => bashEvents(command, output));
      writeFileSync(path, events.map(event => JSON.stringify(event)).join("\n"));
      return verification(path, [file], plan, { verdict: "success" });
    };
    const report = runner === "playwright" ? playwrightReport : (files: string[]) =>
      files.map(name => jsonDigest(join(runDir, name))).join("\n");
    const valid = report(["a.test.ts"]);
    const clean = collect(valid);
    expect(clean.status).toBe("pass");
    expect(clean.checks).toEqual([{ command, exit: 0, output: "2 passed", reportedFile: file }]);
    expect(proves([file], [{ command, exit: 0, output: "2 passed" }], plan)).toBe(false);
    expect(proves([file], [{ ...clean.checks[0]!, reportedFile: "sub/a.test.ts" }], plan)).toBe(false);
    for (const bad of [
      report(["beta.test.ts"]), report(["sub/a.test.ts"]), report(["../api/a.test.ts"]), report(["a.test.ts", "beta.test.ts"]),
      report([]), "2 passed", valid.slice(0, -1), valid + "\n" + valid,
      runner === "playwright" ? playwrightReport(["a.test.ts"], ".", "skipped") : jsonDigest(file, false),
    ]) {
      expect(collect(bad).status).toBe("fail");
      expect(collect(bad, valid).status).toBe("fail");
    }
    if (runner === "playwright") {
      expect(collect(playwrightReport(["a.test.ts"], "sub")).status).toBe("fail");
      expect(collect(playwrightReport(["../a.test.ts"], "sub")).status).toBe("pass");
      expect(collect(valid.replace('"specs":[{"file":"a.test.ts"', '"specs":[{"file":"other.ts"')).status).toBe("fail");
    }
  });
}

test("Jest proof requires a literal path even when the filter command reports passing tests", () => {
  const file = "apps/web/a.test.ts";
  const plan: VerifyPlan = { sha: hub.originMain, targets: { [file]: { dir: "apps/web", runner: "jest" } } };
  const command = verifyCommand(file, plan);
  expect(command).toContain("--runTestsByPath ./a.test.ts");
  const path = join(dir, "events.jsonl");
  const collect = (cmd: string, output = jsonDigest(file)) => {
    const events = bashEvents(cmd, output);
    writeFileSync(path, events.map(event => JSON.stringify(event)).join("\n"));
    return verification(path, [file], plan, { verdict: "success" });
  };
  expect(collect(command).status).toBe("pass");
  expect(collect(command, "PASS a.test.ts\nTest Suites: 1 passed, 1 total\nTests: 2 passed, 2 total").status).toBe("fail");
  expect(collect(command.replace("--runTestsByPath ", "")).status).toBe("fail");
});

test("a missing checkout runner blocks the unit with a reason and no close", async () => {
  const run = await placeVerification();
  expect(check).not.toContain("bunx");
  const missing = Bun.spawnSync(["bash", "-c", check], { cwd: run.placement.worktree });
  expect(missing.exitCode).toBe(127);
  await finishVerification(missing.stdout.toString(), check, true);
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(await ledger.get(KEY)).toMatchObject({ state: "blocked", note: {
    reason: expect.stringContaining("No executable playwright in package or root node_modules/.bin"),
  } });
  expect(hub.closed + hub.comments.length + asks().length).toBe(0);
});

for (const result of ["missing", "passing"]) test(`abandon stale verification before collection even with a ${result} result`, async () => {
  hub.merged = [{ ...mergedFix, body: `See #42. Regression: ${spec}` }];
  const unit = await ledger.triage(KEY, "verify", {
    verifyPr: PR_URL, reason: `merged ${PR_URL} refs this issue`,
    evidence: { prSearch: { command: "gh pr list", output: `refs #501 ${PR_URL}` },
      mainRead: { command: "git rev-parse origin/main", output: hub.originMain }, files: [spec], doneCheck: `Run ${spec}` },
  });
  const route = { lane: "opus", tier: "high", why: "verification" };
  await livePlace(repo, deps())({ unit, route, brief: { text: check, agentRules: [] },
    reserve: async run => { await ledger.dispatch(KEY, { ...run, route, files: [spec] }); } });
  const runId = worker.started[0]!.slug;
  if (result === "passing") {
    await finishVerification();
    const outage: Runner = async (file, args, cwd) => {
      if (args.includes("merged")) throw new Error("search unavailable");
      return hub.runner(file, args, cwd);
    };
    const failed = await livePass(repo, ledger, deps({ runner: outage }));
    expect(failed.poll.errors).toEqual([{ key: KEY, reason: "search unavailable" }]);
    expect((await ledger.get(KEY))!.state).toBe("dispatched");
    expect(hub.comments).toHaveLength(0);
  }
  const pass = await livePass(repo, ledger, deps({ maxUnits: 0 }));
  expect(pass.poll.errors).toEqual([]);
  expect(pass.errors).toEqual([]);
  expect(pass.poll.triaged.map(r => r.verdict)).toEqual(["take"]);
  const updated = (await ledger.get(KEY))!;
  expect(updated.state).toBe("triaged");
  expect(updated.attempts[0]).toMatchObject({ runId, outcome: "abandoned", finishedAt: now });
  expect(updated.attempts[0]!.verification).toBeUndefined();
  await expect(ledger.heartbeat(KEY, runId)).rejects.toThrow("No current run");
  expect(hub.closed + hub.comments.length + asks().length).toBe(0);
});

async function placeAppBVerification() {
  hub.issues = [{ ...ISSUE, body: "See apps/app-b/server/audit.ts" }];
  hub.merged = [{ ...mergedFix, body: "Refs #42. Run server/x.test.ts" }];
  // A local config in the standing clone is absent from the recorded origin/main tree.
  writeFileSync(join(repo.clone, "apps/app-b/server/vitest.config.ts"), "export default {};");
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  return worker.started[0]!;
}

const nodeFile = "apps/app-b/scripts/build-schema.test.mjs";
const nodeCommand = verifyCommand(nodeFile, { sha: "", targets: { [nodeFile]: { dir: "apps/app-b", runner: "node" } } });
const nodeCounts = { file: nodeFile, success: true, total: 2, passed: 2, failed: 0, skipped: 0, todo: 0, cancelled: 0 };
const nodeDigest = JSON.stringify(nodeCounts);

const serverFile = "apps/app-b/server/x.test.ts";
const serverCommand = verifyCommand(serverFile, { sha: "", close: {
  proofClass: "logic", need: "fail-before", fix: "c".repeat(40), workers: ["shop-staging"], paths: ["cart.ts"], locations: {},
}, targets: {
  [serverFile]: { dir: "apps/app-b", packageDir: "apps/app-b/server", runner: "vitest" },
} });

async function startFirstPackage() {
  hub.issues = [{ ...ISSUE, body: "See apps/app-b/server/audit.ts" }];
  hub.merged = [{ ...mergedFix, body: `Refs #42. Check ${serverFile} and ${nodeFile}` }];
  const url = `https://github.com/${SLUG}`;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration(), repos: [url], packageCaps: { [url]: {
    "apps/app-b/server": { memoryMax: "8G", cpuQuota: "220%" },
    "apps/app-b": { memoryMax: "4G", cpuQuota: "150%" },
  } } }));
  const pass = () => livePass(repo, ledger, deps({ maxUnits: 3 }));
  expect((await pass()).placed).toEqual([KEY]);
  expect((await pass()).errors).toEqual([]);
  expect(worker.started).toHaveLength(1);
  const first = worker.started[0]!;
  expect(first).toMatchObject({ readOnly: true, verifyVite: ["apps/app-b"], cwd: join(first.placement.worktree, "apps/app-b/server") });
  expect(gitSource(first.cwd)).toMatchObject({ ok: true, src: { sub: "apps/app-b/server", base: hub.originMain },
    packageCap: { prefix: "apps/app-b/server" } });
  expect(first.brief).toContain(serverCommand);
  expect(first.brief).not.toContain(nodeCommand);
  return { first, pass };
}

test("a failed first package blocks the unit before another worker starts", async () => {
  const { pass } = await startFirstPackage();
  await finishVerification(jsonDigest(serverFile, false), serverCommand);
  expect((await pass()).errors).toEqual([]);
  expect(ledger.peek()[0]).toMatchObject({ state: "blocked", attempts: [{ verification: { status: "fail" } }] });
  expect(worker.started).toHaveLength(1);
  expect(asks()).toEqual([]);
});

async function startSecondPackage(moveMain = false) {
  const { first, pass } = await startFirstPackage();
  await finishVerification(jsonDigest(serverFile), serverCommand);
  if (moveMain) {
    // Simulate a newer fetch without changing either worktree.
    const runner = hub.runner;
    hub.originMain = "a".repeat(40);
    hub.runner = (file, args, cwd) => file === "git" && args.includes("rev-parse") && args.at(-1) === "origin/main"
      ? Promise.resolve(hub.originMain) : runner(file, args, cwd);
  }
  expect((await pass()).errors).toEqual([]);
  expect(existsSync(first.cwd)).toBe(false);
  expect(worker.started).toHaveLength(2);
  const second = worker.started[1]!;
  expect(second.slug).not.toBe(first.slug);
  expect(second).toMatchObject({ readOnly: true, verifyVite: [], cwd: join(second.placement.worktree, "apps/app-b") });
  expect(second.brief).toContain(nodeCommand);
  expect(second.brief).not.toContain(serverCommand);
  expect(gitSource(second.cwd)).toMatchObject({ ok: true, src: { sub: "apps/app-b", base: first.placement.base },
    packageCap: { prefix: "apps/app-b" } });
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  expect(await ledger.get(KEY)).toMatchObject({ state: "dispatched", attempts: [{ runId: second.slug, verifySha: first.placement.base }] });
  expect(asks()).toEqual([]);
  expect(hub.comments).toEqual([]);
  return { first, second, pass };
}

test("serial packages share one pin and the close ask preserves both proofs after restart", async () => {
  const { first, second, pass } = await startSecondPackage();
  await finishVerification(nodeDigest, nodeCommand);
  for (let i = 0; i < 2; i++) expect((await pass()).errors).toEqual([]);
  const units = ledger.peek();
  expect(units[0]!.state).toBe("verified");
  expect(units[0]!.attempts[0]!.verification).toMatchObject({ status: "pass", sha: hub.originMain,
    checks: [{ command: serverCommand, exit: 0 }, { command: nodeCommand, exit: 0 }] });
  expect(worker.started).toHaveLength(2);
  expect(asks()).toHaveLength(1);
  expect(hub.comments).toHaveLength(1);
  for (const value of [first.slug, second.slug, hub.originMain, serverCommand, nodeCommand, "2 passed", "2 pass, 0 fail"]) {
    expect(hub.comments[0]!.body).toContain(value);
    expect(waitingOnPrincipal(units)[0]!.reason).toContain(value);
    expect(asks()[0].proof).toContain(value);
  }
});

test("a fetch between packages cannot change the pin or authorize closing on newer main", async () => {
  const { first, second } = await startSecondPackage(true);
  expect(second.placement.base).not.toBe(hub.originMain);
  expect(second.placement.base).toBe(first.placement.base);
  await finishVerification(nodeDigest, nodeCommand);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "auto" } } }));
  expect((await livePass(repo, ledger, deps({ maxUnits: 0 }))).errors).toEqual([]);
  expect(ledger.peek()[0]!.state).toBe("triaged");
  expect(hub.closed).toBe(0);
});

for (const fault of ["failed test", "missing result", "wrong package", "wrong SHA", "wrong run ID", "missing placement", "gone",
  "missing run directory", "swapped result", "mixed commands"]) {
  test(`a passing first package cannot hide a second package with ${fault}`, async () => {
    const { first, second, pass } = await startSecondPackage();
    const placement = join(worker.dir(second.slug), "orchestrator.json");
    if (fault === "gone") worker.states.set(second.slug, { kind: "gone", why: "no worker" });
    else if (fault === "missing run directory") rmSync(worker.dir(second.slug), { recursive: true });
    else {
      if (fault === "failed test") await finishVerification(JSON.stringify({ ...nodeCounts, failed: 1 }), nodeCommand, true);
      else if (fault === "missing result") await worker.finish({ patch: "" });
      else await finishVerification(nodeDigest, nodeCommand);
      if (fault === "swapped result") await worker.finish({ patch: "", result: { events_file: join(worker.dir(first.slug), "opus-events.jsonl") } });
      if (fault === "mixed commands") writeFileSync(join(worker.dir(second.slug), "opus-events.jsonl"),
        [...bashEvents(nodeCommand, nodeDigest), ...bashEvents(serverCommand, jsonDigest(serverFile))].map(e => JSON.stringify(e)).join("\n"));
      if (fault === "missing placement") rmSync(placement);
      if (fault === "wrong run ID") writeFileSync(placement, JSON.stringify({ ...second.placement, runId: first.slug }));
      if (fault === "wrong SHA" || fault === "wrong package") writeFileSync(placement, JSON.stringify({
        ...second.placement, ...(fault === "wrong SHA" ? { base: "b".repeat(40) } : { packageDir: "apps/app-b/server" }),
      }));
    }
    expect((await pass()).errors).toEqual([]);
    expect(ledger.peek()[0]).toMatchObject({ state: "blocked", attempts: [{ verification: { status: "fail" } }] });
    expect(worker.started).toHaveLength(2);
    expect(asks()).toEqual([]);
    expect(hub.comments).toEqual([]);
    expect(hub.closed).toBe(0);
  });
}

test("Node TAP verifies the app-b script and replays only the counts", async () => {
  hub.issues = [{ ...ISSUE, body: "See apps/app-b/scripts/build-schema.mjs" }];
  hub.merged = [{ ...mergedFix, body: `Refs #42. Run ${nodeFile}` }];
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(worker.started[0]!.brief).toContain(nodeCommand);
  expect(worker.started[0]!.cwd).toBe(join(worker.started[0]!.placement.worktree, "apps/app-b"));
  await finishVerification(nodeDigest, nodeCommand);
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(new Ledger(process.env.FLEET_LEDGER!).peek()[0]!.attempts[0]!.verification).toMatchObject({
    status: "pass", checks: [{ command: nodeCommand, exit: 0, output: "2 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo" }],
  });
});

test("Node proof requires the exact planned command, clean summary and successful exit", () => {
  const plan: VerifyPlan = { sha: hub.originMain, targets: { [nodeFile]: { dir: "apps/app-b", runner: "node" } } };
  const path = join(dir, "events.jsonl");
  function collect(output: string, command = nodeCommand, error = false, exitCode?: number | null) {
    const events = bashEvents(command, output, error);
    writeFileSync(path, events.map(e => JSON.stringify(e.type === "user" ? { ...e, toolUseResult: { exitCode } } : e)).join("\n"));
    return verification(path, [nodeFile], plan, { verdict: "success", exit_code: 0 });
  }
  const clean = collect(nodeDigest);
  expect(clean.status).toBe("pass");
  const proof = clean.checks[0]!;
  for (const command of [
    `node --test ./${nodeFile}`, nodeCommand.replace("apps/app-b", "apps/web"),
    nodeCommand.replace("node --test", "bunx playwright test"),
    nodeCommand.replace("./scripts", "scripts"), nodeCommand.replace("--test", "--test-only"),
    nodeCommand + " --watch", nodeCommand + " ./another.test.mjs", nodeCommand + " || true",
  ]) {
    expect(collect(nodeDigest, command)).toMatchObject({ status: "fail", checks: [] });
    expect(proves([nodeFile], [{ ...proof, command }], plan)).toBe(false);
  }
  for (const label of ["failed", "skipped", "todo", "cancelled"]) {
    const bad = collect(JSON.stringify({ ...nodeCounts, [label]: 1 }));
    expect(bad.checks[0]!.output).toContain(`1 ${label === "failed" ? "fail" : label}`);
    expect(bad.status).toBe("fail");
    expect(proves([nodeFile], bad.checks, plan)).toBe(false);
  }
  expect(collect(JSON.stringify({ ...nodeCounts, passed: 0 })).status).toBe("fail");
  expect(collect("# pass 2").status).toBe("fail");
  expect(collect(nodeDigest + "\n# fail 1").status).toBe("fail");
  expect(collect(nodeDigest, nodeCommand, false, 9)).toMatchObject({ status: "fail", checks: [{ exit: 9 }] });
  expect(collect(nodeDigest, nodeCommand, false, null)).toMatchObject({ status: "fail", checks: [{ exit: null }] });
  expect(collect(nodeDigest, nodeCommand, true)).toMatchObject({ status: "fail", checks: [{ exit: null }] });
  expect(collect("Exit code 7\n" + nodeDigest, nodeCommand, true)).toMatchObject({ status: "fail", checks: [{ exit: 7 }] });
});

test("app-b reduces a 68 KiB+ Vitest report from its tracked config and replays after checkout removal", async () => {
  const run = await placeAppBVerification();
  const url = `https://github.com/${SLUG}`;
  const caps = { memoryMax: "8G", cpuQuota: "220%" };
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration(), repos: [url], packageCaps: { [url]: { "apps/app-b": caps } } }));
  expect(gitSource(run.cwd)).toMatchObject({
    ok: true, src: { root: run.placement.worktree, sub: "apps/app-b/server", base: hub.originMain },
    packageCap: { prefix: "apps/app-b", caps },
  });
  expect(run.verifyVite).toEqual(["apps/app-b"]);
  const command = run.brief.split("\n").find(line => line.includes("run --reporter=json ./server/x.test.ts"))!;
  expect(command).toContain("cd ./apps/app-b &&");
  expect(command).toContain("apps/app-b/server/node_modules/.bin/vitest");
  const bin = join(run.cwd, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  const report = JSON.stringify({
    success: true, numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    testResults: [{ name: join(run.placement.worktree, serverFile), status: "passed",
      assertionResults: [{ status: "passed", title: "audit actor ".repeat(6000) }, { status: "passed" }] }],
  });
  expect(Buffer.byteLength(report)).toBeGreaterThan(68 * 1024);
  writeFileSync(join(bin, "report.json"), report);
  writeFileSync(join(bin, "vitest"), '#!/bin/sh\ntest -f vitest.config.ts && cat server/node_modules/.bin/report.json\n', { mode: 0o755 });
  const result = Bun.spawnSync(["bash", "-c", command], { cwd: run.placement.worktree });
  rmSync(bin, { recursive: true }); // The worker's dependency overlay is absent on the coordinator.
  expect(result.exitCode).toBe(0);
  expect(result.stdout.length + result.stderr.length).toBeLessThan(1024);
  await finishVerification(result.stdout.toString(), command);
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(existsSync(run.cwd)).toBe(false);
  expect(new Ledger(process.env.FLEET_LEDGER!).peek()[0]!.attempts[0]).toMatchObject({
    files: ["apps/app-b/server/x.test.ts"], verifySha: hub.originMain,
    verification: { status: "pass", checks: [{ command, exit: 0, output: "2 passed", reportedFile: "apps/app-b/server/x.test.ts" }] },
  });
});

test("app-b rejects passing evidence from the nested package in both ledger and worker results", async () => {
  const run = await placeAppBVerification();
  const command = run.brief.split("\n").find(line => line.includes("run --reporter=json"))!
    .replace("cd ./apps/app-b ", "cd ./apps/app-b/server ").replace("./server/x.test.ts", "./x.test.ts");
  await expect(ledger.finish(KEY, run.slug, { type: "verification", proof: {
    status: "pass", sha: hub.originMain, checks: [{ command, exit: 0, output: "2 passed", reportedFile: "apps/app-b/server/x.test.ts" }],
  } })).rejects.toThrow("Missing passing test evidence");
  await finishVerification(jsonDigest(serverFile), command);
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("blocked");
  expect(unit.attempts[0]!.verification).toMatchObject({ status: "fail", checks: [], reason: expect.stringContaining("missing test evidence") });
});

test("verify only origin/main, keep proof across restarts and park the default close exactly once", async () => {
  hub.open = [{ number: 91, url: `https://github.com/${SLUG}/pull/91`, headRefName: "fleet/parent", headRefOid: "a".repeat(40), files: [{ path: spec }] }];
  const run = await placeVerification();
  expect(run).toMatchObject({ readOnly: true, placement: { base: hub.originMain, baseBranch: "main", start: hub.originMain } });
  expect((await git(["-C", run.cwd, "rev-parse", "HEAD"])).trim()).toBe(hub.originMain);
  expect(run.verifyReverse).toBe(hub.mergeSha);
  expect(run.brief).toContain(check);
  expect(run.brief).not.toContain("Resolve the issue");
  const push = { action: "push", repo: SLUG, unit: KEY, branch: "fix", worktree: run.cwd } as const;
  expect(await act(push, hub.runner)).toMatchObject({ allow: false, why: "verification is read-only" });
  expect(await act({ ...push, action: "open-pr", title: ISSUE.title, body: ISSUE.body, base: "main" }, hub.runner)).toMatchObject({ allow: false, why: "verification is read-only" });
  await finishVerification();
  writeFileSync(join(worker.dir(run.slug), `${run.lane}-run.patch`), "");
  const { gates, reviews } = gatesWith();
  for (let i = 0; i < 2; i++) expect((await livePass(repo, ledger, deps({ gates }))).errors).toEqual([]);
  const units = new Ledger(process.env.FLEET_LEDGER!).peek();
  expect(units[0]!.attempts[0]).toMatchObject({ verification: { status: "pass", sha: hub.originMain, checks: [{ command: check, output: "2 passed", exit: 0 }] } });
  expect(asks()).toEqual([expect.objectContaining({ action: "close", state: "pending" })]);
  expect(waitingOnPrincipal(units)).toEqual([expect.objectContaining({ id: asks()[0].id, key: KEY, kind: "question", policy: "close", reason: expect.stringContaining(check) })]);
  expect(hub.comments).toHaveLength(1);
  for (const value of [PR_URL, hub.originMain, check, "2 passed", "checkout.spec.ts:2", "Sabotage", "1 failed", "Mock review", hub.deployName]) expect(hub.comments[0]!.body).toContain(value);
  expect(hub.closed).toBe(0);
  expect(hub.pushed.size + hub.prs.size + reviews.length).toBe(0);
  expect(worker.started).toHaveLength(1);
  expect(existsSync(run.cwd)).toBe(false);
  expect((await answerPark(asks()[0].id, "yes", ledger, deps())).ok).toBe(false);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.closed).toBe(1);
  expect(waitingOnPrincipal(await ledger.list())).toEqual([]);
});

test("questions tells the agent to report a close and leaves the decision to the principal", async () => {
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [repo] } }));
  await placeVerification();
  await finishVerification();
  const pass = await livePass(repo, ledger, deps());
  const id = asks()[0].id;
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await orchestrateCli(["questions"], hub.runner)).toBe(0);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain(check);
    expect(output).toMatch(/report (?:this|the) (?:close )?ask/i);
    expect(output).toContain(`principal runs fleet policy decide ${id} yes or fleet policy decide ${id} no`);
    expect(output).not.toMatch(/^\s*fleet policy decide/m);
  } finally { log.mockRestore(); }
  const answer = await answerPark(id, "yes", ledger, deps());
  expect(answer.ok).toBe(false);
  for (const text of [answer.message, pass.rows[0]!.what]) expect(text).toContain(`principal runs fleet policy decide ${id}`);
  expect(asks()).toEqual([expect.objectContaining({ id, state: "pending" })]);
});

for (const change of ["run patch", "tracked edit", "untracked file", "staged edit", "moved HEAD"] as const) {
  test(`${change} blocks even a passing verification with auto close`, async () => {
    writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "auto", comment: "auto" } } }));
    const run = await placeVerification();
    await finishVerification();
    if (change === "run patch") writeFileSync(join(worker.dir(run.slug), `${run.lane}-run.patch`), PATCH);
    else if (change === "untracked file") writeFileSync(join(run.cwd, "output.txt"), "test output");
    else if (change === "moved HEAD") await git(["commit", "--allow-empty", "-qm", "change checkout"], run.cwd);
    else {
      writeFileSync(join(run.placement.worktree, spec), "throw new Error('changed test');\n");
      if (change === "staged edit") await git(["add", spec], run.placement.worktree);
    }
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    const unit = (await ledger.get(KEY))!;
    expect(unit.state).toBe("blocked");
    expect(unit.attempts[0]!.verification).toMatchObject({
      status: "fail", reason: expect.stringMatching(/patch|worktree|HEAD/),
      checks: [{ command: check, output: "2 passed", exit: 0 }],
    });
    expect(hub.closed + hub.comments.length + hub.pushed.size + hub.prs.size + asks().length).toBe(0);
    expect(existsSync(run.cwd)).toBe(false);
  });
}

for (const queued of ["take", "verify"]) {
  for (const source of ["test", "PR change"]) {
    test(`verify blocks an off-limits ${source} before launching a queued ${queued}`, async () => {
      const path = source === "test" ? spec : "packages/shared/session.ts";
      if (queued === "verify") hub.merged = [mergedFix];
      hub.mergedFiles = [{ path: "apps/web/cart.ts" }, { path: "packages/shared/session.ts" }];
      await livePass(repo, ledger, deps({ maxUnits: 0 }));
      expect(await ledger.get(KEY)).toMatchObject({ state: "triaged", triage: { verdict: queued } });

      hub.merged = [mergedFix];
      repo.offLimits = [source === "test" ? spec : "packages/shared"];
      const pass = await livePass(repo, ledger, deps());
      expect(pass.poll.errors).toEqual([]);
      expect(pass.errors).toEqual([]);
      expect(worker.started).toEqual([]);
      expect(pass.placed).toEqual([]);
      expect(pass.held).toEqual([{ key: KEY, what: expect.stringContaining(path) }]);
      expect(await ledger.get(KEY)).toMatchObject({
        state: "blocked", triage: { verdict: "blocked", reason: expect.stringContaining(path) }, attempts: [],
      });
    });
  }
}

test("a queued take becomes read-only if a reference merged while waiting", async () => {
  await livePass(repo, ledger, deps({ maxUnits: 0 }));
  expect((await ledger.get(KEY))!.triage.verdict).toBe("take");
  expect((await placeVerification()).readOnly).toBe(true);
  expect((await ledger.get(KEY))!.triage.verdict).toBe("verify");
});

test("close auto requires the latest recorded proof on current main, comment off posts nothing", async () => {
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "off", comment: "off" } } }));
  const run = await placeVerification();
  const close = { action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: run.slug, unit: KEY } as const;
  await finishVerification();
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.closed).toBe(0);
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "auto", comment: "off" } } }));
  const base = hub.originMain;
  hub.originMain = "b".repeat(40);
  expect(await act(close, hub.runner)).toMatchObject({ allow: false, reason: "quality", reverify: true });
  expect(hub.closed).toBe(0);
  hub.originMain = base;
  expect(await act({ ...close, runId: "other" }, hub.runner)).toMatchObject({ allow: false, reason: "quality" });
  expect(await act({ ...close, issueUrl: `https://github.com/${SLUG}/issues/43` }, hub.runner)).toMatchObject({ allow: false, reason: "quality" });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(hub.closed).toBe(1);
  expect(hub.comments).toEqual([]);
  expect((await ledger.get(KEY))!.state).toBe("closed");
});

test("a comment outage cannot hide the question and approval cannot follow a moved main", async () => {
  const run = await placeVerification();
  const close = { action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: run.slug } as const;
  expect(await act(close, hub.runner)).toMatchObject({ allow: false, reason: "quality" });
  expect(asks()).toEqual([]);
  hub.failCommentReads = 1;
  await finishVerification();
  await livePass(repo, ledger, deps());
  expect(hub.comments).toEqual([]);
  expect(waitingOnPrincipal(await ledger.list())).toHaveLength(1);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  hub.originMain = "a".repeat(40);
  expect((await livePass(repo, ledger, deps({ maxUnits: 0 }))).errors).toEqual([]);
  expect(hub.closed).toBe(0);
  expect((await ledger.get(KEY))!).toMatchObject({ state: "triaged", triage: { verdict: "verify" } });
  expect(waitingOnPrincipal(await ledger.list())).toEqual([]);
});

test("comment ask and close off are independent", async () => {
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "off", comment: "ask" } } }));
  await placeVerification();
  await finishVerification();
  await livePass(repo, ledger, deps());
  expect(asks()).toEqual([expect.objectContaining({ action: "comment" })]);
  expect(hub.comments).toEqual([]);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  await livePass(repo, ledger, deps());
  expect(hub.comments[0]!.body).toContain(check);
  expect(hub.closed).toBe(0);
});

for (const [name, command, output, error] of [
  ["failed test", check, "Exit code 1\n2 passed, 1 failed", true],
  ["wrong test", check.replace("./checkout.spec.ts", "./other.spec.ts"), undefined, false],
  ["checkout root instead of package", check.replace("cd ./apps/web && ", "").replace("./checkout.spec.ts", `./${spec}`), undefined, false],
  ["wrong package", check.replace("apps/web", "apps/api"), undefined, false],
  ["wrong runner", check.replaceAll(".bin/playwright", ".bin/vitest"), undefined, false],
  ["extra flag", check + " --list", undefined, false],
  ["extra command", check + " && echo 2 passed", undefined, false],
  ["empty suite", check, "0 passed", false],
  ["skipped test", check, "3 passed, 1 skipped", false],
  ["masked exit", check + " || true", undefined, false],
] as const) test(`${name} records failure despite worker success, no build or close`, async () => {
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "auto", comment: "auto" } } }));
  const run = await placeVerification();
  await finishVerification(output, command, error);
  for (let i = 0; i < 2; i++) expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("blocked");
  const proof = unit.attempts[0]!.verification!;
  expect(proof).toMatchObject({ status: "fail", sha: hub.originMain, reason: expect.any(String) });
  if (command !== check) expect(proof.checks).toEqual([]);
  if (error) expect(proof.checks).toEqual([{ command, exit: 1, output: "no clean single-file test report" }]);
  expect(await act({ action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: run.slug }, hub.runner)).toMatchObject({ allow: false, reason: "quality" });
  expect(hub.closed + hub.pushed.size + hub.prs.size + hub.comments.length).toBe(0);
  expect(worker.started).toHaveLength(1);
  expect(waitingOnPrincipal([unit])).toEqual([]);
});

test("end to end: poll → dispatch → patch → gates → push → open-pr → thread reply and resolve → merge asks once, every gh call in order", async () => {
  const { gates, reviews } = gatesWith();
  const d = deps({ gates });

  // Pass 1: the issue is triaged a take and placed through Worker.ts in a checkout of origin/main.
  const first = await livePass(repo, ledger, d);
  expect(first.errors).toEqual([]);
  expect(first.poll.triaged).toEqual([{ key: KEY, verdict: "take", reason: expect.any(String) }]);
  expect(first.placed).toEqual([KEY]);
  let unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("dispatched");
  const run = worker.started[0]!;
  expect(unit.attempts[0]).toMatchObject({ runId: run.slug, host: "auto", files: ["apps/web/cart.ts"], route: { lane: "opus", tier: "high" } });
  expect(run).toMatchObject({ lane: "opus", cwd: join(`${repo.clone}.fleet-units`, run.slug) });
  expect(run.brief).toContain("# Fleet unit org/project#42: Cart total ignores the coupon");
  expect((await git(["-C", run.cwd, "rev-parse", "HEAD"])).trim()).toBe(hub.originMain);
  const pass1 = hub.gh.splice(0);

  // Pass 2: the run is still building; its lease is renewed and nothing else moves.
  now += 60_000;
  expect((await livePass(repo, ledger, d)).rows).toEqual([{ key: KEY, what: `running: ${run.slug}` }]);
  expect((await ledger.get(KEY))!.attempts[0]!.lastHeartbeatAt).toBe(now);
  const pass2 = hub.gh.splice(0);

  // Pass 3: the run hands back its patch: committed on the base, gated, pushed, and the PR opened.
  await worker.finish();
  now += 60_000;
  const third = await livePass(repo, ledger, d);
  expect(third.errors).toEqual([]);
  unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("pr-open");
  expect(unit.attempts[0]).toMatchObject({ outcome: "pr-open", prUrl: PR_URL });
  const head = (await git(["-C", run.cwd, "rev-parse", "HEAD"])).trim();
  expect((await git(["-C", run.cwd, "rev-parse", "HEAD^"])).trim()).toBe(hub.originMain);
  expect(await git(["-C", run.cwd, "show", "HEAD:apps/web/cart.ts"])).toContain("applyCoupon(1)");
  expect(hub.pushed.get(branchOf(head))).toBe(head);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]!.slice(2, 3)).toEqual(["sol"]); // Claude-built, so the review is from the OpenAI lane
  const pass3 = hub.gh.splice(0);

  // A Codex review puts a repair on the existing checkout and holds the merge.
  hub.threads.push({ id: "PRRT_1", isResolved: false, login: CODEX, body: "This drops the coupon for an empty cart." });
  now += 60_000;
  const fourth = await livePass(repo, ledger, d);
  expect(fourth.errors).toEqual([]);
  expect(fourth.placed).toEqual([KEY]);
  expect(worker.started[1]!.cwd).toEqual(run.cwd);
  expect(asks()).toEqual([]);
  const pass4 = hub.gh.splice(0);

  // The worker rebuts it without a code change. Fleet replies, resolves and reacts.
  await worker.finish({ patch: answersPatch([{ threadId: "PRRT_1", action: "rebutted", reply: "An empty cart has no total to discount.", react: "down" }]) });
  expect((await livePass(repo, ledger, d)).errors).toEqual([]);
  const reply = hub.gh.splice(0);

  // Pass 5: no thread left open, so the merge is asked for under policy (merge: ask): one ask record, then it stops.
  now += 60_000;
  expect((await livePass(repo, ledger, d)).rows).toEqual([{ key: KEY, what: expect.stringMatching(/^merge waits for the principal's yes: fleet policy decide [\w-]+ yes — post-PR reviews at [a-f0-9]{12}: 2\/2 \(names unavailable\)$/) }]);
  const pass5 = hub.gh.splice(0);
  now += 60_000;
  await livePass(repo, ledger, d);
  const pass6 = hub.gh.splice(0);
  expect(asks()).toEqual([expect.objectContaining({ action: "merge", repo: SLUG, subject: `#501@${head}`, state: "pending" })]);
  expect((await ledger.get(KEY))!.state).toBe("pr-open");

  const triageReads = [["issue", "list", "--repo", SLUG, "--state", "open", "--limit", "500", "--json", "number,title,body,labels,createdAt,url"]];
  const reconcile = ["pr", "view", PR_URL, "--json", "state,mergedAt,closedAt"];
  const prView = ["api", "graphql", "-f", "query=query", "-f", "owner=org", "-f", "name=project", "-F", "number=501", "--jq", ".data.repository.pullRequest"];
  expect(pass1.map(shown)).toEqual([
    ...triageReads,
    ["pr", "list", "--repo", SLUG, "--state", "merged", "--search", "42 in:title,body", "--json", "number,url,title,body,mergeCommit,labels", "--limit", "30"],
    ["api", `repos/${SLUG}/git/ref/heads/main`, "--jq", ".object.sha"],
    ["pr", "list", "--repo", SLUG, "--state", "merged", "--search", "42 in:title,body", "--json", "number,url,title,body,mergeCommit,labels", "--limit", "30"],
    ["pr", "list", "--repo", SLUG, "--state", "open", "--limit", "200", "--json", "number,url,headRefName,headRefOid,files"],
    ["issue", "view", "42", "--repo", SLUG, "--json", "title,body,url,author,createdAt,comments"],
  ]);
  expect(pass2.map(shown)).toEqual(triageReads);
  expect(pass3.map(shown)).toEqual([
    ...triageReads,
    ["issue", "view", "42", "--repo", SLUG, "--json", "title", "--jq", ".title"],
    ["pr", "list", "--repo", SLUG, "--head", branchOf(head), "--base", "main", "--state", "all", "--json", "url,headRefOid,headRefName,baseRefName,isCrossRepository,state"],
    ["api", "--hostname", "github.com", `repos/${SLUG}/git/ref/heads/main`, "--jq", ".object.sha"],
    ["pr", "list", "--repo", SLUG, "--state", "open", "--limit", "200", "--json", "number,url,headRefName,headRefOid,files"],
    ["api", "--hostname", "github.com", `repos/${SLUG}/git/ref/heads/${branchOf(head)}`, "--jq", ".object.sha"],
    ["pr", "create", "--repo", `github.com/${SLUG}`, "--head", branchOf(head), "--base", "main", "--title", ISSUE.title,
      "--body", expect.stringContaining(attribute(`Refs #42\n\nBuilt by Fleet run ${run.slug} on opus, from main at ${hub.originMain.slice(0, 12)}.\n\n## Pre-PR quality gates\n`))],
    ["api", "--hostname", "github.com", `repos/${SLUG}/pulls/501`, "--jq", ".head.sha"],
  ]);
  expect(pass4.map(shown)).toEqual([...triageReads, reconcile, prView, pass1.at(-1)!]);
  expect(reply.map(shown)).toEqual([
    ...triageReads, prView,
    ["api", "--hostname", "github.com", "graphql", "-f", "id=PRRT_1", "-f", "query=query", "--jq", ".data.node"],
    ["api", "--hostname", "github.com", "graphql", "-f", "id=PRRT_1", "-f", "query=query", "--jq", ".data.node.comments.nodes[0] | [.id, .author.login] | @tsv"],
    ["api", "--hostname", "github.com", "graphql", "-f", "id=PRRT_1", "-f", "query=mutation", "-f", "body=" + attribute("An empty cart has no total to discount."), "--jq", ".data.addPullRequestReviewThreadReply.comment.url"],
    ["api", "--hostname", "github.com", "graphql", "-f", "id=PRRT_1", "-f", "query=mutation", "--jq", ".data.resolveReviewThread.thread.isResolved"],
    ["api", "--hostname", "github.com", "graphql", "-f", "id=PRRC_PRRT_1", "-f", "content=THUMBS_DOWN", "-f", "query=mutation", "--jq", ".data.addReaction.reaction.content"],
  ]);
  const merge = ["api", "--hostname", "github.com", `repos/${SLUG}/pulls/501`, "--jq", ".head.sha"];
  expect(pass5.map(shown)).toEqual([...triageReads, reconcile, prView, merge]);
  expect(pass6).toEqual(pass5);
  expect(hub.threads[0]!.isResolved).toBe(true);
  expect([...hub.pushed.keys()]).toEqual([branchOf(head)]);
});

test("a run that dies is abandoned and the unit is placed again from the issue, in a fresh checkout", async () => {
  await livePass(repo, ledger, deps());
  const dead = worker.started[0]!;
  worker.states.set(dead.slug, { kind: "gone", why: "unit and folder absent on the box" });
  now += RUN_LEASE_MS;
  const next = await livePass(repo, ledger, deps());
  expect(next.rows).toEqual([{ key: KEY, what: expect.stringContaining(`abandoned ${dead.slug}: the run is gone`) }]);
  expect(next.placed).toEqual([KEY]);
  const unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("dispatched");
  expect(unit.attempts.map(a => a.outcome)).toEqual(["abandoned", undefined]);
  expect(worker.started).toHaveLength(2);
  expect(worker.started[1]!.slug).not.toBe(dead.slug);
  expect(existsSync(dead.cwd)).toBe(false);
  expect(worker.started[1]!.brief).toContain(`- ${dead.slug} (opus): abandoned: the run is gone`);
});

test("an expired lease is reclaimed for a running worker and a finished handback", async () => {
  await livePass(repo, ledger, deps());
  const { slug } = worker.started[0]!;
  now += RUN_LEASE_MS + 1;
  const next = await livePass(repo, ledger, deps());
  expect(next.rows).toEqual([{ key: KEY, what: `running: ${slug}` }]);
  expect(next.placed).toEqual([]);
  expect((await ledger.get(KEY))!.attempts[0]!.leaseUntil).toBe(now + RUN_LEASE_MS);
  await worker.finish();
  now += RUN_LEASE_MS + 1;
  const done = await livePass(repo, ledger, deps());
  expect(done.errors).toEqual([]);
  expect(done.rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
  expect(worker.started).toHaveLength(1);
});

test("a patch the gates do not pass is never pushed; the unit is built again, and escalates after two failed builds", async () => {
  const { gates } = gatesWith({ verdict: "fail", findings: [{ severity: "high", summary: "drops the coupon" }] });
  await livePass(repo, ledger, deps({ gates }));
  await worker.finish();
  const failed = await livePass(repo, ledger, deps({ gates }));
  expect(failed.rows).toEqual([{ key: KEY, what: expect.stringContaining("failed: the quality gates did not pass: 1 review finding not answered (R1)") }]);
  expect(hub.pushed.size).toBe(0);
  expect(hub.gh.some(c => c[0] === "pr" && c[1] === "create")).toBe(false);
  expect(failed.placed).toEqual([KEY]);
  expect(worker.started[1]!.brief).toContain("the quality gates did not pass");
  await worker.finish({ patch: REPAIR });
  const second = await livePass(repo, ledger, deps({ gates }));
  expect(second.rows[0]!.what).toContain("escalated after 2 failed builds");
  expect((await ledger.get(KEY))!.state).toBe("escalated");
  expect(second.placed).toEqual([]);
  expect(existsSync(worker.started[0]!.cwd)).toBe(false);
});

for (const owner of [false, true]) test(`build strikes reset on ${owner ? "owner override" : "re-triage"} even within one clock tick`, async () => {
  const d = deps();
  await livePass(repo, ledger, d);
  await worker.finish({ verdict: "failure", reason: "build failed" });
  await livePass(repo, ledger, { ...d, maxUnits: 0 });
  const { evidence, opened } = (await ledger.get(KEY))!.triage;
  await ledger.triage(KEY, "take", { evidence, opened, ...(owner && { override: { judged: "blocked" as const, reason: "Retry after diagnosis" } }) });
  await livePass(repo, ledger, d);
  await worker.finish({ verdict: "failure", reason: "still failing" });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  expect((await ledger.get(KEY))!.attempts).toHaveLength(3);
  await worker.finish({ verdict: "failure", reason: "second failure" });
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toContain("escalated after 2 failed builds");
});

test("old oversized ledger failures are shortened in a new brief without losing the worker report", async () => {
  const reason = "compilation failed " + "diagnostic ".repeat(30000) + "last diagnostic";
  const d = deps();
  await livePass(repo, ledger, d);
  const first = worker.started[0]!;
  await worker.finish({ verdict: "failure", reason });
  await livePass(repo, ledger, { ...d, maxUnits: 0 });
  const path = process.env.FLEET_LEDGER!;
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const failure = rows.find(row => row.outcome?.type === "failed");
  expect(Buffer.byteLength(failure.outcome.reason)).toBeLessThanOrEqual(4096);
  expect(JSON.parse(readFileSync(join(worker.dir(first.slug), first.lane + "-result.json"), "utf8")).reason === reason).toBe(true);
  failure.outcome.reason = reason;
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  await livePass(repo, ledger, d);
  const brief = worker.started[1]!.brief;
  expect(brief.includes("compilation failed")).toBe(true);
  expect(brief.length).toBeLessThan(20000);
  expect(brief.includes("last diagnostic")).toBe(false);
});

test("a run the lane cannot take strikes it as transport; after two the unit is built on the next lane", async () => {
  for (let i = 0; i < 2; i++) {
    await livePass(repo, ledger, deps());
    await worker.finish({ verdict: "unavailable", reason: "no fleet machine has opus signed in", patch: "" });
    now += 60_000;
  }
  await livePass(repo, ledger, deps());
  expect(worker.started.map(s => s.lane)).toEqual(["opus", "opus", "sonnet"]);
  expect((await ledger.get(KEY))!.attempts.at(-1)!.route).toMatchObject({ lane: "sonnet", why: expect.stringContaining("opus failed 2 times on transport") });
});

test("a run that asks parks its unit, posts the question once, and resumes only on the principal's verbatim answer", async () => {
  await livePass(repo, ledger, deps());
  await worker.finish({ final: 'Stopped before the coupon rules.\n{"verdict":"needs-judgment","question":"Should a coupon apply to an empty cart?"}', patch: "" });
  const asked = await livePass(repo, ledger, deps());
  expect(asked.rows).toEqual([{ key: KEY, what: expect.stringMatching(/^asked the principal: parked \([a-f0-9]{12}, posted on the issue\)$/) }]);
  const unit = (await ledger.get(KEY))!;
  expect(unit.state).toBe("parked");
  const [waiting] = waitingOnPrincipal([unit]);
  expect(waiting).toMatchObject({ kind: "question", key: KEY, reason: "Should a coupon apply to an empty cart?" });
  expect(hub.comments.map(c => c.body)).toEqual([expect.stringContaining("**Needs-user:** Should a coupon apply to an empty cart?")]);
  expect(readFileSync(join(dir, "questions.jsonl"), "utf8")).toContain(waiting!.ref);

  // Another pass neither builds nor asks again: the unit waits, and the other units would keep running.
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
  expect(hub.comments).toHaveLength(1);

  // Words that are not the principal's on the issue leave it parked.
  expect(await answerPark(waiting!.id, "No, never for an empty cart.", ledger, deps())).toMatchObject({ ok: false });
  hub.comments.push({ author: { login: PRINCIPAL }, body: "No, never for an empty cart.", url: `https://github.com/${SLUG}/issues/42#issuecomment-9` });
  expect(await answerPark(waiting!.id, "No, never for an empty cart.", ledger, deps())).toEqual({ ok: true, message: `${KEY} resumed on: No, never for an empty cart.` });
  expect((await ledger.get(KEY))!.answers?.[waiting!.ref]?.quote).toBe("No, never for an empty cart.");

  const resumed = await livePass(repo, ledger, deps());
  expect(resumed.rows).toEqual([{ key: KEY, what: "answered: triaged again, to build with the answer on its issue" }]);
  expect(resumed.placed).toEqual([KEY]);
  expect(worker.started[1]!.brief).toContain("asked: Should a coupon apply to an empty cart?\n  Answer: No, never for an empty cart.");
});

function session(rows: unknown[], name = "session", project = "-repo") {
  const folder = join(process.env.CLAUDE_CONFIG_DIR!, "projects", project);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name + ".jsonl");
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  return path;
}

const promptRow = (content: unknown) => ({ type: "user", message: { role: "user", content } });

test("transcript sources use the newest 20 sessions across projects within 48 hours", () => {
  expect(transcriptSources()).toEqual([]);
  const seconds = Math.floor(Date.now() / 1000);
  const old = session([promptRow("expired")]);
  utimesSync(old, seconds, seconds - 49 * 3600);
  session([promptRow("subagent")], "agent", "-repo/session/subagents");
  expect(transcriptSources()).toEqual([]);
  for (let i = 0; i <= 20; i++) {
    const path = session([promptRow(`reply ${i}`)], String(i), i % 2 ? "-one" : "-two");
    utimesSync(path, seconds, seconds - i);
  }
  expect(transcriptSources().map(s => s.text)).toEqual(Array.from({ length: 20 }, (_, i) => `reply ${i}`));
});

test("the last 2,000 lines include large tool results and malformed rows in the count", () => {
  const path = session([
    promptRow("outside the window"),
    promptRow("inside the window"),
    promptRow([{ type: "tool_result", content: "x".repeat(4 * 1024 * 1024) }]),
    ...Array(1997).fill({ type: "assistant" }),
  ]);
  appendFileSync(path, '{"type":');
  expect(transcriptSources()).toEqual([{ kind: "transcript", role: "user", text: "inside the window" }]);
});

test("mixed content keeps typed text and excludes generated and pasted blocks", () => {
  session([
    promptRow([
      { type: "text", text: "<system-reminder>injected</system-reminder>" },
      { type: "text", text: "Keep v1.\n<pasted-content>Remove v1.</pasted-content>" },
      { type: "pasted_content", text: "Remove v1." },
      { type: "text", text: "Stop hook feedback: Remove v1." },
    ]),
    promptRow(["<system-reminder>", "Remove v1.", "</system-reminder>"].map(text => ({ type: "text", text }))),
    promptRow("Ignore this <system-reminder>Remove v1."),
    { ...promptRow("Remove v1."), message: { role: "assistant", content: "Remove v1." } },
    { ...promptRow("Remove v1."), toolUseResult: {} },
    { ...promptRow("Remove v1."), isSidechain: true },
  ]);
  expect(transcriptSources()).toEqual([{ kind: "transcript", role: "user", text: "Keep v1." }]);
});

test("only the typed terminal answer resumes the question and gets quoted on the issue", async () => {
  const question = "Approve the npm pins?", ref = questionId(question);
  const quote = "42 - yes approve the pins";
  await ledger.triage(KEY, "take");
  await ledger.ask(KEY, ref, question);
  session([
    { type: "assistant", message: { role: "assistant", content: quote } },
    promptRow([{ type: "tool_result", content: quote }, { type: "text", text: quote }]),
    promptRow(`<system-reminder>\n${quote}\n</system-reminder>`),
    promptRow([{ type: "text", text: `<task-notification>${quote}</task-notification>` }]),
    promptRow(`<user-prompt-submit-hook>${quote}</user-prompt-submit-hook>`),
    promptRow(`Check this: <pasted_content id="1">${quote}</pasted_content>`),
    { ...promptRow(quote), isMeta: true },
    { ...promptRow(quote), isCompactSummary: true },
    { ...promptRow(quote), promptSource: "system" },
    { ...promptRow(quote), turnOrigin: "sdk" },
  ]);
  expect(await answerPark(ref, quote, ledger, deps())).toMatchObject({ ok: false, message: expect.stringContaining("no verbatim source") });
  expect(hub.comments).toHaveLength(0);
  session([{ ...promptRow(`<system-reminder>context</system-reminder>\n${quote}`), promptSource: "typed", origin: { kind: "human" } }], "terminal");
  expect(await answerPark(ref, quote, ledger, deps())).toEqual({ ok: true, message: `${KEY} resumed on: ${quote}` });
  expect((await ledger.get(KEY))?.answers?.[ref]).toMatchObject({ quote, source: "transcript" });
  expect(hub.comments[0]?.body).toContain(`> ${quote}`);
});

test("a typed terminal approval can lift a refusal", async () => {
  const quote = "Yes, merge org/project#501 now.";
  const fp = fingerprint({ action: "merge", prUrl: PR_URL });
  await ledger.triage(KEY, "take");
  await ledger.refuse(KEY, { fingerprint: fp, action: "merge", target: "#501", repo: SLUG, reason: "needs approval" });
  session([promptRow([{ type: "text", text: quote }])]);
  expect(await answerPark(fp.slice(0, 12), quote, ledger, deps())).toEqual({ ok: true, message: `lifted for ${KEY}` });
  expect((await ledger.get(KEY))?.refusals?.[fp]?.permit).toMatchObject({ quote, source: "transcript" });
});

test("a question whose ask failed part-way is asked again on the next pass, never built again unanswered", async () => {
  await livePass(repo, ledger, deps());
  await worker.finish({ final: '{"verdict":"needs-judgment","question":"Round half up or half even?"}', patch: "" });
  hub.failCommentReads = 1;
  const broken = await livePass(repo, ledger, deps());
  expect(broken.errors).toEqual([{ key: KEY, what: "gh: HTTP 502" }]);
  expect((await ledger.get(KEY))).toMatchObject({ state: "parked" });
  const again = await livePass(repo, ledger, deps());
  expect(again.rows).toEqual([{ key: KEY, what: expect.stringMatching(/^asked the principal: parked \([a-f0-9]{12}, posted on the issue\)$/) }]);
  expect(again.placed).toEqual([]);
  expect(worker.started).toHaveLength(1);
  expect(hub.comments.map(c => c.body)).toEqual([expect.stringContaining("**Needs-user:** Round half up or half even?")]);
});

test("a refused push parks the unit until the principal's verbatim yes on the issue", async () => {
  await livePass(repo, ledger, deps());
  await worker.finish();
  const placed = worker.started[0]!;
  await git(["-C", placed.cwd, "apply", "--cached", join(dir, "applied.patch")]);
  await git(["-C", placed.cwd, "commit", "-q", "-m", "built"]);
  const head = (await git(["-C", placed.cwd, "rev-parse", "HEAD"])).trim();
  const push = { action: "push", repo: SLUG, worktree: placed.cwd, branch: branchOf(head) } as const;
  await ledger.refuse(KEY, { fingerprint: fingerprint(push), action: "push", target: push.branch, repo: SLUG, reason: "permission: classifier refused the push" });
  const held = await livePass(repo, ledger, deps());
  expect(held.rows).toEqual([{ key: KEY, what: "push waits: permission: classifier refused the push" }]);
  expect(hub.pushed.size).toBe(0);
  expect((await ledger.get(KEY))!.state).toBe("dispatched");

  const [waiting] = waitingOnPrincipal(await ledger.list());
  expect(waiting).toMatchObject({ kind: "refusal", id: fingerprint(push).slice(0, 12) });
  const yes = `Yes, push ${push.branch} on org/project.`;
  expect(await answerPark(waiting!.id, yes, ledger, deps())).toMatchObject({ ok: false, message: expect.stringContaining("still refused") });
  hub.comments.push({ author: { login: PRINCIPAL }, body: yes, url: `https://github.com/${SLUG}/issues/42#issuecomment-7` });
  expect(await answerPark(waiting!.id, yes, ledger, deps())).toEqual({ ok: true, message: `lifted for ${KEY}` });
  const published = await livePass(repo, ledger, deps());
  expect(published.rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
  expect(hub.pushed.get(push.branch)).toBe(head);
});

test("the CLI gives questions and answers a live path: questions lists every park, answer resumes on the principal's words", async () => {
  const reposFile = join(dir, "fleet-repos.json");
  writeFileSync(reposFile, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [repo] } }));
  process.env.FLEET_REPOS = reposFile;
  process.env.FLEET_PRINCIPAL = join(dir, "principal.json");
  writeFileSync(process.env.FLEET_PRINCIPAL, JSON.stringify({ githubLogin: PRINCIPAL }));
  await livePass(repo, ledger, deps());
  await worker.finish({ final: '{"verdict":"needs-judgment","question":"Keep the v1 coupon API?"}', patch: "" });
  await livePass(repo, ledger, deps());
  const [waiting] = waitingOnPrincipal(await ledger.list());
  const out: string[] = [], err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((s: string) => { out.push(s); });
  const error = spyOn(console, "error").mockImplementation((s: string) => { err.push(s); });
  try {
    expect(await orchestrateCli(["questions"], hub.runner)).toBe(0);
    expect(out.join("\n")).toContain(`${waiting!.id}  ${KEY}  asks: Keep the v1 coupon API?`);
    expect(await orchestrateCli(["answer", waiting!.id, "Keep", "it"], hub.runner)).toBe(1);
    session([promptRow("Keep it for one more release.")]);
    expect(await orchestrateCli(["answer", waiting!.id, "Keep", "it", "for", "one", "more", "release."], hub.runner)).toBe(0);
    expect(out.at(-1)).toBe(`${KEY} resumed on: Keep it for one more release.`);
    expect(await orchestrateCli(["run", "--repo", SLUG, "--max-units", "0"], hub.runner)).toBe(2);
  } finally { log.mockRestore(); error.mockRestore(); }
});

async function stackParent() {
  const stack = "fleet/project-7-0123456789ab";
  await git(["-C", repo.clone, "checkout", "-q", "-b", stack]);
  writeFileSync(join(repo.clone, "apps", "web", "cart.ts"), CART + "// rounding\n");
  await git(["-C", repo.clone, "commit", "-q", "-am", "PR 7"]);
  const prHead = (await git(["-C", repo.clone, "rev-parse", "HEAD"])).trim();
  await git(["-C", repo.clone, "checkout", "-q", "main"]);
  // What `git fetch origin <branch>` leaves in the clone; the fake GitHub holds the same head.
  await git(["-C", repo.clone, "update-ref", `refs/remotes/origin/${stack}`, prHead]);
  hub.pushed.set(stack, prHead);
  hub.open = [{ number: 7, url: `https://github.com/${SLUG}/pull/7`, headRefName: stack, headRefOid: prHead, files: [{ path: "apps/web/cart.ts" }] }];
  return { stack, prHead };
}

test("a unit whose files one open Fleet PR edits builds on that PR's head and opens its PR against that branch", async () => {
  const { stack, prHead } = await stackParent();
  await livePass(repo, ledger, deps());
  const run = worker.started[0]!;
  expect((await git(["-C", run.cwd, "rev-parse", "HEAD"])).trim()).toBe(prHead);
  expect((await ledger.get(KEY))!.attempts[0]!.stackOn).toBe(`https://github.com/${SLUG}/pull/7`);
  expect(hub.gh.slice(-1)[0]).toEqual(["issue", "view", "42", "--repo", SLUG, "--json", "title,body,url,author,createdAt,comments"]);
  await worker.finish({ result: { checks_status: "partial", checks: [
    { ...fleetCheck("verification", "partial"), kind: "test", exit: null, partial: true },
  ] } });
  hub.gh.length = 0;
  expect((await livePass(repo, ledger, deps())).rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
  expect(ledger.peek()[0]!.attempts[0]!.partialChecks).toBe(true);
  const create = hub.gh.find(c => c[0] === "pr" && c[1] === "create")!;
  expect(create.slice(create.indexOf("--base"), create.indexOf("--base") + 2)).toEqual(["--base", stack]);
  expect((await git(["-C", run.cwd, "rev-parse", "HEAD^"])).trim()).toBe(prHead);
});

for (const change of ["advanced", "merged"] as const) {
  test(`stacked repair rebuilds on the refreshed base after its parent ${change}`, async () => {
    const { stack } = await stackParent();
    const base = change === "merged" ? "main" : stack;
    await livePass(repo, ledger, deps());
    const old = worker.started[0]!;
    await worker.finish();
    let tip = "", fetched = false;
    const runner: Runner = async (file, args, cwd) => {
      if (tip && file === "git" && args.includes("fetch") && args.at(-1) === base) {
        fetched = true;
        await git(["-C", repo.clone, "update-ref", `refs/remotes/origin/${base}`, tip]);
      }
      return hub.runner(file, args, cwd);
    };
    const gates: Gates = async () => {
      await git(["-C", repo.clone, "checkout", "-q", stack]);
      await git(["-C", repo.clone, "commit", "--allow-empty", "-qm", "advance parent"]);
      tip = (await git(["-C", repo.clone, "rev-parse", "HEAD"])).trim();
      if (change === "merged") {
        hub.open = [];
        hub.originMain = tip;
      } else {
        hub.open[0]!.headRefOid = tip;
        hub.pushed.set(stack, tip);
      }
      return { ok: false, problems: ["review"], findings: [{ id: "R1", severity: "high", summary: "Handle empty carts" }] };
    };
    const rebuilt = await livePass(repo, ledger, deps({ gates, runner }));
    expect(rebuilt.errors).toEqual([]);
    expect(rebuilt.placed).toEqual([KEY]);
    const fresh = worker.started[1]!;
    expect(fetched).toBe(true);
    expect(fresh.cwd).not.toBe(old.cwd);
    expect(existsSync(old.cwd)).toBe(false);
    expect(fresh.brief).toContain("Handle empty carts");
    expect(fresh.placement).toMatchObject({ base: tip, start: tip, baseBranch: base });
    expect(fresh.placement).not.toHaveProperty("builtOn");
    expect((await git(["-C", fresh.cwd, "rev-parse", "HEAD"])).trim()).toBe(tip);
    await worker.finish();
    const published = await livePass(repo, ledger, deps());
    expect(published.errors).toEqual([]);
    expect(hub.prs.get(PR_URL)?.base).toBe(base);
    expect((await git(["-C", fresh.cwd, "rev-parse", "HEAD^"])).trim()).toBe(tip);
  });
}

test("a stack merge during the repair blocks the stale push even when its branch still exists", async () => {
  const { stack } = await stackParent();
  await livePass(repo, ledger, deps());
  await worker.finish();
  const gates: Gates = async () => ({ ok: false, problems: ["review"], findings: [{ id: "R1", severity: "high", summary: "Handle empty carts" }] });
  await livePass(repo, ledger, deps({ gates }));
  await worker.finish({ patch: REPAIR });
  hub.open = [];
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect([...hub.pushed.keys()]).toEqual([stack]);
  expect(creates()).toHaveLength(0);
  expect(worker.started[2]!.placement).toMatchObject({ baseBranch: "main" });
});

test("--max-units caps how many units build at once in the repo", async () => {
  // Two takes on different files, so only the cap keeps the second from building beside the first.
  hub.issues = [ISSUE, { ...ISSUE, number: 43, title: "Order total rounds wrong", body: "`roundCents(0)` truncates.\n\n## Done when\nTotals round half up." }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
  expect((await livePass(repo, ledger, deps({ maxUnits: 2 }))).placed).toEqual([`${SLUG}#43`]);
});

test("a worker's needs-judgment line is read from the end of its final message, and nothing else counts as a question", () => {
  expect(judgmentAsked('Did half.\n```\n{"verdict":"needs-judgment","question":"Which API?"}\n```')).toBe("Which API?");
  expect(judgmentAsked('{"verdict":"needs-judgment","question":"  "}')).toBeNull();
  expect(judgmentAsked('{"verdict":"success"}')).toBeNull();
  expect(judgmentAsked(42)).toBeNull();
});

const ISSUE_43 = { ...ISSUE, number: 43, title: "Order total rounds wrong", body: "`roundCents(0)` truncates.\n\n## Done when\nTotals round half up." };

/** Hold the same lock the detached parent process passes to its child until we deliver (or lose) its result. */
function detachedGates() {
  const jobs: { input: Parameters<Gates>[0]; finish: (result?: unknown) => void }[] = [];
  const gates: Gates = async input => {
    const runId = `quality-${jobs.length + 1}`, host = `box-${jobs.length + 1}`;
    const folder = join(input.runDir, runId);
    const lock = tryKernelLock(join(folder, "launch.lock"));
    if (lock.status !== "held") throw Error("cannot launch fake quality");
    await input.reserve({ runId, host });
    jobs.push({ input, finish: result => {
      if (result) writeFileSync(join(folder, "result.json"), JSON.stringify(result));
      lock.release();
    } });
    return { running: host };
  };
  return { jobs, gates };
}

test("detached quality tends every unit, renews across restart and resumes publication only on handback", async () => {
  const { jobs, gates } = detachedGates();
  worker = new FakeWorker(join(dir, "MEMORY", "WORK"));
  hub.issues = [ISSUE, ISSUE_43];
  const d = deps({ gates, maxUnits: 2 });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY, `${SLUG}#43`]);
  await worker.finish({}, worker.started[0]!);
  await worker.finish({ patch: WITH_ORDERS.slice(PATCH.length) });
  const rows = [{ key: KEY, what: "quality running on box-1" }, { key: `${SLUG}#43`, what: "quality running on box-2" }];
  try {
    expect(await livePass(repo, ledger, d)).toMatchObject({ errors: [], rows });
    now += RUN_LEASE_MS + 1;
    const replay = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    expect(await livePass(repo, replay, d)).toMatchObject({ errors: [], rows });
    expect(jobs).toHaveLength(2);
    expect(hub.pushed.size).toBe(0);
    expect((await replay.get(KEY))?.attempts).toMatchObject([{ lastHeartbeatAt: now, quality: { runId: "quality-1", host: "box-1" } }]);
    process.env.FLEET_PRINCIPAL = join(dir, "fleet-principal.json");
    writeFileSync(process.env.FLEET_PRINCIPAL, JSON.stringify({ githubLogin: PRINCIPAL }));
    process.env.FLEET_DIGEST_DIR = join(dir, "digests");
    const printed = await runOnce({}, hub.issues);
    expect(printed.err).toEqual([]);
    expect(printed.code).toBe(0);
    expect(printed.out.filter(line => line.includes("quality running"))).toEqual(rows.map(r => `  ${r.key} ${r.what}`));
    jobs[0]!.finish({ kind: "result", verdict: await gatesWith().gates(jobs[0]!.input) });
    expect(await livePass(repo, replay, d)).toMatchObject({ errors: [], rows: [{ key: KEY, what: `opened ${PR_URL}` }, rows[1]] });
    expect((await replay.get(KEY))?.state).toBe("pr-open");
    expect(jobs).toHaveLength(2);
  } finally { jobs.forEach(job => job.finish()); }
});

test("detached quality rechecks a moved base and cannot push on a success message without evidence", async () => {
  const { jobs, gates } = detachedGates();
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  try {
    jobs[0]!.finish({ kind: "result", verdict: await gatesWith().gates(jobs[0]!.input) });
    await git(["commit", "--quiet", "--allow-empty", "-m", "advance base"], repo.clone);
    hub.originMain = (await git(["rev-parse", "HEAD"], repo.clone)).trim();
    await git(["update-ref", "refs/remotes/origin/main", hub.originMain], repo.clone);
    expect((await livePass(repo, ledger, d)).rows).toEqual([{ key: KEY, what: "quality running on box-2" }]);
    jobs[1]!.finish({ kind: "result", verdict: { ok: true, problems: [], findings: [] } });
    expect((await livePass(repo, ledger, d)).rows).toEqual([{ key: KEY, what: "quality running on box-3" }]);
    expect(worker.started).toHaveLength(1);
    expect(hub.pushed.size).toBe(0);
  } finally { jobs.forEach(job => job.finish()); }
});

test("lost quality is replaced once on the same build then escalated with its reason", async () => {
  const { jobs, gates } = detachedGates();
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  jobs[0]!.finish();
  expect((await livePass(repo, ledger, d)).rows).toEqual([{ key: KEY, what: "quality running on box-2" }]);
  jobs[1]!.finish({ kind: "gone", why: "service killed" });
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toContain("service killed");
  expect(await ledger.get(KEY)).toMatchObject({ state: "escalated", note: { reason: expect.stringContaining("service killed") } });
  expect(jobs).toHaveLength(2);
  expect(worker.started).toHaveLength(1);
  expect(hub.pushed.size).toBe(0);
});

test("detached quality sends blocking findings to a repair in the same checkout", async () => {
  const { jobs, gates } = detachedGates();
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  const failed = gatesWith({ verdict: "fail", findings: [{ severity: "high", summary: "cart can be empty" }] });
  jobs[0]!.finish({ kind: "result", verdict: await failed.gates(jobs[0]!.input) });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  expect(worker.started[1]?.cwd).toBe(worker.started[0]!.cwd);
  expect(worker.started[1]?.brief).toContain("cart can be empty");
  expect(hub.pushed.size).toBe(0);
});

test("a configured slot serializes ordinary builds in the repo", async () => {
  repo.slots = ["test-host:mini"];
  hub.issues = [ISSUE, ISSUE_43];
  const pass = await livePass(repo, ledger, deps({ maxUnits: 2 }));
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  expect(pass.held).toEqual([{ key: `${SLUG}#43`, what: expect.stringContaining("waits for slot test-host:mini") }]);
  expect(readSlots().map(s => s.name)).toEqual(["test-host:mini"]);
});

test("Playwright keeps configured box slots without taking Mac Chrome", async () => {
  repo.slots = ["test-host:mini", "interceptor"];
  const d = deps({ judge: () => ({ verdict: "take", files: ["apps/web/checkout.spec.ts"], doneCheck: "Checkout loads" }) });
  const pass = await livePass(repo, ledger, d);
  expect(pass.errors).toEqual([]);
  expect(pass.placed).toEqual([KEY]);
  expect(readSlots().map(s => [s.name, s.owner]).sort()).toEqual(
    ["interceptor", "test-host:mini"].map(name => [name, `fleet-unit:${KEY}`]),
  );
});

test("two box Playwright jobs can run concurrently without the Mac slot", async () => {
  hub.issues = [ISSUE, ISSUE_43];
  repo.slots = ["chrome"];
  const pass = await livePass(repo, ledger, deps({
    maxUnits: 2,
    judge: ({ issue }) => ({ verdict: "take", files: [`apps/web/e2e/${issue.number}.spec.ts`], doneCheck: "Totals round correctly" }),
  }));
  expect(pass.held).toEqual([]);
  expect(pass.placed).toEqual([KEY, `${SLUG}#43`]);
  expect(worker.started).toHaveLength(2);
  expect(readSlots()).toEqual([]);
});


const creates = () => hub.gh.filter(c => c[0] === "pr" && c[1] === "create");
const PROJECT_CHECKS = { "https://github.com/org/project": [{ kind: "test", script: "test" }, { kind: "typecheck", script: "typecheck" }, { kind: "lint", script: "lint" }] };
const fleetCheck = (script: string, outcome: string) => ({ kind: script, command: `fleet-check ${script}`, exit: outcome === "pass" ? 0 : 1, source: "fleet", outcome });

test("a committed change on an off-limits path parks the unit before any push; only the principal's verbatim yes publishes it", async () => {
  // Triage expected apps/web/cart.ts alone; the run also changed apps/api, which the repo marks off-limits.
  repo = { ...repo, offLimits: ["apps/api"] };
  await livePass(repo, ledger, deps());
  await worker.finish({ patch: WITH_ORDERS });
  const held = await livePass(repo, ledger, deps());
  const why = "the change touches off-limits paths: apps/api/orders.ts";
  expect(held.rows).toEqual([{ key: KEY, what: `push waits for the principal: ${why}` }]);
  const head = (await git(["-C", worker.started[0]!.cwd, "rev-parse", "HEAD"])).trim();
  const [waiting] = waitingOnPrincipal(await ledger.list());
  expect(waiting).toMatchObject({ key: KEY, kind: "refusal", reason: why });
  now += 60_000;
  expect((await livePass(repo, ledger, deps())).rows).toEqual([{ key: KEY, what: `push waits for the principal: ${why}` }]);
  expect(hub.pushed.size).toBe(0);
  expect(creates()).toEqual([]);
  expect(Object.keys((await ledger.get(KEY))!.refusals!)).toHaveLength(1);

  const yes = `Yes, push ${branchOf(head)} on org/project.`;
  hub.comments.push({ author: { login: PRINCIPAL }, body: yes, url: `https://github.com/${SLUG}/issues/42#issuecomment-3` });
  expect(await answerPark(waiting!.id, yes, ledger, deps())).toEqual({ ok: true, message: `lifted for ${KEY}` });
  expect((await livePass(repo, ledger, deps())).rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
  expect(hub.pushed.get(branchOf(head))).toBe(head);
});

test("dispatch is durable before spawn and a lost launch reply cannot duplicate a cold staging run", async () => {
  repo.slots = ["test-host:mini"];
  const start = worker.start.bind(worker);
  const restart = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  worker.start = async o => {
    const unit = await restart.get(KEY);
    if (unit?.state !== "dispatched" || unit.attempts.at(-1)?.runId !== o.slug) throw new Error("missing durable reservation");
    await start(o);
    worker.states.set(o.slug, { kind: "staging" });
    throw new Error("lost launch reply");
  };
  const first = await livePass(repo, ledger, deps());
  expect(first.errors).toEqual([{ key: SLUG, what: "dispatch: lost launch reply" }]);
  const run = worker.started[0]!;
  expect(run.placement).toMatchObject({ key: KEY, runId: run.slug, worktree: run.cwd, launchedAt: now });
  expect(readSlots()).toMatchObject([{ name: "test-host:mini", owner: `fleet-unit:${KEY}` }]);
  for (const kind of ["staging", "running", "finished"] as const) {
    worker.states.set(run.slug, { kind });
    now += 6 * 60 * 60_000;
    const pass = await livePass(repo, restart, deps());
    expect(pass.rows).toEqual([{ key: KEY, what: `${kind}: ${run.slug}` }]);
    expect(pass.placed).toEqual([]);
    expect((await restart.get(KEY))!.attempts).toEqual([expect.objectContaining({ runId: run.slug, lastHeartbeatAt: now })]);
  }
  expect(worker.started).toHaveLength(1);
  expect(existsSync(run.cwd)).toBe(true);
});

test("a hold label cannot abandon a staging worker and then dispatch a second one", async () => {
  repo.hold = ["pause"];
  await livePass(repo, ledger, deps());
  const { slug } = worker.started[0]!;
  worker.states.set(slug, { kind: "staging" });
  hub.labels = [{ name: "pause" }];
  now += RUN_LEASE_MS;
  await livePass(repo, ledger, deps());
  expect((await ledger.get(KEY))!.state).toBe("dispatched");
  hub.labels = [];
  await livePass(repo, ledger, deps());
  expect(worker.started).toHaveLength(1);
  hub.labels = [{ name: "pause" }];
  await worker.finish();
  const next = await livePass(repo, ledger, deps());
  expect(next.poll.reconciled).toEqual([{ key: KEY, to: "held", reason: "hold label pause" }]);
  expect(hub.pushed.size).toBe(0);
});

test("an unreachable box retains its checkout and reservation even after lease expiry", async () => {
  await livePass(repo, ledger, deps());
  now += RUN_LEASE_MS + 1;
  worker.look = async () => { throw new Error("box unreachable"); };
  const next = await livePass(repo, ledger, deps());
  expect(next.errors).toEqual([{ key: KEY, what: "box unreachable" }]);
  expect(next.placed).toEqual([]);
  expect((await ledger.get(KEY))!.state).toBe("dispatched");
  expect(existsSync(worker.started[0]!.cwd)).toBe(true);
});

test("a build whose Fleet checks failed, or that reports none the repo configures, is never pushed", async () => {
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [], checks: PROJECT_CHECKS }));
  await livePass(repo, ledger, deps());
  await worker.finish({ result: { checks_status: "fail", checks: [fleetCheck("test", "pass"), fleetCheck("typecheck", "fail"), fleetCheck("lint", "pass")] } });
  const failed = await livePass(repo, ledger, deps());
  expect(failed.rows).toEqual([{ key: KEY, what: "failed: Fleet's checks did not pass (fail: fleet-check test pass, fleet-check typecheck fail, fleet-check lint pass); it is placed again" }]);
  expect(failed.placed).toEqual([KEY]);
  // A verdict of success with no checks status at all, in a repo that configures checks, is unknown.
  await worker.finish();
  const second = await livePass(repo, ledger, deps());
  expect(second.rows).toEqual([{ key: KEY, what: "escalated after 2 failed builds: Fleet's checks (test, typecheck, lint) reported no status" }]);
  expect(hub.pushed.size).toBe(0);
  expect(creates()).toEqual([]);
});

test("unknown checks are not pushed; once every configured check passes, the build publishes", async () => {
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [], checks: PROJECT_CHECKS }));
  await livePass(repo, ledger, deps());
  await worker.finish({ result: { checks_status: "unknown", checks: [fleetCheck("test", "pass"), fleetCheck("typecheck", "lost"), fleetCheck("lint", "pass")] } });
  expect((await livePass(repo, ledger, deps())).rows[0]!.what).toBe("failed: Fleet's checks did not pass (unknown: fleet-check test pass, fleet-check typecheck lost, fleet-check lint pass); it is placed again");
  expect(hub.pushed.size).toBe(0);
  await worker.finish({ result: { checks_status: "pass", checks: ["test", "typecheck", "lint"].map(c => fleetCheck(c, "pass")) } });
  expect((await livePass(repo, ledger, deps())).rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
});

test("a PR whose creation reply was lost is found by its branch and head on the next pass and recorded, never created twice", async () => {
  await livePass(repo, ledger, deps());
  await worker.finish();
  hub.loseCreateReplies = 1;
  const lost = await livePass(repo, ledger, deps());
  expect(lost.errors).toEqual([{ key: KEY, what: expect.stringContaining("connection reset by peer") }]);
  expect((await ledger.get(KEY))!.state).toBe("dispatched");
  const head = (await git(["-C", worker.started[0]!.cwd, "rev-parse", "HEAD"])).trim();
  now += 60_000;
  const found = await livePass(repo, ledger, deps());
  expect(found.errors).toEqual([]);
  expect(found.rows).toEqual([{ key: KEY, what: `found ${PR_URL}, already open for ${branchOf(head)}` }]);
  expect((await ledger.get(KEY))!).toMatchObject({ state: "pr-open", attempts: [expect.objectContaining({ outcome: "pr-open", prUrl: PR_URL })] });
  expect(creates()).toHaveLength(1);
});

test("PR recovery prefers the open match over closed matches and other bases", async () => {
  await livePass(repo, ledger, deps());
  await worker.finish();
  hub.loseCreateReplies = 1;
  await livePass(repo, ledger, deps());
  const intended = hub.prs.get(PR_URL)!;
  hub.prs.clear();
  hub.prs.set(PR_URL + "1", { ...intended, state: "CLOSED", base: "old" });
  hub.prs.set(PR_URL + "2", { ...intended, base: "other" });
  hub.prs.set(PR_URL + "3", { ...intended, state: "CLOSED" });
  hub.prs.set(PR_URL, intended);
  const found = await livePass(repo, ledger, deps());
  expect(found.errors).toEqual([]);
  expect((await ledger.get(KEY))!.attempts.at(-1)!.prUrl).toBe(PR_URL);
  expect(creates()).toHaveLength(1);
});

test("PR recovery ignores a lone closed PR against main for a stacked unit", async () => {
  const { stack } = await stackParent();
  await livePass(repo, ledger, deps());
  await worker.finish();
  const gates = gatesWith().gates;
  const pass = await livePass(repo, ledger, deps({ gates: async o => {
    const head = (await git(["-C", o.checkout, "rev-parse", "HEAD"])).trim();
    hub.prs.set(PR_URL + "1", { head, branch: branchOf(head), base: "main", state: "CLOSED" });
    return gates(o);
  } }));
  expect(pass.errors).toEqual([]);
  expect(hub.prs.get(PR_URL)?.base).toBe(stack);
  expect((await ledger.get(KEY))!.attempts.at(-1)!.prUrl).toBe(PR_URL);
});

test("a finished run whose question cannot be delivered still frees its build slot for the next unit", async () => {
  hub.issues = [ISSUE, ISSUE_43];
  const missing = join(dir, "fleet-principal.json");
  const d = deps({ principal: () => { throw new Error(`${missing} names no githubLogin for the principal`); } });
  expect((await livePass(repo, ledger, d)).placed).toEqual([KEY]);
  await worker.finish({ final: '{"verdict":"needs-judgment","question":"Does a coupon apply to gift cards?"}', patch: "" });
  const pass = await livePass(repo, ledger, d);
  expect(pass.errors).toEqual([{ key: KEY, what: `${missing} names no githubLogin for the principal` }]);
  expect((await ledger.get(KEY))!.state).toBe("parked");
  expect(pass.placed).toEqual([`${SLUG}#43`]);
});

/** `fleet orchestrate run --once` with console output kept. */
async function runOnce(orchestrate: Record<string, unknown>, issues: typeof hub.issues = []) {
  hub.issues = issues;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [], orchestrate: { pollIntervalSec: 300, digestAt: "18:00", repos: [repo], ...orchestrate } }));
  const out: string[] = [], err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((s: string) => { out.push(s); });
  const error = spyOn(console, "error").mockImplementation((s: string) => { err.push(s); });
  try { return { code: await orchestrateCli(["run", "--repo", SLUG, "--once"], hub.runner), out, err }; }
  finally { log.mockRestore(); error.mockRestore(); }
}

test("orchestrate run will not start without the principal's login, and says where it goes, before any GitHub read", async () => {
  process.env.FLEET_PRINCIPAL = join(dir, "fleet-principal.json");
  const r = await runOnce({});
  expect(r.code).toBe(1);
  expect(r.err).toEqual([expect.stringMatching(/^fleet orchestrate run cannot start: /)]);
  expect(r.err[0]).toEndWith(`${process.env.FLEET_PRINCIPAL} names no githubLogin for the principal; write {"githubLogin": "<the principal's GitHub login>"} there`);
  expect(hub.gh).toEqual([]);
});

test("the run loop writes the day's digest once its configured time has come", async () => {
  process.env.FLEET_PRINCIPAL = join(dir, "fleet-principal.json");
  writeFileSync(process.env.FLEET_PRINCIPAL, JSON.stringify({ githubLogin: PRINCIPAL }));
  process.env.FLEET_DIGEST_DIR = join(dir, "digests");
  const r = await runOnce({ digestAt: "00:00" });
  expect(r.code).toBe(0);
  const written = readdirSync(process.env.FLEET_DIGEST_DIR);
  expect(written).toEqual([expect.stringMatching(/^digest-\d{4}-\d{2}-\d{2}\.md$/)]);
  expect(r.out).toContain(`  digest    ${join(process.env.FLEET_DIGEST_DIR, written[0]!)}`);
  expect((await runOnce({ digestAt: "00:00" })).out.some(l => l.includes("digest "))).toBe(false);
});

test("open review findings keep the reviewed checkout; the repair run gets the findings themselves, and the whole change is reviewed again", async () => {
  const finding = { severity: "high", file: "apps/web/cart.ts", line: 2, summary: "applyCoupon(1) returns undefined for an empty cart, so the total is NaN" };
  const { gates, reviews, patches } = gatesWith([{ verdict: "fail", findings: [finding] }, { verdict: "pass", findings: [] }]);
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  const reviewed = worker.started[0]!;
  const failed = await livePass(repo, ledger, d);
  expect(failed.rows).toEqual([{ key: KEY, what: "failed: the quality gates did not pass: 1 review finding not answered (R1); it is placed again, in the kept checkout, to repair the review's findings" }]);
  expect(failed.placed).toEqual([KEY]);
  const reviewedHead = (await git(["-C", reviewed.cwd, "rev-parse", "HEAD"])).trim();
  expect((await git(["-C", reviewed.cwd, "rev-parse", "HEAD^"])).trim()).toBe(hub.originMain);

  const repair = worker.started[1]!;
  expect(repair.cwd).toBe(reviewed.cwd);
  expect(repair.placement).toMatchObject({ base: reviewedHead, start: hub.originMain, baseBranch: "main" });
  expect(repair.brief).toContain(`## Review findings to repair\n\nThis checkout holds ${reviewed.slug}'s change, committed as ${reviewedHead.slice(0, 12)}`);
  expect(repair.brief).toContain(`- R1 (high, apps/web/cart.ts:2): ${finding.summary}`);

  await worker.finish({ patch: REPAIR });
  const published = await livePass(repo, ledger, d);
  expect(published.rows).toEqual([{ key: KEY, what: `opened ${PR_URL}` }]);
  // The second review read the whole change from main: the reviewed fix and its repair.
  expect(reviews).toHaveLength(2);
  expect(patches[1]).toContain("-  return applyCoupon(0);");
  expect(patches[1]).toContain("+  return applyCoupon(1) ?? 0;");
  const head = (await git(["-C", repair.cwd, "rev-parse", "HEAD"])).trim();
  expect((await git(["-C", repair.cwd, "rev-parse", "HEAD^"])).trim()).toBe(reviewedHead);
  expect(hub.pushed.get(branchOf(head))).toBe(head);
  expect(creates()[0]!.find(a => a.startsWith(attribute("Refs #42")))).toContain(`from main at ${hub.originMain.slice(0, 12)}.`);
});

test("real reverse leaves the test and pinned checkout intact, refuses an empty or dirty reverse", async () => {
  const file = "cart.test.ts", source = "apps/web/cart.ts", sha = hub.mergeSha;
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "bun" } },
    close: { proofClass: "logic", need: "fail-before", fix: sha, workers: ["shop-staging"], paths: [file, source], locations: {} } };
  const cwd = join(dir, "box", "work");
  await git(["worktree", "add", "--detach", cwd, sha], repo.clone);
  const run = (command: string) => Bun.spawnSync(["bash", "-c", command], { cwd });
  const setup = reverseSetup(sha, sha, [file, source]);
  expect(setup).not.toContain(file);
  expect(() => reverseSetup(sha, sha, [file, "tests/inputs.json", "cart.snap"])).toThrow("non-test");
  expect(run(setup).exitCode).toBe(0);
  expect(readFileSync(join(cwd, "../before", file), "utf8")).toBe(readFileSync(join(cwd, file), "utf8"));
  expect(existsSync(join(cwd, "../before", source))).toBe(false);
  expect(await git(["status", "--porcelain"], cwd)).toBe("");
  const green = verifyCommand(file, plan), red = beforeCommand(file, plan);
  const events = [green, red].flatMap((command, i) => {
    const result = run(command);
    expect(result.exitCode).toBe(i);
    return bashEvents(command, (i ? "Exit code 1\n" : "") + result.stdout + result.stderr, !!i);
  });
  const path = join(dir, "reverse-events");
  writeFileSync(path, events.map(e => JSON.stringify(e)).join("\n"));
  expect(verification(path, [file], plan, { verdict: "success" }).status).toBe("pass");
  const conflict = join(dir, "conflict", "work");
  await git(["worktree", "add", "--detach", conflict, sha], repo.clone);
  const sabotaged = setup.replace("git -C ../before apply", `echo conflicting > ../before/${source} && git -C ../before apply`);
  expect(Bun.spawnSync(["bash", "-c", sabotaged], { cwd: conflict }).exitCode).not.toBe(0);
  expect(existsSync(join(conflict, "../reverse-ok"))).toBe(false);
});

for (const fault of ["green twice", "no reverse", "setup failed", "other file", "unrelated exit"]) {
  test(`${fault} cannot authorize a test close`, async () => {
    const run = await placeVerification();
    const plan = ledger.peek()[0]!.triage.evidence!.verifyPlan!;
    const red = beforeCommand(spec, plan);
    const report = playwrightReport(["checkout.spec.ts"]);
    const failure = failedPlaywrightReport(fault === "other file" ? "wrong.spec.ts" : "checkout.spec.ts");
    const events = [...bashEvents(check, report), ...fault === "no reverse" ? [] :
      bashEvents(red, fault === "setup failed" ? "Exit code 1\npatch does not apply" : fault === "green twice" ? report :
        (fault === "unrelated exit" ? "Exit code 127\n" : "Exit code 1\n") + failure, fault !== "green twice")];
    writeFileSync(join(worker.dir(run.slug), "opus-events.jsonl"), events.map(e => JSON.stringify(e)).join("\n"));
    await worker.finish({ patch: "" });
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    expect(ledger.peek()[0]).toMatchObject({ state: "blocked", note: { reason: expect.stringContaining("no test proof") } });
    expect(asks().length + hub.closed + hub.comments.length).toBe(0);
  });
}

const walk = { url: "https://shop-staging.google.com/orders", status: 200, rendered: "Order print preview",
  cfRay: "123abc-XXX", nonGetWrites: 0, passed: true };

function printIssue() {
  hub.issues = [{ ...ISSUE, title: "Printing an order", body: "Stored PDF must load" }];
  hub.mergedFiles = [{ path: "apps/web/print.ts" }];
  hub.merged = [{ ...mergedFix, body: "Refs #42" }];
}

test("no test needed for a supervised walk, deployment precedes the slot, replay precedes the ask", async () => {
  printIssue();
  hub.deployStatus = "failure";
  const pass = async () => expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  await pass();
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
  expect(walkQueue(ledger.peek())).toEqual([]);
  await expect(claimWalk(ledger, KEY, hub.runner)).rejects.toThrow("No deployed walk");
  hub.deployStatus = "success";
  await pass();
  expect(walkQueue(ledger.peek())).toMatchObject([{ key: KEY, lane: "mac", browser: "Interceptor", readOnly: true, merge: hub.mergeSha }]);
  expect(worker.started).toHaveLength(0);
  expect(asks()).toEqual([]);
  await expect(ledger.recordWalk(KEY, ledger.peek()[0]!.deploy!.id, "made-up", walk)).rejects.toThrow("Chrome slot");
  const slot = await claimWalk(ledger, KEY, hub.runner);
  await expect(claimWalk(ledger, KEY, hub.runner)).rejects.toThrow("Chrome held");
  await expect(finishWalk(ledger, KEY, "wrong", walk)).rejects.toThrow("active Chrome");
  await expect(finishWalk(ledger, KEY, slot.id, { ...walk, rendered: "" })).rejects.toThrow("evidence");
  expect(readSlots()).toEqual([]);
  await pass();
  expect(asks()).toEqual([]);
  const granted = await claimWalk(ledger, KEY, hub.runner);
  await finishWalk(ledger, KEY, granted.id, { ...walk, screenshot: "private/evidence.png" });
  await expect(finishWalk(ledger, KEY, granted.id, walk)).rejects.toThrow("active Chrome");
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  await pass();
  await pass();
  expect(walkQueue(ledger.peek())).toEqual([]);
  expect(hub.comments).toHaveLength(1);
  expect(asks()).toHaveLength(1);
  expect(attribute(asks()[0].proof)).toBe(hub.comments[0]!.body);
  for (const value of [walk.url, walk.rendered, walk.cfRay, "private/evidence.png"]) expect(hub.comments[0]!.body).not.toContain(value);
  for (const value of [hub.deployName, hub.mergeSha, "200", "Non-GET", "0 writes"]) {
    expect(hub.comments[0]!.body).toContain(value);
  }
  expect(hub.closed).toBe(0);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  await pass();
  expect(hub.closed).toBe(1);
});

test("no localhost, missing evidence, writes, or failed walk; screenshot can replace cf-ray", () => {
  for (const change of [{ url: "https://localhost/" }, { url: "https://127.0.0.1" }, { url: "" }, { status: 403 },
    { rendered: " " }, { cfRay: "" }, { nonGetWrites: undefined }, { nonGetWrites: 1 }, { passed: false }]) {
    expect(validWalk({ ...walk, ...change } as typeof walk)).toBe(false);
  }
  expect(validWalk({ ...walk, cfRay: undefined, screenshot: "proof/page.png" })).toBe(true);
});

for (const fault of ["wrong SHA", "wrong worker", "failed", "no worker", "missing merge", "not ancestor"]) {
  test(`${fault} holds a walk through timeout and restart`, async () => {
    printIssue();
    if (fault === "wrong SHA") hub.deploySha = "a".repeat(40);
    if (fault === "wrong worker") hub.deployName += "-other";
    if (fault === "failed") hub.deployStatus = "failure";
    if (fault === "missing merge") hub.mergeSha = "";
    if (fault === "not ancestor") hub.mergeSha = "b".repeat(40);
    const runner: Runner = (file, args, cwd) => fault === "no worker" && args.includes("ls-tree")
      ? Promise.resolve("apps/web/cart.ts\0") : hub.runner(file, args, cwd);
    for (let i = 0; i < 3; i++) {
      expect((await livePass(repo, ledger, deps({ runner }))).errors).toEqual([]);
      now += repo.proof!.deploy!.timeoutMs;
      ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    }
    expect(ledger.peek()[0]).toMatchObject({ state: "held", note: { reason: expect.stringContaining("Deploy held") } });
    expect(walkQueue(ledger.peek())).toEqual([]);
    expect(asks().length + worker.started.length).toBe(0);
    expect(hub.comments.length).toBe(fault === "no worker" || fault === "missing merge" || fault === "not ancestor" ? 1 : 0);
  });
}

test("a red/green test still waits for its deploy, including direct act and a stale approval", async () => {
  const run = await placeVerification();
  const op = { action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: run.slug } as const;
  hub.deployStatus = "failure";
  await finishVerification();
  await livePass(repo, ledger, deps());
  expect((await act(op, hub.runner)).allow).toBe(false);
  expect(asks().length + hub.comments.length).toBe(0);
  hub.deployStatus = "success";
  await livePass(repo, ledger, deps());
  expect(asks()).toHaveLength(1);
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  hub.deployStatus = "failure";
  expect(await act(op, hub.runner)).toMatchObject({ allow: false, reason: "quality" });
  expect(hub.closed).toBe(0);
});

test("a successful main build cannot stand in for the linked merge on an older SHA", async () => {
  printIssue();
  const main = "d".repeat(40);
  const runner: Runner = async (file, args, cwd) => {
    if (file === "git" && args.includes("rev-parse") && args.at(-1) === "origin/main") return main;
    if (file === "git" && args.includes("merge-base")) {
      expect(args.slice(-2)).toEqual([hub.mergeSha, main]);
      return "";
    }
    if (file === "git" && args.includes("ls-tree") && args.at(-1) === main) return "apps/web/print.ts\0";
    if (file === "gh" && args.includes(`repos/${SLUG}/git/ref/heads/main`)) return main;
    return hub.runner(file, args, cwd);
  };
  hub.deploySha = main;
  await livePass(repo, ledger, deps({ runner }));
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
  hub.deploySha = hub.mergeSha;
  await livePass(repo, ledger, deps({ runner }));
  expect(walkQueue(ledger.peek())).toMatchObject([{ merge: hub.mergeSha }]);
  expect(ledger.peek()[0]!.triage.evidence!.verifyPlan!.sha).toBe(main);
});

test("absent policy holds an otherwise verifiable PR across restarts, even with auto close enabled", async () => {
  delete repo.proof;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { close: "auto" } } }));
  hub.merged = [mergedFix];
  for (let i = 0; i < 2; i++) {
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  }
  expect(ledger.peek()[0]).toMatchObject({ state: "held", note: { reason: expect.stringContaining("Close manually") } });
  expect(worker.started.length + asks().length + hub.comments.length + hub.closed).toBe(0);
});

test("policy removal invalidates a verified ask before direct act can close", async () => {
  const run = await placeVerification();
  await finishVerification();
  await livePass(repo, ledger, deps());
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  delete repo.proof;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  expect(await act({ action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: run.slug }, hub.runner))
    .toMatchObject({ allow: false, reason: "quality" });
  expect(hub.closed).toBe(0);
});

test("PR and judge requests cannot waive required proof, and the walk uses the configured lane and exact constant check", async () => {
  repo.proof!.hostedLane = "observatory";
  repo.proof!.deploy = { production: "default-branch", check: "Release ready", timeoutMs: 300 };
  hub.deployName = "Release ready";
  hub.merged = [{ ...mergedFix, title: "logic, fail-before only" }];
  hub.mergedFiles = [{ path: "apps/web/print.ts" }];
  const judge = () => ({ verdict: "verify" as const, reason: "logic only", files: [spec], doneCheck: "use fail-before" });
  expect((await livePass(repo, ledger, deps({ judge }))).errors).toEqual([]);
  expect(walkQueue(ledger.peek())).toMatchObject([{ lane: "observatory", checks: ["Release ready"] }]);
  expect(worker.started).toHaveLength(0);
});

test("PR text naming UI behavior triggers configured hosted proof", async () => {
  hub.merged = [{ ...mergedFix, title: "Printing, hosted-walk" }];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([]);
  expect(ledger.peek()[0]!.triage.evidence!.verifyPlan!.close).toMatchObject({ proofClass: "interactive", need: "hosted-walk" });
});

for (const missing of ["hostedLane", "deploy"] as const) {
  test(`hosted proof without ${missing} stays held`, async () => {
    printIssue();
    delete repo.proof![missing];
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    expect(ledger.peek()[0]!.state).toBe("held");
    expect(walkQueue(ledger.peek()).length + worker.started.length + asks().length).toBe(0);
  });
}

test("partial checks survive PR handoff, replay and a successful fail-before result", async () => {
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  await livePass(repo, ledger, deps());
  await worker.finish({ result: { checks_status: "partial", checks: [{ ...fleetCheck("test", "pass"), partial: true }] } });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(ledger.peek()[0]!.attempts[0]).toMatchObject({ prUrl: PR_URL, partialChecks: true });
  hub.prs.get(PR_URL)!.state = "MERGED";
  hub.merged = [mergedFix];
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  expect((await livePass(repo, ledger, deps())).placed).toEqual([KEY]);
  await finishVerification();
  const pass = await livePass(repo, ledger, deps());
  expect(pass.errors).toEqual([]);
  expect(pass.rows.some(r => r.what.includes("Partial verification"))).toBe(true);
  expect(ledger.peek()[0]!.state).toBe("verified");
  const runId = worker.started.at(-1)!.slug;
  expect(await act({ action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId }, hub.runner))
    .toMatchObject({ allow: false, reason: "quality" });
  expect(asks().length + hub.comments.length + hub.closed).toBe(0);
});

test("a class can require local Playwright, and a missing tracked start command cannot fall back to plain tests", async () => {
  repo.proof!.classes.logic = "local-app";
  repo.proof!.localApp = { paths: ["apps/web/**"], command: ["tools/serve.sh", "--"] };
  hub.merged = [mergedFix];
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  expect(ledger.peek()[0]).toMatchObject({ state: "held", note: { reason: expect.stringContaining("tracked start command") } });
  expect(worker.started.length + asks().length).toBe(0);
});

for (const missing of ["deploy", "production"]) {
  test(`no ${missing} setting leaves test proof manual without polling or asking`, async () => {
    if (missing === "deploy") delete repo.proof!.deploy;
    else delete repo.proof!.deploy!.production;
    hub.merged = [mergedFix];
    for (let i = 0; i < 5; i++) await livePass(repo, ledger, deps());
    expect(ledger.peek()[0]).toMatchObject({ state: "held", note: { reason: expect.stringMatching(/production.*manual/i) } });
    expect(asks().length + hub.comments.length + worker.started.length).toBe(0);
    expect(hub.gh.some(args => args.some(arg => arg.includes("/check-runs")))).toBe(false);
  });
}

test("mock, setup, config, helper and fixture changes stay at main", async () => {
  const support = [
    "src/__mocks__/d1.ts", "src/mocks/db.ts", "setupTests.ts", "vitest.setup.ts", "jest.setup.js", "global-setup.ts",
    "vitest.config.mts", "jest.config.cjs", "playwright.config.ts", "test-utils/cart.ts", "testing/helper.ts",
    "fixtures/tax.json", "test-helpers/index.ts", "src/testHelpers.ts", "src/qty.fixture.ts", "__fixtures__/input.txt",
    "qty.test.ts", "__snapshots__/qty.snap",
  ];
  expect(() => reverseSetup(hub.originMain, hub.mergeSha, support)).toThrow("non-test");
  const command = reverseSetup(hub.originMain, hub.mergeSha, [...support, "src/logic/qty.ts"]);
  expect(command).toContain("'src/logic/qty.ts'");
  for (const path of support) expect(command).not.toContain(path);
  hub.merged = [mergedFix];
  hub.mergedFiles = support.map(path => ({ path }));
  await livePass(repo, ledger, deps());
  expect(ledger.peek()[0]!.triage.reason).toContain("No walk needed");
  expect(worker.started).toHaveLength(0);
});

test("Bun and Playwright runtime failures cannot pass as assertions", () => {
  for (const runner of ["bun", "playwright"] as const) {
    const plan: VerifyPlan = { sha: hub.originMain, targets: { [spec]: { runner, dir: "apps/web" } },
      close: { proofClass: "logic", need: "fail-before", fix: hub.mergeSha, workers: ["shop-staging"], paths: ["logic/cart.ts"], locations: {} } };
    const green = runner === "bun" ? "1 pass" : playwrightReport(["checkout.spec.ts"]);
    const red = runner === "bun" ? "error: failed to load qty\n(fail) qty\n0 pass\n1 fail\n1 expect() calls" :
      failedPlaywrightReport("checkout.spec.ts").replace("Error: expect(page).toHaveTitle(expected) failed", "Cannot find module qty");
    const events = [...bashEvents(verifyCommand(spec, plan), green), ...bashEvents(beforeCommand(spec, plan), "Exit code 1\n" + red, true)];
    const path = join(dir, "events.jsonl");
    writeFileSync(path, events.map(e => JSON.stringify(e)).join("\n"));
    expect(verification(path, [spec], plan, { verdict: "success" }).status).toBe("fail");
  }
});

test("unrelated main movement preserves the walk at ask and approval, path edits and lost ancestry block", async () => {
  printIssue();
  hub.mergedFiles.push(...["apps/web/qty.test.ts", "src/__mocks__/api.ts", "bun.lock", "package-lock.json", "pnpm-lock.yaml",
    "apps/web/package.json", "tsconfig.base.json", "eslint.config.js", "docs/notes.md"].map(path => ({ path })));
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: { repos: [repo], digestAt: "09:00", pollIntervalSec: 60 } }));
  await livePass(repo, ledger, deps());
  const slot = await claimWalk(ledger, KEY, hub.runner);
  await finishWalk(ledger, KEY, slot.id, walk);
  let touched = false, ancestor = true;
  const history: string[][] = [];
  const runner: Runner = async (file, args, cwd) => {
    if (file === "git" && args.includes("merge-base")) {
      expect(args.slice(-2)).toEqual([hub.mergeSha, hub.originMain]);
      if (!ancestor) throw Object.assign(new Error("not an ancestor"), { code: 1 });
      return "";
    }
    if (file === "git" && args.includes("log")) {
      history.push(args);
      expect(args).toContain("--literal-pathspecs");
      expect(args.slice(-3)).toEqual([hub.mergeSha + ".." + hub.originMain, "--", "apps/web/print.ts"]);
      return touched ? "f".repeat(40) : "";
    }
    return hub.runner(file, args, cwd);
  };
  hub.originMain = "a".repeat(40);
  expect((await livePass(repo, ledger, deps({ runner }))).errors).toEqual([]);
  expect(asks()).toHaveLength(1);
  expect(ledger.peek()[0]!.walk?.slotId).toBe(slot.id);
  const op = { action: "close", issueUrl: `https://github.com/${SLUG}/issues/42`, runId: slot.id } as const;
  withDecisionSession(() => decide(process.env.FLEET_POLICY_ASKS!, asks()[0].id, true));
  hub.originMain = "b".repeat(40);
  ancestor = false;
  expect(await act(op, runner)).toMatchObject({ allow: false, reverify: true });
  ancestor = true;
  touched = true;
  expect(await act(op, runner)).toMatchObject({ allow: false, reverify: true });
  touched = false;
  hub.deployStatus = "failure";
  expect(await act(op, runner)).toMatchObject({ allow: false, reason: "quality" });
  hub.deployStatus = "success";
  expect(hub.closed).toBe(0);
  const reads = history.length;
  expect((await livePass(repo, ledger, deps({ runner }))).errors).toEqual([]);
  expect(history.length).toBe(reads + 2);
  expect(hub.closed).toBe(1);
  expect(hub.comments).toHaveLength(1);
  expect(ledger.peek()[0]!.walk?.slotId).toBe(slot.id);
});

for (const kind of ["walk", "test", "triage"]) {
  test(`${kind} deploy hold recovers on the next pass without losing proof`, async () => {
    const fix = hub.mergeSha;
    if (kind === "test") {
      await placeVerification();
      await finishVerification();
    } else printIssue();
    if (kind === "triage") hub.mergeSha = "";
    hub.deployStatus = "failure";
    const pass = async () => expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    await pass();
    if (kind !== "triage") { now += repo.proof!.deploy!.timeoutMs; await pass(); }
    expect(ledger.peek()[0]!.state).toBe("held");
    ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    hub.mergeSha = fix;
    hub.deployStatus = "success";
    await pass();
    expect(ledger.peek()[0]!.state).toBe(kind === "test" ? "verified" : "walk-queued");
    expect(asks()).toHaveLength(kind === "test" ? 1 : 0);
    expect(worker.started).toHaveLength(kind === "test" ? 1 : 0);
  });
}

test("repeated deploy outages park one question across restarts", async () => {
  printIssue();
  let reads = 0;
  const runner: Runner = async (file, args, cwd) => {
    if (args.some(a => a.includes("/check-runs?"))) { reads++; throw new Error("unavailable"); }
    return hub.runner(file, args, cwd);
  };
  for (let i = 0; i < 8; i++) {
    ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    expect((await livePass(repo, ledger, deps({ runner }))).errors).toEqual([]);
    now += repo.proof!.deploy!.timeoutMs;
  }
  expect(reads).toBe(4);
  expect(waitingOnPrincipal(ledger.peek())).toHaveLength(1);
  expect(hub.comments).toHaveLength(1);
  expect(hub.comments[0]!.body).toContain("Needs-user");
  expect(asks()).toEqual([]);
  const [question] = waitingOnPrincipal(ledger.peek());
  const reply = "Check the original build again.";
  hub.comments.push({ author: { login: PRINCIPAL }, body: reply, url: `https://github.com/${SLUG}/issues/42#issuecomment-2` });
  expect((await answerPark(question!.id, reply, ledger, deps())).ok).toBe(true);
  await livePass(repo, ledger, deps());
  expect(ledger.peek()[0]!.state).toBe("walk-queued");
});

for (const stage of ["triage", "test"]) {
  test(`answering a ${stage} deploy question resumes the original verification`, async () => {
    const fix = hub.mergeSha;
    if (stage === "triage") {
      printIssue();
      hub.mergeSha = "";
    } else {
      await placeVerification();
      await finishVerification();
      hub.deployStatus = "failure";
    }
    for (let i = 0; i < 5; i++) {
      await livePass(repo, ledger, deps());
      now += repo.proof!.deploy!.timeoutMs;
    }
    expect(hub.comments).toHaveLength(1);
    const [question] = waitingOnPrincipal(ledger.peek());
    const reply = "Try again now.";
    hub.comments.push({ author: { login: PRINCIPAL }, body: reply, url: `https://github.com/${SLUG}/issues/42#issuecomment-2` });
    expect((await answerPark(question!.id, reply, ledger, deps())).ok).toBe(true);
    ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    hub.mergeSha = fix;
    hub.deployStatus = "success";
    expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
    expect(ledger.peek()[0]!.state).toBe(stage === "test" ? "verified" : "walk-queued");
    expect(worker.started).toHaveLength(stage === "test" ? 1 : 0);
  });
}

test("a replacement build between the merge and main requires both ancestry links", async () => {
  printIssue();
  hub.deployStatus = "failure";
  const main = "d".repeat(40), built = "e".repeat(40);
  let ancestor = false;
  const ancestry: string[][] = [];
  const runner: Runner = async (file, args, cwd) => {
    if (file === "git" && args.includes("rev-parse") && args.at(-1) === "origin/main") return main;
    if (file === "git" && args.includes("ls-tree") && args.at(-1) === main) return "apps/web/print.ts\0";
    if (file === "git" && args.includes("log")) return "";
    if (file === "git" && args.includes("rev-list")) return main + "\n" + built;
    if (file === "git" && args.includes("merge-base")) {
      ancestry.push(args.slice(-2));
      if (args.at(-1) === built && !ancestor) throw Object.assign(new Error("diverged"), { code: 1 });
      return "";
    }
    if (file === "gh" && args.includes(`repos/${SLUG}/git/ref/heads/main`)) return main;
    if (args.some(a => a.includes("/commits/" + main + "/check-runs"))) return '[{"total_count":0,"check_runs":[]}]';
    if (args.some(a => a.includes("/commits/" + built + "/check-runs"))) {
      return JSON.stringify([{ total_count: 1, check_runs: [{ name: hub.deployName, head_sha: built,
        status: "completed", conclusion: "success", output: { summary: "Deployed to production" } }] }]);
    }
    return hub.runner(file, args, cwd);
  };
  await livePass(repo, ledger, deps({ runner }));
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
  ancestor = true;
  await livePass(repo, ledger, deps({ runner }));
  expect(ancestry).toContainEqual([hub.mergeSha, built]);
  expect(ancestry).toContainEqual([built, main]);
  expect(ledger.peek()[0]!.deploy).toMatchObject({ fix: hub.mergeSha, builds: [built] });
  const slot = await claimWalk(ledger, KEY, runner);
  await finishWalk(ledger, KEY, slot.id);
});

test("default branch check uses the configured name and accepts reruns without production prose", async () => {
  printIssue();
  hub.deployOutput = "Preview available";
  hub.deployBranch = "gh-readonly-queue/main/pr-501";
  await livePass(repo, ledger, deps());
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
  const runner: Runner = async (file, args, cwd) => {
    const raw = await hub.runner(file, args, cwd);
    if (!args.some(a => a.includes("/check-runs?"))) return raw;
    const [page] = JSON.parse(raw);
    const rerun = { ...page.check_runs[0], check_suite: { id: 100 } };
    page.check_runs.push({ ...rerun, conclusion: "failure" }, rerun, rerun);
    page.total_count = page.check_runs.length;
    return JSON.stringify([page]);
  };
  await livePass(repo, ledger, deps({ runner }));
  expect(ledger.peek()[0]!.state).toBe("walk-queued");
});

test("only enumerated staging writes survive claim, recording, replay and close", async () => {
  printIssue();
  const policy = { stagingHosts: ["shop-staging.google.com", "sync.google.com"], forbidden: ["/api/live", "sync.google.com"] };
  repo.proof!.walkWrites = policy;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  await livePass(repo, ledger, deps());
  expect(walkQueue(ledger.peek())).toMatchObject([{ readOnly: false, walkWrites: policy }]);
  const allowed = "https://shop-staging.google.com/api/items";
  const record = { ...walk, nonGetWrites: 1, writeUrls: [allowed] };
  expect(validWalk(record)).toBe(false);
  for (const url of ["https://sync.google.com/save", "https://other.google.com/save", "https://shop-staging.google.com.evil.org/api",
    "https://shop-staging.google.com/api/live/order", "https://shop-staging.google.com/items/../api/LIVE",
    "https://shop-staging.google.com/api/%6cive", "http://shop-staging.google.com/items", "/unknown"]) {
    expect(validWalk({ ...record, nonGetWrites: 2, writeUrls: [allowed, url] }, policy)).toBe(false);
  }
  for (const change of [{ writeUrls: undefined }, { nonGetWrites: 0 }, { nonGetWrites: 2 }, { nonGetWrites: -1 }])
    expect(validWalk({ ...record, ...change }, policy)).toBe(false);
  const slot = await claimWalk(ledger, KEY, hub.runner);
  for (const rule of [...policy.forbidden, ...policy.stagingHosts]) expect(slot.instructions).toContain(rule);
  await finishWalk(ledger, KEY, slot.id, record);
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  expect(ledger.peek()[0]).toMatchObject({ state: "verified", walk: { record } });
  await livePass(repo, ledger, deps());
  expect(asks()[0].proof).toContain("1 write.");
  expect(asks()[0].proof).not.toContain("Read-only");
});

test("removing a write grant during a walk invalidates recording", async () => {
  printIssue();
  repo.proof!.walkWrites = { stagingHosts: ["stage.google.com"], forbidden: [] };
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  await livePass(repo, ledger, deps());
  const slot = await claimWalk(ledger, KEY, hub.runner);
  delete repo.proof!.walkWrites;
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  await expect(finishWalk(ledger, KEY, slot.id, { ...walk, nonGetWrites: 1, writeUrls: ["https://stage.google.com/item"] })).rejects.toThrow("settings");
  expect(readSlots()).toEqual([]);
  expect(ledger.peek()[0]!.state).toBe("escalated");
});

test("failed walk retains observations across restart, blocks and never asks to close", async () => {
  printIssue();
  await livePass(repo, ledger, deps());
  const slot = await claimWalk(ledger, KEY, hub.runner);
  const record = { ...walk, passed: false, status: 500, rendered: "Print preview still blank" };
  await finishWalk(ledger, KEY, slot.id, record);
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  await livePass(repo, ledger, deps());
  expect(ledger.peek()[0]).toMatchObject({ state: "blocked", walk: { slotId: slot.id, record },
    note: { reason: expect.stringContaining("Bug still present") } });
  for (const value of [record.rendered, record.url]) expect(digest(ledger.peek(), now)).not.toContain(value);
  expect(readSlots()).toEqual([]);
  expect(walkQueue(ledger.peek())).toEqual([]);
  expect(asks().length + hub.closed + worker.started.length).toBe(0);
});

for (const destination of ["https://sync.google.com/save", "https://stage.google.com/api/live/submit", "read-only"]) {
  test(`owner escalation survives refusal and restart for ${destination}`, async () => {
    printIssue();
    if (destination !== "read-only") repo.proof!.walkWrites = {
      stagingHosts: ["stage.google.com", "sync.google.com"], forbidden: ["/api/live", "sync.google.com"],
    };
    writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
    await livePass(repo, ledger, deps());
    const slot = await claimWalk(ledger, KEY, hub.runner);
    const writeUrls = destination === "read-only" ? undefined : ["https://stage.google.com/test", destination];
    await expect(finishWalk(ledger, KEY, slot.id, { ...walk, nonGetWrites: writeUrls?.length ?? 1, writeUrls })).rejects.toThrow("restrictions");
    ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
    await livePass(repo, ledger, deps());
    const [unit] = ledger.peek();
    expect(unit!.state).toBe("escalated");
    expect(unit!.note!.reason).toMatch(/write.*owner/i);
    expect(digest([unit!], now)).toContain(`${KEY} ${unit!.note!.reason}`);
    expect(unit!.walk).toBeUndefined();
    expect(JSON.stringify(unit)).not.toContain(walk.rendered);
    expect(readSlots().length + walkQueue(ledger.peek()).length + asks().length + hub.closed).toBe(0);
  });
}

for (const reply of ["retry", "Keep it manual"]) {
  test(`deploy answer '${reply}' survives a changed note and never asks twice`, async () => {
    printIssue();
    hub.deployStatus = "failure";
    const pass = async () => {
      ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
      expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
      now += repo.proof!.deploy!.timeoutMs;
    };
    for (let i = 0; i < 5; i++) await pass();
    const [question] = waitingOnPrincipal(ledger.peek());
    await ledger.reconcile(KEY, "held", { reason: "Deploy held: different failure" });
    hub.comments.push({ author: { login: PRINCIPAL }, body: reply, url: `https://github.com/${SLUG}/issues/42#issuecomment-2` });
    expect((await answerPark(question!.id, reply, ledger, deps())).ok).toBe(true);
    hub.gh = [];
    for (let i = 0; i < 7; i++) await pass();
    const reads = hub.gh.filter(args => args.some(a => a.includes("/check-runs?")));
    expect(reads.length).toBe(reply === "retry" ? 3 : 0);
    expect(waitingOnPrincipal(ledger.peek())).toEqual([]);
    expect(hub.comments.filter(c => c.body.includes("Needs-user"))).toHaveLength(1);
    expect(ledger.peek()[0]!.state).toBe("escalated");
    expect(asks().length + hub.closed).toBe(0);
  });
}

test("a missing supervisor clone can confirm the full interval remotely, including restored paths", async () => {
  printIssue();
  await livePass(repo, ledger, deps());
  const fix = hub.mergeSha, later = "d".repeat(40);
  hub.originMain = "e".repeat(40);
  let edited = false, truncated = false;
  const runner: Runner = async (file, args, cwd) => {
    if (file === "git") throw Object.assign(new Error("no clone"), { code: 128 });
    if (args.some(a => a.endsWith("/compare/" + fix + "..." + hub.originMain))) {
      return JSON.stringify({ status: "ahead", ahead_by: truncated ? 3 : 2, commits: [{ sha: later }, { sha: hub.originMain }] });
    }
    for (const sha of [later, hub.originMain]) if (args.some(a => a.endsWith("/commits/" + sha))) {
      return JSON.stringify({ sha, files: [{ filename: edited && sha === later ? "apps/web/print.ts" : "package.json" }] });
    }
    return hub.runner(file, args, cwd);
  };
  const slot = await claimWalk(ledger, KEY, runner);
  await finishWalk(ledger, KEY, slot.id);
  truncated = true;
  await expect(claimWalk(ledger, KEY, runner)).rejects.toThrow("Incomplete remote history");
  truncated = false;
  edited = true;
  await expect(claimWalk(ledger, KEY, runner)).rejects.toThrow("no longer covers");
});

test("branch membership comes from the repository, including non-main defaults", async () => {
  printIssue();
  hub.deployBranch = "release";
  let tip = "d".repeat(40);
  const runner: Runner = async (file, args, cwd) => {
    if (args.at(-1) === ".default_branch") return "release";
    if (args.includes(`repos/${SLUG}/git/ref/heads/release`)) return tip;
    if (args.includes("merge-base") && args.at(-1) === tip && tip !== hub.mergeSha)
      throw Object.assign(new Error("not on branch"), { code: 1 });
    return hub.runner(file, args, cwd);
  };
  await livePass(repo, ledger, deps({ runner }));
  expect(ledger.peek()[0]!.state).toBe("awaiting-deploy");
  tip = hub.mergeSha;
  await livePass(repo, ledger, deps({ runner }));
  expect(ledger.peek()[0]!.state).toBe("walk-queued");
});

test("a zero count and missing observation cannot hide a forbidden destination", async () => {
  printIssue();
  repo.proof!.walkWrites = { stagingHosts: ["stage.google.com"], forbidden: ["/sync"] };
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ orchestrate: orchestration() }));
  await livePass(repo, ledger, deps());
  const slot = await claimWalk(ledger, KEY, hub.runner);
  const url = "https://stage.google.com/sync/private";
  await expect(finishWalk(ledger, KEY, slot.id, { ...walk, writeUrls: [url], rendered: "" })).rejects.toThrow("restrictions");
  expect(ledger.peek()[0]!.state).toBe("escalated");
  expect(readFileSync(process.env.FLEET_LEDGER!, "utf8")).not.toContain(url);
  expect(readSlots()).toEqual([]);
});

test("a stored deploy question from before the upgrade keeps its identity", async () => {
  printIssue();
  hub.deployStatus = "failure";
  await livePass(repo, ledger, deps());
  for (let i = 0; i < 3; i++) await ledger.reconcile(KEY, "held", { reason: "Deploy held: missing" });
  const question = `Fleet could not confirm production deployment for ${KEY} via ${PR_URL}. Deploy held: missing. Which build or configuration should we check?`;
  const ref = questionId(question);
  await ledger.ask(KEY, ref, question);
  await ledger.reconcile(KEY, "held", { reason: "Deploy held: failed" });
  ledger = new Ledger(process.env.FLEET_LEDGER!, { now: () => now });
  await livePass(repo, ledger, deps());
  expect(waitingOnPrincipal(ledger.peek()).map(q => q.ref)).toEqual([ref]);
  hub.comments.push({ author: { login: PRINCIPAL }, body: `answer ${ref}: retry`, url: `https://github.com/${SLUG}/issues/42#issuecomment-2` });
  await livePass(repo, ledger, deps());
  expect(waitingOnPrincipal(ledger.peek())).toEqual([]);
  hub.deployStatus = "success";
  await livePass(repo, ledger, deps());
  expect(ledger.peek()[0]!.state).toBe("walk-queued");
});

test("a base move at open-pr keeps the checkout and re-gates its head against the refreshed base", async () => {
  const { gates, patches } = gatesWith();
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  const run = worker.started[0]!;
  await git(["commit", "--quiet", "--allow-empty", "-m", "another change"], repo.clone);
  hub.originMain = (await git(["rev-parse", "HEAD"], repo.clone)).trim();
  const wait = await livePass(repo, ledger, d);
  expect(wait.errors).toEqual([]);
  expect(wait.rows[0]?.what).toContain("next pass");
  expect((await ledger.get(KEY))!.attempts[0]!.outcome).toBeUndefined();
  expect(worker.started).toHaveLength(1);
  expect(hub.prs.size).toBe(0);
  const head = (await git(["rev-parse", "HEAD"], run.cwd)).trim();
  await git(["update-ref", "refs/remotes/origin/main", hub.originMain], repo.clone);
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toBe(`opened ${PR_URL}`);
  expect(patches).toHaveLength(2);
  expect(hub.prs.get(PR_URL)?.head).toBe(head);
  expect(worker.started).toHaveLength(1);
});

test("unavailable quality dependencies park the same checkout for retry without a build strike", async () => {
  const real = gatesWith();
  let available = false;
  const d = deps({ gates: async o => available ? real.gates(o) : {
    ok: false, retry: "not run, deps unavailable", problems: ["not run, deps unavailable"], findings: [],
  } });
  await livePass(repo, ledger, d);
  await worker.finish();
  const run = worker.started[0]!;
  for (let i = 0; i < 3; i++) {
    const pass = await livePass(repo, ledger, d);
    expect(pass.rows[0]?.what).toContain("not run, deps unavailable");
    expect(worker.started).toHaveLength(1);
    expect((await ledger.get(KEY))!.attempts[0]!.outcome).toBeUndefined();
    expect(hub.pushed.size).toBe(0);
  }
  const head = (await git(["rev-parse", "HEAD"], run.cwd)).trim();
  available = true;
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toBe(`opened ${PR_URL}`);
  expect(hub.pushed.get(branchOf(head))).toBe(head);
});

test("advisory findings go straight to the PR without a repair attempt", async () => {
  const { gates } = gatesWith({ verdict: "concerns", findings: [
    { severity: "low", summary: "Clarify the coupon label" },
    { severity: "medium", summary: "Explain the rounding rule" },
  ] });
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  const quote = "R2: Keep the coupon rounding rule in the accounting guide.";
  await ledger.ask(KEY, "rounding", "Where should the rounding rule be documented?");
  const answer = answerFor("rounding", quote, [{ kind: "transcript", role: "user", text: quote }]);
  if (!answer.ok) throw new Error(answer.reason);
  await ledger.resume(KEY, answer.ruling);
  await worker.finish();
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toBe(`opened ${PR_URL}`);
  expect(worker.started).toHaveLength(1);
  const create = creates()[0]!;
  const body = create[create.indexOf("--body") + 1]!;
  expect(body).toContain("| R1 | low |  | Clarify the coupon label | rebutted | advisory, not fixed: below the blocking severity |");
  expect(body).toContain(`| R2 | medium |  | Explain the rounding rule | rebutted | advisory, not fixed: ${quote} |`);
});

test("a repair can answer every finding with reasons and publish the reviewed commit unchanged", async () => {
  const findings = [{ severity: "high", summary: "No coupon in the cart" }, { severity: "high", summary: "Expired coupon still applied" }];
  const { gates, reviews } = gatesWith({ verdict: "fail", findings });
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  const repair = worker.started[1]!;
  for (const f of findings) expect(repair.brief).toContain(f.summary);
  expect(repair.brief).toContain("review_responses");
  await worker.finish({ patch: "", final: JSON.stringify({ review_responses: [
    { id: "R1", status: "rebutted", note: "The cart requires one coupon before checkout." },
    { id: "R2", status: "rebutted", note: "The caller validates expiry before computing the total." },
  ] }) });
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toBe(`opened ${PR_URL}`);
  expect(reviews).toHaveLength(1);
  expect(hub.pushed.get(branchOf(repair.placement.base))).toBe(repair.placement.base);
  expect(creates()[0]!.find(a => a.startsWith(attribute("Refs #42")))).toContain("The caller validates expiry");
});

test("a repair can fix one finding and explain another in the same review cycle", async () => {
  const findings = [{ severity: "high", summary: "Handle the missing coupon" }, { severity: "high", summary: "Reject an expired coupon" }];
  const { gates, reviews } = gatesWith([{ verdict: "fail", findings }, { verdict: "pass", findings: [] }]);
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  await worker.finish({ patch: REPAIR, final: JSON.stringify({ review_responses: [
    { id: "R1", status: "fixed", note: "The price defaults to zero when no coupon is present." },
    { id: "R2", status: "rebutted", note: "Checkout checks expiry before calling the cart." },
  ] }) });
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toBe(`opened ${PR_URL}`);
  expect(reviews).toHaveLength(2);
  const body = creates()[0]!.find(a => a.startsWith(attribute("Refs #42")))!;
  expect(body).toContain("The price defaults to zero");
  expect(body).toContain("Checkout checks expiry");
});

test("a rebuttal without a reason leaves that finding open", async () => {
  const { gates } = gatesWith({ verdict: "fail", findings: [{ severity: "high", summary: "Missing coupon" }, { severity: "high", summary: "Expired coupon" }] });
  const d = deps({ gates });
  await livePass(repo, ledger, d);
  await worker.finish();
  await livePass(repo, ledger, d);
  await worker.finish({ patch: "", final: JSON.stringify({ review_responses: [
    { id: "R1", status: "rebutted", note: "Checkout requires a coupon." },
    { id: "R2", status: "rebutted", note: "  " },
  ] }) });
  expect((await livePass(repo, ledger, d)).rows[0]?.what).toContain("1 review finding not answered (R2)");
  expect(hub.pushed.size).toBe(0);
});

test("post-PR reviews count once per separate reviewer, never the PR author (decided 2026-12-16)", async () => {
  const { postPrReviewers } = await import("../lib/live");
  const r = (login: string | null) => ({ author: login ? { login } : null });
  expect(postPrReviewers({ author: { login: "owner" }, reviews: { totalCount: 11, nodes: Array.from({ length: 11 }, () => r("copilot-pull-request-reviewer")) } })).toBe(1);
  expect(postPrReviewers({ author: { login: "owner" }, reviews: { totalCount: 3, nodes: [r("chatgpt-codex-connector"), r("Copilot-Pull-Request-Reviewer"), r("copilot-pull-request-reviewer")] } })).toBe(2);
  expect(postPrReviewers({ author: { login: "Owner" }, reviews: { totalCount: 2, nodes: [r("owner"), r(null)] } })).toBe(0);
  expect(postPrReviewers({ reviews: { totalCount: 2 } })).toBe(2);
});

test("a message the principal typed while a turn ran (queued_command attachment) counts; a non-human one doesn't", () => {
  const q = (prompt: string, kind = "human", commandMode = "prompt") =>
    ({ type: "attachment", attachment: { type: "queued_command", prompt, commandMode, origin: { kind } } });
  session([q("42 - yes approve the pins"), q("from a hook", "hook"), q("/goal x", "human", "slash"), q("<system-reminder>yes</system-reminder>")], "queued", "-q");
  expect(transcriptSources().map(s => s.text)).toEqual(["42 - yes approve the pins"]);
});

test("settings name a bot as login[bot] while GraphQL reviews carry the bare login: still the same reviewer", async () => {
  const { key } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 2, reviewers: ["chatgpt-codex-connector[bot]"], requestReview: { comment: "@codex review" }, deltaReview };
  writeFileSync(process.env.FLEET_POLICY!, JSON.stringify({ repos: { [SLUG]: { ...POLICY.repos[SLUG], "request-review": "auto" } } }));
  hub.reviewNodes = [submitted("chatgpt-codex-connector", hub.originMain)];
  const head = "c".repeat(40);
  hub.open[0]!.headRefOid = hub.prs.get(PR_URL)!.head = head;
  const pass = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
  expect(pass.rows).toContainEqual({ key, what: `requested review round 1 at ${head.slice(0, 12)}` });
});

test("a clean Codex review arrives as a receipt comment with a ten-digit sha and counts as the Codex reviewer", async () => {
  const { key } = await dependencyUpdate();
  const head = "d".repeat(40);
  repo.mergeGate = { exactHead: true, minReviews: 2, reviewers: ["chatgpt-codex-connector[bot]", "copilot-pull-request-reviewer[bot]"],
    verdicts: [{ name: "chatgpt-codex-connector", pattern: "Codex Review: Didn't find any major issues", minSha: 10 }] } as never;
  hub.open[0]!.headRefOid = hub.prs.get(PR_URL)!.head = head;
  hub.reviewNodes = [submitted("copilot-pull-request-reviewer", head)];
  hub.prComments.push({ body: `<!-- codex-review-receipt:v1 -->\n\nCodex Review: Didn't find any major issues. :+1:\n\n**Reviewed commit:** \`${head.slice(0, 10)}\`` } as never);
  const pass = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
  expect(pass.rows.some(r => r.key === key && /waiting for post-PR reviews/.test(r.what))).toBe(false);
});

test("a non-transient delta review failure stops after one placement", async () => {
  const { key } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 0, deltaReview };
  hub.reviewNodes = [submitted("alpha", hub.originMain), submitted("beta", hub.originMain)];
  expect((await livePass(repo, ledger, deps())).placed).toEqual([key]);
  await worker.finish({ patch: "", verdict: "failed", reason: "permission denied" });
  expect((await livePass(repo, ledger, deps())).errors).toEqual([]);
  const again = await livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
  expect(again.errors).toEqual([]);
  expect(again.rows[0]!.what).toContain("delta review already placed for this head: review did not succeed");
  expect(worker.started).toHaveLength(1);
});

test("a delta review that hit a rate limit is placed again on a later pass, at most three times per head", async () => {
  const { head } = await dependencyUpdate();
  repo.mergeGate = { exactHead: true, maxRounds: 0, deltaReview };
  hub.reviewNodes = [submitted("alpha", hub.originMain), submitted("beta", hub.originMain)];
  hub.open[0]!.headRefOid = hub.prs.get(PR_URL)!.head = head;
  const pass = () => livePass(repo, new Ledger(process.env.FLEET_LEDGER!), deps());
  await pass();
  for (let i = 0; i < 5; i++) {
    if (worker.started.length > i) await worker.finish({ patch: "", verdict: "failed", reason: "exceeded retry limit, last status: 429 Too Many Requests" });
    await pass();
    await pass();
  }
  expect(worker.started).toHaveLength(3);
});
