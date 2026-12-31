import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync,mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { judgeBranch, type Box, type CheckRun, type CheckRunner } from "../jobs/claude-play";
import { checksCli } from "../lib/checks";
import { liveLeases, readLeases, type Lease } from "../lib/leases";
import type { Transport } from "../lib/types";

const ENV = ["LIFEOS_DIR", "FLEET_REPOS", "FLEET_ROSTER", "FLEET_STATE"] as const;
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
let root = "", repo = "", box = "";
const leases = () => readLeases(join(process.env.LIFEOS_DIR!, "MEMORY", "STATE", "fleet", "leases.json"));
const git = (dir: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
const CHECKS = [{ kind: "test", script: "test", timeoutMs: 60_000 }, { kind: "lint", script: "lint", timeoutMs: 60_000 }];
const registry = (checks: unknown[] = CHECKS, url = "https://github.com/fleet/tools") =>
  put(process.env.FLEET_REPOS!, JSON.stringify({ repos: [url], checks: { [url]: checks } }));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fleet-checks-cli-")));
  repo = join(root, "repo");
  box = join(root, "box");
  mkdirSync(box);
  Object.assign(process.env, { LIFEOS_DIR: join(root, "home", "lifeos"), FLEET_REPOS: join(root, "repos.json"),
    FLEET_ROSTER: join(root, "fleet.json"), FLEET_STATE: join(root, "state.json") });
  const now = new Date().toISOString();
  put(process.env.FLEET_ROSTER!, JSON.stringify({ machines: [{ name: "box", ssh: "box", os: "linux", owned: true, enrolled: now }] }));
  put(process.env.FLEET_STATE!, JSON.stringify({ at: now, machines: [{ name: "box", at: now, reachable: true, capabilities: { jobs: true, slots: 4, why: {} },
    facts: { os: "linux", cores: 16, ramGb: 64, bwrapOk: true, tools: { claude: true }, logins: { claude: true }, load: { load5: 0, memPct: 10, memUsedGb: 5, at: now } } }] }));
  registry();
  const scripts = JSON.stringify({ scripts: { test: "run-tests", lint: "run-lint" } });
  put(join(repo, "package.json"), '{"workspaces":["packages/*"],"scripts":{"test:b":"run-b"}}');
  put(join(repo, "packages/a/package.json"), scripts);
  put(join(repo, "packages/b/package.json"), scripts);
  // Never changed, so it must never be checked.
  put(join(repo, "packages/c/package.json"), scripts);
  put(join(repo, ".gitignore"), "ignored.ts\n");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "remote", "add", "origin", "https://github.com/fleet/tools.git");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "checkout", "-qb", "work");
  put(join(repo, "packages/a/a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "change a");
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  rmSync(root, { recursive: true, force: true });
});

const result = (outcome: string, over: object = {}) => ({ kind: "test", script: "test", outcome, exit: outcome === "pass" ? 0 : 1, ms: 2500,
  tail: "combined", packages: [{ dir: "packages/a", outcome, exit: outcome === "pass" ? 0 : 1, ms: 2500 }], ...over });
const lint = (outcome = "pass", over: object = {}) => result(outcome, { kind: "lint", script: "lint", ...over });
const SCOPE = { changed: ["packages/a/a.ts"], uncovered: [], partial: [], rewritten: false };
const output = (checks: object[], parts: object[] = [], scope: object | null = SCOPE) => JSON.stringify({ checks, parts, ...(scope && { scope }) }) + "\n";

