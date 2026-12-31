import "./offline";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { ClosePlan } from "../lib/close-proof";
import type { Ledger as LedgerType, Outcome, Unit } from "../lib/ledger";
import { beforeCommand, proves, readyToClose, verifyCommand, type VerifyPlan } from "../lib/verify";

// The standalone Fleet snapshot omits the install path helpers. Every test supplies a ledger path.
const standalone = !existsSync(join(import.meta.dir, "../../TOOLS/Paths.ts"));
if (standalone) mock.module("../lib/roster", () => ({ lifeosDir: () => { throw new Error("Expected explicit ledger path"); } }));
const { Ledger, failBeforeRef } = await import("../lib/ledger");
const { answerFor, releaseFor } = await import("../lib/ruling");
const { releasedPaths, takeChange, TRIAGE_CODE } = await import("../lib/triage");

const key = "fleet/worker#1";
const other = "fleet/worker#2";
const run = { runId: "run-1", host: "host-a", files: ["src/a.ts", "src/b.ts"], leaseMs: 100 };
const pr = { type: "pr-open", prUrl: "https://github.com/fleet/worker/pull/7" } as const;
const keys = (units: Unit[]) => units.map(unit => unit.key);

let dir: string;
let path: string;
let now: number;
let ledger: LedgerType;
let reports: string[];

beforeEach(() => {
  dir = mkdtempSync(join(import.meta.dir, ".ledger-test-"));
  path = join(dir, "events.jsonl");
  now = 1000;
  reports = [];
  ledger = new Ledger(path, { now: () => now, onCorrupt: message => reports.push(message) });
});

afterEach(() => {
  rmSync(dir, { recursive: true });
});

test("a fail-before waiver needs a verified ruling for that unit and survives replay and re-triage without resuming it", async () => {
  await ledger.triage(key, "take");
  await ledger.triage(other, "take");
  await ledger.ask(key, "shipping", "Include shipping?");
  const quote = "ok if it's just that one pr sure";
  const ref = failBeforeRef(key);
  const verified = answerFor(ref, quote, [{ kind: "transcript", role: "user", text: quote }]);
  const isa = answerFor(ref, quote, [{ kind: "isa", text: quote }]);
  if (!verified.ok || !isa.ok) throw Error("expected verified sources");
  const before = readFileSync(path);
  await expect(ledger.waiveFailBefore(key, { ...verified.ruling })).rejects.toThrow();
  await expect(ledger.waiveFailBefore(other, verified.ruling)).rejects.toThrow();
  await expect(ledger.waiveFailBefore(key, isa.ruling)).rejects.toThrow();
  expect(readFileSync(path)).toEqual(before);
  await ledger.waiveFailBefore(key, verified.ruling);
  const at = now++;
  await ledger.triage(key, "take");
  const replay = new Ledger(path);
  expect(await replay.get(key)).toMatchObject({ failBeforeWaiver: { quote, source: "transcript", at }, parked: [{ ref: "shipping" }] });
  expect((await replay.get(other))?.failBeforeWaiver).toBeUndefined();
  expect(reports).toEqual([]);
});

test("quality placement survives replay, holds the build's files and rejects stale collectors", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  const first = { runId: "quality-one", host: "box-a", head: "a".repeat(40), baseSha: "b".repeat(40) };
  await ledger.quality(key, run.runId, undefined, first);
  const replay = new Ledger(path, { now: () => now });
  expect((await replay.get(key))?.attempts).toMatchObject([{ runId: run.runId, quality: first }]);
  expect(keys(await replay.conflicts(other, run.files))).toEqual([key]);
  const next = { ...first, runId: "quality-two", host: "box-b" };
  await expect(replay.quality(key, run.runId, undefined, next)).rejects.toThrow("Quality run changed");
  await replay.quality(key, run.runId, first.runId, next);
  await expect(ledger.quality(key, run.runId, first.runId, null)).rejects.toThrow("Quality run changed");
  expect((await ledger.get(key))?.attempts[0]?.quality).toEqual({ ...next, retried: true });
  await ledger.quality(key, run.runId, next.runId, null);
  expect((await replay.get(key))?.attempts[0]?.quality).toBeUndefined();
  expect(reports).toEqual([]);
});

test("adoption reserves files without inventing a build, and only the current PR can be repaired", async () => {
  const id = "fleet/worker#7";
  const update = { prUrl: pr.prUrl, head: "a".repeat(40), branch: "deps/tools", files: ["tools/package.json"] };
  await expect(ledger.adoptDependencyPr(key, update)).rejects.toThrow("URL");
  await ledger.adoptDependencyPr(id, update);
  const replay = new Ledger(path, { now: () => now });
  expect(await replay.due()).toMatchObject([{ key: id, state: "pr-open", need: "babysit", dependencyPr: update, attempts: [] }]);
  expect(keys(await replay.conflicts(key, update.files))).toEqual([id]);
  const repair = { ...run, prRepair: { ...update, checks: ["build"], threadIds: [] } };
  await expect(replay.dispatch(id, run)).rejects.toThrow("cannot be dispatched");
  await expect(replay.dispatch(id, { ...repair, prRepair: { ...repair.prRepair, head: "b".repeat(40) } })).rejects.toThrow("changed");
  await replay.dispatch(id, repair);
  await expect(replay.adoptDependencyPr(id, update)).rejects.toThrow("dispatched");
  await replay.finish(id, run.runId, pr);
  await expect(replay.dispatch(id, { ...repair, runId: "again" })).rejects.toThrow("already placed");
  expect((await ledger.get(id))?.attempts).toMatchObject([{ files: update.files, prUrl: pr.prUrl }]);
  expect(reports).toEqual([]);
});

test("the principal's adoption keys by an issue in the PR's repo, keeps the issue's history and survives replay", async () => {
  const update = { prUrl: pr.prUrl, head: "a".repeat(40), branch: "feature/cart", files: ["src/a.ts"], principal: true as const };
  await expect(ledger.adoptDependencyPr("other/repo#1", update)).rejects.toThrow("URL");
  await expect(ledger.adoptDependencyPr(key, { ...update, principal: undefined })).rejects.toThrow("URL");
  await ledger.triage(key, "blocked", { reason: "vague", attempt: { command: "gh issue view 1", output: "no done check" } });
  await ledger.adoptDependencyPr(key, update, `${pr.prUrl} hold label on-hold`);
  expect(await ledger.get(key)).toMatchObject({ state: "held", note: { reason: `${pr.prUrl} hold label on-hold`, prUrl: pr.prUrl } });
  await ledger.adoptDependencyPr(key, update);
  await expect(ledger.adoptDependencyPr(key, { ...update, prUrl: "https://github.com/fleet/worker/pull/8" })).rejects.toThrow("cannot be adopted");
  await expect(ledger.adoptDependencyPr(key, { ...update, principal: undefined, prUrl: "https://github.com/fleet/worker/pull/1" })).rejects.toThrow("cannot be adopted");
  const replay = new Ledger(path, { now: () => now });
  expect(await replay.get(key)).toMatchObject({ state: "pr-open", dependencyPr: update, triage: { verdict: "take" } });
  expect(keys(await replay.conflicts(other, update.files))).toEqual([key]);
  await replay.reconcile(key, "held", { reason: "Merged PR awaiting verification", prUrl: pr.prUrl });
  await replay.triage(key, "take");
  expect((await replay.get(key))?.dependencyPr).toBeUndefined();
  expect(reports).toEqual([]);
});

test("a build keeps each check's head rerun through replay, on a failure and on an opened PR", async () => {
  const flaky = ["apps/shop/scripts/upgrade-local-copy.test.ts", "apps/shop/scripts/schema-drift-check.test.ts"];
  const ran = { command: "fleet-check test @ apps/shop", files: flaky, outcome: "pass", failing: [], ms: 9000 };
  const reason = "Fleet's checks did not pass (fail: fleet-check test @ apps/shop fail)";
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  const before = readFileSync(path);
  for (const headReruns of [[], [{ ...ran, files: [] }], [{ ...ran, ms: -1 }], [{ command: "fleet-check test", skipped: "" }], [{ ...ran, command: " " }]])
    await expect(ledger.finish(key, run.runId, { type: "failed", reason, headReruns: headReruns as never })).rejects.toThrow(/head rerun|command/);
  expect(readFileSync(path)).toEqual(before);
  const broke = { ...ran, outcome: "fail", failing: flaky.slice(0, 1) };
  await ledger.finish(key, run.runId, { type: "failed", reason, headReruns: [broke, { command: "fleet-check lint", skipped: "no time left for a head rerun" }] });
  await ledger.triage(key, "take");
  await ledger.dispatch(key, { ...run, runId: "run-2" });
  await ledger.finish(key, "run-2", { ...pr, partialChecks: true, headReruns: [ran] });
  const [failedRun, opened] = (await new Ledger(path).get(key))!.attempts;
  expect(failedRun!.headReruns).toEqual([broke, { command: "fleet-check lint", skipped: "no time left for a head rerun" }]);
  expect(opened).toMatchObject({ outcome: "pr-open", partialChecks: true, headReruns: [ran] });
});

test("a failed build keeps each failed check's output tail through replay, cut to its end", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  const reason = "Fleet's checks did not pass (fail: fleet-check test fail); failing test files: scripts/upgrade.test.ts";
  const before = readFileSync(path);
  await expect(ledger.finish(key, run.runId, { type: "failed", reason, failedChecks: [{ command: " ", output: "x" }] })).rejects.toThrow("command");
  await expect(ledger.finish(key, run.runId, { type: "failed", reason, failedChecks: [] })).rejects.toThrow("failed checks");
  expect(readFileSync(path)).toEqual(before);
  const tail = "é" + "x".repeat(5000) + "\n Test Files  1 failed | 72 passed (73)";
  await ledger.finish(key, run.runId, { type: "failed", reason, failedChecks: [{ command: "fleet-check test fail", output: tail }] });
  const [kept] = (await new Ledger(path).get(key))!.attempts[0]!.failedChecks!;
  expect(kept!.command).toBe("fleet-check test fail");
  expect(Buffer.byteLength(kept!.output)).toBe(4096);
  expect(kept!.output.endsWith("Test Files  1 failed | 72 passed (73)")).toBe(true);
  expect((await ledger.get(key))!.attempts[0]!.reason).toBe(reason);
});

