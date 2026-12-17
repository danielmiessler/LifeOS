import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runChecks, type CheckResult, type CheckSpec } from "../jobs/claude-play";
import { changedPackages, scopedChecks } from "../jobs/check-scope";
import { repoChecks } from "../lib/repo";
import { checksStatus, fleetChecks } from "../../TOOLS/lib/WorkerRun";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const PREFIX = ["bwrap", "--ro-bind", "/usr", "/usr", "--chdir", "/w"];
const STARTED = "fleet-check-started-7f3a\n";
const spec = (kind: CheckSpec["kind"], script: string, extra: Partial<CheckSpec> = {}): CheckSpec => ({ kind, script, timeoutMs: 60_000, ...extra });

// The org/project shape: turbo at the root, each app and package with its own scripts.
function monorepo(workspaces: unknown = ["apps/*", "packages/*"]) {
  const root = mkdtempSync(join(tmpdir(), "fleet-scope-"));
  roots.push(root);
  const w = join(root, "work");
  const pkg = (dir: string, manifest: object) => { mkdirSync(join(w, dir), { recursive: true }); writeFileSync(join(w, dir, "package.json"), JSON.stringify(manifest)); };
  pkg(".", { private: true, ...(workspaces === null ? {} : { workspaces }), scripts: { test: "turbo run test", typecheck: "turbo run typecheck" } });
  pkg("apps/app-a", { scripts: { test: "vitest run app-a", typecheck: "tsc -p app-a" } });
  pkg("apps/app-a/test/fixtures/pkg", { scripts: { test: "fixture" } });
  pkg("apps/app-e", { scripts: { test: "vitest run app-e", typecheck: "tsc -p app-e" } });
  pkg("apps/legacy", { scripts: { test: "legacy" } });
  pkg("packages/ui", { scripts: { test: "vitest run ui" } });
  mkdirSync(join(w, "apps", "removed"), { recursive: true });
  mkdirSync(join(w, "tools"), { recursive: true });
  return { w, box: { os: "linux", realHome: "/srv/fleet-test/x", run: root, work: w, audit: false } as Parameters<typeof runChecks>[0] };
}

const CHANGED = ["apps/app-a/src/a.ts", "apps/app-a/test/fixtures/pkg/index.js", "packages/ui/button.tsx", "README.md", "package-lock.json", "tools/x.ts", "apps/removed/gone.ts"];

