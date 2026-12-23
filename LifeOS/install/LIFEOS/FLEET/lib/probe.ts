/**
 * The one hardware check (ISA ISC-5, ISC-6, ISC-7). One SSH command per machine reads the OS, chip, cores, RAM, GPU,
 * job tools, logins and whether the job sandbox confines; the coordinator asks the model server over HTTP what it
 * holds, and on a deep check asks it for a real answer. Capabilities are a pure function of those facts, so nobody can
 * type one into existence (ISC-6).
 */
import type { Capabilities, Facts, Load, Machine, MachineState, ModelServer, Transport, Trouble } from "./types";
import { installStatus, MANIFEST, manifestProbe, parseInstallReadings, type Piece } from "./manifest";
import { machineManifest } from "./prerequisites";
import { runOn, sshHost, transportFor } from "./roster";
import { readPressure, type Pressure } from "../../TOOLS/MachinePressure";

/** The PATH every Fleet command runs under on a machine. `~/.local/bin` is last: Claude Code's native installer and
 *  Antigravity put their CLIs there (ISC-109), and going last it never shadows a tool a job already found. */
export const FLEET_PATH = `"$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$HOME/.local/bin"`;
/** The machine's own Claude token, minted there by `claude setup-token`; never copied anywhere (ISC-16). */
export const TOKEN_FILE = `"$HOME/.config/fleet/claude-oauth-token"`;
export const FLEET_DIR = `"$HOME/fleet"`;
export const MODEL_PORT = 11434;

/**
 * Runs `cmd` (a shell word list) in place of the shell, keeping a Mac awake for exactly its length.
 * Use the platform to choose a sleep inhibitor. Checking for the command alone can select a Linux
 * executable that does not accept the macOS options.
 */
export const keepAwake = (cmd: string): string =>
  `if [ "$(uname -s)" = Darwin ] && command -v caffeinate >/dev/null 2>&1; then exec caffeinate -i ${cmd}; else exec ${cmd}; fi`;

// Trouble thresholds (ISC-248) distinguish normal load from stalls, low disk and work queued far beyond capacity.
/** macOS kern.memorystatus_vm_pressure_level at or above this (2 = warn, 4 = critical) is memory trouble. */
export const MAC_MEM_LEVEL = 2;
/** Linux: percent of the last minute some task stalled waiting for memory, CPU or IO. */
export const PSI_MEM = 10, PSI_CPU = 60, PSI_IO = 40;
/** Free GB under the job root below which a machine is almost out of disk (a percentage would flag a large, mostly full disk with 100 GB left). */
export const DISK_MIN_GB = 20;
/** Load per core at or above which work is queued for the CPU, where pressure-stall readings are absent. */
export const OVERLOAD_PER_CORE = 2;

/** Load lines: the 1- and 5-minute load averages and memory in use. On a Mac, memory in use is what Activity
 *  Monitor calls Memory Used: app memory (anonymous less purgeable) plus wired plus compressed. On Linux, total less available. */
const LOAD_MAC = [
  `  sysctl -n vm.loadavg 2>/dev/null | awk '{print "load=" $2; print "load5=" $3}'`,
  `  vm_stat 2>/dev/null | awk '/page size of/{ps=$8} /^Anonymous pages/{a=$3} /^Pages purgeable/{p=$3} /^Pages wired down/{w=$4} /occupied by compressor/{c=$5} END{if(ps) printf "memused=%.0f\\n", (a-p+w+c)*ps}'`,
  `  echo "idle=$(ioreg -c IOHIDSystem 2>/dev/null | awk '/HIDIdleTime/{print int($NF/1000000000); exit}')"`,
  // What the GPU holds of the shared RAM (ISC-96): the IOAccelerator's own figure, readable without root.
  `  ioreg -r -d 1 -c IOAccelerator 2>/dev/null | tr ',' '\\n' | awk -F'=' '/"In use system memory"/{gsub(/[^0-9]/,"",$2); if($2!="") {print "gpumemused=" $2; exit}}'`,
];
const LOAD_LINUX = [
  `  awk '{print "load=" $1; print "load5=" $2}' /proc/loadavg 2>/dev/null`,
  `  awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} END{if(t) printf "memused=%.0f\\n", (t-a)*1024}' /proc/meminfo 2>/dev/null`,
  // GPU memory in use (ISC-96): the cards' own from nvidia-smi; a GB10 reports [N/A] there, since its GPU uses the RAM,
  // so it is the sum its compute processes hold, zero when none runs. A failed query prints nothing, never a zero.
  `  if command -v nvidia-smi >/dev/null 2>&1; then v=$(nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits 2>/dev/null | awk '$1 ~ /^[0-9]+$/{u+=$1; n++} END{if(n) print u}'); if [ -z "$v" ] && a=$(nvidia-smi --query-compute-apps=used_memory --format=csv,noheader,nounits 2>/dev/null); then v=$(printf '%s\\n' "$a" | awk '$1 ~ /^[0-9]+$/{u+=$1} END{print u+0}'); fi; [ -n "$v" ] && echo "gpumemused=$((v*1048576))"; fi`,
];

