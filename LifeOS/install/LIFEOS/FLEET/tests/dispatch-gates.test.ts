import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenPr } from "../lib/gates";
import type { Unit } from "../lib/ledger";
import type { RepoOrchestration } from "../lib/orchestrate-config";

// After ./offline, so its stand-ins for modules this snapshot lacks are in place before dispatch-gates resolves them.
const { Ledger } = await import("../lib/ledger");
const { earlierPatch, overlapVerdict } = await import("../lib/dispatch-gates");
const { nextDispatches } = await import("../lib/orchestrator");

let dir: string;
const savedLifeos = process.env.LIFEOS_DIR;
beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".dispatch-gates-test-"));
  process.env.LIFEOS_DIR = dir;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (savedLifeos === undefined) delete process.env.LIFEOS_DIR;
  else process.env.LIFEOS_DIR = savedLifeos;
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();

/** A clone whose origin/main holds a.txt (20 lines) and b.txt, plus helpers for PR heads, patches and moving main. */
function clone() {
  const root = mkdtempSync(join(dir, "clone-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@localhost");
  writeFileSync(join(root, "a.txt"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  writeFileSync(join(root, "b.txt"), "b\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  git(root, "update-ref", "refs/remotes/origin/main", "main");
  const edit = (branch: string, from: string, line: number, value: string) => {
    git(root, "checkout", "-q", "-b", branch, from);
    const lines = readFileSync(join(root, "a.txt"), "utf8").split("\n");
    lines[line - 1] = value;
    writeFileSync(join(root, "a.txt"), lines.join("\n"));
    git(root, "commit", "-q", "-am", branch);
    const sha = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    return sha;
  };
  return {
    repo: { repo: "o/r", clone: root } as RepoOrchestration,
    pr: (number: number, branch: string, line: number, value: string): OpenPr =>
      ({ number, url: `https://github.com/o/r/pull/${number}`, headRef: branch, headSha: edit(branch, "main", line, value), files: ["a.txt"] }),
    patch: (line: number, value: string) => { edit(`cand-${line}`, "main", line, value); return git(root, "diff", "--binary", "main", `cand-${line}`) + "\n"; },
    moveMain: (line: number, value: string) => git(root, "update-ref", "refs/remotes/origin/main", edit(`main-${line}`, "origin/main", line, value)),
  };
}

/** A triaged unit expecting `files`, whose one earlier attempt reserved `reserved` and, given `patch`, handed it back. */
let runs = 0;
function unit(files: string[], o: { patch?: string; reserved?: string[] } = {}): Unit {
  const runId = `run-${++runs}`;
  if (o.patch !== undefined) {
    mkdirSync(join(dir, "MEMORY", "WORK", runId), { recursive: true });
    writeFileSync(join(dir, "MEMORY", "WORK", runId, "claude-run.patch"), o.patch);
  }
  return {
    key: "o/r#1", state: "triaged", changedAt: 0,
    triage: { verdict: "take", at: 0, evidence: { files } },
    attempts: [{ runId, host: "box", files: o.reserved ?? files, leaseMs: 1, route: { lane: "claude", tier: "high", why: "" }, startedAt: 0, leaseUntil: 0, outcome: "failed" }],
  } as unknown as Unit;
}
const reading = (prs: OpenPr[]) => ({ openPrs: async () => prs });

test("code carried over several builds is held by an open PR on a file only that code touches", async () => {
  const c = clone(), candidate = unit(["b.txt"]);
  const run = (runId: string, patch: string, builtOn: string[]) => {
    const at = join(dir, "MEMORY", "WORK", runId);
    mkdirSync(at, { recursive: true });
    writeFileSync(join(at, "claude-run.patch"), patch);
    writeFileSync(join(at, "orchestrator.json"), JSON.stringify({ runId, builtOn }));
    return join(at, "claude-run.patch");
  };
  const first = candidate.attempts[0]!;
  const one = run(first.runId, c.patch(18, "candidate"), []);
  candidate.attempts.push({ ...first, runId: first.runId + "-2" });
  const pr = c.pr(1, "feature/human", 3, "pr one");
  run(first.runId + "-2", "", [one]);
  expect(await overlapVerdict(candidate, c.repo, [], reading([pr]))).toMatchObject({ go: false, reason: expect.stringContaining("#1") });
  expect(await overlapVerdict(candidate, c.repo, [], reading([{ ...pr, files: ["c.txt"] }]))).toEqual({ go: true });
});

test("a unit whose earlier patch merges cleanly with an open PR on the same file is not held", async () => {
  const c = clone();
  const pr = c.pr(1, "feature/human", 3, "pr one");
  expect(await overlapVerdict(unit(["a.txt"], { patch: c.patch(18, "candidate") }), c.repo, [], reading([pr]))).toEqual({ go: true });
  expect(await overlapVerdict(unit(["a.txt"]), c.repo, [], reading([pr]))).toMatchObject({ go: false, reason: expect.stringContaining("#1") });
});

test("an open Fleet PR whose head merges cleanly with the unit's patch holds neither the verdict nor the ledger's reservation", async () => {
  const c = clone();
  const pr = c.pr(1, "fleet/one", 3, "pr one");
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  const take = (key: string) => ledger.triage(key, "take", { evidence: { prSearch: { command: "gh pr list", output: "none" },
    mainRead: { command: "git grep", output: "hit" }, files: ["a.txt"], doneCheck: "tests pass" } });
  const route = { lane: "claude", tier: "high", why: "test" };
  await take("o/r#1");
  await ledger.dispatch("o/r#1", { runId: "run-old", host: "box", files: ["a.txt"], leaseMs: 60_000, route });
  mkdirSync(join(dir, "MEMORY", "WORK", "run-old"), { recursive: true });
  writeFileSync(join(dir, "MEMORY", "WORK", "run-old", "claude-run.patch"), c.patch(18, "candidate"));
  await ledger.finish("o/r#1", "run-old", { type: "failed", reason: "worker stopped" });
  await take("o/r#2");
  await ledger.dispatch("o/r#2", { runId: "run-pr", host: "box", files: ["a.txt"], leaseMs: 60_000, route });
  await ledger.finish("o/r#2", "run-pr", { type: "pr-open", prUrl: pr.url, prHead: pr.headSha });
  const candidate = (await ledger.get("o/r#1"))!;
  expect(await overlapVerdict(candidate, c.repo, await ledger.conflicts("o/r#1", ["a.txt"]), reading([pr]))).toEqual({ go: true, clearOf: [pr.url] });
  await expect(ledger.dispatch("o/r#1", { runId: "run-unchecked", host: "box", files: ["a.txt"], leaseMs: 60_000, route })).rejects.toThrow("File conflict with o/r#2");
  const plan = await nextDispatches(ledger, 1, Date.now(), { repos: [c.repo], ...reading([pr]), tryDispatch: async (unit, stackOn, clearOf) => {
    await ledger.dispatch(unit.key, { runId: "run-new", host: "box", files: unit.triage.evidence!.files, leaseMs: 60_000, route,
      ...(stackOn && { stackOn: stackOn.prUrl }), ...(clearOf && { clearOf }) });
    return undefined;
  } });
  expect(plan.held).toEqual([]);
  expect(plan.units.map((u) => u.key)).toEqual(["o/r#1"]);
  expect((await ledger.get("o/r#1"))!.state).toBe("dispatched");
});

test("a build can reserve a lockfile shared with an adopted PR after the file check", async () => {
  const c = clone();
  const pr = { ...c.pr(2, "updates/tools", 3, "update tools"), files: ["tools/package.json", "bun.lock"] };
  const ledger = new Ledger(join(dir, "ledger.jsonl"));
  await ledger.adoptDependencyPr("o/r#2", { prUrl: pr.url, branch: pr.headRef, head: pr.headSha, files: pr.files });
  const files = ["app/package.json", "bun.lock"];
  const candidate = await ledger.triage("o/r#1", "take", { evidence: { prSearch: { command: "gh pr list", output: "none" },
    mainRead: { command: "git grep", output: "hit" }, files, doneCheck: "tests pass" } });
  const reserved = await ledger.conflicts(candidate.key, files);
  const verdict = await overlapVerdict(candidate, c.repo, reserved, reading([pr]));
  expect(verdict).toEqual({ go: true, clearOf: [pr.url] });
  if (!verdict.go) throw new Error(verdict.reason);
  const run = { runId: "build", host: "builder", files, leaseMs: 60_000 };
  await expect(ledger.dispatch(candidate.key, run)).rejects.toThrow("File conflict");
  expect((await ledger.dispatch(candidate.key, { ...run, clearOf: verdict.clearOf })).state).toBe("dispatched");
});

test("a unit whose change an open PR already carries is skipped, naming that PR", async () => {
  const c = clone();
  const pr = c.pr(7, "fleet/seven", 3, "same change");
  const got = await overlapVerdict(unit(["a.txt"], { patch: c.patch(3, "same change") }), c.repo, [], reading([pr]));
  expect(got).toEqual({ go: false, reason: "skipped: https://github.com/o/r/pull/7 already carries this change" });
});

test("an earlier patch on the same lines as one Fleet PR stacks on it; on a human PR's lines it holds", async () => {
  const c = clone();
  const fleet = c.pr(1, "fleet/one", 3, "pr one");
  const human = c.pr(2, "feature/human", 5, "pr two");
  expect(await overlapVerdict(unit(["a.txt"], { patch: c.patch(3, "candidate") }), c.repo, [], reading([fleet])))
    .toEqual({ go: true, stackOn: { prUrl: fleet.url, branch: "fleet/one", sha: fleet.headSha } });
  expect(await overlapVerdict(unit(["a.txt"], { patch: c.patch(5, "candidate") }), c.repo, [], reading([human])))
    .toMatchObject({ go: false, reason: expect.stringContaining("#2") });
});

test("a unit with no earlier patch keeps the file-overlap check", async () => {
  const c = clone();
  const fleet = c.pr(1, "fleet/one", 3, "pr one");
  expect(await overlapVerdict(unit(["a.txt"]), c.repo, [], reading([fleet]))).toMatchObject({ go: true, stackOn: { prUrl: fleet.url } });
  expect(await overlapVerdict(unit(["b.txt"]), c.repo, [], reading([fleet]))).toEqual({ go: true });
});

test("an earlier patch main has moved past falls back to the file-overlap check instead of failing dispatch", async () => {
  const c = clone();
  const patch = c.patch(3, "candidate");
  c.moveMain(3, "main moved");
  const human = c.pr(2, "feature/human", 18, "pr two");
  expect(await overlapVerdict(unit(["a.txt"], { patch }), c.repo, [], reading([human]))).toMatchObject({ go: false, reason: expect.stringContaining("#2") });
});

test("only a standalone patch from the current triage can clear shared files", () => {
  const c = clone();
  const take = unit(["a.txt"], { patch: c.patch(18, "candidate") });
  const attempt = take.attempts[0]!;
  expect(earlierPatch({ ...take, attemptsAtTriage: 1 })).toBeUndefined();
  expect(earlierPatch({ ...take, attempts: [{ ...attempt, stackOn: "https://github.com/example/shop/pull/7" }] })).toBeUndefined();
  expect(earlierPatch({ ...take, attempts: [{ ...attempt, batchKeys: [take.key, "o/r#2"] }] })).toBeUndefined();
});

test("a member sharing only the leader's files cannot inherit its clean patch verdict", async () => {
  const c = clone();
  const take = unit(["a.txt"], { patch: c.patch(18, "candidate") });
  const pr = c.pr(7, "feature/cart", 3, "different line");
  const members = [take, { ...take, key: "o/r#2" }];
  expect(await overlapVerdict(take, c.repo, [], reading([pr]))).toEqual({ go: true });
  expect(await overlapVerdict({ ...take, members }, c.repo, [], reading([pr])))
    .toMatchObject({ go: false, reason: expect.stringContaining("#7") });
});

test("a candidate widened past the files its earlier attempt reserved is not judged by that attempt's patch", () => {
  const c = clone();
  const patch = c.patch(18, "candidate");
  expect(earlierPatch(unit(["a.txt"], { patch }))).toBe(patch);
  expect(earlierPatch(unit(["a.txt", "b.txt"], { patch, reserved: ["a.txt"] }))).toBeUndefined();
  expect(earlierPatch(unit(["a.txt"], { patch: "" }))).toBeUndefined();
});
