#!/usr/bin/env bun
/**
 * ViewportHost: runs a Viewport.ts check in a Fleet machine's own test browser (Fleet ISA F17, ISC-225..227).
 *
 *   bun skills/Interceptor/Tools/Viewport.ts check --host <machine>
 *   bun skills/Interceptor/Tools/Viewport.ts shot http://localhost:31337/work --out /tmp/work.png --host <machine>
 *   bun skills/Interceptor/Tools/Viewport.ts probe http://localhost:31337/today --widths 390 --expr 'innerWidth' --host <machine>
 *
 * <machine> is a Fleet roster name other than the coordinator. One ssh connection carries the whole run:
 * - The tool goes in on its standard input: Viewport.ts bundled into one file, with the two preflight scripts beside it.
 *   The run folder on the machine is removed when the run ends, whatever the outcome.
 * - The machine's test browser runs only for the run: Fleet's own start (lib/browser.ts) brings it up headless on the
 *   fleet profile before the tool starts, and the exit trap stops it. When the start finds Interceptor or the browser
 *   missing, `fleet install <machine>` runs here and the run is tried once more, so a missing piece is installed, never
 *   reported as a finding.
 * - A page on this machine's loopback (localhost, 127.0.0.1, [::1]) is reached through a reverse forward of its port on
 *   that same connection, bound to the machine's own loopback, and the URL is rewritten to 127.0.0.1 on that port. The
 *   forward lives exactly as long as the connection, and the connection is closed in a finally block on every exit path
 *   (a failure, a timeout or a signal included), so no forward outlives its check. Pulse stays bound to loopback here and
 *   is never on the LAN.
 * - The rest of the connection's standard input stays open as the run's lifeline: when it closes, the machine-side
 *   Viewport gets SIGTERM and puts its test window back, as it does on any signal.
 * - Screenshots come back on the same connection, in one tar with the run's stdout and exit code, and are written where
 *   --out asked, here.
 * - Runs sent to one machine take turns through a lock here (host-<machine>.lock), because they share the forwarded
 *   port; the machine-side Viewport also holds that machine's own test-window lock. Runs sent to two machines go at once.
 * - Nothing here starts or drives a browser on this machine: a check sent to a machine never lands on the coordinator's
 *   test window.
 *
 * Exit: the machine-side Viewport's own exit code (Viewport.help.md), or 2 usage (unknown or self machine, a port below
 * 1024), 3 the machine could not be reached or the forward not bound, 4 another run held the machine past the wait,
 * 5 the run sent back no result, 20 to 28 the machine's test browser did not start (BROWSER_EXIT in Fleet's lib/browser.ts:
 * 20, 21 and 28 a missing piece, or a browser skiff that would not start, that `fleet install` could not put right).
 */