/** The light read the status line runs every minute (ISC-50): cores, RAM and load only, no logins, no model server. */
export const LOAD_PROBE = [
  `if [ "$(uname -s)" = Darwin ]; then`,
  `  echo "cores=$(sysctl -n hw.ncpu)"; echo "membytes=$(sysctl -n hw.memsize)"`, ...LOAD_MAC,
  `else`,
  `  echo "cores=$(nproc)"; echo "memkb=$(awk '/MemTotal/{print $2}' /proc/meminfo)"`, ...LOAD_LINUX,
  `fi`, `true`,
].join("\n");

// Git writes FETCH_HEAD after importing a bundle. Probe its timestamp without reading its contents.
export const CLONE_PROBE = [
  "/bin/sh -c '",
  'for bare in "$HOME"/fleet-repos/*.git; do',
  '  [ -d "$bare" ] && [ ! -L "$bare" ] && [ -f "$bare/FETCH_HEAD" ] && [ ! -L "$bare/FETCH_HEAD" ] || continue',
  '  key=${bare##*/}; key=${key%.git}',
  '  case "$key" in *[!a-f0-9]*) continue;; esac',
  '  stamp=$(stat -c %Y "$bare/FETCH_HEAD" 2>/dev/null || stat -f %m "$bare/FETCH_HEAD" 2>/dev/null) || continue',
  '  echo "clone.$key=$stamp"',
  "done'",
].join("\n");

export const TOOL_CACHE_PROBE = `/bin/sh -c '
root="$HOME/fleet-cache"
[ ! -L "$root" ] || exit 0
for repo in "$root"/????????????????; do
  [ -d "$repo" ] && [ ! -L "$repo" ] || continue
  key=\${repo##*/}
  case "$key" in *[!0-9a-f]*) continue;; esac
  for dir in "$repo"/*; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || continue
    name=\${dir##*/}
    case "$name" in *[!a-zA-Z0-9_.-]*) continue;; esac
    size=$(du -sk "$dir" 2>/dev/null) || continue
    echo "toolcache.$key/$name=\${size%%[!0-9]*}"
  done
done'`;

