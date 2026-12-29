import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchCleanCommand, CLEAN_COMMAND, LEASE_MINUTES, newBatchId } from "../jobs/run";
import * as jobs from "../jobs/run";
import { gcCommand } from "../lib/toolchain";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };

const old = (f: string) => { const t = Date.now() / 1000 - (LEASE_MINUTES + 5) * 60; utimesSync(f, t, t); };
function fakeHome() {
  const home = temp("fleet-clean-");
  const F = join(home, "fleet");
  for (const d of ["u/unit1", "trees/abc", "worker/live-run", "worker/leased-run", "worker/dead-run", "worker/.hidden-run", "skiffs/x", "..odd"]) mkdirSync(join(F, d), { recursive: true });
  for (const d of ["leased-run", "dead-run"]) writeFileSync(join(F, "worker", d, "lease"), "");
  old(join(F, "worker", "dead-run", "lease"));
  writeFileSync(join(F, "worker", "dead-run", "play.pid"), "999999");
  writeFileSync(join(F, "worker", "stray-file"), "");
  symlinkSync(join(home, "nowhere"), join(F, "worker", "dangling"));
  return { home, F };
}
const run = (home: string, cmd: string, shell = "/bin/sh") => Bun.spawnSync([shell, ...(shell.endsWith("zsh") ? ["-f"] : []), "-c", cmd], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });

describe("cleanup scoping", () => {
  test("a batch clean removes only that batch's own folders; a second batch on the same head keeps its files", () => {
    const { home, F } = fakeHome();
    const [mine, other] = [newBatchId(), newBatchId()];
    for (const d of [`u/${mine}/unit1`, `trees/${mine}/abc`, `u/${other}/unit2`, `trees/${other}/def`]) mkdirSync(join(F, d), { recursive: true });
    expect(run(home, batchCleanCommand(mine)).exitCode).toBe(0);
    expect(existsSync(join(F, "u", mine))).toBe(false);
    expect(existsSync(join(F, "trees", mine))).toBe(false);
    expect(existsSync(join(F, "u", other, "unit2"))).toBe(true);
    expect(existsSync(join(F, "trees", other, "def"))).toBe(true);
    expect(existsSync(join(F, "worker", "live-run"))).toBe(true);
    expect(() => batchCleanCommand("../worker")).toThrow("batch id");
  });

  for (const shell of ["/bin/sh", "/bin/zsh"]) {
    test(`fleet clean under ${shell}: keeps live and leased runs, removes the rest`, async () => {
      const { home, F } = fakeHome();
      const p = Bun.spawn(["/bin/sh", "-c", "sleep 30"], { stdout: "ignore", stderr: "ignore" });
      writeFileSync(join(F, "worker", "live-run", "play.pid"), String(p.pid));
      try {
        const r = run(home, CLEAN_COMMAND, shell);
        expect(r.exitCode).toBe(0);
        expect(r.stdout.toString()).toContain("kept live run live-run");
        expect(r.stdout.toString()).toContain("kept leased run leased-run");
        expect(existsSync(join(F, "worker", "live-run"))).toBe(true);
        expect(existsSync(join(F, "worker", "leased-run"))).toBe(true);
        for (const gone of ["worker/dead-run", "worker/.hidden-run", "worker/stray-file", "worker/dangling", "u", "skiffs", "..odd"]) expect(existsSync(join(F, gone))).toBe(false);
      } finally { p.kill(); await p.exited; }
      old(join(F, "worker", "leased-run", "lease"));
      expect(run(home, CLEAN_COMMAND, shell).exitCode).toBe(0);
      expect(existsSync(F)).toBe(false);
    });
  }

  test("refuses, and removes nothing, when the fleet folder is a link elsewhere", () => {
    const home = temp("fleet-clean-link-");
    const outside = join(home, "precious");
    mkdirSync(join(outside, "keep"), { recursive: true });
    symlinkSync(outside, join(home, "fleet"));
    const r = run(home, CLEAN_COMMAND);
    expect(r.exitCode).toBe(3);
    expect(existsSync(join(outside, "keep"))).toBe(true);
    const home2 = temp("fleet-clean-link2-");
    mkdirSync(join(home2, "fleet"));
    symlinkSync(outside, join(home2, "fleet", "worker"));
    expect(run(home2, CLEAN_COMMAND).exitCode).toBe(3);
    expect(existsSync(join(outside, "keep"))).toBe(true);
  });

  test("clean on a machine with no fleet folder succeeds", () => {
    expect(run(temp("fleet-clean-empty-"), CLEAN_COMMAND).exitCode).toBe(0);
  });
});

