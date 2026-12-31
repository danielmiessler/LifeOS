import "./offline";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as registry from "../lib/repo";
import * as supervisor from "../jobs/claude-play";
import * as prerequisites from "../lib/prerequisites";
import { checkFiles, type TestPlan } from "../jobs/quality-checks";
import { beforeCommand, planTests, verification, verifyBrief, verifyCommand, type VerifyPlan } from "../lib/verify";
import { boxGap, withTestData } from "../lib/quality-box";
import { pickWorkerHost } from "../lib/placement";
import { saveRoster, saveState } from "../lib/roster";
import type { FleetState, Machine, MachineState } from "../lib/types";
import { checksStatus, fleetChecks } from "./worker-run";

// The tab painter behind CodexProgress needs Replay core, which a copy of Fleet on its own lacks.
if (!existsSync(join(import.meta.dir, "../../REPLAY"))) mock.module("../../../hooks/lib/herdr-tabs", () => ({ reportHerdrWorker() {} }));

const origin = "https://forge.invalid/orchard/pear";
const START = "fleet-check-started-7f3a\n";
const ENV = ["FLEET_REPOS", "FLEET_ROSTER", "FLEET_STATE"] as const;
const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "fleet-shop-")));
  process.env.FLEET_REPOS = join(home, "repos.json");
  process.env.FLEET_ROSTER = join(home, "roster.json");
  process.env.FLEET_STATE = join(home, "check.json");
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  Bun.spawnSync(["chmod", "-R", "u+rwX", home]);
  rmSync(home, { recursive: true, force: true });
});

function write(path: string, value = "") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
const entry = { name: "shop-data", source: "~/fleet-data/shop", env: "SHOP_DATA_DIR", when: ["apps/shop"] };
function register(...testData: unknown[]) {
  writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], ...(testData.length && { testData: { [origin]: testData } }) }));
}
/** A read-only source, as on a box. */
function source(dir = join(home, "fleet-data", "shop")) {
  write(join(dir, "db"), "seed\n");
  write(join(dir, "nested", "shop-config.json"), "{}");
  for (const p of [join(dir, "db"), join(dir, "nested", "shop-config.json")]) chmodSync(p, 0o444);
  for (const p of [join(dir, "nested"), dir]) chmodSync(p, 0o555);
  return dir;
}
const setenv = (argv: string[], name: string) => argv.flatMap((a, i) => a === "--setenv" && argv[i + 1] === name ? [argv[i + 2]!] : []);
const copies = (run: string) => readdirSync(run).filter(f => f.startsWith("test-data-"));
const noPath = (value: unknown) => expect(JSON.stringify(value)).not.toContain("fleet-data");

describe("testData in fleet-repos.json", () => {
  test("a declared entry loads for its repo only", () => {
    register(entry);
    expect(registry.repoTestData(origin)).toEqual([entry]);
    expect(registry.repoTestData("https://forge.invalid/orchard/other")).toEqual([]);
    register();
    expect(registry.repoTestData(origin)).toEqual([]);
  });

  test("bad entries are refused at load with a message naming testData", () => {
    const bad: unknown[] = [
      { ...entry, source: "fleet-data/shop" }, { ...entry, source: "~" }, { ...entry, source: "/" },
      { ...entry, source: "~/../etc" }, { ...entry, source: "~/.ssh" }, { ...entry, source: "~/a b" }, { ...entry, source: "~/a'b" },
      { ...entry, env: "PATH" }, { ...entry, env: "HOME" }, { ...entry, env: "FLEET_TEST_DATA" }, { ...entry, env: "A=B" }, { ...entry, env: undefined },
      { ...entry, name: "../x" }, { ...entry, name: "" },
      { ...entry, when: [] }, { ...entry, when: "apps/shop" }, { ...entry, when: ["../x"] }, { ...entry, when: undefined },
      { ...entry, extra: true }, null, "shop-data",
    ];
    for (const item of bad) {
      register(item);
      expect(() => registry.registeredRepos(), JSON.stringify(item)).toThrow(/testData/);
    }
    register(entry, { ...entry, env: "OTHER" });
    expect(() => registry.registeredRepos()).toThrow(/testData.*twice/);
    register(entry, { ...entry, name: "other" });
    expect(() => registry.registeredRepos()).toThrow(/testData/);
    writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], testData: { [origin]: entry } }));
    expect(() => registry.registeredRepos()).toThrow(/testData.*list/);
    writeFileSync(process.env.FLEET_REPOS!, JSON.stringify({ repos: [origin], testData: { "https://forge.invalid/x/y": [entry] } }));
    expect(() => registry.registeredRepos()).toThrow(/testData.*unregistered/);
  });
});