import { constants as fsConstants, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { lifeosDir, loadRoster, rosterFile } from "../../../LIFEOS/FLEET/lib/roster.ts";
import { beginUse } from "../../../LIFEOS/FLEET/lib/use.ts";
import { BROWSER_EXIT, browserRunSh, FLEET_CONTEXT_NAME, skiffRunSh } from "../../../LIFEOS/FLEET/lib/browser.ts";
import { FLEET_PATH } from "../../../LIFEOS/FLEET/lib/probe.ts";
import { shQuote } from "../../../LIFEOS/FLEET/lib/skiff.ts";
import type { Machine } from "../../../LIFEOS/FLEET/lib/types.ts";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant.ts";

/** The context id a fleet test browser's Interceptor extension carries (Fleet's lib/browser.ts names it at each start). */
export const FLEET_CONTEXT_ID = FLEET_CONTEXT_NAME;
/**
 * The CSS px height a phone width gets on a Fleet machine (Fleet ISA ISC-245). A phone width is reached by zooming the
 * test window 3.7x at 390, which scales the window's page height down with it (757 px became 205); the machine's own
 * Viewport therefore makes its headless window as tall as this needs at each phone width and puts it back. About an
 * iPhone's screen, and over the 800 px the criterion asks for.
 */
export const FLEET_PHONE_HEIGHT = 844;
/** The environment a machine-side Viewport run gets: the fleet context, the devices, and the phone height. */
export function hostEnv(devices: string): Record<string, string> {
  return {
    INTERCEPTOR_TEST_CONTEXT_ID: FLEET_CONTEXT_ID,
    INTERCEPTOR_VIEWPORT_DEVICES: devices,
    INTERCEPTOR_VIEWPORT_PHONE_HEIGHT: String(FLEET_PHONE_HEIGHT),
    // The machine runs the check itself: it never reads the caller's wish to send runs elsewhere (ISC-266).
    INTERCEPTOR_VIEWPORT_HOST: "",
  };
}
/** The start codes that mean the browser did not come up this time, which a second start usually puts right: it exited, did not connect, or showed an unclear context. */
const TRANSIENT_START: ReadonlySet<number> = new Set([BROWSER_EXIT.exited, BROWSER_EXIT.noConnect, BROWSER_EXIT.unclear]);
/** What the machine-side Viewport prints when the browser it started has no connected context by the time the run reads it. */
const NO_CONTEXT = "no browser contexts connected";
/** The start codes that mean a piece of the Fleet install is missing on the machine. */
const MISSING_PIECE: ReadonlySet<number> = new Set([BROWSER_EXIT.noInterceptor, BROWSER_EXIT.noBrowser, BROWSER_EXIT.noSkiff]);
const VERBS = new Set(["check", "devices", "probe", "shot"]);
/** Flags whose value may be a local @file the machine cannot read: its text goes over instead. */
const FILE_FLAGS = new Set(["--expr", "--before"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const LOCK_WAIT_MS = Number(process.env.VIEWPORT_LOCK_WAIT_MS ?? 180_000);
/** A run that has not ended after this long is stopped, and its connection with it. */
const RUN_TIMEOUT_MS = Number(process.env.VIEWPORT_HOST_TIMEOUT_MS ?? 600_000);
/** Stands in the planned args where the machine-side --out folder goes. */
export const OUT_MARK = "@@viewport-out@@/";

export class HostError extends Error {
  /** `machine`: the machine could not take the run at all (unreachable, busy, no answer), never that the page failed. */
  constructor(message: string, readonly exit: number, readonly machine = false) { super(message); }
}

/** One run: the args the machine runs, the loopback ports it forwards, and where --out lands here. */
export interface Plan {
  verb: string;
  args: string[];
  forwards: number[];
  /** The --out path here, absolute, for shot. */
  out?: string;
}

/**
 * A loopback URL gets its port forwarded and its host made 127.0.0.1, so it never resolves to an address the forward
 * does not bind. Any other URL goes as it is: the machine reaches it itself. Pure.
 */
export function rewriteUrl(raw: string): { url: string; port?: number } {
  let u: URL;
  try { u = new URL(raw); } catch { throw new HostError(`"${raw}" is not a URL`, 2); }
  if (!/^https?:$/.test(u.protocol) || !LOOPBACK.has(u.hostname)) return { url: raw };
  const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
  if (port < 1024) throw new HostError(`${raw}: port ${port} is below 1024, which only root may bind on the machine; serve the page on a higher port`, 2);
  u.hostname = "127.0.0.1";
  return { url: u.toString(), port };
}

/** Turns the Viewport args given here into the run a machine makes. Reads only the @files the args name. */
export function planArgs(argv: string[], cwd = process.cwd(), read: (p: string) => string = (p) => readFileSync(p, "utf8")): Plan {
  const verb = argv[0] ?? "";
  if (!VERBS.has(verb)) throw new HostError(`--host runs check, devices, probe or shot; got "${verb}"`, 2);
  const args: string[] = [verb];
  const forwards = new Set<number>();
  let out: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (i === 1 && (verb === "probe" || verb === "shot") && !a.startsWith("--")) {
      const r = rewriteUrl(a);
      if (r.port) forwards.add(r.port);
      args.push(r.url);
      continue;
    }
    if (a === "--host") throw new HostError("--host given twice", 2);
    if (a === "--out") {
      const v = argv[++i];
      if (!v) throw new HostError("--out needs a path", 2);
      out = resolve(cwd, v);
      args.push("--out", OUT_MARK + basename(out));
      continue;
    }
    if (FILE_FLAGS.has(a)) {
      const v = argv[++i];
      if (v === undefined) throw new HostError(`${a} needs a value`, 2);
      args.push(a, v.startsWith("@") ? read(resolve(cwd, v.slice(1))) : v);
      continue;
    }
    args.push(a);
  }
  if (verb === "shot" && !out) throw new HostError("shot needs --out", 2);
  return { verb, args, forwards: [...forwards].sort((x, y) => x - y), ...(out ? { out } : {}) };
}

/** The named roster machine, refused when it is unknown or the coordinator itself. */
export function machineFor(name: string, roster = rosterFile()): Machine {
  const machines = loadRoster(roster).machines;
  const m = machines.find((x) => x.name === name);
  if (!m) throw new HostError(`no Fleet machine named "${name}" (enrolled: ${machines.map((x) => x.name).join(", ") || "none"})`, 2);
  if (m.self) throw new HostError(`${name} is this machine: run Viewport.ts without --host`, 2);
  return m;
}

/**
 * The ssh argv: Fleet's key-only options (lib/roster.ts sshTransport) without ClearAllForwardings, plus one reverse
 * forward per port, each bound to the machine's loopback; ExitOnForwardFailure makes a port it cannot bind a failure.
 */
export function sshArgv(m: Machine, forwards: number[], command: string, ssh = "ssh"): string[] {
  for (const p of forwards) invariant(Number.isInteger(p) && p >= 1024 && p <= 65535, `forward port ${p} out of range`);
  return [ssh, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
    "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ExitOnForwardFailure=yes",
    // Its own connection, never a shared master: a forward on a master would outlive this run.
    "-o", "ControlMaster=no", "-o", "ControlPath=none",
    ...forwards.flatMap((p) => ["-R", `127.0.0.1:${p}:127.0.0.1:${p}`]), m.ssh, command];
}

/**
 * The machine-side script: reads exactly the payload's bytes from stdin, unpacks the tool, runs it in the background
 * with the run's environment while a watcher holds the rest of stdin (when the connection closes, the tool gets
 * SIGTERM), then writes one tar (stdout, exit, out/) to stdout. The trap removes the run folder on every exit.
 */
/** The args as one quoted shell line, with --out mapped into the run folder the variable names. */
export function quotedArgs(plan: Plan, runVar: string): string {
  return plan.args.map((a) => a.startsWith(OUT_MARK) ? `"$${runVar}/out/"${shQuote(a.slice(OUT_MARK.length))}` : shQuote(a)).join(" ");
}

/**
 * The script a browser skiff runs (Fleet's lib/browser.ts skiffRunSh): unpack the tool, start the skiff's own browser,
 * run the tool against it, stop the browser, and send stdout, the exit code and the shots back as one tar. Each forwarded
 * port is relayed from the skiff's own loopback to the machine's, where the forward is bound, so the page is still asked
 * for as 127.0.0.1 and a server that refuses any other Host name (Pulse does) serves it. The machine's address is the one
 * the guest itself holds for it (guestHostLookup), found at run time, so no host name is written into the script.
 */
export function skiffInner(plan: Plan, envs: string): string {
  return [
    "set -u",
    'PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"; export PATH',
    'R=$(mktemp -d) || exit 70',
    'mkdir "$R/tool" "$R/out" && tar -xf "${VH_TOOL:-/tmp/vh-tool.tar}" -C "$R/tool" || exit 71',
    ...(plan.forwards.length ? [guestHostLookup("VH_HOST")] : []),
    ...plan.forwards.map((p) => `socat TCP-LISTEN:${p},bind=127.0.0.1,fork,reuseaddr TCP:"$VH_HOST":${p} < /dev/null > /dev/null 2>&1 &`),
    browserRunSh(),
    "fleet_browser_start < /dev/null; up=$?",
    'if [ "$up" -ne 0 ]; then : > "$R/stdout"; echo "$up" > "$R/exit"; else ' + `${envs} bun "$R/tool/Viewport.js" ${quotedArgs(plan, "R")} > "$R/stdout"; echo $? > "$R/exit"; fleet_browser_stop; fi`,
    'tar -cf - -C "$R" stdout exit out',
  ].join("\n");
}

/** Exit code of a skiff that cannot find the machine's address, so the forwarded ports cannot be relayed. */
export const NO_GUEST_HOST_EXIT = 72;

/**
 * Shell that sets `variable` to the machine's address as the Lima guest knows it: the address its own /etc/hosts gives
 * the host entry Lima writes there (the host name under Lima's own domain), else the guest's default gateway, which under
 * Lima's user-mode network is the machine. Exits NO_GUEST_HOST_EXIT when neither gives an IPv4 address.
 */
export function guestHostLookup(variable: string, hostsFile = "/etc/hosts"): string {
  invariant(/^[A-Z_][A-Z0-9_]*$/.test(variable), `bad variable name ${variable}`);
  const ipv4 = "'^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$'";
  return [
    `${variable}=$(awk '$1 !~ /^#/ { for (i = 2; i <= NF; i++) if ($i ~ /^host[.]lima[.]/) { print $1; exit } }' ${shQuote(hostsFile)} 2>/dev/null)`,
    `printf '%s' "$${variable}" | grep -Eq ${ipv4} || ${variable}=$(ip -4 route show default 2>/dev/null | awk '$1 == "default" && $2 == "via" { print $3; exit }')`,
    `printf '%s' "$${variable}" | grep -Eq ${ipv4} || { echo "viewport: the skiff found no address for the machine (no Lima host entry, no default gateway)" >&2; exit ${NO_GUEST_HOST_EXIT}; }`,
  ].join("\n");
}

export function remoteScript(plan: Plan, payloadBytes: number, env: Record<string, string>): string {
  invariant(Number.isInteger(payloadBytes) && payloadBytes > 0, "empty payload");
  const quoted = quotedArgs(plan, "RUN");
  const envs = Object.entries(env).map(([k, v]) => { invariant(/^[A-Z_][A-Z0-9_]*$/.test(k), `bad env name ${k}`); return `${k}=${shQuote(v)}`; }).join(" ");
  return [
    "set -u",
    `PATH=${FLEET_PATH}; export PATH`,
    browserRunSh(),
    skiffRunSh(),
    `FB_INNER=${shQuote(skiffInner(plan, envs))}`,
    'RUN=$(mktemp -d "${TMPDIR:-/tmp}/viewport-host.XXXXXX") || exit 70',
    'child=""',
    // On any exit the run's own work is ended first, its children included (a VM step still under way), so nothing it
    // started can land after the cleanup.
    "trap 'if [ -n \"$child\" ]; then pkill -TERM -P \"$child\" 2>/dev/null; kill -TERM \"$child\" 2>/dev/null; wait \"$child\" 2>/dev/null; fi; fleet_browser_stop; fleet_skiff_strike; rm -rf \"$RUN\"' EXIT",
    "trap 'exit 129' HUP INT TERM",
    'mkdir "$RUN/tool" "$RUN/out"',
    "exec 3<&0",
    `head -c ${payloadBytes} > "$RUN/tool.tar" && tar -xf "$RUN/tool.tar" -C "$RUN/tool" || exit 71`,
    // The browser is up for this run only. A start that fails sends its code back as the run's exit, with no tool run.
    // Its own browser first; what the start said is shown only when the run does not go on to a skiff.
    'fleet_browser_start < /dev/null 2> "$RUN/start.err"; up=$?',
    // No browser of its own and a browser base built: the run goes to a skiff cloned from it, struck on every exit.
    `if { [ "$up" -eq ${BROWSER_EXIT.noInterceptor} ] || [ "$up" -eq ${BROWSER_EXIT.noBrowser} ]; } && fleet_skiff_ready; then`,
    '  FS_NAME="skiff-b$(date +%s)$$"; : > "$RUN/stdout"',
    '  fleet_skiff_run "$RUN" "$FB_INNER" &',
    "else",
    '  cat "$RUN/start.err" >&2',
    '  if [ "$up" -ne 0 ]; then : > "$RUN/stdout"; echo "$up" > "$RUN/exit"; tar -cf - -C "$RUN" stdout exit out; exit 0; fi',
    `  ${envs} bun "$RUN/tool/Viewport.js" ${quoted} > "$RUN/stdout" &`,
    "fi",
    "child=$!",
    // An async list's stdin is /dev/null unless it is redirected, so the watcher reads the connection through fd 3.
    '( cat <&3 > /dev/null; pkill -TERM -P "$child" 2>/dev/null; kill -TERM "$child" 2>/dev/null ) 2>/dev/null &',
    // The skiff writes the exit code the tool gave inside it; the direct run's is the tool's own.
    'wait "$child"; e=$?; child=""',
    'if [ -n "$FS_NAME" ] && [ -s "$RUN/exit" ] && [ ! -L "$RUN/exit" ]; then :; else rm -f "$RUN/exit"; echo "$e" > "$RUN/exit"; fi',
    'tar -cf - -C "$RUN" stdout exit out',
  ].join("\n");
}

/** Viewport.ts bundled into one file, with the preflight scripts it calls beside it, as a tar. */
export async function buildPayload(tools = import.meta.dir): Promise<Uint8Array> {
  const built = await Bun.build({ entrypoints: [join(tools, "Viewport.ts")], target: "bun", format: "esm" });
  if (!built.success || built.outputs.length !== 1) throw new HostError(`could not bundle Viewport.ts: ${built.logs.map(String).join("; ").slice(0, 400)}`, 5);
  const stage = mkdtempSync(join(tmpdir(), "viewport-host-stage-"));
  try {
    await Bun.write(join(stage, "Viewport.js"), await built.outputs[0]!.text());
    for (const f of ["PreflightIsolation.sh", "PinTestWindow.sh"]) copyFileSync(join(tools, f), join(stage, f));
    // No macOS extended attributes in the tar: a Linux machine's tar warns on each one it does not know.
    const t = Bun.spawnSync(["tar", "--no-xattrs", "-cf", "-", "-C", stage, "."], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COPYFILE_DISABLE: "1" } });
    if (t.exitCode !== 0) throw new HostError(`tar of the payload failed: ${t.stderr.toString().slice(0, 200)}`, 5);
    return new Uint8Array(t.stdout);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A lock file that names no process this long is garbage from a crash, never a lock another run is about to fill in. */
const LOCK_GARBAGE_MS = 5000;

/**
 * One run at a time per machine, here. A lock whose holder has died is taken over. Returns the release.
 * The lock file is made whole before it exists under its name (written to a private file, then linked into place), so a
 * run that reads it never sees it empty and never takes a live lock for a dead one: an empty file read as "no holder"
 * let two runs onto one machine, and the second one's browser start ended the first one's browser.
 */
export async function hostLock(name: string, dir: string, waitMs = LOCK_WAIT_MS): Promise<() => void> {
  invariant(/^[a-z0-9-]+$/.test(name), `machine name ${name} is not a roster label`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `host-${name}.lock`);
  const mine = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(mine, String(process.pid));
      try { linkSync(mine, path); } finally { unlinkSync(mine); }
      return () => { try { if (readFileSync(path, "utf8").trim() === String(process.pid)) unlinkSync(path); } catch { /* gone */ } };
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      let seen = "";
      try { seen = readFileSync(path, "utf8").trim(); } catch { continue; }
      const holder = Number(seen);
      let alive = false;
      try { if (holder > 0) { process.kill(holder, 0); alive = true; } } catch { /* dead */ }
      // A file naming no process is garbage only once it has sat that way a while.
      if (!(holder > 0)) { try { alive = Date.now() - statSync(path).mtimeMs < LOCK_GARBAGE_MS; } catch { continue; } }
      // Taken over only while it still says what was read: another waiter may have taken it over first.
      if (!alive) { try { if (readFileSync(path, "utf8").trim() === seen) unlinkSync(path); } catch { /* raced */ } continue; }
      if (Date.now() >= deadline) throw new HostError(`another run (pid ${holder}) is checking on ${name}; runs on one machine take turns`, 4, true);
      await sleep(250);
    }
  }
}

