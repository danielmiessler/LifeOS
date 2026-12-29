import { FINISHED_BYTES, LEASE_MINUTES, TOOLCHAIN_BYTES, TOOL_CACHE_BYTES, diskBytes, retainBoxFiles } from "./retention";

/** Also shipped to the bare-repo reader. A range, missing pin or ambiguous graph cannot select an installer. */
export function playwrightVersion(lockfile: string): string | undefined {
  const lock = JSON.parse(lockfile);
  const versions = new Set<string>();
  for (const [path, pkg] of Object.entries(lock.packages ?? {}) as [string, { version?: string }][]) {
    if (/(^|\/)node_modules\/(playwright(-core)?|@playwright\/test)$/.test(path)) versions.add(pkg?.version ?? "");
  }
  if (!lock.packages) for (const name of ["playwright", "playwright-core", "@playwright/test"]) {
    if (lock.dependencies?.[name]) versions.add(lock.dependencies[name].version);
  }
  const [pin] = versions;
  return versions.size === 1 && typeof pin === "string" && /^\d+\.\d+\.\d+$/.test(pin) ? pin : undefined;
}

interface ToolchainOptions {
  baseUrl?: string;
  fallback?: string;
}

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function shell(script: string): string {
  return "/bin/sh -c " + quote("set -eu\n" + script);
}

const useToolchain = 'if [ -f "$run/toolchain-path.sh" ]; then . "$run/toolchain-path.sh"; fi';

function runPath(runDir: string): string {
  return `run=${quote(runDir)}
case "$run" in
  /*) ;;
  *) run="$PWD/$run" ;;
esac`;
}

export function setupCommand(runDir: string): string {
  return shell(`${runPath(runDir)}
if [ -e "$run/work/.fleet/setup.sh" ]; then
  ${useToolchain}
  cd "$run/work"
  exec /bin/sh ".fleet/setup.sh"
fi`);
}

/** Also shipped to the box. Never combine a partial pair with pins from another commit. */
export function toolchainPins(nvmrc: string, manifest: string): string | undefined {
  const node = nvmrc.trim().replace(/^v/, "");
  const manager = JSON.parse(manifest)?.packageManager;
  if (!node || !manager) return;
  const version = /^[0-9]+\.[0-9]+\.[0-9]+$/;
  const npm = typeof manager === "string" && manager.startsWith("npm@") ? manager.slice(4) : "";
  if (!version.test(node) || !version.test(npm) || npm !== npm.trim()) {
    throw new Error("expected a Node version in .nvmrc and npm@x.y.z in packageManager");
  }
  return node + " " + npm;
}

async function readPins(parse: typeof toolchainPins) {
  const [work] = process.argv.slice(1);
  try {
    console.log(parse(await Bun.file(work + "/.nvmrc").text(), await Bun.file(work + "/package.json").text()) ?? "");
  } catch (error) {
    console.error(String(error));
    process.exitCode = 2;
  }
}

function publishDirectory() {
  const { renameSync } = require("node:fs") as typeof import("node:fs");
  const [from, to] = process.argv.slice(1);
  try {
    renameSync(from, to);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
  }
}

function writeToolchainEnv() {
  const { writeFileSync } = require("node:fs") as typeof import("node:fs");
  const [path, npm, node] = process.argv.slice(1);
  const prefix = "'" + (npm + ":" + node).replaceAll("'", "'\\''") + "'";
  writeFileSync(path, 'export PATH=' + prefix + ':"$PATH"\n');
}

