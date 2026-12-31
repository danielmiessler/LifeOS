import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { avoidFor, carryBrief, carryFor, cutLane, keptLane, lostRun, reviewable } from "../lib/carry";
import { earlierPatch } from "../lib/dispatch-gates";
import type { Attempt, Unit } from "../lib/ledger";

const KEY = "acme/shop#7", LANES = ["astra", "opus", "sonnet", "sol"];
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fleet-carry-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const runDir = (id: string) => join(dir, id);

/** A finished run's folder and its ledger row. */
function ran(runId: string, lane: string, o: { patch?: string; saved?: string; builtOn?: string[] } & Partial<Attempt> = {}): Attempt {
  const { patch, saved, builtOn, ...row } = o;
  mkdirSync(runDir(runId), { recursive: true });
  writeFileSync(join(runDir(runId), "orchestrator.json"), JSON.stringify({ runId, lane, ...(builtOn && { builtOn }) }));
  writeFileSync(join(runDir(runId), `${lane}-result.json`), "{}");
  if (patch !== undefined) writeFileSync(join(runDir(runId), `${lane}-run.patch`), patch);
  if (saved !== undefined) writeFileSync(join(runDir(runId), "timeout.patch"), saved);
  return { runId, files: ["a.ts"], route: { lane, tier: "high", why: "" }, outcome: "failed", transport: false, reason: "tests failed", ...row } as unknown as Attempt;
}
const unit = (attempts: Attempt[], more: Partial<Unit> = {}) =>
  ({ key: KEY, attempts, attemptsAtTriage: 0, triage: { evidence: { files: ["a.ts"] } }, ...more }) as unknown as Unit;
const patchOf = (runId: string, lane: string) => join(runDir(runId), `${lane}-run.patch`);

test("a failed build's patch, reason and check output go to the next build, past an advisor's retry", () => {
  const checks = [{ command: "bun run test fail", output: "1 failed" }];
  const failed = ran("r1", "astra", { patch: "diff", failedChecks: checks });
  const want = { runId: "r1", lane: "astra", failures: 1, patches: [patchOf("r1", "astra")], reason: "tests failed", checks, findings: [] };
  expect(carryFor(unit([failed]), runDir)).toEqual(want);
  expect(carryFor(unit([failed], { attemptsAtTriage: 1 }), runDir)).toEqual(want);
});

test("a run stopped at its time limit leaves its saved edits, filed under its lane", () => {
  const carry = carryFor(unit([ran("r1", "astra", { patch: "", saved: "half done" })]), runDir);
  expect(carry?.patches).toEqual([patchOf("r1", "astra")]);
  expect(readFileSync(patchOf("r1", "astra"), "utf8")).toBe("half done");
});

test("transport failures and lost runs in between hide nothing, and a chain keeps every patch in order", () => {
  const first = ran("r1", "astra", { patch: "one" });
  const second = ran("r2", "sol", { patch: "two", builtOn: [patchOf("r1", "astra")] });
  const noise = [ran("r3", "opus", { transport: true }), ran("r4", "opus", { outcome: "abandoned" })];
  expect(carryFor(unit([first, second, ...noise]), runDir)).toMatchObject({ runId: "r2", lane: "sol", failures: 1,
    patches: [patchOf("r1", "astra"), patchOf("r2", "sol")] });
  const unchanged = ran("r5", "sol", { patch: "", builtOn: [patchOf("r1", "astra"), patchOf("r2", "sol")] });
  expect(carryFor(unit([first, second, ...noise, unchanged]), runDir)).toMatchObject({ runId: "r5", failures: 2,
    patches: [patchOf("r1", "astra"), patchOf("r2", "sol")] });
});

test("a run stopped with no edits does not hide what the code before it still needs", () => {
  const first = ran("r1", "sol", { patch: "one", reason: "1 review finding not answered (R1)" });
  const findings = [{ id: "R1", severity: "high", summary: "empty cart" }];
  writeFileSync(join(runDir("r1"), "repair.json"), JSON.stringify({ findings }));
  const blank = (id: string) => ran(id, "sol", { saved: "", builtOn: [patchOf("r1", "sol")], reason: "the run ended timeout" });
  expect(carryFor(unit([first, blank("r2"), blank("r3")]), runDir)).toMatchObject({ runId: "r1", lane: "sol", failures: 3,
    reason: "1 review finding not answered (R1)", findings, patches: [patchOf("r1", "sol")] } as never);
  const only = blank("r2");
  expect(carryFor(unit([only]), runDir)).toMatchObject({ runId: "r2", reason: "the run ended timeout" });
});

test("a build whose quality run was lost keeps its code and counts against no lane", () => {
  const quality = { runId: "q1", head: "a".repeat(40) } as unknown as Attempt["quality"];
  const lost = ran("r2", "deepseek", { patch: "two", transport: true, quality, reason: "quality workers were lost" });
  const first = ran("r1", "deepseek", { patch: "one" });
  expect(carryFor(unit([first, lost]), runDir)).toMatchObject({ runId: "r2", lane: "deepseek", failures: 1, reason: "quality workers were lost" });
  expect([lostRun(lost), lostRun(ran("r3", "opus", { transport: true }))]).toEqual([false, true]);
  // The finished build supersedes an older cut one; a lost worker says nothing about which run was last.
  const cut = ran("r4", "opus", { reason: "the run ended timeout" });
  expect([cutLane(unit([cut, lost])), cutLane(unit([cut, ran("r5", "astra", { transport: true })]))]).toEqual([undefined, "opus"]);
});