test("retry records the reason and starts a new dispatch budget without losing triage or attempts", async () => {
  await ledger.triage(key, "take", { reason: "Fix checkout", rank: 2 });
  await ledger.dispatch(key, run);
  const failed = await ledger.finish(key, run.runId, { type: "failed", reason: "staging failed", escalate: true });
  const reason = "Staging fixed on the builder";
  const before = readFileSync(path);
  await expect(ledger.retry(key, "  ")).rejects.toThrow("reason");
  expect(readFileSync(path)).toEqual(before);
  now++;
  await ledger.retry(key, reason);
  expect(JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!)).toEqual({ type: "retry", key, at: now, reason });
  const replay = new Ledger(path, { now: () => now });
  const queued = await replay.get(key);
  expect(queued).toMatchObject({ state: "triaged", changedAt: now, triage: failed.triage, attempts: failed.attempts, attemptsAtTriage: 1 });
  expect(queued?.note).toBeUndefined();
  await expect(replay.dispatch(key, run)).rejects.toThrow("Duplicate runId");
  await replay.dispatch(key, { ...run, runId: "run-2" });
  expect((await ledger.get(key))?.attempts).toHaveLength(2);
});

test("replay keeps the latest retry time across fresh triage", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  const reason = "Staging unavailable";
  await ledger.finish(key, run.runId, { type: "failed", reason, escalate: "advisor" });
  await ledger.recordAdvice(key, "staging", "Retry staging?", "retry");
  now++;
  await ledger.continueEscalation(key, "staging", reason, "retry");
  expect((await ledger.get(key))?.lastRetryAt).toBe(now);

  await ledger.dispatch(key, { ...run, runId: "run-2" });
  await ledger.finish(key, "run-2", { type: "failed", reason, escalate: true });
  now++;
  await ledger.retry(key, "Staging restored");
  const retriedAt = now;
  now++;
  await ledger.triage(key, "take");
  expect(await new Ledger(path).get(key)).toMatchObject({ lastRetryAt: retriedAt, changedAt: now });
});

test("retry refuses unknown, queued, in-flight and terminal units without recording a change", async () => {
  const refused = async (id: string) => {
    const before = readFileSync(path);
    await expect(ledger.retry(id, "Try again")).rejects.toThrow();
    expect(readFileSync(path)).toEqual(before);
  };
  await ledger.triage(key, "take");
  await refused(other);
  await refused(key);
  await ledger.dispatch(key, run);
  await refused(key);
  await ledger.finish(key, run.runId, pr);
  await refused(key);
  await ledger.reconcile(key, "merged", { reason: "merged upstream" });
  await refused(key);
  await ledger.triage(other, "take");
  await ledger.reconcile(other, "closed", { reason: "closed upstream" });
  await refused(other);
});

test("retry refuses a partial hold or repair count and accepts the pass cap before escalation", async () => {
  const head = "a".repeat(40);
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  await ledger.babysit(key, pr.prUrl, head, 3, "PR checkout failed", true);
  const refused = async () => {
    const before = readFileSync(path);
    await expect(ledger.retry(key, "Try again")).rejects.toThrow(`${key} is in flight`);
    expect(readFileSync(path)).toEqual(before);
  };
  await refused();
  const prRepair = { prUrl: pr.prUrl, head, branch: "feature", checks: ["tests"], threadIds: [] };
  for (let passes = 1; passes <= 3; passes++) {
    const runId = `repair-${passes}`;
    await ledger.dispatch(key, { ...run, runId, prRepair });
    const unit = await ledger.finish(key, runId, { ...pr, reason: "checkout failed" });
    expect(unit.prStall).toEqual({ head, passes });
    if (passes < 3) await refused();
  }
  expect((await ledger.retry(key, "Checkout restored")).prStall).toBeUndefined();
  expect(ledger.peek()[0]?.prStall).toBeUndefined();
  expect(reports).toEqual([]);
});

test("replay honors a retry that reset a partial count before retries recorded a limit", async () => {
  const head = "a".repeat(40);
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  await ledger.babysit(key, pr.prUrl, head, 3, "PR checkout failed", true);
  appendFileSync(path, JSON.stringify({ key, type: "retry", at: now, reason: "Checkout restored" }) + "\n");
  expect(ledger.peek()[0]?.prStall).toBeUndefined();
  expect(reports).toEqual([]);
});

test("retry clears an open PR stall across replay and never interrupts a live repair", async () => {
  const head = "a".repeat(40);
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  const repair = { ...run, runId: "repair", prRepair: { prUrl: pr.prUrl, head, branch: "feature", checks: ["tests"], threadIds: [] } };
  await ledger.dispatch(key, repair);
  await ledger.finish(key, repair.runId, { ...pr, reason: "checkout failed" });
  const reason = "required CI failed: tests";
  await ledger.babysit(key, pr.prUrl, head, 1, reason);
  const held = await ledger.stallPr(key, { prUrl: pr.prUrl, head, reason, key: reason, since: now });
  await expect(ledger.dispatch(key, { ...repair, runId: "next" })).rejects.toThrow("waits for a new head");
  await ledger.retry(key, "Checkout restored");
  const replay = new Ledger(path, { now: () => now });
  const resumed = (await replay.get(key))!;
  expect(resumed).toMatchObject({ state: "pr-open", attempts: held.attempts, prStallsPosted: held.prStallsPosted });
  expect(resumed.prStall).toBeUndefined();
  expect(resumed.prStalled).toBeUndefined();
  await replay.dispatch(key, { ...repair, runId: "next" });
  await expect(replay.retry(key, "Still running")).rejects.toThrow("in flight");
  expect(reports).toEqual([]);
});

test("retry clears a timed PR stall alone and cannot bypass a pending question", async () => {
  const head = "a".repeat(40), reason = "waiting for reviews";
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  const hold = { prUrl: pr.prUrl, head, reason, key: reason, since: now };
  await ledger.stallPr(key, hold);
  expect((await ledger.retry(key, "Reviews arrived")).prStalled).toBeUndefined();
  await ledger.stallPr(key, hold);
  await ledger.ask(key, "review", "Request another review?");
  await expect(ledger.retry(key, "Reviews arrived")).rejects.toThrow("Waiting for the principal");
  expect((await ledger.get(key))?.prStalled).toMatchObject(hold);
});

test("replay reports the original re-adopt line when the next event cannot confirm it", async () => {
  const id = "example/shop#7";
  const update = { prUrl: "https://github.com/example/shop/pull/7", head: "a".repeat(40), branch: "deps/tools", files: run.files };
  await ledger.adoptDependencyPr(id, update);
  await ledger.dispatch(id, { ...run, prRepair: { ...update, checks: ["tests"], threadIds: [] } });
  const head = "b".repeat(40);
  const append = (event: object) => appendFileSync(path, JSON.stringify({ key: id, at: now, ...event }) + "\n");
  append({ type: "adopt", pr: { ...update, head } });
  now += run.leaseMs + 1;
  append({ type: "babysit", head, prUrl: update.prUrl, reason: "tests", limit: 0 });
  expect(ledger.peek()[0]).toMatchObject({ state: "dispatched", dependencyPr: update });
  expect(reports).toEqual([
    expect.stringContaining(`${path}:3: skipping corrupt ledger line`),
    expect.stringContaining(`${path}:4: skipping corrupt ledger line (Error: Invalid PR stall limit)`),
  ]);
  append({ type: "adopt", pr: { ...update, head } });
  append({ type: "reclaim", runId: run.runId });
  reports.length = 0;
  expect(ledger.peek()[0]).toMatchObject({ state: "dispatched", dependencyPr: update, attempts: [{ lastHeartbeatAt: now }] });
  expect(reports).toHaveLength(3);
  expect(reports[2]).toContain(`${path}:5: skipping corrupt ledger line`);
});

test("replay resumes an adopted head observed after an expired repair with a missing finish", async () => {
  const id = "owner/name#7";
  const update = { prUrl: "https://github.com/owner/name/pull/7", head: "a".repeat(40), branch: "deps/tools", files: run.files };
  await ledger.adoptDependencyPr(id, update);
  await ledger.dispatch(id, { ...run, prRepair: { ...update, checks: ["tests"], threadIds: [] } });
  const head = "b".repeat(40), prUrl = update.prUrl;
  await expect(ledger.adoptDependencyPr(id, { ...update, head })).rejects.toThrow("dispatched");
  appendFileSync(path, JSON.stringify({ key: id, at: now + 1, type: "adopt", pr: { ...update, head } }) + "\n");
  expect(ledger.peek()[0]?.state).toBe("dispatched");
  const warning = expect.stringContaining(`${path}:3: skipping corrupt ledger line`);
  expect(reports.splice(0)).toEqual([warning]);
  await expect(ledger.retry(id, "Repair still active")).rejects.toThrow("in flight");
  expect(reports.splice(0)).toEqual([warning]);
  now += run.leaseMs + 1;
  const reason = "required CI completed without running: tests (skipped)";
  for (const event of [
    { type: "babysit", limit: 1, reason, hold: true, holdKey: "skipped:tests" },
    { type: "pr-ci-passed" },
    { type: "pr-stalled", hold: { prUrl, head, key: "old", reason: "PR placement waits for a new head", since: now } },
  ]) appendFileSync(path, JSON.stringify({ key: id, at: now, prUrl, head, ...event }) + "\n");
  expect(ledger.peek()[0]).toMatchObject({ state: "pr-open", dependencyPr: { head }, prCiPassed: { head },
    prStall: { holdReason: reason }, prStalled: { head } });
  await ledger.retry(id, "Tests passed");
  expect(ledger.peek()[0]?.prStall).toBeUndefined();
  expect(reports).toEqual([]);
});

test("retry restores an adopted PR reservation immediately and retires the parked repair's run ID", async () => {
  const id = "fleet/worker#7";
  const update = { prUrl: pr.prUrl, head: "a".repeat(40), branch: "deps/tools", files: ["tools/package.json"] };
  await ledger.adoptDependencyPr(id, update);
  const repair = { ...run, prRepair: { ...update, checks: ["build"], threadIds: ["T"] } };
  await ledger.dispatch(id, repair);
  const parked = await ledger.finish(id, run.runId, { type: "parked", question: "Use the new API?" });
  await ledger.retry(id, "The new API is available");
  const replay = new Ledger(path, { now: () => now });
  expect(await replay.due()).toMatchObject([{ key: id, state: "pr-open", need: "babysit", dependencyPr: update, attempts: parked.attempts }]);
  expect(keys(await replay.conflicts(key, update.files))).toEqual([id]);
  await expect(replay.heartbeat(id, run.runId)).rejects.toThrow("No current run");
  await replay.dispatch(id, { ...repair, runId: "run-2" });
  const failed = await replay.finish(id, "run-2", { type: "failed", reason: "staging failed", escalate: true });
  await replay.retry(id, "Builder fixed");
  const closed = await ledger.reconcile(id, "closed", { reason: "closed upstream" });
  expect(closed.attempts).toEqual(failed.attempts);
  expect(reports).toEqual([]);
});