/** A box that keeps a real bare repo and answers every other command from a script. */
function fake(o: { out?: string; fail?: string; during?: () => void; running?: boolean; unit?: string } = {}) {
  const commands: string[] = [], held: Lease[][] = [];
  const transport: Transport = (_m, command) => {
    commands.push(command);
    const sh = (script: string) => ({ argv: ["/bin/sh", "-c", script], env: { HOME: box } });
    if (o.fail && command.includes(o.fail)) return sh("cat >/dev/null; echo box-broke >&2; exit 1");
    if (command.includes("echo HAVE") || command.includes('"$t" refs/fleet-bundle/') || command.includes("update-ref -d")) return sh(command);
    if (command.includes("echo finished; else echo staging")) return sh(`echo ${o.unit ?? "finished"}`);
    if (command.includes('printf %s "$HOME"')) return sh("printf %s /home/box");
    if (command.includes("cat >spec.tmp")) return sh(`cat > '${join(box, "spec.json")}'`);
    if (command.includes("FLEET_END")) {
      held.push(leases());
      o.during?.();
      if (o.running) return sh("exit 45");
      const out = o.out ?? output([result("pass"), lint()]);
      writeFileSync(join(box, "out"), out);
      return sh(`cat '${join(box, "out")}'; printf '\\nFLEET_END ${Buffer.byteLength(out)} 0\\nResult=success\\n' >&2`);
    }
    return sh("cat >/dev/null");
  };
  const stopped = () => commands.filter(c => c.startsWith("systemctl --user stop"));
  const removed = () => commands.filter(c => c.includes("fleet/worker/checks-") && c.includes("worktree remove --force"));
  return { transport, commands, held, stopped, removed };
}

async function cli(b: ReturnType<typeof fake>, ...more: string[]) {
  const lines: string[] = [], log = console.log, error = console.error;
  console.log = console.error = (...a: unknown[]) => { lines.push(a.join(" ")); };
  try {
    const code = await checksCli(["--cwd", repo, "--base", "main", ...more], b.transport);
    return { code, text: lines.join("\n") };
  } finally { console.log = log; console.error = error; }
}
const json = async (b: ReturnType<typeof fake>) => { const r = await cli(b, "--json"); return { ...r, report: JSON.parse(r.text.split("\n").at(-1)!) }; };
const spec = () => JSON.parse(readFileSync(join(box, "spec.json"), "utf8"));
const bare = () => join(box, "fleet-repos", spec().git.key + ".git");
const passes: CheckRunner = () => ({ status: 0, timedOut: false, started: true, out: "ok" });
const failing = (step: string): CheckRunner => (cmd, o) => cmd.at(-1) === step ? { status: 1, timedOut: false, started: true, out: "no" } : passes(cmd, o);

/** The box's own judging of what the command staged, on a real worktree of the box's repo. */
async function judge(runner: CheckRunner = passes, setup: (work: string) => void = () => {}) {
  await cli(fake());
  const run = mkdtempSync(join(box, "run-"));
  mkdirSync(join(run, "home"));
  for (const file of ["../../TOOLS/lib/KernelLockHandle.ts", "../lib/run-caps.ts"]) copyFileSync(join(import.meta.dir, file), join(run, basename(file)));
  git(bare(), "worktree", "add", "-q", "--detach", join(run, "work"), spec().git.base);
  setup(join(run, "work"));
  const b: Box = { os: "linux", realHome: box, run, work: join(run, "work"), audit: false };
  return judgeBranch(b, ["bwrap", "--chdir", b.work], spec(), runner);
}
/** The command's answer to what that box judged. */
const boxed = async (runner?: CheckRunner, setup?: (work: string) => void) => json(fake({ out: JSON.stringify(await judge(runner, setup)) + "\n" }));
/** Scripts run as written at the merge base, so they are committed there. */
const atBase = (path: string, content: object) => {
  git(repo, "checkout", "-q", "main");
  put(join(repo, path), JSON.stringify(content));
  git(repo, "commit", "-qam", "scripts");
  git(repo, "checkout", "-q", "work");
  git(repo, "merge", "-q", "--no-edit", "main");
};
const rows = (report: { checks: { check: string; package: string; status: string }[] }) => report.checks.map(c => [c.check, c.package, c.status]);

