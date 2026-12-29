import "./offline";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TOOL_CACHE_BYTES } from "../lib/retention";
import { checksStatus, fleetChecks } from "./worker-run";
import { agentChecks } from "../jobs/check-scope";
import { judgeBranch, postRunChecks, runChecks, runExtras, sandboxPrefix, spawnCheck, type CheckResult, type CheckRunner } from "../jobs/claude-play";
import * as recipe from "../jobs/check-recipe";
import * as registry from "../lib/repo";
import * as probe from "../lib/probe";
import { machineLine } from "../lib/line";
import { gcCommand } from "../lib/toolchain";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";

const origin = "git@forge:group/project.git";
const cache = { name: "build", env: ["BUILD_STORE"] };
type TestCache = { name: string; env?: string[]; args?: string[] };
const gate = { kind: "test", script: "test:cached", scope: "root", when: ["apps/site"],
  timeoutMs: 10000, coldTimeoutMs: 20000, caches: [cache] } satisfies recipe.CheckSpec;
let home: string, file: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(import.meta.dir, ".cache-test-")));
  file = join(home, "registry.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function config(...checks: unknown[]) {
  writeFileSync(file, JSON.stringify({ repos: [origin], checks: { [origin]: checks } }));
  return registry.repoChecks(origin, file);
}
function write(path: string, value = "") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function fixture(key = "a".repeat(16), script = "exit 0", options: { lockfile?: string; scripts?: Record<string, string>; turbo?: string; packageTurbo?: string; siteTest?: string;
  workspaceScripts?: Record<string, Record<string, string>>; jsonc?: boolean } = {}) {
  const run = mkdtempSync(join(home, "run-")), work = join(run, "work"), bare = join(home, "fleet-repos", key + ".git");
  const git = (args: string[], input = "") => {
    const r = Bun.spawnSync(["git", "--git-dir=" + bare, ...args], { stdin: Buffer.from(input) });
    if (r.exitCode) throw Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  mkdirSync(bare, { recursive: true });
  git(["init", "--bare", "-q"]);
  const tree = (dir: string, manifest: object | null, children: Record<string, string> = {}) => {
    const rows = Object.entries(children).map(([name, oid]) => "040000 tree " + oid + "\t" + name);
    const config = dir === "." ? options.turbo : dir === "apps/site" ? options.packageTurbo : undefined;
    if (config !== undefined) {
      const file = options.jsonc && dir !== "." ? "turbo.jsonc" : "turbo.json";
      write(join(work, dir, file), config);
      rows.push("100644 blob " + git(["hash-object", "-w", "--stdin"], config) + "\t" + file);
    }
    if (dir === "." && options.lockfile !== undefined) {
      write(join(work, "bun.lock"), options.lockfile);
      rows.push("100644 blob " + git(["hash-object", "-w", "--stdin"], options.lockfile) + "\tbun.lock");
    }
    if (dir === "apps/site" || dir === ".") {
      const name = dir === "." ? "bridge.ts" : "index.ts";
      const source = dir === "." ? "export * from './outside.js'" : "import '../../bridge.js'";
      write(join(work, dir, name), source);
      rows.push("100644 blob " + git(["hash-object", "-w", "--stdin"], source) + "\t" + name);
    }
    if (manifest) {
      const scripts = options.workspaceScripts?.[dir];
      const text = JSON.stringify(scripts ? { ...manifest, scripts } : manifest);
      write(join(work, dir, "package.json"), text);
      rows.push("100644 blob " + git(["hash-object", "-w", "--stdin"], text) + "\tpackage.json");
    }
    return git(["mktree"], rows.join("\n") + "\n");
  };
  const base = tree(".", { workspaces: ["apps/*", "libs/*"], scripts: { [gate.script]: script, ...options.scripts } }, {
    apps: tree("", null, { site: tree("apps/site", { name: "site", dependencies: { shared: "*" }, scripts: { lint: "exit 0", ...(options.turbo && { test: options.siteTest ?? "vitest run" }) } }),
      docs: tree("apps/docs", { name: "docs" }) }),
    libs: tree("", null, { shared: tree("libs/shared", { name: "shared", dependencies: { core: "*" } }), core: tree("libs/core", { name: "core" }) }),
  });
  copyFileSync(join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts"), join(run, "KernelLockHandle.ts"));
  return { box: { os: "linux" as const, realHome: home, run, work, audit: false }, git: { key, base }, command: git };
}

test("config preserves gates, cache aliases and both budgets and rejects ambiguous declarations", () => {
  expect(config(gate)).toEqual([gate]);
  const flagged = { name: "bazel", args: ["--disk_cache={cache}"] };
  expect(config({ ...gate, caches: [flagged] })).toEqual([{ ...gate, caches: [flagged] }]);
  expect(recipe.executionBudgetMs(config(gate))).toBe(gate.coldTimeoutMs);
  for (const entry of [{ when: [] }, { when: ["../app"] }, { when: ["a", "a"] }, { when: "app" }, { scope: "packages" },
    { package: "apps/site" }, { extra: true }, { coldTimeoutMs: 0 }, { coldTimeoutMs: 7200001 }, { timeoutMs: 7200001 },
    { caches: undefined }, { caches: [] }, { caches: [cache, cache] }, { caches: [cache, { ...cache, name: "two" }] },
    ...[{ name: ".." }, { name: "sub/path" }, { env: ["PATH"] }, { env: [] }, { env: ["X=1"] }, { unknown: true }]
      .map(fields => ({ caches: [{ ...cache, ...fields }] })),
    ...[[{ name: "flag", args: ["--disk_cache"] }],
      [{ name: "flag", args: ["--x={cache}\n"] }], [{ name: "flag", args: ["--x={cache}", "--x={cache}"] }],
      [{ name: "flag" }], [{ name: "flag", env: [], args: [] }]]
      .map(caches => ({ caches }))])
    expect(() => config({ ...gate, ...entry })).toThrow();
});

test("gated roots run once for pinned workspace changes, dependencies or a lockfile, and leave unrelated results neutral", async () => {
  const checks = config(gate);
  for (const paths of [["apps/site/a", "apps/site/b"], ["libs/core/a"], ["outside.ts"], ["bun.lock"], ["apps/docs/a"], ["README.md"]]) {
    const { box, git } = fixture();
    for (const p of paths) write(join(box.work, p));
    const calls: string[] = [];
    const results = await agentChecks({ ...box, git, checks, runIn: async (d, c) => {
      calls.push(d);
      return { kind: c.kind, script: c.script, outcome: "pass", ms: 1, tail: "", exit: 0 };
    } });
    const applies = paths[0] !== "apps/docs/a";
    expect(calls).toEqual(applies ? ["."] : []);
    expect(results[0]?.outcome).toBe(applies ? "pass" : "skipped");
    expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: results })], undefined, checks)!))
      .toBe(paths[0]!.includes("/") ? "pass" : "partial");
  }
});

test("targeted package overrides coexist with one gated root", async () => {
  const checks = config(gate, { package: "apps/site", kind: "lint", script: "lint" });
  const { box, git } = fixture();
  write(join(box.work, "apps/site/edit"));
  const calls: string[] = [];
  await agentChecks({ ...box, git, checks, runIn: async (d, c) => {
    calls.push(d + " " + c.script);
    return { kind: c.kind, script: c.script, outcome: "pass", ms: 1, tail: "", exit: 0 };
  } });
  expect(calls.sort()).toEqual([". test:cached", "apps/site lint"]);
});