test("retry leaves unrelated principal questions and refused actions in force", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { type: "parked", question: "Use the new API?" });
  await ledger.ask(key, "shipping", "Include shipping?");
  await ledger.refuse(key, { fingerprint: "push", action: "push", reason: "protected branch" });
  await ledger.retry(key, "API now available");
  expect((await ledger.get(key))?.parked?.map(p => p.ref)).toEqual(["shipping", "push"]);
  await expect(ledger.dispatch(key, { ...run, runId: "run-2" })).rejects.toThrow("parked");
});

test("confirming an old link preserves a failed run across replay and rejects a different PR or test", async () => {
  const files = ["apps/web/cart.test.ts"];
  const sha = "c".repeat(40);
  await ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files, doneCheck: "Run cart regression" } });
  await ledger.dispatch(key, { ...run, files, verifySha: sha });
  const failed = await ledger.finish(key, run.runId, { type: "verification", proof: { status: "fail", sha, reason: "missing result", checks: [] } });
  now++;
  await expect(ledger.confirmLink(key, pr.prUrl + "0", files)).rejects.toThrow("plan changed");
  await expect(ledger.confirmLink(key, pr.prUrl, ["apps/api/cart.test.ts"])).rejects.toThrow("plan changed");
  await ledger.confirmLink(key, pr.prUrl, files);
  const replay = await new Ledger(path).get(key);
  expect(replay).toMatchObject({ state: "blocked", changedAt: failed.changedAt, attempts: failed.attempts, note: failed.note,
    triage: { at: failed.triage.at, evidence: { verifySource: "explicit-pr" } } });
  expect(reports).toEqual([]);
});

test("an old package proof replays across the digest upgrade but cannot be submitted today", async () => {
  const sha = "a".repeat(40);
  const first = "web/cart.test.mjs", second = "api/tax.test.ts", files = [first, second];
  const plan: VerifyPlan = { sha, targets: { [first]: { dir: "web", runner: "node" }, [second]: { dir: "api", runner: "jest" } } };
  await ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files, doneCheck: "Verify both apps", verifyPlan: plan } });
  await ledger.dispatch(key, { ...run, files, verifySha: sha });
  const old = { command: "(cd web && node --test ./cart.test.mjs)", exit: 0, output: "1 pass, 0 fail, 0 cancelled, 0 skipped, 0 todo" };
  const outcome: Outcome = { type: "verification", proof: { status: "pass", sha, checks: [old] }, nextRunId: "api" };
  await expect(ledger.finish(key, run.runId, outcome)).rejects.toThrow("Missing passing test evidence");
  appendFileSync(path, JSON.stringify({ type: "finish", key, at: now, runId: run.runId, outcome }) + "\n");
  const current = { command: verifyCommand(second, plan), exit: 0, output: "1 passed", reportedFile: second };
  const greenOnly: Outcome = { type: "verification", proof: { status: "pass", sha, checks: [current] } };
  await expect(ledger.finish(key, "api", greenOnly)).rejects.toThrow("fail-before");
  appendFileSync(path, JSON.stringify({ type: "finish", key, at: now, runId: "api", outcome: greenOnly, verifyFormat: "digest" }) + "\n");
  await expect(ledger.ask(key, "old-close", "Close?", "close")).rejects.toThrow("deployment");
  expect(ledger.peek()[0]).toMatchObject({ state: "verified", attempts: [{ verification: { checks: [old, current] } }] });
  expect(reports).toEqual([]);
});

test("only the reserved successor can complete an interleaved package plan on its original SHA", async () => {
  const sha = "a".repeat(40);
  const files = ["apps/app-a/a.test.ts", "apps/app-c/b.test.ts", "apps/app-a/c.test.ts"];
  const plan: VerifyPlan = { sha, close: { proofVersion: 3, proofClass: "logic", need: "fail-before", deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, fix: "d".repeat(40), workers: ["shop"],
    paths: ["cart.ts", ...files], locations: {} }, targets: Object.fromEntries(files.map(file =>
    [file, { dir: file.slice(0, file.lastIndexOf("/")), runner: "bun" }])) };
  await ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files, doneCheck: "Verify both apps", verifySource: "explicit-pr", verifyPlan: plan } });
  await ledger.dispatch(key, { ...run, files, verifySha: sha });
  const check = (i: number) => ({ command: verifyCommand(files[i]!, plan), exit: 0, output: "1 pass",
    before: { command: beforeCommand(files[i]!, plan), exit: 1, output: "1 fail", assertions: 1 } });
  const first = { status: "pass" as const, sha, checks: [check(0), check(2)] };
  const second = { status: "pass" as const, sha, checks: [check(1)] };
  const advance = (nextRunId?: string) => ledger.finish(key, run.runId, { type: "verification", proof: first, nextRunId });
  await expect(advance()).rejects.toThrow("Missing package");
  await expect(advance(run.runId)).rejects.toThrow("Duplicate runId");
  await advance("router");
  await expect(advance("other")).rejects.toThrow("No current run");
  await expect(ledger.finish(key, "router", { type: "verification", proof: first })).rejects.toThrow("Missing passing");
  await expect(ledger.finish(key, "router", { type: "verification", proof: { ...second, sha: "b".repeat(40) } })).rejects.toThrow("Invalid verification");
  expect(ledger.peek()[0]!.attempts[0]!.verification).toBeUndefined();
  await ledger.finish(key, "router", { type: "verification", proof: second });
  const replay = new Ledger(path).peek()[0]!;
  expect(replay.state).toBe("verified");
  expect(replay.attempts[0]!.packageRuns).toEqual([
    { ...first, runId: run.runId, packageDir: "apps/app-a" },
    { ...second, runId: "router", packageDir: "apps/app-c" },
  ]);
  expect(proves(files, replay.attempts[0]!.verification!.checks, plan)).toBe(true);
  const events = readFileSync(path, "utf8").trim().split("\n");
  writeFileSync(path, events.map(line => line.includes("nextRunId") ? line.replace(sha, "b".repeat(40)) : line).join("\n") + "\n");
  expect(ledger.peek()[0]!.state).toBe("dispatched");
  expect(reports.splice(0)).toEqual([expect.stringContaining("Invalid verification result"), expect.stringContaining("No current run router")]);
  // A lost handoff cannot turn the last event into a stand-alone pass.
  writeFileSync(path, events.filter(line => !line.includes("nextRunId")).join("\n") + "\n");
  expect(ledger.peek()[0]!.state).toBe("dispatched");
  expect(reports).toEqual([expect.stringContaining("No current run router")]);
});

test("take is due immediately, persists across instances and creates a private append-only log", async () => {
  expect(await ledger.get(key)).toBeUndefined();
  await ledger.triage(key, "take", { reason: "Ready for review" });
  const original = readFileSync(path, "utf8");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(keys(await ledger.due(now))).toEqual([key]);
  await ledger.triage(other, "take");
  const contents = readFileSync(path, "utf8");
  expect(contents.startsWith(original)).toBe(true);
  expect(contents.split("\n")).toHaveLength(3);
  const reopened = new Ledger(path);
  expect(keys(await reopened.list())).toEqual([key, other]);
  expect(await reopened.get(key)).toMatchObject({
    state: "triaged", triage: { verdict: "take", reason: "Ready for review" }, attempts: [],
  });
});

test("skip and blocked require reasons and blocked needs a recorded attempt", async () => {
  await expect(ledger.triage(key, "skip")).rejects.toThrow("reason");
  await expect(ledger.triage(key, "blocked", { reason: "  " })).rejects.toThrow("reason");
  await expect(ledger.triage(key, "blocked", { reason: "Build failed" })).rejects.toThrow("attempt");
  await expect(ledger.triage(key, "blocked", {
    reason: "Build failed", attempt: { command: "", output: "" },
  })).rejects.toThrow("command");
  expect(await ledger.list()).toEqual([]);
  await ledger.triage(key, "skip", { reason: "Duplicate" });
  expect((await ledger.get(key))?.state).toBe("skipped");
  expect(await ledger.due(now)).toEqual([]);
  await expect(ledger.triage(key, "take")).rejects.toThrow("terminal");
});

test("blocked evidence is capped at 4096 UTF-8 bytes on disk and re-triage unblocks the unit", async () => {
  const prefix = "界".repeat(1365);
  await ledger.triage(key, "blocked", {
    reason: "Tests failed", attempt: { command: "bun test", output: prefix + "界\nmore" },
  });
  const unit = await ledger.get(key);
  expect(unit?.state).toBe("blocked");
  expect(unit?.triage.attempt).toEqual({ command: "bun test", output: prefix });
  expect(JSON.parse(readFileSync(path, "utf8")).attempt.output).toBe(prefix);
  expect(await ledger.due(now)).toMatchObject([{ key, state: "blocked" }]);
  await expect(ledger.dispatch(key, run)).rejects.toThrow("blocked");
  await ledger.triage(key, "take");
  expect(keys(await ledger.due(now))).toEqual([key]);
});

test("heartbeat renews from the heartbeat time, and a live lease is never due", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  expect((await ledger.get(key))?.state).toBe("dispatched");
  expect(await ledger.due(1099)).toEqual([]);
  now = 1080;
  await ledger.heartbeat(key, run.runId);
  expect(await ledger.due(1100)).toEqual([]);
  expect(await ledger.due(1179)).toEqual([]);
  expect(keys(await ledger.due(1180))).toEqual([key]);
  expect((await ledger.get(key))?.attempts).toEqual([
    { ...run, startedAt: 1000, lastHeartbeatAt: 1080, leaseUntil: 1180 },
  ]);
  await expect(ledger.dispatch(key, { ...run, files: [], runId: "run-2" })).rejects.toThrow("dispatched");
  await expect(ledger.triage(key, "skip", { reason: "Duplicate" })).rejects.toThrow("in flight");
});

