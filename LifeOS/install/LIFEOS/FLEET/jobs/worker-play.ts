/**
 * What a fleet box runs for one codex worker run (Fleet ISA F11). Copied into the run folder by lib/worker.ts and run by
 * the box's own bun; it imports nothing but node builtins.
 *
 *   bun play.ts <runDir> '<{"model","effort","sandbox","net","deny"}>'
 *
 * It starts codex in <runDir>/work with the brief on its stdin and a scratch codex home (<runDir>/codexhome, holding only a
 * link to the box's own login), and passes codex's event stream straight through. stdin is the lifeline: the coordinator
 * holds it open, so when the SSH connection closes, stdin ends and codex's whole process group is killed.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const [dir, specJson] = process.argv.slice(2);
const spec = JSON.parse(specJson ?? "{}") as { model?: string; effort?: string; sandbox?: string; title?: string; group?: string; net?: string; deny?: { home?: string[]; abs?: string[] } };
if (!dir || !spec.model || !spec.effort || !spec.sandbox) { console.error("worker-play: needs a run dir and a model, effort and sandbox"); process.exit(2); }
if (!["read-only", "workspace-write"].includes(spec.sandbox)) { console.error(`worker-play: sandbox ${spec.sandbox} is not allowed`); process.exit(2); }
const net = spec.net ?? "off";
if (net !== "off" && net !== "local") { console.error(`worker-play: net ${net} is not allowed`); process.exit(2); }

/**
 * The run's permissions, as codex `-c` overrides (Fleet ISA ISC-1118): the same kind of profile a run on the
 * coordinator gets (TOOLS/CodexProgress.ts permissionArgs), built here because every path in it is this box's. The
 * profile's name is made for this run, so no config file on the box can have widened it, and `--strict-config` stops
 * the run when the box's codex does not understand a key. A read-only run reads the task, supervisor and runtime
 * and writes only its own temp folder. A build extends codex's workspace profile. Both are kept from the paths the coordinator named (`deny`,
 * joined to this box's home) and from dotenv files, and the network is off unless the coordinator asked for loopback
 * (`net: "local"`: codex's own proxy with no domain allowed).
 *
 * Dotenv files: a read-only run is denied them by pattern (the whole home folder on a Mac; the task folder on Linux,
 * where the sandbox finds a pattern's files by walking the folder). A pattern also stops a run removing or renaming
 * folders inside it, which a build must do, so a build's are named one by one from the task folder as the run starts.
 */