function expectRunnerCaches(args: string[], run: string) {
  for (const dir of [".", ...gate.when]) {
    const modules = join(run, "work", dir, "node_modules");
    const ro = args.indexOf(modules);
    expect(args.slice(ro - 1, ro + 2)).toEqual(["--ro-bind", modules, modules]);
    for (const cache of [".vite-temp", ".vite", ".vitest", ".vitest-cache", ".tmp", ".cache"]) {
      const target = join(modules, cache), at = args.indexOf(target);
      expect(args.slice(at - 2, at + 1)).toEqual(["--bind", join(run, "vite", dir, "node_modules", cache), target]);
      expect(at).toBeGreaterThan(ro);
    }
  }
}

test("a gated root check gets private runner caches without a discovered package list", async () => {
  const { box, git } = fixture();
  write(join(box.work, "apps/site/edit"));
  let args: string[] = [];
  const results = await postRunChecks(box, sandboxPrefix(box, true), { git, checks: config(gate) },
    () => false, () => {}, cmd => {
      args = cmd;
      return { started: true, status: 0, timedOut: false, out: "" };
    });
  expect(results?.[0]?.outcome).toBe("pass");
  expectRunnerCaches(args, box.run);
  for (const dir of [".", ...gate.when]) {
    expect(readdirSync(join(box.run, "vite", dir, "node_modules/.vitest-cache"))).toEqual([]);
    expect(readdirSync(join(box.work, dir, "node_modules/.vitest-cache"))).toEqual([]);
  }
});

test("the agent sandbox has no check runner cache mounts even with discovered packages", () => {
  const { box } = fixture();
  mkdirSync(join(box.work, "node_modules"));
  const args = sandboxPrefix({ ...box, ...runExtras(home, box.run) });
  expect(args).toContain(join(box.work, "node_modules"));
  expect(args.filter(arg => arg.startsWith(join(box.run, "vite") + "/"))).toEqual([]);
});

async function check(key: string, caches: TestCache[], command: string, runner: CheckRunner) {
  const { box, git } = fixture(key, command);
  write(join(box.work, "apps/site/edit"));
  expect(sandboxPrefix(box).join(" ")).not.toContain(join(home, "fleet-cache", key));
  const events: { checks?: CheckResult[] }[] = [];
  await postRunChecks(box, sandboxPrefix(box, true), { git, checks: [{ ...gate, when: [...gate.when], caches }] },
    () => false, e => events.push(e), runner);
  return events.at(-1)!.checks![0]!;
}

for (const { name, env } of [
  cache, { name: "tasks", env: ["TASK_DIRECTORY", "TASK_ALIAS"] },
  { name: "user-home", env: ["BUILD_USER_HOME"] }, { name: "artifacts", env: ["OUTPUT_BASE"] },
]) test("offline reuse and repo isolation for " + name, async () => {
  const budgets: number[] = [], output: string[] = [];
  for (const key of ["a", "a", "b"].map(s => s.repeat(16))) {
    const path = join(home, "fleet-cache", key, name);
    const script = 'f="$' + env[0] + '/entry"; if test -f "$f"; then cat "$f"; else echo hit > "$f"; echo miss; fi';
    const result = await check(key, [{ name, env }], script, (argv, opts) => {
      expect(argv).toContain("--unshare-net");
      expect(argv.slice(argv.indexOf(path) - 1, argv.indexOf(path) + 2)).toEqual(["--bind", path, path]);
      const vars: Record<string, string> = {};
      for (const variable of env) {
        const i = argv.indexOf(variable);
        expect(argv.slice(i - 1, i + 2)).toEqual(["--setenv", variable, path]);
        vars[variable] = argv[i + 1]!;
      }
      budgets.push(opts.timeout);
      return spawnCheck(argv.slice(argv.indexOf("/bin/sh")), opts, { PATH: "/usr/bin:/bin", ...vars });
    });
    expect(result.outcome).toBe("pass");
    output.push(result.tail.trim().split("\n").at(-1)!);
  }
  expect(budgets).toEqual([20000, 10000, 20000]);
  expect(output).toEqual(["miss", "hit", "miss"]);
});

const TOOL_CACHES: { tool: string; cache: TestCache; script: string }[] = [
  { tool: "turbo", cache: { name: "turbo", env: ["TURBO_CACHE_DIR"] },
    script: 'd="$TURBO_CACHE_DIR"; if [ -f "$d/hit" ]; then echo replayed; else mkdir -p "$d"; echo run >> "$d/runs"; echo cached > "$d/hit"; echo computed; fi' },
  { tool: "nx", cache: { name: "nx", env: ["NX_CACHE_DIRECTORY"] },
    script: 'd="$NX_CACHE_DIRECTORY"; if [ -f "$d/hit" ]; then echo replayed; else mkdir -p "$d"; echo run >> "$d/runs"; echo cached > "$d/hit"; echo computed; fi' },
  { tool: "gradle", cache: { name: "gradle", env: ["GRADLE_USER_HOME"] },
    script: 'd="$GRADLE_USER_HOME"; if [ -f "$d/hit" ]; then echo replayed; else mkdir -p "$d"; echo run >> "$d/runs"; echo cached > "$d/hit"; echo computed; fi' },
  { tool: "bazel", cache: { name: "bazel", args: ["--disk_cache={cache}"] },
    script: `sh -c '
  d=""
  for a in "$@"; do case "$a" in --disk_cache=*) d="\${a#--disk_cache=}";; esac; done
  [ -n "$d" ] || exit 3
  if [ -f "$d/hit" ]; then echo replayed; else mkdir -p "$d"; echo run >> "$d/runs"; echo cached > "$d/hit"; echo computed; fi
' fake_bazel build` },
];

for (const { tool, cache: spec, script } of TOOL_CACHES) test(`${tool} cache replays work on a second run through the generic cache`, async () => {
  const key = "c".repeat(16), path = join(home, "fleet-cache", key, spec.name), outputs: string[] = [];
  for (let run = 0; run < 2; run++) {
    const result = await check(key, [spec], script, (argv, opts) => {
      expect(argv.slice(argv.indexOf(path) - 1, argv.indexOf(path) + 2)).toEqual(["--bind", path, path]);
      const vars: Record<string, string> = {};
      for (const variable of spec.env ?? []) {
        const i = argv.indexOf(variable);
        expect(argv.slice(i - 1, i + 2)).toEqual(["--setenv", variable, path]);
        vars[variable] = argv[i + 1]!;
      }
      for (const arg of spec.args ?? []) expect(argv.join("\n")).toContain(arg.replaceAll("{cache}", () => path));
      return spawnCheck(argv.slice(argv.indexOf("/bin/sh")), opts, { PATH: "/usr/bin:/bin", ...vars });
    });
    expect(result.outcome).toBe("pass");
    outputs.push(result.tail.trim().split("\n").at(-1)!);
  }
  expect(outputs).toEqual(["computed", "replayed"]);
  expect(readFileSync(join(path, "hit"), "utf8")).toBe("cached\n");
  expect(readFileSync(join(path, "runs"), "utf8").trim().split("\n")).toEqual(["run"]);
});

test("any empty cache gets the cold budget and both directories are bound", async () => {
  const key = "a".repeat(16), base = join(home, "fleet-cache", key);
  write(join(base, "build/result"), "warm");
  const other = { name: "outputs", env: ["OUTPUTS"] };
  const result = await check(key, [cache, other], "exit 0", (args, options) => {
    for (const c of [cache, other]) expect(args[args.indexOf(c.env[0]!) + 1]).toBe(join(base, c.name));
    expect(options.timeout).toBe(gate.coldTimeoutMs);
    return { started: true, status: 0, timedOut: false, out: "" };
  });
  expect(result.outcome).toBe("pass");
});