test("nothing is carried from an empty build, a PR's run, a verification, another batch or other files", () => {
  const row = (more: Partial<Attempt>) => unit([ran("r1", "astra", { patch: "diff", ...more })]);
  expect(carryFor(row({}), runDir)).not.toBeNull();
  expect(carryFor(row({ prUrl: "https://github.com/acme/shop/pull/1" }), runDir)).toBeNull();
  expect(carryFor(row({ verifySha: "a".repeat(40) }), runDir)).toBeNull();
  expect(carryFor(row({ batchKeys: [KEY, "acme/shop#8"] }), runDir)).toBeNull();
  expect(carryFor(row({ files: ["b.ts"] }), runDir)).toBeNull();
  expect(carryFor(unit([ran("r2", "astra", { patch: "" })]), runDir)).toBeNull();
});

test("an older batch ends the search without hiding a later build of the same issue", () => {
  const batch = ran("r1", "opus", { patch: "both", batchKeys: [KEY, "acme/shop#8"] });
  expect(carryFor(unit([batch, ran("r2", "opus", { patch: "own" })]), runDir)).toMatchObject({ runId: "r2", failures: 1, patches: [patchOf("r2", "opus")] });
});

test("a test-only build sent back for its proof keeps its tests without a strike, and review findings come along", () => {
  expect(carryFor(unit([ran("r1", "opus", { patch: "tests", outcome: "retry-proof" })]), runDir)).toMatchObject({ lane: "opus", failures: 0, findings: [] });
  const reviewed = ran("r2", "opus", { patch: "fix" });
  const findings = [{ id: "R1", severity: "high", summary: "empty cart" }];
  const advisory = [{ id: "R2", severity: "medium", summary: "saved carts" }];
  writeFileSync(join(runDir("r2"), "repair.json"), JSON.stringify({ findings, advisory }));
  expect(carryFor(unit([reviewed]), runDir)).toMatchObject({ findings, advisory } as never);
});

test("the overlap gate reads one build's patch, never the last step of several", () => {
  const first = { ...ran("r1", "astra", { patch: "one" }), files: ["a.ts"] };
  expect(earlierPatch(unit([first]), runDir)).toBe("one");
  expect(earlierPatch(unit([first, ran("r2", "astra", { patch: "two", builtOn: [patchOf("r1", "astra")] })]), runDir)).toBeUndefined();
  const stopped = ran("r3", "astra", { patch: "", saved: "half", builtOn: [patchOf("r1", "astra")] });
  expect(earlierPatch(unit([first, stopped]), runDir)).toBeUndefined();
});

test("a retry goes to a lane that has room instead of waiting on one that does not", () => {
  const carry = carryFor(unit([ran("r1", "astra", { patch: "one" })]), runDir);
  expect(avoidFor(carry, ["astra", "opus"], [], lane => lane === "opus")).toEqual(["astra"]);
  expect(avoidFor(carry, LANES, [], lane => lane !== "astra")).toEqual(["astra", "opus", "sonnet"]);
  expect(avoidFor(carry, ["astra", "opus"], [], () => false)).toEqual(["opus"]);
});

test("the builder keeps its code once, then another lane takes it, one that leaves an independent reviewer", () => {
  const one = ran("r1", "astra", { patch: "one" });
  const two = ran("r2", "astra", { patch: "two", builtOn: [patchOf("r1", "astra")] });
  const once = carryFor(unit([one]), runDir), twice = carryFor(unit([one, two]), runDir);
  expect(keptLane(once)).toBe("astra");
  expect(keptLane(twice)).toBeUndefined();
  expect(avoidFor(once, LANES, [])).toEqual(["opus", "sonnet"]);
  expect(avoidFor(twice, LANES, [])).toEqual(["astra", "opus", "sonnet"]);
  // With no such lane left another still builds, and with none at all the last one does.
  expect(avoidFor(twice, ["astra", "opus"], [])).toEqual(["astra"]);
  expect(avoidFor(twice, ["astra"], [])).toEqual([]);
  expect(avoidFor(null, LANES, ["opus"])).toEqual(["opus"]);
});

test("a build killed for memory is not counted against its lane", () => {
  const oom = ran("r1", "astra", { patch: "one", reason: "the run ended error: Fleet unit failed: oom-kill" });
  expect(carryFor(unit([oom, ran("r2", "astra", { patch: "two" })]), runDir)?.failures).toBe(1);
});

test("code both reviewing labs built has no independent reviewer", () => {
  expect(reviewable(["/x/astra-run.patch"], "opus")).toBe(false);
  expect(reviewable(["/x/opus-run.patch", "/x/deepseek-run.patch"], "astra")).toBe(false);
  expect(reviewable(["/x/astra-run.patch", "/x/deepseek-run.patch"], "sol")).toBe(true);
  expect(reviewable(["/x/sonnet-run.patch"], "opus")).toBe(true);
});

test("the brief keeps the end of a long check output inside its fence", () => {
  const text = carryBrief({ runId: "r1", lane: "astra", failures: 1, patches: [], findings: [], reason: "tests failed",
    checks: [{ command: "test", output: "x".repeat(9_000) + "\n```\nthe assertion" }] }, "c".repeat(40));
  expect(text).toContain("the assertion\n````");
  expect(text.length).toBeLessThan(7_500);
  const long = carryBrief({ runId: "r1", lane: "astra", failures: 1, patches: [], findings: [], reason: "x".repeat(300_000), checks: [] }, "c".repeat(40));
  expect(long.length).toBeLessThan(6_000);
});

test("a lane that would use up the last configured reviewer is refused the earlier code", () => {
  const left = (builders: ReadonlySet<string | undefined>) => ["opus", "sonnet"].some(lane => !builders.has(lane));
  const patches = [patchOf("r1", "opus")];
  expect(reviewable(patches, "opus", left)).toBe(true);
  expect(reviewable(patches, "sonnet")).toBe(true);
  expect(reviewable(patches, "sonnet", left)).toBe(false);
});
