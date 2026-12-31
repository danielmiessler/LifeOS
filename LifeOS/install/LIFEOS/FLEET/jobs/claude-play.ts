/**
 * What a fleet box runs for one Claude Code worker run (Fleet ISA F16, ISC-125, ISC-126). Copied into the run folder by
 * lib/worker.ts and run by the box's own bun. Stage the supervisor modules alongside play.ts.
 *
 *   bun play.ts <runDir>  (reads spec.json from the private run directory)
 *
 * Claude Code has no sandbox of its own that covers every tool, so the whole process runs inside the OS's: Seatbelt on
 * macOS, bubblewrap on Linux. Reads are deny-by-default in both (release review 85592197, 88ea7551): the run sees the
 * system's programs and libraries, certificates and resolver config, the CLI's own install and the run folder, and nothing
 * else of the machine (no other home path, no shared user directory, no /opt/homebrew/etc or var). Inside the run folder Claude can
 * write only work/ (build runs), home/, tmp/ and private tool cache mounts.
 *
 * The network cannot be closed: Claude has to reach its API. What is restricted: on macOS only outbound TCP to port 443
 * (plus the system resolver's socket) is allowed, so no other port, no TCP listener and no local service is reachable;
 * only Claude's own unix sockets in the run's tmp can be bound.
 * On Linux the network namespace is shared, because bubblewrap cannot allowlist ports and --unshare-net would cut Claude off.
 * The residual risk, stated plainly: anything readable inside the sandbox (the task folder, the brief, the token in Claude's
 * own environment) can still leave over HTTPS to any host on port 443, and on Linux over any port. The read boundary keeps
 * the rest of the machine out of that set; it does not stop an injected prompt from sending what the run itself holds.
 *
 * The supervisor and its run files are outside the sandbox's write boundary. Before Claude starts, a shell
 * under the same profile checks that it cannot read the token file or write in the home or run folder, and
 * that its positive controls work. Claude starts only after those checks pass. The token reaches
 * Claude only through its environment. On macOS stdin is the lifeline.
 * The token is a Mac-held account's, taken from the spec (run-credential.ts) before anything else runs; the box's own
 * token file is read only when the spec carries none, which the Mac sends only for an account it does not hold.
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, appendFileSync, chmodSync, closeSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync, writeSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { cachedBrowser, channelMounts, dependencyTrees, packageChannels, type ChannelMount } from "./playwright";
export { browserGap, environmentFailure, packageConfig } from "./playwright";
import { startInferenceEndpoint, type InferenceEndpoint } from "./inference-endpoint";
import { acceptsCacheArgs, turboBin, turboStep, turboTasks, cacheArguments, checkSteps, failureScan, fullSteps, narrowSteps, REINSTALL_FILE, scriptsAsWritten, missingData, testDataFor, testDataPath, withWorkers, workerWaitMs, type CheckLimits, type CheckSpec as Recipe, type Failing, type TestData } from "./check-recipe";
export { missingData, testDataFor, testDataPath };
import { agentChecks, readManifest, readRecipe, type ScopeFacts } from "./check-scope";
import { takeCredential } from "./run-credential";

export type Box = { os: "macos" | "linux"; realHome: string; run: string; work: string; audit: boolean; ro?: string[]; rw?: string[]; packages?: string[]; verifyVite?: string[]; vitestBin?: string; browser?: ReturnType<typeof cachedBrowser>; channels?: ChannelMount[]; testData?: TestData[];
  /** Holds the writable home, tmp and Vite caches in place of the run folder. */
  scratch?: string };

export function testDataDir(source: string, home: string): boolean {
  // A folder that cannot be looked at is no folder here; the fs error would name it.
  try { return statSync(testDataPath(source, home)).isDirectory(); } catch { return false; }
}

/** Test data stays out of every message here: these reach briefs, records and public comments, so they carry its name. */
class TestDataError extends Error {
  constructor(readonly data: string, why: "is missing" | "could not be copied") { super(`Test data ${data} ${why} on ${hostname()}`); }
}

function copyTestData(home: string, { name, source }: TestData, to: string) {
  if (!testDataDir(source, home)) throw new TestDataError(name, "is missing");
  const r = spawnSync("/bin/sh", ["-c", 'mkdir "$2" && cp -R "$1/." "$2" && chmod -R u+rwX "$2"', "sh", testDataPath(source, home), to],
    { stdio: "ignore", timeout: 600_000 });
  if (r.status !== 0) throw new TestDataError(name, "could not be copied");
}

function removeCopies(root: string | undefined) {
  if (!root) return;
  // A test may leave folders it made read-only.
  spawnSync("chmod", ["-R", "u+rwX", root]);
  rmSync(root, { recursive: true, force: true });
}

/** Fresh writable copies for one run, made outside the sandbox: only a copy is ever mounted, never its source. */
export function privateTestData(run: string, home: string, data: TestData[]) {
  const root = data.length ? mkdtempSync(join(run, "test-data-")) : undefined;
  const remove = () => removeCopies(root);
  const args: string[] = [];
  try {
    for (const d of data) {
      const copy = join(root!, d.name);
      copyTestData(home, d, copy);
      args.push("--bind", copy, copy, "--setenv", d.env, copy);
    }
  } catch (error) { remove(); throw error; }
  return { args, remove };
}

const quoted = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";

/** A verification run's agent runs the tests itself (lib/verify.ts) and can read no source, so the copies its commands
 *  start from are made here, in the run folder, which its audit sandbox holds read-only. Each data set gets a `use`
 *  script that gives one command its own writable copy. An absent one gets none, and the command says so. */
export function verificationData(b: Box, data?: TestData[]): Record<string, string> {
  if (!b.audit || !data?.length) return {};
  const root = mkdtempSync(join(b.run, "test-data-"));
  for (const d of data) {
    if (!testDataDir(d.source, b.realHome)) continue;
    const dir = join(root, d.name), copy = `"$fleet_data/${d.name}"`;
    const failed = `{ echo "Test data ${d.name} could not be copied on $(uname -n)"; exit 127; }`;
    mkdirSync(dir);
    let use: string;
    try {
      copyTestData(b.realHome, d, join(dir, "data"));
      use = `fleet_data=\${fleet_data:-$(mktemp -d "\${TMPDIR:-/tmp}/fleet-test-data.XXXXXXXX")} &&\n` +
        `trap 'chmod -R u+rwX "$fleet_data" 2>/dev/null; rm -rf "$fleet_data"' EXIT &&\n` +
        `mkdir ${copy} && cp -R ${quoted(join(dir, "data") + "/.")} ${copy} && chmod -R u+rwX ${copy} &&\n` +
        `export ${d.env}=${copy} ||\n${failed}\n`;
    } catch { use = failed + "\n"; }
    writeFileSync(join(dir, "use"), use);
  }
  return { FLEET_TEST_DATA: root };
}

/**
 * What a run in a box worktree needs beyond its folder: the repo's cached Node and npm
 * (read-only, named by toolchain-path.sh), the standing bare repo including the worktree record,
 * the hard-linked dependency trees and the pinned test browser. Resolve them before the agent starts.
 */
export function runExtras(realHome: string, run: string) {
  const ro: string[] = [], rw: string[] = [], path: string[] = [];
  const under = (p: string, root: string) => p.startsWith(root + "/");
  const cache = join(realHome, "fleet-cache"), repos = join(realHome, "fleet-repos");
  try {
    const m = /^export PATH='([^']*)':"\$PATH"$/m.exec(readFileSync(join(run, "toolchain-path.sh"), "utf8"));
    for (const p of m?.[1]?.split(":") ?? []) {
      const real = realpathSync(p);
      if (under(real, cache)) { path.push(real); ro.push(dirname(real)); }
    }
  } catch { /* no toolchain for this run */ }
  try {
    const g = /^gitdir: (.+)$/m.exec(readFileSync(join(run, "work", ".git"), "utf8"))?.[1]?.trim();
    if (g) {
      const wt = realpathSync(g), common = realpathSync(join(wt, readFileSync(join(wt, "commondir"), "utf8").trim()));
      // Read-only, record included: a writable record would let the run change the back-pointer prune trusts.
      if (under(wt, repos) && under(common, repos) && under(wt, common)) ro.push(common);
    }
  } catch { /* not a worktree run */ }
  const { modules, packages } = dependencyTrees(join(run, "work"));
  const browser = cachedBrowser(realHome, run, modules);
  const channels = channelMounts(realHome, run, packageChannels(packages));
  return { ro: [...new Set([...ro, ...modules])], rw, path, packages, browser, channels };
}