test("linked cache components are refused before launch or creation under the link", async () => {
  const key = "a".repeat(16);
  for (const suffix of ["", key, key + "/build"]) {
    const path = join(home, "fleet-cache", suffix), target = mkdtempSync(join(home, "target-"));
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
    let started = false;
    const result = await check(key, [cache], "exit 0", () => { started = true; throw Error(); });
    expect(started).toBe(false);
    expect(result.outcome).toBe("error");
    expect(readdirSync(target)).toEqual([]);
    rmSync(path);
  }
});

const collect = () => Bun.spawnSync(["/bin/sh", "-c", gcCommand(1, undefined, undefined, 0)], { env: { ...process.env, HOME: home } });

test("GC trims over-cap caches despite finished folders, fresh leases and unrelated supervisors", () => {
  const path = join(home, "fleet-cache", "b".repeat(16), "build");
  write(join(path, "entry"), "cached");
  for (const f of ["finished/lease", "finished/unit.result", "staging/lease"]) write(join(home, "fleet/worker", f));
  write(join(home, "fleet/worker/other/play.pid"), String(process.pid));
  expect(collect().exitCode).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(home, "fleet/worker/finished/unit.result"))).toBe(true);
});

test("GC protects only the cache a live check holds and reports an unmet ceiling until release", async () => {
  const { box, git } = fixture();
  const repo = join(home, "fleet-cache", git.key), active = join(repo, cache.name);
  const idle = [join(repo, "other"), join(home, "fleet-cache", "b".repeat(16), cache.name)];
  write(join(box.work, "apps/site/edit"));
  const second = fixture();
  write(join(second.box.work, "apps/site/edit"));
  const checks = config(gate);
  let during: { status: number | null; error: string; protected: boolean; idle: boolean } | undefined, shared = false;
  await agentChecks({ ...box, git, checks, runIn: async () => {
    await agentChecks({ ...second.box, git, checks, runIn: async (_, c) => {
      shared = c.cacheDirs?.[0]?.path === active;
      return { kind: c.kind, script: c.script, outcome: "pass", ms: 1, tail: "", exit: 0 };
    } });
    for (const path of [active, ...idle]) write(join(path, "entry"), "data");
    const gc = collect();
    during = { status: gc.exitCode, error: gc.stderr.toString(), protected: existsSync(active), idle: idle.some(p => existsSync(p)) };
    throw Error("launch failed");
  } });
  expect(shared).toBe(true);
  expect(during).toEqual({ status: 0, error: "", protected: true, idle: false });
  expect(collect().exitCode).toBe(0);
  expect(existsSync(active)).toBe(false);
});

test("cold and warm timeouts follow the last successfully cached base across lockfile changes", async () => {
  const budgets: number[] = [];
  for (const [index, lockfile] of ["one", "one", "two", "two", "two"].entries()) {
    const { box, git } = fixture(undefined, undefined, { lockfile });
    write(join(box.work, "apps/site/edit"));
    const [result] = await agentChecks({ ...box, git, checks: config(gate), runIn: async (_, c) => {
      budgets.push(c.timeoutMs);
      write(join(c.cacheDirs![0]!.path, "entry"), lockfile);
      return { kind: c.kind, script: c.script, outcome: index === 2 ? "fail" : "pass", ms: 1, tail: "", exit: index === 2 ? 1 : 0 };
    } });
    expect(result?.outcome).toBe(index === 2 ? "fail" : "pass");
  }
  expect(budgets).toEqual([20000, 10000, 20000, 20000, 10000]);
});

function cacheLine(facts: ReturnType<typeof probe.parseProbe>) {
  return machineLine({ name: "box", at: new Date().toISOString(), reachable: true,
    facts: { ...facts, modelServer: { up: false, installed: [], loaded: [], answers: null, answeredAt: null } },
    capabilities: { jobs: false, sandbox: false, inference: false, slots: 0, why: {} } });
}

test("fleet check reports separate measured cache sizes", () => {
  const key = "a".repeat(16);
  for (const name of ["build", "task"]) write(join(home, "fleet-cache", key, name, "data"), "result");
  const raw = Bun.spawnSync(["/bin/sh", "-c", probe.TOOL_CACHE_PROBE], { env: { ...process.env, HOME: home } });
  const facts = probe.parseProbe(raw.stdout.toString());
  const line = cacheLine(facts);
  for (const name of ["build", "task"]) {
    expect(facts.toolCacheBytes?.[key + "/" + name]).toBeGreaterThan(0);
    expect(line).toContain(key + "/" + name);
  }
});

test("fleet check flags the combined tool cache ceiling only when exceeded", () => {
  const line = (extra: number) => cacheLine({ ...probe.parseProbe(""),
    toolCacheBytes: { "a/build": TOOL_CACHE_BYTES / 2, "b/build": TOOL_CACHE_BYTES / 2 + extra } });
  expect(line(0)).not.toContain("over");
  expect(line(1024)).toMatch(/tool caches.*over.*20 GiB/);
});

test("worker brief names the gate and its scope without giving the worker a persistent cache", () => {
  const text = recipe.checkBrief(config(gate, { kind: "lint", script: "lint" }));
  expect(text).toContain("bun run test:cached");
  expect(text).toContain("apps/site");
  expect(text).toContain("bun run lint");
  expect(text).toContain('BUILD_STORE="$TMPDIR/build"');
  expect(text).not.toContain("fleet-cache");
  expect(text).toMatch(/run only the tests that cover your change/i);
  const suites = text.split("\n").filter(line => line.includes("bun run test:cached"));
  expect(suites).toHaveLength(1);
  expect(suites[0]).toMatch(/^- Fleet: /);
  expect(text.split("\n").find(line => line.includes("bun run lint"))).toMatch(/^- You: /);
  const flagged = recipe.checkBrief(config({ ...gate, caches: [{ name: "bazel", args: ["--disk_cache={cache}"] }] }));
  expect(flagged).toContain(`-- --disk_cache="$TMPDIR/bazel"`);
  expect(flagged).not.toContain("fleet-cache");
});