const fail = (why: string): never => { console.error(`worker-play: ${why}`); process.exit(2); };
const real = (p: string): string => { try { return realpathSync(p); } catch { return p; } };
const under = (p: string, root: string): boolean => p === root || p.startsWith(`${root}/`);
const runDir = real(dir), work = join(runDir, "work"), mac = process.platform === "darwin";
const boxHome = real(process.env.HOME || homedir());
const buildRun = spec.sandbox === "workspace-write";
// On a Mac the home folder's dotenv pattern would cover a temp folder kept in the run folder, and a test's own .env
// fixture must stay readable, so the temp folder goes outside the home folder and is removed when this process ends.
const hostTmp = real(tmpdir());
const tmp = mac ? mkdtempSync(join(under(hostTmp, boxHome) ? "/private/tmp" : hostTmp, "lifeos-fleet-run-")) : join(runDir, "tmp");
mkdirSync(tmp, { recursive: true, mode: 0o700 });
if (!under(tmp, runDir)) process.on("exit", () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* the system's own temp sweep takes it */ } });
const denied = new Set<string>();
const claudeRoot = process.env.CLAUDE_CONFIG_DIR?.startsWith("/") ? process.env.CLAUDE_CONFIG_DIR : null;
for (const rel of spec.deny?.home ?? []) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.split("/").includes("..")) fail(`deny entry ${String(rel)} is not a path under the home folder`);
  denied.add(join(boxHome, rel)); denied.add(real(join(boxHome, rel)));
  // A box whose Claude Code config lives elsewhere keeps the same files there.
  if (claudeRoot && rel.startsWith(".claude/")) { const moved = join(claudeRoot, rel.slice(".claude/".length)); denied.add(moved); denied.add(real(moved)); }
}
for (const abs of spec.deny?.abs ?? []) {
  if (typeof abs !== "string" || !abs.startsWith("/")) fail(`deny entry ${String(abs)} is not an absolute path`);
  denied.add(abs); denied.add(real(abs));
}
if (denied.size === 0) fail("needs the list of credential stores the run may not read");
// The sign-in file itself, wherever the scratch home's link and the box's own lead.
for (const signIn of [join(dir, "codexhome", "auth.json"), join(boxHome, ".codex", "auth.json")]) if (existsSync(signIn)) denied.add(real(signIn));
// A path inside a folder that is already denied adds nothing, and on Linux it stops the sandbox starting: bwrap cannot
// put a file into a folder it has just masked.
for (const p of [...denied]) if ([...denied].some((o) => o !== p && under(p, o))) denied.delete(p);
const tableSafe = (p: string): string => { if (!p.startsWith("/") || /["\\\n*?[\]]/.test(p)) fail(`path ${p} cannot go in a permissions table`); return p; };
for (const p of [runDir, boxHome, tmp, ...denied]) tableSafe(p);
// With the proxy on, a config file could allow it a domain: the scratch home holds only the sign-in link, and a
// machine-wide one is read whatever the home.
const machineWide = ["/etc/codex/config.toml", "/etc/codex/managed_config.toml", "/etc/codex/requirements.toml"].find((p) => existsSync(p));
if (net === "local" && existsSync(join(dir, "codexhome", "config.toml"))) fail("a run with loopback found a config file in its codex home");
if (net === "local" && machineWide) fail(`a run with loopback is refused while ${machineWide} exists: a machine-wide codex config can allow the run's proxy a domain`);
/** The dotenv files under `root`, nearest first, links and `.git` and `node_modules` left alone; `.env.example` and its kind are in git to be read. */
const dotenvFiles = (root: string, maxDirs = 20000): string[] => {
  const out: string[] = [], queue = [root];
  for (let i = 0; i < queue.length && i < maxDirs; i++) {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(queue[i]!, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules") queue.push(join(queue[i]!, e.name)); }
      else if ((e.name === ".env" || e.name.startsWith(".env.")) && !/\.(example|sample|template|dist)$/.test(e.name)) out.push(join(queue[i]!, e.name));
    }
  }
  return out;
};
const profile = `lifeos_${buildRun ? "bw" : "ro"}_${randomBytes(12).toString("hex")}`;
const table = new Map<string, string>(); // each path once: a repeated key makes codex reject the whole table
const put = (path: string, rule: string): void => { if (!table.has(path)) table.set(path, rule); };
put(tmp, "write");
for (const p of denied) put(p, "deny");
if (buildRun) {
  for (const f of [...dotenvFiles(work), ...dotenvFiles(boxHome, 1)]) for (const p of new Set([f, real(f)])) put(tableSafe(p), "deny");
  // codex's own protection of these is lost when the task folder sits inside another writable folder.
  for (const meta of [".git", ".codex", ".agents"]) if (existsSync(join(work, meta))) put(tableSafe(join(work, meta)), "read");
}
else {
  put(":minimal", "read");
  if (real(work) !== work) fail("the task directory must not be a symlink");
  // Runtime installations, excluding package-manager data directories.
  const runtime = mac
    ? ["/Library/Developer/CommandLineTools", ...["/opt/homebrew", "/usr/local"].flatMap((base) => ["bin", "Cellar", "opt"].map((p) => join(base, p)))]
    : ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/usr/bin", "/usr/sbin", "/usr/lib", "/usr/lib64", "/usr/libexec",
      "/usr/share", "/usr/local/bin", "/usr/local/lib", "/etc/ld.so.cache", "/etc/alternatives", "/etc/localtime"];
  const tools = [process.execPath, join(boxHome, ".bun", "bin"), join(boxHome, ".local", "bin"),
    join(boxHome, ".bun", "install", "global", "node_modules", "@openai")];
  // context/ holds the copies of the Constitution and the Preferences this run carries (Fleet ISC-1128).
  for (const p of [work, join(runDir, "play.ts"), join(runDir, "view.ts"), join(runDir, "context"), ...runtime, ...tools]) {
    if (!existsSync(p)) continue;
    // A link to a file (Ubuntu's /etc/localtime) is never a read root on Linux: bwrap has nowhere to create it and refuses the
    // whole run. Its target is read through the real path alone.
    const fileLink = !mac && lstatSync(p).isSymbolicLink() && !lstatSync(real(p)).isDirectory();
    for (const path of new Set(fileLink ? [real(p)] : [p, real(p)])) {
      if (path === "/" || under(boxHome, path)) fail(`read root ${p} reaches outside the runtime or task`);
      put(tableSafe(path), "read");
    }
  }
  for (const root of mac && under(work, boxHome) ? [boxHome] : mac ? [boxHome, work] : [work]) {
    // In a pattern codex also reads {a,b} as alternatives, so a root with a brace would miss its own folder.
    if (/[{}]/.test(root)) fail(`cannot deny the dotenv files under ${root}: its name holds pattern characters`);
    put(`${root}/**/.env`, "deny"); put(`${root}/**/.env.*`, "deny");
  }
}
const permission = [
  "-c", `default_permissions="${profile}"`, ...(buildRun ? ["-c", `permissions.${profile}.extends=":workspace"`] : []),
  "-c", `permissions.${profile}.filesystem={${[...table].map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`).join(",")}}`,
  "-c", net === "local" ? `permissions.${profile}.network={enabled=true,mode="limited",allow_local_binding=true}` : `permissions.${profile}.network={enabled=false}`,
  ...(net === "local" ? ["-c", "features.network_proxy=true"] : []),
];

// An allowlist, never the SSH login's whole environment: codex runs commands for a remote brief, so no credential the
// login happens to export reaches them (claude-play's claudeEnv holds Claude to the same rule). The box's own
// subscription login rides the scratch codex home, never a key from the environment.
const env: Record<string, string> = { CODEX_HOME: join(dir, "codexhome") };
for (const k of ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TMPDIR", "SSL_CERT_FILE", "SSL_CERT_DIR"]) if (process.env[k]) env[k] = process.env[k]!;
// The run's own temp folder (zsh takes heredoc temp files from TMPPREFIX), and a bun that skips the dotenv files it may not read.
Object.assign(env, { TMPDIR: tmp, TMPPREFIX: join(tmp, "zsh"), BUN_OPTIONS: "--no-env-file" });
// The profile is only a request: a machine-wide codex requirements file can make codex fall back to a wider one with
// no more than a warning. So one command runs under the same request first and tries a credential store this box has
// and a folder the run may not write. A read-only profile must also block a regular file outside the task.
// If any of these checks reports a leak, or the command cannot run, the run does not start.
const PROBE = [
  'o="$1"; r="$2"; w="$3"',
  'if [ -n "$r" ]; then if [ -d "$r" ]; then ls "$r" >/dev/null 2>&1 && echo LIFEOS_READ_LEAK; else head -c 1 "$r" >/dev/null 2>&1 && echo LIFEOS_READ_LEAK; fi; fi',
  'if [ -n "$o" ]; then head -c 1 "$o" >/dev/null 2>&1 && echo LIFEOS_SCOPE_LEAK; fi',
  'if [ -n "$w" ]; then f="$w/.lifeos-profile-probe-$$"; (: > "$f") 2>/dev/null && { rm -f "$f"; echo LIFEOS_WRITE_LEAK; }; fi',
  'if command -v curl >/dev/null 2>&1; then curl -sS -m 4 -o /dev/null https://example.com >/dev/null 2>&1 && echo LIFEOS_NET_LEAK; fi',
  'echo "LIFEOS_PROBE_RAN r=${r:+1} w=${w:+1}"',
].join("\n");
const mustNotRead = [...denied].find((p) => existsSync(p)) ?? "", mustNotWrite = buildRun ? boxHome : work;
// The paths go as arguments, never in the environment, which a codex config can strip.
const outsideScope = buildRun ? "" : join(runDir, "prompt.txt");
const probed = spawnSync("codex", ["sandbox", ...permission, "--", "/bin/sh", "-c", PROBE, "lifeos-probe", outsideScope, mustNotRead, mustNotWrite], { cwd: work, encoding: "utf8", timeout: 30_000, env });
const probeOut = String(probed.stdout ?? "").split("\n");
if (probed.status !== 0 || !probeOut.includes(`LIFEOS_PROBE_RAN r=${mustNotRead ? "1" : ""} w=1`)) fail(`the run's permissions could not be checked: ${(String(probed.stderr ?? "").trim().split("\n").pop() || probed.error?.message || "codex sandbox did not run the check").slice(0, 200)}`);
if (probeOut.includes("LIFEOS_READ_LEAK")) fail(`the run's permissions did not take effect: ${mustNotRead} is readable under them`);
if (probeOut.includes("LIFEOS_SCOPE_LEAK")) fail("the run's permissions did not take effect: the brief is readable outside the task folder");
if (probeOut.includes("LIFEOS_WRITE_LEAK")) fail(`the run's permissions did not take effect: ${mustNotWrite} is writable under them`);
if (probeOut.includes("LIFEOS_NET_LEAK")) fail("the run's permissions did not take effect: an address off this machine answered under them");
const child = spawn("codex", ["exec", "--model", spec.model, "-c", `model_reasoning_effort=${spec.effort}`, ...permission, "--strict-config",
  "--skip-git-repo-check", "--cd", work, "--json", "-o", join(dir, "final.txt"), "-"], {
  cwd: work, env, detached: true, stdio: [openSync(join(dir, "prompt.txt"), "r"), "pipe", "inherit"],
});
// The Rex view (F19): a copy of the event stream it reads, and a session that shows it. Neither can stop the run (ISC-236).
const NOFOLLOW_APPEND = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW;
let viewFd = -1;
try { viewFd = openSync(join(dir, "events.jsonl"), NOFOLLOW_APPEND, 0o600); } catch { /* no view, same run */ }
child.stdout!.on("data", (b: Buffer) => {
  process.stdout.write(b);
  if (viewFd >= 0) { try { writeSync(viewFd, b); } catch { viewFd = -1; } }
});
if (existsSync(join(dir, "view.ts"))) {
  try { spawn(process.execPath, [join(dir, "view.ts"), "open", dir, spec.title ?? "", spec.group ?? "", "codex"], { stdio: "ignore", detached: true }).unref(); } catch { /* no view */ }
}
const markEnded = (code: number) => {
  try { const fd = openSync(join(dir, "ended"), NOFOLLOW_APPEND, 0o600); writeSync(fd, String(code)); closeSync(fd); } catch { /* no view */ }
};
const killGroup = (sig: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, sig); } catch { /* gone */ } };
/** How long a run whose coordinator vanished waits for it to come back and collect, before removing itself. */
const LOST_GRACE_MS = Number(process.env.FLEET_WORKER_LOST_GRACE_MS ?? 60_000);
/** Removes the run folder, making read-only folders inside it writable first so nothing is left. */
function removeRunDir(): void {
  const open = (p: string) => {
    try {
      const st = lstatSync(p);
      if (!st.isDirectory()) return;
      chmodSync(p, 0o700);
      for (const n of readdirSync(p)) open(join(p, n));
    } catch { /* gone */ }
  };
  open(dir!);
  try { rmSync(dir!, { recursive: true, force: true }); } catch { /* fleet clean sweeps it */ }
}
/**
 * Ends the run: whatever is left in codex's group (a server it started, a grandchild that ignored TERM) is killed, then
 * the process exits. When the coordinator is gone, nothing will collect the run, so after a grace period the run folder
 * is removed too (Fleet ISC-14); a loss that arrives while ending still upgrades to removal.
 */
let ending = false, removeRun = false, exitCode = 0;
const end = (code: number, lostConnection: boolean) => {
  if (lostConnection) removeRun = true;
  if (ending) return;
  ending = true; exitCode = code;
  markEnded(code);
  killGroup("SIGTERM");
  setTimeout(() => {
    killGroup("SIGKILL");
    if (!removeRun) process.exit(exitCode);
    setTimeout(() => { removeRunDir(); process.exit(exitCode); }, LOST_GRACE_MS);
  }, 2000);
};
process.stdin.on("end", () => end(137, true));
process.stdin.resume();
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => end(143, true));
child.on("error", (e) => { console.error(`worker-play: codex did not start: ${e.message}`); end(127, false); });
child.on("exit", (code, signal) => end(code ?? (signal ? 128 : 1), false));
