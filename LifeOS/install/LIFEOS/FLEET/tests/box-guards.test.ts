import { useBoxState } from "./box-state";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitSource } from "../lib/repo";
import { FINISHED_BYTES, LEASE_MINUTES } from "../lib/retention";
import { gcCommand } from "../lib/toolchain";
import type { Transport } from "../lib/types";
import { cleanup, collect, stage, sweepCommand } from "../lib/worker";
import { USE_LONGEST_MS } from "../lib/use";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) { Bun.spawnSync(["chmod", "-R", "u+w", r]); rmSync(r, { recursive: true, force: true }); }
});
const temp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); roots.push(d); return d; };
useBoxState(temp("fleet-check-"), "guardbox");
const write = (path: string, text: string, mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text, { mode }); };
const git = (dir: string, ...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@google.com", ...a], { stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.toString().trim();
};
const URL = "https://google.com/fleet-test/guards";

/** A stand-in box: commands run here through sh with their own HOME, which holds bun and a stub npm/node. */
function box() {
  const home = temp("fleet-guardbox-");
  const bin = join(home, ".bun/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "bun"));
  write(join(bin, "node"), "#!/bin/sh\necho v22.14.0\n", 0o755);
  write(join(bin, "npm"), "#!/bin/sh\nset -eu\nif [ \"$1\" = --version ]; then echo 10.9.2; exit 0; fi\nmkdir -p node_modules/x\nprintf 'master\\n' > node_modules/x/index.js\n", 0o755);
  const transport: Transport = (_m, command) => ({ argv: ["/bin/sh", "-c", command], env: { HOME: home, FLEET_TEST_ANY_OS: "1" } });
  return { home, transport, host: { name: "guardbox", ssh: "guardbox" } };
}

describe("the repo's setup cannot reach the shared dependency master", () => {
  test("a .fleet/setup.sh that patches a linked dependency in place leaves the master as npm built it", async () => {
    const b = box();
    const repo = temp("fleet-guardrepo-");
    git(repo, "init", "-q");
    write(join(repo, "package.json"), "{}");
    write(join(repo, "package-lock.json"), "{}");
    write(join(repo, ".gitignore"), "node_modules\n");
    // What patch-package and friends do: make the file writable, then edit it where it is.
    write(join(repo, ".fleet/setup.sh"), "if [ -f node_modules/x/index.js ]; then chmod u+w node_modules/x/index.js; printf 'patched\\n' >> node_modules/x/index.js; fi\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "c1");
    git(repo, "remote", "add", "origin", URL + ".git");
    const src = gitSource(repo, [URL]);
    if (!src.ok) throw new Error(src.why);
    const id = `guard-deps-${Date.now()}`;
    await stage({ host: b.host, id, cwd: repo, prompt: "x", transport: b.transport, git: src.src });
    const masters = join(b.home, "fleet-cache/deps");
    const master = Bun.spawnSync(["find", masters, "-path", "*/node_modules/x/index.js"]).stdout.toString().trim();
    expect(master).not.toBe("");
    expect(readFileSync(master, "utf8")).toBe("master\n");
    const linked = join(b.home, "fleet/worker", id, "work/node_modules/x/index.js");
    // Linux boxes hard-link the master; a macOS test host clones files (APFS), so only Linux shares the inode.
    if (process.platform === "linux") expect(statSync(linked).ino).toBe(statSync(master).ino);
    expect(readFileSync(linked, "utf8")).toBe("master\n");
    await cleanup({ host: b.host, id, transport: b.transport });
  });
});

describe("a finished run stays on the box until the coordinator has collected it", () => {
  async function gc(home: string, results: number) {
    const r = Bun.spawnSync(["/bin/sh", "-c", gcCommand(40 * 1024 ** 3, 8 * 1024 ** 3, results)], { env: { HOME: home, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":") }, stderr: "pipe" });
    return { code: r.exitCode, err: r.stderr.toString() };
  }
  function run(home: string, name: string, o: { endedHoursAgo: number; leaseAged: boolean; acked: boolean; kb?: number }) {
    const d = join(home, "fleet/worker", name);
    write(join(d, "work/out.bin"), "x".repeat((o.kb ?? 256) * 1024));
    write(join(d, "lease"), "");
    write(join(d, "exit"), "0");
    if (o.acked) write(join(d, "handed-back"), "");
    const ended = Date.now() / 1000 - o.endedHoursAgo * 3600;
    utimesSync(join(d, "exit"), ended, ended);
    if (o.leaseAged) { const t = Date.now() / 1000 - (LEASE_MINUTES + 60) * 60; utimesSync(join(d, "lease"), t, t); }
    return d;
  }
  const kb = (p: string) => Number.parseInt(Bun.spawnSync(["du", "-sk", p]).stdout.toString(), 10) * 1024;

  test("past its lease and over the budget, an uncollected run is kept; once the coordinator marks it handed back it can go", async () => {
    const home = temp("fleet-guardgc-");
    const weekend = run(home, "weekend", { endedHoursAgo: 60, leaseAged: true, acked: false });
    const r = await gc(home, 64 * 1024);
    expect(existsSync(weekend)).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("ceiling exceeded by protected entries");
    write(join(weekend, "handed-back"), "");
    expect((await gc(home, 64 * 1024)).code).toBe(0);
    expect(existsSync(weekend)).toBe(false);
  });

  test("files another process deletes while a run or cache is measured do not fail the trim, but one that cannot be read does", async () => {
    const real = Bun.which("du", { PATH: "/usr/bin:/bin" })!;
    const trim = (duBody: string, ceiling = 384, findBody = ":") => {
      const home = temp("fleet-guardgc-"), bin = join(home, "bin");
      run(home, "busy", { endedHoursAgo: 1, leaseAged: false, acked: true });
      const kept = run(home, "older", { endedHoursAgo: 30, leaseAged: true, acked: true });
      write(join(home, "fleet-cache/deps", "b".repeat(64), "last-used"), "");
      write(join(home, "fleet-cache/node/20.0.0/bin/node"), "x");
      write(join(bin, "du"), `#!/bin/sh\nfor p in "$@"; do :; done\n${duBody}\nexec ${real} "$@"\n`, 0o755);
      write(join(bin, "find"), `#!/bin/sh\n${findBody}\nexec ${Bun.which("find", { PATH: "/usr/bin:/bin" })} "$@"\n`, 0o755);
      const r = Bun.spawnSync(["/bin/sh", "-c", gcCommand(40 * 1024 ** 3, 8 * 1024 ** 3, ceiling * 1024)],
        { env: { HOME: home, PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":") }, stderr: "pipe" });
      return { code: r.exitCode, err: r.stderr.toString(), kept: existsSync(kept) };
    };
    // The whole folder goes before du reads it, or after du has counted it; then only files inside it go.
    expect(trim('case "$p" in */busy) rm -rf "$p";; esac')).toEqual({ code: 0, err: "", kept: true });
    expect(trim(`case "$p" in */busy) ${real} "$@"; rm -rf "$p"; echo "du: $p/work: No such file or directory" >&2; exit 1;; esac`)).toEqual({ code: 0, err: "", kept: true });
    // Another collector removes an unused Node version while this one measures the runs.
    expect(trim('rm -rf "$HOME/fleet-cache/node/20.0.0"', 1024)).toEqual({ code: 0, err: "", kept: true });
    const partial = trim(`case "$p" in */busy|*/deps) ${real} "$@"; echo "du: $p/work/gone: No such file or directory" >&2; exit 1;; esac`);
    expect(partial).toEqual({ code: 0, err: "", kept: false });
    const unreadable = trim('case "$p" in */busy) echo "4 $p"; echo "du: $p/work: Permission denied" >&2; echo "du: $p/x: No such file or directory" >&2; exit 1;; esac');
    expect(unreadable.code).not.toBe(0);
    expect(unreadable.err.trim().split("\n")).toEqual([expect.stringMatching(/^Cannot measure .*busy: du: .*Permission denied$/)]);
    // Another collector takes the older run while this one is removing it: find loses files, the run is gone.
    const twice = trim('exit_real=1', 384, 'case "$1" in */older) rm -rf "$1"; echo "find: $1/work: No such file or directory" >&2; exit 1;; esac');
    expect(twice).toEqual({ code: 0, err: "", kept: false });
    const stuck = trim('exit_real=1', 384, 'case "$1" in */older) echo "find: $1/work: Permission denied" >&2; exit 1;; esac');
    expect([stuck.code === 0, stuck.kept]).toEqual([false, true]);
    // No total for a folder that is still there is a failure, whatever du complained about.
    const cut = trim('case "$p" in */busy) echo "du: $p/x: No such file or directory" >&2; exit 1;; esac');
    expect([cut.code === 0, cut.err.startsWith("Cannot measure")]).toEqual([false, true]);
  });

  test("a linked cache folder stops the clean-up before anything is removed through it", async () => {
    const home = temp("fleet-guardgc-"), elsewhere = temp("fleet-guardlink-"), old = join(elsewhere, "deps/.install-old");
    write(join(old, "x"), "x");
    const then = Date.now() / 1000 - 86400;
    utimesSync(old, then, then);
    symlinkSync(elsewhere, join(home, "fleet-cache"));
    const r = await gc(home, 64 * 1024);
    expect([r.code === 0, r.err.trim(), existsSync(old)]).toEqual([false, "Refusing linked Fleet directory " + join(home, "fleet-cache"), true]);
  });

  test("a recently finished run counts toward the byte total, so an older collected run is evicted to make room", async () => {
    const home = temp("fleet-guardgc-");
    const older = run(home, "older", { endedHoursAgo: 30, leaseAged: true, acked: true });
    const recent = run(home, "recent", { endedHoursAgo: 1, leaseAged: false, acked: true });
    expect((await gc(home, kb(older) + kb(recent) - 4096)).code).toBe(0);
    expect(existsSync(older)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  test("staging evicts collected runs first, then refuses with the reason while runs not handed back keep the box over its ceiling", async () => {
    const b = box();
    // This stand-in box has a 64 KiB finished-run ceiling in place of 20 GiB.
    const transport: Transport = (m, command) => b.transport(m, command.replaceAll(String(FINISHED_BYTES), String(64 * 1024)));
    const collected = run(b.home, "collected", { endedHoursAgo: 30, leaseAged: true, acked: true });
    const pending = run(b.home, "pending", { endedHoursAgo: 30, leaseAged: true, acked: false });
    const cwd = temp("fleet-guardtask-");
    write(join(cwd, "a.txt"), "a");
    const id = `guard-full-${Date.now()}`;
    await expect(stage({ host: b.host, id, cwd, prompt: "x", transport })).rejects.toThrow(/guardbox refuses a new run: Fleet disk ceiling exceeded by protected entries: finished runs not yet handed back .* hold [\d.]+ [KM]iB, over the 64 KiB ceiling$/);
    expect([existsSync(collected), existsSync(pending), existsSync(join(b.home, "fleet/worker", id))]).toEqual([false, true, false]);
    write(join(pending, "handed-back"), "");
    await stage({ host: b.host, id, cwd, prompt: "x", transport });
    expect([existsSync(pending), existsSync(join(b.home, "fleet/worker", id, "work/a.txt"))]).toEqual([false, true]);
    await cleanup({ host: b.host, id, transport });
  });

  test("runs not handed back over the ceiling still let the toolchain and deps caches be trimmed, and fail on one line", async () => {
    const home = temp("fleet-guardgc-");
    run(home, "pending", { endedHoursAgo: 30, leaseAged: true, acked: false });
    const version = join(home, "fleet-cache/node/20.0.0"), master = join(home, "fleet-cache/deps", "a".repeat(64));
    write(join(version, "bin/node"), "");
    write(join(master, "last-used"), "");
    // macOS du reports 0 KiB for a folder holding only an empty file, so the master needs real bytes to count as over a 0 ceiling.
    write(join(master, "node_modules/pkg.js"), "x".repeat(16 * 1024));
    const old = Date.now() / 1000 - 40 * 86400;
    utimesSync(version, old, old);
    utimesSync(join(master, "last-used"), old, old);
    const r = Bun.spawnSync(["/bin/sh", "-c", gcCommand(0, 8 * 1024 ** 3, 64 * 1024)], { env: { HOME: home, PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":") }, stderr: "pipe" });
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString().trim().split("\n")).toEqual([expect.stringMatching(/^Fleet disk ceiling exceeded by protected entries: finished runs not yet handed back .* over the 64 KiB ceiling$/)]);
    expect([existsSync(version), existsSync(master)]).toEqual([false, false]);
  });

  test("a reused run ID cannot erase an uncollected run, even during retry or failure cleanup", async () => {
    const b = box(), id = "protected", cwd = temp("fleet-collision-");
    const dir = run(b.home, id, { endedHoursAgo: 48, leaseAged: true, acked: false });
    const owner = crypto.randomUUID();
    mkdirSync(join(dir, ".staging-" + owner));
    write(join(dir, "final.txt"), "only copy");
    const opts = { host: b.host, id, cwd, prompt: "new run", transport: b.transport };
    for (const attempt of [{}, { unit: true, stagingOwner: crypto.randomUUID() }, { unit: true, stagingOwner: owner }]) {
      await expect(stage({ ...opts, ...attempt })).rejects.toThrow("claiming the run folder");
      expect(readFileSync(join(dir, "final.txt"), "utf8")).toBe("only copy");
    }
    const partial = join(b.home, "fleet/worker/partial");
    mkdirSync(join(partial, ".staging-" + owner), { recursive: true });
    write(join(partial, "prompt.txt"), "in progress");
    await expect(stage({ ...opts, id: "partial", unit: true, stagingOwner: crypto.randomUUID() })).rejects.toThrow("claiming the run folder");
    expect(readFileSync(join(partial, "prompt.txt"), "utf8")).toBe("in progress");
  });

  test("a session placement conflict surfaces before handback", async () => {
    const b = box(), id = "session", cwd = temp("fleet-sessions-");
    const dir = join(b.home, "fleet/worker", id);
    write(join(dir, "codexhome/sessions/log.jsonl"), "{}\n");
    write(join(cwd, "sessions"), "local file");
    const staged = { host: b.host, id, shipped: [], stayed: [], bytes: 0 };
    await expect(collect({ staged, cwd, build: false, sessionsHome: cwd, transport: b.transport })).rejects.toThrow(/cannot place worker session.*log.jsonl/);
    expect(existsSync(join(dir, "handed-back"))).toBe(false);
    expect(readFileSync(join(cwd, "sessions"), "utf8")).toBe("local file");
  });

  test("collection alone leaves the handback protected until publication", async () => {
    const b = box();
    const repo = temp("fleet-guardrepo-");
    git(repo, "init", "-q");
    write(join(repo, "a.ts"), "export const a = 1;\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "c1");
    git(repo, "remote", "add", "origin", URL + ".git");
    const src = gitSource(repo, [URL]);
    if (!src.ok) throw new Error(src.why);
    const id = `guard-ack-${Date.now()}`;
    const staged = await stage({ host: b.host, id, cwd: repo, prompt: "x", transport: b.transport, git: src.src });
    const runDir = join(b.home, "fleet/worker", id);
    write(join(runDir, "work/a.ts"), "export const a = 2;\n");
    expect(existsSync(join(runDir, "handed-back"))).toBe(false);
    await collect({ staged, cwd: repo, build: true, sessionsHome: temp("fleet-guardses-"), transport: b.transport });
    expect(readFileSync(join(repo, "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(existsSync(join(runDir, "handed-back"))).toBe(false);
    await cleanup({ host: b.host, id, transport: b.transport });
  });
});

describe("a run's folder never outlives its run on the box", () => {
  /** A run folder whose top level was last touched `hoursAgo`. */
  function folder(home: string, name: string, hoursAgo: number, files: Record<string, string> = {}) {
    const d = join(home, "fleet/worker", name);
    write(join(d, "work/a.txt"), "a");
    write(join(d, "lease"), "");
    for (const [file, text] of Object.entries(files)) write(join(d, file), text);
    const t = Date.now() / 1000 - hoursAgo * 3600;
    for (const entry of ["work", "lease", ...Object.keys(files)]) utimesSync(join(d, entry), t, t);
    utimesSync(d, t, t);
    return d;
  }
  const longest = USE_LONGEST_MS / 3_600_000;

  test("staging removes ended runs idle past the longest run, and keeps live, active, recent and unreadable ones", async () => {
    const b = box();
    // This stand-in box reports one unit as still running and every other one as ended.
    write(join(b.home, ".bun/bin/systemctl"), '#!/bin/sh\ncase "$3" in fleet-run-unit-live.service) echo ActiveState=active ;; *) echo ActiveState=inactive ;; esac\n', 0o755);
    const sleeper = Bun.spawn(["/bin/sh", "-c", "sleep 60"], { stdout: "ignore", stderr: "ignore" });
    try {
      const dead = folder(b.home, "dead", longest + 1, { exit: "0", "out.jsonl": "" });
      const lost = folder(b.home, "lost-mac", longest + 1, { "play.pid": "999999" });
      const staging = folder(b.home, "staging", longest + 2);
      const live = folder(b.home, "live", longest + 1, { "play.pid": String(sleeper.pid) });
      const active = folder(b.home, "unit-live", longest + 1, { "out.jsonl": "" });
      const recent = folder(b.home, "recent", longest - 1, { exit: "1" });
      const cwd = temp("fleet-sweeptask-");
      write(join(cwd, "a.txt"), "a");
      const id = `guard-sweep-${Date.now()}`;
      await stage({ host: b.host, id, cwd, prompt: "x", transport: b.transport });
      expect([dead, lost, staging].map(existsSync)).toEqual([false, false, false]);
      expect([live, active, recent, join(b.home, "fleet/worker", id)].map(existsSync)).toEqual([true, true, true, true]);
      await cleanup({ host: b.host, id, transport: b.transport });

      write(join(b.home, ".bun/bin/systemctl"), "#!/bin/sh\necho 'Failed to connect to bus' >&2\nexit 1\n", 0o755);
      const unknown = folder(b.home, "unknown", longest + 1, { "out.jsonl": "" });
      const r = Bun.spawnSync(["/bin/sh", "-c", `export PATH="$HOME/.bun/bin:/usr/bin:/bin"; ${sweepCommand()}`], { env: { HOME: b.home }, stderr: "pipe" });
      expect(r.exitCode).toBe(0);
      expect(existsSync(unknown)).toBe(true);
    } finally { sleeper.kill(); await sleeper.exited; }
  });

  test("a swept run's worktree record is pruned from the shared repo", async () => {
    const b = box();
    write(join(b.home, ".bun/bin/systemctl"), "#!/bin/sh\necho ActiveState=inactive\n", 0o755);
    const bare = join(b.home, "fleet-repos/r.git"), seed = temp("fleet-sweepseed-");
    git(seed, "init", "-q");
    write(join(seed, "a.txt"), "a");
    git(seed, "add", "-A"); git(seed, "commit", "-qm", "c1");
    Bun.spawnSync(["git", "clone", "-q", "--bare", seed, bare]);
    const d = join(b.home, "fleet/worker/old");
    git(bare, "worktree", "add", "-q", "--detach", join(d, "work"));
    folder(b.home, "old", longest + 1, { exit: "0" });
    const r = Bun.spawnSync(["/bin/sh", "-c", `export PATH="$HOME/.bun/bin:/usr/bin:/bin"; ${sweepCommand()}`], { env: { HOME: b.home }, stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    expect(existsSync(d)).toBe(false);
    expect(git(bare, "worktree", "list", "--porcelain")).not.toContain(d);
  });

  test("a link in place of the worker folder is refused and nothing is removed", () => {
    const b = box(), elsewhere = temp("fleet-sweepelsewhere-");
    folder(elsewhere, "old", longest + 1);
    mkdirSync(join(b.home, "fleet"), { recursive: true });
    symlinkSync(join(elsewhere, "fleet/worker"), join(b.home, "fleet/worker"));
    const r = Bun.spawnSync(["/bin/sh", "-c", sweepCommand()], { env: { HOME: b.home, PATH: "/usr/bin:/bin" }, stderr: "pipe" });
    expect(r.exitCode).toBe(3);
    expect(existsSync(join(elsewhere, "fleet/worker/old"))).toBe(true);
  });

  test.skipIf(!Bun.which("zsh"))("the sweep runs under a zsh login shell with an empty or stale worker folder", () => {
    const empty = box();
    mkdirSync(join(empty.home, "fleet/worker"), { recursive: true });
    const sweep = (home: string) => {
      write(join(home, ".bun/bin/systemctl"), "#!/bin/sh\necho ActiveState=inactive\n", 0o755);
      return Bun.spawnSync(["zsh", "-c", sweepCommand()], { env: { HOME: home, PATH: `${home}/.bun/bin:/usr/bin:/bin` }, stderr: "pipe" });
    };
    expect(sweep(empty.home).exitCode).toBe(0);
    const stale = box();
    folder(stale.home, "old", longest + 1);
    expect(sweep(stale.home).exitCode).toBe(0);
    expect(existsSync(join(stale.home, "fleet/worker/old"))).toBe(false);
  });
});