function primeFixture(script = 'echo warm > "$BUILD_STORE/entry"', sized = false, reset = false) {
  write(file, JSON.stringify({ repos: [origin], checks: { [origin]: [gate, { kind: "lint", script: "lint" }] },
    ...(sized && { packageCaps: { [origin]: { "apps/site": { cpuQuota: "600%", memoryMax: "10G" } } },
      packageSizes: { [origin]: { "apps/site": { cores: 4, ramGb: 7 } } } }) }));
  const key = new Bun.CryptoHasher("sha256").update(origin.replace(/\.git$/, "")).digest("hex").slice(0, 16);
  const { git, command } = fixture(key, script);
  const id = "fixture <fixture@example.invalid> 1000000000 +0000";
  const base = command(["hash-object", "-t", "commit", "-w", "--stdin"], "tree " + git.base + "\nauthor " + id + "\ncommitter " + id + "\n\nfixture\n");
  command(["update-ref", "refs/fleet/synced", base]);
  const bin = join(home, ".bun/bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "real-bun"));
  writeFileSync(join(bin, "bun"), `#!/bin/sh
if [ "$2" = run-caps.ts ]; then test -s run-caps.ts && touch "$HOME/checked"; exit $?; fi
exec "$HOME/.bun/bin/real-bun" "$@"`, { mode: 0o755 });
  writeFileSync(join(bin, "bwrap"), `#!/bin/sh
printf '%s\\n' "$@" > "$(dirname "$0")/../../check-args"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --setenv) export "$2=$3"; shift 3 ;;
    --unshare-net) offline=yes; shift ;;
    /bin/sh) test "$offline" = yes && exec "$@"; exit 1 ;;
    *) shift ;;
  esac
done
exit 1`, { mode: 0o755 });
  const stub = (name: string, body: string) => writeFileSync(join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  stub("ssh", `for arg do command="$arg"; done
case "$command" in
  *".fleet/setup.sh"*) if [ -f "$HOME/fail-setup" ]; then exit 1; fi ;;
  *"worktree remove"*) if [ -f "$HOME/fail-cleanup" ]; then exit 255; fi ;;
  *systemctl*)
    echo poll >> "$HOME/polls"
    /bin/sh -c "$command"
    status=$?
    if [ "$status" = 45 ] && [ -f "$HOME/disconnect" ]; then rm "$HOME/disconnect"; exit 44; fi
    if [ "$status" = 45 ] && [ -f "$HOME/drop" ]; then rm "$HOME/drop"; exit 255; fi
    exit "$status" ;;
esac
exec /bin/sh -c "$command"`);
  stub("loginctl", 'if [ -f "$HOME/no-linger" ]; then echo Linger=no; else echo Linger=yes; fi');
  stub("systemctl", `if [ -f running ] || [ -f "$HOME/running" ]; then echo ActiveState=active; else echo ActiveState=inactive; echo LoadState=not-found; echo Result=success; fi`);
  stub("systemd-run", `set -e
echo start >> "$HOME/starts"
printf '%s\\n' "$@" > "$HOME/args"
cp "$HOME/MEMORY/STATE/fleet/leases.json" "$HOME/during"
while [ "$1" != /bin/sh ]; do shift; done
if [ -f "$HOME/hold" ]; then touch out.jsonl "$HOME/running"; exit 0; fi
touch running
( "$@"; rm running ) </dev/null >/dev/null 2>&1 &`);
  const roster = join(home, "roster.json"), state = join(home, "state.json"), at = new Date().toISOString();
  write(roster, JSON.stringify({ machines: [{ name: "box", ssh: "box", os: "linux", owned: true, enrolled: at,
    runCaps: { cpuQuota: "300%", memoryMax: "5G" }, runSize: { cores: 2, ramGb: 3 } }] }));
  write(state, JSON.stringify({ at, machines: [{ name: "box", at, reachable: true, capabilities: { jobs: true, slots: 2 },
    facts: { os: "linux", cores: 16, ramGb: 32, tools: { claude: "1" }, logins: { claude: true }, bwrapOk: true,
      load: { load5: 0, memPct: 10, memUsedGb: 3.2 } } }] }));
  if (reset) write(join(home, "drop"));
  const argv = [process.execPath, "--no-env-file", join(import.meta.dir, "../Fleet.ts"), "prime", "box", "group/project"];
  const env = { PATH: bin + ":/usr/bin:/bin", HOME: home, LIFEOS_DIR: home, FLEET_TEST_ANY_OS: "1",
    FLEET_STATE: state, FLEET_ROSTER: roster, FLEET_REPOS: file };
  return { argv, env, run: () => Bun.spawnSync(argv, { timeout: 15000, env }), key, base, command };
}

function primeBox(...args: Parameters<typeof primeFixture>) {
  const { run, key, base, command } = primeFixture(...args);
  return { result: run(), key, base, command };
}

const boxFile = (path: string) => readFileSync(join(home, path), "utf8");

test("prime runs only cached scripts at the synced base and cleans the detached checkout", () => {
  const { result, base, key, command } = primeBox();
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const summary = result.stdout.toString();
  expect(summary).toContain(base);
  expect(summary).toMatch(/bun run test:cached @ \. +pass +\d+ ms/);
  expect(summary).not.toContain("lint");
  expect(readFileSync(join(home, "fleet-cache", key, "build/entry"), "utf8")).toBe("warm\n");
  expect(command(["worktree", "list", "--porcelain"])).not.toContain("/work\n");
  expect(readdirSync(join(home, "fleet/worker"))).toEqual([]);
  expect(command(["for-each-ref", "--format=%(refname)"])).toBe("refs/fleet/synced");
});

test("prime binds private runner caches over root and covered dependencies", () => {
  const { result } = primeBox();
  expect(result.exitCode).toBe(0);
  const args = boxFile("check-args").split("\n");
  const work = args[args.indexOf("--chdir") + 1]!;
  expectRunnerCaches(args, dirname(work));
});

test("prime runs a covered check on a private copy of the repo's test data", () => {
  const { run } = primeFixture('cat "$SHOP_DATA_DIR/db"');
  write(join(home, "fleet-data/shop/db"), "seed\n");
  const config = JSON.parse(readFileSync(file, "utf8"));
  write(file, JSON.stringify({ ...config, testData: { [origin]: [{ name: "shop-data", source: "~/fleet-data/shop", env: "SHOP_DATA_DIR", when: ["apps/site"] }] } }));
  const result = run();
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  const args = boxFile("check-args").split("\n");
  const copy = args[args.indexOf("SHOP_DATA_DIR") + 1]!;
  expect(copy).toMatch(/\/test-data-[^/]+\/shop-data$/);
  expect(existsSync(copy)).toBe(false);
}, 20000);

test("prime reconnects to one detached unit after SSH resets during polling", () => {
  const { result } = primeBox("sleep 1; echo connected", false, true);
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(home, "drop"))).toBe(false);
  expect(boxFile("polls").trim().split("\n").length).toBeGreaterThan(1);
  expect(boxFile("starts")).toBe("start\n");
  expect(result.stdout.toString()).toContain("pass");
}, 20000);

for (const sized of [true, false]) test(`prime applies the ${sized ? "covered package" : "machine"} burst caps and placement lease`, () => {
  const { result } = primeBox("echo primed", sized);
  expect(result.exitCode).toBe(0);
  expect(existsSync(join(home, "checked"))).toBe(true);
  expect(boxFile("args")).toContain("--property=CPUQuota=" + (sized ? "600%" : "300%"));
  expect(boxFile("args")).toContain("--property=MemoryMax=" + (sized ? "10G" : "5G"));
  expect(JSON.parse(boxFile("during")).leases).toMatchObject([{ host: "box", pid: expect.any(Number),
    cores: sized ? 4 : 2, ramGb: sized ? 7 : 3, loadUnits: sized ? 4 : 2 }]);
  expect(JSON.parse(boxFile("MEMORY/STATE/fleet/leases.json")).leases).toEqual([]);
}, 20000);

test("prime shows the failing tail and leaves its log for fleet clean", async () => {
  const { result } = primeBox("echo missing-schema >&2; exit 1");
  expect(result.exitCode).toBe(1);
  expect(result.stdout.toString() + result.stderr.toString()).toContain("missing-schema");
  const id = readdirSync(join(home, "fleet")).find(name => name.startsWith("prime-"));
  expect(id).toBeDefined();
  expect(boxFile("fleet/" + id + "/out.jsonl")).toContain("missing-schema");
  const { CLEAN_COMMAND } = await import("../jobs/run");
  expect(Bun.spawnSync(["/bin/sh", "-c", CLEAN_COMMAND], { env: { ...process.env, HOME: home } }).exitCode).toBe(0);
  expect(existsSync(join(home, "fleet", id!))).toBe(false);
  expect(JSON.parse(boxFile("MEMORY/STATE/fleet/leases.json")).leases).toEqual([]);
}, 20000);