describe("fleet checks", () => {
  test("a pass exits 0, prints a line per check and package, and holds a lease only while it runs", async () => {
    const b = fake();
    const r = await cli(b);
    expect(r.code).toBe(0);
    expect(r.text).toContain("PASS        test @ packages/a  2.5s");
    expect(r.text).toContain("checks PASS: 2 passed, 0 failed, 0 not judged");
    expect(r.text).toContain("committed work only");
    expect(b.held[0]).toHaveLength(1);
    expect(leases()).toEqual([]);
    expect(b.removed()).toHaveLength(1);
    expect(b.stopped()).toEqual([]);
    expect(spec()).toMatchObject({ checksOnly: true, checks: CHECKS, git: { checkBase: git(repo, "rev-parse", "main") } });
  }, 30_000);

  test("a failure exits 1 with the last 40 lines of that package's output", async () => {
    const tail = Array.from({ length: 60 }, (_, i) => "line-" + i).join("\n") + "\n";
    const r = await json(fake({ out: output([result("fail")], [{ script: "test", dir: "packages/a", tail }]) }));
    expect(r.code).toBe(1);
    expect(r.report).toMatchObject({ status: "fail", uncommitted: false, host: "box" });
    const lines = r.report.checks[0].output.split("\n");
    expect([lines.length, lines[0], lines.at(-1)]).toEqual([40, "line-20", "line-59"]);
  }, 30_000);

  test("a timed-out check is a failure, never a pass", async () => {
    const r = await json(fake({ out: output([result("pass"), lint("timeout")]) }));
    expect(r.code).toBe(1);
    expect(r.report.checks.map((c: { status: string; outcome: string }) => [c.status, c.outcome])).toEqual([["pass", "pass"], ["fail", "timeout"]]);
  }, 30_000);

  test.each(["missing", "error", "partial", "unsupported", "lost"])("a check that is %s is not judged", async outcome => {
    const r = await json(fake({ out: output([result("pass"), lint(outcome)]) }));
    expect([r.code, r.report.status]).toEqual([3, "not-judged"]);
  }, 30_000);

  test("a failing file the base also fails is not judged, and one failure elsewhere still exits 1", async () => {
    const preexisting = result("pass", { partial: true, preexisting: ["packages/a/x.test.ts"] });
    const r = await json(fake({ out: output([preexisting, lint()]) }));
    expect([r.code, r.report.checks[0].status]).toEqual([3, "not-judged"]);
    expect(r.report.checks[0].note).toContain("packages/a/x.test.ts");
    expect(r.report.reason).toBeUndefined();
    expect((await json(fake({ out: output([preexisting, lint("fail")]) }))).code).toBe(1);
  }, 30_000);

  test.each([
    ["automatic checks beside a targeted one", [{ kind: "test", script: "test", package: "packages/b" }], 3],
    ["a conditional root check", [...CHECKS, { kind: "test", script: "test:b", scope: "root", when: ["packages/b"] }], 0],
  ])("with %s, prose outside every package changes nothing and any other file there does", async (_, checks, code) => {
    registry(checks);
    const before = await boxed();
    put(join(repo, "docs/guide.md"), "# Guide\n");
    const after = await boxed();
    expect([before.code, after.code]).toEqual([code, code]);
    expect(after.report.reason).toBe(before.report.reason);
    put(join(repo, "docs/build.json"), "{}\n");
    const other = await boxed();
    expect(other.code).toBe(3);
    expect(other.report.reason).toContain("nothing covered docs/build.json");
  }, 60_000);

  test("files nothing covered keep a run from passing and are named; a failure still exits 1", async () => {
    put(join(repo, "packages/new/package.json"), "{}");
    put(join(repo, "packages/new/x.test.ts"), "x\n");
    const r = await boxed();
    expect([r.code, r.report.status]).toEqual([3, "not-judged"]);
    expect(r.report.reason).toStartWith("coverage is incomplete: nothing covered packages/new/package.json, packages/new/x.test.ts;");
    expect((await boxed(failing("run-lint"))).code).toBe(1);
    rmSync(join(repo, "packages/new"), { recursive: true });
    put(join(repo, "packages/a/nested/package.json"), "{}");
    expect((await boxed()).report.reason).toStartWith("coverage is incomplete: nothing covered packages/a/nested/package.json;");
  }, 60_000);

  test("a box that saw other files than were sent is not judged, and names them", async () => {
    put(join(repo, "packages/b/gen.ts"), "x\n");
    const r = await boxed(passes, work => { rmSync(join(work, "packages/b/gen.ts")); put(join(work, "packages/a/made.ts"), "x\n"); });
    expect([r.code, r.report.reason]).toEqual([3, "the box saw different changed files: packages/b/gen.ts, packages/a/made.ts"]);
    const none = await boxed(passes, work => { for (const f of ["packages/b/gen.ts", "packages/a/a.ts"]) rmSync(join(work, f)); });
    expect([none.code, none.report.reason]).toEqual([3, "the box saw different changed files: packages/a/a.ts, packages/b/gen.ts"]);
  }, 60_000);

  test("a file named like a PR reply is judged like any other", async () => {
    put(join(repo, "thread-answers.json"), "[]\n");
    const r = await boxed();
    expect([r.code, r.report.reason]).toEqual([3, "coverage is incomplete: nothing covered thread-answers.json"]);
  }, 30_000);

  test("a sent file that preparing the worktree rewrites is not judged", async () => {
    const r = await boxed(passes, work => put(join(work, "packages/a/a.ts"), "export const a = 9;\n"));
    expect([r.code, r.report.reason]).toEqual([3, "the run itself changed a file that was sent"]);
    expect((await boxed()).code).toBe(0);
    let work = "";
    const writes = (file: string): CheckRunner => (cmd, o) => { put(join(work, file), "export const a = 9;\n"); return passes(cmd, o); };
    const after = await boxed(writes("packages/a/a.ts"), w => { work = w; });
    expect([after.code, after.report.reason]).toEqual([3, "the run itself changed a file that was sent"]);
    expect((await boxed(writes("packages/a/report.txt"), w => { work = w; })).code).toBe(0);
  }, 60_000);

  test("an edit to a file the run takes from the merge base is not judged, and a file named much like one is", async () => {
    const answer = (path: string) => {
      put(join(repo, path), "{}\n");
      const r = json(fake({ out: output([result("pass"), lint()], [], { ...SCOPE, changed: ["packages/a/a.ts", path] }) }));
      return r.finally(() => rmSync(join(repo, path)));
    };
    for (const path of ["packages/a/package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "pnpm-workspace.yaml", "bun.lock", "bun.lockb",
      "turbo.json", "packages/a/turbo.jsonc", ".nvmrc", ".fleet/prepare.sh"]) {
      const r = await answer(path);
      expect([path, r.code, r.report.reason]).toEqual([path, 3, `the run takes these from the merge base, so the edit was not judged: ${path}`]);
    }
    for (const path of ["packages/a/my-package.json", "packages/a/turbo.json.ts", "packages/a/fleet/x.ts"]) expect([path, (await answer(path)).code]).toEqual([path, 0]);
  }, 60_000);

  test("a package only a root check for another package reaches is not judged", async () => {
    registry([{ kind: "test", script: "test:b", scope: "root", when: ["packages/b"] }]);
    put(join(repo, "packages/b/b.ts"), "export const b = 2;\n");
    const r = await boxed();
    expect([r.code, r.report.reason]).toEqual([3, "coverage is incomplete: nothing covered packages/a/a.ts"]);
    registry([{ kind: "test", script: "test:b", scope: "root", when: ["packages/a", "packages/b"] }]);
    expect((await boxed()).code).toBe(0);
  }, 60_000);

  test("a check the box left out on purpose is not reported missing", async () => {
    registry([{ kind: "test", script: "test", package: "packages/a" }, { kind: "test", script: "test", package: "." },
      { kind: "typecheck", script: "test:b", scope: "root", when: ["packages/c"] }]);
    const r = await boxed();
    expect([r.code, rows(r.report)]).toEqual([0, [["test:b", ".", "skipped"], ["test", "packages/a", "pass"]]]);
  }, 30_000);

  test.each([
    ["packages/a/package.json", { scripts: { test: "run-more", lint: "run-lint" } }],
    ["packages/a/package.json", { name: "renamed", scripts: { test: "run-tests", lint: "run-lint" } }],
    ["package.json", { workspaces: ["packages/*", "tools/*"] }],
    ["package-lock.json", {}],
    ["turbo.json", {}],
    [".nvmrc", 24],
    [".fleet/setup.sh", "true"],
  ])("an edit to %s is left to CI: %j", async (file, content) => {
    put(join(repo, file), JSON.stringify(content));
    const r = await boxed();
    expect(r.code).toBe(3);
    expect(r.report.reason).toContain(`the edit was not judged: ${file}`);
    expect((await boxed(failing("run-lint"))).code).toBe(1);
  }, 60_000);

  test("a check that refused to run an edited script is not judged", async () => {
    const scripts = { test: "npm run --silent test:unit", "test:unit": "run-tests", lint: "run-lint" };
    atBase("packages/a/package.json", { scripts });
    put(join(repo, "packages/a/package.json"), JSON.stringify({ scripts: { ...scripts, "test:unit": "exit 0" } }));
    const r = await boxed();
    expect([r.code, rows(r.report)]).toEqual([3, [["test", "packages/a", "not-judged"], ["lint", "packages/a", "pass"]]]);
  }, 60_000);

  test("a pass with a non-zero exit, or an answer without the box's facts, is not a pass", async () => {
    const odd = await json(fake({ out: output([result("pass"), lint("pass", { packages: [{ dir: "packages/a", outcome: "pass", exit: 1, ms: 1 }] })]) }));
    expect([odd.code, odd.report.checks[1].note]).toEqual([3, "reported pass with exit 1"]);
    const silent = await json(fake({ out: output([result("pass"), lint()], [], null) }));
    expect([silent.code, silent.report.reason]).toEqual([3, "the box did not report what it judged"]);
  }, 30_000);

  test("a lost box is not judged; the unit is told to stop, the folder removed and the lease given back", async () => {
    const b = fake({ fail: "FLEET_END", out: "" });
    const failing = b.transport;
    const lost: Transport = (m, c) => c.includes("FLEET_END") ? (b.commands.push(c), { argv: ["/bin/sh", "-c", "exit 44"] }) : failing(m, c);
    const r = await cli({ ...b, transport: lost });
    expect(r.code).toBe(3);
    expect(r.text).toContain("checks NOT JUDGED");
    expect(b.stopped()).toHaveLength(1);
    expect(b.removed()).toHaveLength(1);
    expect(leases()).toEqual([]);
  }, 30_000);

  test("a unit that ends in a fault is not judged, whatever it printed", async () => {
    const b = fake();
    const oom: Transport = (m, c) => c.includes("FLEET_END")
      ? { argv: ["/bin/sh", "-c", "printf '\\nFLEET_END 0 \\nResult=oom-kill\\n' >&2"] } : b.transport(m, c);
    const r = await cli({ ...b, transport: oom });
    expect(r.code).toBe(3);
    expect(r.text).toContain("oom-kill");
    expect(leases()).toEqual([]);
  }, 30_000);

  test.each(["", '{"checks":[{"script":"test"', output([]), '{"checks":[{"script":"test","outcome":"pass"}],"parts":[]}\n'])(
    "lost or unreadable output is not judged: %j", async out => {
      const r = await json(fake({ out }));
      expect(r.code).toBe(3);
      expect(r.report.reason).toBeString();
    }, 30_000);

  test("capacity is given back when staging fails", async () => {
    const b = fake({ fail: 'worktree add' });
    const r = await cli(b);
    expect(r.code).toBe(3);
    expect(r.text).toContain("box-broke");
    expect(leases()).toEqual([]);
    expect(b.removed().length).toBeGreaterThan(0);
  }, 30_000);

  test.each([["running", 1], ["finished", 0]])("a unit that will not stop and reads as %s keeps %i leases", async (unit, held) => {
    const b = fake({ fail: "systemctl --user stop", unit });
    const lost: Transport = (m, c) => c.includes("FLEET_END") ? { argv: ["/bin/sh", "-c", "exit 44"] } : b.transport(m, c);
    const r = await json({ ...b, transport: lost });
    const after = readLeases(join(process.env.LIFEOS_DIR!, "MEMORY", "STATE", "fleet", "leases.json"));
    // Still charged once this process is gone, until the unit's own deadline.
    expect(liveLeases(after, Date.now(), () => false)).toHaveLength(held);
    expect(r.report.runId).toStartWith("checks-");
    expect(r.report.leftover).toEqual(held ? ["stop the unit"] : undefined);
    expect(b.removed()).toHaveLength(1);
  }, 30_000);

  test("Ctrl+C while the checks run stops the unit, removes the folder and gives the lease back", async () => {
    const b = fake({ running: true, during: () => { setTimeout(() => process.emit("SIGINT", "SIGINT"), 50); } });
    const r = await cli(b);
    expect(r.code).toBe(3);
    expect(r.text).toContain("interrupted by SIGINT");
    expect(b.stopped()).toHaveLength(1);
    expect(b.removed()).toHaveLength(1);
    expect(leases()).toEqual([]);
    expect(process.listenerCount("SIGINT")).toBe(0);
  }, 30_000);

  test("uncommitted and untracked work travels in the commit the box checks; ignored files do not", async () => {
    put(join(repo, "packages/b/new.ts"), "export const b = 2;\n");
    put(join(repo, "packages/a/a.ts"), "export const a = 3;\n");
    put(join(repo, "ignored.ts"), "x\n");
    const head = git(repo, "rev-parse", "HEAD"), status = git(repo, "status", "--porcelain");
    const b = fake();
    const r = await json(b);
    expect(r.report).toMatchObject({ uncommitted: true, head });
    const { base, checkBase } = spec().git;
    expect(git(bare(), "show", base + ":packages/b/new.ts")).toBe("export const b = 2;");
    expect(git(bare(), "show", base + ":packages/a/a.ts")).toBe("export const a = 3;");
    expect(git(bare(), "ls-tree", "-r", "--name-only", base)).not.toContain("ignored.ts");
    expect([git(repo, "rev-parse", "HEAD"), git(repo, "status", "--porcelain")]).toEqual([head, status]);
    // The throwaway commit leaves no ref on the box and never becomes the synced base other commands install from.
    expect(git(bare(), "for-each-ref", "--format=%(refname)")).toBe("refs/fleet/" + checkBase);
    expect(existsSync(join(bare(), "FETCH_HEAD"))).toBe(false);
  }, 30_000);

  test("the box judges the changed packages against the merge base, with the uncommitted file's package among them", async () => {
    put(join(repo, "packages/b/new.ts"), "export const b = 2;\n");
    const long = "x".repeat(2000) + "\nlast";
    const runner = (cmd: string[]): CheckRun => cmd.at(-1) === "run-lint"
      ? { status: null, timedOut: true, started: true, out: "" } : { status: 1, timedOut: false, started: true, out: long };
    const judged = await judge(runner);
    expect(judged.checks!.map(c => [c.script, c.outcome, c.packages!.map(p => p.dir)]))
      .toEqual([["test", "fail", ["packages/a", "packages/b"]], ["lint", "timeout", ["packages/a", "packages/b"]]]);
    expect(judged.parts.find(p => p.script === "test" && p.dir === "packages/b")!.tail).toBe(long);
  }, 30_000);

  // The whole path: the CLI over a stub ssh, the staged supervisor, the unit and the sandbox.
  test("the command runs the staged supervisor end to end and leaves nothing behind", () => {
    const bin = join(box, ".bun/bin");
    mkdirSync(bin, { recursive: true });
    const stub = (name: string, body: string) => writeFileSync(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
    stub("ssh", 'for arg do command="$arg"; done\nexec /bin/sh -c "$command"');
    stub("bun", `[ "$2" = run-caps.ts ] && exit 0\nexec "${process.execPath}" "$@"`);
    stub("bwrap", `while [ "$#" -gt 0 ]; do case "$1" in --setenv) export "$2=$3"; shift 3 ;; /bin/sh) exec "$@" ;; *) shift ;; esac; done; exit 1`);
    stub("loginctl", "echo Linger=yes");
    stub("systemctl", 'if [ -f running ]; then echo ActiveState=active; else echo ActiveState=inactive; echo LoadState=not-found; echo Result=success; fi');
    stub("systemd-run", 'while [ "$1" != /bin/sh ]; do shift; done\ntouch running\n( "$@"; rm running ) </dev/null >/dev/null 2>&1 &');
    // Checks run the scripts pinned at the merge base, so they are written there.
    git(repo, "checkout", "-q", "main");
    put(join(repo, "packages/a/package.json"), JSON.stringify({ scripts: { test: "exit 1", lint: "exit 1" } }));
    put(join(repo, "packages/b/package.json"), JSON.stringify({ scripts: { test: "test -f new.ts", lint: "echo lint-said-no; exit 1" } }));
    git(repo, "commit", "-qam", "scripts");
    git(repo, "checkout", "-q", "work");
    git(repo, "merge", "-q", "--no-edit", "main");
    put(join(repo, "packages/b/new.ts"), "export const b = 2;\n");
    const r = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../Fleet.ts"), "checks", "--cwd", repo, "--base", "main", "--json"],
      { timeout: 60_000, env: { ...process.env, HOME: box, PATH: bin + ":/usr/bin:/bin", FLEET_TEST_ANY_OS: "1" } });
    const report = JSON.parse(r.stdout.toString());
    expect(report.reason).toBeUndefined();
    expect(r.exitCode).toBe(1);
    const seen = Object.fromEntries(report.checks.map((c: { check: string; package: string; status: string }) => [c.check + " " + c.package, c.status]));
    expect(seen).toEqual({ "test packages/a": "fail", "test packages/b": "pass", "lint packages/a": "fail", "lint packages/b": "fail" });
    expect(report.checks.find((c: { check: string; package: string }) => c.check === "lint" && c.package === "packages/b").output).toContain("lint-said-no");
    expect(readdirSync(join(box, "fleet/worker"))).toEqual([]);
    expect(leases()).toEqual([]);
  }, 90_000);

  test("an uncommitted credential never travels", async () => {
    put(join(repo, "packages/a/.env"), "X=1\n");
    const b = fake();
    const r = await cli(b);
    expect([r.code, b.commands]).toEqual([3, []]);
    expect(r.text).toContain("packages/a/.env");
    rmSync(join(repo, "packages/a/.env"));
    put(join(repo, "packages/a/key.ts"), `const k = "${["ghp", "_", "A".repeat(36)].join("")}";\n`);
    expect((await cli(b)).code).toBe(3);
    expect(b.commands).toEqual([]);
  }, 30_000);

  test("uncommitted npm settings and a file that cannot be read back never travel", async () => {
    const b = fake();
    put(join(repo, "packages/a/.npmrc"), "fund=false\n");
    const npm = await cli(b);
    expect([npm.code, b.commands]).toEqual([3, []]);
    expect(npm.text).toContain("packages/a/.npmrc is uncommitted and stays here");
    rmSync(join(repo, "packages/a/.npmrc"));
    put(join(repo, "packages/a/broken.ts"), "export const c = 1;\n");
    const oid = git(repo, "hash-object", "-w", "packages/a/broken.ts");
    const object = join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
    chmodSync(object, 0o600);
    writeFileSync(object, "not an object");
    const broken = await cli(b);
    expect([broken.code, b.commands]).toEqual([3, []]);
    expect(broken.text).toContain("could not be read back");
  }, 30_000);

  test("no applicable check is said so and is never a pass", async () => {
    const skipped = { kind: "test", script: "test", outcome: "skipped", exit: null, ms: 0, tail: "no workspace package changed" };
    const none = await cli(fake({ out: output([skipped, { ...skipped, kind: "lint", script: "lint" }]) }));
    expect(none.code).toBe(3);
    expect(none.text).toContain("no declared check applies");
    registry([]);
    const b = fake();
    const undeclared = await cli(b);
    expect([undeclared.code, b.commands]).toEqual([3, []]);
    expect(undeclared.text).toContain("no check applies");
    registry();
    git(repo, "checkout", "-q", "main");
    const unchanged = await cli(b);
    expect([unchanged.code, b.commands]).toEqual([3, []]);
    expect(unchanged.text).toContain("no check applies");
  }, 30_000);

  test("an unregistered repo and a busy box are not judged", async () => {
    registry(CHECKS, "https://github.com/fleet/other");
    const b = fake();
    expect((await cli(b)).text).toContain("not registered");
    registry();
    const r = await cli(b, "--host", "nobody");
    expect(r.code).toBe(3);
    expect(r.text).toContain("nobody is not enrolled");
    expect(b.commands).toEqual([]);
  }, 30_000);

  test.each([[[]], [["--cwd"]], [["--cwd", "/nonexistent-fleet"]], [["--cwd", ".", "--nope"]], [["--cwd", "REPO", "--base", "no-such-ref"]],
    [["--cwd", "REPO", "--base", "--json"]]])("bad arguments exit 2: %j", async args => {
    const error = console.error;
    console.error = () => {};
    try { expect(await checksCli(args.map(a => a === "REPO" ? repo : a), fake().transport)).toBe(2); }
    finally { console.error = error; }
  }, 30_000);
});