/** The probe a machine runs: one `key=value` per line, nothing that needs a terminal or root. */
const BASE_PROBE = [
  // The PATH this login got, kept for the manifest's interactive shell read (ISC-230), before Fleet sets its own.
  `FLEET_LOGIN_PATH="$PATH"; export FLEET_LOGIN_PATH`,
  `export PATH=${FLEET_PATH}`,
  `t=${TOKEN_FILE}; if [ -f "$t" ]; then CLAUDE_CODE_OAUTH_TOKEN="$(cat "$t")"; export CLAUDE_CODE_OAUTH_TOKEN; fi`,
  `echo "os=$(uname -s)"`, `echo "arch=$(uname -m)"`, `echo "user=$(id -un)"`, `echo "uid=$(id -u)"`,
  `if [ "$(uname -s)" = Darwin ]; then`,
  `  echo "osv=$(sw_vers -productVersion 2>/dev/null)"; echo "chip=$(sysctl -n machdep.cpu.brand_string 2>/dev/null)"`,
  `  echo "model=$(system_profiler SPHardwareDataType 2>/dev/null | awk -F': ' '/Model Name/{print $2; exit}')"`,
  `  echo "cores=$(sysctl -n hw.ncpu)"; echo "membytes=$(sysctl -n hw.memsize)"`,
  `  if sandbox-exec -p '(version 1)(allow default)(deny network*)' /usr/bin/true 2>/dev/null; then echo sbx=yes; fi`,
  `  echo "mplevel=$(sysctl -n kern.memorystatus_vm_pressure_level 2>/dev/null)"`,
  ...LOAD_MAC,
  `else`,
  `  echo "osv=$(. /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"`,
  `  echo "model=$(cat /sys/class/dmi/id/product_name 2>/dev/null)"`,
  `  c=$(awk -F': ' '/model name/{print $2; exit}' /proc/cpuinfo 2>/dev/null); [ -n "$c" ] || c=$(lscpu 2>/dev/null | awk -F': *' '/^Model name/{print $2; exit}'); echo "chip=$c"`,
  `  echo "cores=$(nproc)"; echo "memkb=$(awk '/MemTotal/{print $2}' /proc/meminfo)"`,
  ...LOAD_LINUX,
  // Pressure-stall information (ISC-248): the "some avg60" share for memory, CPU and IO; absent on a kernel without PSI.
  `  for k in memory cpu io; do [ -r /proc/pressure/$k ] && awk -v k=$k '/^some/{split($3,a,"="); print "psi" k "=" a[2]}' /proc/pressure/$k; done`,
  `  if command -v bwrap >/dev/null 2>&1; then echo "bwrap=$(bwrap --version 2>/dev/null | awk '{print $2}')"; e=$(bwrap --unshare-all --ro-bind / / /bin/true 2>&1 >/dev/null) && echo bwrapok=yes || echo "bwraperr=$(printf %s "$e" | tr '\\n' ' ' | cut -c1-200)"; fi`,
  // The Claude worker lane's own shape (claude-play.ts sandboxPrefix: system dirs bound read-only on an empty root, no bind of /): no network namespace, so a box whose kernel refuses one still qualifies (ISC-127).
  `  if command -v bwrap >/dev/null 2>&1; then bwrap --ro-bind-try /usr /usr --ro-bind-try /bin /bin --ro-bind-try /sbin /sbin --ro-bind-try /lib /lib --ro-bind-try /lib32 /lib32 --ro-bind-try /lib64 /lib64 --ro-bind-try /libx32 /libx32 --ro-bind-try /etc/ld.so.cache /etc/ld.so.cache --dev /dev --proc /proc --tmpfs /tmp --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session /bin/true >/dev/null 2>&1 && echo bwrapworker=yes; fi`,
  `fi`,
  `if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>/dev/null | sed 's/^/gpu=/'; fi`,
  `echo "bun=$(bun --version 2>/dev/null)"`,
  `echo "claude=$(claude --version 2>/dev/null | awk '{print $1}')"`,
  `echo "codex=$(codex --version 2>/dev/null | awk '{print $NF}')"`,
  `echo "agy=$(agy --version 2>/dev/null | awk 'NF{print $NF; exit}')"`,
  `echo "rg=$(rg --version 2>/dev/null | head -1 | awk '{print $2}')"`,
  // Fleet Skiff (ISC-81): the VM layer, on PATH or in ~/.local/bin; on Linux it also needs QEMU and a usable /dev/kvm.
  `L=$(command -v limactl || echo "$HOME/.local/bin/limactl"); [ -x "$L" ] && echo "lima=$("$L" --version 2>/dev/null | awk '{print $NF}')"`,
  `if [ "$(uname -s)" = Linux ]; then command -v qemu-system-$(uname -m) >/dev/null 2>&1 && echo qemu=yes; [ -r /dev/kvm ] && [ -w /dev/kvm ] && echo kvm=yes; fi`,
  `if claude auth status 2>/dev/null | grep -q '"loggedIn": *true'; then echo claudeLogin=yes; else echo claudeLogin=no; fi`,
  `if codex login status 2>&1 | grep -qi '^logged in'; then echo codexLogin=yes; else echo codexLogin=no; fi`,
  // Whether codex's own sandbox confines a command here (Fleet ISA F11): seatbelt on a Mac, bubblewrap on Linux.
  `if command -v codex >/dev/null 2>&1; then e=$(codex sandbox -- /bin/sh -c true 2>&1 >/dev/null) && echo codexsbx=yes || echo "codexsbxerr=$(printf %s "$e" | tr '\\n' ' ' | cut -c1-200)"; fi`,
  CLONE_PROBE, TOOL_CACHE_PROBE,
  `echo "leftover=$(du -sk ${FLEET_DIR} 2>/dev/null | awk '{printf "%.0f\\n", $1*1024}')"`,
  // printf, never print: some awks print a large product in exponent form, which parses as nothing. A disk past full
  // (root's reserved blocks) reports negative space, read as zero free.
  `echo "diskfree=$(df -Pk "$HOME" 2>/dev/null | awk 'NR==2{v=$4; if (v < 0) v = 0; printf "%.0f\\n", v*1024}')"`,
  // A private LifeOS or PAI install in this home (ISC-113), looked for as a folder at the four places the installers
  // put one; no Fleet machine but the coordinator should carry one. An install anywhere else in the home is not seen.
  `p=""; for d in .claude/LIFEOS .claude/PAI .config/LIFEOS .config/PAI; do if [ -d "$HOME/$d" ]; then p="$p $d"; fi; done; echo "privatetree=$p"`,
].join("\n");
const probeWith = (pieces: readonly Piece[]) => [BASE_PROBE, manifestProbe(pieces), "true"].join("\n");
export const PROBE = probeWith(MANIFEST);
/** The coordinator's own probe: the same, without the official install's checks, since the coordinator is the install's
 *  source and carries no status (lib/manifest.ts installStatus), so its interactive shell is never started every check.
 *  Its codex commands run on an empty CODEX_HOME made for the probe and removed after it, never the principal's
 *  everyday ~/.codex, which Fleet never inspects. */