test("prime requires the check sandbox even without a Claude installation or account", () => {
  const { run } = primeFixture("echo available");
  const state = JSON.parse(boxFile("state.json"));
  const facts = state.machines[0].facts;
  facts.tools = {};
  facts.logins = {};
  write(join(home, "state.json"), JSON.stringify(state));
  expect(run().exitCode).toBe(0);
  facts.bwrapOk = false;
  write(join(home, "state.json"), JSON.stringify(state));
  expect(run().stderr.toString()).toContain("bubblewrap");
  expect(boxFile("starts")).toBe("start\n");
}, 20000);

test("prime reports the full check log even on success", () => {
  const { result } = primeBox("echo first-line; echo first-error >&2; awk 'BEGIN {for(i=0;i<6000;i++) print i}'; echo last-line");
  expect(result.exitCode).toBe(0);
  const log = result.stdout.toString().match(/Log on box at ~\/(fleet\/prime-[\w-]+\/check.log)/)?.[1];
  expect(log).toBeDefined();
  expect(boxFile(log!)).toContain("first-line\nfirst-error\n0\n");
  expect(boxFile(log!)).toContain("2999\n3000\n");
  expect(boxFile(log!)).toContain("5999\nlast-line");
}, 20000);

test("prime removes the checkout and lease immediately when setup fails", () => {
  const { run, command } = primeFixture("exit 0");
  write(join(home, "fail-setup"));
  const result = run();
  expect(result.stderr.toString()).toContain("setup.sh");
  expect(command(["worktree", "list", "--porcelain"])).not.toContain("/work\n");
  expect(readdirSync(join(home, "fleet/worker"))).toEqual([]);
  expect(JSON.parse(boxFile("MEMORY/STATE/fleet/leases.json")).leases).toEqual([]);
  expect(existsSync(join(home, "starts"))).toBe(false);
});

test("a refused prime launch releases its reservation and checkout", () => {
  const { run } = primeFixture("exit 0");
  write(join(home, "no-linger"));
  expect(run().stderr.toString()).toContain("lingering");
  expect(readdirSync(join(home, "fleet/worker"))).toEqual([]);
  expect(JSON.parse(boxFile("MEMORY/STATE/fleet/leases.json")).leases).toEqual([]);
  expect(existsSync(join(home, "starts"))).toBe(false);
});

test("a failed cleanup preserves the prime result and gc frees its checkout without deleting the log", async () => {
  const { run, env } = primeFixture("echo completed");
  write(join(home, "fail-cleanup"));
  const result = run();
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain("pass");
  const [id] = readdirSync(join(home, "fleet/worker"));
  const dir = "fleet/worker/" + id;
  expect(result.stdout.toString()).toContain("~/" + dir + "/check.log");
  expect(Bun.spawnSync(["/bin/sh", "-c", gcCommand(1024 ** 3, undefined, 0)], { env }).exitCode).toBe(0);
  expect(existsSync(join(home, dir, "work"))).toBe(false);
  expect(boxFile(dir + "/check.log")).toContain("completed");
  const { CLEAN_COMMAND } = await import("../jobs/run");
  expect(Bun.spawnSync(["/bin/sh", "-c", CLEAN_COMMAND], { env }).exitCode).toBe(0);
  expect(existsSync(join(home, dir))).toBe(false);
}, 20000);

for (const failure of ["lost follower", "dead coordinator"]) test(`a ${failure} leaves prime leased until the unit ends and cannot duplicate it`, async () => {
  const { run, argv, env } = primeFixture("echo retry");
  write(join(home, "hold"));
  if (failure === "lost follower") {
    write(join(home, "disconnect"));
    const result = run();
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("may still be running");
  } else {
    const p = Bun.spawn(argv, { env, stderr: "pipe", stdout: "pipe" });
    try {
      for (let n = 0; n < 200 && !existsSync(join(home, "running")); n++) await Bun.sleep(25);
      expect(existsSync(join(home, "running"))).toBe(true);
    } finally { p.kill("SIGKILL"); await p.exited; }
  }
  const { liveLeases } = await import("../lib/leases");
  const leases = JSON.parse(boxFile("MEMORY/STATE/fleet/leases.json")).leases;
  expect(liveLeases(leases, Date.now() + 600_000, () => false)).toHaveLength(1);
  const [id] = readdirSync(join(home, "fleet/worker"));
  const d = join(home, "fleet/worker", id!);
  const { CLEAN_COMMAND } = await import("../jobs/run");
  const clean = () => Bun.spawnSync(["/bin/sh", "-c", CLEAN_COMMAND], { env }).exitCode;
  expect(clean()).toBe(0);
  expect(existsSync(join(d, "work"))).toBe(true);
  expect(run().exitCode).toBe(1);
  expect(boxFile("starts")).toBe("start\n");
  rmSync(join(home, "running"));
  rmSync(join(home, "hold"));
  write(join(d, "unit.result"), "Result=timeout\n");
  expect(clean()).toBe(0);
  expect(existsSync(d)).toBe(false);
  expect(run().exitCode).toBe(0);
  expect(boxFile("starts")).toBe("start\nstart\n");
}, 20000);

async function gatedChange(paths: string[], ...entries: unknown[]) {
  return runChange(fixture(), paths, entries);
}

async function runChange({ box, git }: ReturnType<typeof fixture>, paths: string[], entries: unknown[]) {
  const checks = config(...entries);
  for (const path of paths) write(join(box.work, path));
  const calls: string[] = [];
  const results = await agentChecks({ ...box, git, checks, runIn: async (dir, c) => {
    calls.push(dir + " " + c.script);
    return { kind: c.kind, script: c.script, outcome: "pass", ms: 1, tail: "", exit: 0 };
  } });
  return { calls: calls.sort(), results, checks };
}

const suite = { kind: "test", script: "test" };
const lint = { kind: "lint", script: "lint" };

test("a root config alone triggers every gated root check", async () => {
  const other = { ...gate, script: "test:other", when: ["apps/docs"] };
  expect((await gatedChange(["tsconfig.base.json"], gate, other)).calls).toEqual([". test:cached", ". test:other"]);
});

test("a root lockfile keeps the root recipe or partial result alongside a passing gate", async () => {
  const { calls, results, checks } = await gatedChange(["bun.lock"], gate, { ...lint, package: "apps/site" });
  expect(calls).toEqual([". test:cached"]);
  expect(results[1]).toMatchObject({ dir: ".", outcome: "partial", tail: "No statically resolved checks for ." });
  expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: results })], undefined, checks, true)!)).toBe("partial");
  const repo = fixture(undefined, undefined, { scripts: { lint: "exit 0" } });
  const resolved = await runChange(repo, ["bun.lock"], [gate, { ...lint, package: "apps/site" }]);
  expect(resolved.calls).toEqual([". lint", ". test:cached"]);
});