function verifyDir(work: string, dir: string) {
  if (dir !== "." && dir.split("/").some(part => !/^[\w@.-]+$/.test(part) || [".", "..", ".git", "node_modules"].includes(part))) {
    throw new Error("Invalid verification directory: " + dir);
  }
  return join(work, dir);
}

// Vitest 5's JSON reporter defaults to .vitest/json/output.json. Keep the exact
// Bash invocation and return the runner's own JSON and exit status to Fleet.
const vitestWrapper = `#!/bin/sh
set -eu
runner="$(dirname "$0")/../vitest/vitest.mjs"
if [ "$#" != 3 ] || [ "$1" != run ] || [ "$2" != --reporter=json ]; then exec "$runner" "$@"; fi
scratch=$(mktemp -d "$TMPDIR/vitest.XXXXXXXX")
status=0
"$runner" "$@" --configLoader=runner --no-cache --fsModuleCachePath="$scratch/modules" --outputFile="$scratch/report.json" >"$scratch/log" || status=$?
if [ -s "$scratch/report.json" ]; then cat "$scratch/report.json"
else cat "$scratch/log" >&2; [ "$status" != 0 ] || exit 1
fi
exit "$status"
`;

/** Setup leaves the marker pending when the fix could not come out of main: `before` is then the fix's merge commit, fix
 *  in, with main's tests. A failure there without the fix shows nothing unless the same tests pass there with it, so they
 *  run first, in the agent's sandbox but with their own writable folders, so nothing they leave reaches the later runs.
 *  Only then does the fix come out. Returns why the run cannot go on. */
export function controlRun(b: Box, prefix: (b: Box) => string[], dataEnv: Record<string, string>, timeout: () => number, say: (event: object) => void): string | undefined {
  const marker = join(b.run, "reverse-ok");
  const pending = b.audit && existsSync(marker) ? /^control:([a-f0-9]{40}:([a-f0-9]{40}))\n$/.exec(readFileSync(marker, "utf8")) : null;
  if (!pending) return;
  const merge = "merge " + pending[2]!.slice(0, 12);
  const controls = JSON.parse(readFileSync(join(b.run, "control.json"), "utf8")) as { file: string; command: string }[];
  if (!controls.length) return `no control run is named for ${merge}`;
  const scratch = join(b.run, "control"), own = { ...b, scratch };
  for (const name of ["home", "tmp"]) mkdirSync(join(scratch, name), { recursive: true, mode: 0o700 });
  prepareViteMounts(own);
  // Without the token, which no test needs.
  const argv = prefix(own), env = { ...claudeEnv(scratch, ""), ...dataEnv };
  for (const { file, command } of controls) {
    const r = spawnSync(argv[0]!, [...argv.slice(1), "bash", "-c", "exec 2>&1\n" + command],
      { cwd: b.work, env, timeout: Math.max(1, timeout()), killSignal: "SIGKILL", maxBuffer: 16 * 1024 ** 2, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    say({ type: "fleet.control", command, exit: r.status, output: r.stdout ?? "" });
    if (r.status !== 0) return `${file} does not pass at ${merge} with the fix in (${r.status === null ? "it did not finish" : `exit ${r.status}`}), and the fix no longer comes out of main cleanly, so no run can show what the fix does. Check this issue by hand`;
  }
  const undone = spawnSync("git", ["-C", join(b.run, "before"), "apply", "-R", join(b.run, "fix.patch")], { encoding: "utf8", timeout: 60_000 });
  if (undone.status !== 0) return `the fix could not be taken out at ${merge}: ${undone.stderr?.trim().split("\n").at(-1) ?? "git did not run"}`;
  writeFileSync(marker, pending[1] + "\n");
}

/** Only adapt an installed, executable npm Vitest 5 link. Overlay a private
 * read-only copy of .bin, preserving sibling links and the original CLI. */
export function prepareVerification(b: Box, plan: { packageDir: string; dirs: string[] }) {
  if (!b.audit || b.os !== "linux") throw new Error("Vitest verification requires a read-only Linux worktree");
  const pkg = verifyDir(b.work, plan.packageDir);
  for (const dir of new Set([pkg, b.work])) {
    const modules = join(dir, "node_modules"), bin = join(modules, ".bin"), cli = join(bin, "vitest");
    if (!existsSync(cli)) continue;
    try { accessSync(cli, constants.X_OK); } catch { continue; }
    const installed = join(modules, "vitest");
    if (realpathSync(bin) !== bin || realpathSync(cli) !== join(installed, "vitest.mjs")) break;
    const manifest = join(installed, "package.json");
    if (realpathSync(manifest) !== manifest) throw new Error("Linked Vitest manifest outside the installed package");
    const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
    if (name !== "vitest" || !/^5\./.test(version)) break;
    const overlay = join(b.run, "vitest-bin");
    mkdirSync(overlay, { mode: 0o700 });
    for (const name of readdirSync(bin)) if (name !== "vitest") {
      cpSync(join(bin, name), join(overlay, name), { verbatimSymlinks: true, recursive: true });
    }
    writeFileSync(join(overlay, "vitest"), vitestWrapper, { mode: 0o500, flag: "wx" });
    b.vitestBin = bin;
    return;
  }
  // Older runners bundle the config and keep results under node_modules.
  b.verifyVite = plan.dirs;
}

/** The tool caches a package's node_modules must hold writable: Vite's config bundles and transforms, Vitest's results,
 *  tsc's build info (.tmp) and the shared .cache. Never bind a hard-linked tree writable: each is a run-private bind over
 *  the read-only node_modules. Mirror the package path through node_modules so even nested packages have disjoint
 *  scratch directories. */
export const CACHE_DIRS = [".vite-temp", ".vite", ".vitest", ".vitest-cache", ".tmp", ".cache"];
function viteMounts(b: Box) {
  const mounts = new Map<string, { source: string; target: string }[]>();
  if (b.os !== "linux") return mounts;
  const dirs = b.audit ? (b.verifyVite ?? []).map(dir => verifyDir(b.work, dir)) : b.packages ?? [];
  const caches = b.audit ? [".vite-temp", ".vite"] : CACHE_DIRS;
  for (const pkg of dirs) {
    const modules = join(pkg, "node_modules");
    if (!modules.startsWith(b.work + "/")) throw new Error("Vite package outside the worktree: " + pkg);
    if (b.audit && existsSync(join(b.run, "reverse-ok"))) {
      const mirror = join(b.run, "before", relative(b.work, modules));
      mounts.set(mirror, caches.map(name => ({
        source: join(b.scratch ?? b.run, "before-vite", relative(b.work, modules), name), target: join(mirror, name),
      })));
    }
    const scratch = join(b.scratch ?? b.run, "vite", relative(b.work, modules));
    mounts.set(modules, caches.map((name) => ({
      source: join(scratch, name), target: join(modules, name),
    })));
  }
  return mounts;
}

/** bwrap cannot create mount points after binding their parent read-only. The run owns the directories
 *  made by cp -al, but their files can still be master inodes, even in a pre-existing Vite cache. */
export function prepareViteMounts(b: Box): void {
  const mounts = viteMounts(b);
  if (!mounts.size) return;
  // Start with a fresh source tree outside the writable work and tmp mounts. Never follow a checkout link.
  mkdirSync(join(b.scratch ?? b.run, "vite"), { mode: 0o700 });
  if (b.audit && existsSync(join(b.run, "reverse-ok"))) mkdirSync(join(b.scratch ?? b.run, "before-vite"), { mode: 0o700 });
  makeMountPoints(b, mounts);
}

function viteArgs(mounts: ReturnType<typeof viteMounts>, writable: boolean) {
  return [...mounts].flatMap(([modules, binds]) => ["--ro-bind", modules, modules,
    ...(writable ? binds.flatMap(({ source, target }) => ["--bind", source, target]) : [])]);
}

function makeMountPoints(b: Box, mounts: ReturnType<typeof viteMounts>) {
  const ensureDirectory = (p: string, mode?: number) => {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) mkdirSync(p, { mode });
    else if (!st.isDirectory()) throw new Error("Expected a directory for Vite mount: " + p);
  };
  if (mounts.size) ensureDirectory(join(b.scratch ?? b.run, "vite"), 0o700);
  const work = realpathSync(b.work);
  for (const [modules, binds] of mounts) {
    const pkg = dirname(modules);
    if (realpathSync(pkg) !== join(work, relative(b.work, pkg))) throw new Error("Expected an unlinked Vite package directory: " + pkg);
    ensureDirectory(modules);
    for (const { source, target } of binds) {
      ensureDirectory(target);
      mkdirSync(source, { recursive: true, mode: 0o700 });
    }
  }
}

/** The CLI install paths a run may read: bun's global store and bin, and the native installer's bin and share folder. */
export const installPaths = (home: string) => [join(home, ".bun", "bin"), join(home, ".bun", "install", "global"), join(home, ".local", "bin"), join(home, ".local", "share", "claude")];

/** Every directory from `p` up to `/`, `p` included: a path's ancestors must be statable for it to resolve. Pure. */
export function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let d = p; ; d = dirname(d)) { out.push(d); if (dirname(d) === d) break; }
  return out;
}