/** A repo with workspaces where apps/shop/web depends on packages/ui, staged as a box run holds it. */
let staged = 0;
function boxRun() {
  const run = mkdtempSync(join(home, "run-")), work = join(run, "work"), src = join(run, "src"), key = (++staged).toString(16).padStart(16, "b");
  const script = 'test -n "$SHOP_DATA_DIR" && test ! -e "$SHOP_DATA_DIR/dirty" && : > "$SHOP_DATA_DIR/dirty"';
  write(join(src, "package.json"), JSON.stringify({ workspaces: ["apps/shop/*", "apps/other", "packages/*"], scripts: { "test:all": "true" } }));
  write(join(src, "apps/shop/web/package.json"), JSON.stringify({ name: "web", dependencies: { ui: "*" }, scripts: { test: script } }));
  write(join(src, "apps/other/package.json"), JSON.stringify({ name: "other", scripts: { test: "true" } }));
  write(join(src, "packages/ui/package.json"), JSON.stringify({ name: "ui", scripts: { test: "true" } }));
  const git = (dir: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...args], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  git(src, "init", "-q");
  git(src, "add", "-A");
  git(src, "commit", "-q", "-m", "base");
  const bare = join(home, "fleet-repos", key + ".git");
  mkdirSync(dirname(bare), { recursive: true });
  git(home, "clone", "-q", "--bare", src, bare);
  git(home, "clone", "-q", bare, work);
  copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
  const box = { os: "linux" as const, realHome: home, run, work, audit: false };
  return { run, work, box, git: { key, base: git(src, "rev-parse", "HEAD") } };
}

/** Runs the check's own shell outside any sandbox, with only the variables the sandbox would set. */
function runner(seen: { argv: string[]; dir: string | undefined }[]): supervisor.CheckRunner {
  return (argv, o) => {
    const dir = setenv(argv, "SHOP_DATA_DIR")[0];
    seen.push({ argv, dir });
    if (dir) {
      expect(argv.slice(argv.indexOf(dir) - 1, argv.indexOf(dir) + 2)).toEqual(["--bind", dir, dir]);
      expect(readFileSync(join(dir, "db"), "utf8")).toBe("seed\n");
      expect(statSync(join(dir, "db")).mode & 0o200).toBe(0o200);
      expect(statSync(join(dir, "nested")).mode & 0o200).toBe(0o200);
    }
    return supervisor.spawnCheck(argv.slice(argv.indexOf("/bin/sh")), o, { PATH: "/usr/bin:/bin", ...(dir && { SHOP_DATA_DIR: dir }) });
  };
}

async function fullChecks(change: string, checks: supervisor.CheckSpec[], testData: unknown[] | undefined) {
  const b = boxRun(), seen: { argv: string[]; dir: string | undefined }[] = [];
  write(join(b.work, change), "changed");
  const results = await supervisor.postRunChecks(b.box, supervisor.sandboxPrefix(b.box, true),
    { git: b.git, checks, ...(testData && { testData: testData as never }) }, () => false, () => {}, runner(seen));
  return { ...b, seen, results: results! };
}
const perPackage: supervisor.CheckSpec[] = [{ kind: "test", script: "test", timeoutMs: 20_000 }];