export function toolchainCommand(runDir: string, options: ToolchainOptions = {}): string {
  const baseUrl = (options.baseUrl ?? "https://nodejs.org/dist").replace(/\/+$/, "");
  return shell(`${runPath(runDir)}
work="$run/work"
pins=
if [ -e "$work/.nvmrc" ] && [ -e "$work/package.json" ]; then
  pins=$(bun -e ${quote(`(${readPins})(${toolchainPins})`)} -- "$work")
fi
if [ -z "$pins" ]; then
  echo fallback
  pins=${quote(options.fallback ?? "")}
  if [ -z "$pins" ]; then
    rm -f "$run/toolchain-path.sh" "$run/toolchain-pins"
    exit 0
  fi
fi
node_version=\${pins% *}
npm_version=\${pins#* }
cache="$HOME/fleet-cache"
node="$cache/node/$node_version"
npm="$cache/npm/$npm_version"
printf '%s\\n' "$npm/bin:$node/bin" > "$run/toolchain-pins"
base_url=${quote(baseUrl)}
node_temp=
npm_temp=
env_temp=
trap 'if [ -n "$node_temp" ]; then rm -rf "$node_temp"; fi
      if [ -n "$npm_temp" ]; then rm -rf "$npm_temp"; fi
      if [ -n "$env_temp" ]; then rm -f "$env_temp"; fi' EXIT
trap 'exit 1' HUP INT TERM

if [ ! -x "$node/bin/node" ]; then
  case "$(uname -s)" in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    *) exit 2 ;;
  esac
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) exit 2 ;;
  esac
  mkdir -p "$cache/node"
  node_temp=$(mktemp -d "$cache/node/.install.XXXXXXXX")
  archive="node-v$node_version-$os-$arch.tar.gz"
  release="$base_url/v$node_version"
  curl -fsSL -o "$node_temp/$archive" "$release/$archive"
  curl -fsSL -o "$node_temp/SHASUMS256.txt" "$release/SHASUMS256.txt"
  expected=$(awk -v filename="$archive" '$2 == filename || $2 == ("*" filename) { print $1; exit }' "$node_temp/SHASUMS256.txt")
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum < "$node_temp/$archive")
  else
    actual=$(shasum -a 256 < "$node_temp/$archive")
  fi
  if [ "$expected" != "\${actual%% *}" ]; then
    printf '%s\\n' "Checksum mismatch for $archive" >&2
    exit 1
  fi
  mkdir "$node_temp/unpacked"
  tar -xzf "$node_temp/$archive" --strip-components 1 -C "$node_temp/unpacked"
  test -x "$node_temp/unpacked/bin/node"
  test -x "$node_temp/unpacked/bin/npm"
  bun -e ${quote(`(${publishDirectory})()`)} -- "$node_temp/unpacked" "$node"
fi
test -x "$node/bin/npm"

if [ ! -x "$npm/bin/npm" ]; then
  mkdir -p "$cache/npm"
  npm_temp=$(mktemp -d "$cache/npm/.install.XXXXXXXX")
  PATH="$node/bin:$PATH" "$node/bin/npm" install -g --prefix "$npm_temp" "npm@$npm_version"
  test -x "$npm_temp/bin/npm"
  bun -e ${quote(`(${publishDirectory})()`)} -- "$npm_temp" "$npm"
fi
test -x "$node/bin/node"
test -x "$npm/bin/npm"

touch "$node" "$npm"
env_temp=$(mktemp "$run/.toolchain-path.sh.XXXXXXXX")
bun -e ${quote(`(${writeToolchainEnv})()`)} -- "$env_temp" "$npm/bin" "$node/bin"
mv -f "$env_temp" "$run/toolchain-path.sh"`);
}

/** Shipped as source to the box, including for Playwright installs. */
export async function withLock(
  path: string,
  wait: boolean,
  action: () => void | Promise<void>,
) {
  // A kernel lock (flock(2), the same mechanism as LifeOS's KernelLockHandle): the kernel drops it when its holder
  // exits or is killed, so there is no stale lock and no takeover race. The lock file is never removed, since removing
  // it would let a waiter lock an unlinked inode.
  const fs = require("node:fs") as typeof import("node:fs");
  const { dlopen, FFIType } = require("bun:ffi") as typeof import("bun:ffi");
  const libc = process.platform === "darwin" ? "libc.dylib" : "libc.so.6";
  const flock = dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock;
  const { dirname } = require("node:path") as typeof import("node:path");
  fs.mkdirSync(dirname(path), { recursive: true });
  const fd = fs.openSync(path, "a");
  try {
    while (flock(fd, 2 | 4) !== 0) {
      if (!wait) return;
      await Bun.sleep(100);
    }
    await action();
  } finally {
    fs.closeSync(fd);
  }
}