export const SELF_PROBE = [
  `CODEX_HOME=$(mktemp -d "\${TMPDIR:-/tmp}/fleet-probe-codex.XXXXXX") || exit 1; export CODEX_HOME; trap 'rm -rf "$CODEX_HOME"' EXIT`,
  BASE_PROBE, "true",
].join("\n");


const num = (s: string | undefined): number | null => (s && /^\d+(\.\d+)?$/.test(s.trim()) ? Number(s.trim()) : null);
const gb = (bytes: number) => Math.round(bytes / 1024 ** 3);

/** A probe's `key=value` lines as a map; repeated keys keep the last. */
const keyValues = (out: string): Map<string, string> => {
  const kv = new Map<string, string>();
  for (const l of out.split("\n")) { const i = l.indexOf("="); if (i > 0) kv.set(l.slice(0, i), l.slice(i + 1).trim()); }
  return kv;
};

/** The load reading in a probe's output (ISC-48), or undefined when it lacks the figures to make one honestly. */
export function parseLoad(out: string): Load | undefined {
  const kv = keyValues(out);
  const cores = num(kv.get("cores")), load1 = num(kv.get("load")), load5 = num(kv.get("load5")), used = num(kv.get("memused"));
  const total = num(kv.get("membytes")) ?? (num(kv.get("memkb")) != null ? num(kv.get("memkb"))! * 1024 : null);
  if (!cores || load1 == null || load5 == null || used == null || !total) return undefined;
  const gpuUsed = num(kv.get("gpumemused"));
  return { load1: Math.round(load1 * 100) / 100, load5, cpuPct: Math.round((load1 / cores) * 100),
    memUsedGb: Math.round((used / 1024 ** 3) * 10) / 10, memPct: Math.round((used / total) * 10000) / 100,
    ...(gpuUsed != null ? { gpuMemUsedGb: Math.round((gpuUsed / 1024 ** 3) * 10) / 10 } : {}) };
}

/**
 * The desk machine's own load and facts take the shared machine reading (Vigil ISA F33; ISC-1133): `cpuPct` becomes
 * real CPU occupancy over the last minute, and `selfPressure` carries the state so `deriveTrouble` never reads the
 * load average there. An unknown reading omits CPU figures and blocks the load-only verdict.
 */
export function selfLoad(load: Load | undefined, p: Pressure = readPressure()): Load | undefined {
  if (!load) return load;
  // Unknown reads as no figure at all, never load per core standing in for CPU (ISC-1133).
  return p.state !== "unknown" && p.cpu ? { ...load, cpuPct: Math.round(p.cpu.avg60) } : undefined;
}

export function withSelfReading<F extends { load?: Load; selfPressure?: Facts["selfPressure"] }>(facts: F, self: boolean, p: Pressure = readPressure()): F {
  if (!self) return facts;
  const load = selfLoad(facts.load, p);
  const { load: _probe, ...rest } = facts;
  return { ...rest, ...(load ? { load } : {}), selfPressure: { state: p.state, why: p.why, ...(p.cpu ? { cpuAvg60: p.cpu.avg60 } : {}) } } as unknown as F;
}

