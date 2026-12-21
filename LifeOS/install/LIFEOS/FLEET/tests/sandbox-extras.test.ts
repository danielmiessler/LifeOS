import { CFT_VERSION } from "../lib/browser";
import { afterAll, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkPrefix, prepareViteMounts, runExtras, sandboxPrefix } from "../jobs/claude-play";

const home = realpathSync(mkdtempSync(join(tmpdir(), "fleet-extras-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("a worktree run gets its toolchain and git metadata; nothing outside fleet-cache or fleet-repos", () => {
  const run = join(home, "fleet", "worker", "r1");
  const node = join(home, "fleet-cache", "node", "26.13.1", "bin"), npm = join(home, "fleet-cache", "npm", "11.21.2", "bin");
  const bare = join(home, "fleet-repos", "0123456789abcdef.git"), wt = join(bare, "worktrees", "work");
  for (const d of [node, npm, wt, join(run, "work")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(wt, "commondir"), "../..\n");
  writeFileSync(join(run, "work", ".git"), `gitdir: ${wt}\n`);
  writeFileSync(join(run, "toolchain-path.sh"), `export PATH='${npm}:${node}:/etc':"$PATH"\n`);
  const rootNm = join(run, "work", "node_modules"), pkgNm = join(run, "work", "packages", "a", "node_modules"), deepNm = join(run, "work", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "node_modules");
  for (const d of [join(rootNm, "x", "node_modules"), pkgNm, deepNm]) mkdirSync(d, { recursive: true });
  const x = runExtras(home, run);
  expect(x.path).toEqual([npm, node]);
  expect(x.ro.sort()).toEqual([bare, join(home, "fleet-cache", "node", "26.13.1"), join(home, "fleet-cache", "npm", "11.21.2"), rootNm, pkgNm, deepNm].sort());
  expect(x.rw).toEqual([]);
  writeFileSync(join(run, "work", ".git"), "gitdir: /etc\n");
  expect(runExtras(home, run).ro).not.toContain("/etc");
});

const linux = { os: "linux", realHome: "/box", run: "/run", work: "/run/work", audit: false } as const;

for (const [pkg, installed] of [["apps/app-c", true], ["apps/app-d", false]] as const) {
  test(`${pkg} gets only its writable tool-cache directories ${installed ? "over its dependencies" : "without installed dependencies"}`, () => {
    const dir = join(linux.work, pkg), modules = join(dir, "node_modules");
    const scratch = join(linux.run, "vite", pkg, "node_modules");
    const box = { ...linux, ro: installed ? [modules] : [], packages: [dir] };
    const prefix = sandboxPrefix(box, true);
    const expected = [
      "--bind", linux.work, linux.work,
      "--ro-bind", modules, modules,
      ...[".vite-temp", ".vite", ".vitest", ".vitest-cache", ".tmp", ".cache"].flatMap((name) => ["--bind", join(scratch, name), join(modules, name)]),
    ];
    for (const args of [prefix, checkPrefix(prefix, dir)]) {
      expect(args.slice(args.indexOf(linux.work) - 1, args.indexOf("--unshare-pid"))).toEqual(expected);
    }
    const audit = sandboxPrefix({ ...box, audit: true });
    expect(audit.filter((arg) => /\/node_modules\/\./.test(arg))).toEqual([]);
    expect(audit.includes(modules)).toBe(installed);
  });
}

test("prepares fresh caches for root and nested packages, leaving linked cache files behind the read-only mount", () => {
  const run = mkdtempSync(join(home, "build-")), work = join(run, "work");
  const nested = join(work, "apps", "space pack"), modules = join(work, "node_modules");
  for (const dir of [work, nested, join(modules, "dep"), join(work, ".git")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
  }
  symlinkSync(nested, join(work, "alias"));
  const master = join(home, "shared.js"), linked = join(modules, ".vite", "shared.js");
  writeFileSync(master, "export default 1", { mode: 0o444 });
  mkdirSync(join(modules, ".vite"));
  linkSync(master, linked);

  const box = { ...linux, run, work, ...runExtras(home, run) };
  expect(box.packages.sort()).toEqual([work, nested]);
  expect(box.ro).toEqual([modules]);
  prepareViteMounts({ ...box, audit: true });
  prepareViteMounts({ ...box, os: "macos" });
  expect(existsSync(join(run, "vite"))).toBe(false);
  expect(existsSync(join(nested, "node_modules"))).toBe(false);

  prepareViteMounts(box);
  for (const pkg of ["", "apps/space pack"]) {
    for (const name of [".vite-temp", ".vite"]) {
      expect(statSync(join(work, pkg, "node_modules", name)).isDirectory()).toBe(true);
      expect(readdirSync(join(run, "vite", pkg, "node_modules", name))).toEqual([]);
    }
  }
  expect(statSync(linked).ino).toBe(statSync(master).ino);
  expect(statSync(master).mode & 0o222).toBe(0);
});

test("Vite sources and targets stay inside the run even if a package directory is replaced by a link", () => {
  expect(() => sandboxPrefix({ ...linux, packages: [join(linux.work, "..", "work-other")] }, true)).toThrow("outside the worktree");
  const run = mkdtempSync(join(home, "moved-")), work = join(run, "work"), pkg = join(work, "app");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), "{}");
  const box = { ...linux, run, work, ...runExtras(home, run) };
  const outside = mkdtempSync(join(home, "outside-"));
  rmSync(pkg, { recursive: true });
  symlinkSync(outside, pkg);
  expect(() => prepareViteMounts(box)).toThrow("unlinked Vite package");
  expect(readdirSync(outside)).toEqual([]);
});

test("a link at node_modules or a Vite mount point stops preparation before following it", () => {
  for (const name of ["node_modules", "node_modules/.vite-temp", "node_modules/.vite"]) {
    const run = mkdtempSync(join(home, "link-")), work = join(run, "work");
    const outside = mkdtempSync(join(home, "outside-"));
    mkdirSync(work);
    writeFileSync(join(work, "package.json"), "{}");
    if (name !== "node_modules") mkdirSync(join(work, "node_modules"));
    symlinkSync(outside, join(work, name));
    expect(() => prepareViteMounts({ ...linux, run, work, ...runExtras(home, run) })).toThrow("Expected a directory");
    expect(readdirSync(outside)).toEqual([]);
  }
});

test.skipIf(process.platform !== "linux")("cached Chrome is read-only and resolves Playwright's installed headless revision offline", () => {
  const realHome = mkdtempSync(join(home, "chrome-")), run = join(realHome, "fleet/worker/build");
  const work = join(run, "work"), core = join(work, "node_modules/playwright-core");
  const chrome = join(realHome, ".local/share/fleet/test-browser", CFT_VERSION, process.arch === "arm64" ? "chrome-linux-arm64" : "chrome-linux64");
  mkdirSync(chrome, { recursive: true });
  writeFileSync(join(chrome, "chrome"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium-headless-shell", revision: "1234" }] }));
  const box = { ...linux, realHome, run, work, ...runExtras(realHome, run) };
  const prefix = sandboxPrefix(box);
  for (const args of [prefix, checkPrefix(prefix, work)]) {
    const at = args.indexOf(chrome);
    expect(args.slice(at - 1, at + 2)).toEqual(["--ro-bind", chrome, chrome]);
    const env = (k: string) => {
      const i = args.indexOf(k);
      expect(args[i - 1]).toBe("--setenv");
      return args[i + 1];
    };
    expect(env("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD")).toBe("1");
    expect(env("PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH")).toBe(join(chrome, "chrome"));
    const path = env("PLAYWRIGHT_BROWSERS_PATH")!;
    expect(path.startsWith(run + "/")).toBe(true);
    expect(realpathSync(join(path, "chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell"))).toBe(join(chrome, "chrome"));
  }
});

const namespaces = process.platform === "linux" && Bun.which("bwrap") &&
  Bun.spawnSync(["bwrap", "--ro-bind", "/", "/", "--unshare-net", "/bin/true"]).exitCode === 0;

function browserRun() {
  const realHome = mkdtempSync(join(home, "mixed-")), run = join(realHome, "fleet/worker/test");
  const work = join(run, "work"), core = join(work, "node_modules/playwright-core");
  const cache = join(realHome, "fleet-cache/playwright/1.55.4");
  const chrome = join(realHome, ".local/share/fleet/test-browser", CFT_VERSION, process.arch === "arm64" ? "chrome-linux-arm64" : "chrome-linux64");
  for (const dir of [core, chrome, join(run, "home"), join(run, "tmp")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(core, "package.json"), JSON.stringify({ version: "1.55.4" }));
  const browsers = ["chromium", "chromium-headless-shell", "firefox", "webkit", "ffmpeg"].map(name => ({ name, revision: "123" }));
  writeFileSync(join(core, "browsers.json"), JSON.stringify({ browsers }));
  const binaries = ["chromium-123/chrome-linux/chrome", "chromium_headless_shell-123/chrome-linux/headless_shell",
    "firefox-123/firefox/firefox", "webkit-123/pw_run.sh", "ffmpeg-123/ffmpeg-linux"];
  for (const path of [join(chrome, "chrome"), ...binaries.map(p => join(cache, p))]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  writeFileSync(join(cache, ".ready-firefox"), "");
  return { realHome, run, work, cache, chrome, binaries };
}

test.skipIf(process.platform !== "linux")("receipts select each browser independently and preserve the Chrome fallback", () => {
  const { realHome, run, cache, chrome, binaries } = browserRun();
  symlinkSync(".ready-firefox", join(cache, ".ready-webkit"));
  mkdirSync(join(cache, ".ready-chromium"));
  const first = runExtras(realHome, run).browser!.env;
  expect(first.CHROME_BIN).toBe(join(chrome, "chrome"));
  for (const bin of binaries.slice(0, 2)) expect(realpathSync(join(first.PLAYWRIGHT_BROWSERS_PATH, bin))).toBe(first.CHROME_BIN);
  expect(realpathSync(join(first.PLAYWRIGHT_BROWSERS_PATH, binaries[2]!))).toBe(join(cache, binaries[2]!));
  expect(existsSync(join(first.PLAYWRIGHT_BROWSERS_PATH, "webkit-123"))).toBe(false);

  rmSync(join(cache, ".ready-chromium"), { recursive: true });
  rmSync(join(cache, ".ready-firefox"));
  rmSync(join(cache, ".ready-webkit"));
  for (const browser of ["chromium", "webkit"]) writeFileSync(join(cache, ".ready-" + browser), "");
  const next = runExtras(realHome, run).browser!.env;
  expect(next.CHROME_BIN).toBeUndefined();
  expect(existsSync(join(next.PLAYWRIGHT_BROWSERS_PATH, "firefox-123"))).toBe(false);
  for (const bin of binaries.filter(p => !p.startsWith("firefox"))) {
    expect(realpathSync(join(next.PLAYWRIGHT_BROWSERS_PATH, bin))).toBe(join(cache, bin));
  }
});

// In a nested runner without user namespaces, enforce the writable binds with
// Landlock instead. The actual bwrap prefix runs unchanged on capable boxes.
const landlock = ["setpriv", "--no-new-privs", "--landlock-access", "fs:write-file,make-reg"];
const canRestrict = process.platform === "linux" && Bun.which("setpriv") &&
  Bun.spawnSync([...landlock, "/bin/true"]).exitCode === 0;

test.skipIf(!namespaces && !canRestrict)(`agent and check writes to cached browsers fail under ${namespaces ? "bwrap" : "Landlock"}`, () => {
  const { realHome, run, work, cache, chrome } = browserRun();
  const extras = runExtras(realHome, run);
  const prefix = sandboxPrefix({ ...linux, realHome, run, work, ...extras });
  const firefox = join(cache, "firefox-123");
  for (const args of [prefix, checkPrefix(prefix, work)]) {
    const writable = args.flatMap((arg, i) => arg === "--bind" ? [args[i + 1]!] : []);
    const sandbox = namespaces ? args : [...landlock, ...writable.flatMap(path =>
      ["--landlock-rule", "path-beneath:write-file,make-reg:" + path])];
    const probe = `set -eu
      echo ok > writable
      test ! -e "$PLAYWRIGHT_BROWSERS_PATH/webkit-123"
      for bin in "$PLAYWRIGHT_BROWSERS_PATH/firefox-123/firefox/firefox" "$1/firefox/firefox" "$CHROME_BIN"; do
        "$bin"
        if (echo changed >> "$bin"); then exit 41; fi
      done
      if (echo new > "$1/new"); then exit 42; fi
      if (echo new > "$PLAYWRIGHT_BROWSERS_PATH/new"); then exit 43; fi`;
    const result = Bun.spawnSync([...sandbox, "/bin/sh", "-c", probe, "probe", firefox], {
      cwd: work, env: namespaces ? { PATH: "/usr/bin:/bin" } : { ...extras.browser!.env, PATH: "/usr/bin:/bin" }, timeout: 5000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    for (const dir of [firefox, chrome]) {
      const at = args.indexOf(dir);
      expect(args.slice(at - 1, at + 2)).toEqual(["--ro-bind", dir, dir]);
      expect(writable).not.toContain(dir);
    }
    expect(args).not.toContain(cache);
  }
});

test("a hard-linked dependency stays behind a read-only bind after the writable worktree", () => {
  const run = mkdtempSync(join(home, "deps-")), work = join(run, "work"), modules = join(work, "node_modules");
  const master = join(home, "master.js"), linked = join(modules, "dep.js");
  mkdirSync(modules, { recursive: true });
  writeFileSync(master, "module.exports = 1", { mode: 0o444 });
  linkSync(master, linked);
  expect(statSync(linked).ino).toBe(statSync(master).ino);
  for (const name of ["home", "tmp"]) mkdirSync(join(run, name));
  const prefix = sandboxPrefix({ ...linux, realHome: home, run, work, ...runExtras(home, run) });
  for (const args of [prefix, checkPrefix(prefix, work)]) {
    const mount = args.indexOf(modules);
    expect(mount).toBeGreaterThan(args.indexOf(work));
    expect(args.slice(mount - 1, mount + 2)).toEqual(["--ro-bind", modules, modules]);
    expect(args.slice(mount + 2)).not.toContain(modules);
    if (namespaces) {
      const result = Bun.spawnSync([...args, "/bin/sh", "-c",
        'touch writable && test -r "$1" && ! chmod u+w "$1" && ! touch "$1"', "sh", linked]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(statSync(master).mode & 0o222).toBe(0);
    }
  }
});

test("a check's tool caches under node_modules are writable per run; every other path there stays read-only", () => {
  const run = mkdtempSync(join(home, "caches-")), work = join(run, "work"), appA = join(work, "apps", "app-a"), modules = join(appA, "node_modules");
  const master = join(home, "typescript.js"), linked = join(modules, "typescript.js");
  mkdirSync(join(modules, ".tmp"), { recursive: true });
  writeFileSync(join(appA, "package.json"), "{}");
  writeFileSync(master, "module.exports = 1", { mode: 0o444 });
  linkSync(master, linked);
  linkSync(master, join(modules, ".tmp", "tsconfig.test.tsbuildinfo"));
  for (const name of ["home", "tmp"]) mkdirSync(join(run, name));
  const box = { ...linux, realHome: home, run, work, ...runExtras(home, run) };
  prepareViteMounts(box);
  const prefix = sandboxPrefix(box, true);
  for (const args of [prefix, checkPrefix(prefix, appA)]) {
    const ro = args.indexOf(modules);
    expect(args.slice(ro - 1, ro + 2)).toEqual(["--ro-bind", modules, modules]);
    for (const name of [".tmp", ".cache", ".vite", ".vitest", ".vitest-cache"]) {
      const target = join(modules, name), at = args.indexOf(target);
      const source = args[at - 1]!;
      expect([args[at - 2], at > ro]).toEqual(["--bind", true]);
      expect(source.startsWith(join(run, "vite") + "/")).toBe(true);
      expect(readdirSync(source)).toEqual([]);
    }
    expect(args.filter((a) => a.startsWith(modules)).filter((a) => !/\/node_modules(\/\.(vite-temp|vite|vitest|vitest-cache|tmp|cache))?$/.test(a))).toEqual([]);
  }
  // Both prefixes share one run's caches, so every empty-cache check runs before either sandbox writes.
  for (const args of [prefix, checkPrefix(prefix, appA)]) {
    if (namespaces) {
      const result = Bun.spawnSync([...args, "/bin/sh", "-c",
        'echo built > "$1/.tmp/tsconfig.test.tsbuildinfo" && touch "$1/.cache/c" "$1/.vite/v" "$1/.vitest/t" "$1/.vitest-cache/m" && ! touch "$1/typescript.js" && ! touch "$1/new.js"', "sh", modules]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(statSync(master).mode & 0o222).toBe(0);
    }
  }
});

test("checks require an isolated network even if the agent profile requests a shared one", () => {
  const run = mkdtempSync(join(home, "network-")), work = join(run, "work");
  for (const dir of [work, join(run, "home"), join(run, "tmp")]) mkdirSync(dir);
  const prefix = sandboxPrefix({ ...linux, run, work, realHome: home });
  expect(prefix).not.toContain("--unshare-net");
  const check = checkPrefix(prefix, work);
  expect(check).toContain("--unshare-net");
  expect(check).not.toContain("--share-net");
  if (namespaces) {
    const ns = (args: string[]) => {
      const result = Bun.spawnSync([...args, "/usr/bin/readlink", "/proc/self/ns/net"]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString();
    };
    expect(ns(check)).not.toBe(ns(prefix));
  }
  expect(() => checkPrefix(["bwrap", "--share-net", "--chdir", linux.work], linux.work)).toThrow(/network/);
});

test.skipIf(process.platform !== "linux")("Codex requests read access to cached browsers and disables network for probe and agent", () => {
  const { realHome, run } = browserRun();
  writeFileSync(join(run, "prompt.txt"), "test");
  writeFileSync(join(run, "spec.json"), JSON.stringify({ model: "m", effort: "low", sandbox: "workspace-write",
    unit: true, agentMs: 10000, deny: { home: ["absent"] } }));
  writeFileSync(join(realHome, "codex"), `#!/bin/sh
set -eu
test -x "$PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH"
test "$PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD" = 1
test -d "$PLAYWRIGHT_BROWSERS_PATH"
test -x "$PLAYWRIGHT_BROWSERS_PATH/firefox-123/firefox/firefox"
test ! -e "$PLAYWRIGHT_BROWSERS_PATH/webkit-123"
printf '%s\\n' "$@" | grep -Fq '/fleet-cache/playwright/1.55.4/firefox-123"="read"'
printf '%s\\n' "$@" | grep -Fq '"'"$PLAYWRIGHT_BROWSERS_PATH"'"="read"'
printf '%s\\n' "$@" | grep -Fq '.network={enabled=false}'
printf '%s\\n' "$@" | grep -Fq '"'"\${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH%/*}"'"="read"'
printf '%s\\n' "$@" | grep -Fq '/work/node_modules"="read"'
if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; else test "$1" = exec; fi
`, { mode: 0o755 });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../jobs/worker-play.ts"), run],
    { env: { HOME: realHome, PATH: realHome + ":/usr/bin:/bin" }, timeout: 4500 });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

function codexWorktreeRun() {
  const realHome = mkdtempSync(join(home, "codex-wt-")), run = join(realHome, "fleet/worker/test");
  const work = join(run, "work"), node = join(realHome, "fleet-cache/node/26.13.1/bin"), npm = join(realHome, "fleet-cache/npm/11.21.2/bin");
  const bare = join(realHome, "fleet-repos/0123456789abcdef.git"), wt = join(bare, "worktrees/work");
  const rootModules = join(work, "node_modules"), nestedModules = join(work, "packages/a/node_modules");
  for (const dir of [node, npm, wt, work, join(run, "home"), join(run, "tmp"), rootModules, nestedModules]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(wt, "commondir"), "../..\n");
  writeFileSync(join(work, ".git"), `gitdir: ${wt}\n`);
  writeFileSync(join(run, "toolchain-path.sh"), `export PATH='${npm}:${node}:/etc':"$PATH"\n`);
  writeFileSync(join(run, "prompt.txt"), "test");
  return { realHome, run, work, node, npm, bare, rootModules, nestedModules };
}

test.skipIf(process.platform !== "linux")("Codex probe and exec receive the repo-pinned node and npm ahead of box defaults", () => {
  const { realHome, run, node, npm, bare, rootModules, nestedModules } = codexWorktreeRun();
  const nodeRoot = dirname(node), npmRoot = dirname(npm);
  writeFileSync(join(run, "spec.json"), JSON.stringify({ model: "m", effort: "low", sandbox: "workspace-write", git: { key: "0123456789abcdef", base: "a".repeat(40) },
    unit: true, agentMs: 10000, deny: { home: ["absent"] } }));
  writeFileSync(join(realHome, "codex"), `#!/bin/sh
set -eu
test "$(printf '%s' "$PATH" | cut -d: -f1)" = '${npm}'
test "$(printf '%s' "$PATH" | cut -d: -f2)" = '${node}'
printf '%s\\n' "$@" | grep -Fq '"${bare}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${nodeRoot}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${npmRoot}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${rootModules}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${nestedModules}"="read"'
printf '%s\\n' "$@" | grep -Fq '.network={enabled=false}'
! printf '%s\\n' "$@" | grep -Fq '"${bare}"="write"'
! printf '%s\\n' "$@" | grep -Fq '"${rootModules}"="write"'
if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; else test "$1" = exec; fi
`, { mode: 0o755 });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../jobs/worker-play.ts"), run],
    { env: { HOME: realHome, PATH: realHome + ":/usr/bin:/bin" }, timeout: 5000, stdout: "ignore", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test.skipIf(process.platform !== "linux")("Codex protects dependency directories created during cache preparation", () => {
  const realHome = mkdtempSync(join(home, "codex-cache-")), run = join(realHome, "fleet/worker/test"), work = join(run, "work");
  const node = join(realHome, "fleet-cache/node/26.13.1/bin"), npm = join(realHome, "fleet-cache/npm/11.21.2/bin");
  const bare = join(realHome, "fleet-repos/0123456789abcdef.git"), wt = join(bare, "worktrees/work"), pkg = join(work, "packages/a");
  for (const dir of [node, npm, wt, work, pkg, join(run, "home"), join(run, "tmp")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(wt, "commondir"), "../..\n");
  writeFileSync(join(work, ".git"), `gitdir: ${wt}\n`);
  writeFileSync(join(run, "toolchain-path.sh"), `export PATH='${npm}:${node}:/etc':"$PATH"\n`);
  writeFileSync(join(work, "package.json"), "{}");
  writeFileSync(join(pkg, "package.json"), "{}");
  writeFileSync(join(run, "prompt.txt"), "test");
  writeFileSync(join(run, "spec.json"), JSON.stringify({ model: "m", effort: "low", sandbox: "workspace-write", git: { key: "0123456789abcdef", base: "a".repeat(40) },
    unit: true, agentMs: 10000, checks: [], deny: { home: ["absent"] } }));
  const rootModules = join(work, "node_modules"), nestedModules = join(pkg, "node_modules");
  writeFileSync(join(realHome, "codex"), `#!/bin/sh
set -eu
printf '%s\\n' "$@" | grep -Fq '"${rootModules}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${nestedModules}"="read"'
! printf '%s\\n' "$@" | grep -Fq '"${rootModules}"="write"'
! printf '%s\\n' "$@" | grep -Fq '"${nestedModules}"="write"'
if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; else test "$1" = exec; fi
`, { mode: 0o755 });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../jobs/worker-play.ts"), run],
    { env: { HOME: realHome, PATH: realHome + ":/usr/bin:/bin" }, timeout: 5000, stdout: "ignore", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test.skipIf(process.platform !== "linux")("a read-only Codex second look can read the pinned Git history and toolchain", () => {
  const { realHome, run, node, npm, bare } = codexWorktreeRun();
  const nodeRoot = dirname(node), npmRoot = dirname(npm);
  writeFileSync(join(run, "spec.json"), JSON.stringify({ model: "m", effort: "low", sandbox: "read-only", git: { key: "0123456789abcdef", base: "a".repeat(40) },
    unit: true, agentMs: 10000, deny: { home: ["absent"] } }));
  writeFileSync(join(realHome, "codex"), `#!/bin/sh
set -eu
test "$(printf '%s' "$PATH" | cut -d: -f1)" = '${npm}'
test "$(printf '%s' "$PATH" | cut -d: -f2)" = '${node}'
printf '%s\\n' "$@" | grep -Fq '"${bare}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${nodeRoot}"="read"'
printf '%s\\n' "$@" | grep -Fq '"${npmRoot}"="read"'
if [ "$1" = sandbox ]; then echo "LIFEOS_PROBE_RAN r= w=1"; else test "$1" = exec; fi
`, { mode: 0o755 });
  const result = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, "../jobs/worker-play.ts"), run],
    { env: { HOME: realHome, PATH: realHome + ":/usr/bin:/bin" }, timeout: 5000 });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});