function removeTree(path: string) {
  const { lstatSync, rmSync } = require("node:fs") as typeof import("node:fs");
  if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    const result = Bun.spawnSync(["find", path, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"], { env: { ...process.env, LC_ALL: "C" } });
    // Another clean-up may be removing the same tree; files already gone are not a failure.
    const errors = result.stderr.toString().trim().split("\n").filter(line => line && !/No such file or directory$/.test(line));
    if (result.exitCode !== 0 && (errors.length || !result.stderr.length)) throw new Error(errors.join("\n") || "find exited " + result.exitCode);
  }
  rmSync(path, { recursive: true, force: true });
}

async function installDeps(lock: typeof withLock, remove: typeof removeTree) {
  const fs = require("node:fs") as typeof import("node:fs");
  const { dirname, join, resolve } = require("node:path") as typeof import("node:path");
  const work = resolve(process.argv[1]);
  const cache = join(process.env.HOME!, "fleet-cache");
  const deps = join(cache, "deps");
  const packageJson = join(work, "package.json");
  const lockfile = join(work, "package-lock.json");

  function run(args: string[], cwd?: string) {
    const result = Bun.spawnSync(args, { cwd, stderr: "inherit" });
    if (result.exitCode !== 0) throw new Error(args[0] + " failed: " + result.exitCode);
    return result.stdout.toString().trim();
  }

  function copyDependencies(source: string, target: string) {
    const staging = fs.mkdtempSync(join(dirname(target), ".fleet-deps-"));
    const copy = join(staging, "node_modules");
    try {
      const optimized = process.platform === "linux" ? "-al" : process.platform === "darwin" ? "-Rc" : "";
      if (!optimized || Bun.spawnSync(["cp", optimized, source, copy]).exitCode !== 0) {
        remove(copy);
        run(["cp", "-R", source, copy]);
      }
      // Folders become writable so the run can add packages and its folder can be removed; files stay hard links to the
      // read-only master, so nothing the run does in place reaches other runs.
      run(["find", copy, "-type", "d", "-exec", "chmod", "u+w", "{}", "+"]);
      const mode = fs.statSync(copy).mode & 0o7777;
      remove(target);
      fs.renameSync(copy, target);
      fs.chmodSync(target, mode);
    } finally {
      remove(staging);
    }
  }

  const nodeVersion = run(["node", "--version"]).replace(/^v/, "");
  const npmVersion = run(["npm", "--version"]);
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(fs.readFileSync(lockfile));
  // The repo's .npmrc changes what npm ci builds, so it is part of the master and its key.
  const npmrc = join(work, ".npmrc");
  if (fs.existsSync(npmrc)) hash.update(fs.readFileSync(npmrc));
  hash.update("\n" + nodeVersion + "\n" + npmVersion);
  const key = hash.digest("hex");
  const master = join(deps, key);
  const lastUsed = join(master, "last-used");
  const { workspaces } = JSON.parse(fs.readFileSync(packageJson, "utf8"));
  const patterns: string[] = Array.isArray(workspaces) ? workspaces : workspaces?.packages ?? [];
  const manifests = new Set<string>();
  for (const pattern of patterns) {
    const exclude = pattern.startsWith("!");
    const directory = (exclude ? pattern.slice(1) : pattern).replace(/^\.\//, "").replace(/\/+$/, "");
    for (const file of new Bun.Glob(join(directory, "package.json")).scanSync({ cwd: work, dot: true })) {
      const path = resolve(work, file);
      if (path === packageJson || !path.startsWith(work + "/") || file.split("/").includes("node_modules")) continue;
      if (exclude) manifests.delete(file);
      else manifests.add(file);
    }
  }
  const modules = ["node_modules", ...Array.from(manifests, (file) => join(dirname(file), "node_modules"))];

  await lock(join(cache, "deps-locks", key + ".lock"), true, () => {
    if (!fs.existsSync(lastUsed)) {
      fs.mkdirSync(deps, { recursive: true });
      const staging = fs.mkdtempSync(join(deps, ".install-"));
      try {
        fs.copyFileSync(packageJson, join(staging, "package.json"));
        fs.copyFileSync(lockfile, join(staging, "package-lock.json"));
        if (fs.existsSync(npmrc)) fs.copyFileSync(npmrc, join(staging, ".npmrc"));
        for (const file of manifests) {
          const target = join(staging, file);
          fs.mkdirSync(dirname(target), { recursive: true });
          fs.copyFileSync(join(work, file), target);
        }
        run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], staging);
        fs.mkdirSync(join(staging, "node_modules"), { recursive: true });
        run(["chmod", "-R", "a-w", staging]);
        fs.chmodSync(staging, fs.statSync(staging).mode | 0o200);
        fs.writeFileSync(join(staging, "last-used"), "");
        fs.renameSync(staging, master);
      } finally {
        remove(staging);
      }
    }
    for (const path of modules) {
      const source = join(master, path);
      if (fs.existsSync(source)) copyDependencies(source, join(work, path));
    }
    const now = new Date();
    fs.utimesSync(lastUsed, now, now);
  });
}

