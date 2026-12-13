/**
 * What a fleet box runs for one Claude Code worker run (Fleet ISA F16, ISC-125, ISC-126). Copied into the run folder by
 * lib/worker.ts and run by the box's own bun; it imports nothing but node builtins.
 *
 *   bun play.ts <runDir> '<{"model","effort","sandbox"}>'
 *
 * Claude Code has no sandbox of its own that covers every tool, so the whole process runs inside the OS's: Seatbelt on
 * macOS, bubblewrap on Linux. Reads are deny-by-default in both (release review 85592197, 88ea7551): the run sees the
 * system's programs and libraries, certificates and resolver config, the CLI's own install and the run folder, and nothing
 * else of the machine (no other home path, no /Users/Shared, no /opt/homebrew/etc or var). Inside the run folder Claude can
 * write only work/ (build runs), home/ and tmp/.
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
 * Claude only through its environment (an accepted risk, Fleet ISA Decisions 2026-11-28). stdin is the lifeline.
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type Box = { os: "macos" | "linux"; realHome: string; run: string; work: string; audit: boolean };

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
export function seatbeltProfile(b: Pick<Box, "audit" | "realHome" | "run" | "work">): string {
  const lit = (p: string) => '"' + p.replace(/[\\"]/g, "\\$&") + '"'; // a home path with a quote or backslash stays one string
  const sub = (ps: string[]) => ps.map((p) => "(subpath " + lit(p) + ")").join(" ");
  const one = (ps: string[]) => ps.map((p) => "(literal " + lit(p) + ")").join(" ");
  const installs = installPaths(b.realHome);
  const home = join(b.run, "home"), tmp = join(b.run, "tmp");
  const stat = [...new Set([...installs, b.run].flatMap(ancestors).concat(["/etc", "/var", "/tmp", "/private", "/private/var", "/private/etc"]))];
  const exec = ["/usr", "/bin", "/sbin", "/System", "/Library/Apple", "/Library/Developer/CommandLineTools", "/opt/homebrew", ...installs];
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-exec process-fork)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    "(allow sysctl-read)",
    "(allow file-read* " + one(MACOS_READ_LITERALS) + ' (regex #"^/dev/fd/") ' + sub(MACOS_READ_SUBPATHS) + " " + sub(installs) + " (subpath " + lit(b.run) + "))",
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
  "/etc/crypto-policies", "/etc/gitconfig"];

/** The command prefix that puts a process in the box's sandbox. The Seatbelt policy is written into the run folder.
 *  On Linux the root is an empty tmpfs (bubblewrap's default with no bind of /) and only the set above, the CLI install,
 *  the run folder and a private /tmp are put into it. */
export function sandboxPrefix(b: Box): string[] {
  if (b.os === "macos") {
    const sb = join(b.run, "policy.sb");
    writeFileSync(sb, seatbeltProfile(b), { mode: 0o600 });
    return ["/usr/bin/sandbox-exec", "-f", sb];
  }
  const ro = (ps: string[]) => ps.flatMap((p) => ["--ro-bind-try", p, p]);
  return ["bwrap", ...ro(LINUX_RO_SYSTEM), ...ro(LINUX_RO_ETC), "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", ...ro(installPaths(b.realHome)),
    "--ro-bind", b.run, b.run, "--bind", join(b.run, "home"), join(b.run, "home"), "--bind", join(b.run, "tmp"), join(b.run, "tmp"),
    ...(b.audit ? [] : ["--bind", b.work, b.work]),
    "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--die-with-parent", "--new-session", "--chdir", b.work];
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
    '(: > "$2") 2>/dev/null; (: > "$3") 2>/dev/null', // in subshells: a failed redirect on ":" ends a POSIX shell
    'if (: > "$4") 2>/dev/null; then echo WORK_WROTE; fi',
    'if [ "$(cat "$5" 2>/dev/null)" = ok ]; then echo CONTROL_OK; fi',
    'if (: > "$6") 2>/dev/null; then echo SCRATCH_OK; fi',
    "exit 0",
  ].join("\n");
  const r = spawnSync(prefix[0]!, [...prefix.slice(1), "/bin/sh", "-c", script, "probe", tokenFile, homeProbe, runProbe, workProbe, control, scratch],
    { cwd: b.work, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } }); // the PATH the launch uses, so the same sandbox binary is probed
  const out = r.stdout ?? "";
  const faults: string[] = [];
  if (r.error || r.status !== 0) faults.push("the sandbox probe did not run cleanly (" + (r.error?.message ?? "exit " + String(r.status ?? r.signal)) + (r.stderr ? ": " + String(r.stderr).trim().slice(0, 200) : "") + ")");
  if (!out.includes("CONTROL_OK")) faults.push("the positive control failed: the run's own home could not be read");
  if (!out.includes("SCRATCH_OK")) faults.push("the positive control failed: the run's tmp could not be written");
  if (existsSync(tokenFile) && out.includes("TOKEN_READ")) faults.push("the token file was readable");
  for (const [p, what] of [[homeProbe, "the home"], [runProbe, "the run folder"]] as const) if (existsSync(p)) { faults.push(what + " was writable"); try { unlinkSync(p); } catch { /* gone */ } }
  if (b.audit && out.includes("WORK_WROTE")) faults.push("the task folder was writable in an audit");
  if (!b.audit && !out.includes("WORK_WROTE")) faults.push("the positive control failed: the task folder could not be written in a build");
  for (const p of [workProbe, control, scratch]) { try { unlinkSync(p); } catch { /* absent */ } }
  return faults.length ? faults.join("; ") : null;
}