test("a passing gate reports added, edited and removed package scripts without reporting manifest metadata", async () => {
  const checks = config(gate);
  for (const scripts of [{ lint: "exit 1", test: "exit 0" }, {}, { lint: "exit 0" }]) {
    const { box, git } = fixture();
    write(join(box.work, "apps/site/package.json"), JSON.stringify({ name: "site", scripts, version: "2" }));
    const results = await agentChecks({ ...box, git, checks, runIn: async (_, c) =>
      ({ kind: c.kind, script: c.script, outcome: "pass", ms: 1, tail: "", exit: 0 }) });
    const report = fleetChecks([JSON.stringify({ type: "fleet.checks", checks: results })], undefined, checks)!;
    expect(checksStatus(report)).toBe("pass");
    expect(report[0]?.changed_scripts).toEqual(scripts.test ? ["apps/site/package.json#lint", "apps/site/package.json#test"]
      : scripts.lint ? undefined : ["apps/site/package.json#lint"]);
  }
});

test("a gated root replaces only its kind and leaves a neutral result for the covered suite", async () => {
  const { calls, results, checks } = await gatedChange(["apps/site/edit"], suite, gate, lint);
  expect(calls).toEqual([". test:cached", "apps/site lint"]);
  expect(results[0]).toMatchObject({ script: "test", outcome: "skipped", applicable: false });
  expect(checksStatus(fleetChecks([JSON.stringify({ type: "fleet.checks", checks: results })], undefined, checks)!)).toBe("pass");
});

test("a mixed change keeps other packages in the suite even when a dependency triggers the root", async () => {
  const { calls, results } = await gatedChange(["apps/site/edit", "apps/docs/edit", "libs/core/edit"], gate, suite);
  expect(calls).toEqual([". test:cached", "apps/docs test", "libs/core test"]);
  expect(results[1]?.packages?.map(p => p.dir).sort()).toEqual(["apps/docs", "libs/core"]);
  expect((await gatedChange(["libs/core/edit"], gate, suite)).calls).toEqual([". test:cached", "libs/core test"]);
});

test("an unrelated change keeps its checks and adding a covered change adds just the gated root", async () => {
  const other = { ...gate, script: "test:other", when: ["libs/shared"] };
  const unrelated = await gatedChange(["apps/docs/edit"], gate, suite, other);
  expect(unrelated.calls).toEqual(["apps/docs test"]);
  expect(unrelated.results[0]).toMatchObject({ applicable: false });
  const mixed = await gatedChange(["apps/docs/edit", "apps/site/edit"], gate, suite, other);
  expect(mixed.calls).toEqual([". test:cached", ...unrelated.calls]);
});

test("a gated root also replaces an explicit package override of its kind", async () => {
  const { calls } = await gatedChange(["apps/site/edit"], gate, { ...suite, package: "apps/site" }, { ...lint, package: "apps/site" });
  expect(calls).toEqual([". test:cached", "apps/site lint"]);
});

const turbo = { kind: "test", script: "test", turbo: true, caches: [{ name: "tasks" }], timeoutMs: 10000 } satisfies recipe.CheckSpec;
test("Turbo package checks have exactly one plain cache and a runnable local command", () => {
  expect(config(turbo)).toEqual([turbo]);
  expect(config({ ...turbo, scope: "packages" })).toEqual([turbo]);
  const targeted = { ...turbo, package: "apps/site" };
  expect(config(targeted)).toEqual([targeted]);
  for (const change of [{ scope: "root" }, { turbo: "true" }, { turbo: false }, { caches: undefined }, { caches: [] },
    { caches: [cache] }, { caches: [{ name: "tasks", args: [] }] }, { caches: [...turbo.caches, { name: "two" }] }])
    expect(() => config({ ...turbo, ...change })).toThrow(/turbo/i);
  const brief = recipe.checkBrief(config(targeted));
  expect(brief).toContain("node_modules/.bin/turbo run test --filter=");
  expect(brief).toContain("apps/site/package.json");
  expect(brief).toContain('--cache=local:rw --cache-dir="$TMPDIR/tasks" --log-prefix=task --output-logs=full');
});

function turboProject(config = '{"tasks":{"test":{}}}', packageTurbo?: string, siteTest?: string, jsonc = false) {
  const { box, git } = fixture(undefined, undefined, { turbo: config, packageTurbo, siteTest, jsonc });
  const bin = join(box.work, "node_modules/.bin/turbo"), pkg = join(box.work, "apps/site");
  write(join(pkg, "edit"));
  write(join(box.work, ".gitignore"), "node_modules\n");
  write(bin, `#!/bin/sh
set -eu
test -f turbo.json
test "$VITEST_MAX_WORKERS" = "$VITEST_MAX_THREADS"
test "$VITEST_MAX_WORKERS" = "$VITEST_MAX_FORKS"
test "$1 $2 $3 $4 $6 $7" = "run test --filter=site --cache=local:rw --log-prefix=task --output-logs=full"
dir="\${5#--cache-dir=}"
if test -f "$dir/hit"; then echo '${hit}'; cat "$dir/hit"; exit 0; fi
echo '${miss}'
echo ran >> "$dir/runs"
if test -f fail; then echo 'site:test: FAIL src/test.ts'; exit 1; fi
echo 'site:test: PASS src/test.ts' | tee "$dir/hit"
`);
  chmodSync(bin, 0o755);
  async function check(runner: CheckRunner, workers = 2) {
    const events: { checks?: CheckResult[] }[] = [];
    await postRunChecks(box, sandboxPrefix(box, true), { git, checks: [turbo], limits: { workers, budget: 4 } },
      () => false, e => events.push(e), runner);
    return events.at(-1)!.checks![0]!;
  }
  return { box, git, pkg, bin, check, path: join(home, "fleet-cache", git.key, "tasks") };
}

const miss = "site:test: cache miss, executing 1234567890abcdef";
const hit = "site:test: cache hit, replaying logs 1234567890abcdef";

test("Turbo passes the Vitest pool limits outside the task arguments, including in the brief", async () => {
  const { check } = turboProject();
  const commands = [recipe.checkBrief([turbo])];
  for (const workers of [2, 3]) {
    await check(argv => {
      commands.push(argv.at(-1)!);
      return { status: 0, started: true, timedOut: false, out: miss };
    }, workers);
  }
  expect(commands).toHaveLength(3);
  for (const [i, command] of commands.entries()) {
    for (const pool of ["WORKERS", "THREADS", "FORKS"]) expect(command).toContain("VITEST_MAX_" + pool + "=" + (i + 1));
    expect(command).toContain("--env-mode=loose");
    expect(command).toContain("--concurrency=1");
  }
  expect(commands[1]!.slice(commands[1]!.indexOf("./node_modules"))).toBe(commands[2]!.slice(commands[2]!.indexOf("./node_modules")));
});

test("Turbo shares single tools and capped Vitest, reserving the box for uncapped pools", async () => {
  const dependencies = '{"tasks":{"test":{"dependsOn":["^build"]},"build":{}}}';
  for (const [body, slots, exclusive, root, local] of [
    ["tsc --noEmit", 1, false], ["vitest run", 2, false], ["jest", 2, true], ["bun run all", 2, true],
    ["tsc --noEmit", 1, false, dependencies], ["vitest run", 2, false, undefined, dependencies],
    ["tsc", 2, true, '{"tasks":{"test":{"with":["serve"]}}}'],
    ["tsc", 2, true, undefined, '{"tasks":{"test":{"dependsOn":["test"]}}}'],
    ["tsc", 2, true, '{"tasks":{"test":{"dependsOn":["missing#build"]}}}'],
    ["tsc", 1, false, '{"tasks":{"test":{"dependsOn":["shared#build"]},"build":{}}}'],
  ] as const) {
    const { box, git } = turboProject(root, local, body);
    const reservations: [number, boolean][] = [];
    await agentChecks({ ...box, git, checks: [turbo], limits: { workers: 2, budget: 4 },
      reserve: async (n, full, run) => { reservations.push([n, full]); await run(); },
      runIn: async () => ({ ...turbo, outcome: "pass", exit: 0, tail: "", ms: 1 }) });
    expect(reservations).toEqual([[slots, exclusive]]);
  }
});