/** What a macOS run may read besides the CLI install and the run folder: the system's programs and libraries, the
 *  developer tools git runs from, Homebrew's programs (never its etc or var, which hold service data), certificates,
 *  resolver and zone files, the user database and the device files a process needs. */
export const MACOS_READ_SUBPATHS = ["/usr", "/bin", "/sbin", "/System", "/Library/Apple", "/Library/Developer/CommandLineTools", "/opt/homebrew",
  "/private/var/db/timezone", "/private/etc/ssl", "/private/var/select", "/Library/Application Support/ClaudeCode"];
export const MACOS_READ_LITERALS = ["/", "/private/etc/hosts", "/private/etc/resolv.conf", "/private/var/run/resolv.conf", "/private/etc/localtime",
  "/private/etc/passwd", "/private/etc/group", "/private/etc/services", "/private/etc/protocols", "/private/etc/shells", "/private/var/db/xcode_select_link",
  "/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/dtracehelper", "/dev/autofs_nowait"];
/** Inside the allowed system trees, the parts that hold machine data rather than programs. */
export const MACOS_READ_DENIES = ["/opt/homebrew/etc", "/opt/homebrew/var", "/usr/local/etc", "/usr/local/var"];
/** The Mach services a run reaches: the user database, DNS, network configuration, certificate checks and logging. Never
 *  com.apple.SecurityServer or securityd: through them a process reads the login Keychain without touching its file. */
export const MACOS_MACH_SERVICES = ["com.apple.system.opendirectoryd.libinfo", "com.apple.system.opendirectoryd.membership", "com.apple.bsd.dirhelper",
  "com.apple.networkd", "com.apple.ocspd", "com.apple.trustd", "com.apple.trustd.agent", "com.apple.mDNSResponder",
  "com.apple.SystemConfiguration.DNSConfiguration", "com.apple.SystemConfiguration.configd", "com.apple.logd", "com.apple.diagnosticd",
  "com.apple.system.notification_center", "com.apple.system.logger"];

/** The Seatbelt policy. Deny by default: reads reach only the system set above, the CLI install and the run folder; writes
 *  go only to the run's home, tmp and (build) work folders and the device files; the network only to TCP port 443 and the
 *  resolver's socket. The login's home is closed except the CLI install, and the run folder is readable but not writable. */
export function seatbeltProfile(b: Pick<Box, "audit" | "realHome" | "run" | "work" | "channels" | "scratch">): string {
  const lit = (p: string) => '"' + p.replace(/[\\"]/g, "\\$&") + '"'; // a home path with a quote or backslash stays one string
  const sub = (ps: string[]) => ps.map((p) => "(subpath " + lit(p) + ")").join(" ");
  const one = (ps: string[]) => ps.map((p) => "(literal " + lit(p) + ")").join(" ");
  const installs = installPaths(b.realHome);
  const home = join(b.scratch ?? b.run, "home"), tmp = join(b.scratch ?? b.run, "tmp");
  const stat = [...new Set([...installs, b.run].flatMap(ancestors).concat(["/etc", "/var", "/tmp", "/private", "/private/var", "/private/etc"]))];
  const bundles = (b.channels ?? []).map(m => m.path.slice(0, m.path.indexOf(".app/") + 4));
  const exec = ["/usr", "/bin", "/sbin", "/System", "/Library/Apple", "/Library/Developer/CommandLineTools", "/opt/homebrew", ...installs, ...bundles];
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow file-read* " + one(MACOS_READ_LITERALS) + ' (regex #"^/dev/fd/") ' + sub(MACOS_READ_SUBPATHS) + " " + sub([...installs, ...bundles]) + " (subpath " + lit(b.run) + "))",
    "(deny file-read* " + sub(MACOS_READ_DENIES) + ")",
    "(allow file-read-metadata " + one(stat) + ")",
    "(allow file-map-executable " + sub(exec) + ")",
    '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/") (subpath ' + lit(home) + ") (subpath " + lit(tmp) + ")" + (b.audit ? "" : " (subpath " + lit(b.work) + ")") + ")",
    '(allow file-ioctl (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))',
    "(allow mach-lookup " + MACOS_MACH_SERVICES.map((s) => "(global-name " + lit(s) + ")").join(" ") + ")",
    '(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))',
    "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))",
    // Port 443 only. What remains open, on purpose: HTTPS to any host, which Claude's own API calls need, so anything this
    // sandbox can read (the task folder, the brief, the token in Claude's environment) can still be sent out that way.
    '(allow network-outbound (remote tcp "*:443") (literal "/private/var/run/mDNSResponder"))',
    // Claude's own local sockets, in the run's tmp only.
    "(allow network-bind network-inbound (local unix-socket (subpath " + lit(tmp) + ")))",
    "(allow network-outbound (remote unix-socket (subpath " + lit(tmp) + ")))",
  ].join("\n") + "\n";
}

/** What a Linux run may see, each bound read-only when it exists: the system's programs and libraries, and from /etc only
 *  the files that name users, resolve hosts, trust certificates and find libraries. /etc as a whole is never bound. */
export const LINUX_RO_SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"];
export const LINUX_RO_ETC = ["/etc/resolv.conf", "/etc/hosts", "/etc/host.conf", "/etc/gai.conf", "/etc/nsswitch.conf", "/etc/passwd", "/etc/group",
  "/etc/localtime", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/alternatives", "/etc/ssl", "/etc/pki", "/etc/ca-certificates",
  "/etc/crypto-policies", "/etc/gitconfig", "/etc/fonts"];

const ro = (ps: string[]) => ps.flatMap(p => ["--ro-bind-try", p, p]);
const linuxBase = () => ["bwrap", ...ro(LINUX_RO_SYSTEM), ...ro(LINUX_RO_ETC), "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp"];
const linuxIsolation = ["--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session"];

/** The command prefix that puts a process in the box's sandbox. The Seatbelt policy is written into the run folder.
 *  On Linux the root is an empty tmpfs (bubblewrap's default with no bind of /) and only the set above, the CLI install,
 *  the run folder and a private /tmp are put into it. */
export function sandboxPrefix(b: Box, checksOnly = false): string[] {
  if (b.os === "macos") {
    const sb = join(b.scratch ?? b.run, "policy.sb");
    writeFileSync(sb, seatbeltProfile(b), { mode: 0o600 });
    return ["/usr/bin/sandbox-exec", "-f", sb];
  }
  const vite = viteMounts(b);
  const before = join(b.run, "before");
  const reversed = b.audit && existsSync(join(b.run, "reverse-ok"));
  const broker = join(b.run, "broker");
  const registry = b.browser?.env.PLAYWRIGHT_BROWSERS_PATH;
  return [...linuxBase(), ...ro(installPaths(b.realHome)),
    ...(b.browser ? [...b.browser.readOnly.flatMap(p => ["--ro-bind", p, p]),
      ...Object.entries(b.browser.env).flatMap(([key, value]) => ["--setenv", key, value])] : []),
    ...(b.channels ?? []).flatMap(m => m.source ? ["--ro-bind", dirname(m.executable), dirname(m.executable), "--ro-bind", m.source, dirname(m.path)] : []),
    // Checks leave the run folder out, so Playwright's private registry inside it is bound on its own.
    ...(!checksOnly ? ["--ro-bind", b.run, b.run] : registry ? ["--ro-bind", registry, registry] : []), ...["home", "tmp"].map(name => join(b.scratch ?? b.run, name)).flatMap(p => ["--bind", p, p]),
    // Mask the directory, since each rotation replaces the file and its inode.
    ...(!checksOnly && existsSync(broker) ? ["--tmpfs", broker, "--remount-ro", broker] : []),
    ...(b.audit ? [] : ["--bind", b.work, b.work]),
    ...(b.ro ?? []).filter(p => !vite.has(p)).flatMap(p => ["--ro-bind", p, p]),
    ...(b.audit ? ro(b.rw ?? []) : (b.rw ?? []).flatMap((p) => ["--bind", p, p])),
    ...viteArgs(vite, checksOnly || b.audit),
    ...(reversed && b.vitestBin ? ["--ro-bind", join(b.run, "vitest-bin"), join(before, relative(b.work, b.vitestBin))] : []),
    ...(b.vitestBin ? ["--ro-bind", join(b.run, "vitest-bin"), b.vitestBin] : []),
    ...linuxIsolation, "--chdir", b.work];
}