describe("full checks", () => {
  test("a changed package matching `when` runs on a private writable copy that is removed afterwards", async () => {
    const data = source();
    const r = await fullChecks("apps/shop/web/a.ts", perPackage, [entry]);
    expect(r.results.map(c => c.outcome)).toEqual(["pass"]);
    const [first] = r.seen;
    expect(first!.dir).toStartWith(r.run + "/test-data-");
    expect(first!.argv.join("\n")).not.toContain(data);
    expect(existsSync(first!.dir!)).toBe(false);
    expect(copies(r.run)).toEqual([]);
    expect(readdirSync(data).sort()).toEqual(["db", "nested"]);
    expect(readFileSync(join(data, "db"), "utf8")).toBe("seed\n");
  });

  test("every check run gets its own fresh copy", async () => {
    source();
    const r = await fullChecks("apps/shop/web/a.ts", perPackage, [entry]);
    const again = await supervisor.runChecks({ ...r.box, testData: [entry] }, supervisor.sandboxPrefix(r.box, true), "apps/shop/web",
      [{ ...perPackage[0]! }], {}, runner(r.seen));
    expect(again[0]!.outcome).toBe("pass");
    expect(r.seen).toHaveLength(2);
    expect(r.seen[0]!.dir).not.toBe(r.seen[1]!.dir);
  });

  test("a package outside `when` gets the same command as with no testData at all", async () => {
    source();
    const without = await fullChecks("apps/other/a.ts", perPackage, undefined);
    const other = await fullChecks("apps/other/a.ts", perPackage, [entry]);
    expect(other.results.map(c => c.outcome)).toEqual(["pass"]);
    expect(other.seen[0]!.dir).toBeUndefined();
    const shape = (r: typeof other) => r.seen[0]!.argv.map(a => a.replaceAll(r.run, "RUN"));
    expect(shape(other)).toEqual(shape(without));
    expect(copies(other.run)).toEqual([]);
  });

  test("a root check gets the data when a dependency of a `when` package changes, and not for an unrelated package", async () => {
    source();
    const root: supervisor.CheckSpec[] = [{ kind: "test", script: "test:all", scope: "root", timeoutMs: 20_000 }];
    expect((await fullChecks("packages/ui/a.ts", root, [entry])).seen[0]!.dir).toBeDefined();
    expect((await fullChecks("apps/shop/web/a.ts", root, [entry])).seen[0]!.dir).toBeDefined();
    expect((await fullChecks("apps/other/a.ts", root, [entry])).seen[0]!.dir).toBeUndefined();
  });

  test("a missing source is an error naming the data set and machine, never a failed test, and nothing runs", async () => {
    const r = await fullChecks("apps/shop/web/a.ts", perPackage, [entry]);
    expect(r.seen).toEqual([]);
    expect(r.results[0]!.outcome).toBe("error");
    expect(r.results[0]!.failing).toBeUndefined();
    expect(r.results[0]!.tail).toBe(`── apps/shop/web: error\nTest data shop-data is missing on ${hostname()}`);
    expect(r.results[0]!.testData).toBe("shop-data");
    noPath(r.results);
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: r.results })])!)).toBe("unknown");
    expect(copies(r.run)).toEqual([]);
  });

  test("a source that cannot be copied says so without naming the folder", async () => {
    const data = source();
    chmodSync(join(data, "db"), 0o000);
    const r = await fullChecks("apps/shop/web/a.ts", perPackage, [entry]);
    expect(r.seen).toEqual([]);
    expect(r.results[0]!.outcome).toBe("error");
    expect(r.results[0]!.tail).toBe(`── apps/shop/web: error\nTest data shop-data could not be copied on ${hostname()}`);
    noPath(r.results);
    expect(copies(r.run)).toEqual([]);
  });
});