export interface HostDeps {
  roster?: string;
  /** How long to wait for a machine another run is using (default VIEWPORT_LOCK_WAIT_MS); 0 gives up at once. */
  lockWaitMs?: number;
  /** Where a run's own notes go (default stderr); a fleet run holds them until it knows which machine answered. */
  note?: (s: string) => void;
  /** `--host fleet` only: a comma list that narrows and orders the machines tried (INTERCEPTOR_VIEWPORT_FLEET). */
  fleet?: string;
  lockDir?: string;
  /** The ssh program; tests pass a stand-in. */
  ssh?: string;
  payload?: Uint8Array;
  timeoutMs?: number;
  /** Pause before a browser that did not come up is started once more; tests shorten it. */
  retryPauseMs?: number;
  /** The machine-side run's environment: the test context id and the devices. */
  env?: Record<string, string>;
  log?: (s: string) => void;
}

export interface HostResult { exit: number; stdout: string; saved: string[] }

/** Stops an ssh child and waits for it: SIGTERM, then SIGKILL after 3 s. Its forwards end with it. */
async function stop(p: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (p.exitCode !== null || p.signalCode !== null) return;
  p.kill("SIGTERM");
  const done = await Promise.race([p.exited.then(() => true), sleep(3000).then(() => false)]);
  if (!done) { p.kill("SIGKILL"); await p.exited; }
}

