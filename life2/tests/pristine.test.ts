import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tool = join(import.meta.dir, "..", "tools", "CheckPristine.ts");
let repo = "";

function git(...args: string[]) {
  const r = Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}
function run(...args: string[]) {
  return runIn(repo, ...args);
}
function runIn(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", tool, ...args], { cwd });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "life2-pristine-"));
  git("init", "-q");
  mkdirSync(join(repo, "LifeOS"));
  writeFileSync(join(repo, "LifeOS/a.md"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "base");
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("CheckPristine", () => {
  test("clean tree exits 0", () => {
    expect(run("--base", "HEAD").code).toBe(0);
  });
  test("adding life2 files keeps exit 0", () => {
    mkdirSync(join(repo, "life2"));
    writeFileSync(join(repo, "life2/x.ts"), "export {};\n");
    git("add", "-A");
    expect(run("--base", "HEAD").code).toBe(0);
  });
  test("editing LifeOS exits 1 and prints the path", () => {
    writeFileSync(join(repo, "LifeOS/a.md"), "two\n");
    const r = run("--base", "HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("LifeOS/a.md");
  });
  test("detects edits when run from a subdirectory", () => {
    const r = runIn(join(repo, "life2"), "--base", "HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("LifeOS/a.md");
  });
  test("reports untracked files under LifeOS", () => {
    git("checkout", "--", "LifeOS/a.md");
    expect(run("--base", "HEAD").code).toBe(0);
    writeFileSync(join(repo, "LifeOS/new.md"), "n\n");
    const r = runIn(join(repo, "life2"), "--base", "HEAD");
    expect(r.code).toBe(1);
    expect(r.out).toContain("LifeOS/new.md");
  });
  test("missing --base exits 2", () => {
    expect(run().code).toBe(2);
  });
});