describe("the gate's changed tests", () => {
  function gate(data: string) {
    const run = mkdtempSync(join(home, "gate-")), work = join(run, "work");
    for (const d of ["home", "tmp"]) mkdirSync(join(run, d));
    write(join(work, "apps/shop/web/package.json"), "{}");
    const testData = [{ ...entry, source: data }];
    const plan: TestPlan = { tests: "", source: "", testData,
      files: [{ file: "apps/shop/web/a.test.ts", dir: "apps/shop/web", runner: "bun", before: true, cases: [] }] };
    const box = { ...supervisor, runExtras: (_: string, r: string) => supervisor.runExtras(home, r) };
    return { run, plan, box };
  }

  test("the before and after runs each get their own copy", async () => {
    const data = source();
    const { run, plan, box } = gate(data), seen: string[] = [];
    const pairs = await checkFiles(run, plan, box, (argv) => {
      const dir = setenv(argv, "SHOP_DATA_DIR")[0]!;
      expect(existsSync(join(dir, "dirty"))).toBe(false);
      writeFileSync(join(dir, "dirty"), "");
      seen.push(dir);
      return { status: 0, timedOut: false, started: true, out: START };
    });
    expect(Array.isArray(pairs)).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
    expect(copies(run)).toEqual([]);
    expect(readdirSync(data).sort()).toEqual(["db", "nested"]);
  });

  test("a missing source is a prerequisite gap naming the data set, and no test runs", async () => {
    const data = join(home, "fleet-data", "absent");
    const { run, plan, box } = gate(data);
    const result = await checkFiles(run, plan, box, () => { throw new Error("no test may run"); });
    expect(result).toEqual({ prerequisite: { what: "test data shop-data", where: "testData shop-data for apps/shop",
      how: expect.stringContaining("copy"), data: "shop-data" } });
    noPath(result);
  });

  test("the plan sent to a box carries testData only when the repo declares it", () => {
    const plan: TestPlan = { files: [], tests: "", source: "" };
    register();
    expect(withTestData(plan, origin)).toBe(plan);
    register(entry);
    expect(withTestData(plan, origin)).toEqual({ ...plan, testData: [entry] });
  });
});

