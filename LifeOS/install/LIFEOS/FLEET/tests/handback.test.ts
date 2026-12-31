import { useBoxState } from "./box-state";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, collect, readTar, stage, unsafeEntry } from "../lib/worker";
import type { Transport } from "../lib/types";

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };

// A stand-in box: the command runs here through sh with its own HOME, so the real staging and collect code runs end to end.
const boxHome = temp("fleet-box-");
// Staging runs the box's retention first, with the bun a box keeps in ~/.bun/bin.
mkdirSync(join(boxHome, ".bun/bin"), { recursive: true });
symlinkSync(process.execPath, join(boxHome, ".bun/bin/bun"));
const transport: Transport = (_m, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: boxHome } });
const host = { name: "testbox", ssh: "testbox" };
useBoxState(boxHome, host.name);

describe("readTar and unsafeEntry", () => {
  test("reads regular files and marks links as other", () => {
    const d = temp("fleet-tar-");
    writeFileSync(join(d, "f.txt"), "hello");
    Bun.spawnSync(["ln", "-s", "f.txt", join(d, "l")]);
    const tar = Bun.spawnSync(["tar", "-cf", "-", "-C", d, "f.txt", "l"], { env: { ...process.env, COPYFILE_DISABLE: "1" } }).stdout;
    const e = readTar(new Uint8Array(tar));
    expect(e.find((x) => x.name === "f.txt")?.kind).toBe("file");
    expect(new TextDecoder().decode(e.find((x) => x.name === "f.txt")!.data)).toBe("hello");
    expect(e.find((x) => x.name === "l")?.kind).toBe("other");
  });
  test("names that leave the folder are unsafe", () => {
    expect(unsafeEntry("../x")).toBe(true);
    expect(unsafeEntry("/etc/passwd")).toBe(true);
    expect(unsafeEntry("a/../../b")).toBe(true);
    expect(unsafeEntry("./a/b")).toBe(false);
  });
});

describe("stage → collect → cleanup", () => {
  test("a build run's writes, additions and removals come back; what stayed is untouched; the box keeps nothing", async () => {
    const cwd = temp("fleet-task-");
    writeFileSync(join(cwd, "a.txt"), "a0");
    writeFileSync(join(cwd, "b.txt"), "b0");
    writeFileSync(join(cwd, ".env"), "LOCAL=1");
    const id = `t-${Date.now()}`;
    const staged = await stage({ host, id, cwd, prompt: "do it", transport });
    expect(staged.shipped.sort()).toEqual(["a.txt", "b.txt"]);
    const work = join(boxHome, "fleet", "worker", id, "work");
    expect(existsSync(join(work, ".env"))).toBe(false);
    // The model's work on the box.
    writeFileSync(join(work, "a.txt"), "a1");
    unlinkSync(join(work, "b.txt"));
    mkdirSync(join(work, "new"), { recursive: true });
    writeFileSync(join(work, "new", "c.txt"), "c1");
    writeFileSync(join(boxHome, "fleet", "worker", id, "final.txt"), "done");
    const got = await collect({ staged, cwd, build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.final).toBe("done");
    expect(got.changed.sort()).toEqual(["a.txt", "new/c.txt"]);
    expect(got.removed).toEqual(["b.txt"]);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a1");
    expect(readFileSync(join(cwd, "new", "c.txt"), "utf8")).toBe("c1");
    expect(existsSync(join(cwd, "b.txt"))).toBe(false);
    expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("LOCAL=1");
    await cleanup({ host, id, transport });
    expect(existsSync(join(boxHome, "fleet", "worker", id))).toBe(false);
  });

  test("a file kept home for its contents is never overwritten by the box", async () => {
    const cwd = temp("fleet-task-");
    const key = ["ghp", "_", "B".repeat(36)].join("");
    writeFileSync(join(cwd, "settings.json"), `{"t":"${key}"}`);
    writeFileSync(join(cwd, "ok.txt"), "x");
    const id = `t-kept-${Date.now()}`;
    const staged = await stage({ host, id, cwd, prompt: "x", transport });
    expect(staged.stayed).toContainEqual({ path: "settings.json", why: "credential-shaped contents" });
    writeFileSync(join(boxHome, "fleet", "worker", id, "work", "settings.json"), "from the box");
    const got = await collect({ staged, cwd, build: true, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed).toEqual([]);
    expect(got.skipped).toContain("settings.json (kept here at staging)");
    expect(readFileSync(join(cwd, "settings.json"), "utf8")).toContain(key);
    await cleanup({ host, id, transport });
  });
  test("a brief holding a secret never leaves", async () => {
    const cwd = temp("fleet-task-");
    await expect(stage({ host, id: `t-brief-${Date.now()}`, cwd, prompt: `use ${["ghp", "_", "C".repeat(36)].join("")}`, transport })).rejects.toThrow(/credential-shaped/);
  });
  test("an audit run brings back no file changes", async () => {
    const cwd = temp("fleet-task-");
    writeFileSync(join(cwd, "a.txt"), "a0");
    const id = `t-audit-${Date.now()}`;
    const staged = await stage({ host, id, cwd, prompt: "look", transport });
    writeFileSync(join(boxHome, "fleet", "worker", id, "work", "a.txt"), "changed");
    const got = await collect({ staged, cwd, build: false, sessionsHome: temp("fleet-ses-"), transport });
    expect(got.changed).toEqual([]);
    expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a0");
    await cleanup({ host, id, transport });
  });
});
