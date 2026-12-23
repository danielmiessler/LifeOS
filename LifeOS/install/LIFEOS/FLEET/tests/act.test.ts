import "./offline";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Operation, Runner } from "../lib/act";
import type { Ask, Mode } from "../lib/policy";
import { withDecisionSession } from "./policy-tty";

// Standalone snapshots lack the install path helpers. Both policy paths must come from the fixture.
if (!existsSync(join(import.meta.dir, "../../TOOLS/Paths.ts"))) {
  mock.module("../lib/roster", () => ({ lifeosDir: () => { throw new Error("Expected explicit policy paths"); } }));
}
const { act, policyCli, queueMembership } = await import("../lib/act");
const { decide } = await import("../lib/policy");
const { recordEvidence, withRunEvidence } = await import("../lib/pr-evidence");
const { Ledger } = await import("../lib/ledger");
const { fingerprint } = await import("../lib/refusal");
type QualityResult = import("../lib/quality").QualityResult;

const repo = "fleet/tools";
const url = `https://github.com/${repo}.git`;
const prUrl = `https://github.com/${repo}/pull/31`;
const branch = "fix/parser";
const head = "a".repeat(40);
const changed = "b".repeat(40);
const BASE = "c".repeat(40);
const body = "Thanks! $(echo hello)\n--repo elsewhere";
const { attribute, AGENT_MARK } = await import("../../TOOLS/AgentComment");
const posted = attribute(body);
const threadId = "PRRT_kwDO-2026";
const push = { action: "push", repo, worktree: ".", branch } as const;
const open = { action: "open-pr", repo, worktree: ".", branch: `fleet/parser-${head.slice(0, 12)}`, base: "main", title: "Handle EOF", body } as const;
const merge = { action: "merge", prUrl } as const;
const reply = { action: "answer-review", prUrl, threadId, body } as const;
const requestReview = { action: "request-review" as const, prUrl, expectedHead: head, reviewers: ["alpha", "copilot-pull-request-reviewer[bot]"] };
const comment = { action: "comment", issueUrl: `https://github.com/${repo}/issues/5`, body } as const;
const originalPolicy = process.env.FLEET_POLICY;
const originalAsks = process.env.FLEET_POLICY_ASKS;
const originalLedger = process.env.FLEET_LEDGER;
const originalQuality = process.env.FLEET_QUALITY_DIR;
const originalRepos = process.env.FLEET_REPOS;
const PR_BODY = "## Pre-PR quality gates\n\n### Cross-lineage review\n\nopus lane: **pass**\n\n### Tests that use a changed string, role or data marker\n\n| e2e/save.spec.ts | `save-btn` | `bun test ./e2e/save.spec.ts` | pass |\n";
const clear: QualityResult = {
  at: "2026-12-15T00:00:00.000Z", ok: true, patch_sha256: "p",
  review: { status: "reviewed", builder: "openai", reviewer: "anthropic", verdict: "pass", changedLines: 2, findings: [], counts_as_post_pr_review: false },
  simplify: [], fail_before: [{ file: "tests/a.test.ts", test: "adds", proved: true, failedBefore: true, passedAfter: true, exitBefore: 1, exitAfter: 0 }],
  timeouts: { raises: [], violations: [] }, markers: { changed: [], tests: [{ file: "e2e/save.spec.ts", markers: ["save-btn"], command: ["bun", "test", "./e2e/save.spec.ts"], status: "pass", exit: 0 }] },
  pr_body: PR_BODY,
};
/** The quality result `fleet quality --checkout` records for this repo, base and head. */
const cleared = (sha: string, base = "main", quality: Partial<QualityResult> = {}) => recordEvidence({ repo, base, base_sha: BASE, head: sha, files: ["src/parser.ts"], quality: { ...clear, ...quality } });
let dir: string;
let asks: string;
let policy: string;

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".act-test-"));
  process.env.FLEET_POLICY = policy = join(dir, "policy.json");
  process.env.FLEET_POLICY_ASKS = asks = join(dir, "asks.jsonl");
  process.env.FLEET_LEDGER = join(dir, "ledger.jsonl");
  process.env.FLEET_QUALITY_DIR = join(dir, "quality");
  process.env.FLEET_REPOS = join(dir, "repos.json");
  cleared(head);
});

afterEach(() => {
  if (originalPolicy === undefined) delete process.env.FLEET_POLICY;
  else process.env.FLEET_POLICY = originalPolicy;
  if (originalAsks === undefined) delete process.env.FLEET_POLICY_ASKS;
  else process.env.FLEET_POLICY_ASKS = originalAsks;
  if (originalLedger === undefined) delete process.env.FLEET_LEDGER;
  else process.env.FLEET_LEDGER = originalLedger;
  if (originalQuality === undefined) delete process.env.FLEET_QUALITY_DIR;
  else process.env.FLEET_QUALITY_DIR = originalQuality;
  if (originalRepos === undefined) delete process.env.FLEET_REPOS;
  else process.env.FLEET_REPOS = originalRepos;
  rmSync(dir, { recursive: true, force: true });
});

function configure(op: Operation, mode: Mode) {
  writeFileSync(policy, JSON.stringify({
    default: { push: "auto", merge: "auto", "open-pr": "auto", "answer-review": "auto" },
    repos: { [repo]: { [op.action]: mode } },
  }));
}