test("Turbo sizes serial ^transit checks by the largest reachable step", async () => {
  const transit = "node ../../scripts/turbo-transit.mjs";
  const task = { dependsOn: ["^transit"] };
  const config = JSON.stringify({ tasks: { test: task, typecheck: task, lint: task, transit: task } });
  const checks = (["typecheck", "lint", "test"] as const).map(kind => ({ ...turbo, kind, script: kind }));
  for (const [shared, core, expected] of [
    [transit, transit, [[1, false], [1, false], [2, false]]],
    [undefined, "vitest run", [[2, false], [2, false], [2, false]]],
    [transit, "jest", [[2, true], [2, true], [2, true]]],
  ] as const) {
    const { box, git } = fixture(undefined, undefined, { turbo: config, workspaceScripts: {
      "apps/site": { typecheck: "tsc", lint: "eslint .", test: "vitest run", transit },
      "libs/shared": shared ? { transit: shared } : {}, "libs/core": { transit: core }, "apps/docs": { transit: "jest" },
    } });
    write(join(box.work, "apps/site/edit"));
    const reservations: [number, boolean][] = [];
    await agentChecks({ ...box, git, checks, limits: { workers: 2, budget: 4 },
      reserve: async (n, full, run) => { reservations.push([n, full]); await run(); },
      runIn: async () => ({ ...turbo, outcome: "pass", exit: 0, tail: "", ms: 1 }) });
    expect(reservations).toEqual(expected);
  }
});

test("a busy Turbo cache runs directly without waiting for its writer or spending execution time", async () => {
  const { check, path, pkg } = turboProject();
  const lock = tryKernelLock(join(dirname(path), ".tasks.lock"));
  if (lock.status !== "held") throw Error("cannot hold cache");
  const timer = setTimeout(lock.release, 1000);
  const calls: string[] = [];
  try {
    const result = await check((argv, opts) => {
      calls.push(opts.cwd);
      expect(argv).not.toContain(path);
      expect(argv.at(-1)).toBe("vitest --maxWorkers=2 run");
      expect(opts.timeout).toBe(turbo.timeoutMs);
      return { status: 0, started: true, timedOut: false, out: miss };
    });
    expect(calls).toEqual([pkg]);
    expect(result).toMatchObject({ outcome: "pass", packages: [{ runner: "direct" }] });
  } finally { clearTimeout(timer); lock.release(); }
});

test("Turbo locks its own cache against other writers and releases it after the run", async () => {
  const { check, path } = turboProject();
  const probeLock = (name: string) => {
    const lock = tryKernelLock(join(dirname(path), "." + name + ".lock"), "shared");
    if (lock.status === "held") lock.release();
    return lock.status;
  };
  const locks: string[] = [];
  await check(() => {
    locks.push(probeLock("tasks"), probeLock("other"));
    return { status: 0, started: true, timedOut: false, out: miss };
  });
  expect([...locks, probeLock("tasks")]).toEqual(["busy", "held", "held"]);
});

test("Turbo needs execution or replay evidence for this package and task before a pass", async () => {
  for (const out of ["", "No tasks were executed", "Tasks: 1 successful, 1 total", "other:" + miss, hit.replace("site:", "other:"),
    miss.replace(":test:", ":test:unit:"), "site:test: PASS index.ts", miss, hit]) {
    const { box, pkg, path, check } = turboProject();
    const calls: string[] = [];
    const result = await check((argv, opts) => {
      calls.push(opts.cwd);
      if (calls.length === 1) return { status: 0, started: true, timedOut: false, out };
      expect(argv).not.toContain(path);
      expect(argv.at(-1)).toBe("vitest --maxWorkers=2 run");
      return { status: 1, started: true, timedOut: false, out: "direct failed" };
    });
    const proven = out === miss || out === hit;
    expect(calls).toEqual(proven ? [box.work] : [box.work, pkg]);
    expect(result).toMatchObject({ outcome: proven ? "pass" : "fail", packages: [{ runner: proven ? "turbo" : "direct" }] });
  }
});

test("a nonzero Turbo exit retries only when the named task never ran", async () => {
  for (const out of ["invalid configuration", miss.replace("site:test", "shared:transit"), miss]) {
    const { box, check, pkg, path } = turboProject();
    const calls: string[] = [];
    const result = await check((argv, opts) => {
      calls.push(opts.cwd);
      if (calls.length === 1) return { status: 1, started: true, timedOut: false, out };
      expect(argv).not.toContain(path);
      expect(argv.at(-1)).toBe("vitest --maxWorkers=2 run");
      return { status: 0, started: true, timedOut: false, out: "" };
    });
    expect(calls).toEqual(out === miss ? [box.work] : [box.work, pkg]);
    expect(result).toMatchObject({ outcome: out === miss ? "fail" : "pass", packages: [{ runner: out === miss ? "turbo" : "direct" }] });
  }
});

test("a branch check never replays a saved Turbo result or runs the script without the steps before it", async () => {
  const cold = { ...turbo, coldTimeoutMs: 20_000 };
  for (const [status, out, outcome] of [[0, miss, "pass"], [1, miss, "fail"], [1, miss.replace("site:test", "site:types"), "error"], [0, "", "error"]] as const) {
    const { box, git } = turboProject();
    const calls: [string, string, number][] = [];
    const { checks } = await judgeBranch(box, sandboxPrefix(box, true), { git, checks: [cold], limits: { workers: 2, budget: 4 } }, (argv, opts) => {
      calls.push([opts.cwd, String(argv.at(-1)), opts.timeout]);
      return { status, started: true, timedOut: false, out };
    });
    expect(calls).toEqual([[box.work, expect.stringContaining(" --cache=local:w --cache-dir="), 20_000]]);
    expect(checks![0]).toMatchObject({ outcome, packages: [{ runner: "turbo" }] });
  }
  const { box, git, path } = turboProject(), shared = dirname(path);
  const lock = tryKernelLock(join(shared, ".tasks.lock"));
  if (lock.status !== "held") throw Error("cannot hold cache");
  try {
    const before = readdirSync(shared).sort();
    const { checks } = await judgeBranch(box, sandboxPrefix(box, true), { git, checks: [cold], limits: { workers: 2, budget: 4 } }, argv => {
      const own = /--cache-dir='?([^' ]+)/.exec(String(argv.at(-1)))![1]!;
      expect(own.startsWith(realpathSync(box.run) + "/")).toBe(true);
      expect(readdirSync(own)).toEqual([]);
      return { status: 0, started: true, timedOut: false, out: miss };
    });
    expect(checks![0]).toMatchObject({ outcome: "pass" });
    expect(readdirSync(shared).sort()).toEqual(before);
    expect(readdirSync(box.run).filter(name => name.startsWith("fresh-cache-"))).toEqual([]);
  } finally { lock.release(); }
  const bare = turboProject();
  rmSync(bare.bin);
  const { checks } = await judgeBranch(bare.box, sandboxPrefix(bare.box, true), { git: bare.git, checks: [cold], limits: { workers: 2, budget: 4 } }, () => { throw Error("ran without Turbo"); });
  expect(checks![0]).toMatchObject({ outcome: "error", exit: null, tail: expect.stringContaining("Turbo could not run this check") });
});