/** Runs one Viewport verb on a machine. The connection, and every forward on it, is closed before this returns or throws. */
export async function runOnHost(name: string, argv: string[], deps: HostDeps = {}): Promise<HostResult> {
  const log = deps.log ?? ((s: string) => { process.stderr.write(s); });
  const m = machineFor(name, deps.roster ?? rosterFile());
  const plan = planArgs(argv);
  const payload = deps.payload ?? await buildPayload();
  const env = deps.env ?? { INTERCEPTOR_TEST_CONTEXT_ID: FLEET_CONTEXT_ID, INTERCEPTOR_VIEWPORT_HOST: "" };
  const timeoutMs = deps.timeoutMs ?? RUN_TIMEOUT_MS;
  const release = await hostLock(m.name, deps.lockDir ?? join(homedir(), ".local", "share", "interceptor", "viewport-locks"), deps.lockWaitMs);
  let child: ReturnType<typeof Bun.spawn> | undefined;
  const onSignal = () => { if (child) child.kill("SIGTERM"); release(); process.exit(130); };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    for (const p of plan.forwards) (deps.note ?? log)(`[Viewport] ${m.name}: its 127.0.0.1:${p} forwards to this machine's 127.0.0.1:${p} for this run only\n`);
    const command = `sh -c ${shQuote(remoteScript(plan, payload.byteLength, env))}`;
    const proc = Bun.spawn(sshArgv(m, plan.forwards, command, deps.ssh), { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...process.env } });
    child = proc;
    proc.stdin.write(payload);
    proc.stdin.flush();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; log(`[Viewport] ${m.name}: the run passed ${Math.round(timeoutMs / 1000)} s; stopping it\n`); proc.kill("SIGTERM"); }, timeoutMs);
    const errPump = (async () => { for await (const chunk of proc.stderr) log(new TextDecoder().decode(chunk)); })();
    const [tarBytes, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), proc.exited]);
    clearTimeout(timer);
    await errPump;
    // A run stopped for running too long is the check's own failure, whatever the stopped ssh then exits with: another
    // machine would only hang the same way.
    if (timedOut && !tarBytes.byteLength) throw new HostError(`the check on ${m.name} did not end in ${Math.round(timeoutMs / 1000)} s`, 5);
    if (code === 255) throw new HostError(`could not reach ${m.name} over ssh, or bind its forward (ssh exit 255)`, 3, true);
    if (!tarBytes.byteLength) throw new HostError(`${m.name} sent back no result (ssh exit ${code})`, 5, true);
    return unpackResult(new Uint8Array(tarBytes), plan, m.name);
  } finally {
    if (child) { try { child.stdin.end(); } catch { /* closed */ } await stop(child); }
    for (const s of signals) process.off(s, onSignal);
    release();
  }
}