test("expired attempts retain files until abandoned and stale workers cannot finish", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  now += run.leaseMs;
  expect(await new Ledger(path).due(now)).toMatchObject([{ key, stale: run.runId }]);
  expect(keys(await ledger.conflicts(key, run.files))).toEqual([key]);
  await expect(ledger.heartbeat(key, run.runId)).rejects.toThrow("live lease");
  await expect(ledger.dispatch(key, { ...run, runId: "run-2", files: ["other"] })).rejects.toThrow("dispatched");
  await expect(ledger.triage(key, "take")).rejects.toThrow("in flight");
  await ledger.triage(other, "take");
  await expect(ledger.dispatch(other, run)).rejects.toThrow(key);
  await expect(ledger.dispatch(other, { ...run, files: [] })).rejects.toThrow(key);
  await expect(ledger.abandon(key, "wrong", "stopped")).rejects.toThrow("current run");
  await expect(ledger.abandon(key, run.runId, " ")).rejects.toThrow("reason");
  await ledger.abandon(key, run.runId, "worker stopped");
  expect((await new Ledger(path).get(key))?.attempts[0]).toMatchObject({
    outcome: "abandoned", reason: "worker stopped", finishedAt: now,
  });
  await expect(ledger.finish(key, run.runId, pr)).rejects.toThrow("current run");
  expect(keys(await ledger.due())).toEqual([key, other]);
  await ledger.triage(other, "skip", { reason: "Duplicate" });
  await expect(ledger.dispatch(key, run)).rejects.toThrow("Duplicate runId");
  await ledger.dispatch(key, { ...run, runId: "run-2", files: ["src/c.ts"] });
  await expect(ledger.finish(key, run.runId, "merged")).rejects.toThrow("current run");
  await expect(ledger.heartbeat(key, run.runId)).rejects.toThrow("current run");
  expect(await ledger.due(now)).toEqual([]);
  expect(await ledger.conflicts(key, run.files)).toEqual([]);
  expect((await ledger.get(key))?.attempts.map(a => a.runId)).toEqual(["run-1", "run-2"]);
});

test("late finishes cannot release an expired dispatch or its successor's reservation", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  now += run.leaseMs;
  const before = readFileSync(path, "utf8");
  for (const outcome of [{ type: "failed", reason: "late" }, pr, "merged"] as const) {
    await expect(ledger.finish(key, run.runId, outcome)).rejects.toThrow("live lease");
    now++;
  }
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(await ledger.due()).toMatchObject([{ key, stale: run.runId }]);
  expect(keys(await ledger.conflicts(other, run.files))).toEqual([key]);
  await ledger.abandon(key, run.runId, "worker stopped");
  await ledger.dispatch(key, { ...run, runId: "replacement" });
  await expect(ledger.finish(key, run.runId, "closed")).rejects.toThrow("current run");
  const [holder] = await new Ledger(path).conflicts(other, run.files);
  expect(holder.attempts.at(-1)?.runId).toBe("replacement");
});

test("a build failure and its escalation are bounded on disk at UTF-8 boundaries", async () => {
  const reason = "build failed " + "⚠".repeat(5000);
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { type: "failed", reason });
  await ledger.escalate(key, reason);
  const events = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
  for (const summary of [events[2].outcome.reason, events[3].reason]) {
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(4096);
    expect(summary.startsWith("build failed ")).toBe(true);
    expect(summary.includes("�")).toBe(false);
  }
});

test("a failed attempt is due immediately and its reason survives a successful retry", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  now++;
  await ledger.finish(key, run.runId, { type: "failed", reason: "Build failed" });
  expect(keys(await ledger.due(now))).toEqual([key]);
  expect(await ledger.conflicts(key, run.files)).toEqual([]);
  await ledger.dispatch(key, { runId: "run-2", host: "host-b", leaseMs: 200 });
  expect(await ledger.due(now)).toEqual([]);
  await ledger.finish(key, "run-2", { type: "merged" });
  const [unit] = await new Ledger(path).list();
  expect(unit.state).toBe("merged");
  expect(unit.attempts).toHaveLength(2);
  expect(unit.attempts[0]).toMatchObject({ ...run, outcome: "failed", reason: "Build failed", finishedAt: now });
  expect(unit.attempts[1]).toMatchObject({ runId: "run-2", files: [], host: "host-b", outcome: "merged" });
});

for (const state of ["merged", "closed", "skipped"] as const) {
  test(`${state} is terminal even after the original lease expires`, async () => {
    await ledger.triage(key, "take");
    await ledger.dispatch(key, run);
    await ledger.finish(key, run.runId, state);
    expect(await ledger.conflicts(key, run.files)).toEqual([]);
    now += 500;
    expect(await ledger.due(now)).toEqual([]);
    await expect(ledger.dispatch(key, run)).rejects.toThrow("terminal");
    await expect(ledger.triage(key, "take")).rejects.toThrow("terminal");
    expect((await ledger.get(key))?.state).toBe(state);
  });
}

test("overlap is refused for live leases and open PRs until the PR is merged", async () => {
  await ledger.triage(key, "take");
  await ledger.triage(other, "take");
  const second = { ...run, runId: "run-2", files: ["src/b.ts", "src/c.ts"] };
  await ledger.dispatch(key, run);
  expect(keys(await ledger.conflicts(key, second.files))).toEqual([key]);
  expect(await ledger.conflicts(key, ["src/c.ts"])).toEqual([]);
  await expect(ledger.dispatch(other, second)).rejects.toThrow(key);
  await ledger.finish(key, run.runId, pr);
  now += 500;
  expect((await ledger.get(key))?.state).toBe("pr-open");
  expect(keys(await ledger.due(now))).toEqual([other]);
  expect(keys(await ledger.conflicts(key, second.files))).toEqual([key]);
  await expect(ledger.dispatch(other, second)).rejects.toThrow(key);
  expect((await ledger.get(other))?.attempts).toEqual([]);
  await ledger.finish(key, run.runId, "merged");
  expect((await ledger.get(key))?.attempts[0]).toMatchObject({ prUrl: pr.prUrl, outcome: "merged" });
  await ledger.dispatch(other, second);
  expect(keys(await ledger.conflicts(key, run.files))).toEqual([other]);
});

test("invalid keys, leases and finish details never append", async () => {
  await expect(ledger.triage("worker#0", "take")).rejects.toThrow("key");
  await expect(ledger.dispatch(key, run)).rejects.toThrow("triage");
  await ledger.triage(key, "take");
  await expect(ledger.dispatch(key, { ...run, leaseMs: 0 })).rejects.toThrow("leaseMs");
  await ledger.dispatch(key, run);
  await expect(ledger.finish(key, run.runId, { type: "pr-open", prUrl: "" })).rejects.toThrow("prUrl");
  await expect(ledger.finish(key, run.runId, { type: "failed", reason: " " })).rejects.toThrow("reason");
  expect(readFileSync(path, "utf8").trimEnd().split("\n")).toHaveLength(2);
  expect((await ledger.get(key))?.state).toBe("dispatched");
});

test("invalid JSON and malformed events in the middle are reported with line numbers and skipped", async () => {
  await ledger.triage(key, "take");
  appendFileSync(path, 'broken\n{"type":"triage","key":"fleet/worker#9","at":10,"verdict":"blocked"}\n');
  await ledger.dispatch(key, run);
  reports.length = 0;
  const units = await ledger.list();
  expect(keys(units)).toEqual([key]);
  expect(units[0].attempts[0].runId).toBe(run.runId);
  expect(reports).toHaveLength(2);
  expect(reports[0]).toContain(`${path}:2:`);
  expect(reports[1]).toContain(`${path}:3:`);
});

test("a ledger written before triage stamps replays unchanged, and each new verdict records the current stamp", async () => {
  const attempt = { command: "git grep shipQuote origin/main", output: "" };
  const old = [{ type: "triage", key, at: 10, verdict: "blocked", reason: "nothing located", attempt }, { type: "triage", key: other, at: 11, verdict: "take" }];
  writeFileSync(path, old.map(event => JSON.stringify(event) + "\n").join(""));
  const replayed = await ledger.get(key);
  expect(replayed).toMatchObject({ state: "blocked", triage: { verdict: "blocked", at: 10, reason: "nothing located", attempt } });
  expect(replayed!.triage.code).toBeUndefined();
  expect((await ledger.get(other))!.state).toBe("triaged");
  expect(reports).toEqual([]);
  await ledger.triage(key, "blocked", { reason: "still nothing located", attempt });
  expect(JSON.parse(readFileSync(path, "utf8").trimEnd().split("\n").at(-1)!).code).toBe(TRIAGE_CODE);
  expect((await new Ledger(path).get(key))!.triage.code).toBe(TRIAGE_CODE);
});

test("a torn tail is preserved and separated from the next event", async () => {
  writeFileSync(path, '{"type":', { mode: 0o644 });
  await ledger.triage(key, "take");
  expect(readFileSync(path, "utf8").startsWith('{"type":\n')).toBe(true);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(keys(await ledger.list())).toEqual([key]);
});

test("invalid UTF-8 inside a JSON string does not change state or spoil later lines", async () => {
  await ledger.triage(key, "take");
  const damaged = Buffer.from(JSON.stringify({ type: "triage", key, at: now, verdict: "skip", reason: "!" }) + "\n");
  damaged[damaged.indexOf("!")] = 0xff;
  appendFileSync(path, damaged);
  await ledger.triage(other, "take");
  expect(keys(await ledger.due(now))).toEqual([key, other]);
  expect(reports[0]).toContain(`${path}:2:`);
});

test("an unavailable kernel lock prevents unlocked writes", async () => {
  mkdirSync(path + ".lock");
  await expect(ledger.triage(key, "take")).rejects.toThrow("Kernel lock unavailable");
  expect(existsSync(path)).toBe(false);
});