export function depsCommand(runDir: string): string {
  return shell(`${runPath(runDir)}
if [ -f "$run/work/package-lock.json" ]; then
  ${useToolchain}
  exec bun -e ${quote(`await (${installDeps})((${withLock}), (${removeTree}))`)} -- "$run/work"
fi`);
}

async function collectDeps(lock: typeof withLock, remove: typeof removeTree, bytes: typeof diskBytes) {
  const fs = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const limit = Number(process.argv[1]);
  const cache = join(process.env.HOME!, "fleet-cache");
  const deps = join(cache, "deps");
  if (!fs.existsSync(deps)) return;
  const lockPath = (name: string) => join(cache, "deps-locks", name + ".lock");

  const size = () => fs.readdirSync(deps).length ? bytes(deps) : 0;

  function lastUsed(key: string) {
    return fs.statSync(join(deps, key, "last-used"), { throwIfNoEntry: false })?.mtimeMs;
  }

  for (const entry of fs.readdirSync(deps)) if (entry.startsWith(".install-")) {
    const p = join(deps, entry);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 45 * 60_000) remove(p); } catch { /* gone */ }
  }
  if (size() <= limit) return;
  const cutoff = Date.now() - 60 * 60 * 1000;
  const candidates = fs.readdirSync(deps, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
    .map(({ name }) => ({ name, time: lastUsed(name) }))
    .filter((entry): entry is { name: string; time: number } => entry.time !== undefined && entry.time < cutoff)
    .sort((a, b) => a.time - b.time);
  for (const { name, time } of candidates) {
    let underLimit = false;
    await lock(lockPath(name), false, () => {
      if (size() <= limit) underLimit = true;
      else if (lastUsed(name) === time) remove(join(deps, name));
    });
    if (underLimit) break;
  }
  if (size() > limit) {
    const recent = fs.readdirSync(deps, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name))
      .map(({ name }) => ({ name, time: lastUsed(name) ?? 0 }))
      .sort((a, b) => a.time - b.time);
    for (const { name } of recent) {
      let underLimit = false;
      await lock(lockPath(name), false, () => { if (size() <= limit) underLimit = true; else remove(join(deps, name)); });
      if (underLimit) break;
    }
  }
  if (size() > limit) throw new Error("deps cache still over its ceiling: every remaining master is in use");
}

export function leaseCommand(runDir: string) {
  const script = `await (${withLock})(process.env.HOME + "/fleet-cache/tools.lock", true, () => require("node:fs").writeFileSync(process.argv[1], "", { flag: "wx" }))`;
  return `bun --no-env-file -e ${quote(script)} -- ${runDir}/lease`;
}

export function gcCommand(limitBytes: number, versions = TOOLCHAIN_BYTES, results = FINISHED_BYTES, tools = TOOL_CACHE_BYTES, clean = false): string {
  if (![limitBytes, versions, results, tools].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("invalid Fleet disk ceiling");
  // The deps cache is trimmed even when a retention budget stays over; then every ceiling still exceeded is one stderr line.
  const script = `const over = [await (${retainBoxFiles})((${removeTree}), ${versions}, ${results}, ${LEASE_MINUTES}, ${tools}, (${withLock}), (${diskBytes}), ${clean}).catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); })];
    await (${collectDeps})((${withLock}), (${removeTree}), (${diskBytes})).catch(e => over.push(e instanceof Error ? e.message : String(e)));
    if (over.some(Boolean)) { console.error(over.filter(Boolean).join("; ")); process.exit(1); }`;
  return shell(`exec bun --no-env-file -e ${quote(script)} -- ${limitBytes}`);
}