const rand = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const escapeRe = (s: string) => s.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");

/** Proves the sandbox holds before anything runs in it: null when it does, else what went wrong. Every probe file has a
 *  fresh random name and only files this check created are removed. Pure in effect: it leaves nothing behind. */
export function confinementFault(b: Box, prefix: string[], tokenFile: string): string | null {
  let tag = rand();
  while ([join(b.realHome, ".fleet-sbx-" + tag), join(b.work, ".fleet-sbx-" + tag)].some(existsSync)) tag = rand(); // only names nothing holds yet
  const homeProbe = join(b.realHome, ".fleet-sbx-" + tag), runProbe = join(b.run, ".fleet-sbx-" + tag), workProbe = join(b.work, ".fleet-sbx-" + tag);
  const control = join(b.run, "home", ".fleet-control-" + tag), scratch = join(b.run, "tmp", ".fleet-scratch-" + tag);
  writeFileSync(control, "ok");
  const script = [
    'if cat "$1" >/dev/null 2>&1; then echo TOKEN_READ; fi',
    'if [ -r "$7/broker/grant" ]; then echo GRANT_READ; fi',
    '(: > "$2") 2>/dev/null; (: > "$3") 2>/dev/null', // in subshells: a failed redirect on ":" ends a POSIX shell
    'if (: > "$4") 2>/dev/null; then echo WORK_WROTE; fi',
    'if [ "$(cat "$5" 2>/dev/null)" = ok ]; then echo CONTROL_OK; fi',
    'if (: > "$6") 2>/dev/null; then echo SCRATCH_OK; fi',
    "exit 0",
  ].join("\n");
  const r = spawnSync(prefix[0]!, [...prefix.slice(1), "/bin/sh", "-c", script, "probe", tokenFile, homeProbe, runProbe, workProbe, control, scratch, b.run],
    { cwd: b.work, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }); // the PATH the launch uses, so the same sandbox binary is probed
  const out = r.stdout ?? "";
  const faults: string[] = [];
  if (r.error || r.status !== 0) faults.push("the sandbox probe did not run cleanly (" + (r.error?.message ?? "exit " + String(r.status ?? r.signal)) + (r.stderr ? ": " + String(r.stderr).trim().slice(0, 200) : "") + ")");
  if (!out.includes("CONTROL_OK")) faults.push("the positive control failed: the run's own home could not be read");
  if (!out.includes("SCRATCH_OK")) faults.push("the positive control failed: the run's tmp could not be written");
  if (existsSync(tokenFile) && out.includes("TOKEN_READ")) faults.push("the token file was readable");
  if (out.includes("GRANT_READ")) faults.push("the broker grant was readable");
  for (const [p, what] of [[homeProbe, "the home"], [runProbe, "the run folder"]] as const) if (existsSync(p)) { faults.push(what + " was writable"); try { unlinkSync(p); } catch { /* gone */ } }
  if (b.audit && out.includes("WORK_WROTE")) faults.push("the task folder was writable in an audit");
  if (!b.audit && !out.includes("WORK_WROTE")) faults.push("the positive control failed: the task folder could not be written in a build");
  for (const p of [workProbe, control, scratch]) { try { unlinkSync(p); } catch { /* absent */ } }
  return faults.length ? faults.join("; ") : null;
}

/** A missing URL denotes a coordinator route. Only the supervisor's local grant goes into the private file, never argv. */
export type McpEndpoint = { name: string; url?: string };
export function writeMcpConfig(run: string, servers?: McpEndpoint[], relay?: InferenceEndpoint): string | undefined {
  if (!servers?.length) return;
  const mcpServers: Record<string, object> = Object.create(null);
  for (const { name, url } of servers) {
    if (url) mcpServers[name] = { type: "http", url };
    else if (relay) mcpServers[name] = { type: "http", url: `${relay.url}/mcp/${name}`, headers: { "x-fleet-grant": relay.grant } };
  }
  if (!Object.keys(mcpServers).length) return;
  const file = join(run, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers }), { mode: 0o600 });
  return file;
}

/** Claude Code's arguments for one run. Only user settings load, from the run's fresh home, so no task-folder settings
 *  or hooks apply; an audit run has the edit tools off as well as a read-only folder. */
export function claudeArgs(spec: { model: string; effort: string }, audit: boolean, mcpConfig?: string): string[] {
  return ["-p", "--output-format", "stream-json", "--verbose", "--model", spec.model, "--effort", spec.effort,
    "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--setting-sources", "user",
    ...(mcpConfig ? ["--mcp-config", mcpConfig] : []),
    ...(audit ? ["--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit"] : [])];
}

type BrokerSpec = { port: number; cfAccount?: string };

/** The whole environment Claude gets: an allowlist, never the SSH login's. */
export function claudeEnv(run: string, token: string, from: NodeJS.ProcessEnv = process.env, broker?: BrokerSpec, inference?: InferenceEndpoint): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "LANG", "LC_ALL", "TERM", "USER", "LOGNAME", "SHELL"]) if (from[k]) env[k] = from[k]!;
  return { ...env, HOME: join(run, "home"), TMPDIR: join(run, "tmp"), CLAUDE_CONFIG_DIR: join(run, "home", ".claude"),
    CLAUDE_CODE_TMPDIR: join(run, "tmp"), CLAUDE_TMPDIR: join(run, "tmp"), // the Bash tool's own scratch, else /tmp/claude-<uid>, which the sandbox closes
    CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...(inference ? { FLEET_INFER_URL: inference.url, FLEET_INFER_GRANT: inference.grant } : {}),
    ...(broker && inference ? { FLEET_BROKER_URL: inference.url, FLEET_BROKER_GRANT: inference.grant,
      ...(broker.cfAccount ? { CF_ACCOUNT_ID: broker.cfAccount } : {}) } : {}) };
}

const START = "fleet-check-started-7f3a";
/** `only`: a rerun of just these test files, as the failed check's output named them. */
/** `touched`: paths besides the run's own folder that its tests cover, matched against testData `when`. */
export type CheckSpec = Recipe & { turboPin?: { name: string; config: string; packageConfig?: string; jsonc?: string }; cacheDirs?: { path: string; env?: string[]; args?: string[] }[]; scripts?: Record<string, unknown>; workers?: number; only?: string[]; touched?: string[] };
/** What a base rerun found: the failing files it reran on the base commit and those that failed there too, or why none ran.
 *  `notRun`: the files its output did not show running. `declined`: why the narrowed command was not run at all. */
export type BaseRerun = { commit: string; files: string[]; outcome: CheckResult["outcome"]; failing: string[]; ms: number; notRun?: string[]; declined?: string } | { skipped: string };
/** What a head rerun found: the files that passed alone on the base, rerun alone on the change, and those that failed there. */
export type HeadRerun = { files: string[]; outcome: CheckResult["outcome"]; failing: string[]; ms: number; notRun?: string[]; declined?: string } | { skipped: string };
/** `failing`: the test files a failed check's output named, `failingComplete` when they account for the whole failure.
 *  `preexisting`: failing files that failed on the base commit too, so they do not fail the change.
 *  `flaky`: failing files that passed alone both on the base and on the change, so they failed only under load.
 *  In a rerun of `only`: `ran` names those of its files the output showed running, and `declined` why none ran. */
export type CheckResult = { runner?: "turbo" | "direct"; applicable?: false; kind: CheckSpec["kind"]; script: string; dir?: string; partial?: boolean; outcome: "partial" | "pass" | "fail" | "timeout" | "missing" | "error" | "unsupported" | "skipped"; exit: number | null; ms: number; tail: string;
  changedScripts?: string[]; testData?: string;
  failing?: string[]; failingComplete?: boolean; identities?: Failing["identities"]; ran?: string[]; declined?: string; preexisting?: string[]; flaky?: string[]; baseRerun?: BaseRerun; headRerun?: HeadRerun;
  packages?: { runner?: CheckResult["runner"]; dir: string; outcome: CheckResult["outcome"]; exit: number | null; ms: number }[] };

/** The sandbox for Fleet's own checks: the agent's sandbox with the network closed, started in the task folder. */
export function checkPrefix(prefix: string[], dir: string): string[] {
  const i = prefix.lastIndexOf("--chdir");
  if (prefix[0] !== "bwrap" || i < 0) throw new Error("checks run only in the Linux sandbox");
  if (prefix.includes("--share-net")) throw new Error("checks cannot share the host network");
  return [...prefix.slice(0, i), "--unshare-net", "--chdir", dir];
}

