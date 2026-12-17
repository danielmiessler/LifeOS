import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { depsCommand, gcCommand, playwrightVersion, setupCommand, toolchainCommand } from "../lib/toolchain";
import { prepareVerification, prepareViteMounts, runExtras, sandboxPrefix, type Box } from "../jobs/claude-play";
import { planTests, verification, verifyCommand, verifyLayout } from "../lib/verify";

let root: string;
let home: string;
let bin: string;

beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), ".fleet-toolchain-test-"));
  home = join(root, "worker's home");
  bin = join(root, "box bin");
  mkdirSync(home);
  mkdirSync(bin);
});

afterEach(() => {
  Bun.spawnSync(["find", root, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text: string, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

function runDir(name = "agent's run") {
  const run = join(root, name);
  mkdirSync(join(run, "work"), { recursive: true });
  return run;
}

async function execute(command: string, extraEnv: Record<string, string> = {}) {
  const child = Bun.spawn(["/bin/sh", "-c", command], {
    cwd: root,
    env: {
      HOME: home,
      PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

async function succeed(command: string, extraEnv?: Record<string, string>) {
  const result = await execute(command, extraEnv);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.stdout;
}

function pin(run: string, node = "  v22.14.0 \n", npm = "npm@10.9.2") {
  write(join(run, "work/.nvmrc"), node);
  write(join(run, "work/package.json"), JSON.stringify({ packageManager: npm }));
}

async function releaseArchive() {
  const platform = process.platform === "darwin" ? "darwin" : "linux";
  const folder = "node-v22.14.0-" + platform + "-" + process.arch;
  const dist = join(root, "release");
  const archive = folder + ".tar.gz";
  write(join(dist, folder, "bin/node"), "#!/bin/sh\nprintf 'v22.14.0\\n'\n", 0o755);
  write(join(dist, folder, "bin/npm"), `#!/bin/sh
set -eu
test "$#" -eq 5
test "$1" = install
test "$2" = -g
test "$3" = --prefix
test "$5" = npm@10.9.2
test "$(node --version)" = v22.14.0
printf 'install\\n' >> "$HOME/npm-installs"
mkdir -p "$4/bin"
printf '#!/bin/sh\\nprintf "10.9.2\\\\n"\\n' > "$4/bin/npm"
chmod +x "$4/bin/npm"
`, 0o755);
  const tar = Bun.spawnSync(["tar", "-czf", join(dist, archive), "-C", dist, folder]);
  expect(tar.stderr.toString()).toBe("");
  expect(tar.exitCode).toBe(0);
  const bytes = await Bun.file(join(dist, archive)).bytes();
  const checksum = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  return { archive, bytes, checksum };
}

async function serveRelease(corruptChecksum = false) {
  const { archive, bytes, checksum } = await releaseArchive();
  const sums = "1".repeat(64) + "  another.tar.gz\n" +
    (corruptChecksum ? "0".repeat(64) : checksum) + "  " + archive + "\n";
  if (process.env.FLEET_TEST_OFFLINE) {
    // Exercise real curl and log the same requests without opening a listening socket.
    const release = join(root, "release"), version = join(release, "v22.14.0");
    write(join(version, "SHASUMS256.txt"), sums);
    renameSync(join(release, archive), join(version, archive));
    const baseUrl = pathToFileURL(release).href;
    write(join(bin, "curl"), `#!/bin/sh
set -eu
printf '%s\\n' "\${4#${baseUrl}}" >> "$HOME/requests"
exec "${Bun.which("curl")}" --proto =file "$@"
`, 0o755);
    return { archive, baseUrl, requests: () => readFileSync(join(home, "requests"), "utf8").trim().split("\n") };
  }
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/v22.14.0/" + archive) return new Response(bytes);
      if (path === "/v22.14.0/SHASUMS256.txt") {
        return new Response(sums);
      }
      return new Response(null, { status: 404 });
    },
  });
  return { server, requests: () => requests, archive, baseUrl: server.url.href };
}

test("setup succeeds when no script exists", async () => {
  await succeed(setupCommand(runDir()));
});

test("setup runs a non-executable script from the worktree with the toolchain on PATH", async () => {
  const run = runDir();
  write(join(run, "toolchain-path.sh"), 'export PATH="$HOME/run bin:$PATH"\n');
  write(join(home, "run bin/setup-probe"), "#!/bin/sh\nprintf 'active\\n'\n", 0o755);
  write(join(run, "work/.fleet/setup.sh"), 'pwd\nsetup-probe\n');
  expect(await succeed(setupCommand(run))).toBe(join(run, "work") + "\nactive\n");
});

test("setup propagates the script's nonzero exit code", async () => {
  const run = runDir();
  write(join(run, "work/.fleet/setup.sh"), "exit 37\n");
  expect((await execute(setupCommand(run))).code).toBe(37);
});

test("toolchain leaves PATH alone without .nvmrc", async () => {
  const run = runDir();
  await succeed(toolchainCommand(run));
  expect(existsSync(join(run, "toolchain-path.sh"))).toBe(false);
  expect(existsSync(join(home, "fleet-cache"))).toBe(false);
});

test.each([
  ["latest", "npm@10.9.2"],
  ["22.14.0; exit 0", "npm@10.9.2"],
  ["22.14.0", "npm@10.9"],
  ["22.14.0", "pnpm@10.9.2"],
  ["22.14.0", "npm@10.9.2\n"],
])("toolchain refuses invalid pins %j and %j with exit 2", async (node, npm) => {
  const run = runDir();
  pin(run, node, npm);
  const result = await execute(toolchainCommand(run));
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("expected a Node version");
  expect(existsSync(join(home, "fleet-cache"))).toBe(false);
});

test("toolchain verifies and installs the pins, then uses the warm cache without requests", async () => {
  const { server, requests, archive, baseUrl } = await serveRelease();
  try {
    const first = runDir();
    const second = runDir("another run");
    pin(first);
    pin(second);
    await succeed(toolchainCommand(first, { baseUrl }));
    await succeed(toolchainCommand(second, { baseUrl }));
    expect(requests()).toEqual(["/v22.14.0/" + archive, "/v22.14.0/SHASUMS256.txt"]);
    expect(readFileSync(join(home, "npm-installs"), "utf8")).toBe("install\n");
    const npm = join(home, "fleet-cache/npm/10.9.2/bin");
    const node = join(home, "fleet-cache/node/22.14.0/bin");
    write(join(second, "work/.fleet/setup.sh"), 'printf "%s\\n" "$PATH"\nnpm --version\nnode --version\n');
    const output = await succeed(setupCommand(second));
    expect(output.startsWith(npm + ":" + node + ":")).toBe(true);
    expect(output.endsWith("\n10.9.2\nv22.14.0\n")).toBe(true);
  } finally {
    await server?.stop(true);
  }
});

test("toolchain rejects a checksum mismatch before publishing anything", async () => {
  const { server, requests, archive, baseUrl } = await serveRelease(true);
  try {
    const run = runDir();
    pin(run);
    const result = await execute(toolchainCommand(run, { baseUrl }));
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Checksum mismatch for " + archive);
    expect(requests()).toEqual(["/v22.14.0/" + archive, "/v22.14.0/SHASUMS256.txt"]);
    expect(readdirSync(join(home, "fleet-cache/node"))).toEqual([]);
    expect(existsSync(join(home, "npm-installs"))).toBe(false);
    expect(existsSync(join(run, "toolchain-path.sh"))).toBe(false);
  } finally {
    await server?.stop(true);
  }
});

test("concurrent toolchain commands both use the published directories", async () => {
  const { server, baseUrl } = await serveRelease();
  try {
    const first = runDir();
    const second = runDir("concurrent run");
    pin(first);
    pin(second);
    await Promise.all([first, second].map((run) => succeed(toolchainCommand(run, { baseUrl }))));
    expect(readdirSync(join(home, "fleet-cache/node"))).toEqual(["22.14.0"]);
    expect(readdirSync(join(home, "fleet-cache/npm"))).toEqual(["10.9.2"]);
    expect(readFileSync(join(first, "toolchain-path.sh"), "utf8")).toBe(readFileSync(join(second, "toolchain-path.sh"), "utf8"));
  } finally {
    await server?.stop(true);
  }
});

function stubNpm() {
  write(join(bin, "node"), '#!/bin/sh\nprintf "%s\\n" "${NODE_VERSION:-v22.14.0}"\n', 0o755);
  write(join(bin, "npm"), `#!/bin/sh
set -eu
if [ "$1" = --version ]; then
  printf '%s\\n' "\${NPM_VERSION:-10.9.2}"
  exit 0
fi
test "$#" -eq 4
test "$1" = ci
test "$2" = --ignore-scripts
test "$3" = --no-audit
test "$4" = --no-fund
test -f package.json
test -f package-lock.json
test ! -e source.js
test ! -e "packages/space pack/source.js"
test ! -e packages/excluded/package.json
printf 'ci\\n' >> "$HOME/npm-ci-calls"
test "\${FAIL_CI:-0}" = 0
mkdir -p node_modules/x
printf 'root\\n' > node_modules/x/index.js
if [ -f "packages/space pack/package.json" ]; then
  mkdir -p "packages/space pack/node_modules/x"
  printf 'workspace\\n' > "packages/space pack/node_modules/x/index.js"
  ln -s "../packages/space pack" node_modules/workspace
fi
if [ -f "services/group/deep/package.json" ]; then
  mkdir -p "services/group/deep/node_modules/x"
  printf 'deep workspace\\n' > "services/group/deep/node_modules/x/index.js"
fi
`, 0o755);
}

function dependencyRun(name?: string, lockfile = "{}") {
  const run = runDir(name);
  write(join(run, "work/package.json"), JSON.stringify({
    workspaces: ["./packages/*/", "services/**", "!packages/excluded"],
  }));
  write(join(run, "work/package-lock.json"), lockfile);
  for (const directory of ["packages/space pack", "packages/excluded", "services/group/deep"]) {
    write(join(run, "work", directory, "package.json"), "{}");
    write(join(run, "work", directory, "source.js"), "const value = 1;\n");
  }
  write(join(run, "work/source.js"), "const value = 1;\n");
  return run;
}

test("only one exact Playwright lock pin may select a browser cache", () => {
  const lock = (packages: Record<string, string>) => JSON.stringify({
    packages: Object.fromEntries(Object.entries(packages).map(([name, version]) => [name, { version }])),
  });
  expect(playwrightVersion(lock({ "node_modules/@playwright/test": "1.53.4", "node_modules/playwright-core": "1.53.4" }))).toBe("1.53.4");
  expect(playwrightVersion(lock({ "apps/pond/node_modules/playwright": "1.48.2" }))).toBe("1.48.2");
  expect(playwrightVersion(JSON.stringify({ dependencies: { playwright: { version: "1.48.0" } } }))).toBe("1.48.0");
  expect(playwrightVersion(lock({ "node_modules/playwright": "1.51.0", "node_modules/playwright-core": "1.49.0" }))).toBeUndefined();
  for (const pin of ["latest", "^1.50.1", "1.50.1;exit", "1.50.1/path"]) {
    expect(playwrightVersion(lock({ "node_modules/playwright-core": pin }))).toBeUndefined();
  }
  expect(playwrightVersion(lock({ "node_modules/other": "1.52.4" }))).toBeUndefined();
});

test.skipIf(process.platform !== "linux")("runs can only read their cached Playwright version and never provision it", async () => {
  const run = runDir(), work = join(run, "work"), core = join(work, "node_modules/playwright-core/package.json");
  const cache = join(home, "fleet-cache/playwright"), path = join(cache, "1.51.2");
  write(core, JSON.stringify({ version: "1.51.2" }));
  write(join(cache, "1.51.3/firefox-342/firefox/firefox"), "#!/bin/sh\nexit 0\n", 0o755);
  expect(runExtras(home, run).browser).toBeUndefined();
  expect(existsSync(path)).toBe(false);
  write(join(path, "firefox-341/firefox/firefox"), "#!/bin/sh\nexit 0\n", 0o755);
  expect(runExtras(home, run).browser).toBeUndefined();
  write(join(path, ".ready-firefox"), "");
  const extras = runExtras(home, run);
  const registry = extras.browser!.env.PLAYWRIGHT_BROWSERS_PATH;
  expect(registry.startsWith(run + "/")).toBe(true);
  expect(extras.browser?.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD).toBe("1");
  const firefox = join(path, "firefox-341");
  expect(readlinkSync(join(registry, "firefox-341"))).toBe(firefox);
  const args = sandboxPrefix({ realHome: home, os: "linux", run, work, audit: false, ...extras });
  expect(args.slice(args.indexOf(firefox) - 1, args.indexOf(firefox) + 2)).toEqual(["--ro-bind", firefox, firefox]);
  expect(args).not.toContain(path);
  expect(args).not.toContain(cache);
  for (const command of [toolchainCommand(run), setupCommand(run), depsCommand(run), args.join(" ")]) {
    expect(command).not.toMatch(/apt[_-]get|playwright(@[\d.]+)? install|bunx/);
  }
  renameSync(path, join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), path);
  expect(runExtras(home, run).browser).toBeUndefined();
});

test("deps are a no-op without a lockfile", async () => {
  const run = runDir();
  await succeed(depsCommand(run));
  expect(existsSync(join(run, "work/node_modules"))).toBe(false);
  expect(existsSync(join(home, "fleet-cache"))).toBe(false);
});

test("deps builds one read-only master and reuses it for root and workspace installs", async () => {
  stubNpm();
  const first = dependencyRun();
  const second = dependencyRun("second run");
  await succeed(depsCommand(first));
  const cache = join(home, "fleet-cache/deps");
  const [key] = readdirSync(cache);
  const master = join(cache, key);
  const lastUsed = join(master, "last-used");
  utimesSync(lastUsed, 1000, 1000);
  await succeed(depsCommand(second));
  expect(readdirSync(cache)).toEqual([key]);
  expect(readFileSync(join(home, "npm-ci-calls"), "utf8")).toBe("ci\n");
  expect(statSync(lastUsed).mtimeMs).toBeGreaterThan(1_000_000);
  for (const [path, contents] of [
    ["node_modules/x/index.js", "root\n"],
    ["packages/space pack/node_modules/x/index.js", "workspace\n"],
    ["services/group/deep/node_modules/x/index.js", "deep workspace\n"],
  ]) {
    const cached = statSync(join(master, path));
    expect(cached.mode & 0o222).toBe(0);
    expect(statSync(dirname(join(master, path))).mode & 0o222).toBe(0);
    for (const run of [first, second]) {
      const local = join(run, "work", path);
      expect(readFileSync(local, "utf8")).toBe(contents);
      if (process.platform === "linux") {
        expect(statSync(local).ino).toBe(cached.ino);
        expect(statSync(local).dev).toBe(cached.dev);
      }
    }
  }
  expect(readFileSync(join(second, "work/node_modules/workspace/package.json"), "utf8")).toBe("{}");
});

test("only planned Vitest roots get private scratch over read-only workspace dependencies", async () => {
  stubNpm();
  const run = dependencyRun("verify"), work = join(run, "work");
  const pkg = "services/group/deep", config = "services/group";
  write(join(work, config, "vitest.config.ts"), "export default {}");
  await succeed(depsCommand(run));
  const box = { os: "linux" as const, audit: true, run, work, realHome: home, ...runExtras(home, run) };
  const verify = { ...box };
  prepareVerification(verify, { packageDir: pkg, dirs: [config, pkg] });
  expect(sandboxPrefix(box)).not.toContain(join(work, config, "node_modules/.vite-temp"));
  prepareViteMounts(verify);
  const args = sandboxPrefix(verify);
  const writable = args.flatMap((a, i) => a === "--bind" ? [args[i + 2]] : []);
  const expected = [join(run, "home"), join(run, "tmp")];
  for (const dir of [config, pkg]) {
    const modules = join(work, dir, "node_modules");
    const mount = args.indexOf(modules);
    expect(args.slice(mount - 1, mount + 2)).toEqual(["--ro-bind", modules, modules]);
    for (const name of [".vite-temp", ".vite"]) {
      const src = join(run, "vite", dir, "node_modules", name), dest = join(modules, name);
      expect(statSync(dest).isDirectory()).toBe(true);
      expect(readdirSync(src)).toEqual([]);
      expect(args.indexOf(dest)).toBeGreaterThan(mount);
      expect(args[args.indexOf(dest) - 1]).toBe(src);
      expected.push(dest);
    }
  }
  expect(writable).toEqual(expected);
  const cache = join(home, "fleet-cache/deps"), file = join(pkg, "node_modules/x/index.js");
  const master = statSync(join(cache, readdirSync(cache)[0]!, file));
  expect(master.mode & 0o222).toBe(0);
  if (process.platform === "linux") expect(statSync(join(work, file)).ino).toBe(master.ino);
  for (const dir of ["../work", "/tmp", "a/node_modules/b", ".git"]) {
    expect(() => sandboxPrefix({ ...box, verifyVite: [dir] })).toThrow();
  }
});

test("the hoisted Vitest 5 wrapper feeds the JSON digest and preserves failures", () => {
  const run = runDir("verify"), work = join(run, "work"), modules = join(work, "node_modules");
  const pkg = "apps/app-b/server", config = "apps/app-b", file = pkg + "/timing.test.ts";
  const bin = join(modules, ".bin"), tmp = join(run, "tmp");
  for (const dir of [bin, tmp, join(work, pkg)]) mkdirSync(dir, { recursive: true });
  write(join(modules, "vitest/package.json"), JSON.stringify({ name: "vitest", version: "5.1.2" }));
  write(join(modules, "vitest/vitest.mjs"), `#!/bin/sh
set -eu
test "$1 $2 $3" = "run --reporter=json ./server/timing.test.ts"
test "$4 $5" = "--configLoader=runner --no-cache"
case "$6" in --fsModuleCachePath="$TMPDIR"/vitest.*/modules) ;; *) exit 8 ;; esac
case "$7" in --outputFile="$TMPDIR"/vitest.*/report.json) ;; *) exit 9 ;; esac
printf '{"success":true,"numTotalTests":1,"numPassedTests":1,"numFailedTests":0,"numPendingTests":0,"numTodoTests":0,"testResults":[{"name":"%s/server/timing.test.ts","status":"passed","assertionResults":[{"status":"passed"}]}]}' "$PWD" > "\${7#--outputFile=}"
echo "JSON report written to \${7#--outputFile=}"
exit "$RESULT"
`, 0o555);
  symlinkSync("../vitest/vitest.mjs", join(bin, "vitest"));
  symlinkSync("../vite/bin/vite.js", join(bin, "vite"));
  const box: Box = { os: "linux", audit: true, run, work, realHome: home, ...runExtras(home, run) };
  prepareVerification(box, { packageDir: pkg, dirs: [config] });
  prepareViteMounts(box);
  const args = sandboxPrefix(box), mount = args.indexOf(bin);
  expect(mount).toBeGreaterThan(args.indexOf(modules));
  expect(args[mount - 2]).toBe("--ro-bind");
  expect(args.flatMap((a, i) => a === "--bind" ? [args[i + 2]] : [])).toEqual([join(run, "home"), tmp]);
  expect(readlinkSync(join(bin, "vitest"))).toBe("../vitest/vitest.mjs");
  // Simulate the read-only overlay in this disposable checkout without requiring user namespaces.
  renameSync(bin, join(run, "original-bin"));
  renameSync(args[mount - 1]!, bin);
  expect(readlinkSync(join(bin, "vite"))).toBe("../vite/bin/vite.js");
  for (const dir of [bin, modules, join(work, config), work]) chmodSync(dir, 0o555);
  const command = verifyCommand(file, { sha: "a".repeat(40), targets: { [file]: { dir: config, packageDir: pkg, runner: "vitest" } } });
  for (const status of [0, 7]) {
    const result = Bun.spawnSync(["bash", "-c", command], { cwd: work, env: { PATH: process.env.PATH, TMPDIR: tmp, RESULT: String(status) } });
    expect(result.exitCode).toBe(status);
    expect(JSON.parse(result.stdout.toString())).toEqual({ file, success: true, total: 1, passed: 1, failed: 0, skipped: 0, todo: 0 });
  }
  expect(readdirSync(tmp)).toHaveLength(2);
});

// Opt in with a local Fleet master and the pinned node on PATH. Never fetch a runner.
const appB = process.env.FLEET_TEST_VITEST_DEPS;
test.skipIf(!appB)("cached Vitest runs the exact command with a read-only ESM config", async () => {
  const run = runDir("verify"), work = join(run, "work"), modules = join(work, "node_modules");
  const pkg = "apps/app-b/server", config = "apps/app-b", file = pkg + "/timing.test.ts";
  const installed = join(appB!, "node_modules/vitest"), cli = join(modules, "vitest");
  const version = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version;
  const app = JSON.parse(readFileSync(join(appB!, config, "package.json"), "utf8"));
  expect(Bun.semver.satisfies(version, app.devDependencies.vitest)).toBe(true);
  const files = new Map([
    [config + "/package.json", JSON.stringify({ type: "module" })],
    [pkg + "/package.json", JSON.stringify({ type: "module", devDependencies: { vitest: version } })],
    [config + "/vitest.config.ts", 'export default { test: { globals: true, env: { CONFIG_LOADED: "yes" } } }'],
    [file, 'test("config loaded", () => expect(process.env.CONFIG_LOADED).toBe("yes"))'],
  ]);
  for (const [path, source] of files) write(join(work, path), source, 0o444);
  const plan = await planTests("a".repeat(40), [file], new Set(files.keys()), async path => files.get(path)!);
  const command = verifyCommand(file, plan), tmp = join(run, "tmp"), bin = join(modules, ".bin");
  for (const d of [tmp, cli, bin]) mkdirSync(d, { recursive: true });
  for (const name of ["vitest.mjs", "package.json"]) copyFileSync(join(installed, name), join(cli, name));
  symlinkSync(join(installed, "dist"), join(cli, "dist"));
  symlinkSync("../vitest/vitest.mjs", join(bin, "vitest"));
  const box: Box = { os: "linux", audit: true, run, work, realHome: home, ...runExtras(home, run) };
  const layout = verifyLayout(plan);
  if (layout.reason !== undefined) throw new Error(layout.reason);
  prepareVerification(box, { packageDir: layout.packageDir, dirs: layout.viteDirs });
  prepareViteMounts(box);
  const args = sandboxPrefix(box);
  renameSync(bin, join(run, "original-bin"));
  renameSync(args[args.indexOf(bin) - 1]!, bin);
  for (const d of [bin, cli, modules, join(work, pkg), join(work, config), join(work, "apps"), work]) chmodSync(d, 0o555);
  const stdout = join(run, "out"), stderr = join(run, "err");
  const result = Bun.spawnSync(["bash", "-c", command], { cwd: work, timeout: 15000,
    env: { HOME: home, TMPDIR: tmp, PATH: process.env.PATH, CI: "true" }, stdout: Bun.file(stdout), stderr: Bun.file(stderr) });
  expect(result.exitCode, readFileSync(stderr, "utf8").slice(0, 500)).toBe(0);
  const events = join(run, "events.jsonl");
  function proof(input: string) {
    const call = { type: "tool_use", name: "Bash", id: "run", input: { command: input } };
    const reply = { type: "tool_result", tool_use_id: "run", exit_code: result.exitCode, content: readFileSync(stdout, "utf8") };
    write(events, [call, reply].map((block, i) => JSON.stringify({ type: i ? "user" : "assistant", message: { content: [block] } })).join("\n"));
    return verification(events, [file], plan, { verdict: "success" }).status;
  }
  expect(proof(command)).toBe("pass");
  expect(proof(command + " || true")).toBe("fail");
  const scratch = join(tmp, readdirSync(tmp).find(name => name.startsWith("vitest."))!);
  expect(JSON.parse(readFileSync(join(scratch, "report.json"), "utf8")).numPassedTests).toBe(1);
  expect(readdirSync(join(scratch, "modules")).length).toBeGreaterThan(0);
}, 20000);

test("deps uses the active node and npm versions and the lockfile in its key", async () => {
  stubNpm();
  const run = dependencyRun();
  await succeed(depsCommand(run));
  await succeed(depsCommand(run), { NODE_VERSION: "v22.14.1" });
  await succeed(depsCommand(run), { NPM_VERSION: "10.9.3" });
  write(join(run, "work/package-lock.json"), '{"lockfileVersion":3}');
  await succeed(depsCommand(run));
  expect(readdirSync(join(home, "fleet-cache/deps"))).toHaveLength(4);
  expect(readFileSync(join(home, "npm-ci-calls"), "utf8")).toBe("ci\n".repeat(4));
});

test("concurrent deps commands build once for the same key", async () => {
  stubNpm();
  const runs = [dependencyRun(), dependencyRun("concurrent run")];
  await Promise.all(runs.map((run) => succeed(depsCommand(run))));
  expect(readFileSync(join(home, "npm-ci-calls"), "utf8")).toBe("ci\n");
  for (const run of runs) {
    expect(readFileSync(join(run, "work/node_modules/x/index.js"), "utf8")).toBe("root\n");
  }
});

test("failed npm ci does not publish a master and can be retried", async () => {
  stubNpm();
  const run = dependencyRun();
  const result = await execute(depsCommand(run), { FAIL_CI: "1" });
  expect(result.code).toBe(1);
  expect(readdirSync(join(home, "fleet-cache/deps"))).toEqual([]);
  await succeed(depsCommand(run));
  expect(readdirSync(join(home, "fleet-cache/deps"))).toHaveLength(1);
});

test("GC evicts the oldest masters first and evicts recent ones too before it leaves the cache over its ceiling", async () => {
  const cache = join(home, "fleet-cache/deps");
  const now = Date.now() / 1000;
  const masters = [5, 2, 0.5].map((hoursAgo, index) => {
    const master = join(cache, String(index).repeat(64));
    const module = join(master, "node_modules/x/index.js");
    write(module, "x".repeat(128 * 1024), 0o444);
    chmodSync(dirname(module), 0o555);
    chmodSync(join(master, "node_modules"), 0o555);
    const lastUsed = join(master, "last-used");
    write(lastUsed, "");
    const time = now - hoursAgo * 3600;
    utimesSync(lastUsed, time, time);
    return master;
  });
  const [oldest, older, fresh] = masters;
  const allocation = (path: string) => Number.parseInt(
    Bun.spawnSync(["du", "-sk", path]).stdout.toString(), 10,
  ) * 1024;
  const limit = allocation(cache) - allocation(oldest) / 2;
  await succeed(gcCommand(limit));
  expect(existsSync(oldest)).toBe(false);
  expect(existsSync(older)).toBe(true);
  expect(existsSync(fresh)).toBe(true);
  expect(allocation(cache)).toBeLessThanOrEqual(limit);
  await succeed(gcCommand(allocation(fresh) + 4096));
  expect(existsSync(older)).toBe(false);
  expect(existsSync(fresh)).toBe(true);
  await succeed(gcCommand(0));
  expect(existsSync(fresh)).toBe(false);
});

test("GC takes stale staging before a recent master, and a dead owner's lock never blocks it", async () => {
  const deps = join(home, "fleet-cache/deps"), locks = join(home, "fleet-cache/deps-locks");
  const fresh = join(deps, "f".repeat(64));
  write(join(fresh, "node_modules/x/index.js"), "x".repeat(64 * 1024), 0o444);
  write(join(fresh, "last-used"), "");
  const stale = join(deps, ".install-old");
  write(join(stale, "blob"), "y".repeat(256 * 1024));
  const old = Date.now() / 1000 - 3 * 3600;
  utimesSync(stale, old, old);
  const kb = (p: string) => Number.parseInt(Bun.spawnSync(["du", "-sk", p]).stdout.toString(), 10) * 1024;
  await succeed(gcCommand(kb(deps) - kb(stale) + 4096));
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(fresh)).toBe(true);

  // A lock file left behind by a finished or killed holder blocks nothing.
  write(join(locks, "f".repeat(64) + ".lock"), "");
  await succeed(gcCommand(0));
  expect(existsSync(fresh)).toBe(false);
});

test("a master whose kernel lock is held by a live process is never evicted", async () => {
  const deps = join(home, "fleet-cache/deps"), locks = join(home, "fleet-cache/deps-locks");
  const master = join(deps, "e".repeat(64));
  write(join(master, "node_modules/x/index.js"), "x".repeat(64 * 1024), 0o444);
  write(join(master, "last-used"), "");
  mkdirSync(locks, { recursive: true });
  const holder = Bun.spawn(["bun", "-e", `const { dlopen, FFIType } = require("bun:ffi"); const fs = require("node:fs");
    const fl = dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock;
    const fd = fs.openSync(process.argv[1], "a"); if (fl(fd, 6) !== 0) process.exit(3); console.log("held"); await Bun.sleep(10000);`, join(locks, "e".repeat(64) + ".lock")], { stdout: "pipe" });
  const reader = holder.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
  const gc = Bun.spawn(["/bin/sh", "-c", gcCommand(0)], { env: { ...process.env, HOME: home }, stderr: "pipe" });
  expect(await gc.exited).not.toBe(0);
  expect(existsSync(master)).toBe(true);
  holder.kill(); await holder.exited;
  await succeed(gcCommand(0));
  expect(existsSync(master)).toBe(false);
});

test("version GC expires old Node and npm and enforces a shared byte ceiling without breaking active pins", async () => {
  const cache = join(home, "fleet-cache");
  const version = (tool: string, v: string, days: number) => {
    const dir = join(cache, tool, v);
    write(join(dir, "bin", tool), "x".repeat(128 * 1024));
    const t = Date.now() / 1000 - days * 86400;
    utimesSync(dir, t, t);
    return dir;
  };
  const orphan = version("node", ".install-abandoned", 2);
  const stale = version("node", "18.0.0", 31), pinned = version("npm", "10.9.2", 40);
  const older = version("npm", "11.0.0", 5), newer = version("node", "22.0.0", 2);
  write(join(home, "fleet/worker/r/toolchain-path.sh"), `export PATH='${pinned}/bin':"$PATH"\n`);
  await succeed(gcCommand(1024 ** 3));
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(older)).toBe(true);
  await succeed(gcCommand(1024 ** 3, 320 * 1024));
  expect(existsSync(older)).toBe(false);
  expect(existsSync(newer)).toBe(true);
  expect((await execute(gcCommand(1024 ** 3, 0))).code).not.toBe(0);
  expect(existsSync(newer)).toBe(false);
  expect(existsSync(pinned)).toBe(true);
});
