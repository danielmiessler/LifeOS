import "./offline";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import type { Ledger as LedgerType, Outcome, Unit } from "../lib/ledger";
import { beforeCommand, proves, readyToClose, verifyCommand, type VerifyPlan } from "../lib/verify";

// The standalone Fleet snapshot omits the install path helpers. Every test supplies a ledger path.
const standalone = !existsSync(join(import.meta.dir, "../../TOOLS/Paths.ts"));
if (standalone) mock.module("../lib/roster", () => ({ lifeosDir: () => { throw new Error("Expected explicit ledger path"); } }));
const { Ledger } = await import("../lib/ledger");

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

test("a delta reservation survives replay and excludes another review of the same PR head", async () => {
  const prDelta = { prUrl: pr.prUrl, branch: "updates", head: "a".repeat(40), name: "Audit", reviewed: ["c".repeat(40)] };
  await ledger.triage(key, "take");
  await ledger.dispatch(key, run);
  await ledger.finish(key, run.runId, pr);
  await ledger.dispatch(key, { ...run, runId: "delta", prDelta });
  await ledger.finish(key, "delta", pr);
  const replay = new Ledger(path, { now: () => now });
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
  await ledger.finish(key, "stopped", { ...pr, reason: "Fleet unit failed: oom-kill (ExecMainStatus=9)" });
  const replay = new Ledger(path, { now: () => now });
  await replay.dispatch(key, { ...run, runId: "retry", prRepair });
  await replay.finish(key, "retry", { ...pr, prHead: head });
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