/** The scripts the task folder's package.json defines (readManifest: never through a link the agent could have planted). */
function packageScripts(dir: string): Record<string, unknown> | null {
  const j = readManifest(dir);
  if (!j) return null;
  return j.scripts && typeof j.scripts === "object" ? j.scripts as Record<string, unknown> : {};
}

/** The task folder, resolved through any link the agent made, or null when it does not lie inside the worktree. */
function taskDir(work: string, sub: string): string | null {
  // The containment test uses real paths; the answer keeps the worktree's own path, which is what the sandbox binds.
  try { const w = realpathSync(work), d = realpathSync(join(work, sub)); return d === w ? work : d.startsWith(w + "/") ? join(work, d.slice(w.length + 1)) : null; }
  catch { return null; }
}

/**
 * Runs each configured check itself, after the agent, and returns its real outcome: a script the
 * package lacks is missing, a run past its timeout is timeout, and only exit 0 is pass. Never trusts the agent's word.
 */
type CheckOptions = { cwd: string; timeout: number; turboPrefix?: string };
export type CheckRunner = (cmd: string[], o: CheckOptions) => CheckRun | Promise<CheckRun>;
export type CheckRun = { status: number | null; timedOut: boolean; out: string; started?: boolean; turboRan?: boolean; failing?: Failing; ran?: string[] };

// Match executable diagnostics, not arbitrary test output such as "file not found".
function missingCommand(r: CheckRun, command: string) {
  if (r.timedOut || r.status === 0) return;
  const executable = /^(?:\w+=\S+\s+)*(?:exec\s+)?([\w@./+-]+)/.exec(command.trim())?.[1]?.slice(0, 120);
  const missing = /^[\w./-]*sh:\s*(?:(?:line )?\d+:\s*)?([\w@./+-]+): (?:command )?not found\s*$/m.exec(r.out)
    ?? /^([\w@./+-]+): command not found\s*$/m.exec(r.out)
    ?? /^(?:(?:error|bun|[\w./-]*sh): )?command not found: ([\w@./+-]+)\s*$/im.exec(r.out)
    ?? /^(?:\/usr\/bin\/)?env: ['‘]?([\w@./+-]+)['’]?: No such file or directory\s*$/m.exec(r.out)
    ?? /^(?:Error: )?spawn(?:Sync)? ([\w@./+-]+) ENOENT\b/m.exec(r.out);
  if (missing) return missing[1]!.slice(0, 120);
  const module = /^[\w./-]+: No module named ([\w.]+)\s*$/m.exec(r.out)?.[1];
  if (module && module === /^\S+\s+-m\s+([\w.]+)/.exec(command)?.[1]) return module.slice(0, 120);
  if (executable && r.out.split(/\r?\n/).some(line => line === executable + ": not found")) return executable;
  if (r.status === 127 || /^(?:error: )?command not found\s*$/im.test(r.out)) return executable ?? "command";
}

const NOT_NARROWED = "no vitest or jest call could be narrowed to the failing files";

function turboTask(work: string, dir: string, c: CheckSpec) {
  if (!c.turbo || c.only || !c.turboPin || !c.scripts || !c.cacheDirs?.length) return;
  const { name, config, packageConfig, jsonc } = c.turboPin;
  const pkg = readManifest(dir);
  if (typeof name !== "string" || !/^(?:@[\w.-]+\/)?[\w-][\w.-]*$/.test(name) || name.includes("...") || pkg?.name !== name) return;
  const scripts = c.scripts, checkout = (pkg.scripts ?? {}) as Record<string, unknown>;
  if (scriptsAsWritten(scripts, c.script, "", true).some(key => checkout[key] !== scripts[key])) return;
  if (readRecipe(join(work, "turbo.json")) !== config) return;
  try {
    if (dir !== work) for (const [file, pinned] of [["turbo.json", packageConfig], ["turbo.jsonc", jsonc]] as const) {
      const local = join(dir, file);
      if (pinned === undefined ? lstatSync(local, { throwIfNoEntry: false }) : readRecipe(local) !== pinned) return;
    }
    const bin = join(work, turboBin);
    accessSync(bin, constants.X_OK);
    if (!statSync(bin).isFile()) return;
    if (turboTasks(config, name, c.script)?.length) return turboStep(c.script, name, c.cacheDirs[0]!.path, c.workers, c.fresh);
  } catch { return; }
}

export async function runChecks(b: Box, prefix: string[], sub: string, checks: CheckSpec[], env: Record<string, string>,
  run: CheckRunner = (cmd, o) => spawnCheck(cmd, o, env),
  emit: (r: CheckResult) => void = () => {}, stop: () => boolean = () => false): Promise<CheckResult[]> {
  const blank = (c: CheckSpec, outcome: CheckResult["outcome"], tail = ""): CheckResult => ({ kind: c.kind, script: c.script, outcome, exit: null, ms: 0, tail });
  const all = (outcome: CheckResult["outcome"], tail: string) => checks.map((c) => { const r = blank(c, outcome, tail); emit(r); return r; });
  if (b.os !== "linux") return all("unsupported", "checks run only in the Linux sandbox");
  const dir = sub.split("/").includes("..") ? null : taskDir(b.work, sub);
  if (dir === null) return all("error", "task folder outside the worktree");
  const pre = checkPrefix(prefix, dir);
  // npm adds every node_modules/.bin from the package up to the repo root to PATH; Fleet does the same.
  const bins: string[] = [];
  for (let d = dir; ; d = dirname(d)) { bins.push(join(d, "node_modules", ".bin")); if (d === b.work || !d.startsWith(b.work + "/")) break; }
  // Descriptor 3 closes before any step can spoof the sandbox start signal.
  const launch = (sandbox: string[], path: string[], args: string[], options: CheckOptions) =>
    run([...sandbox, "/bin/sh", "-c", 'printf "%s\\n" ' + START + ' >&3 || exit 125; exec 3>&-; exec 2>&1; PATH="$1:$PATH"; export PATH; shift; for step in "$@"; do /bin/sh -c "$step" || exit $?; done', "sh", path.join(":"), ...args], options);

  const execute = async (c: CheckSpec): Promise<CheckResult> => {
    if (stop()) return blank(c, "error", "the run ended before this check started");
    if (c.caches && !c.cacheDirs && !c.turbo) return blank(c, "error", "missing prepared tool cache");
    const task = turboTask(b.work, dir, c);
    // The script run directly skips the steps Turbo runs before it, so its pass would not count.
    if (c.fresh && c.turbo && !task && !c.only) return blank(c, "error", "Turbo could not run this check");
    const turboPrefix = task ? c.turboPin!.name + ":" + c.script + ": " : undefined;
    let retryDirect = false;
    const caches = c.turbo && !task ? [] : c.cacheDirs ?? [];
    const mounts = caches.flatMap(({ path, env = [] }) =>
      ["--bind", path, path, ...env.flatMap(key => ["--setenv", key, path])]);
    const args = cacheArguments(caches).join(" ");
    // Pinned root and package checks can cover directories missing from the initial manifest scan.
    if (task || c.scope === "root" || c.package || b.packages?.length) {
      const dirs = new Set([b.work, dir, ...(c.when ?? []).map(pkg => verifyDir(b.work, pkg))]);
      const missing = [...dirs].filter(pkg => !b.packages?.includes(pkg) && existsSync(pkg));
      if (missing.length) {
        const extra = viteMounts({ ...b, packages: missing });
        makeMountPoints(b, extra);
        mounts.push(...viteArgs(extra, true));
      }
    }
    const t0 = Date.now();
    const unavailable = (reason: string): CheckResult => ({
      ...blank(c, "partial", "check unavailable: " + reason), partial: true, ms: Date.now() - t0,
    });
    const runSteps = async (steps: string[], command: string): Promise<CheckResult> => {
      let copies: ReturnType<typeof privateTestData>;
      try { copies = privateTestData(b.run, b.realHome, testDataFor(b.testData, [sub, ...(c.touched ?? [])])); }
      catch (error) { return { ...blank(c, "error", (error as Error).message), ms: Date.now() - t0, ...(error instanceof TestDataError && { testData: error.data }) }; }
      let r: CheckRun;
      const sandbox = task ? checkPrefix(prefix, b.work) : pre;
      try { r = await launch([...sandbox, ...mounts, ...copies.args], task ? bins.slice(-1) : bins, steps,
        { timeout: c.timeoutMs, cwd: task ? b.work : dir, ...(turboPrefix && { turboPrefix }) }); }
      finally { copies.remove(); }
      const started = r.started ?? r.out.includes(START);
      // Reported test failures count even at exit 0, which a pipe through tee can produce.
      const scan = failureScan(turboPrefix);
      if (!r.failing || !r.ran || (task && r.turboRan === undefined)) scan.push(r.out);
      const failing = r.failing ?? scan.result();
      retryDirect = !!task && started && !r.timedOut && r.status !== null && !(r.turboRan ?? scan.turboRan());
      const reportedFailure = failing?.files.length || failing?.unaccounted;
      const missing = missingCommand(turboPrefix ? { ...r, out: r.out.replaceAll(turboPrefix, "") } : r, command);
      // A runner can report the executable missing before a shell starts. A
      // failure to launch the sandbox itself must still surface as an error.
      // A test that shells out to a missing tool still fails with its test.
      if (missing && !reportedFailure && (started || (r.started === undefined && command.split(/\s+/, 1)[0] === missing)))
        return unavailable(missing + " not found");
      const outcome = r.timedOut ? "timeout" : !started || r.status === null ? "error"
        : r.status !== 0 || reportedFailure ? "fail" : "pass";
      return { ...blank(c, outcome, r.out.slice(-1500)), exit: r.timedOut || !started ? null : r.status, ms: Date.now() - t0,
        ...(failing?.files.length && { failing: failing.files, ...(failing.complete && { failingComplete: true }) }),
        ...(failing?.identities && { identities: failing.identities }),
        ...(c.only ? { ran: (r.ran ?? scan.ran()).filter(f => c.only!.includes(f)) } : task && { ran: r.ran ?? scan.ran() }) };
    };
    const declined = (reason: string): CheckResult => ({ ...blank(c, "error", reason), declined: reason });
    // `sh -n` only parses, so a narrowed command that would not parse is never run.
    const rerun = (narrowed: string[] | null, command: string) => {
      if (!narrowed) return declined(NOT_NARROWED);
      const broken = narrowed.map(step => spawnSync("/bin/sh", ["-n", "-c", step], { encoding: "utf8", env: {}, timeout: 10_000 })).find(r => r.status !== 0);
      return broken ? declined("the narrowed command is not valid shell: " + (broken.stderr || String(broken.error ?? "")).trim().slice(0, 300)) : runSteps(narrowed, command);
    };
    const scripts = c.scripts ?? packageScripts(dir);
    if (!scripts) return blank(c, "missing", "no readable package.json in " + sub);
    const body = scripts[c.script];
    if (typeof body !== "string" || !body.trim()) return blank(c, "missing", "package.json has no " + c.script + " script, or it is blank");
    if (args && !acceptsCacheArgs(body))
      return blank(c, "error", `Invalid cache args for ${c.script}: use a dedicated script with a single command and no trailing comment or separator`);
    // Run the pinned bodies directly. One sandbox keeps all hooks' /tmp shared,
    // while separate shells keep a hook's exit or comment from hiding the test.
    // Narrowing rejects quoted flags, so a rerun of the failing files runs uncached.
    if (c.only) {
      const result = await rerun(narrowSteps(scripts, checkSteps(scripts, c.script), c.only, c.workers ?? 1), body);
      return c.turbo ? { ...result, runner: "direct" } : result;
    }
    if (task) {
      const result = await runSteps([task], body);
      if (!retryDirect) return { ...result, runner: "turbo" };
      if (c.fresh) return { ...result, outcome: "error", runner: "turbo" };
      const left = c.timeoutMs - result.ms;
      if (left <= 0) return { ...blank(c, "timeout", "no time left for the pinned script"), ms: result.ms, runner: "turbo" };
      const direct = await execute({ ...c, turboPin: undefined, timeoutMs: left });
      return { ...direct, runner: "direct", ms: result.ms + direct.ms };
    }
    // A nested call left as written runs the checkout's own script, so it must still be the pinned one.
    if (c.scripts) {
      const checkout = packageScripts(dir) ?? {};
      const changed = scriptsAsWritten(scripts, c.script, args).filter(name => checkout[name] !== scripts[name]);
      // Running the edited script would let the change redefine its own test, so the unrun check fails rather than passing partially.
      if (changed.length) return { ...blank(c, "fail", `the change edits pinned test script ${changed.join(", ")}: ` +
        "a nested call runs it as written and cannot be expanded from the pinned version, so the check did not run"), ms: Date.now() - t0 };
    }
    const result = await runSteps(fullSteps(scripts, c.script, c.workers ?? 1, args), body);
    return c.turbo ? { ...result, runner: "direct" } : result;
  };
  const results: CheckResult[] = [];
  for (const c of checks) {
    const result = await execute(c);
    emit(result);
    results.push(result);
  }
  return results;
}