/** A bounded light probe for synchronous placement. Call before taking the lease lock. */
export function probeLoad(row: Machine, transport: Transport = transportFor(row)): Load | undefined {
  try {
    const { argv, env } = transport(row, LOAD_PROBE);
    const result = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 5000,
      env: { ...process.env, ...env } });
    if (result.exitCode === 0) {
      const load = parseLoad(result.stdout.toString());
      return row.self ? selfLoad(load) : load;
    }
  } catch { /* Keep the refusal for the missing or stale reading. */ }
}

/** Seconds since the last keyboard or mouse input here, read live (ISC-54); null off macOS or when it cannot be read. */
export function idleSeconds(): number | null {
  if (process.platform !== "darwin") return null;
  const r = Bun.spawnSync(["/usr/sbin/ioreg", "-c", "IOHIDSystem"], { stdout: "pipe", stderr: "ignore" });
  const m = r.stdout.toString().match(/"HIDIdleTime" = (\d+)/);
  return m ? Math.floor(Number(m[1]) / 1e9) : null;
}

/** How long the principal must be away before the self machine takes jobs (ISC-53). */
export const AWAY_S = 15 * 60;

/** Parses the probe's output into facts; the model server half is filled by the coordinator. */
export function parseProbe(out: string): Omit<Facts, "modelServer"> {
  const kv = new Map<string, string>();
  const toolCacheBytes: Record<string, number> = {};
  const cloneSync: Record<string, number> = {};
  const gpus: { model: string; mib: number | null }[] = [];
  for (const l of out.split("\n")) {
    const i = l.indexOf("=");
    if (i <= 0) continue;
    const k = l.slice(0, i), v = l.slice(i + 1).trim();
    if (/^clone\.[a-f0-9]{16}$/.test(k) && /^\d{1,12}$/.test(v)) cloneSync[k.slice(6)] = Number(v);
    else if (/^toolcache\.[a-f0-9]{16}\/[A-Za-z0-9][\w.-]{0,63}$/.test(k) && /^\d+$/.test(v)) toolCacheBytes[k.slice(10)] = Number(v) * 1024;
    else if (k === "gpu") { const [model, mem] = v.split(",").map((x) => x.trim()); gpus.push({ model: model ?? "", mib: num(mem) }); }
    else kv.set(k, v);
  }
  const v = (k: string) => kv.get(k) || undefined;
  const os = v("os") === "Darwin" ? "macos" : v("os") === "Linux" ? "linux" : "unknown";
  const chip = v("chip");
  const gen = chip?.match(/^Apple M(\d+)/);
  const ramGb = num(v("membytes")) != null ? gb(num(v("membytes"))!) : num(v("memkb")) != null ? Math.round(num(v("memkb"))! / 1024 ** 2) : null;
  const spark = gpus.some((g) => /GB10/i.test(g.model));
  let gpu: Facts["gpu"] = null;
  if (gen) gpu = { model: chip!, gb: ramGb ?? 0, unified: true };                      // Apple unified memory
  else if (spark) gpu = { model: "NVIDIA GB10", gb: ramGb ?? 0, unified: true };      // GB10 unified memory
  else if (gpus.length) gpu = { model: `${gpus.length}× ${gpus[0]!.model}`, gb: Math.round(gpus.reduce((s, g) => s + (g.mib ?? 0), 0) / 1024) };
  const privateTree = (v("privatetree") ?? "").trim().split(/\s+/).filter(Boolean).map((d) => `~/${d}`);
  const bwrapErr = v("bwraperr");
  let sandbox: Facts["sandbox"];
  if (os === "macos") sandbox = v("sbx") === "yes" ? { confines: true } : { confines: false, reason: "sandbox-exec cannot confine a run here" };
  else if (os === "linux") sandbox = kv.get("bwrapok") === "yes"
    ? { confines: false, reason: "the Linux job sandbox is not built yet (ISC-19)" }
    : { confines: false, reason: v("bwrap") ? `bubblewrap is refused: ${bwrapErr ?? "unknown error"}` : "no bubblewrap" };
  else sandbox = { confines: false, reason: "unknown OS" };
  return {
    os, osVersion: v("osv"), arch: v("arch"), chip, model: v("model"), appleGen: gen ? Number(gen[1]) : null, spark,
    cores: num(v("cores")), ramGb, gpu, user: v("user"), uid: num(v("uid")) ?? undefined,
    ...(os === "linux" && kv.get("bwrapworker") === "yes" ? { bwrapOk: true } : {}),
    tools: { bun: v("bun"), claude: v("claude"), codex: v("codex"), agy: /^\d+(\.\d+)+([-+][0-9A-Za-z.+-]+)?$/.test(v("agy") ?? "") ? v("agy") : undefined, rg: v("rg"), bwrap: v("bwrap"), sandboxExec: v("sbx") === "yes", lima: v("lima") },
    skiff: !v("lima") ? { ready: false, reason: "no Lima" }
      : os === "linux" && kv.get("qemu") !== "yes" ? { ready: false, reason: "no QEMU (needs one sudo step)" }
      : os === "linux" && kv.get("kvm") !== "yes" ? { ready: false, reason: "cannot use /dev/kvm (needs one sudo step)" }
      : { ready: true },
    logins: { claude: kv.get("claudeLogin") === "yes", codex: kv.get("codexLogin") === "yes" },
    sandbox, leftoverBytes: num(v("leftover")) ?? 0,
    ...(privateTree.length ? { privateTree } : {}),
    ...(v("codex") ? { codexSandbox: kv.get("codexsbx") === "yes" ? { confines: true } : { confines: false, reason: v("codexsbxerr") ?? "codex sandbox did not run" } } : {}),
    ...(Object.keys(toolCacheBytes).length ? { toolCacheBytes } : {}),
    ...(Object.keys(cloneSync).length ? { cloneSync } : {}),
    ...(parseLoad(out) ? { load: parseLoad(out) } : {}), idleS: num(v("idle")),
    ...(pressureOf(kv) ? { pressure: pressureOf(kv) } : {}),
    ...(num(v("diskfree")) != null ? { diskFreeGb: Math.round((num(v("diskfree"))! / 1024 ** 3) * 10) / 10 } : {}),
    ...(/^(piece\.|installrecord=)/m.test(out) ? { install: parseInstallReadings(out) } : {}),
  };
}