async function concurrent(scripts: string[]) {
  const lock = tryKernelLock(path + ".lock");
  if (lock.status !== "held") throw new Error("Could not acquire test lock");
  const children = scripts.map(script => Bun.spawn([process.execPath, "-e", `
    import { mock } from "bun:test";
    await import("./offline");
    if (${standalone}) mock.module("../lib/roster", () => ({ lifeosDir: () => { throw new Error("Expected explicit ledger path"); } }));
    const { Ledger } = await import("../lib/ledger");
    const ledger = new Ledger(${JSON.stringify(path)});
    const pending = ${script};
    console.log("ready");
    await pending;
  `], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" }));
  try {
    // Hold the lock until every child has attempted its first write.
    await Promise.all(children.map(child => child.stdout.getReader().read()));
  } finally {
    lock.release();
  }
  await Promise.all(children.map(async child => {
    const error = await new Response(child.stderr).text();
    expect(await child.exited, error).toBe(0);
  }));
}

test("20 independent Bun processes append 20 intact, unique events", async () => {
  const issues = Array.from({ length: 20 }, (_, i) => `fleet/worker#${i + 1}`);
  await concurrent(issues.map(issue => `ledger.triage("${issue}", "take")`));
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  expect(lines.map(line => JSON.parse(line).key).sort()).toEqual(issues.sort());
  expect(keys(await ledger.list()).sort()).toEqual(issues);
  expect(reports).toEqual([]);
}, 20000);

test("competing dispatches cannot both reserve the same file", async () => {
  await ledger.triage(key, "take");
  await ledger.triage(other, "take");
  await concurrent([key, other].map(issue => `
    ledger.dispatch("${issue}", ${JSON.stringify({ ...run, leaseMs: 60000 })}).catch(error => {
      if (!error.message.includes("File conflict")) throw error;
    })
  `));
  expect((await ledger.list()).map(unit => unit.state).sort()).toEqual(["dispatched", "triaged"]);
  expect(reports).toEqual([]);
});

test("reservations use normalized repo-relative paths and are scoped by repository", async () => {
  const separate = "fleet/tools#1";
  const alias = "FLEET/Worker#3";
  for (const issue of [key, other, separate, alias]) await ledger.triage(issue, "take");
  for (const file of ["../src/a.ts", "src/../a.ts", "src\\..\\a.ts", "/src/a.ts", ".", "./", "  "]) {
    await expect(ledger.dispatch(key, { ...run, files: [file] })).rejects.toThrow("file path");
  }
  await ledger.dispatch(key, { ...run, files: ["./src//a.ts", "src/./a.ts", "src\\b.ts"] });
  expect((await new Ledger(path).get(key))?.attempts[0].files).toEqual(run.files);
  expect(keys(await ledger.conflicts("fleet/tools", run.files))).toEqual([]);
  expect(keys(await ledger.conflicts(other, ["./src///a.ts"]))).toEqual([key]);
  await expect(ledger.dispatch(alias, { ...run, files: ["src/./b.ts"] })).rejects.toThrow(key);
  await ledger.dispatch(separate, run);
  await ledger.dispatch(other, { ...run, files: ["src/c.ts"] });
  expect(keys(await ledger.conflicts("fleet/worker", []))).toEqual([key, other]);
});

for (const files of [[], undefined]) {
  test(`unknown files (${files ? "empty" : "omitted"}) conflict in both directions through open PRs`, async () => {
    await ledger.triage(key, "take");
    await ledger.triage(other, "take");
    await ledger.dispatch(key, run);
    await expect(ledger.dispatch(other, { ...run, files })).rejects.toThrow(key);
    await ledger.finish(key, run.runId, "closed");
    await ledger.dispatch(other, { ...run, files });
    const third = "fleet/worker#3";
    await ledger.triage(third, "take");
    await expect(ledger.dispatch(third, run)).rejects.toThrow(other);
    await expect(ledger.dispatch(third, { ...run, files })).rejects.toThrow(other);
    await ledger.finish(other, run.runId, pr);
    await expect(ledger.dispatch(third, run)).rejects.toThrow(other);
    await ledger.triage("fleet/tools#1", "take");
    await ledger.dispatch("fleet/tools#1", { ...run, files });
  });
}

test("review requests reserve each action atomically and share one round on the adopted head", async () => {
  const id = "fleet/worker#7";
  const update = { prUrl: pr.prUrl, head: "a".repeat(40), branch: "deps/tools", files: run.files };
  await ledger.adoptDependencyPr(id, update);
  const request = { prUrl: pr.prUrl, head: update.head, action: "comment", round: 1 } as const;
  const replay = new Ledger(path);
  const results = await Promise.allSettled([ledger.reserveReview(id, request), replay.reserveReview(id, request)]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await expect(replay.reserveReview(id, { ...request, action: "request-review", round: 2 })).rejects.toThrow("round");
  await replay.reserveReview(id, { ...request, action: "request-review" });
  const head = "b".repeat(40);
  await ledger.adoptDependencyPr(id, { ...update, head });
  await expect(replay.reserveReview(id, request)).rejects.toThrow("head");
  await replay.reserveReview(id, { ...request, head, round: 2 });
  await ledger.adoptDependencyPr(id, update);
  await expect(replay.reserveReview(id, request)).rejects.toThrow("Already requested");
  expect((await ledger.get(id))?.attempts).toEqual([]);
  expect(reports).toEqual([]);
});

test("a finding's pending answer stays unconfirmed until replaced, and only a filed answer can be superseded", async () => {
  const id = "fleet/worker#7";
  const head = "a".repeat(40);
  await ledger.adoptDependencyPr(id, { prUrl: pr.prUrl, head, branch: "deps/tools", files: run.files });
  const rebutted = { prUrl: pr.prUrl, id: "finding-1", head, disposition: "rebutted" } as const;
  await ledger.answerFinding(id, { ...rebutted, pending: true });
  await ledger.answerFinding(id, { ...rebutted, pending: true });
  expect((await new Ledger(path).get(id))!.prFindings).toEqual([{ ...rebutted, pending: true }]);
  const posted = { ...rebutted, ref: `${pr.prUrl}#issuecomment-1` };
  await ledger.answerFinding(id, posted);
  await expect(ledger.answerFinding(id, { ...rebutted, pending: true })).rejects.toThrow("already answered");
  const filed = { prUrl: pr.prUrl, id: "finding-2", head, disposition: "filed", ref: "https://github.com/fleet/worker/issues/9" } as const;
  await ledger.answerFinding(id, filed);
  await expect(ledger.answerFinding(id, { ...filed, ref: "https://github.com/fleet/worker/issues/10" })).rejects.toThrow("already answered");
  const reserved = { prUrl: pr.prUrl, id: "finding-2", head, disposition: "rebutted", pending: true } as const;
  await ledger.answerFinding(id, reserved);
  expect((await new Ledger(path).get(id))!.prFindings).toEqual([posted, filed, reserved]);
  await ledger.answerFinding(id, { prUrl: pr.prUrl, id: "finding-2", head, disposition: "fixed" });
  expect((await new Ledger(path).get(id))!.prFindings).toEqual([posted, { prUrl: pr.prUrl, id: "finding-2", head, disposition: "fixed" }]);
  await expect(ledger.answerFinding(id, { ...rebutted, id: "finding-3", pending: "yes" as never })).rejects.toThrow("disposition");
});

test("retry allows a stopped delta review to run again on the same adopted head", async () => {
  const key = "fleet/worker#7";
  const prDelta = { prUrl: pr.prUrl, branch: "updates", head: "a".repeat(40), name: "Audit", reviewed: ["c".repeat(40)] };
  await ledger.adoptDependencyPr(key, { ...prDelta, files: ["tools/package.json"] });
  await ledger.dispatch(key, { ...run, prDelta });
  await ledger.finish(key, run.runId, { type: "failed", reason: "staging failed", escalate: true });
  await ledger.retry(key, "Staging fixed");
  const next = await ledger.dispatch(key, { ...run, runId: "delta-2", prDelta });
  expect(next.attempts.map(a => a.runId)).toEqual([run.runId, "delta-2"]);
});

test("a delta reservation survives replay and excludes another review of the same PR head", async () => {
  const prDelta = { prUrl: pr.prUrl, branch: "updates", head: "a".repeat(40), name: "Audit", reviewed: ["c".repeat(40)] };
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, pr);
  await ledger.dispatch(key, { ...run, runId: "delta", prDelta });
  expect((await ledger.get(key))!.prStall).toBeUndefined();
  await ledger.finish(key, "delta", pr);
  await ledger.babysit(key, pr.prUrl, prDelta.head, 2, "delta review waits for a free build slot");
  const replay = new Ledger(path, { now: () => now });
  expect((await replay.get(key))!.prStall).toEqual({ head: prDelta.head, passes: 1 });
  await expect(replay.dispatch(key, { ...run, runId: "duplicate", prDelta })).rejects.toThrow("already placed");
  await replay.dispatch(key, { ...run, runId: "next", prDelta: { ...prDelta, head: "b".repeat(40) } });
});

test("delta dispatch allows only three transient tries per PR head across replay", async () => {
  const prDelta = { prUrl: pr.prUrl, branch: "updates", head: "a".repeat(40), name: "Audit", reviewed: ["c".repeat(40)] };
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, pr);
  for (const runId of ["first", "second", "third"]) {
    await ledger.dispatch(key, { ...run, runId, prDelta });
    await ledger.finish(key, runId, { ...pr, reason: "retry: review hit 429" });
  }
  const replay = new Ledger(path, { now: () => now });
  await expect(replay.dispatch(key, { ...run, runId: "fourth", prDelta })).rejects.toThrow("already placed");
  await replay.dispatch(key, { ...run, runId: "next", prDelta: { ...prDelta, head: "b".repeat(40) } });
});

test("a stopped repair releases both checks and threads on replay, a completed one keeps them", async () => {
  const head = "a".repeat(40);
  const prRepair = { prUrl: pr.prUrl, branch: "feature", head, threadIds: ["A"], checks: ["build"] };
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  await ledger.dispatch(key, { ...run, runId: "stopped", prRepair });
  expect((await ledger.get(key))!.prStall).toBeUndefined();
  await ledger.finish(key, "stopped", { ...pr, reason: "Fleet unit failed: oom-kill (ExecMainStatus=9)" });
  const replay = new Ledger(path, { now: () => now });
  expect((await replay.get(key))!.prStall).toEqual({ head, passes: 1 });
  await replay.dispatch(key, { ...run, runId: "retry", prRepair });
  expect((await replay.get(key))!.prStall).toEqual({ head, passes: 1 });
  await replay.finish(key, "retry", { ...pr, prHead: head });
  expect((await replay.get(key))!.prStall).toEqual({ head, passes: 2 });
  await expect(ledger.dispatch(key, { ...run, runId: "duplicate", prRepair })).rejects.toThrow("already placed");
  expect(reports).toEqual([]);
});

test("PR repair reservations are atomic and replay by thread and check on the same head", async () => {
  const head = "a".repeat(40), next = "b".repeat(40);
  const prRepair = { prUrl: pr.prUrl, branch: "fleet/cart-" + head.slice(0, 12), head, threadIds: ["A", "B"], checks: ["build"] };
  const repair = { ...run, runId: "repair", prRepair };
  await ledger.triage(key, "take");
  await expect(ledger.dispatch(key, repair)).rejects.toThrow("current open PR");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, prHead: head });
  await expect(ledger.dispatch(key, { ...repair, prRepair: { ...prRepair, prUrl: pr.prUrl + "1" } })).rejects.toThrow("current open PR");
  const attempts = await Promise.allSettled([ledger.dispatch(key, repair), ledger.dispatch(key, { ...repair, runId: "other" })]);
  expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
  const latest = (await ledger.get(key))!.attempts.at(-1)!;
  expect(latest.files).toEqual(run.files);
  await expect(ledger.finish(key, latest.runId, { ...pr, prUrl: pr.prUrl + "1" })).rejects.toThrow("changed the PR");
  await ledger.finish(key, latest.runId, { ...pr, prHead: next });
  expect((await ledger.get(key))!.prStall).toBeUndefined();
  const replay = new Ledger(path, { now: () => now });
  const before = readFileSync(path, "utf8");
  for (const target of [{ ...prRepair, threadIds: ["B"], checks: [] }, { ...prRepair, threadIds: [] },
    { ...prRepair, head: next, threadIds: ["A"], checks: [] }]) {
    await expect(replay.dispatch(key, { ...run, runId: "repeat", prRepair: target })).rejects.toThrow("already placed");
  }
  expect(readFileSync(path, "utf8")).toBe(before);
  await replay.dispatch(key, { ...run, runId: "new", prRepair: { ...prRepair, head: next, threadIds: ["C"] } });
  expect((await ledger.get(key))!.attempts.at(-1)?.runId).toBe("new");
});