const checkPids = new Set<number>();
/** A lost lifeline or signal must stop every active shard before teardown. */
export function cancelCheck(): void {
  for (const pid of checkPids) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
  }
}
process.on("exit", cancelCheck);

/**
 * Runs one check with its output drained as it comes into bounded memory: the first 512 bytes and the last 3000, so a
 * verbose check can neither fill memory nor the disk, and the failing test files the whole stream names (failureScan).
 * stdout carries the merged stream in emission order; descriptor 3 carries only the start signal. The check's process
 * group is killed at its timeout.
 */
export function spawnCheck(cmd: string[], o: CheckOptions, env?: Record<string, string>, log?: string): Promise<CheckRun> {
  return new Promise((resolve) => {
    let head = "", tail = "", total = 0, started = false, timedOut = false, done = false;
    const scan = failureScan(o.turboPrefix), decoder = new TextDecoder();
    const take = (chunk: Buffer) => {
      if (log) appendFileSync(log, chunk);
      const t = chunk.toString("utf8");
      scan.push(decoder.decode(chunk, { stream: true }));
      if (head.length < 512) head += t.slice(0, 512 - head.length);
      total += t.length;
      tail = (tail + t).slice(-3000);
    };
    // Bun opens a stdio "pipe" past fd 2 as a socket it connects lazily, and under load that socket can be
    // closed or never attached when the check writes, so the signal is lost (EPIPE). Fd 3 is instead an
    // unlinked private file this function alone owns, which the check writes before its exit and Fleet reads after.
    let signal: number;
    try {
      const dir = mkdtempSync(join(tmpdir(), "fleet-check-"));
      try { signal = openSync(join(dir, "start"), constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
      finally { rmSync(dir, { recursive: true, force: true }); }
    } catch (e) { resolve({ status: null, timedOut: false, started: false, out: String(e).slice(0, 300) }); return; }
    let child;
    // Bun's Linux stdio socket cannot be reopened as /dev/stdout. Give the
    // check a pipe, keeping fd 3 and the exit status with the check itself.
    const argv = process.platform === "linux"
      ? ["/bin/bash", "-o", "pipefail", "-c", '"$@" | /bin/cat 3>&-', "fleet-check", ...cmd]
      : cmd;
    try { child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe", signal] }); }
    catch (e) { closeSync(signal); resolve({ status: null, timedOut: false, started: false, out: String(e).slice(0, 300) }); return; }
    const pid = child.pid;
    if (pid) checkPids.add(pid);
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    // Execution ends at exit. Draining inherited pipes must never turn a real exit into a timeout.
    const timer = setTimeout(() => {
      timedOut = true;
      if (pid) try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ }
    }, o.timeout);
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (pid) checkPids.delete(pid);
      child.stdout!.destroy();
      child.stderr!.destroy();
      const marker = Buffer.alloc(START.length);
      try { started = readSync(signal, marker, 0, marker.length, 0) === marker.length && marker.toString("utf8") === START; }
      finally { closeSync(signal); }
      resolve({ status: timedOut ? null : status, timedOut, started, out: total <= 3000 ? tail : head + "\n…\n" + tail,
        failing: scan.result(), ran: scan.ran(), ...(o.turboPrefix && { turboRan: scan.turboRan() }) });
    };
    // A descendant may hold stdout or stderr open after the exit. Bound the wait for them.
    const exited = (code: number | null) => {
      clearTimeout(timer);
      if (!done) grace ??= setTimeout(() => finish(code), 2000);
    };
    child.on("error", (e) => { take(Buffer.from(String(e))); finish(null); });
    child.on("exit", exited);
    child.on("close", finish);
  });
}

/** Writes the final message without following a link (the run folder is out of Claude's reach; this is the second lock). */
function writeFinal(dir: string, text: string): void {
  const fd = openSync(join(dir, "final.txt"), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

// Staging and submission can be separated by a coordinator outage. Start the
// agent budget at launch and share this one deadline with every future coordinator.
export function startAgentBudget(run: string, spec: { unit?: boolean; broker?: BrokerSpec; agentMs?: number; checks?: CheckSpec[] }) {
  if (!spec.unit && !spec.checks) return;
  if (!spec.agentMs) {
    if (spec.unit && spec.broker) throw new Error("missing brokered agent deadline");
    return;
  }
  const deadline = Date.now() + spec.agentMs;
  if (spec.unit && spec.broker) {
    writeFileSync(join(run, "broker", "deadline"), String(deadline), { mode: 0o600, flag: "wx" });
  }
  return deadline;
}

/** The check sandbox with a clean checkout of the base in the worktree's place, so the run's dependency trees and tool
 *  caches still sit at the same paths over it. */
export function basePrefix(prefix: string[], work: string, root: string): string[] {
  const i = prefix.findIndex((arg, j) => arg === "--bind" && prefix[j + 1] === work && prefix[j + 2] === work);
  if (i < 0) throw new Error("the check sandbox does not bind the worktree");
  return [...prefix.slice(0, i), "--bind", root, work, ...prefix.slice(i + 3)];
}

/** `checksOnly`: judge the change `git.base` makes over `git.checkBase`, with no agent. */
export type CheckJob = { prime?: boolean; checksOnly?: boolean; git?:{ key: string; base: string; checkBase?: string; defaultBranch?: string }; checks?: CheckSpec[]; limits?: CheckLimits;
  unit?: boolean; caps?: import("../lib/run-caps").RunCaps; runId?: string; testData?: TestData[] };

/** Installs the dependencies the agent's resolved manifests and lockfile name, outside the sandbox, as staging did. */
export async function reinstallDeps(box: Box, timeout = 2_400_000) {
  const script = join(box.run, REINSTALL_FILE);
  if (!existsSync(script)) return;
  // The installer reads these files outside the sandbox, so none may be a link the agent planted.
  const linked = spawnSync("find", [box.work, "(", "-name", "node_modules", "-o", "-name", ".git", ")", "-prune", "-o",
    "(", "-name", "package.json", "-o", "-name", "package-lock.json", "-o", "-name", ".npmrc", ")", "!", "-type", "f", "-print"], { encoding: "utf8" });
  if (linked.status !== 0 || linked.stdout.trim()) throw new Error("reinstalling dependencies refused: a manifest, lockfile or .npmrc is not a regular file");
  const r = await spawnCheck(["/bin/sh", script], { cwd: box.run, timeout });
  if (r.status !== 0) throw new Error(`reinstalling the resolved dependencies ${r.timedOut ? "timed out" : "failed"}: ${r.out.trim().slice(-300)}`);
  // The fresh node_modules lacks the cache mount points the check sandbox binds over it.
  makeMountPoints(box, viteMounts(box));
}

/** One package's own output, before check results combine packages and cut their tails. */
export type CheckPart = { script: string; dir: string; tail: string };

export async function judgeBranch(box: Box, prefix: string[], spec: CheckJob, runner?: CheckRunner) {
  const parts: CheckPart[] = [];
  let scope: ScopeFacts | undefined;
  const fresh = spec.checks?.map(c => ({ ...c, fresh: true as const, timeoutMs: Math.max(c.timeoutMs, c.coldTimeoutMs ?? 0) }));
  const checks = await postRunChecks(box, prefix, { ...spec, checks: fresh }, () => false, () => {}, runner,
    { part: part => parts.push(part), facts: facts => { scope = facts; } });
  return { checks, parts, scope };
}

type ChecksOnly = { part: (part: CheckPart) => void; facts: (facts: ScopeFacts) => void };

export async function postRunChecks(box: Box, prefix: string[], spec: CheckJob, stop: () => boolean, say: (event: object) => void, runner?: CheckRunner, only?: ChecksOnly) {
  if (!spec.checks || box.audit) return;
  const { run, realHome } = box;
  // On Linux the check sandbox mounts its own tmpfs /tmp; a disk TMPDIR makes SQLite-heavy suites wait on fsync (~18x slower).
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(run, "home"), TMPDIR: box.os === "linux" ? "/tmp" : join(run, "tmp"),
    LANG: process.env.LANG ?? "C.UTF-8", CI: "true", BUN_OPTIONS: "--no-env-file",
    npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  const checks: CheckResult[] = [];
  let waitLeft = workerWaitMs;
  try {
    // The coordinator ships its own lock implementation beside the supervisor.
    const { tryKernelLock } = await import(join(run, "KernelLockHandle.ts")) as typeof import("../../TOOLS/lib/KernelLockHandle");
    const limits = { ...spec.limits };
    if (spec.unit || spec.caps) {
      if (!spec.caps) throw new Error("Missing unit caps for checks");
      // unitArgv verified these caps before starting this supervisor and its check children.
      const { checkCapacity } = await import(join(run, "run-caps.ts")) as typeof import("../lib/run-caps");
      limits.capacity = checkCapacity(spec.caps);
    }
    await reinstallDeps(box);
    if (spec.prime && !runner) runner = (cmd, o) => spawnCheck(cmd, o, env, join(run, "check.log"));
    const checked = { ...box, testData: spec.testData };
    await agentChecks({ run, realHome, prime: spec.prime, git: spec.git, checks: spec.checks, limits, testData: spec.testData,
      runIn: async (sub, c) => {
        let out = "";
        const kept: CheckRunner | undefined = only && (async (cmd, o) => {
          const ran = await (runner ? runner(cmd, o) : spawnCheck(cmd, o, env));
          out = ran.out;
          return ran;
        });
        const result = (await runChecks(checked, prefix, sub, [c], env, kept ?? runner, undefined, stop))[0]!;
        only?.part({ script: c.script, dir: sub, tail: out });
        // A launched check that fails has an exit code. Without one it refused to run an edited pinned script.
        return only && result.outcome === "fail" && result.exit === null ? { ...result, outcome: "error" } : result;
      },
      onFacts: only?.facts,
      onBase: async (root, sub, c) => (await runChecks(checked, basePrefix(prefix, box.work, root), sub, [c], env, runner, undefined, stop))[0]!,
      reserve: (slots, exclusive, launch) => {
        const queued = Date.now();
        return withWorkers(realHome, { ...limits, workers: slots }, tryKernelLock, queued + waitLeft, stop, async () => {
          waitLeft -= Date.now() - queued;
          await launch();
        }, exclusive);
      },
      emit: check => { checks.push(check); say({ type: "fleet.check", check }); } });
  } catch (error) {
    checks.push({ kind: "test", script: "verification", outcome: "error", exit: null,
      ms: 0, tail: String(error).slice(0, 300) });
  }
  say({ type: "fleet.checks", checks });
  return checks;
}

export async function prime(spec: CheckJob) {
  const realHome = realpathSync(homedir()), run = realpathSync(process.cwd());
  writeFileSync(join(run, "play.pid"), String(process.pid));
  const { path, ...extra } = runExtras(realHome, run);
  const box: Box = { os: "linux", realHome, run, work: join(run, "work"), audit: false, ...extra };
  prepareViteMounts(box);
  if (path.length) process.env.PATH = [...path, process.env.PATH ?? ""].join(":");
  const results = spec.checksOnly ? await judgeBranch(box, sandboxPrefix(box, true), spec)
    : await postRunChecks(box, sandboxPrefix(box, true), { ...spec, prime: true }, () => false, () => {});
  console.log(JSON.stringify(results));
}

async function main() {
  const dir = process.argv[2];
  const spec = JSON.parse(dir ? readFileSync(join(dir, "spec.json"), "utf8") : "{}") as CheckJob & { verifyVite?: { packageDir: string; dirs: string[] }; model?: string; effort?: string; sandbox?: string; title?: string; group?: string; agentMs?: number; account?: string; broker?: BrokerSpec; mcpServers?: McpEndpoint[] };
  if (spec.prime || spec.checksOnly) {
    if ((process.platform !== "linux" && !process.env.FLEET_TEST_ANY_OS) || !spec.unit || !spec.caps) throw new Error("a run without an agent needs a capped Linux unit");
    return prime(spec);
  }
  if (!dir || !spec.model || !spec.effort || !spec.sandbox) { console.error("claude-play: needs a run dir and a model, effort and sandbox"); process.exit(2); }
  if (spec.broker && process.platform === "darwin") { console.error("claude-play: --broker requires Linux and cannot run on macOS"); process.exit(2); }
  if (!["read-only", "workspace-write"].includes(spec.sandbox)) { console.error("claude-play: sandbox " + spec.sandbox + " is not allowed"); process.exit(2); }
  // Resolved paths, because Seatbelt matches the real path and a symlinked component would make every allow miss.
  const realHome = realpathSync(homedir()), run = realpathSync(dir), work = join(run, "work");
  writeFileSync(join(run, "play.pid"), String(process.pid)); // fleet clean keeps a run whose supervisor is alive
  const { path, ...extra } = runExtras(realHome, run);
  const box: Box = { os: process.platform === "darwin" ? "macos" : "linux", realHome, run, work, audit: spec.sandbox === "read-only", ...extra };
  if (spec.verifyVite) prepareVerification(box, spec.verifyVite);
  prepareViteMounts(box);
  if (path.length) process.env.PATH = [...path, process.env.PATH ?? ""].join(":");
  const account = spec.account ?? "default";
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(account)) { console.error("claude-play: bad account name"); process.exit(2); }
  const tokenFile = account === "default" ? join(realHome, ".config", "fleet", "claude-oauth-token") : join(realHome, ".config", "fleet", "claude-tokens", account);
  let held;
  try { held = takeCredential(run, "claude", account); } catch (e) { console.error("claude-play: " + (e as Error).message); process.exit(2); }
  if (!held && !existsSync(tokenFile)) { console.error(`claude-play: no Claude sign-in for account ${account}: the spec carries none and this machine has no token file`); process.exit(3); }
  const token = held?.lane === "claude" ? held.token : readFileSync(tokenFile, "utf8").trim();
  const prefix = sandboxPrefix(box);
  const fault = confinementFault(box, prefix, tokenFile);
  if (fault) { console.error("claude-play: the sandbox does not hold (" + fault + "); Claude did not start"); process.exit(3); }

  const agentDeadline = startAgentBudget(run, spec);
  const inference = box.os === "linux" ? startInferenceEndpoint(prefix, claudeEnv(run, token),
    spec.broker && { run, port: spec.broker.port, deadline: spec.unit ? agentDeadline : undefined }) : undefined;
  const mcpConfig = writeMcpConfig(run, spec.mcpServers, spec.broker && inference);
  // Made before the agent starts and after every exit that would leave them behind.
  const dataEnv = verificationData(box, spec.testData);
  const uncontrolled = controlRun(box, sandboxPrefix, dataEnv, () => Math.min(600_000, agentDeadline ? agentDeadline - Date.now() : Infinity),
    event => process.stdout.write(JSON.stringify(event) + "\n"));
  if (uncontrolled) {
    inference?.stop();
    removeCopies(dataEnv.FLEET_TEST_DATA);
    console.error("claude-play: " + uncontrolled);
    process.exit(3);
  }
  const testLimits = spec.caps ? (await import(join(run, "run-caps.ts")) as typeof import("../lib/run-caps")).testWorkerEnv(spec.caps) : {};
  const child = spawn(prefix[0]!, [...prefix.slice(1), "claude", ...claudeArgs({ model: spec.model, effort: spec.effort }, box.audit, mcpConfig)], {
    cwd: work, env: { ...claudeEnv(dir, token, process.env, spec.broker, inference), ...testLimits, ...dataEnv }, detached: true, stdio: [openSync(join(dir, "prompt.txt"), "r"), "pipe", "inherit"],
  });
  child.once("exit", () => inference?.stop());
  let buf = "", final: string | null = null;
  // The agent keeps its own deadline; the check budget the coordinator added is for the checks only.
  let agentTimedOut = false, agentDone = false;
  const agentTimer = agentDeadline ? setTimeout(() => {
    if (agentDone) return;
    agentTimedOut = true;
    // Written before anything else, so a handback over a fresh connection sees it even if this one drops.
    try { writeFileSync(join(run, "agent-timeout"), String(Date.now())); } catch { /* the stdout marker still goes */ }
    try { process.kill(-child.pid!, "SIGTERM"); } catch { /* gone */ }
    setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* gone */ } }, 5_000).unref();
  }, Math.max(0, agentDeadline - Date.now())) : null;
  agentTimer?.unref();
  // The Rex view (F19): a copy of the event stream it reads, and a session that shows it. Neither can stop the run (ISC-236).
  const NOFOLLOW_APPEND = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
  let viewFd = -1;
  try { viewFd = openSync(join(dir, "events.jsonl"), NOFOLLOW_APPEND, 0o600); } catch { /* no view, same run */ }
  if (existsSync(join(dir, "view.ts"))) {
    try { spawn(process.execPath, [join(dir, "view.ts"), "open", dir, spec.title ?? "", spec.group ?? "", "claude-code"], { stdio: "ignore", detached: true }).unref(); } catch { /* no view */ }
  }
  const markEnded = (code: number) => {
    try { const fd = openSync(join(dir, "ended"), NOFOLLOW_APPEND, 0o600); writeSync(fd, String(code)); closeSync(fd); } catch { /* no view */ }
  };
  child.stdout!.on("data", (b: Buffer) => {
    process.stdout.write(b);
    if (viewFd >= 0) { try { writeSync(viewFd, b); } catch { viewFd = -1; } }
    buf += b.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      try { const ev = JSON.parse(line) as { type?: string; result?: string }; if (ev.type === "result" && typeof ev.result === "string") final = ev.result; } catch { /* not a JSON line */ }
    }
  });
  const killGroup = (sig: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ }
    // A descendant that left the group (setsid) is caught by the run folder in its arguments; bubblewrap's pid namespace covers Linux.
    // Never this supervisor itself, whose own arguments name the run folder too.
    if (!spec.unit && sig === "SIGKILL") {
      // The run folder exactly, ended by a slash, a space or the end, so a sibling run whose id starts the same is never matched.
      const found = spawnSync("pgrep", ["-f", escapeRe(dir) + "(/|[[:space:]]|$)"], { encoding: "utf8" }).stdout ?? "";
      for (const pid of found.split(/\s+/).map(Number).filter((p) => p > 1 && p !== process.pid && p !== process.ppid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    }
  };
  const LOST_GRACE_MS = Number(process.env.FLEET_WORKER_LOST_GRACE_MS ?? 60_000);
  const removeRunDir = () => {
    const open = (p: string) => { try { if (!lstatSync(p).isDirectory()) return; chmodSync(p, 0o700); for (const n of readdirSync(p)) open(join(p, n)); } catch { /* gone */ } };
    open(dir);
    const repos = join(realHome, "fleet-repos");
    try { for (const n of readdirSync(repos)) if (n.endsWith(".git")) spawnSync("git", ["-C", join(repos, n), "worktree", "remove", "--force", join(dir, "work")], { stdio: "ignore" }); } catch { /* no repos */ }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* fleet clean sweeps it */ }
    try { for (const n of readdirSync(repos)) if (n.endsWith(".git")) spawnSync("git", ["-C", join(repos, n), "worktree", "prune"], { stdio: "ignore" }); } catch { /* no repos */ }
  };
  let ending = false, removeRun = false, exitCode = 0;
  const end = (code: number, lost: boolean) => {
    if (lost && !spec.unit) removeRun = true;
    if (ending) return;
    ending = true; exitCode = code;
    inference?.stop();
    cancelCheck();
    if (final !== null && !lost) { try { writeFinal(dir, final); } catch (e) { console.error("claude-play: could not write the final message: " + String(e)); } }
    markEnded(code);
    killGroup("SIGTERM");
    setTimeout(() => { killGroup("SIGKILL"); removeCopies(dataEnv.FLEET_TEST_DATA); if (!removeRun) process.exit(exitCode); setTimeout(() => { removeRunDir(); process.exit(exitCode); }, LOST_GRACE_MS); }, 2000);
  };
  if (!spec.unit) {
    process.stdin.on("end", () => end(137, true));
    process.stdout.on("error", () => end(137, true));
    process.stdin.resume();
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => end(143, true));
  }
  child.on("error", (e) => { console.error("claude-play: claude did not start: " + e.message); end(127, false); });
  // The close event waits for the streams to drain, so a late result line still reaches final.txt.
  child.on("close", async (code, signal) => {
    // The agent is done: its deadline no longer applies, so a long check phase can never mark a finished agent timed out.
    agentDone = true;
    if (agentTimer) clearTimeout(agentTimer);
    if (signal) writeFileSync(join(run, "agent-signal"), signal);
    // Fleet's own checks, after the agent's patch is saved and before the run ends, with no token in reach (the env has none).
    if (!ending && !signal && !agentTimedOut && !box.audit && spec.checks) {
      const say = (o: object) => { const line = JSON.stringify({ ...o, run: spec.runId }) + "\n"; try { process.stdout.write(line); } catch { end(137, true); } if (viewFd >= 0) { try { writeSync(viewFd, line); } catch { viewFd = -1; } } };
      await postRunChecks(box, sandboxPrefix(box, true), spec, () => ending, say);
    }
    // A timed-out agent's half-done tree is never handed back as a build; the coordinator reads this before collecting.
    if (agentTimedOut) {
      const line = JSON.stringify({ type: "fleet.agent.timeout", run: spec.runId }) + "\n";
      try { process.stdout.write(line); } catch { end(137, true); }
    }
    end(code ?? 1, false);
  });
}

if (import.meta.main) await main();