/**
 * Is `f` a name a shot run asked for with --out `asked` (a basename)? The name itself, or `<stem>-<device><ext>` as
 * Viewport.ts shotPath names the other devices' shots. The device part is one or more name characters, so a dotfile
 * --out (an empty stem) still admits only `-<device><ext>`, never any file in the folder. Pure.
 */
export function shotNameAsked(asked: string, f: string): boolean {
  if (f === asked) return true;
  const dot = asked.lastIndexOf(".");
  const [stem, ext] = dot >= 0 ? [asked.slice(0, dot), asked.slice(dot)] : [asked, ""];
  if (!stem) return false; // a dotfile output name has no stem to anchor numbered shots: only the exact name comes back
  if (!f.startsWith(stem + "-") || !f.endsWith(ext)) return false;
  return /^[A-Za-z0-9_.-]+$/.test(f.slice(stem.length + 1, f.length - ext.length));
}

/** Reads the run's tar: its exit code, its stdout, and the shots, written where --out asked here. */
export function unpackResult(tar: Uint8Array, plan: Plan, name: string): HostResult {
  if (!tar.byteLength) throw new HostError(`${name} sent back no result`, 5);
  const dir = mkdtempSync(join(tmpdir(), "viewport-host-back-"));
  try {
    const list = Bun.spawnSync(["tar", "-tf", "-"], { stdin: tar, stdout: "pipe", stderr: "pipe" });
    const entries = list.stdout.toString().split("\n").filter(Boolean);
    if (list.exitCode !== 0) throw new HostError(`${name} sent back an unreadable result`, 5);
    // Only plain files and folders come back: a link of either kind could point a read or a copy here at any file.
    const kinds = Bun.spawnSync(["tar", "-tvf", "-"], { stdin: tar, stdout: "pipe", stderr: "pipe" }).stdout.toString().split("\n").filter(Boolean);
    if (kinds.length !== entries.length || kinds.some((l) => l[0] !== "-" && l[0] !== "d")) throw new HostError(`${name} sent back something that is not a plain file; nothing was unpacked`, 5);
    // Nothing that comes back writes outside the result folder (as Fleet's worker lane, ISC-70).
    const bad = entries.find((e) => e.startsWith("/") || e.split("/").includes(".."));
    if (bad) throw new HostError(`${name} sent back an entry outside its result folder (${bad}); nothing was unpacked`, 5);
    const x = Bun.spawnSync(["tar", "-xf", "-", "-C", dir], { stdin: tar, stdout: "pipe", stderr: "pipe" });
    if (x.exitCode !== 0 || !existsSync(join(dir, "exit"))) throw new HostError(`${name} sent back an unreadable result`, 5);
    const exit = Number(readFileSync(join(dir, "exit"), "utf8").trim());
    if (!Number.isInteger(exit)) throw new HostError(`${name} sent back no exit code`, 5);
    let stdout = existsSync(join(dir, "stdout")) ? readFileSync(join(dir, "stdout"), "utf8") : "";
    const saved: string[] = [];
    if (plan.out) {
      const shots = existsSync(join(dir, "out")) ? readdirSync(join(dir, "out")).sort() : [];
      mkdirSync(dirname(plan.out), { recursive: true });
      // A shot is saved only under the name that was asked for (or that name with a device suffix, as Viewport's
      // shotPath names it), and only when it is a plain file. Every name is checked before any file is copied.
      const unasked = shots.find((f) => !shotNameAsked(basename(plan.out!), f) || !lstatSync(join(dir, "out", f)).isFile());
      if (unasked !== undefined) throw new HostError(`${name} sent back a file that was not asked for (${unasked}); nothing was saved`, 5);
      // Each shot is written to a fresh temp name beside its target and renamed over it. rename replaces a symlink
      // that sits at the target rather than following it, so a link planted in the output folder can never redirect
      // the write; a target that is a folder is refused.
      for (const f of shots) {
        const here = join(dirname(plan.out), f);
        saveShot(join(dir, "out", f), here);
        saved.push(here);
      }
      // The machine printed its own paths; the caller reads these.
      if (exit === 0) stdout = saved.length ? saved.join("\n") + "\n" : "";
    }
    return { exit, stdout, saved };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Writes one returned shot to `here` through a fresh temp name and a rename, so a symlink already at `here` is
 *  replaced, never followed; a folder at `here` is refused. */
export function saveShot(src: string, here: string): void {
  if (existsSync(here) && lstatSync(here).isDirectory()) throw new HostError(`${here} is a folder; nothing was saved over it`, 5);
  const tmp = join(dirname(here), `.${basename(here)}.${process.pid}.${Date.now().toString(36)}.part`);
  copyFileSync(src, tmp, fsConstants.COPYFILE_EXCL);
  renameSync(tmp, here);
}

/** Viewport.ts --host entry: strips --host <machine>, runs there, prints what the machine printed, returns its exit code. */
/** Brings a machine to the official Fleet install; true when the command ended clean. Its output goes to stderr. */
function fleetInstall(name: string, out: (s: string) => void = (s) => { process.stderr.write(s); }): boolean {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "..", "..", "LIFEOS", "FLEET", "Fleet.ts"), "install", name], { stdout: "pipe", stderr: "pipe" });
  out(r.stdout.toString() + r.stderr.toString());
  return r.exitCode === 0;
}