test("babysit lease starts on PR open, survives restart and can be reclaimed after expiry", async () => {
  ledger = new Ledger(path, { now: () => now, babysitLeaseMs: 50 });
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  now += 40;
  await expect(ledger.finish(key, run.runId, { ...pr, babysitLeaseMs: 0 })).rejects.toThrow("leaseMs");
  await ledger.finish(key, run.runId, pr);
  ledger = new Ledger(path, { now: () => now });
  expect(await ledger.due(1089)).toEqual([]);
  expect(await ledger.due(1090)).toMatchObject([{ key, state: "pr-open", need: "babysit" }]);
  now = 1080;
  await ledger.heartbeat(key, run.runId);
  expect(await ledger.due(1129)).toEqual([]);
  now = 1130;
  expect(await ledger.due()).toMatchObject([{ key, need: "babysit" }]);
  await expect(ledger.dispatch(key, run)).rejects.toThrow("pr-open");
  await expect(ledger.abandon(key, run.runId, "stopped")).rejects.toThrow("open PR");
  await expect(ledger.finish(key, run.runId, pr)).rejects.toThrow("already open");
  await ledger.triage(other, "take");
  await expect(ledger.dispatch(other, run)).rejects.toThrow(key);
  await ledger.heartbeat(key, run.runId);
  expect(keys(await ledger.due(1179))).toEqual([other]);
  expect(keys(await ledger.due(1180))).toEqual([key, other]);
  await expect(ledger.finish(key, run.runId, { type: "failed", reason: "poll failed" })).rejects.toThrow("still open");
  await ledger.finish(key, run.runId, { type: "failed", reason: "Closed unmerged", prClosed: true });
  const [retry] = await ledger.due();
  expect(retry).toMatchObject({ key, state: "triaged" });
  expect(retry.attempts[0]).toMatchObject({ prUrl: pr.prUrl, outcome: "failed", reason: "Closed unmerged" });
  await ledger.dispatch(key, { ...run, runId: "retry" });
  await expect(ledger.finish(key, run.runId, "merged")).rejects.toThrow("current run");
});

test("legacy PRs without a lease are due for babysitting until terminal", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  appendFileSync(path, JSON.stringify({ type: "finish", key, at: now, runId: run.runId, outcome: pr }) + "\n");
  expect(await ledger.due()).toMatchObject([{ key, need: "babysit" }]);
  await ledger.finish(key, run.runId, "closed");
  expect(await ledger.due()).toEqual([]);
});

test("concurrent unknown and declared write sets cannot both reserve", async () => {
  await ledger.triage(key, "take");
  await ledger.triage(other, "take");
  await concurrent([key, other].map((issue, i) => `
    ledger.dispatch("${issue}", ${JSON.stringify({ ...run, files: i ? [] : run.files })}).catch(error => {
      if (!error.message.includes("File conflict")) throw error;
    })
  `));
  expect((await ledger.list()).map(unit => unit.state).sort()).toEqual(["dispatched", "triaged"]);
});

test("replay conservatively reserves a legacy dispatch with an unsafe path", async () => {
  await ledger.triage(key, "take");
  await ledger.triage(other, "take");
  appendFileSync(path, JSON.stringify({ ...run, type: "dispatch", key, at: now, files: ["src/../a.ts"] }) + "\n");
  await expect(ledger.dispatch(other, run)).rejects.toThrow(key);
  expect(reports[0]).toContain("unknown");
  expect(await ledger.due(now + run.leaseMs)).toMatchObject([{ key, stale: run.runId }, { key: other }]);
});

test("pre-policy deploy, walk, test and approval rows replay intact but need re-verification", async () => {
  const file = "cart.test.ts", sha = "b".repeat(40), fix = "a".repeat(40);
  const deploy = { fix, checks: ["Publish shop"] };
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "bun" } },
    close: { proofClass: "logic", need: "fail-before", fix, workers: ["shop"], paths: ["cart.ts", file],
      locations: { [file]: { line: 1, mocks: [] } } } };
  const row = (key: string, event: object) => appendFileSync(path, JSON.stringify({ key, at: now++, ...event }) + "\n");
  const triage = (key: string, files: string[]) => row(key, { type: "triage", verdict: "verify", reason: "merged reference", verifyPr: pr.prUrl,
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files, doneCheck: "cart total", verifySource: "explicit-pr", verifyPlan: { sha, targets: files.length ? plan.targets : {},
        close: { ...plan.close, proofClass: files.length ? "logic" : "hosted", need: undefined } } } });
  triage(key, [file]);
  row(key, { type: "dispatch", ...run, files: [file], verifySha: sha });
  const proof = { sha, status: "pass", checks: [{ command: verifyCommand(file, plan), exit: 0, output: "1 pass",
    before: { command: beforeCommand(file, plan), exit: 1, output: "1 fail" } }] };
  row(key, { type: "finish", runId: run.runId, verifyFormat: "fail-before", outcome: { type: "verification", proof } });
  row(key, { type: "deploy", id: "test-deploy", sha, deploy });
  row(key, { type: "ask", policy: "close", ref: "approval", reason: "Close issue?" });
  row(key, { type: "resume", ref: "approval", quote: "yes", source: "issue" });
  triage(other, []);
  row(other, { type: "deploy", id: "walk-deploy", sha, deploy });
  const record = { url: "https://shop.google.com/cart", status: 200, rendered: "subtotal", screenshot: "cart.png",
    nonGetWrites: 0, passed: true };
  row(other, { type: "walk", id: "walk-deploy", slotId: "chrome", record });
  const bytes = readFileSync(path);
  const units = ledger.peek();
  expect(reports).toEqual([]);
  expect(units).toMatchObject([
    { state: "held", deploy: { id: "test-deploy", ...deploy }, attempts: [{ verification: proof }], answers: { approval: { quote: "yes" } } },
    { state: "held", deploy: { id: "walk-deploy", ...deploy }, walk: { record, slotId: "chrome" } },
  ]);
  for (const unit of units) {
    expect(unit.note?.reason).toContain("needs re-verification");
    expect(readyToClose(unit)).toBe(false);
    await expect(ledger.ask(unit.key, "new", "Close?", "close")).rejects.toThrow("verified");
  }
  expect(readFileSync(path)).toEqual(bytes);
  row(other, { type: "reconcile", to: "closed", reason: "closed on the forge" });
  expect(await ledger.get(other)).toMatchObject({ state: "closed", walk: { record } });
  expect(reports).toEqual([]);
});

test("a recorded plan with the retired hostedLane replays every event, then waits for fresh triage instead of closing", async () => {
  const { uncheckedVerify } = await import("../lib/orchestrator");
  const sha = "b".repeat(40), fix = "a".repeat(40);
  const row = (event: object) => appendFileSync(path, JSON.stringify({ key, at: now++, ...event }) + "\n");
  const close = { proofVersion: 3, proofClass: "hosted", need: "hosted-walk", policyId: "f".repeat(64), hostedLane: "mac",
    deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, fix, paths: ["apps/web/print.ts"],
    workers: ["shop"], locations: {} };
  row({ type: "triage", verdict: "verify", reason: "merged reference", verifyPr: pr.prUrl,
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [], doneCheck: "Supervised read-only hosted walk on mac", verifySource: "explicit-pr", verifyPlan: { sha, targets: {}, close } } });
  row({ type: "deploy", id: "walk-deploy", sha, deploy: { fix, checks: ["Publish shop"], builds: [fix] } });
  const record = { url: "https://shop.google.com/print", status: 200, rendered: "preview", screenshot: "print.png", nonGetWrites: 0, passed: true };
  row({ type: "walk", id: "walk-deploy", slotId: "chrome-1", record });
  row({ type: "ask", policy: "close", ref: "approval", reason: "Close issue?" });
  const unit = (await ledger.get(key))!;
  expect(reports).toEqual([]);
  expect(unit).toMatchObject({ state: "held", walk: { record }, deploy: { id: "walk-deploy" }, parked: [{ ref: "approval", policy: "close" }],
    note: { reason: expect.stringContaining("needs re-verification") }, triage: { evidence: { verifyPlan: { close: { hostedLane: "mac" } } } } });
  expect(uncheckedVerify(unit)).toBe(true);
  expect(readyToClose(unit)).toBe(false);
  await expect(ledger.ask(key, "approval-2", "Close?", "close")).rejects.toThrow("verified");
  expect(reports).toEqual([]);
});

test("a walk question keeps its flag through replay and its answer, and one recorded without the flag is recognised by its wording", async () => {
  const { walkQuestion } = await import("../lib/ledger");
  await ledger.triage(key, "take");
  await ledger.askWalk(key, "walk-new", walkQuestion(key, "pagecheck"));
  appendFileSync(path, JSON.stringify({ key, at: now++, type: "ask", ref: "walk-old", reason: walkQuestion(key, "Old Tool") }) + "\n");
  await ledger.ask(key, "other", "Include shipping?");
  await ledger.ask(key, "lookalike", walkQuestion(other, "pagecheck"));
  const replay = new Ledger(path);
  expect((await replay.get(key))!.parked!.map(p => [p.ref, p.walk ?? false]))
    .toEqual([["walk-new", true], ["walk-old", true], ["other", false], ["lookalike", false]]);
  const quote = "signed in again";
  const answer = answerFor("walk-old", quote, [{ kind: "transcript", role: "user", text: quote }]);
  if (!answer.ok) throw Error("expected a verified source");
  await replay.resume(key, answer.ruling);
  expect((await replay.get(key))!.answers!["walk-old"]).toMatchObject({ quote, walk: true });
  expect(reports).toEqual([]);
});