test("a branch check runs a package's own tests beside the root check that covers it, from an empty cache", async () => {
  const { box, git } = fixture(undefined, undefined, { workspaceScripts: { "apps/site": { test: "exit 0" } } });
  const checks = config(suite, { ...gate, caches: [{ name: "tasks", env: ["TASK_CACHE"] }] });
  write(join(box.work, "apps/site/edit"));
  const calls: string[] = [];
  await judgeBranch(box, sandboxPrefix(box, true), { git, checks, limits: { workers: 2, budget: 4 } }, (argv, opts) => {
    const at = argv.indexOf("TASK_CACHE");
    if (at > 0) expect(readdirSync(argv[at + 1]!)).toEqual([]);
    calls.push((opts.cwd === box.work ? "." : opts.cwd.slice(box.work.length + 1)) + (at > 0 ? " cached" : ""));
    return { status: 0, started: true, timedOut: false, out: "" };
  });
  expect(calls.sort()).toEqual([". cached", "apps/site"]);
});

test("Turbo timeouts and sandbox launch errors never start a second command", async () => {
  const { check } = turboProject();
  for (const timedOut of [false, true]) {
    let calls = 0;
    const result = await check(() => {
      calls++;
      return { status: timedOut ? null : 1, started: timedOut, timedOut, out: "" };
    });
    expect(result.outcome).toBe(timedOut ? "timeout" : "error");
    expect(calls).toBe(1);
  }
});

test("Turbo recognizes the named task even when its status scrolls out of the captured log", async () => {
  const { check, bin } = turboProject();
  write(bin, `#!/bin/sh
printf '%3500s\\n%s\\n%3500s\\n' "" '${miss}' ""
`);
  const result = await check((argv, options) => spawnCheck(argv.slice(argv.indexOf("/bin/sh")), options));
  expect(result).toMatchObject({ outcome: "pass", packages: [{ runner: "turbo" }] });
  expect(result.tail).not.toContain(miss);
});

test("Turbo pins additions, edits and removals of the package configuration", async () => {
  const config = '{"extends":["//"],"tasks":{"test":{}}}';
  for (const jsonc of [false, true]) for (const change of ["added", "edited", "removed", "same"]) {
    const { pkg, check, box } = turboProject(undefined, change === "added" ? undefined : config, undefined, jsonc);
    const file = join(pkg, jsonc ? "turbo.jsonc" : "turbo.json");
    if (change === "removed") rmSync(file);
    else if (change !== "same") write(file, '{"extends":["//"],"tasks":{"test":{"inputs":[]}}}');
    const result = await check((argv, opts) => {
      expect(opts.cwd).toBe(change === "same" ? box.work : pkg);
      return { status: 0, started: true, timedOut: false, out: miss };
    });
    expect(result).toMatchObject({ outcome: "pass", packages: [{ runner: change === "same" ? "turbo" : "direct" }] });
  }
});

test("Turbo output keeps test identities and missing commands on live and replayed logs", async () => {
  const { box, path } = turboProject();
  const check = { ...turbo, cacheDirs: [{ path }], scripts: { test: "vitest run" },
    turboPin: { name: "site", config: readFileSync(join(box.work, "turbo.json"), "utf8") } };
  for (const header of [miss, hit]) {
    const parse = async (out: string, status: number) => (await runChecks(box, sandboxPrefix(box, true), "apps/site", [check], {},
      () => ({ out: header + "\n" + out.replace(/^/gm, "site:test: "), status, started: true, timedOut: false })))[0]!;
    const out = "PASS src/a.test.ts\n FAIL  |node| src/b.test.ts > updates\n Test Files  1 failed | 1 passed (2)\n";
    expect(await parse(out, 0)).toMatchObject({ runner: "turbo", outcome: "fail", failingComplete: true,
      failing: ["src/b.test.ts"], identities: recipe.scanFailures(out).identities, ran: ["src/a.test.ts", "src/b.test.ts"] });
    expect(await parse("sh: vitest: command not found\n", 1)).toMatchObject({ outcome: "partial", tail: "check unavailable: vitest not found" });
  }
});

test("a Turbo failure is rerun directly on the base and only matching failures are discounted", async () => {
  for (const same of [true, false]) {
    const { check, pkg, path } = turboProject();
    let calls = 0;
    const result = await check((argv, opts) => {
      if (++calls === 1) expect(argv.at(-1)).toContain("turbo run test");
      else {
        expect(opts.cwd).toBe(pkg);
        expect(argv).not.toContain(path);
        expect(argv.at(-1)).toMatch(/^vitest --maxWorkers=\d+ run index.ts /);
      }
      const name = calls === 1 || same ? "applies discount" : "rounds cents";
      return { status: 1, started: true, timedOut: false, out: (calls === 1 ? miss + "\n" : "") + " FAIL  index.ts > " + name + "\n Test Files  1 failed (1)\n" };
    });
    expect(result.outcome).toBe(same ? "pass" : "fail");
    expect(result.preexisting).toEqual(same ? ["apps/site/index.ts"] : undefined);
    expect(calls).toBe(2);
  }
});

test("Turbo runs again after failure and replays only a successful package task", async () => {
  const { box, check, path } = turboProject();
  const runner: CheckRunner = (argv, opts) => {
    expect(opts.cwd).toBe(box.work);
    expect(argv[argv.indexOf("--chdir") + 1]).toBe(box.work);
    expect(argv).toContain(path);
    return spawnCheck(argv.slice(argv.indexOf("/bin/sh")), opts, { PATH: "/usr/bin:/bin" });
  };
  const fail = join(box.work, "fail");
  write(fail);
  for (let i = 0; i < 2; i++) expect(await check(runner)).toMatchObject({ outcome: "fail", failing: ["apps/site/src/test.ts"], packages: [{ runner: "turbo" }] });
  rmSync(fail);
  expect(await check(runner)).toMatchObject({ outcome: "pass", tail: expect.stringContaining("PASS src/test.ts") });
  expect(await check(runner, 3)).toMatchObject({ outcome: "pass", tail: expect.stringContaining(hit + "\nsite:test: PASS src/test.ts") });
  expect(readFileSync(join(path, "runs"), "utf8")).toBe("ran\nran\nran\n");
});

test("Turbo falls back to the uncached pinned command on missing setup or changed pins", async () => {
  for (const change of ["test", "pretest", "posttest", "binary", "missing", "edited", "task"]) {
    const { box, pkg, bin, check, path } = turboProject(change === "task" ? '{"tasks":{"lint":{}}}' : undefined);
    const manifest = join(pkg, "package.json"), config = join(box.work, "turbo.json");
    if (change === "binary") rmSync(bin);
    else if (change === "missing") rmSync(config);
    else if (change === "edited") write(config, '{"tasks":{"test":{"cache":false}}}');
    else if (change !== "task") {
      const data = JSON.parse(readFileSync(manifest, "utf8"));
      data.scripts[change] = "exit 0";
      write(manifest, JSON.stringify(data));
    }
    expect(await check((argv, opts) => {
      expect(opts.cwd).toBe(pkg);
      expect(argv).not.toContain(path);
      expect(argv.at(-1)).toMatch(/^vitest --maxWorkers=\d+ run$/);
      return { status: 0, started: true, out: "", timedOut: false };
    })).toMatchObject({ outcome: "pass", packages: [{ runner: "direct" }] });
  }
});