/** The pressure readings in a probe's key=value map, or undefined when it holds none. */
function pressureOf(kv: Map<string, string>): Facts["pressure"] | undefined {
  const p: NonNullable<Facts["pressure"]> = {};
  const lvl = num(kv.get("mplevel")), m = num(kv.get("psimemory")), c = num(kv.get("psicpu")), i = num(kv.get("psiio"));
  if (lvl != null) p.memLevel = lvl;
  if (m != null) p.memSome60 = m;
  if (c != null) p.cpuSome60 = c;
  if (i != null) p.ioSome60 = i;
  return Object.keys(p).length ? p : undefined;
}

/**
 * Whether a machine is in trouble, from its facts alone (ISC-248): memory stalling, almost out of disk, or work queued
 * for the CPU or the disk. A machine that is merely busy reads null. Pure.
 */
export function deriveTrouble(f: Facts | null): Trouble | null {
  if (!f) return null;
  const p = f.pressure ?? {};
  if (p.memLevel != null && p.memLevel >= MAC_MEM_LEVEL) return { kind: "memory", detail: `memory is slowing work down (macOS pressure ${p.memLevel >= 4 ? "critical" : "warning"})` };
  if (p.memSome60 != null && p.memSome60 >= PSI_MEM) return { kind: "memory", detail: `memory is slowing work down (work stalled waiting for memory ${Math.round(p.memSome60)}% of the last minute)` };
  if (f.diskFreeGb != null && f.diskFreeGb < DISK_MIN_GB) return { kind: "disk", detail: `almost out of disk (${f.diskFreeGb} GB free)` };
  // CPU stall counts only with the queue far past the cores: "some" is any one task waiting, which a busy build box
  // with a few threads over its cores can reach during normal operation.
  // The desk machine (ISC-1133): the shared reading decides, and its load average never does.
  if (f.selfPressure) {
    const s = f.selfPressure;
    if (s.state === "over" && s.why === "cpu") return { kind: "overloaded", detail: `overloaded: CPU saturated (${Math.round(s.cpuAvg60 ?? 100)}% over the last minute)` };
    if (s.state === "over" && s.why === "memory") return { kind: "memory", detail: "memory is slowing work down (the machine reading is over on memory)" };
    return null;
  }
  const queued = !!(f.load && f.cores && f.load.load1 >= OVERLOAD_PER_CORE * f.cores);
  if (p.cpuSome60 != null && p.cpuSome60 >= PSI_CPU && queued) return { kind: "overloaded", detail: `overloaded: work waited for a free core ${Math.round(p.cpuSome60)}% of the last minute (load ${f.load?.load1} on ${f.cores} cores)` };
  if (p.ioSome60 != null && p.ioSome60 >= PSI_IO) return { kind: "overloaded", detail: `overloaded: work waited for the disk ${Math.round(p.ioSome60)}% of the last minute` };
  if (p.cpuSome60 == null && queued) return { kind: "overloaded", detail: `overloaded: load ${f.load?.load1} on ${f.cores} cores` };
  return null;
}