test("re-triage preserves partial coverage for every issue linked to the PR", async () => {
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, { ...pr, partialChecks: true });
  await ledger.reconcile(key, "held", { reason: "merged" });
  const evidence = { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: "" },
    files: ["cart.test.ts"], doneCheck: "cart total" };
  for (const issue of [key, key, other]) {
    await ledger.triage(issue, "verify", { verifyPr: pr.prUrl, reason: "merged reference", evidence });
    expect((await ledger.get(issue))?.partialChecks).toBe(true);
  }
  expect((await ledger.get(key))?.attempts[0]?.partialChecks).toBe(true);
  await ledger.triage(other, "verify", { verifyPr: pr.prUrl + "1", reason: "different PR", evidence });
  expect((await ledger.get(other))?.partialChecks).toBeUndefined();
});

test("replay rejects missing or substituted sabotage and an unbound deploy", async () => {
  const file = "cart.test.ts", sha = "b".repeat(40), fix = "a".repeat(40);
  const plan: VerifyPlan = { sha, targets: { [file]: { dir: ".", runner: "bun" } },
    close: { proofVersion: 3, proofClass: "logic", need: "fail-before", deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, fix, workers: ["shop"], paths: ["cart.ts", file], locations: { [file]: { line: 1, mocks: [] } } } };
  await ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [file], doneCheck: "cart total", verifySource: "explicit-pr", verifyPlan: plan } });
  await ledger.dispatch(key, { ...run, files: [file], verifySha: sha });
  const green = { command: verifyCommand(file, plan), exit: 0, output: "1 pass" };
  const red = { command: beforeCommand(file, plan), exit: 1, output: "1 fail", assertions: 1 };
  const finish = (before?: typeof red) => ledger.finish(key, run.runId, { type: "verification",
    proof: { sha, status: "pass", checks: [{ ...green, before }] } });
  for (const bad of [undefined, green, { ...red, assertions: 0 }, { ...red, exit: 0 }, { ...red, output: "1 pass" }, { ...red, command: red.command.replace(fix, sha) }]) {
    await expect(finish(bad)).rejects.toThrow("Missing passing");
  }
  await finish(red);
  await expect(ledger.ask(key, "ask", "Close?", "close")).rejects.toThrow("verified");
  await expect(ledger.deployed(key, sha, { fix: sha, checks: ["Publish shop"] })).rejects.toThrow("Deployment");
  await expect(ledger.deployed(key, sha, { fix, checks: ["Publish other"] })).rejects.toThrow("Deployment");
  await expect(ledger.deployed(key, sha, { fix, checks: ["Publish shop"] })).rejects.toThrow("Deployment");
  await ledger.deployed(key, sha, { fix, checks: ["Publish shop"], builds: [fix] });
  const rows = readFileSync(path, "utf8");
  writeFileSync(path, rows.replace("1 fail", "1 pass"));
  expect(ledger.peek()[0]!.state).toBe("dispatched");
  expect(reports).toHaveLength(2);
});

test("an escalation that leaves the walk, deployment or closure to the owner says so in a structured field; others do not", async () => {
  const sha = "b".repeat(40), fix = "a".repeat(40);
  const close: ClosePlan = { proofVersion: 3, proofClass: "hosted", need: "hosted-walk", proofHost: "principal-machine", policyId: "f".repeat(64),
    deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, fix, paths: ["apps/web/print.ts"],
    workers: ["shop"], locations: {} };
  const verify = (issue: string, hold?: string) => ledger.triage(issue, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [], doneCheck: "Supervised read-only hosted walk", verifySource: "explicit-pr",
      verifyPlan: { sha, targets: {}, close: { ...close, ...(hold && { hold }) } } } });
  const queued = async (issue: string) => {
    await verify(issue);
    return (await ledger.deployed(issue, sha, { fix, checks: ["Publish shop"], builds: [fix] })).deploy!.id;
  };

  const flagged = "fleet/worker#3";
  await ledger.flagWalk(flagged, await queued(flagged), "chrome");
  const walkOut = "fleet/worker#4";
  await queued(walkOut);
  await ledger.escalate(walkOut, "browser walk could not run: sign-in needed. Close manually.");
  const answered = "fleet/worker#5";
  const held = await verify(answered, "production deploy unconfirmed");
  expect(held).toMatchObject({ state: "held", deployHolds: 1 });
  await ledger.ask(answered, "deploy-q", `Fleet could not confirm production deployment for ${answered} via ${pr.prUrl}. Reply “retry”.`);
  const reply = answerFor("deploy-q", "leave it", [{ kind: "transcript", role: "user", text: "leave it" }]);
  if (!reply.ok) throw Error("expected a verified answer");
  await ledger.resume(answered, reply.ruling);
  const strikes = "fleet/worker#6";
  await ledger.triage(strikes, "take");
  await ledger.escalate(strikes, "2 builds failed; the last: tests failed");

  const units = new Map(new Ledger(path).peek().map(u => [u.key, u]));
  for (const owner of [flagged, walkOut, answered]) expect(units.get(owner)).toMatchObject({ state: "escalated", note: { needsOwner: true } });
  expect(units.get(strikes)).toMatchObject({ state: "escalated", note: { reason: "2 builds failed; the last: tests failed" } });
  expect(units.get(strikes)!.note!.needsOwner).toBeUndefined();
  expect(reports).toEqual([]);

  await ledger.retry(flagged, "Owner reviewed the walk restrictions");
  expect((await ledger.get(flagged))!.note).toBeUndefined();
});

test("an owner-only escalation survives a hold label and fresh triage; only the owner's retry or a verified answer lifts it", async () => {
  const sha = "b".repeat(40), fix = "a".repeat(40);
  const close: ClosePlan = { proofVersion: 3, proofClass: "hosted", need: "hosted-walk", proofHost: "principal-machine", policyId: "f".repeat(64),
    deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, fix, paths: ["apps/web/print.ts"],
    workers: ["shop"], locations: {} };
  const verify = (issue: string) => ledger.triage(issue, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [], doneCheck: "Supervised read-only hosted walk", verifySource: "explicit-pr", verifyPlan: { sha, targets: {}, close } } });
  const flagged = async (issue: string) => {
    await verify(issue);
    const { deploy } = await ledger.deployed(issue, sha, { fix, checks: ["Publish shop"], builds: [fix] });
    await ledger.flagWalk(issue, deploy!.id, "chrome");
  };
  await flagged(key);
  await ledger.reconcile(key, "held", { reason: "hold label on-hold" });
  expect(await ledger.get(key)).toMatchObject({ state: "held", note: { reason: "hold label on-hold", needsOwner: true } });
  await verify(key);
  expect(await ledger.get(key)).toMatchObject({ state: "escalated", note: { needsOwner: true } });
  await ledger.escalate(key, "no builder lane left");
  expect(new Ledger(path).peek().find(u => u.key === key)).toMatchObject({ state: "escalated", note: { reason: "no builder lane left", needsOwner: true } });
  await ledger.retry(key, "Owner reviewed the walk");
  expect(await ledger.get(key)).toMatchObject({ state: "awaiting-deploy" });
  expect((await ledger.get(key))!.note?.needsOwner).toBeUndefined();

  await flagged(other);
  await ledger.ask(other, "owner-q", "Was the write to the staging host expected?");
  const reply = answerFor("owner-q", "Yes, it was the seeded test order.", [{ kind: "transcript", role: "user", text: "Yes, it was the seeded test order." }]);
  if (!reply.ok) throw Error("expected a verified answer");
  await ledger.resume(other, reply.ruling);
  expect((await ledger.get(other))!.note?.needsOwner).toBeUndefined();
  expect(reports).toEqual([]);
});

test("a deploy question parked under a plan with no deployment target replays as withdrawn once the plan has nothing to deploy, so the run after it replays", () => {
  const trail = readFileSync(join(import.meta.dir, "fixtures", "parked-deploy-withdrawal.jsonl"), "utf8");
  writeFileSync(path, trail, { mode: 0o600 });
  const events = trail.trim().split("\n").map(line => JSON.parse(line));
  const why = "The merged change touches no deployed app, so there is no deployment to confirm.";
  const units = ledger.peek();
  expect(reports).toEqual([]);
  for (const issue of ["owner/name#103", "owner/name#105"]) {
    const mine = events.filter(e => e.key === issue);
    const asked = mine.find(e => e.type === "ask" && !e.policy);
    const withdrawnBy = mine.findLast(e => e.type === "triage");
    const placed = mine.findLast(e => e.type === "dispatch");
    const unit = units.find(u => u.key === issue)!;
    expect(withdrawnBy.evidence.verifyPlan.close.noDeploy).toBe(true);
    expect(unit.parked).toBeUndefined();
    expect(unit.withdrawn).toEqual([{ ref: asked.ref, question: asked.reason, why, at: withdrawnBy.at }]);
    expect(unit).toMatchObject({ state: "verified" });
    expect(unit.attempts.at(-1)).toMatchObject({ runId: placed.runId, verifySha: placed.verifySha, verification: { status: "pass" } });
  }
});

test("a deploy question parked under a plan with no deployment target is withdrawn by the triage that finds nothing to deploy, before its run is placed", async () => {
  const file = "src/cart.test.ts", sha = "b".repeat(40), fix = "a".repeat(40);
  const verify = (close: Partial<ClosePlan>) => ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [file], doneCheck: "cart total", verifySource: "explicit-pr", verifyPlan: { sha, targets: { [file]: { dir: ".", runner: "bun" } },
        close: { proofVersion: 3, proofClass: "logic", need: "fail-before", policyId: "f".repeat(64), fix, paths: ["src/cart.ts", file],
          workers: [], locations: { [file]: { line: 1, mocks: [] } }, ...close } } } });
  await verify({ proofClass: "hosted", need: "hosted-walk", hold: "No deployment target for the linked PR" });
  const question = `Fleet could not confirm production deployment for ${key} via ${pr.prUrl}. Reply “retry” for three more checks.`;
  await ledger.ask(key, "deploy-q", question);
  const at = ++now;
  await verify({ noDeploy: true });
  const why = "The merged change touches no deployed app, so there is no deployment to confirm.";
  const withdrawn = new Ledger(path).peek()[0]!;
  expect(withdrawn).toMatchObject({ state: "triaged", withdrawn: [{ ref: "deploy-q", question, why, at }] });
  expect(withdrawn.parked).toBeUndefined();
  await ledger.dispatch(key, { runId: "run-2", host: "auto", files: [file], leaseMs: 100, verifySha: sha });
  expect(new Ledger(path, { onCorrupt: message => reports.push(message) }).peek()[0]).toMatchObject({ state: "dispatched", attempts: [{ runId: "run-2" }] });
  expect(reports).toEqual([]);
});