describe("the test proof at verification", () => {
  const sha = "a".repeat(40), fix = "c".repeat(40);
  const FILE = "apps/shop/web/a.test.ts";
  const BODY = `import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
test("own copy", () => {
  const dir = process.env.SHOP_DATA_DIR!;
  expect(existsSync(dir + "/dirty")).toBe(false);
  writeFileSync(dir + "/dirty", "");
  writeFileSync(dir + "/db", "changed");
  expect(existsSync(dir + "/nested/shop-config.json")).toBe(true);
});
`;
  const tree = new Set([FILE, "apps/shop/web/package.json"]);
  const read = async (path: string) => path.endsWith("package.json") ? "{}" : BODY;
  const plan = (data?: typeof entry[]) => planTests(sha, [FILE], tree, read, undefined, data);
  const playwright = (localApp?: string[]): VerifyPlan => ({ sha, targets: { [FILE]: { dir: "apps/shop/web", runner: "playwright",
    ...(localApp && { localApp }), testData: ["shop-data"] } } });

  test("only a target inside `when` carries the data set's name, and without testData the plan and commands are unchanged", async () => {
    const without = await plan();
    expect(await plan([])).toEqual(without);
    expect(await plan([{ ...entry, when: ["apps/other"] }])).toEqual(without);
    expect(without.targets[FILE]).not.toHaveProperty("testData");
    const withData = await plan([entry]);
    expect(withData.targets[FILE]!.testData).toEqual(["shop-data"]);
    expect(verifyCommand(FILE, withData)).not.toBe(verifyCommand(FILE, without));
    const tampered = structuredClone(withData);
    tampered.targets[FILE]!.testData = ["x'; rm -rf y"];
    expect(() => verifyCommand(FILE, tampered)).toThrow(/test data/i);
  });

  test("the brief and the recorded commands name the data set, never its folder or the copying", async () => {
    const p = await plan([entry]);
    p.close = { fix } as VerifyPlan["close"];
    const brief = verifyBrief({ key: "orchard/pear#1", triage: { verifyPr: "PR 2", evidence: { files: [FILE], verifyPlan: p } } } as never);
    const recorded = [brief, verifyCommand(FILE, p), beforeCommand(FILE, p), p];
    expect(brief).toContain("shop-data");
    noPath(recorded);
    for (const word of ["mktemp", "cp -R", "chmod", "SHOP_DATA_DIR"]) expect(JSON.stringify(recorded)).not.toContain(word);
  });

  /** The supervisor's side of a verification run: a checkout, its copies and the agent's environment. */
  function verifying(data: typeof entry[] = [entry]) {
    const run = join(home, "run"), work = join(run, "work"), tmp = join(run, "tmp");
    for (const root of [work, join(run, "before")]) {
      write(join(root, FILE), BODY);
      write(join(root, "apps/shop/web/package.json"), "{}");
    }
    for (const d of [tmp, join(run, "home")]) mkdirSync(d, { recursive: true });
    const box: supervisor.Box = { os: "macos", realHome: home, run, work, audit: true };
    const env = supervisor.verificationData(box, data);
    const exec = (command: string, prefix: string[] = []) => {
      const r = Bun.spawnSync([...prefix, "/bin/sh", "-c", command], { cwd: work, stdout: "pipe", stderr: "pipe",
        env: { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: join(run, "home"), TMPDIR: tmp, ...env } });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
    };
    return { run, work, tmp, box, env, exec };
  }

  test("each run of a command, and the before run, gets a fresh copy that is removed with the command", async () => {
    const data = source();
    const p = await plan([entry]);
    p.close = { fix } as VerifyPlan["close"];
    write(join(home, "run", "reverse-ok"), `${sha}:${fix}\n`);
    const { exec, tmp } = verifying();
    for (const command of [verifyCommand(FILE, p), verifyCommand(FILE, p), beforeCommand(FILE, p)]) {
      const r = exec(command);
      expect(r.out).toContain("1 pass");
      expect(r.code).toBe(0);
      expect(readdirSync(tmp).filter(f => f.startsWith("fleet-test-data"))).toEqual([]);
    }
    expect(readFileSync(join(data, "db"), "utf8")).toBe("seed\n");
    expect(readdirSync(data).sort()).toEqual(["db", "nested"]);
  });

  test("a local app started around a browser test sees the copy too", () => {
    source();
    const { work, exec } = verifying();
    const bin = join(work, "node_modules/.bin/playwright");
    write(bin, '#!/bin/sh\ncat "$SHOP_DATA_DIR/db"\n');
    chmodSync(bin, 0o755);
    write(join(work, "start.sh"), '#!/bin/sh\ntest -f "$SHOP_DATA_DIR/db" || exit 9\nexec "$@"\n');
    chmodSync(join(work, "start.sh"), 0o755);
    const r = exec(verifyCommand(FILE, playwright(["start.sh"])));
    expect(r.out).toContain("seed");
    expect(r.code).toBe(0);
  });

  test("a missing source stops the command before the test and the verdict names data set and machine", async () => {
    const p = await plan([entry]);
    const { exec } = verifying();
    const command = verifyCommand(FILE, p);
    const r = exec(command);
    expect(r.code).toBe(127);
    expect(r.out).toContain("Test data shop-data is missing on ");
    expect(r.out).not.toMatch(/\d (pass|fail)/);
    const events = join(home, "events.jsonl");
    writeFileSync(events, [
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", id: "1", input: { command } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", is_error: true, content: "Exit code 127\n" + r.out }] } },
    ].map(e => JSON.stringify(e)).join("\n"));
    const verdict = verification(events, [FILE], p, { verdict: "success" });
    expect(verdict.status).toBe("fail");
    expect(verdict.reason).toMatch(/Test data shop-data is missing on \S+/);
    noPath(verdict);
  });

  test("the run gets read-only copies before it starts, and neither a mount nor a name of the source", () => {
    const data = source();
    const { run, box, env } = verifying();
    const root = env.FLEET_TEST_DATA!;
    expect(root).toStartWith(run + "/test-data-");
    expect(Object.keys(env)).toEqual(["FLEET_TEST_DATA"]);
    expect(readFileSync(join(root, "shop-data/data/db"), "utf8")).toBe("seed\n");
    expect(readFileSync(join(root, "shop-data/use"), "utf8")).not.toContain(data);
    expect(supervisor.sandboxPrefix({ ...box, os: "linux" }).join("\n")).not.toContain(data);
    supervisor.sandboxPrefix(box);
    expect(readFileSync(join(run, "policy.sb"), "utf8")).not.toContain("fleet-data");
    const other: supervisor.Box = { ...box, audit: false };
    expect(supervisor.verificationData(other, [entry])).toEqual({});
    expect(supervisor.verificationData(box, undefined)).toEqual({});
  });

  test.skipIf(process.platform !== "darwin")("inside the macOS verification sandbox the command gets the copy and cannot read the source", () => {
    const data = source();
    const { work, box, exec } = verifying();
    write(join(work, "node_modules/.bin/playwright"), `#!/bin/sh\ncat "$SHOP_DATA_DIR/db"\ncat '${data}/nested/shop-config.json' 2>/dev/null && echo SOURCE-READ\nexit 0\n`);
    chmodSync(join(work, "node_modules/.bin/playwright"), 0o755);
    const command = verifyCommand(FILE, playwright());
    const inside = exec(command, supervisor.sandboxPrefix(box));
    expect(inside.out).toContain("seed");
    expect(inside.out).not.toContain("SOURCE-READ");
    expect(inside.code).toBe(0);
    expect(exec(command).out).toContain("SOURCE-READ");
  });
});