function fixture() {
  const calls: string[][] = [];
  const writes: string[][] = [];
  const state = {
    queuedPages: "5\n3\n",
    mergeableState: "clean",
    local: head, remoteTip: head, pushed: "", lsRemote: [] as (string | null)[], prHead: head, threadUrl: prUrl, baseTip: BASE,
    mergeResult: "true", fail: false, queue: "", bases: "main\n", baseProtected: "false", basePrs: "", landed: "", asyncMerge: [] as string[], queueEntry: "QUEUED", firstComment: "PRRC_1\tchatgpt-codex-connector", open: [] as { number: number; url: string; headRefName: string; headRefOid: string; files: { path: string }[] }[],
  };
  const runner: Runner = async (file, args, cwd) => {
    calls.push([file, ...args]);
    if (file === "git") {
      expect(cwd).toBe(".");
      if (args[0] === "remote") return url + "\n";
      if (args.join(" ") === "rev-parse HEAD") return state.local + "\n";
      if (args[0] === "ls-remote" && args[1] === "--get-url") {
        expect(args).toEqual(["ls-remote", "--get-url", url]);
        return url + "\n";
      }
      if (args[0] === "ls-remote") {
        expect(args).toEqual(["ls-remote", "--", url, expect.stringMatching(/^refs\/heads\//)]);
        const remote = state.lsRemote.length ? state.lsRemote.shift() : state.pushed;
        return remote ? `${remote}\t${args.at(-1)}\n` : "";
      }
      if (args[0] === "config") return "";
      expect(args.slice(0, 4)).toEqual(["-c", "push.recurseSubmodules=no", "push", "--no-recurse-submodules"]);
      if (!state.fail) state.pushed = args.at(-1)!.split(":")[0]!;
    } else if (args[0] === "api") {
      expect(args.slice(0, 3)).toEqual(["api", "--hostname", "github.com"]);
      if (args[3] === `repos/${repo}/rulesets`) return "[[]]";
      if (args.at(-1) === ".mergeable_state") return state.mergeableState;
      if (args.at(-1) === ".head.sha") return state.prHead;
      if (args[3] === `repos/${repo}/git/ref/heads/main` || args[3] === `repos/${repo}/git/ref/heads/release`) return state.baseTip;
      if (args.at(-1) === ".object.sha") return state.remoteTip;
      if (args.at(-1) === ".data.node.pullRequest.url") return state.threadUrl;
      if (args.at(-1) === ".base.ref, (.stack.base.ref // empty)") return state.bases;
      if (args.at(-1) === ".base.repo.default_branch") return "main\n";
      if (args[3] === `repos/${repo}/branches/${encodeURIComponent(state.bases.trim())}`) return state.baseProtected;
      if (args[3]!.startsWith(`repos/${repo}/pulls?state=all&head=`)) return state.basePrs;
      if (args[3]!.startsWith(`repos/${repo}/pulls?state=closed&base=`)) return state.landed;
      if (args[3]!.startsWith(`repos/${repo}/pulls/31/merge-async/`)) return state.asyncMerge.shift()!;
      if (args.at(-1) === ".data.repository.mergeQueue.id // empty") return state.queue;
      if (args.includes("--paginate") && args.at(-1)?.includes("isInMergeQueue")) return state.queuedPages;
      if (args.at(-1) === ".data.repository.pullRequest.mergeQueueEntry.state // empty") return state.queueEntry;
      if (args.at(-1) === ".data.node.comments.nodes[0] | [.id, .author.login] | @tsv") return state.firstComment;
    }
    if (file === "gh" && args[0] === "pr" && args[1] === "list") return JSON.stringify(state.open);
    writes.push([file, ...args]);
    if (state.fail) throw new Error("operation failed");
    if (args[3] === `repos/${repo}/issues`) return `https://github.com/${repo}/issues/75\n`;
    if (args.at(-1) === ".data.resolveReviewThread.thread.isResolved") return "true";
    if (args[3] === `repos/${repo}/pulls/31/merge-async`) return state.asyncMerge.shift()!;
    if (args.includes("PUT")) return state.mergeResult;
    if (args.includes("POST")) return JSON.stringify({ head: { sha: state.prHead }, html_url: prUrl });
    if (file === "gh" && args[0] === "pr") return prUrl + "\n";
    return "done";
  };
  return { runner, calls, writes, state };
}

async function pending(op: Operation, runner: Runner): Promise<Ask> {
  const result = await act(op, runner);
  if (result.allow || result.reason !== "ask") throw new Error("Expected a pending ask");
  expect(result.ask).toMatchObject({ state: "pending", action: op.action, repo });
  return result.ask;
}

function approve(ask: Ask) {
  withDecisionSession(() => decide(asks, ask.id, true));
}

for (const op of [push, open, merge, reply, requestReview]) {
  test(`${op.action} enforces off against the derived target despite caller overrides`, async () => {
    configure(op, "off");
    const { runner, calls, writes } = fixture();
    const forged = { ...op, ...("prUrl" in op && { repo: "other/repo" }), subject: "allowed", skip: true, force: true,
      policyPath: "other.json", mode: "auto", args: ["push"], gate: () => true };
    expect(await act(forged, runner)).toMatchObject({ allow: false, reason: "off" });
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
  });

  test(`${op.action} waits for yes, survives failure and spends once on success`, async () => {
    configure(op, "ask");
    const { runner, writes, state } = fixture();
    const ask = await pending(op, runner);
    expect(ask.subject).toContain("branch" in op ? op.branch : "#31");
    expect(ask.subject).toContain(op.action === "answer-review" ? threadId : head);
    expect(writes).toEqual([]);
    approve(ask);
    state.fail = true;
    await expect(act(op, runner)).rejects.toThrow("operation failed");
    expect(readFileSync(asks, "utf8")).not.toContain("consumedAt");
    state.fail = false;
    const results = await Promise.all([act(op, runner), act(op, runner)]);
    expect(results.filter(result => result.allow)).toHaveLength(1);
    // A failed first attempt writes once; the open-pr success pushes and creates, and an answer replies and resolves.
    expect(writes).toHaveLength(op.action === "open-pr" || op.action === "answer-review" ? 3 : 2);
    expect((await pending(op, runner)).id).not.toBe(ask.id);
    expect(readFileSync(asks, "utf8").match(/consumedAt/g)).toHaveLength(1);
  });
}

for (const [name, heads, allowed] of [["waits until GitHub shows the pushed head", [changed, head], true], ["stops when GitHub never shows it", [changed], false]] as const) {
  test(`a reply right after a push ${name}`, async () => {
    configure(reply, "auto");
    const { runner, writes } = fixture();
    let reads = 0;
    const lagging: Runner = async (file, args, cwd) => {
      if (args.at(-1) !== ".data.node") return runner(file, args, cwd);
      const headRefOid = heads[Math.min(reads++, heads.length - 1)];
      return JSON.stringify({ isResolved: false, pullRequest: { url: prUrl, state: "OPEN", headRefOid }, comments: { nodes: [] } });
    };
    const answer = act({ ...reply, expectedHead: head }, lagging);
    if (allowed) expect(await answer).toMatchObject({ allow: true });
    else await expect(answer).rejects.toThrow("PR or thread changed before reply");
    expect([reads, writes.length]).toEqual(allowed ? [2, 2] : [4, 0]);
  });
}

test("request-review binds approval to the PR head and logins and sends one GitHub array", async () => {
  const { runner, state, writes } = fixture();
  const ask = await pending(requestReview, runner);
  expect(ask.subject).toContain(head);
  expect(ask.subject).toContain(requestReview.reviewers[1]!);
  approve(ask);
  await pending({ ...requestReview, reviewers: ["other"] }, runner);
  state.prHead = changed;
  expect(await act(requestReview, runner)).toMatchObject({ allow: false, reason: "quality" });
  await pending({ ...requestReview, expectedHead: changed }, runner);
  expect(writes).toEqual([]);
  state.prHead = head;
  expect(await act(requestReview, runner)).toMatchObject({ allow: true });
  expect(writes).toEqual([["gh", "api", "--hostname", "github.com", `repos/${repo}/pulls/31/requested_reviewers`,
    "-X", "POST", "-f", "reviewers[]=alpha", "-f", "reviewers[]=copilot-pull-request-reviewer[bot]", "--jq", ".html_url"]]);
  for (const reviewers of [[], [""], ["bad login"]])
    await expect(act({ ...requestReview, reviewers }, runner)).rejects.toThrow(/reviewer/i);
  expect(fingerprint(requestReview)).not.toBe(fingerprint({ ...requestReview, prUrl: prUrl + "2" }));
  expect(fingerprint(requestReview)).not.toBe(fingerprint({ ...requestReview, reviewers: ["alpha"] }));
  const { approvalGap } = await import("../lib/ruling");
  expect(approvalGap(`Yes, request a review on ${repo}#31`, { action: requestReview.action, repo, target: "#31" })).toBeNull();
});

test("open-issue defaults to ask, attributes the approved body and remembers the URL by thread", async () => {
  const op = { action: "open-issue", repo, threadId, title: "Handle EOF", body } as const;
  const { runner, writes } = fixture();
  const ask = await pending(op, runner);
  approve(ask);
  await pending({ ...op, title: "Different" }, runner);
  expect(writes).toEqual([]);
  const expected = { allow: true, output: `https://github.com/${repo}/issues/75` };
  expect(await act(op, runner)).toMatchObject(expected);
  expect(await act({ ...op, body: "Changed on retry" }, runner)).toMatchObject(expected);
  expect(writes).toEqual([["gh", "api", "--hostname", "github.com", `repos/${repo}/issues`, "-f", "title=Handle EOF",
    "-f", `body=${posted}\n\n<!-- fleet-follow-up:${threadId} -->`, "--jq", ".html_url"]]);
  expect(fingerprint(op)).not.toBe(fingerprint({ ...op, threadId: "other" }));
  const { actionRepo, actionTarget } = await import("../lib/refusal");
  const { approvalGap } = await import("../lib/ruling");
  const refused = { action: op.action, repo: actionRepo(op), target: actionTarget(op) };
  expect(refused).toEqual({ action: "open-issue", repo, target: threadId });
  expect(approvalGap(`Yes, file a follow-up issue in ${repo} for ${threadId}`, refused)).toBeNull();
  configure(op, "off");
  expect(await act(op, runner)).toMatchObject({ allow: false, reason: "off" });
});

test("a lost issue response is recovered by thread marker even when the issue has since closed", async () => {
  const op = { action: "open-issue", repo, threadId, title: "Handle EOF", body } as const;
  const { runner, writes, state } = fixture();
  configure(op, "auto");
  state.fail = true;
  await expect(act(op, runner)).rejects.toThrow("operation failed");
  const url = `https://github.com/${repo}/issues/75`;
  const recovery: Runner = async (file, args) => {
    expect(file).toBe("gh");
    expect(args).toContain(`repos/${repo}/issues?state=all&per_page=100`);
    expect(args.at(-1)).toContain(`fleet-follow-up:${threadId}`);
    return url;
  };
  expect(await act(op, recovery)).toEqual({ allow: true, output: url });
  expect(await act(op, runner)).toEqual({ allow: true, output: url });
  expect(writes).toHaveLength(1);
});

test("comment posts the body as one argument to the issue's comments endpoint, only when policy allows", async () => {
  const { runner, calls, writes } = fixture();
  configure(comment, "off");
  expect(await act(comment, runner)).toMatchObject({ allow: false, reason: "off" });
  expect(calls).toEqual([]);
  configure(comment, "auto");
  expect(await act(comment, runner)).toMatchObject({ allow: true, output: "done" });
  expect(writes).toEqual([["gh", "api", "--hostname", "github.com", `repos/${repo}/issues/5/comments`, "-f", `body=${posted}`, "--jq", ".html_url"]]);
  expect(posted.startsWith(body)).toBe(false);
  expect(posted).toContain(AGENT_MARK);
  await expect(act({ ...comment, issueUrl: "https://google.com/x/y/issues/5" }, runner)).rejects.toThrow("Invalid GitHub issue URL");
  await expect(act({ ...comment, body: "  " }, runner)).rejects.toThrow("Invalid message");
});

test("push pins the policy URL and local SHA, rejecting a different branch or HEAD", async () => {
  configure(push, "ask");
  const { runner, state, writes } = fixture();
  const ask = await pending(push, runner);
  approve(ask);
  await pending({ ...push, branch: "other" }, runner);
  state.local = changed;
  await pending(push, runner);
  expect(writes).toEqual([]);
  state.local = head;
  const op = { ...push, branch };
  const result = act(op, runner);
  op.branch = "changed";
  expect((await result).allow).toBe(true);
  expect(writes).toEqual([["git", "-c", "push.recurseSubmodules=no", "push", "--no-recurse-submodules", "--no-follow-tags", "--", url, `${head}:refs/heads/${branch}`]]);
});

test("only a reserved, gated repair can advance the original Fleet branch on the same open PR", async () => {
  const unit = repo + "#1", ledger = new Ledger(process.env.FLEET_LEDGER!);
  const op = { ...push, branch: open.branch, repair: { prUrl, head, base: "main" }, unit };
  configure(op, "auto");
  const { runner, state, writes } = fixture();
  state.local = changed;
  const remote = { state: "open", head: { sha: head, ref: open.branch, repo: { full_name: repo } }, base: { ref: "main" } };
  const inspect: Runner = (file, args, cwd) => {
    if (file === "git" && args[1] === changed + "^") return Promise.resolve(head);
    if (args.at(-1) === "repos/" + repo + "/pulls/31") return Promise.resolve(JSON.stringify(remote));
    return runner(file, args, cwd);
  };
  const run = { runId: "first", host: "box", leaseMs: 60000 };
  await ledger.triage(unit, "take");
  await ledger.dispatch(unit, run);
  await ledger.finish(unit, run.runId, { type: "pr-open", prUrl });
  await expect(act(op, inspect)).rejects.toThrow("reserved PR repair");
  await ledger.dispatch(unit, { ...run, runId: "repair", prRepair: { prUrl, head, branch: open.branch, threadIds: ["A"], checks: [] } });
  expect(await act(op, inspect)).toMatchObject({ allow: false, reason: "quality" });
  cleared(changed);
  remote.head.sha = BASE;
  await expect(act(op, inspect)).rejects.toThrow("changed before repair push");
  expect(writes).toHaveLength(0);
  remote.head.sha = head;
  expect(await act(op, inspect)).toMatchObject({ allow: true });
  expect(writes).toHaveLength(1);
  expect(writes[0]!.at(-1)).toBe(changed + ":refs/heads/" + open.branch);
});

test("merge cannot ask for a different head than the one whose CI passed", async () => {
  configure(merge, "ask");
  const { runner, writes } = fixture();
  expect(await act({ ...merge, expectedHead: changed }, runner)).toMatchObject({ allow: false, reason: "quality" });
  expect(writes).toEqual([]);
  expect(existsSync(asks)).toBe(false);
});

test("open-pr binds both branches, content and HEAD and pushes before creation", async () => {
  configure(open, "ask");
  const { runner, state, writes, calls } = fixture();
  cleared(head, "release");
  approve(await pending(open, runner));
  for (const change of [{ branch: open.branch.replace("parser", "other") }, { base: "release" }, { title: "Different" }, { body: "Different" }]) {
    await pending({ ...open, ...change }, runner);
  }
  state.local = changed;
  await expect(act(open, runner)).rejects.toThrow("Fleet");
  state.local = head;
  expect(writes).toEqual([]);
  state.remoteTip = changed;
  await expect(act(open, runner)).rejects.toThrow("differs");
  expect(writes).toHaveLength(1);
  expect(readFileSync(asks, "utf8")).not.toContain("consumedAt");
  state.remoteTip = head;
  expect(await act(open, runner)).toMatchObject({ allow: true, output: prUrl });
  expect(calls.at(-3)).toContain(`repos/${repo}/git/ref/heads/${open.branch}`);
  expect(writes[1].slice(-2)).toEqual([url, `${head}:refs/heads/${open.branch}`]);
  expect(writes[2]).toEqual(["gh", "pr", "create", "--repo", `github.com/${repo}`, "--head", open.branch,
    "--base", "main", "--title", open.title, "--body", `${posted}\n\n${PR_BODY}`]);
  configure(open, "auto");
  state.prHead = changed;
  await expect(act(open, runner)).rejects.toThrow("created with a different head");
});

test("the approved PR body references every issue in the reserved batch", async () => {
  configure(open, "ask");
  const ledger = new Ledger(process.env.FLEET_LEDGER!);
  const batchKeys = [8, 3, 15].map(n => `${repo}#${n}`);
  const files = ["src/parser.ts"];
  const evidence = { files, mainRead: { command: "git grep", output: "parser" },
    prSearch: { command: "gh pr list", output: "none" }, doneCheck: "Handle EOF" };
  for (const key of batchKeys) await ledger.triage(key, "take", {
    evidence: key === batchKeys[1] ? { ...evidence, doneCheck: "Report truncated headers", doneCheckSource: "drafted" } : evidence,
    batchable: true,
  });
  const unit = batchKeys[0]!;
  await ledger.dispatch(unit, { runId: "parse", host: "box", leaseMs: 60_000, files, batchKeys });
  await withRunEvidence(ledger, join(dir, "parse"), async () => cleared(head));
  const { runner, writes } = fixture();
  const op = { ...open, unit, body: "Refs #8\n\nBuilt by Fleet run parse" };
  approve(await pending(op, runner));
  expect(await act(op, runner)).toMatchObject({ allow: true, output: prUrl });
  const description = attribute("Refs #8, #3, #15\n\nBuilt by Fleet run parse");
  expect(writes.at(-1)!.at(-1)).toEqual(`${description}\n\n${repo}#3 — Done check (drafted by Fleet): Report truncated headers\n\n${PR_BODY}`);
  await ledger.ask(batchKeys[1]!, "format", "Keep the previous format?");
  expect(await act({ ...push, unit }, runner)).toMatchObject({ allow: false, reason: "parked", key: batchKeys[1] });
  expect(writes).toHaveLength(2);
});

test("open-pr is refused before any command when push is off, even with open-pr on auto", async () => {
  writeFileSync(policy, JSON.stringify({ repos: { [repo]: { push: "off", "open-pr": "auto" } } }));
  const { runner, calls } = fixture();
  expect(await act(open, runner)).toEqual({ allow: false, reason: "off" });
  expect(calls).toEqual([]);
});

test("open-pr asks when push is ask, even with open-pr on auto (the PR pushes the head)", async () => {
  writeFileSync(policy, JSON.stringify({ repos: { [repo]: { push: "ask", "open-pr": "auto" } } }));
  const { runner, writes } = fixture();
  cleared(head, "release");
  const result = await act(open, runner);
  expect(result).toMatchObject({ allow: false, reason: "ask" });
  expect(writes).toEqual([]);
});

test("ISC-96: denying the push inside open-pr blocks direct pushes from another checkout", async () => {
  writeFileSync(policy, JSON.stringify({ repos: { [repo]: { push: "ask", "open-pr": "auto" } } }));
  const key = repo + "#7";
  const ledger = new Ledger(process.env.FLEET_LEDGER!);
  await ledger.triage(key, "take");
  const { runner, writes } = fixture();
  const op = { ...open, unit: key };
  const result = await act(op, runner);
  if (result.allow || result.reason !== "ask") throw new Error("Expected a pending push");
  expect(result.ask.action).toBe("push");
  withDecisionSession(() => decide(asks, result.ask.id, false));
  expect(await act(op, runner)).toMatchObject({ allow: false, reason: "refused", key });
  const direct = { ...push, branch: open.branch, worktree: "another-checkout" };
  expect((await ledger.get(key))!.refusals?.[fingerprint(direct)]?.action).toBe("push");
  configure(push, "auto");
  expect(await act(direct, runner)).toMatchObject({ reason: "refused", key });
  expect(writes).toEqual([]);
});

test("open-pr refuses shared refs, wrong SHA suffixes and malformed Fleet names before writing", async () => {
  configure(open, "auto");
  const { runner, writes } = fixture();
  for (const branch of ["main", "fix/parser", "fleet/parser", "fleet/parser-bbbbbbbbbbbb",
    "fleet/-aaaaaaaaaaaa", "fleet/a/b-aaaaaaaaaaaa", open.branch + "-other"]) {
    await expect(act({ ...open, branch }, runner)).rejects.toThrow("Fleet");
  }
  await expect(act({ ...push, branch: "fleet/parser-bbbbbbbbbbbb" }, runner)).rejects.toThrow("Fleet");
  expect(writes).toEqual([]);
});

test("a failed gh create after a successful push leaves the approval available", async () => {
  configure(open, "ask");
  const { runner, writes } = fixture();
  const ask = await pending(open, runner);
  approve(ask);
  await expect(act(open, async (...args) => {
    const output = await runner(...args);
    if (args[0] === "gh" && args[1][0] === "pr" && args[1][1] === "create") throw new Error("create failed");
    return output;
  })).rejects.toThrow("create failed");
  expect(writes.map(call => call[0])).toEqual(["git", "gh"]);
  expect(readFileSync(asks, "utf8")).not.toContain("consumedAt");
  expect(await act(open, runner)).toMatchObject({ allow: true, approvalId: ask.id });
});

test("merge refreshes the PR head, binds its number and sends GitHub the approved SHA", async () => {
  configure(merge, "ask");
  const { runner, state, writes, calls } = fixture();
  approve(await pending(merge, runner));
  await pending({ ...merge, prUrl: prUrl + "1" }, runner);
  state.prHead = changed;
  await pending(merge, runner);
  expect(writes).toEqual([]);
  state.prHead = head;
  state.mergeResult = "false";
  await expect(act(merge, runner)).rejects.toThrow("not merged");
  state.mergeResult = "true";
  expect((await act(merge, runner)).allow).toBe(true);
  // The head is read under the lock, then the base's merge queue (none here), then the bypass check, so GitHub merges the approved SHA.
  expect(calls.slice(-7, -1).map(call => [call[4], call.at(-1)])).toEqual([[`repos/${repo}/pulls/31`, ".head.sha"], [`repos/${repo}/pulls/31`, ".base.ref, (.stack.base.ref // empty)"], ["graphql", ".data.repository.mergeQueue.id // empty"], [`repos/${repo}/pulls/31`, ".base.repo.default_branch"], [`repos/${repo}/rulesets`, "--slurp"], [`repos/${repo}/pulls/31`, ".mergeable_state"]]);
  expect(writes.at(-1)).toEqual(["gh", "api", "--hostname", "github.com", `repos/${repo}/pulls/31/merge`,
    "-X", "PUT", "-f", `sha=${head}`, "--jq", ".merged"]);
});

test("reply binds PR, thread and message and verifies the node belongs to the gated PR", async () => {
  configure(reply, "ask");
  const { runner, state, writes, calls } = fixture();
  approve(await pending(reply, runner));
  await pending({ ...reply, threadId: threadId + "1" }, runner);
  await pending({ ...reply, prUrl: prUrl + "1" }, runner);
  await pending({ ...reply, body: "changed" }, runner);
  state.threadUrl = "https://github.com/other/tools/pull/31";
  await expect(act(reply, runner)).rejects.toThrow("does not belong");
  expect(writes).toEqual([]);
  state.threadUrl = prUrl;
  expect((await act(reply, runner)).allow).toBe(true);
  expect(calls.at(-2)).toContain(`id=${threadId}`);
  expect(writes[0]).toContain(`id=${threadId}`);
  expect(writes[0]).toContain(`body=${posted}`);
  expect(writes[0].some(arg => arg.includes("addPullRequestReviewThreadReply("))).toBe(true);
});

test("unsafe branch names and PR URLs fail before invoking any command", async () => {
  const { runner, calls } = fixture();
  for (const name of ["--force", "a..b", "a:b", "a;b", "bad.lock", "a//b", "a/.b", "a b", "HEAD"]) {
    await expect(act({ ...push, branch: name }, runner)).rejects.toThrow("branch");
    await expect(act({ ...open, base: name }, runner)).rejects.toThrow("branch");
  }
  for (const url of [prUrl + "?x", prUrl + "/files", "https://github.com/../tools/pull/1",
    "https://github.com/o/t/pull/0", "https://github.com.evil/o/t/pull/1", "https://github.com/-o/t/pull/1"]) {
    await expect(act({ ...merge, prUrl: url }, runner)).rejects.toThrow();
  }
  await expect(act({ ...reply, threadId: "a/b" }, runner)).rejects.toThrow("thread");
  await expect(act({ ...push, action: "delete" } as unknown as Operation, runner)).rejects.toThrow("Unknown action");
  expect(calls).toEqual([]);
});

test("invalid repo slugs stop before discovery and invalid SHAs cannot reach a write", async () => {
  configure(push, "auto");
  const { runner, state, calls, writes } = fixture();
  for (const repo of ["https://github.com.evil/o/t.git", "o/../t", "o/-t", "o/t?other", "o/t;echo"]) {
    await expect(act({ ...push, repo }, runner)).rejects.toThrow("GitHub");
    expect(calls).toEqual([]);
  }
  state.local = "HEAD";
  await expect(act(push, runner)).rejects.toThrow("SHA");
  state.prHead = "123";
  await expect(act(merge, runner)).rejects.toThrow("SHA");
  expect(writes).toEqual([]);
});

test("arbitrary policy subjects cannot mint a close ask", async () => {
  expect(await policyCli(["check", repo, "close", "issue #42"])).toBe(1);
  expect(existsSync(asks)).toBe(false);
});

test("CLI shows reask for a denial, approves only on TTY and checks without spending", async () => {
  configure(merge, "ask");
  const { runner } = fixture();
  const ask = await pending(merge, runner);
  const log = console.log;
  const lines: string[] = [];
  console.log = message => lines.push(message);
  try {
    expect(await withDecisionSession(() => policyCli(["decide", ask.id, "no"]))).toBe(0);
    const check = ["check", repo, "merge", ask.subject];
    expect(await policyCli(check)).toBe(4);
    expect(lines.at(-1)).toContain(`reask ${ask.id}`);
    expect(lines.at(-1)).not.toContain("decide");
    expect(await policyCli(["reask", ask.id])).toBe(4);
    const fresh = await pending(merge, runner);
    expect(lines.at(-1)).toContain(`decide ${fresh.id} yes`);
    expect(await withDecisionSession(() => policyCli(["decide", fresh.id, "yes"]))).toBe(0);
    expect(await policyCli(check)).toBe(0);
    expect((await act(merge, runner)).allow).toBe(true);
    expect(await policyCli(check)).toBe(4);
  } finally {
    console.log = log;
  }
});

test("a concurrent Fleet push waits through PR creation in the same repo", async () => {
  configure(open, "auto");
  const { runner, writes } = fixture();
  const checked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const creating = act(open, async (...args) => {
    const output = await runner(...args);
    if (args[1].at(-1) === ".object.sha") {
      checked.resolve();
      await resume.promise;
    }
    return output;
  });
  await checked.promise;
  const pushing = act(push, runner);
  await Bun.sleep(10);
  resume.resolve();
  const results = await Promise.all([creating, pushing]);
  expect(results.every(result => result.allow)).toBe(true);
  expect(writes.map(call => call[0])).toEqual(["git", "gh", "git"]);
});

test("open-pr opens nothing without a quality result for that exact repo, base and head", async () => {
  configure(open, "auto");
  const { runner, state, calls, writes } = fixture();
  state.local = state.remoteTip = state.prHead = changed;
  const unchecked = { ...open, branch: `fleet/parser-${changed.slice(0, 12)}` };
  cleared(changed, "release");
  recordEvidence({ repo: "fleet/other", base: "main", head: changed, quality: clear });
  const result = await act(unchecked, runner);
  expect(result).toMatchObject({ allow: false, reason: "quality", why: expect.stringContaining(`no quality result for ${repo} main..${changed}`) });
  expect(writes).toEqual([]);
  expect(calls.filter(call => call[0] === "gh")).toEqual([]);

  cleared(changed);
  expect(await act(unchecked, runner)).toMatchObject({ allow: true, output: prUrl });
  const created = writes.find(call => call[1] === "pr")!;
  const sent = created[created.indexOf("--body") + 1]!;
  expect(sent.startsWith(posted)).toBe(true);
  expect(sent).toContain("### Cross-lineage review");
  expect(sent).toContain("| e2e/save.spec.ts | `save-btn` |");
});

test("open-pr requires refreshed evidence for an open advisory in the cached review or PR table", async () => {
  configure(open, "auto");
  const { runner, writes } = fixture();
  const finding = { id: "R1", severity: "medium", summary: "Check overflow" } as const;
  for (const response of [{ status: "open" }, { status: "rebutted", note: "Inputs are bounded" }] as const) {
    cleared(head, "main", { review: { ...clear.review, verdict: "concerns", findings: [{ ...finding, ...response }] },
      pr_body: "| R1 | medium |  | Check overflow | open |  |" });
    expect(await act(open, runner)).toMatchObject({ allow: false, reason: "quality" });
  }
  expect(writes).toEqual([]);
});

test("open-pr refuses evidence with an unanswered finding, an unproved test, an unexplained raise or an unrun marker test", async () => {
  configure(open, "auto");
  const { runner, writes } = fixture();
  const raise = { file: "tests/a.test.ts", line: 4, form: "test.setTimeout", before: 5000, after: 60000, unlimited: false, why: false, spawns: false, timingTable: false, allowed: false, text: "test.setTimeout(60000)" };
  const bad: [Partial<QualityResult>, string][] = [
    [{ review: { ...clear.review, verdict: "concerns", findings: [{ id: "R1", severity: "high", summary: "off by one", status: "open" }] } }, "1 review finding not answered (R1)"],
    [{ review: { ...clear.review, verdict: "concerns", findings: [{ id: "R1", severity: "high", summary: "off by one", status: "rebutted", note: " " }] } }, "1 review finding not answered (R1)"],
    [{ review: { ...clear.review, verdict: "fail", findings: [] } }, "failed the change but named no finding"],
    [{ review: { ...clear.review, status: "deferred", reason: "the codex lane has 3% left" } }, "review deferred"],
    [{ fail_before: [{ file: "tests/a.test.ts", test: "adds", proved: false, failedBefore: false, passedAfter: true, note: "it passed without the change" }] }, "tests/a.test.ts > adds has no fail-before proof"],
    [{ timeouts: { raises: [raise], violations: [] } }, "tests/a.test.ts:4 raises a test timeout"],
    [{ markers: { changed: [], tests: [{ ...clear.markers.tests[0]!, status: "not-run", exit: undefined }] } }, "marker test e2e/save.spec.ts was not run"],
  ];
  for (const [quality, why] of bad) {
    cleared(head, "main", quality);
    expect(await act(open, runner)).toMatchObject({ allow: false, reason: "quality", why: expect.stringContaining(why) });
  }
  expect(writes).toEqual([]);
});

test("the CLI refuses open-pr without quality evidence for the worktree's head, exit 3, before anything leaves", async () => {
  configure(open, "auto");
  const { worktree, oid } = gitFixture();
  const lines: string[] = [];
  const log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    expect(await policyCli(["open-pr", repo, worktree, `fleet/parser-${oid.slice(0, 12)}`, "main", open.title, open.body])).toBe(3);
  } finally {
    console.log = log;
  }
  expect(lines).toEqual([`refused: no passing quality result for this head: no quality result for ${repo} main..${oid}; run fleet quality <run-dir> --checkout <dir> --base main`]);
});

test("a refused push stops the open-pr that would push it, under the lock, before any command", async () => {
  configure(open, "auto");
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  await ledger.triage("fleet/tools#1", "take");
  const pushOfHead = { action: "push", repo, worktree: "elsewhere", branch: open.branch } as const;
  await ledger.refuse("fleet/tools#1", { fingerprint: fingerprint(pushOfHead), action: "push", reason: "classifier: not to this repo" });
  const { runner, calls } = fixture();
  expect(await act(open, runner)).toMatchObject({ allow: false, reason: "refused", fingerprint: fingerprint(pushOfHead), key: "fleet/tools#1" });
  expect(calls).toEqual([]);
});

test("a refusal recorded while an operation waits for the repo lock stops it", async () => {
  configure(push, "auto");
  writeFileSync(policy, JSON.stringify({ default: { push: "auto", merge: "auto" }, repos: {} }));
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  await ledger.triage("fleet/tools#1", "take");
  const { runner, writes } = fixture();
  const inside = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const holding = act(push, async (...args) => {
    if (args[1][0] === "-c") { inside.resolve(); await resume.promise; }
    return runner(...args);
  });
  await inside.promise;
  const queued = act(merge, runner);
  await Bun.sleep(20);
  await ledger.refuse("fleet/tools#1", { fingerprint: fingerprint(merge), action: "merge", reason: "permission: merge denied" });
  resume.resolve();
  expect((await holding).allow).toBe(true);
  expect(await queued).toMatchObject({ allow: false, reason: "refused", why: "permission: merge denied" });
  expect(writes.filter(call => call.includes("PUT"))).toEqual([]);
});

test("an action that is off is refused as off from a read-only ledger, and a refusal there is still read", async () => {
  const ro = join(dir, "ro");
  mkdirSync(ro);
  process.env.FLEET_LEDGER = join(ro, "ledger.jsonl");
  const ledger = new Ledger(process.env.FLEET_LEDGER);
  await ledger.triage("fleet/tools#1", "take");
  await ledger.refuse("fleet/tools#1", { fingerprint: fingerprint(merge), action: "merge", reason: "classifier: no" });
  chmodSync(process.env.FLEET_LEDGER, 0o400);
  chmodSync(ro, 0o500);
  try {
    configure(push, "off");
    const { runner, calls } = fixture();
    expect(await act(push, runner)).toEqual({ allow: false, reason: "off" });
    configure(merge, "auto");
    expect(await act(merge, runner)).toMatchObject({ allow: false, reason: "refused" });
    expect(calls).toEqual([]);
  } finally {
    chmodSync(ro, 0o700);
  }
});

function gitFixture() {
  const worktree = join(dir, "work");
  const bare = join(dir, "stand-in.git");
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
  const git = (cwd: string, args: string[], input?: string) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", input, stdio: "pipe" });
  git(dir, ["init", "-q", worktree]);
  git(dir, ["init", "-q", "--bare", bare]);
  const tree = git(worktree, ["mktree"], "").trim();
  const author = "Fleet <fleet@google.com> 1700000000 +0000";
  const oid = git(worktree, ["hash-object", "-w", "-t", "commit", "--stdin"],
    `tree ${tree}\nauthor ${author}\ncommitter ${author}\n\nFleet fixture\n`).trim();
  git(worktree, ["update-ref", "HEAD", oid]);
  const calls: string[][] = [];
  const exec = promisify(execFile);
  const runner: Runner = async (file, args, cwd) => {
    // An open-pr reads GitHub's base tip and open PRs before it pushes.
    if (file === "gh") return args[0] === "pr" ? "[]" : BASE;
    expect(file).toBe("git");
    expect(cwd).toBe(worktree);
    calls.push(args);
    if (args.includes("push")) {
      // Only the transport is local. Git resolves the original policy URL in the real worktree.
      expect(args.at(-2)).toBe(url);
      args = [...args.slice(0, -2), bare, args.at(-1)!];
    }
    if (args[0] === "ls-remote" && args[1] === "--") args = [...args.slice(0, 2), bare, ...args.slice(3)];
    return (await exec("git", args, { cwd: worktree, env })).stdout;
  };
  return { worktree, bare, git, oid, calls, runner };
}

test("Git refuses an insteadOf remapping of the explicit URL even when both origin URLs agree", async () => {
  configure(push, "auto");
  const { worktree, oid, git, calls, runner } = gitFixture();
  cleared(oid);
  const alias = "https://alias.invalid/tools";
  git(worktree, ["remote", "add", "origin", alias]);
  git(worktree, ["config", `url.${url}.insteadOf`, alias]);
  git(worktree, ["config", "url.https://other.invalid/tools.insteadOf", url]);
  expect(git(worktree, ["remote", "get-url", "origin"]).trim()).toBe(url);
  expect(git(worktree, ["remote", "get-url", "--push", "origin"]).trim()).toBe(url);
  for (const op of [push, { ...open, branch: `fleet/parser-${oid.slice(0, 12)}` }]) {
    await expect(act({ ...op, worktree }, runner)).rejects.toThrow("push URL");
  }
  expect(calls.filter(args => args.includes("push"))).toHaveLength(0);
});

test("Git refuses a pushInsteadOf rule even when ls-remote leaves the URL unchanged", async () => {
  configure(push, "auto");
  const { worktree, git, calls, runner } = gitFixture();
  git(worktree, ["remote", "add", "origin", url]);
  git(worktree, ["config", "remote.origin.pushurl", url]);
  git(worktree, ["config", "url.https://other.invalid/.pushInsteadOf", "https://github.com/"]);
  expect(git(worktree, ["remote", "get-url", "--push", "origin"]).trim()).toBe(url);
  expect(git(worktree, ["ls-remote", "--get-url", url]).trim()).toBe(url);
  await expect(act({ ...push, worktree }, runner)).rejects.toThrow("push URL");
  expect(calls.some(args => args.includes("push"))).toBe(false);
});

test("Git resolves and pushes the identical policy URL without an origin, using a bare stand-in", async () => {
  configure(push, "auto");
  const { worktree, bare, git, oid, calls, runner } = gitFixture();
  expect((await act({ ...push, worktree }, runner)).allow).toBe(true);
  expect(calls).toContainEqual(["ls-remote", "--get-url", url]);
  expect(calls.at(-2)?.slice(-2)).toEqual([url, `${oid}:refs/heads/${branch}`]);
  expect(calls.at(-1)).toEqual(["ls-remote", "--", url, `refs/heads/${branch}`]);
  expect(calls.some(args => args.includes("origin"))).toBe(false);
  expect(git(bare, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(oid);
});


test("open-pr refuses when GitHub's base has moved past the base SHA the quality result judged", async () => {
  configure(open, "auto");
  const { runner, state, writes } = fixture();
  state.baseTip = changed;
  expect(await act(open, runner)).toMatchObject({ allow: false, reason: "quality", why: expect.stringContaining(`main on GitHub is at ${changed.slice(0, 12)}`) });
  expect(writes).toEqual([]);
  state.baseTip = BASE;
  expect(await act(open, runner)).toMatchObject({ allow: true, output: prUrl });
});

test("open-pr rechecks open PRs before it pushes; one touching the same files stops it, the PR it stacks on does not", async () => {
  configure(open, "auto");
  const { runner, state, writes } = fixture();
  const pr = (number: number, headRefName: string, path: string) => ({ number, url: `https://github.com/${repo}/pull/${number}`, headRefName, headRefOid: changed, files: [{ path }] });
  state.open = [pr(40, "fleet/lexer-bbbbbbbbbbbb", "src/parser.ts")];
  expect(await act(open, runner)).toMatchObject({ allow: false, reason: "overlap", why: expect.stringContaining(`${repo}/pull/40 (src/parser.ts)`) });
  expect(writes).toEqual([]);
  cleared(head, "fleet/lexer-bbbbbbbbbbbb");
  state.open = [pr(40, "fleet/lexer-bbbbbbbbbbbb", "src/parser.ts"), pr(41, "docs", "README.md")];
  expect(await act({ ...open, base: "fleet/lexer-bbbbbbbbbbbb" }, async (file, args, cwd) =>
    args[3] === `repos/${repo}/git/ref/heads/fleet/lexer-bbbbbbbbbbbb` ? BASE : runner(file, args, cwd))).toMatchObject({ allow: true, output: prUrl });
});

test("open-pr refuses an unreadable PR even when the partial list shows no shared path", async () => {
  configure(open, "auto");
  const { runner, state, writes } = fixture();
  const pr = { number: 40, url: `https://github.com/${repo}/pull/40`, headRefName: "docs", headRefOid: changed,
    changedFiles: 3001, files: [{ path: "README.md" }] };
  state.open = [pr];
  expect(await act(open, runner)).toMatchObject({ allow: false, reason: "overlap", why: expect.stringContaining(pr.url) });
  expect(writes).toEqual([]);
});

test("open-pr checks line conflicts and blocks clean batchable overlap only with batching enabled", async () => {
  configure(open, "auto");
  const clone = join(dir, "clone");
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, env, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(join(clone, "src"), { recursive: true });
  git("init", "-q");
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(clone, "src/parser.ts"), lines.join("\n") + "\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const edit = (line: number, value: string) => {
    git("checkout", "-q", "--detach", base);
    writeFileSync(join(clone, "src/parser.ts"), lines.map((l, i) => i === line - 1 ? value : l).join("\n") + "\n");
    git("commit", "-qam", value);
    return git("rev-parse", "HEAD");
  };
  const candidate = edit(18, "candidate"), clean = edit(3, "pr forty"), clash = edit(18, "pr forty-one");
  cleared(candidate);
  const { runner, state } = fixture();
  state.local = state.remoteTip = state.prHead = candidate;
  // The fixture serves the push and GitHub. Reads of the open PRs' heads run in the real clone.
  const reads: Runner = async (file, args, cwd) => {
    if (file !== "git" || !["rev-parse", "merge-tree"].includes(args[0]!) || args.join(" ") === "rev-parse HEAD") return runner(file, args, cwd);
    try { return execFileSync("git", args, { cwd: clone, env, encoding: "utf8", stdio: "pipe" }); }
    catch (error) {
      const { status, stdout } = error as { status: number; stdout: string };
      throw Object.assign(new Error("git failed"), { code: status, stdout });
    }
  };
  const pr = (number: number, headRefOid: string) => ({ number, url: `https://github.com/${repo}/pull/${number}`, headRefName: `feature/${number}`, headRefOid, files: [{ path: "src/parser.ts" }] });
  const candidateOpen = { ...open, branch: `fleet/parser-${candidate.slice(0, 12)}` };
  state.open = [pr(41, clash)];
  expect(await act(candidateOpen, reads)).toMatchObject({ allow: false, reason: "overlap", why: expect.stringContaining(`${repo}/pull/41 (src/parser.ts)`) });
  state.open = [pr(40, clean)];
  const ledger = new Ledger(process.env.FLEET_LEDGER!);
  const unit = `${repo}#42`;
  for (const [key, file, runId] of [[`${repo}#40`, "src/parser.ts", "parser"], [unit, "src/lexer.ts", "lexer"]] as const) {
    const files = [file];
    const evidence = { files, mainRead: { command: "git grep", output: "parser" },
      prSearch: { command: "gh pr list", output: "none" }, doneCheck: "Handle EOF" };
    await ledger.triage(key, "take", { batchable: true, evidence });
    await ledger.dispatch(key, { runId, host: "box", leaseMs: 60_000, files });
  }
  await ledger.finish(`${repo}#40`, "parser", { type: "pr-open", prUrl: state.open[0]!.url });
  // Both issues were marked batchable, but the second build widened beyond its reservation.
  const batching = (enabled: boolean) => writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({
    orchestrate: { repos: [{ repo: "example/shop", batching: !enabled }, { repo, clone, batching: enabled }] },
  }));
  batching(true);
  expect(await act({ ...candidateOpen, unit }, reads)).toMatchObject({ allow: false, reason: "overlap" });
  expect(await act(candidateOpen, reads)).toMatchObject({ allow: true, output: prUrl });
  batching(false);
  expect(await act({ ...candidateOpen, unit }, reads)).toMatchObject({ allow: true, output: prUrl });
  const stale: Runner = async (file, args, cwd) => {
    if (file === "git" && args[0] === "merge-tree") throw Object.assign(new Error("merge conflict"), { code: 1, stdout: `${BASE}\0x.txt\0` });
    return reads(file, args, cwd);
  };
  expect(await act({ ...candidateOpen, unit }, stale)).toMatchObject({ allow: true, output: prUrl });
});

test("a parked unit's work does not move, and the principal's no at the TTY parks the unit and refuses the action for everyone", async () => {
  const ledger = new Ledger(process.env.FLEET_LEDGER!);
  const key = `${repo}#5`;
  await ledger.triage(key, "take");
  await ledger.ask(key, "q1", "Should the parser accept a trailing comma?");
  configure(merge, "auto");
  const { runner, writes } = fixture();
  expect(await act({ ...merge, unit: key }, runner)).toMatchObject({ allow: false, reason: "parked", key, why: expect.stringContaining("question") });
  await expect(act({ ...merge, unit: `${repo}#99` }, runner)).rejects.toThrow("not a unit in the ledger");
  // The comment that asks or quotes the principal still goes out.
  writeFileSync(policy, JSON.stringify({ default: { comment: "auto" }, repos: {} }));
  expect(await act({ ...comment, unit: key }, runner)).toMatchObject({ allow: true });
  expect(writes).toHaveLength(1);

  const other = `${repo}#6`;
  await ledger.triage(other, "take");
  configure(merge, "ask");
  const ask = await pending({ ...merge, unit: other }, runner);
  withDecisionSession(() => decide(asks, ask.id, false));
  const denied = await act({ ...merge, unit: other }, runner);
  expect(denied).toMatchObject({ allow: false, reason: "refused", key: other, fingerprint: fingerprint(merge), why: expect.stringContaining(`denied policy ask ${ask.id}`) });
  expect((await ledger.get(other))?.parked).toMatchObject([{ kind: "refusal", ref: fingerprint(merge) }]);
  expect(await act(merge, runner)).toMatchObject({ allow: false, reason: "refused", key: other });
  expect(writes).toHaveLength(1);
});

test("default queue depth refuses the ninth entry before reserving a slot", async () => {
  configure(merge, "auto");
  const { runner, state, writes } = fixture();
  state.queue = "MQ_main";
  let reserved = false;
  expect(await act(merge, runner, async () => { reserved = true; })).toMatchObject({
    allow: false, reason: "queue-full", why: "waiting for queue room (8/8)",
  });
  expect(reserved).toBe(false);
  expect(writes).toEqual([]);
});

function rulesetFixture(pages: { id: number; enforcement: string; current_user_can_bypass?: string }[][]) {
  const base = fixture();
  const path = `repos/${repo}/rulesets`;
  const reads: string[][] = [];
  const runner: Runner = async (file, args, cwd) => {
    const endpoint = args[3];
    if (endpoint === path || endpoint?.startsWith(path + "/")) {
      reads.push(args.slice(3));
      if (endpoint === path) return JSON.stringify(pages);
      return JSON.stringify(pages.flat().find(rule => endpoint === `${path}/${rule.id}`));
    }
    return base.runner(file, args, cwd);
  };
  return { ...base, runner, reads, path };
}

const activeRule = { id: 1, enforcement: "active", current_user_can_bypass: "never" };

async function warnings<T>(work: () => Promise<T>): Promise<{ result: T; warned: string[] }> {
  const warned: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((line: string) => { warned.push(line); });
  try { return { result: await work(), warned }; } finally { spy.mockRestore(); }
}

for (const verdict of ["always", "pull_requests_only", "exempt", undefined]) {
  test(`a bypass-capable identity (${verdict ?? "unreadable"}) is warned about and a mergeable PR still merges`, async () => {
    configure(merge, "auto");
    const { runner, writes, reads, path } = rulesetFixture([
      [activeRule], [{ id: 2, enforcement: "active", current_user_can_bypass: verdict }],
    ]);
    const { result, warned } = await warnings(() => act(merge, runner));
    expect(result).toMatchObject({ allow: true, output: "merged" });
    expect(warned).toEqual([expect.stringContaining(verdict ? `can bypass ruleset 2 (${verdict})` : "cannot read whether the merging identity can bypass ruleset 2")]);
    expect(reads).toEqual(verdict ? [[path, "--paginate", "--slurp"]] : [[path, "--paginate", "--slurp"], [`${path}/2`]]);
    expect(writes).toHaveLength(1);
  });
}

test("a merge GitHub reports blocked would use the bypass, so it stops before reservation or write", async () => {
  for (const queued of [false, true]) {
    configure(merge, "auto");
    const { runner, writes, state } = rulesetFixture([[{ id: 2, enforcement: "active", current_user_can_bypass: "always" }]]);
    state.mergeableState = "blocked";
    if (queued) { state.queue = "MQ_main"; state.queuedPages = "2\n"; }
    let reserved = false;
    const { result } = await warnings(() => act(merge, runner, async () => { reserved = true; }));
    expect(result).toMatchObject({ allow: false, reason: "bypass", why: expect.stringContaining("would use the ruleset bypass") });
    expect(reserved).toBe(false);
    expect(writes).toEqual([]);
  }
});

test("unstable and has_hooks PRs are mergeable without a bypass", async () => {
  for (const mergeable of ["unstable", "has_hooks"]) {
    configure(merge, "auto");
    const { runner, writes, state } = rulesetFixture([[activeRule]]);
    state.mergeableState = mergeable;
    expect(await act(merge, runner)).toMatchObject({ allow: true, output: "merged" });
    expect(writes).toHaveLength(1);
  }
});

test("a merge waits while GitHub has not computed mergeability, and never on a dirty or draft PR", async () => {
  for (const mergeable of ["unknown", "dirty", "draft", "behind", ""]) {
    configure(merge, "auto");
    const { runner, writes, state } = rulesetFixture([[activeRule]]);
    state.mergeableState = mergeable;
    expect(await act(merge, runner)).toMatchObject({ allow: false, reason: "quality", why: expect.stringContaining(`mergeable_state ${mergeable || "absent"}`) });
    expect(writes).toEqual([]);
  }
});

test("a never verdict, and disabled or evaluate rulesets, merge without a warning", async () => {
  configure(merge, "auto");
  const { runner, writes } = rulesetFixture([[
    { id: 2, enforcement: "disabled", current_user_can_bypass: "always" },
    { id: 3, enforcement: "evaluate" }, activeRule,
  ], [{ id: 7, enforcement: "active" }]]);
  const base = runner;
  const { result, warned } = await warnings(() => act(merge, async (file, args, cwd) => args[3] === `repos/${repo}/rulesets/7`
    ? JSON.stringify({ id: 7, enforcement: "active", current_user_can_bypass: "never" }) : base(file, args, cwd)));
  expect(result).toMatchObject({ allow: true, output: "merged" });
  expect(warned).toEqual([]);
  expect(writes).toHaveLength(1);
});

test("unreadable rulesets are warned about and do not stop a mergeable PR", async () => {
  const { runner, writes, path } = rulesetFixture([[activeRule]]);
  for (const response of [undefined, "invalid", "[{}]"]) {
    configure(merge, "auto");
    const { result, warned } = await warnings(() => act(merge, async (file, args, cwd) => {
      if (args[3] !== path) return runner(file, args, cwd);
      if (response === undefined) throw new Error("HTTP 403");
      return response;
    }));
    expect(result).toMatchObject({ allow: true, output: "merged" });
    // The same warning is logged once per repo, not on every attempt.
    expect(warned).toEqual(response === undefined ? [expect.stringContaining("cannot read the repository rulesets")] : []);
  }
  expect(writes).toHaveLength(3);
});

test("queue room counts all pages under the merge lock and never enqueues a replacement head", async () => {
  const { runner, state, writes } = fixture();
  state.queue = "MQ_main";
  const op = { ...merge, expectedHead: head, queueDepth: 8 };
  configure(op, "auto");
  expect(await act(op, runner)).toMatchObject({ allow: false, why: "waiting for queue room (8/8)" });
  state.prHead = changed;
  expect(await act({ ...op, queueDepth: 9 }, runner)).toMatchObject({ allow: false, why: expect.stringContaining("head changed") });
  expect(writes).toEqual([]);
  state.prHead = head;
  expect(await act({ ...op, queueDepth: 9 }, runner)).toMatchObject({ allow: true, output: "queued QUEUED" });
  expect(writes).toEqual([["gh", "pr", "merge", "31", "--repo", repo, "--match-head-commit", head]]);
});

test("queue depth leaves a direct merge pinned and skips looking up queue membership", async () => {
  const { runner, calls, writes } = fixture();
  configure(merge, "auto");
  expect(await act({ ...merge, expectedHead: head, queueDepth: 1 }, runner)).toMatchObject({ allow: true, output: "merged" });
  expect(calls.filter(call => call.includes("--paginate")).map(call => call[4])).toEqual([`repos/${repo}/rulesets`]);
  expect(calls.flat().some(arg => arg.includes("isInMergeQueue"))).toBe(false);
  expect(writes[0]).toContain("sha=" + head);
});

test("queue membership distinguishes a confirmed exit from an unreadable response", async () => {
  for (const [reply, expected] of [["true\n", true], ["false\n", false], ["null", undefined], ["", undefined]] as const) {
    expect(await queueMembership(prUrl, async (file, args) => {
      expect(file).toBe("gh");
      expect(args).toContain("number=31");
      expect(args.at(-1)).toBe(".data.repository.pullRequest.isInMergeQueue");
      return reply;
    })).toBe(expected);
  }
});

test("default queue depth refuses the ninth entry before reserving a slot", async () => {
  configure(merge, "auto");
  const { runner, state, writes } = fixture();
  state.queue = "MQ_main";
  let reserved = false;
  expect(await act(merge, runner, async () => { reserved = true; })).toMatchObject({
    allow: false, reason: "queue-full", why: "waiting for queue room (8/8)",
  });
  expect(reserved).toBe(false);
  expect(writes).toEqual([]);
});

test("merge on a base with a merge queue enqueues the gated head with gh pr merge --match-head-commit, and counts it only once the queue holds it", async () => {
  configure(merge, "auto");
  const { runner, state, writes } = fixture();
  state.queue = "MQ_main";
  state.queuedPages = "5\n2\n";
  expect(await act(merge, runner)).toMatchObject({ allow: true, output: "queued QUEUED" });
  expect(writes).toEqual([["gh", "pr", "merge", "31", "--repo", repo, "--match-head-commit", head]]);
  // gh can exit 0 without queueing: only the entry read back counts.
  state.queueEntry = "";
  await expect(act(merge, runner)).rejects.toThrow("PR was not queued (merge queue entry absent)");
  state.queueEntry = "UNMERGEABLE";
  await expect(act(merge, runner)).rejects.toThrow("merge queue entry UNMERGEABLE");
  expect(writes.filter(w => w.includes("PUT"))).toEqual([]);
});

test("the lowest open PR of a stack is queued through the asynchronous merge, pinned and without a bypass", async () => {
  configure(merge, "auto");
  const { runner, state, writes } = fixture();
  state.queue = "MQ_main";
  state.queuedPages = "2\n";
  state.bases = "main\nmain\n";
  state.asyncMerge = ["pending\tu-1\tMerge requested", "enqueued\t\tAdded to the merge queue"];
  expect(await act(merge, runner)).toMatchObject({ allow: true, output: "queued QUEUED" });
  expect(writes).toHaveLength(1);
  expect(writes[0]).toEqual(expect.arrayContaining([`repos/${repo}/pulls/31/merge-async`, "PUT", `sha=${head}`, "merge_action=merge_queue", "bypass_rules=false"]));
  state.asyncMerge = ["failed\t\tRequired check missing"];
  await expect(act(merge, runner)).rejects.toThrow("Required check missing");
});

test("a PR above another open one in a stack waits before a queue entry is spent, because merging it would land both", async () => {
  configure(merge, "auto");
  for (const queue of ["MQ_main", ""]) {
    const { runner, state, writes } = fixture();
    state.queue = queue;
    state.queuedPages = "2\n";
    state.bases = "fleet/parent\nmain\n";
    let reserved = false;
    expect(await act(merge, runner, async () => { reserved = true; })).toMatchObject({ allow: false, why: "stacked on fleet/parent, which must merge first" });
    expect(reserved).toBe(false);
    expect(writes).toEqual([]);
  }
});

test("a PR based on another PR's branch never merges into it, though GitHub names no stack", async () => {
  configure(merge, "auto");
  for (const [prs, why, landed = ""] of [["open\n", "stacked on fleet/parent, which must merge first"], ["closed\n", "based on fleet/parent, whose own PR is closed: retarget it"], ["closed\n", "based on fleet/parent, whose own PR is closed: retarget it", "2026-01-02T00:00:00Z\n"], ["merged\n", "based on fleet/parent, whose own PR is closed: retarget it", "2026-01-02T00:00:00Z\n"], ["closed\nmerged\n", "based on fleet/parent, whose own PR is closed: retarget it", "2026-01-02T00:00:00Z\n"]]) {
    const { runner, state, writes } = fixture();
    state.bases = "fleet/parent\n";
    state.basePrs = prs!;
    state.landed = landed;
    expect(await act(merge, runner)).toMatchObject({ allow: false, why });
    expect(writes).toEqual([]);
  }
  for (const change of [{ basePrs: "" }, { basePrs: "open\n", baseProtected: "true" }, { basePrs: "merged\n", landed: "2026-01-02T00:00:00Z\n" }]) {
    const { runner, state } = fixture();
    Object.assign(state, { bases: "develop\n" }, change);
    expect(await act(merge, runner)).toMatchObject({ allow: true, output: "merged" });
  }
});

test("an answer replies, then resolves its thread; a Codex review gets its reaction, and a reaction anywhere else stops before any write", async () => {
  configure(reply, "auto");
  const { runner, state, writes } = fixture();
  expect(await act({ ...reply, reaction: "THUMBS_UP" }, runner)).toMatchObject({ allow: true });
  expect(writes.map(w => w.find(a => a.startsWith("query="))!.split("(")[0])).toEqual(["query=mutation", "query=mutation", "query=mutation"]);
  expect(writes.map(w => w.at(-1))).toEqual([".data.addPullRequestReviewThreadReply.comment.url", ".data.resolveReviewThread.thread.isResolved", ".data.addReaction.reaction.content"]);
  expect(writes[2]).toEqual(expect.arrayContaining(["id=PRRC_1", "content=THUMBS_UP"]));
  writes.length = 0;
  expect(await act(reply, runner)).toMatchObject({ allow: true });
  expect(writes.map(w => w.at(-1))).toEqual([".data.addPullRequestReviewThreadReply.comment.url", ".data.resolveReviewThread.thread.isResolved"]);
  writes.length = 0;
  state.firstComment = "PRRC_2\tsome-person";
  await expect(act({ ...reply, reaction: "THUMBS_DOWN" }, runner)).rejects.toThrow("only on a Codex review thread");
  expect(writes).toEqual([]);
  await expect(act({ ...reply, reaction: "HEART" as never }, runner)).rejects.toThrow("Invalid reaction");
});

test("the policy CLI takes --react up|down on answer-review only", async () => {
  configure(reply, "auto");
  const error = console.error;
  const errors: string[] = [];
  console.error = (message: string) => errors.push(message);
  try {
    expect(await policyCli(["merge", prUrl, "--react", "up"])).toBe(2);
    expect(await policyCli(["answer-review", prUrl, threadId, body, "--react", "sideways"])).toBe(2);
    expect(await policyCli(["answer-review", prUrl, threadId, body, "--react"])).toBe(2);
  } finally { console.error = error; }
  expect(errors).toEqual(["--react goes only with answer-review", "--react takes up or down", "--react takes up or down"]);
});

test("act never edits a PR's title or body: every edit is refused before anything runs, and a correction is posted as a comment", async () => {
  configure(comment, "auto");
  const { runner, calls, writes } = fixture();
  for (const action of ["edit-pr", "update-pr", "edit", "edit-title", "edit-body", "retitle", "pr-edit"]) {
    await expect(act({ action, prUrl, title: "Better title", body: "Better body" } as unknown as Operation, runner))
      .rejects.toThrow(`Unknown action ${action}: Fleet never edits a PR's title or body; post a correction as a comment`);
  }
  expect(calls).toEqual([]);
  expect(await policyCli(["edit-pr", prUrl, "Better title", "Better body"])).toBe(2);
  // None of the actions act performs is an edit, and the only PATCH it sends closes an issue.
  expect((await import("../lib/policy")).actions).toEqual(["push", "open-pr", "answer-review", "request-review", "merge", "rerun", "comment", "open-issue", "close"]);
  const source = readFileSync(join(import.meta.dir, "../lib/act.ts"), "utf8");
  expect(source).not.toContain('"edit"');
  expect(source.split("\n").filter(line => line.includes('"PATCH"'))).toEqual([expect.stringContaining("repos/${repo}/issues/${number}`, \"-X\", \"PATCH\", \"-f\", \"state=closed\"")]);

  const correction = { action: "comment", issueUrl: prUrl, body: "Correction: the fix also covers an empty cart." } as const;
  expect(await act(correction, runner)).toMatchObject({ allow: true });
  expect(writes).toEqual([["gh", "api", "--hostname", "github.com", `repos/${repo}/issues/31/comments`, "-f", `body=${attribute(correction.body)}`, "--jq", ".html_url"]]);
});

test("no file in lib edits a PR's title or body around act's refusal, so none can while its CI or merge queue entry is in flight", () => {
  const lib = join(import.meta.dir, "../lib");
  const hits: string[] = [];
  for (const file of readdirSync(lib, { recursive: true }) as string[]) {
    if (!statSync(join(lib, file)).isFile()) continue;
    const lines = readFileSync(join(lib, file), "utf8").split("\n");
    lines.forEach((line, i) => {
      // A PR's number also addresses it as an issue, so issue edits and an issues PATCH carrying a title or body count too.
      const call = `${line}\n${lines[i + 1] ?? ""}`;
      if (/\b(?:pr|issue)["'`]?(?:\s*,\s*|\s+)["'`]?edit\b/.test(line) || /\bupdatePullRequest\b/.test(line) ||
          /\bPATCH\b/.test(line) && /pulls\/|\b(?:title|body)=/.test(call)) hits.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  expect(hits).toEqual([]);
});

test("every push is read back with git ls-remote: a branch GitHub shows at another commit stops push and open-pr before anything acts on it", async () => {
  for (const op of [push, open] as const) {
    configure(op, "auto");
    const { runner, calls, writes, state } = fixture();
    const pushedBranch = op.branch;
    state.lsRemote = [changed];
    expect(await act(op, runner)).toEqual({ allow: false, reason: "unverified", branch: pushedBranch, head, remote: changed,
      why: `${pushedBranch} on GitHub is at ${changed.slice(0, 12)} after pushing ${head.slice(0, 12)}` });
    expect(calls.at(-1)).toEqual(["git", "ls-remote", "--", url, `refs/heads/${pushedBranch}`]);
    expect(writes.filter(w => w[0] === "gh")).toEqual([]);
    state.lsRemote = [null];
    expect(await act(op, runner)).toMatchObject({ allow: false, reason: "unverified", remote: null, why: expect.stringContaining("is at no commit") });
    expect(writes.some(w => w.includes("create"))).toBe(false);
    expect(await act(op, runner)).toMatchObject({ allow: true });
    if (op.action === "open-pr") expect(writes.filter(w => w.includes("create"))).toHaveLength(1);
  }
});