describe("checks judge the packages the change touches", () => {
  test("a changed file belongs to the workspace holding it; root files, fixtures and removed packages add none", () => {
    const { w } = monorepo();
    expect(changedPackages(w, CHANGED)).toEqual(["apps/app-a", "packages/ui"]);
    expect(changedPackages(w, [])).toEqual([]);
    expect(changedPackages(w, ["README.md"])).toEqual([]);
    expect(changedPackages(monorepo({ packages: ["./apps/*/", "!apps/legacy"] }).w, ["apps/legacy/a.ts", "apps/app-a/a.ts", "packages/ui/a.ts"])).toEqual(["apps/app-a"]);
    // A repo with no workspaces is one package: its root.
    expect(changedPackages(monorepo(null).w, ["apps/app-a/a.ts"])).toEqual(["."]);
  });

  test("each check runs in each touched package with that package's own script, never the root's turbo, and reads its worst result", async () => {
    const { w, box } = monorepo();
    const launches: [string, string][] = [];
    const fake = (cmd: string[]) => {
      launches.push([cmd[cmd.indexOf("--chdir") + 1]!, cmd.at(-1)!]);
      return { status: cmd.at(-1) === "vitest --maxWorkers=1 run app-a" ? 1 : 0, timedOut: false, out: STARTED + cmd.at(-1) };
    };
    const emitted: CheckResult[] = [];
    const r = await scopedChecks([spec("test", "test"), spec("typecheck", "typecheck")], CHANGED, changedPackages(w, CHANGED),
      async (dir, c) => (await runChecks(box, PREFIX, dir, [c], {}, fake))[0]!, (c) => emitted.push(c));
    expect(launches).toEqual([[join(w, "apps/app-a"), "vitest --maxWorkers=1 run app-a"], [join(w, "packages/ui"), "vitest --maxWorkers=1 run ui"], [join(w, "apps/app-a"), "tsc -p app-a"]]);
    expect(r.map((c) => [c.script, c.outcome, c.exit])).toEqual([["test", "fail", 1], ["typecheck", "missing", null]]);
    expect(r[0]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["apps/app-a", "fail"], ["packages/ui", "pass"]]);
    expect(r[1]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["apps/app-a", "pass"], ["packages/ui", "missing"]]);
    expect(r[0]!.tail).toContain("apps/app-a");
    expect(emitted).toEqual(r);
    // The coordinator reads one result per configured check, so a package's fail is never hidden by another's pass.
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: r })])!)).toBe("fail");
  });

  test("a configured check missing in one touched workspace makes the aggregate unknown", async () => {
    const { w, box } = monorepo();
    const checks = [spec("test", "test"), spec("typecheck", "typecheck")];
    const lines: string[] = [];
    await scopedChecks(checks, CHANGED, changedPackages(w, CHANGED),
      async (dir, c) => (await runChecks(box, PREFIX, dir, [c], {}, () => ({ status: 0, timedOut: false, out: STARTED })))[0]!,
      check => lines.push(JSON.stringify({ type: "fleet.check", run: "run", check })));
    const result = fleetChecks(lines, "run", checks)!;
    expect(checksStatus(result)).toBe("unknown");
    expect(result.map(c => c.outcome)).toEqual(["pass", "missing"]);
  });

  test("unavailable checks survive aggregation without masking real failures", async () => {
    const results = async (status: number) => {
      const { box } = monorepo();
      return scopedChecks([spec("test", "test")], CHANGED, ["apps/app-a", "packages/ui"], async (dir, c) =>
        (await runChecks(box, PREFIX, dir, [c], {}, () => ({
          started: true, status: dir === "apps/app-a" ? 127 : status, timedOut: false, out: "",
        })))[0]!);
    };
    const partial = await results(0);
    expect(partial[0]).toMatchObject({ outcome: "partial", partial: true, exit: null });
    expect(partial[0]!.tail).toContain("check unavailable: vitest not found");
    const status = (checks: CheckResult[]) => checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks })],
      undefined, [spec("test", "test")]));
    expect(status(partial)).toBe("partial");
    expect(status(await results(1))).toBe("fail");
  });

  test("a run with no changed files reports every check as skipped: no changes, and runs nothing", async () => {
    const never = async (): Promise<CheckResult> => { throw new Error("must not run"); };
    const r = await scopedChecks([spec("test", "test"), spec("typecheck", "typecheck"), spec("lint", "lint", { scope: "root" })], [], [], never);
    expect(r.map((c) => [c.script, c.outcome, c.tail, c.exit])).toEqual([
      ["test", "skipped", "no changes", null], ["typecheck", "skipped", "no changes", null], ["lint", "skipped", "no changes", null]]);
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: r })])!)).not.toBe("fail");
    const rootOnly = await scopedChecks([spec("test", "test")], ["README.md"], [], never);
    expect([rootOnly[0]!.outcome, rootOnly[0]!.tail]).toEqual(["skipped", "no workspace package changed"]);
  });

  test("a check the config names at the root runs once at the repo root", async () => {
    const f = join(monorepo().w, "..", "repos.json");
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/project": [{ kind: "test", script: "test" }, { kind: "lint", script: "lint:all", scope: "root" }] } }));
    const checks = repoChecks("git@h:o/project", f);
    expect(checks).toEqual([{ kind: "test", script: "test", timeoutMs: 1_800_000 }, { kind: "lint", script: "lint:all", timeoutMs: 1_800_000, scope: "root" }]);
    writeFileSync(f, JSON.stringify({ checks: { "git@h:o/project": [{ kind: "test", script: "test", scope: "everywhere" }] } }));
    expect(() => repoChecks("git@h:o/project", f)).toThrow(/scope/);
    const dirs: string[] = [];
    const ok = async (dir: string, c: CheckSpec): Promise<CheckResult> => { dirs.push(`${c.script}@${dir}`); return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 1, tail: "" }; };
    await scopedChecks(checks, ["apps/app-a/a.ts", "packages/ui/b.ts"], ["apps/app-a", "packages/ui"], ok);
    expect(dirs).toEqual(["test@apps/app-a", "test@packages/ui", "lint:all@."]);
  });

  test("only execution time reduces the next package's timeout", async () => {
    const budgets: number[] = [];
    await scopedChecks([spec("test", "test", { timeoutMs: 50 })], ["a/x", "b/x"], ["a", "b"], async (_dir, c) => {
      budgets.push(c.timeoutMs);
      await Bun.sleep(60);
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 12, tail: "" };
    });
    expect(budgets).toEqual([50, 38]);
  });

  test("one check's timeout covers all its packages, so the coordinator's check budget still holds", async () => {
    const budgets: number[] = [];
    const slow = async (_dir: string, c: CheckSpec): Promise<CheckResult> => {
      budgets.push(c.timeoutMs);
      await Bun.sleep(80);
      return { kind: c.kind, script: c.script, outcome: "pass", exit: 0, ms: 80, tail: "" };
    };
    const r = await scopedChecks([spec("test", "test", { timeoutMs: 50 })], ["a/x", "b/x"], ["a", "b"], slow);
    expect(budgets).toEqual([50]);
    expect(r[0]!.outcome).toBe("timeout");
    expect(r[0]!.packages!.map((p) => [p.dir, p.outcome])).toEqual([["a", "pass"], ["b", "timeout"]]);
  });
});