const NOW = Date.now();
const reading = (name: string, pieces: { id: string; status: string }[] = [], at = new Date(NOW).toISOString()) => ({
  name, at, reachable: true, capabilities: { jobs: true, why: {} }, install: { pieces },
  facts: { os: "linux", cores: 16, ramGb: 30, tools: { claude: "2" }, logins: { claude: true }, bwrapOk: true,
    load: { load1: 0, load5: 0, cpuPct: 0, memPct: 5, memUsedGb: 1.5 } },
} as unknown as MachineState);
const lacks = (key: string, status = "missing") => [{ id: `repo.${key}.data.shop-data`, status }];
const machines: Machine[] = ["box-a", "box-b"].map(name => ({ name, ssh: name, os: "linux", owned: true, enrolled: new Date(NOW).toISOString() }));
const gapOn = (host: string) => ({ host, what: "test data shop-data", where: "testData shop-data for apps/shop", how: "copy it", data: "shop-data" });

describe("placement and the data", () => {
  const pick = (want: string, states: MachineState[], o: Record<string, unknown> = {}) =>
    pickWorkerHost(want, { roster: { machines }, state: { at: new Date(NOW).toISOString(), machines: states }, nowMs: NOW, runner: "claude", repoKey: "k1",
      transport: () => ({ argv: ["false"] }), ...o } as never);
  const chosen = (p: ReturnType<typeof pick>) => "reason" in p ? p.reason : p.host.name;

  test("a box the fleet check found lacking the data is passed over while another holds it", () => {
    const states = [reading("box-a", lacks("k1")), reading("box-b", lacks("k1", "ok"))];
    expect(chosen(pick("auto", states))).toBe("box-b");
    const named = pick("box-a", states);
    expect(named.ok).toBe(false);
    expect(chosen(named)).toBe("box-a lacks test data shop-data for this repo");
    expect(chosen(pick("auto", states, { repoKey: "k2" }))).toBe("box-a");
    expect(chosen(pick("box-a", states, { runner: "prime" }))).toBe("box-a");
  });

  test("when no box holds it, work is still placed so the box that needs it can say so", () => {
    const states = [reading("box-a", lacks("k1")), reading("box-b", lacks("k1"))];
    expect(chosen(pick("auto", states))).toBe("box-a");
  });

  test("a run that found it missing counts until the box is checked again", () => {
    prerequisites.recordGap("k1", gapOn("box-a"), NOW);
    const before = [reading("box-a", [], new Date(NOW - 1000).toISOString()), reading("box-b")];
    expect(chosen(pick("auto", before))).toBe("box-b");
    const after = [reading("box-a", [], new Date(NOW + 1000).toISOString()), reading("box-b")];
    expect(chosen(pick("auto", after, { nowMs: NOW + 2000 }))).toBe("box-a");
  });

  test("a data gap neither joins nor replaces the browser gaps", () => {
    const browser = { host: "box-a", what: "chromium", where: "playwright.config.ts", how: "install it" };
    prerequisites.recordGap("k1", browser, NOW);
    prerequisites.recordGap("k1", gapOn("box-a"), NOW);
    prerequisites.recordGap("k1", gapOn("box-b"), NOW);
    expect([...prerequisites.knownGaps("k1", undefined)]).toEqual([["box-a", browser]]);
    expect([...prerequisites.dataLacking("k1", [])].sort()).toEqual([["box-a", "shop-data"], ["box-b", "shop-data"]]);
  });

  test("a box's data gap names that box while another may hold the data, and every box once none does", () => {
    saveRoster({ machines });
    saveState({ at: new Date(NOW).toISOString(), machines: machines.map(m => reading(m.name)) } as FleetState);
    const report = (host: string) => boxGap({ prerequisite: { what: "test data shop-data", where: "w", how: "h", data: "shop-data" } }, host, "k1")!.prerequisite;
    expect(report("box-a")).toMatchObject({ host: "box-a", data: "shop-data" });
    const last = report("box-b");
    expect(prerequisites.repoGap(prerequisites.prerequisiteLine(last))).toBe(true);
    expect(prerequisites.prerequisiteLine(last)).toContain("test data shop-data");
  });

  test("fleet check reports the data set present or missing on a box, by name only", async () => {
    register(entry);
    const machine = { name: "box3", ssh: "box3", os: "linux", owned: true, enrolled: new Date().toISOString() } as const;
    const { pieces } = await prerequisites.machineManifest(machine, () => ({ argv: ["/usr/bin/printf", "%s", '[{"warnings":[]}]'] }));
    const piece = pieces.find(p => p.id.endsWith(".data.shop-data"))!;
    expect(piece.name).toBe("test data shop-data");
    expect(piece.install).toMatchObject({ kind: "manual" });
    noPath([piece.name, piece.purpose, piece.install]);
    const present = () => Bun.spawnSync(["/bin/sh", "-c", (piece.check as { sh: string }).sh], { env: { HOME: home, PATH: "/usr/bin:/bin" } }).stdout.toString().trim();
    expect(present()).toBe("");
    source();
    expect(present()).toBe("present");
    register();
    const { pieces: plain } = await prerequisites.machineManifest(machine, () => ({ argv: ["/usr/bin/false"] }));
    expect(plain.some(p => p.id.includes(".data."))).toBe(false);
  });
});

test("a box's spec carries testData for builds and verification runs only", async () => {
  const { remoteBuildSpec } = await import("../../TOOLS/CodexProgress");
  register(entry);
  const staged = { host: { name: "box", ssh: "box" } as never, id: "id1", git: { key: "k".repeat(16), base: "d".repeat(40), url: origin } as never };
  const spec = { model: "m", effort: "high", sandbox: "workspace-write" };
  expect((await remoteBuildSpec(staged, spec, 1000)).testData).toEqual([entry]);
  expect((await remoteBuildSpec(staged, { ...spec, sandbox: "read-only" }, 1000)).testData).toBeUndefined();
  expect((await remoteBuildSpec(staged, { ...spec, sandbox: "read-only" }, 1000, true)).testData).toEqual([entry]);
  register();
  expect(await remoteBuildSpec(staged, spec, 1000)).not.toHaveProperty("testData");
});