test("an open deploy question is withdrawn ahead of a fresh triage, keeping the principal's answers, and nothing else can be", async () => {
  const sha = "b".repeat(40), fix = "a".repeat(40);
  const verify = () => ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [], doneCheck: "Supervised read-only hosted walk", verifySource: "explicit-pr", verifyPlan: { sha, targets: {}, close: {
        proofVersion: 3, proofClass: "hosted", need: "hosted-walk", proofHost: "principal-machine", policyId: "f".repeat(64), fix,
        deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000 }, paths: ["apps/web/print.ts"], workers: ["shop"],
        locations: {}, hold: "production deploy unconfirmed" } } } });
  const why = "A principal-machine walk confirms the deployment once the proof runs again at current main.";
  await verify();
  await expect(ledger.withdrawDeploy(key, why)).rejects.toThrow("No open deploy question to withdraw");
  await ledger.ask(key, "label", "Should the label change?");
  const reply = answerFor("label", "Keep it.", [{ kind: "transcript", role: "user", text: "Keep it." }]);
  if (!reply.ok) throw Error("expected a verified answer");
  await ledger.resume(key, reply.ruling);
  const question = `Fleet could not confirm production deployment for ${key} via ${pr.prUrl}. Reply “retry”.`;
  await ledger.ask(key, "deploy-q", question);
  await expect(ledger.withdrawDeploy(key, "")).rejects.toThrow("reason");
  const at = ++now;
  await ledger.withdrawDeploy(key, why);
  const unit = new Ledger(path).peek()[0]!;
  expect(unit).toMatchObject({ state: "held", withdrawn: [{ ref: "deploy-q", question, why, at }], answers: { label: { quote: "Keep it." } } });
  for (const field of ["parked", "deployPrompt", "deployHolds"] as const) expect(unit[field]).toBeUndefined();
  await expect(ledger.withdrawDeploy(key, why)).rejects.toThrow("No open deploy question to withdraw");
  expect(reports).toEqual([]);
});

/** Triage a hosted fix whose deployment target is set by `close`, beside an answered question and under an open deploy question. */
async function untargetedUnit(close: Partial<ClosePlan>) {
  const sha = "b".repeat(40), fix = "a".repeat(40);
  const verify = (plan: Partial<ClosePlan>) => ledger.triage(key, "verify", { verifyPr: pr.prUrl, reason: "merged reference",
    evidence: { prSearch: { command: "gh pr list", output: pr.prUrl }, mainRead: { command: "git rev-parse origin/main", output: sha },
      files: [], doneCheck: "Read-only hosted browser walk on principal-machine", verifySource: "explicit-pr", verifyPlan: { sha, targets: {}, close: {
        proofVersion: 3, proofClass: "hosted", need: "hosted-walk", proofHost: "principal-machine", tool: "browser", policyId: "f".repeat(64), fix,
        deploy: { production: "default-branch", check: "Publish {worker}", timeoutMs: 1000, requiredPaths: ["apps/**"], hosts: ["shop.google.com"] },
        paths: ["apps/web/print.ts"], workers: [], locations: {}, ...plan } } } });
  await verify(close);
  await ledger.ask(key, "label", "Should the label change?");
  const reply = answerFor("label", "Keep it.", [{ kind: "transcript", role: "user", text: "Keep it." }]);
  if (!reply.ok) throw Error("expected a verified answer");
  await ledger.resume(key, reply.ruling);
  const question = `Fleet could not confirm production deployment for ${key} via ${pr.prUrl}. Reply “retry”.`;
  await ledger.ask(key, "deploy-q", question);
  return { verify, question, fix };
}

test("a plan with no deployment target withdraws the open deploy question at triage and goes to a deployment walk without holding first", async () => {
  const { verify, question, fix } = await untargetedUnit({ hold: "No deployment target for the linked PR" });
  expect(ledger.peek()[0]).toMatchObject({ state: "held", deployPrompt: { ref: "deploy-q" }, parked: [{ ref: "deploy-q" }] });
  expect(ledger.peek()[0]!.deployHolds).toBeUndefined();
  await expect(ledger.deployWalk(key, "browser")).rejects.toThrow("No unconfirmed deployment to walk");
  const at = ++now;
  await verify({ untargeted: true });
  const why = "No deployment target maps to the merged change. A principal-machine walk on a production host confirms the deployment instead.";
  const unit = new Ledger(path).peek()[0]!;
  expect(unit).toMatchObject({ state: "awaiting-deploy", withdrawn: [{ ref: "deploy-q", question, why, at }], answers: { label: { quote: "Keep it." } } });
  for (const field of ["parked", "deployPrompt", "deployHolds", "note"] as const) expect(unit[field]).toBeUndefined();
  ++now;
  await ledger.deployWalk(key, "browser");
  const replayed = new Ledger(path, { onCorrupt: message => reports.push(message) }).peek()[0]!;
  expect(replayed).toMatchObject({ state: "walk-queued", deploy: { fix, checks: [], byWalk: "browser" }, withdrawn: [{ ref: "deploy-q", why, at }],
    answers: { label: { quote: "Keep it." } } });
  expect(reports).toEqual([]);
});

test("a plan with a deployment target still holds three times before its deployment goes to a walk", async () => {
  await untargetedUnit({ workers: ["shop"] });
  expect(ledger.peek()[0]).toMatchObject({ state: "awaiting-deploy", parked: [{ ref: "deploy-q" }] });
  await expect(ledger.deployWalk(key, "browser")).rejects.toThrow("No unconfirmed deployment to walk");
  expect(reports).toEqual([]);
});

test("a deploy question asked under a plan with no deployment target is withdrawn in any state without a hold count, and the replay accepts it", async () => {
  const { question } = await untargetedUnit({ hold: "No deployment target for the linked PR" });
  await ledger.reconcile(key, "blocked", { reason: "Bug still present", attempt: { command: "walk", output: "HTTP 500" } });
  const why = "The plan this question was asked under had no deployment target. The fresh plan replaces it.";
  const at = ++now;
  await ledger.withdrawDeploy(key, why);
  const unit = new Ledger(path, { onCorrupt: message => reports.push(message) }).peek()[0]!;
  expect(unit).toMatchObject({ state: "blocked", withdrawn: [{ ref: "deploy-q", question, why, at }], answers: { label: { quote: "Keep it." } } });
  for (const field of ["parked", "deployPrompt"] as const) expect(unit[field]).toBeUndefined();
  await expect(ledger.withdrawDeploy(key, why)).rejects.toThrow("No open deploy question to withdraw");
  expect(reports).toEqual([]);
});

test("a deploy question under a plan with a deployment target and no hold count cannot be withdrawn", async () => {
  await untargetedUnit({ workers: ["shop"] });
  await expect(ledger.withdrawDeploy(key, "The fresh plan replaces it.")).rejects.toThrow("No open deploy question to withdraw");
  expect(ledger.peek()[0]).toMatchObject({ parked: [{ ref: "deploy-q" }] });
});

test("a release survives partial overlap but cannot be answered after a different block withdraws it", async () => {
  const files = ["src/auth.ts", "src/session.ts"];
  const change = takeChange(files);
  const attempt = { command: "git grep", output: files.join("\n") };
  const reason = "touches off-limits paths: " + files.join(", ");
  await ledger.triage(key, "blocked", { reason, attempt, release: { change, files } });
  const asked = await ledger.ask(key, "auth", "Release both files?", undefined, { change, files });
  await expect(ledger.triage(key, "blocked", { reason, attempt, release: { change, files: [] } })).rejects.toThrow("Invalid triage release");
  now++;
  const partial = await ledger.triage(key, "blocked", { reason: "touches off-limits paths: src/session.ts", attempt,
    release: { change, files: ["src/session.ts"] } });
  expect(partial.parked).toEqual(asked.parked);
  expect(partial.withdrawn).toBeUndefined();

  now++;
  const blocked = await ledger.triage(key, "blocked", { reason: "missing done check", attempt });
  expect(blocked.parked).toBeUndefined();
  expect(blocked.withdrawn).toMatchObject([{ ref: "auth", at: now }]);
  const quote = `allow off-limits src/auth.ts for ${key}`;
  const ruling = releaseFor("auth", key, quote, [{ kind: "transcript", role: "user", text: quote }]);
  if (!ruling.ok) throw new Error(ruling.reason);
  await expect(ledger.resume(key, ruling.ruling)).rejects.toThrow("is not waiting on auth");
  expect((await ledger.get(key))!.answers).toBeUndefined();
});

test("replay preserves a release answered after an intervening triage in an older ledger", async () => {
  const files = ["src/auth.ts"];
  const change = takeChange(files);
  const otherChange = takeChange(["src/cart.ts"]);
  const ref = "auth";
  const quote = `allow off-limits src/auth.ts for ${key}`;
  const events = [
    { type: "triage", verdict: "blocked", reason: "touches off-limits paths: src/auth.ts", attempt: { command: "git grep", output: "src/auth.ts" } },
    { type: "ask", ref, reason: "Release src/auth.ts?", release: { change, files } },
    { type: "triage", verdict: "take", change: otherChange },
    { type: "resume", ref, quote, source: "transcript" },
  ];
  writeFileSync(path, events.map((event, at) => JSON.stringify({ ...event, key, at })).join("\n") + "\n");
  const unit = (await ledger.get(key))!;
  expect(reports).toEqual([]);
  expect(releasedPaths(key, unit.answers, change)).toEqual(files);
  expect(releasedPaths(key, unit.answers, otherChange)).toEqual([]);
});

test("the writer refuses, under the lock, an event the replay would skip and leaves the ledger as it was", async () => {
  await ledger.triage(key, "take");
  const before = readFileSync(path);
  const files = ["src/a.ts"];
  files[2] = "src/b.ts";
  await expect(ledger.ask(key, "release", "Release src/b.ts for this change?", undefined, { change: "cart total", files }))
    .rejects.toThrow("Replay would reject this ask for fleet/worker#1: skipping corrupt ledger line (Error: Invalid release question)");
  expect(readFileSync(path)).toEqual(before);
  expect((await ledger.get(key))!.parked).toBeUndefined();
  expect(reports).toEqual([]);
});