/** What a machine can do, from its facts alone (ISC-6). Root never takes jobs (anti-criterion). */
export function deriveCapabilities(f: Facts | null, o: { self?: boolean } = {}): Capabilities {
  if (!f) return { inference: false, jobs: false, sandbox: false, slots: 0, why: { inference: "unreachable", jobs: "unreachable", sandbox: "unreachable" } };
  const why: Capabilities["why"] = {};
  const aiHardware = (f.appleGen ?? 0) >= 1 || f.spark || (f.gpu != null && f.appleGen == null);
  let inference = false;
  if (!aiHardware) why.inference = "no Apple Silicon, Spark or NVIDIA GPU";
  else if (!f.modelServer.up) why.inference = f.modelServer.error ? `model server down: ${f.modelServer.error}` : "no model server answering";
  else if (f.modelServer.answers === null) why.inference = "model server not yet asked for an answer (fleet check --deep)";
  else if (!f.modelServer.answers) why.inference = `model server lists models but did not answer${f.modelServer.error ? `: ${f.modelServer.error}` : ""}`;
  else inference = true;
  let jobs = false;
  if (f.uid === 0) why.jobs = "logs in as root; Fleet never runs units as root";
  else if (!f.tools.bun) why.jobs = "no bun";
  else if (o.self && (f.idleS == null || f.idleS < AWAY_S)) {
    // The principal's own desk machine takes jobs only while he is away from it (ISC-53).
    why.jobs = f.idleS == null ? "in use: cannot read how long you have been away" : `in use: jobs wait until you have been away ${AWAY_S / 60} min`;
  } else jobs = true;
  // The sandbox is a capability of its own, never a condition of jobs: general work runs anywhere, and only a job whose
  // units need confinement (Gauntlet Ship) asks for it (ISC-46).
  const sandbox = f.sandbox.confines;
  if (!sandbox) why.sandbox = f.sandbox.reason ?? "the job sandbox cannot confine a run";
  const slots = jobs && f.cores && f.ramGb ? Math.max(1, Math.min(8, Math.floor(f.cores / 2.5), Math.floor(f.ramGb / 6))) : 0;
  return { inference, jobs, sandbox, slots, why };
}