/** `--host fleet`: whichever Fleet machine can take the run (Fleet ISA ISC-266). No machine carries this name. */
export const ANY_MACHINE = "fleet";
const LOCK_DIR = join(homedir(), ".local", "share", "interceptor", "viewport-locks");
/** The exits that say the machine could not take the run, never that the page failed: its browser start codes, and the
 *  machine-side tool finding its own test browser unusable (3 no context, 6 to 8 the preflight's, 14 its window changed). */
const MACHINE_CODES: ReadonlySet<number> = new Set([...Object.values(BROWSER_EXIT), 3, 6, 7, 8, 14]);

/** Is a live run holding this machine's turn right now? */
function lockHeld(name: string, dir: string): boolean {
  let pid = 0;
  try { pid = Number(readFileSync(join(dir, `host-${name}.lock`), "utf8").trim()); } catch { return false; }
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; }
}

/** The machines a `fleet` run tries, in order: every roster machine but the coordinator (or the ones `only` names, in
 *  its order), those no other run is using first. */
export function fleetOrder(roster = rosterFile(), lockDir = LOCK_DIR, only?: string): string[] {
  const names = loadRoster(roster).machines.filter((m) => !m.self).map((m) => m.name);
  const wanted = (only ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const list = wanted.length ? wanted.filter((n) => names.includes(n)) : names;
  return [...list.filter((n) => !lockHeld(n, lockDir)), ...list.filter((n) => lockHeld(n, lockDir))];
}

/** Does this machine have a Fleet to send a check to? `broken`: a roster is there and cannot be read, which is never
 *  the same as having none. */
export function fleetState(roster = rosterFile()): "none" | "some" | "broken" {
  if (!existsSync(roster)) return "none";
  try { return loadRoster(roster).machines.some((m) => !m.self) ? "some" : "none"; } catch { return "broken"; }
}

type HostDepsAll = HostDeps & { install?: (name: string) => boolean };
type HostAnswer = { exit: number; stdout: string; machineDown: boolean; said: string };

export async function hostMain(argv: string[], env: Record<string, string>, deps: HostDepsAll = {}): Promise<number> {
  const i = argv.indexOf("--host");
  const name = argv[i + 1];
  if (i < 0 || !name || name.startsWith("--")) { console.error("[Viewport] --host needs a Fleet machine name"); return 2; }
  const rest = [...argv.slice(0, i), ...argv.slice(i + 2)];
  if (name !== ANY_MACHINE) {
    const r = await hostRun(name, rest, env, deps);
    process.stdout.write(r.stdout);
    return r.exit;
  }
  // One bundle for every machine this run tries, and the machines themselves.
  let shared: HostDepsAll, order: string[];
  try {
    order = fleetOrder(deps.roster ?? rosterFile(), deps.lockDir ?? LOCK_DIR, deps.fleet);
    shared = { ...deps, payload: deps.payload ?? await buildPayload() };
  } catch (e: any) { console.error(`[Viewport] fleet: ${e.message}`); return e instanceof HostError ? e.exit : 3; }
  // Nothing is printed until the run knows which machine answered: that machine's own words from its last attempt
  // come first, so a reader of the first stderr line sees the check's own failure, and when no machine can answer,
  // that line says so. Notes about retries, forwards and machines passed over follow.
  const passed: string[] = [];
  const attempt = (m: string) => hostRun(m, rest, env, { ...shared, lockWaitMs: 0 }, true);
  const answer = (r: HostAnswer): number => { process.stderr.write(r.said + passed.join("")); process.stdout.write(r.stdout); return r.exit; };
  const passOver = (m: string, r: HostAnswer) => { passed.push(r.said + `[Viewport] fleet: ${m} could not take the run (exit ${r.exit})\n`); };
  let last = "no Fleet machine is enrolled";
  // First every machine without waiting, so runs sent at the same moment land on different machines.
  let busy: string[] = [];
  for (const m of order) {
    const r = await attempt(m);
    if (!r.machineDown) return answer(r);
    last = `${m} exit ${r.exit}`;
    if (r.exit === 4) busy.push(m); else passOver(m, r);
  }
  // None was free: take whichever busy machine frees up first, never queueing behind one of them.
  const deadline = Date.now() + (deps.lockWaitMs ?? LOCK_WAIT_MS);
  while (busy.length && Date.now() < deadline) {
    await sleep(300 + Math.floor(Math.random() * 400));
    for (const m of [...busy]) {
      const r = await attempt(m);
      if (!r.machineDown) return answer(r);
      if (r.exit === 4) continue;
      last = `${m} exit ${r.exit}`;
      busy = busy.filter((x) => x !== m);
      passOver(m, r);
    }
  }
  if (busy.length) last = `${busy.join(", ")} still busy after ${Math.round((deps.lockWaitMs ?? LOCK_WAIT_MS) / 1000)} s`;
  process.stderr.write(`[Viewport] fleet: no Fleet machine could run this check (last: ${last})\n` + passed.join(""));
  return 3;
}

/**
 * One machine's run with its retries. `machineDown` says the machine could not take the run at all. `quiet` (a fleet
 * run) prints nothing: `said` carries what the machine's last attempt wrote, then this run's own notes, for the caller
 * to print once it knows who answered. An earlier attempt's words are dropped, so a browser that did not come up the
 * first time never stands in front of the page's own failure on the second.
 */
async function hostRun(name: string, rest: string[], env: Record<string, string>, deps: HostDepsAll, quiet = false): Promise<HostAnswer> {
  const notes: string[] = [];
  const note = quiet ? (s: string) => { notes.push(s.endsWith("\n") ? s : s + "\n"); } : (deps.note ?? ((s: string) => { console.error(s); }));
  // What the machine said in the attempt under way, kept so a start that did not take can be told from a page that failed.
  let said = "";
  const log = (s: string) => { said += s; if (!quiet) (deps.log ?? ((t: string) => { process.stderr.write(t); }))(s); };
  const run = () => runOnHost(name, rest, { ...deps, env, log, note: quiet ? note : undefined });
  const done = (exit: number, stdout: string, machineDown: boolean): HostAnswer => ({ exit, stdout, machineDown, said: said + notes.join("") });
  // Fleet ISA ISC-1121: the session that asked sees the browser check on its own status line row while it runs.
  const endUse = beginUse({ root: lifeosDir(), host: name, kind: "browser", label: "browser" });
  try {
    let r = await run();
    if (MISSING_PIECE.has(r.exit)) {
      note(`[Viewport] ${name}: a piece of the Fleet install is missing there; running fleet install ${name}, then trying once more`);
      (deps.install ?? ((n: string) => fleetInstall(n, quiet ? note : undefined)))(name);
      said = "";
      r = await run();
    }
    // A browser that did not come up, or came up with no context, is started once more: the second start finds the machine as
    // the first left it (stopped), and a failure of the page or the tool is never repeated.
    if (TRANSIENT_START.has(r.exit) || (r.exit === 5 && said.includes(NO_CONTEXT))) {
      note(`[Viewport] ${name}: the machine's browser did not come up cleanly (exit ${r.exit}); starting it once more`);
      await new Promise((res) => setTimeout(res, deps.retryPauseMs ?? 3000));
      said = "";
      r = await run();
    }
    return done(r.exit, r.stdout, MACHINE_CODES.has(r.exit) || (r.exit === 5 && said.includes(NO_CONTEXT)));
  } catch (e: any) {
    const exit = e instanceof HostError ? e.exit : 5;
    note(`[Viewport] ${name}: ${e.message}`);
    return done(exit, "", e instanceof HostError && e.machine);
  } finally { endUse(); }
}