describe("fleet clean and standing repos", () => {
  test("a dead run's worktree record is pruned; the bare repo and its commits stay", () => {
    const home = temp("fleet-clean-repo-");
    const g = (...a: string[]) => Bun.spawnSync(["git", ...a], { stdout: "pipe", stderr: "pipe" });
    const src = join(home, "src");
    mkdirSync(src);
    writeFileSync(join(src, "f"), "1");
    g("-C", src, "init", "-q"); g("-C", src, "add", "f"); g("-C", src, "-c", "user.name=t", "-c", "user.email=t@google.com", "commit", "-qm", "c");
    const bare = join(home, "fleet-repos", "0123456789abcdef.git");
    g("clone", "-q", "--bare", src, bare);
    const work = join(home, "fleet", "worker", "dead", "work");
    mkdirSync(join(home, "fleet", "worker", "dead"), { recursive: true });
    g("-C", bare, "worktree", "add", "-q", "--detach", work, "HEAD");
    expect(g("-C", bare, "worktree", "list").stdout.toString().trim().split("\n").length).toBe(2);
    expect(run(home, CLEAN_COMMAND).exitCode).toBe(0);
    expect(existsSync(join(home, "fleet"))).toBe(false);
    expect(g("-C", bare, "worktree", "list").stdout.toString().trim().split("\n").length).toBe(1);
    expect(g("-C", bare, "rev-parse", "HEAD").exitCode).toBe(0);
  });
});

describe("fleet clean and odd names", () => {
  test("a worker entry with a newline in its name removes only itself", () => {
    const home = temp("fleet-clean-nl-");
    const W = join(home, "fleet", "worker");
    mkdirSync(join(W, "evil\nprecious"), { recursive: true });
    mkdirSync(join(home, "precious", "keep"), { recursive: true });
    const r = Bun.spawnSync(["/bin/sh", "-c", `cd "$HOME" && ${CLEAN_COMMAND}`], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(home, "precious", "keep"))).toBe(true);
    expect(existsSync(join(home, "fleet"))).toBe(false);
  });
});

test("clean removes a checks run its coordinator lost, and keeps a live or leased one", () => {
  const home = temp("fleet-checks-"), worker = join(home, "fleet/worker");
  const lost = (n: number, checksOnly = true) => {
    const d = join(worker, `checks-00000000-0000-4000-8000-00000000000${n}`);
    mkdirSync(join(d, "work"), { recursive: true });
    writeFileSync(join(d, "run-caps.ts"), "");
    writeFileSync(join(d, "spec.json"), JSON.stringify(checksOnly ? { checksOnly } : {}));
    return d;
  };
  const ended = lost(1), interrupted = lost(2), live = lost(3), leased = lost(4), other = lost(5, false);
  writeFileSync(join(ended, "unit.result"), "Result=success\n");
  writeFileSync(join(live, "play.pid"), String(process.pid));
  writeFileSync(join(leased, "lease"), "");
  expect(run(home, gcCommand(1024 ** 3)).exitCode).toBe(0);
  for (const dir of [ended, interrupted, live, leased, other]) expect(existsSync(dir)).toBe(true);
  expect(run(home, CLEAN_COMMAND).exitCode).toBe(0);
  for (const dir of [ended, interrupted]) expect(existsSync(dir)).toBe(false);
  for (const dir of [live, leased, other]) expect(existsSync(dir)).toBe(true);
});

test("clean expires finished records and evicts oldest first under pressure, preserving active, incomplete and uncollected units", () => {
  const home = temp("fleet-records-"), worker = join(home, "fleet/worker");
  const record = (name: string, days: number, collected = true) => {
    const d = join(worker, name);
    mkdirSync(join(d, "work"), { recursive: true });
    writeFileSync(join(d, "out.jsonl"), "x".repeat(128 * 1024));
    if (collected) writeFileSync(join(d, "handed-back"), "");
    const marker = join(d, "exit");
    writeFileSync(marker, "0");
    const t = Date.now() / 1000 - days * 86400;
    utimesSync(marker, t, t);
    return d;
  };
  const expired = record("old", 8), first = record("first", 3), last = record("last", 2);
  const live = record("live", 9), leased = record("leased", 9), pending = record("pending", 9), uncollected = record("uncollected", 9, false);
  writeFileSync(join(live, "play.pid"), String(process.pid));
  writeFileSync(join(leased, "lease"), "");
  rmSync(join(pending, "exit"));
  for (const file of ["run-caps.ts", "spec.json", "ended"]) writeFileSync(join(pending, file), "");
  expect(run(home, CLEAN_COMMAND).exitCode).toBe(0);
  expect(existsSync(expired)).toBe(false);
  expect(existsSync(first)).toBe(true);
  // Every finished unit counts toward the budget, the ones that may not go yet included; room for those and one more.
  const bytes = (...ds: string[]) => ds.reduce((n, d) => n + Number.parseInt(Bun.spawnSync(["du", "-sk", d]).stdout.toString(), 10) * 1024, 0);
  expect(run(home, jobs.cleanCommand(bytes(live, leased, uncollected, last) + 64 * 1024)).exitCode).toBe(0);
  expect(existsSync(first)).toBe(false);
  expect(existsSync(last)).toBe(true);
  // Finished units that may not go yet still count: with no room left for them, clean says so after evicting the rest.
  const full = run(home, jobs.cleanCommand(0));
  expect(full.exitCode).not.toBe(0);
  expect(full.stderr.toString()).toContain("ceiling exceeded by protected entries");
  expect(existsSync(last)).toBe(false);
  for (const dir of [live, leased, pending, uncollected]) expect(existsSync(dir)).toBe(true);
});