// ── the model server, asked from the coordinator over the home network ───────────────────────────────────────────────
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function getJson(fetcher: Fetch, url: string, timeoutMs: number): Promise<any> {
  const r = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/**
 * Asks a machine's model server what it holds; with `deep`, also for a real generated answer (ISC-6). A server that
 * lists models but cannot generate (a missing runner helper) reads `answers: false`. The deep ask uses a model already
 * loaded, or the smallest installed one with no keep-alive, so it never evicts the model the machine is serving.
 */
export async function checkModelServer(base: string | null, o: { deep: boolean; previous?: ModelServer | null; fetcher?: Fetch }): Promise<ModelServer> {
  const fetcher = o.fetcher ?? fetch;
  const down = (error: string): ModelServer => ({ up: false, installed: [], loaded: [], answers: o.previous?.answers ?? null, answeredAt: o.previous?.answeredAt ?? null, error });
  if (!base) return down("no address for this alias");
  let installed: { name: string; size: number; cloud: boolean }[], loaded: string[];
  try {
    installed = ((await getJson(fetcher, `${base}/api/tags`, 4000)).models ?? []).map((m: any) => ({ name: String(m.name), size: Number(m.size ?? 0), cloud: !!m.remote_host || /:cloud$/.test(String(m.name)) }));
    loaded = ((await getJson(fetcher, `${base}/api/ps`, 4000)).models ?? []).map((m: any) => String(m.name));
  } catch (e) { return down(String((e as Error).message ?? e).slice(0, 160)); }
  const ms: ModelServer = { up: true, installed: installed.map((m) => m.name), loaded, answers: o.previous?.answers ?? null, answeredAt: o.previous?.answeredAt ?? null };
  if (!o.deep) return ms;
  // A cloud model ("kimi-k2.5:cloud") lists at about 0 bytes because it runs at Ollama's servers, so it always sorted
  // smallest and the ask failed with 401 on a machine not signed in there (2026-11-26). Only local models count.
  const model = loaded[0] ?? [...installed].filter((m) => !m.cloud).sort((a, b) => a.size - b.size)[0]?.name;
  if (!model) return { ...ms, answers: false, answeredAt: new Date().toISOString(), error: "no model installed" };
  try {
    const r = await fetcher(`${base}/api/generate`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(180_000),
      body: JSON.stringify({ model, prompt: "Reply with the single word: ok", stream: false, think: false, options: { num_predict: 8 }, ...(loaded.length ? {} : { keep_alive: "0s" }) }),
    });
    const j = r.ok ? await r.json() as { response?: string; error?: string } : { error: `HTTP ${r.status}: ${(await r.text()).slice(0, 120)}` };
    const answered = typeof j.response === "string" && j.response.trim().length > 0;
    return { ...ms, answers: answered, answeredAt: new Date().toISOString(), ...(answered ? {} : { error: (j.error ?? "empty answer").slice(0, 160) }) };
  } catch (e) { return { ...ms, answers: false, answeredAt: new Date().toISOString(), error: String((e as Error).message ?? e).slice(0, 160) }; }
}

export const modelBase = (alias: string, host: (a: string) => string | null = sshHost): string | null => {
  const h = host(alias);
  return h ? `http://${h.includes(":") ? `[${h}]` : h}:${MODEL_PORT}` : null;
};

/** Checks one machine end to end; an unreachable machine gets its own row and never stops the others (ISC-5). */
export async function checkMachine(m: Machine, o: { transport?: Transport; deep: boolean; previous?: MachineState; fetcher?: Fetch; host?: (a: string) => string | null; macHeld?: Facts["macHeld"]; pieces?: readonly Piece[] }): Promise<MachineState> {
  const at = new Date().toISOString();
  let pieces = o.pieces ?? MANIFEST;
  let warnings: string[] = [];
  if (!o.pieces) {
    try { ({ pieces, warnings } = await machineManifest(m, o.transport, "check")); }
    catch { warnings.push("could not read fleet-repos.json prerequisites, checking the base manifest only"); }
  }
  const probe = m.self ? SELF_PROBE : pieces === MANIFEST ? PROBE : probeWith(pieces);
  let r: { code: number; out: string; err: string };
  try { r = await runOn(o.transport ?? transportFor(m), m, probe, 30_000); }
  catch (e) { r = { code: 255, out: "", err: String(e) }; }
  if (r.code !== 0 || !r.out.includes("os=")) {
    const error = r.err.trim().split("\n").pop() || `exit ${r.code}`;
    return { name: m.name, at, reachable: false, error, facts: null, capabilities: deriveCapabilities(null), ...(m.self ? { self: true as const } : {}) };
  }
  // The self machine's model server is this machine's own (ISC-52).
  const base = m.self ? `http://localhost:${MODEL_PORT}` : modelBase(m.ssh, o.host);
  const modelServer = await checkModelServer(base, { deep: o.deep, previous: o.previous?.facts?.modelServer ?? null, fetcher: o.fetcher });
  const facts: Facts = withSelfReading({ ...parseProbe(r.out), modelServer, ...(o.macHeld && !m.self ? { macHeld: o.macHeld } : {}) }, !!m.self);
  const install = installStatus(facts, { self: m.self, pieces });
  const trouble = deriveTrouble(facts);
  return { name: m.name, at, reachable: true, facts, capabilities: deriveCapabilities(facts, { self: m.self }), ...(install ? { install } : {}), ...(warnings.length ? { workflowDrift: warnings } : {}), ...(trouble ? { trouble } : {}), ...(m.self ? { self: true as const } : {}) };
}