/** Claude Code's arguments for one run. Only user settings load, from the run's fresh home, so no task-folder settings
 *  or hooks apply; an audit run has the edit tools off as well as a read-only folder. */
export function claudeArgs(spec: { model: string; effort: string }, audit: boolean): string[] {
  return ["-p", "--output-format", "stream-json", "--verbose", "--model", spec.model, "--effort", spec.effort,
    "--permission-mode", "bypassPermissions", "--strict-mcp-config", "--setting-sources", "user",
    ...(audit ? ["--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit"] : [])];
}

/** The whole environment Claude gets: an allowlist, never the SSH login's. */
export function claudeEnv(run: string, token: string, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "LANG", "LC_ALL", "TERM", "USER", "LOGNAME", "SHELL"]) if (from[k]) env[k] = from[k]!;
  return { ...env, HOME: join(run, "home"), TMPDIR: join(run, "tmp"), CLAUDE_CONFIG_DIR: join(run, "home", ".claude"),
    CLAUDE_CODE_TMPDIR: join(run, "tmp"), CLAUDE_TMPDIR: join(run, "tmp"), // the Bash tool's own scratch, else /tmp/claude-<uid>, which the sandbox closes
    CLAUDE_CODE_OAUTH_TOKEN: token, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
}

/** Writes the final message without following a link (the run folder is out of Claude's reach; this is the second lock). */
function writeFinal(dir: string, text: string): void {
  const fd = openSync(join(dir, "final.txt"), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, text); } finally { closeSync(fd); }
}

function main(): void {
  const [dir, specJson] = process.argv.slice(2);
  const spec = JSON.parse(specJson ?? "{}") as { model?: string; effort?: string; sandbox?: string; title?: string; group?: string };
  if (!dir || !spec.model || !spec.effort || !spec.sandbox) { console.error("claude-play: needs a run dir and a model, effort and sandbox"); process.exit(2); }
  if (!["read-only", "workspace-write"].includes(spec.sandbox)) { console.error("claude-play: sandbox " + spec.sandbox + " is not allowed"); process.exit(2); }
  // Resolved paths, because Seatbelt matches the real path and a symlinked component would make every allow miss.
  const realHome = realpathSync(homedir()), run = realpathSync(dir), work = join(run, "work");
  const box: Box = { os: process.platform === "darwin" ? "macos" : "linux", realHome, run, work, audit: spec.sandbox === "read-only" };
  const tokenFile = join(realHome, ".config", "fleet", "claude-oauth-token");
  if (!existsSync(tokenFile)) { console.error("claude-play: this machine has no Claude token; run fleet signin"); process.exit(3); }
  const token = readFileSync(tokenFile, "utf8").trim();
  const prefix = sandboxPrefix(box);
  const fault = confinementFault(box, prefix, tokenFile);
  if (fault) { console.error("claude-play: the sandbox does not hold (" + fault + "); Claude did not start"); process.exit(3); }

  const child = spawn(prefix[0]!, [...prefix.slice(1), "claude", ...claudeArgs({ model: spec.model, effort: spec.effort }, box.audit)], {
    cwd: work, env: claudeEnv(dir, token), detached: true, stdio: [openSync(join(dir, "prompt.txt"), "r"), "pipe", "inherit"],
  });
  let buf = "", final: string | null = null;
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
    if (sig === "SIGKILL") {
      // The run folder exactly, ended by a slash, a space or the end, so a sibling run whose id starts the same is never matched.
      const found = spawnSync("pgrep", ["-f", escapeRe(dir) + "(/|[[:space:]]|$)"], { encoding: "utf8" }).stdout ?? "";
      for (const pid of found.split(/\s+/).map(Number).filter((p) => p > 1 && p !== process.pid && p !== process.ppid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    }
  };
  const LOST_GRACE_MS = Number(process.env.FLEET_WORKER_LOST_GRACE_MS ?? 60_000);
  const removeRunDir = () => {
    const open = (p: string) => { try { if (!lstatSync(p).isDirectory()) return; chmodSync(p, 0o700); for (const n of readdirSync(p)) open(join(p, n)); } catch { /* gone */ } };
    open(dir); try { rmSync(dir, { recursive: true, force: true }); } catch { /* fleet clean sweeps it */ }
  };
  let ending = false, removeRun = false, exitCode = 0;
  const end = (code: number, lost: boolean) => {
    if (lost) removeRun = true;
    if (ending) return;
    ending = true; exitCode = code;
    if (final !== null && !lost) { try { writeFinal(dir, final); } catch (e) { console.error("claude-play: could not write the final message: " + String(e)); } }
    markEnded(code);
    killGroup("SIGTERM");
    setTimeout(() => { killGroup("SIGKILL"); if (!removeRun) process.exit(exitCode); setTimeout(() => { removeRunDir(); process.exit(exitCode); }, LOST_GRACE_MS); }, 2000);
  };
  process.stdin.on("end", () => end(137, true));
  process.stdin.resume();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => end(143, true));
  child.on("error", (e) => { console.error("claude-play: claude did not start: " + e.message); end(127, false); });
  // The close event waits for the streams to drain, so a late result line still reaches final.txt.
  child.on("close", (code, signal) => end(code ?? (signal ? 128 : 1), false));
}

if (import.meta.main) main();
