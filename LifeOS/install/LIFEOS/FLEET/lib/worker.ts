/**
 * Worker lanes on Fleet machines (Fleet ISA F11): a codex worker (Sol, Astra) runs on a fleet box instead of here, and
 * everything about the run except the model's own work stays on the coordinator. Only the task folder travels, minus
 * every credential-named file and the folder's .git; the brief travels as a file; the run signs in with an account the
 * Mac holds (lib/credentials.ts), carried in its private spec, or else with the box's own login. Linux runs belong to transient user units. On macOS,
 * the SSH connection remains the run's lifeline. After it ends, a build run's changes
 * come back into the folder (changed files written, deleted files removed), the box's session log comes back so the
 * model it actually ran on can be read, and the box keeps nothing.
 *
 * CodexProgress.ts calls this when it is given --host; Worker.ts passes --host through. The private trees never leave.
 */
import { limitHit, signInPath } from "./accounts";
import { createHash } from "node:crypto";
import { reverseSetup } from "./verify";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, rmdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { firstSecretShape, SECRET_VALUE_SHAPES } from "../../../hooks/lib/egress-shapes";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { writeFileNoFollow } from "../../TOOLS/lib/NoFollowWrite";
import { defaultClaudeDir } from "../../TOOLS/Paths";
import { agyHome, agyRunsRoot } from "../../TOOLS/lib/AgyHome";
import { credentialReadDenies } from "../../TOOLS/lib/Sandbox";
import { STATE_STALE_S } from "./check";
import { FLEET_PATH, keepAwake } from "./probe";
import { lifeosDir, sshTransport } from "./roster";
import { assertPlacementAllowed, limitsFor, loadRefusal, pendingReservations, workerSnapshot, RUN_SIZE, type PlacementOptions } from "./placement";
import { usableRamGb } from "./run-caps";
import { CREDENTIAL_NAMES, ENV_TEMPLATE, PRIVATE_PATHS } from "../jobs/run";
import type { AdmissionLimits, Machine, MachineState, Transport } from "./types";
import { applyPatch, ensureBase, handbackCommand, worktreeAddCommand, type GitSource } from "./repo";
import { depsCommand, gcCommand, setupCommand, toolchainCommand } from "./toolchain";
import { sendArchive } from "./stage-archive";
import { DEPS_CACHE_BYTES, HANDED_BACK } from "./retention";
export { DEPS_CACHE_BYTES };

export type WorkerHost = { name: string; ssh: string; linux?: { machine: MachineState; caps?: Machine["runCaps"] } };
/** Which harness a worker run is: codex (F11), Claude Code (F16, inside the OS sandbox claude-play.ts sets up), or a heavy
 *  shell command a busy coordinator sends out (F30, lib/command.ts, inside the same sandbox). */
export type WorkerRunner = "codex" | "claude" | "command";
export type HostPick = { ok: true; host: WorkerHost; why: string } | { ok: false; reason: string };
/** A run this coordinator already placed on a machine (lib/leases.ts): the machine and what the run is counted as taking. */
export type PlacedRun = { exclusive?: true; host: string; cores: number; ramGb: number; at: string };
export { RUN_SIZE };

function freeRamGb(m: MachineState, pending: PlacedRun[]) {
  const facts = m.facts;
  if (!facts?.ramGb || !facts.load) return Infinity;
  return facts.ramGb - facts.load.memUsedGb - pending.reduce((sum, p) => sum + p.ramGb, 0);
}

/** Estimate physical room for ranking and explicit package sizes. Admission uses loadRefusal. */
export function roomFor(m: MachineState | undefined, placed: PlacedRun[], size: { cores: number; ramGb: number } = RUN_SIZE): number {
  if (!m?.facts?.load || !m.facts.cores) return -1;
  const pending = pendingReservations(m, placed);
  const freeCores = m.facts.cores - m.facts.load.load5 - pending.reduce((sum, p) => sum + p.cores, 0);
  return Math.min(freeCores / size.cores, freeRamGb(m, pending) / size.ramGb);
}

/** The most a task folder may weigh to travel (2 GiB). A larger folder runs here. */
export const MAX_TRAVEL_BYTES = 2 * 1024 ** 3;

/** Why a machine cannot take a codex worker run right now, or null when it can. Pure. */
export function workerRefusal(row: Machine | undefined, m: MachineState | undefined, stateAt: string | undefined, nowMs = Date.now(), runner: WorkerRunner = "codex", placed: PlacedRun[] = [], limits: AdmissionLimits = row ?? {}, morph = false): string | null {
  if (!row) return "is not enrolled in Fleet";
  if (row.self) return "is this machine; run without --host";
  if (!m || !stateAt) return "has no Fleet check yet; run fleet check";
  // Use the machine's row timestamp because a check of any peer can refresh the state file timestamp.
  const age = (t: string | undefined) => { const ms = t ? Date.parse(t) : NaN; return Number.isNaN(ms) ? Infinity : nowMs / 1000 - ms / 1000; };
  if (age(m.at) > STATE_STALE_S || age(stateAt) > STATE_STALE_S) return "has a stale Fleet check; run fleet check"; // a missing or unreadable time is stale
  if (!m.reachable) return `is unreachable (${m.error ?? "no answer"})`;
  if (m.trouble) return `is in trouble (${m.trouble.detail}); new runs wait until a check reads it clear`;
  if (!m.capabilities.jobs) return `takes no jobs (${m.capabilities.why.jobs ?? "unknown"})`;
  const busy = loadRefusal(m, placed, limits, nowMs);
  if (busy) return busy;
  if (runner === "claude") return claudeRefusal(m);
  if (runner === "command") return commandRefusal(m);
  if (!m.facts?.tools.codex) return "has no codex installed";
  if (!morph && !m.facts.logins.codex && !m.facts.macHeld?.codex) return "has codex signed out and the Mac holds no Codex account (fleet account add codex <slug>)";
  if (!m.facts.codexSandbox?.confines) return `cannot sandbox a codex run (${m.facts.codexSandbox?.reason ?? "not probed yet; run fleet check"})`;
  return null;
}

/** Why a machine that is up and takes jobs cannot take a heavy command (ISC-1500): it needs bun and the OS sandbox claude-play.ts uses. Pure. */
function commandRefusal(m: MachineState): string | null {
  const f = m.facts;
  if (!f?.tools.bun) return "has no bun installed";
  if (f.os === "macos" && !f.tools.sandboxExec) return "cannot sandbox a command (no sandbox-exec)";
  if (f.os === "linux" && !f.bwrapOk) return "cannot sandbox a command (" + (f.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}

/** Why a machine that is up and takes jobs cannot take a Claude Code run (ISC-127), or null. Pure. */
function claudeRefusal(m: MachineState): string | null {
  const f = m.facts;
  if (!f?.tools.claude) return "has no Claude Code installed";
  if (!f.logins.claude && !f.macHeld?.claude) return "has Claude Code signed out and the Mac holds no Claude account (fleet account add claude <slug>)";
  if (f.os === "macos" && !f.tools.sandboxExec) return "cannot sandbox a Claude run (no sandbox-exec)";
  if (f.os === "linux" && !f.bwrapOk) return "cannot sandbox a Claude run (" + (f.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}

export interface WorkerOptions extends PlacementOptions {
  repoKey?: string;
  runner?: WorkerRunner;
  size?: { cores: number; ramGb: number };
  os?: "macos" | "linux";
  linuxOnly?: boolean;
  exclusive?: boolean;
  morph?: boolean;
}

/** Automatic placement ranks eligible machines by requested clone freshness, preference, spread and room. */
export function pickWorkerHost(want: string, o: WorkerOptions & { placed?: PlacedRun[] } = {}, snapshot = workerSnapshot(want, o)): HostPick {
  const { config, stateAt, byName } = snapshot;
  const { placed = [], nowMs = Date.now() } = o;
  const { machines: roster, exclude } = config;
  const host = (row: Machine): WorkerHost => {
    const machine = byName.get(row.name)!;
    const linux = machine.facts?.os === "linux" || (machine.facts?.os !== "macos" && row.os === "linux");
    return { name: row.name, ssh: row.ssh, ...(linux ? { linux: { machine, caps: row.runCaps } } : {}) };
  };
  const runner = o.runner ?? "codex";
  const linux = (r?: Machine) => (o.linuxOnly && r && byName.get(r.name)?.facts?.os !== "linux" ? "is not Linux (--broker and --worktree require Linux, macOS is unsupported)" : null);
  const on = (r: Machine) => placed.filter((p) => p.host === r.name);
  const room = (r: Machine) => roomFor(byName.get(r.name), on(r), o.size);
  const full = (r: Machine) => {
    const machine = byName.get(r.name)!;
    const facts = machine.facts;
    if (o.size) {
      if (!facts?.ramGb || !facts.cores) return "needs RAM and core facts to place a package run";
      const usable = usableRamGb(facts.ramGb);
      if (o.size.ramGb > usable) return `cannot fit a ${o.size.ramGb} GiB package cap in ${usable} GiB of usable RAM`;
      if (!(room(r) >= 1)) return `has no room for a package needing ${o.size.ramGb} GiB and ${o.size.cores} cores`;
      return null;
    }
    // The load limit already reserves burst capacity. Only an explicit package asks for a CPU allocation.
    return freeRamGb(machine, pendingReservations(machine, on(r))) >= RUN_SIZE.ramGb ? null : "has no room for another run";
  };
  const refusal = (r?: Machine) => {
    if (r && exclude?.includes(r.name)) return "is excluded by fleet.json";
    if (r && on(r).some(p => o.exclusive || p.exclusive)) return "cannot share an exclusive reservation";
    return workerRefusal(r, r ? byName.get(r.name) : undefined, stateAt, nowMs, runner, r ? on(r) : [], r && limitsFor(config, r.name), o.morph) ?? linux(r);
  };
  if (want !== "auto") {
    const row = roster.find((r) => r.name === want);
    const why = refusal(row) ?? full(row!);
    return why ? { ok: false, reason: `${want} ${why}` } : { ok: true, host: host(row!), why: `${want} as named` };
  }
  // A manual-only machine is used only when named (ISC-263).
  // A run that must see the coordinator's own OS (Fleet ISC-1509) skips machines on another one.
  const osWhy = (r: Machine) => (o.os && byName.get(r.name)?.facts?.os !== o.os ? `is not ${o.os}` : null);
  const why = (r: Machine) => refusal(r) ?? osWhy(r) ?? (r.prefer === "manual" ? "is manual-only; name it to use it" : null) ?? full(r);
  // Equal or unknown clone times keep the normal spread and preference rules.
  const less = (r: Machine) => (r.prefer === "less" ? 1 : 0);
  const pref = (r: Machine) => (r.prefer === "prefer" ? 0 : 1);
  const synced = (r: Machine) => o.repoKey ? byName.get(r.name)?.facts?.cloneSync?.[o.repoKey] ?? 0 : 0;
  const eligible = roster.filter((r) => !r.self && why(r) === null)
    .sort((a, b) => synced(b) - synced(a) || less(a) - less(b) || on(a).length - on(b).length || pref(a) - pref(b) || room(b) - room(a) || a.name.localeCompare(b.name));
  if (!eligible.length) {
    const reasons = roster.filter((r) => !r.self).map((r) => `${r.name} ${why(r)}`);
    return { ok: false, reason: `no fleet machine can take a ${runner === "claude" ? "Claude Code" : runner === "command" ? "heavy command" : "codex"} run: ${reasons.join("; ") || "none enrolled"}` };
  }
  const best = eligible[0]!;
  const n = on(best).length;
  return { ok: true, host: host(best), why: `${best.name}: ${n === 0 ? "no run" : n === 1 ? "1 run" : `${n} runs`} placed there, best of ${eligible.length} that qualify` };
}

/** Why a path inside the task folder may not travel, or null. One definition with Fleet's job payloads (ISC-15). Pure. */
export function stayReason(rel: string): string | null {
  if (/[\n\r\0]/.test(rel)) return "a name holding a line break";
  if (/(^|\/)\.git(\/|$)/i.test(rel)) return "git metadata"; // any depth, any case: a case-insensitive disk folds .GIT onto .git
  if (CREDENTIAL_NAMES.test(rel) && !ENV_TEMPLATE.test(rel)) return "credential-named";
  if (PRIVATE_PATHS.test(rel)) return "USER or MEMORY path";
  return null;
}

/** The private trees (the LifeOS install and the principal's USER data) never travel, whole or in part. */
export function privateTreeRefusal(dir: string, roots: string[] = privateRoots()): string | null {
  const real = realpathSync(dir);
  for (const root of roots) {
    if (real === root || real.startsWith(root + "/") || root.startsWith(real === "/" ? "/" : real + "/")) return `${real} is or holds a private LifeOS tree (${root}); it never leaves this machine`;
  }
  return null;
}
export function privateRoots(): string[] {
  const out: string[] = [];
  for (const p of [join(lifeosDir(), ".."), join(lifeosDir(), "USER"), join(lifeosDir(), "MEMORY"), defaultClaudeDir(homedir()), join(homedir(), ".config", "LIFEOS")]) {
    try { out.push(realpathSync(p)); } catch { /* absent on this install */ }
  }
  return [...new Set(out)];
}

export type Manifest = { travel: string[]; stay: { path: string; why: string }[]; bytes: number };

/** Files larger than this are never scanned in pieces: some shapes need unbounded context, so a large file stays home. */
export const SCAN_MAX_BYTES = 64 * 1024 ** 2;
/** Whether text holds a secret value, read both as UTF-8 (as the batch payload rule decodes) and byte-for-byte. */
export function textHoldsSecret(bytes: Uint8Array): boolean {
  const utf8 = new TextDecoder().decode(bytes), raw = Buffer.from(bytes).toString("latin1");
  return SECRET_VALUE_SHAPES.some((re) => re.test(utf8) || re.test(raw));
}
/** Whether a file's whole bytes hold a secret value, by the shapes every egress guard uses. */
export function holdsSecretShape(file: string): boolean {
  return textHoldsSecret(readFileSync(file));
}

/** Walks the task folder: what travels, what stays and why, and the weight. Symlinks travel as links. Reads only. */
export function manifest(dir: string): Manifest {
  const travel: string[] = [], stay: Manifest["stay"] = [];
  let bytes = 0;
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      const full = join(abs, name), rel = relative(dir, full);
      const why = stayReason(rel);
      if (why) { stay.push({ path: rel, why }); continue; }
      const st = lstatSync(full);
      if (st.isDirectory()) walk(full);
      else if (!st.isFile() && !st.isSymbolicLink()) stay.push({ path: rel, why: "a special file" });
      else if (st.isFile() && st.nlink > 1) stay.push({ path: rel, why: "a hard-linked file (it may be another name for a private file)" });
      else if (st.isFile() && st.size > SCAN_MAX_BYTES) stay.push({ path: rel, why: `over ${SCAN_MAX_BYTES / 1024 ** 2} MB, too large to scan for credentials` });
      else if (st.isFile() && holdsSecretShape(full)) stay.push({ path: rel, why: "credential-shaped contents" });
      else { travel.push(rel); bytes += st.isFile() ? st.size : 0; }
    }
  };
  walk(dir);
  return { travel, stay, bytes };
}

/**
 * Copies what travels into a private snapshot and scans the copy, so the bytes that ship are the bytes that were
 * scanned: a file written or swapped after manifest() never travels unscanned. A path that changed shape or now holds a
 * credential moves to `stay`. The caller removes the snapshot.
 */
export function snapshot(dir: string, m: Manifest): { root: string; m: Manifest } {
  const root = mkdtempSync(join(tmpdir(), "fleet-snap-"));
  const travel: string[] = [], stay = [...m.stay];
  let bytes = 0;
  for (const rel of m.travel) {
    const src = join(dir, rel), dst = join(root, rel);
    let st; try { st = lstatSync(src); } catch { stay.push({ path: rel, why: "gone while staging" }); continue; }
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    if (st.isSymbolicLink()) { symlinkSync(readlinkSync(src), dst); travel.push(rel); continue; }
    if (!st.isFile() || st.nlink > 1 || st.size > SCAN_MAX_BYTES) { stay.push({ path: rel, why: "changed while staging" }); continue; }
    copyFileSync(src, dst);
    chmodSync(dst, st.mode & 0o777);
    const copy = lstatSync(dst);
    if (copy.size > SCAN_MAX_BYTES || holdsSecretShape(dst)) { rmSync(dst, { force: true }); stay.push({ path: rel, why: "credential-shaped contents" }); continue; }
    travel.push(rel); bytes += copy.size;
  }
  return { root, m: { travel, stay, bytes } };
}

/** The box-side layout for one run, under Fleet's own folder so fleet clean and the leftover probe see it (ISC-14). */
export function remoteDir(id: string): string {
  invariant(typeof id === "string" && RUN_ID.test(id), "invalid Fleet run id");
  return `"$HOME/fleet/worker/${id}"`;
}
/** Stops a reset or teardown from following a linked $HOME/fleet or worker folder outside Fleet. */
const LINK_GUARD = `if [ -L "$HOME/fleet" ] || [ -L "$HOME/fleet/worker" ]; then echo "refusing: a fleet folder is a link" >&2; exit 3; fi`;
export const RUN_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,120}$/;
/** The run's scratch codex home on the box: the Mac-held login worker-play.ts writes from the spec, or a link to the box's own. */
export const CODEX_DIR = "codexhome";

export type TarEntry = { name: string; kind: "file" | "dir" | "other"; mode: number; data: Uint8Array };

/**
 * Reads a tar archive held in memory, so nothing a box sends is ever unpacked by the tar program: this code sees every
 * entry's type and decides what to write. Regular files and folders are named as such; a link of either kind, a device,
 * a sparse file or anything else is `other` and carries no data. Long names (ustar prefix, pax `path`, GNU L) resolve.
 * Throws on a header it cannot size. Pure.
 */
export function readTar(buf: Uint8Array): TarEntry[] {
  const text = (a: number, b: number) => { let e = a; while (e < b && buf[e] !== 0) e++; return new TextDecoder().decode(buf.subarray(a, e)); };
  const out: TarEntry[] = [];
  let at = 0, longName: string | null = null;
  while (at + 512 <= buf.length) {
    const head = buf.subarray(at, at + 512);
    if (head.every((b) => b === 0)) break;
    invariant((head[124]! & 0x80) === 0, "a tar entry from the box has a size this reader does not take");
    const size = parseInt(text(at + 124, at + 136).trim() || "0", 8);
    invariant(Number.isInteger(size) && size >= 0 && at + 512 + size <= buf.length, "a tar entry from the box runs past the archive");
    const type = String.fromCharCode(head[156] || 48);
    const data = buf.subarray(at + 512, at + 512 + size);
    const prefix = text(at + 257, at + 262) === "ustar" ? text(at + 345, at + 500) : "";
    const own = text(at, at + 100);
    const mode = parseInt(text(at + 100, at + 108).trim() || "644", 8) & 0o777;
    at += 512 + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = new TextDecoder().decode(data).replace(/\0+$/, ""); continue; }
    if (type === "x") {
      for (const rec of new TextDecoder().decode(data).split("\n")) { const m = /^\d+ path=(.*)$/s.exec(rec); if (m) longName = m[1]!; }
      continue;
    }
    if (type === "g" || type === "K") continue;
    const name = longName ?? (prefix ? `${prefix}/${own}` : own);
    longName = null;
    const kind = type === "0" || type === "7" ? "file" : type === "5" ? "dir" : "other";
    out.push({ name: name.replace(/^\.\//, "").replace(/\/+$/, ""), kind, mode, data: kind === "file" ? data : new Uint8Array() });
  }
  return out;
}

async function pipe(transport: Transport, host: WorkerHost, command: string, input?: Uint8Array, timeoutMs = 600_000): Promise<{ code: number; out: Uint8Array; err: string }> {
  const { argv, env } = transport(host, command);
  const p = Bun.spawn(argv, { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: new Uint8Array(out), err };
}
const must = (r: { code: number; err: string }, what: string) => { if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.err.trim().slice(-300)}`); };

const PLAYWRIGHT_FILE = join(import.meta.dir, "..", "jobs", "playwright.ts");
export const PLAY_FILE = join(import.meta.dir, "..", "jobs", "worker-play.ts");
/** The box-side supervisor for a Claude Code run: the same lifeline, inside the OS sandbox (ISC-125). */
export const CLAUDE_PLAY_FILE = join(import.meta.dir, "..", "jobs", "claude-play.ts");
/** claude-play.ts imports this from beside itself on the box for the run's subscription inference endpoint. */
export const INFERENCE_ENDPOINT_FILE = join(import.meta.dir, "..", "jobs", "inference-endpoint.ts");
/** claude-play.ts imports this from beside itself on the box: what its checks judge. */
export const CHECK_SCOPE_FILE = join(import.meta.dir, "..", "jobs", "check-scope.ts");
/** Both play scripts import this from beside themselves on the box: a Mac-held account's credential out of the spec. */
export const RUN_CREDENTIAL_FILE = join(import.meta.dir, "..", "jobs", "run-credential.ts");
/** The box-side Rex view of a run (F19): the play script starts it; the run never depends on it (ISC-236). */
export const VIEW_FILE = join(import.meta.dir, "..", "jobs", "rex-view.ts");

/** The doctrine a run carries, by name in the run's context folder and path in the install (Agents ISC-1124, Fleet ISC-1128). */
export const CONTEXT_FILES = [["CONSTITUTION.md", "LIFEOS/CONSTITUTION.md"], ["PREFERENCES.md", "LIFEOS/USER/CONFIG/PREFERENCES.md"]] as const;

/**
 * The Constitution and the Preferences as they stand in the install right now, for one run to carry. A file the install
 * lacks is left out. A file holding anything secret-shaped stops the run before a byte travels (Fleet ISC-1129). Pure
 * but for reading the two files.
 */
export function contextFiles(root: string = join(lifeosDir(), "..")): { name: string; bytes: Uint8Array }[] {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const [name, rel] of CONTEXT_FILES) {
    let text: string;
    try { text = readFileSync(join(root, rel), "utf8"); } catch { continue; }
    const shape = firstSecretShape(text);
    if (shape) throw new Error(`${rel} holds something shaped like a secret (${shape}); no run carries it to a Fleet machine until it is moved out`);
    out.push({ name, bytes: new TextEncoder().encode(text) });
  }
  return out;
}

function digest(data: Uint8Array | string) {
  return createHash("sha256").update(data).digest("hex");
}

function fingerprint(path: string): string {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return "link:" + digest(readlinkSync(path, "buffer"));
  if (!st.isFile() || st.nlink !== 1 || st.size > SCAN_MAX_BYTES) return "other";
  return digest(readFileSync(path));
}

/** Retry and terminal failure may only discard this coordinator's unlaunched staging tree. */
function clearOwnedStaging(owner: string) {
  invariant(typeof owner === "string" && /^[a-f0-9-]{36}$/.test(owner), "invalid staging owner");
  return `if [ -d "$d" ] && [ ! -L "$d" ] && [ -d "$d/.staging-${owner}" ]; then
  for marker in play.pid out.jsonl unit.result exit ended final.txt ${HANDED_BACK}; do
    [ ! -e "$d/$marker" ] || { echo "refusing to replace a run with $marker" >&2; exit 45; }
  done
  rmdir "$d/.staging-${owner}"
  find "$d" -type d -exec chmod u+rwx {} +
  rm -rf "$d"
fi`;
}

export type Staged = { hashes?: Record<string, string>; host: WorkerHost; id: string; shipped: string[]; stayed: Manifest["stay"]; bytes: number; runner?: WorkerRunner; git?: GitSource };
export type CollectSource = Omit<Staged, "git"> & { git?: Pick<GitSource, "root" | "base" | "key"> };

/**
 * Puts one run on the box: a private run folder, the task folder minus what stays, the brief, the supervisor, and a
 * scratch codex home: empty for a Mac-held account (its login comes in the spec), else holding a link to the box's own
 * codex login. Throws with the reason on any failure, and removes whatever it already put there unless a Linux staging
 * record owns the retry.
 */
export async function stage(o: { host: WorkerHost; id: string; cwd: string; prompt: string; transport?: Transport; runner?: WorkerRunner; git?: GitSource; unit?: boolean; verify?: boolean; verifyReverse?: string; stagingOwner?: string; onToolchain?: (note: string) => void; account?: string; macHeld?: boolean }): Promise<Staged> {
  assertPlacementAllowed(o.host.name);
  const codexAuth = signInPath("codex", o.account ?? "default");
  const linkLogin = o.macHeld ? "" : `if [ -f "${codexAuth}" ]; then ln -s "${codexAuth}" "$d/${CODEX_DIR}/auth.json"; fi`;
  const claude = o.runner === "claude";
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.id);
  const priv = privateTreeRefusal(o.cwd);
  if (priv) throw new Error(priv);
  // Git mode: the box's own worktree of the base commit replaces the copied folder; nothing here travels but a bundle.
  if (textHoldsSecret(new TextEncoder().encode(o.prompt))) throw new Error("the brief holds a credential-shaped value; it never goes to a fleet machine");
  let hashes: Record<string, string> | undefined;
  let m = o.git ? { travel: [], stay: [], bytes: 0 } as Manifest : manifest(o.cwd);
  if (m.bytes > MAX_TRAVEL_BYTES) throw new Error(`the task folder is ${Math.round(m.bytes / 1024 ** 2)} MB, over the ${MAX_TRAVEL_BYTES / 1024 ** 3} GB a worker folder may carry; run it here`);
  // Check retention before creating the run folder. Uncollected runs may already exceed the box's storage limit.
  const room = await pipe(t, o.host, `export PATH=${FLEET_PATH}; ${gcCommand(DEPS_CACHE_BYTES)}`, undefined, 600_000);
  if (room.code !== 0) throw new Error(`${o.host.name} refuses a new run: ${room.err.trim().split("\n").at(-1) || `retention exited ${room.code}`}`);
  // A staging record is saved before the first SSH write. Its run ID alone cannot establish ownership.
  const owner = o.stagingOwner;
  if (owner !== undefined) invariant(o.unit, "invalid staging owner");
  const claim = owner ? `${clearOwnedStaging(owner)}
mkdir "$d"
mkdir "$d/.staging-${owner}"` : 'mkdir "$d"';
  // Never enter the cleanup handler until exclusive creation has succeeded.
  must(await pipe(t, o.host, `set -e; umask 077; ${LINK_GUARD}; d=${d}; mkdir -p "$HOME/fleet/worker"; ${claim}`), "claiming the run folder");
  try {
    must(await pipe(t, o.host, `set -e; umask 077; d=${d}; : > "$d/lease"; ${claude ? `mkdir -p "$d/work" "$d/home" "$d/tmp"` : `mkdir -p "$d/work" "$d/${CODEX_DIR}"; ${linkLogin}`}`), "making the run folder");
    if (o.git) {
      await ensureBase((cmd, input) => pipe(t, o.host, cmd, input), o.git);
      must(await pipe(t, o.host, `set -e; d=${d}; rmdir "$d/work"; ${worktreeAddCommand("$d", o.git)}`), "making the run's worktree");
      // The repo's own toolchain, setup and warm deps run here, outside the agent's sandbox, before the agent starts.
      // Setup runs before the deps are linked: the linked files are the shared master's inodes, which setup could change.
      const home = await pipe(t, o.host, `printf %s "$HOME"`);
      must(home, "reading the box's home folder");
      const runDir = `${new TextDecoder().decode(home.out)}/fleet/worker/${o.id}`;
      invariant(/^\/[A-Za-z0-9._\/-]+$/.test(runDir), `unexpected run folder on the box: ${runDir}`);
      const fallback = o.git.defaultPins;
      const tools = await pipe(t, o.host, `export PATH=${FLEET_PATH}; ${toolchainCommand(runDir, { fallback: fallback?.pins })}`, undefined, 1_200_000);
      if (new TextDecoder().decode(tools.out).startsWith("fallback\n")) {
        const source = fallback ? `pins from origin/${o.git.defaultBranch} at ${fallback.commit}` : "the box default toolchain";
        o.onToolchain?.(`Checkout lacks Node/npm pins. Using ${source}.`);
      }
      must(tools, "fetching the repo's Node and npm");
      for (const [cmd, what, ms] of [[setupCommand(runDir), "running the repo's .fleet/setup.sh", 1_200_000], [depsCommand(runDir), "linking the repo's dependencies", 2_400_000], [gcCommand(DEPS_CACHE_BYTES), "trimming finished runs and caches", 600_000]] as const) {
        must(await pipe(t, o.host, `export PATH=${FLEET_PATH}; ${cmd}`, undefined, ms), what);
      }
      if (o.verifyReverse) {
        invariant(o.verify && claude && /^[a-f0-9]{40}$/.test(o.verifyReverse), "reverse proof requires a verification worktree");
        const changed = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", o.verifyReverse + "^1", o.verifyReverse],
          { cwd: o.git.root, encoding: "utf8" }).split("\0").filter(Boolean);
        const setup = reverseSetup(o.git.base, o.verifyReverse, changed);
        must(await pipe(t, o.host, `set -e; d=${d}; cd "$d/work"; ${setup}`, undefined, 600_000), "reverse-applying the non-test fix");
      }
      must(await pipe(t, o.host, `d=${d}; touch "$d/stamp"`), "stamping the run");
    } else {
      const snap = snapshot(o.cwd, m);
      m = snap.m;
      const listFile = join(mkdtempSync(join(tmpdir(), "fleet-worker-")), "list");
      try {
        hashes = Object.fromEntries(m.travel.map(p => [p, fingerprint(join(snap.root, p))]));
        // NUL-separated and ./-prefixed, so no name is read as a tar option or a -C line.
        writeFileSync(listFile, m.travel.map((p) => `./${p}\0`).join(""));
        await sendArchive(snap.root, listFile, t(o.host, `set -e; d=${d}; tar -xf - -C "$d/work"; touch "$d/stamp"; sleep 1`));
      } finally { rmSync(dirname(listFile), { recursive: true, force: true }); rmSync(snap.root, { recursive: true, force: true }); }
    }
    // Verify commands start at the checkout root even when --cwd selects a nested package.
    const brief: string = !o.verify && o.git && o.git.sub !== "." ? `You are in a git checkout of the whole repository at commit ${o.git.base}. Your task folder is \`${o.git.sub}\`; work there unless the task needs other files.\n\n${o.prompt}` : o.prompt;
    const briefBytes = new TextEncoder().encode(brief);
    if (textHoldsSecret(briefBytes)) throw new Error("the brief holds a credential-shaped value; it never goes to a fleet machine");
    must(await pipe(t, o.host, `d=${d}; cat > "$d/prompt.txt"`, briefBytes), "writing the brief");
    // The doctrine, copied from the install at this moment, read-only, and gone with the run folder (Fleet ISC-1128).
    for (const f of contextFiles()) must(await pipe(t, o.host, `set -e; umask 077; d=${d}; mkdir -p "$d/context"; cat > "$d/context/${f.name}"; chmod 0400 "$d/context/${f.name}"`, f.bytes), `writing ${f.name}`);
    if (claude) await stageClaudeSupervisor(o.host, o.id, t);
    else {
      must(await pipe(t, o.host, `d=${d}; cat > "$d/playwright.ts"`, readFileSync(PLAYWRIGHT_FILE)), "writing browser discovery");
      for (const file of ["morph.ts", "inference-endpoint.ts"]) {
        must(await pipe(t, o.host, `d=${d}; cat > "$d/${file}"`, readFileSync(join(import.meta.dir, "..", "jobs", file))), `writing ${file}`);
      }
      if (o.git) {
        await stageCheckModules(o.host, d, t);
        must(await pipe(t, o.host, `d=${d}; cat > "$d/claude-play.ts"`, readFileSync(CLAUDE_PLAY_FILE)), "writing the check runner");
      }
      must(await pipe(t, o.host, `d=${d}; cat > "$d/play.ts"`, readFileSync(PLAY_FILE)), "writing the supervisor");
      must(await pipe(t, o.host, `d=${d}; cat > "$d/run-credential.ts"`, readFileSync(RUN_CREDENTIAL_FILE)), "writing the credential handoff");
    }
    if (o.unit || o.host.linux) must(await pipe(t, o.host, `d=${d}; cat > "$d/run-caps.ts"`, readFileSync(join(import.meta.dir, "run-caps.ts"))), "writing the cap check");
    must(await pipe(t, o.host, `d=${d}; cat > "$d/view.ts"`, readFileSync(VIEW_FILE)), "writing the Rex view");
  } catch (e) {
    if (!o.unit) await cleanup({ host: o.host, id: o.id, transport: t }).catch(() => undefined);
    throw e;
  }
  return { host: o.host, id: o.id, hashes, shipped: m.travel, stayed: m.stay, bytes: m.bytes, ...(claude ? { runner: "claude" as const } : {}), ...(o.git ? { git: o.git } : {}) };
}

async function stageCheckModules(host: WorkerHost, d: string, transport: Transport) {
  for (const [name, file] of [
    ["check-scope.ts", CHECK_SCOPE_FILE],
    ["check-recipe.ts", join(import.meta.dir, "../jobs/check-recipe.ts")],
    ["KernelLockHandle.ts", join(import.meta.dir, "../../TOOLS/lib/KernelLockHandle.ts")],
  ] as const) {
    must(await pipe(transport, host, `d=${d}; cat > "$d/${name}"`, readFileSync(file)), "writing " + name);
  }
}

export async function stageClaudeSupervisor(host: WorkerHost, id: string, transport: Transport = sshTransport) {
  const d = remoteDir(id);
  await stageSandboxModules(host, id, transport);
  must(await pipe(transport, host, `d=${d}; cat > "$d/play.ts"`, readFileSync(CLAUDE_PLAY_FILE)), "writing the supervisor");
}

/** Shared by the Claude supervisor and command-play, which imports its sandbox. */
export async function stageSandboxModules(host: WorkerHost, id: string, transport: Transport) {
  const d = remoteDir(id);
  must(await pipe(transport, host, `d=${d}; cat > "$d/playwright.ts"`, readFileSync(PLAYWRIGHT_FILE)), "writing browser discovery");
  must(await pipe(transport, host, `d=${d}; cat > "$d/inference-endpoint.ts"`, readFileSync(INFERENCE_ENDPOINT_FILE)), "writing the inference endpoint");
  await stageCheckModules(host, d, transport);
  must(await pipe(transport, host, `d=${d}; cat > "$d/run-credential.ts"`, readFileSync(RUN_CREDENTIAL_FILE)), "writing the credential handoff");
}

/** What the coordinator asks of one codex run on a box. `net: "local"` is CodexProgress's `--net local`. `credential`
 *  is a Mac-held account's token or Codex login (lib/credentials.ts; a Codex one without its refresh token): it travels
 *  only inside this spec. `accountHeld: "mac"` tells the box the account is the Mac's, so a spec without its credential
 *  never falls back to a box sign-in. `broker` is also how a Mac-held Codex run asks for its login again (/codex-login). */
export type RemoteSpec = {
  limits?: import("../jobs/check-recipe").CheckLimits; verifyVite?: { packageDir: string; dirs: string[] };
  model: string; effort: string; sandbox: string; net?: "off" | "local"; title?: string; group?: string;
  checks?: import("./repo").CheckSpec[]; git?: Pick<GitSource, "key" | "base" | "defaultBranch">;
  runId?: string; agentMs?: number; account?: string; accountHeld?: "mac"; credential?: import("./credentials").Credential;
  broker?: { port: number; grant: string; cfAccount?: string };
  mcpServers?: import("../jobs/claude-play").McpEndpoint[];
};

/**
 * The paths a run on a box may not read (ISC-1118): everything a run on this machine is kept from
 * (CodexProgress.ts runDenies: the one credential list every confined lane uses, the Google lanes' sign-in copies,
 * Claude Code's account file, the private security folder), computed for a stand-in home and cut back to paths under
 * the home folder plus the absolute ones, because the box's home is not this one. The box joins them to its own home. Pure.
 */
export function boxDenies(): { home: string[]; abs: string[] } {
  const root = "/lifeos-box-home";
  const d = credentialReadDenies(root, join(root, ".claude")), agy = agyHome({}, root);
  const all = [...new Set([...d.subpath, ...d.literal, agy, agyRunsRoot(agy), join(root, ".claude.json"), join(root, ".claude", "LIFEOS", "USER", "SECURITY"), join(root, ".config", "LIFEOS", "USER", "SECURITY")])];
  return { home: all.filter((p) => p.startsWith(`${root}/`)).map((p) => p.slice(root.length + 1)), abs: all.filter((p) => !p.startsWith(`${root}/`)) };
}

// Read exactly one grant from SSH stdin. Rename only a complete private file, even on a dropped connection.
export function installBrokerGrant(port?: number) {
  if (port !== undefined && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error("invalid Fleet forward port");
  return [
    "umask 077",
    "mkdir -p broker || exit 42",
    "tmp=$(mktemp broker/.grant.XXXXXXXX) || exit 42",
    'dd bs=1 count=64 > "$tmp" 2>/dev/null && grep -Eq "^[0-9a-f]{64}$" "$tmp" &&',
    ...(port === undefined ? [] : [`printf '\\n%s' ${port} >> "$tmp" &&`]),
    'mv -f "$tmp" broker/grant || { rm -f "$tmp"; exit 42; }',
  ].join("\n");
}

// Read over SSH, independent of caller-supplied HTTP headers. Never let an
// unavailable box or a malformed deadline turn into an unbounded grant.
export async function brokerDeadline(host: WorkerHost, id: string, agentMs: number) {
  const result = await pipe(sshTransport, host, `cat ${remoteDir(id)}/broker/deadline`, undefined, 10_000);
  const expiresAt = Number(new TextDecoder().decode(result.out));
  if (result.code !== 0 || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) throw new Error("invalid Fleet broker deadline");
  return Math.min(expiresAt, Date.now() + agentMs);
}

/** The spec travels on SSH stdin, never in an argv or a systemd property, and lands mode 600 in the run folder: with a
 *  Mac-held account's credential in it, the box's play script moves that out before the agent starts. */
export async function writeSpec(host: WorkerHost, id: string, spec: RemoteSpec, caps?: import("./run-caps").RunCaps, transport: Transport = sshTransport) {
  const broker = spec.broker && { port: spec.broker.port, cfAccount: spec.broker.cfAccount };
  const bytes = Buffer.from(JSON.stringify({ ...spec, group: spec.group ?? host.name, broker, deny: boxDenies(), unit: !!caps, caps }));
  // A unit gets its grant on the follow connection, after SSH has bound the reverse forward.
  if (spec.broker && !caps) {
    must(await pipe(transport, host, `cd ${remoteDir(id)} || exit 44\n${installBrokerGrant()}`, Buffer.from(spec.broker.grant)), "writing the broker grant");
  }
  const cmd = `set -e; umask 077; cd ${remoteDir(id)}; cat >spec.tmp; chmod 600 spec.tmp; mv spec.tmp spec.json`;
  must(await pipe(transport, host, cmd, bytes), "writing the private run spec");
}

/** The command that runs codex on the box under the supervisor; its stdin is the lifeline. */
export function playCommand(id: string): string {
  invariant(RUN_ID.test(id), `worker run id must be a short safe label, got ${id}`);
  return `export PATH=${FLEET_PATH}; d=${remoteDir(id)}; ${keepAwake('bun "$d/play.ts" "$d"')}`;
}

/**
 * An ssh transport that also forwards the box's loopback `boxPort` to this machine's `macPort` for the key broker.
 * ClearAllForwardings=yes would drop the -R, so it is flipped; ExitOnForwardFailure makes a taken box port fail the run
 * rather than leave Claude talking to whatever holds that port. Pure over the base transport.
 */
export function forwardTransport(boxPort: number, macPort: number, base: Transport = sshTransport): Transport {
  return (m, command) => {
    const t = base(m, command), argv = t.argv.map((a) => (a === "ClearAllForwardings=yes" ? "ClearAllForwardings=no" : a));
    // A shared SSH master could retain the port beyond the lifetime of this coordinator.
    argv.splice(1, 0, "-T", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes", "-R", `127.0.0.1:${boxPort}:127.0.0.1:${macPort}`);
    return { ...t, argv };
  };
}

/** Spawns the remote run as a detached local process (the ssh), stdin held open, so CodexProgress supervises it like a local child. */
export async function spawnRemote(staged: Staged, spec: RemoteSpec, transport: Transport = sshTransport) {
  invariant(!staged.host.linux, "Linux workers require a transient unit");
  await writeSpec(staged.host, staged.id, spec, undefined, transport);
  const { argv, env } = transport(staged.host, playCommand(staged.id));
  return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } });
}

/** A tar listing entry that would write outside the folder it is unpacked into. Pure. */
export function unsafeEntry(name: string): boolean {
  const n = name.replace(/^\.\//, "");
  return n.startsWith("/") || n.split("/").includes("..");
}

/** `patch`: in git mode, the patch the run handed back and this checkout took, which names the run as that change's builder. */
export type Collected = { final: string; changed: string[]; removed: string[]; skipped: string[]; sessionsDir: string | null; agentTimedOut?: boolean; signal?: string; limited?: boolean; patch?: Uint8Array };

/**
 * The folder `rel` names under `root`, made when missing, walked one part at a time so that no part is a link and no
 * part is a file: a path built that way cannot leave root. Returns the folder, or why it cannot be used. Makes nothing
 * outside root, since it stops at the first part that is not a plain folder.
 */
function safeDir(root: string, rel: string): { ok: true; dir: string } | { ok: false; why: string } {
  let dir = realpathSync(root);
  for (const part of rel.split("/").filter((p) => p && p !== ".")) {
    if (part === "..") return { ok: false, why: "outside the folder" };
    dir = join(dir, part);
    let st: ReturnType<typeof lstatSync> | null = null;
    try { st = lstatSync(dir); } catch { /* missing */ }
    if (!st) { mkdirSync(dir, { mode: 0o755 }); continue; }
    if (st.isSymbolicLink()) return { ok: false, why: "its folder here is a link" };
    if (!st.isDirectory()) return { ok: false, why: "its folder here is a file" };
  }
  return { ok: true, dir };
}

/**
 * Places one regular file's bytes at `rel` under `root`, or says why not. Its folder is walked by safeDir; the
 * bytes go to a temp file beside it and are renamed over the name, so a link or a read-only file already there is
 * replaced rather than written through, and a folder already there is left alone. Keeps the mode.
 */
function placeFile(data: Uint8Array, mode: number, root: string, rel: string): string | null {
  if (unsafeEntry(rel)) return "outside the folder";
  const parent = safeDir(root, dirname(rel));
  if (!parent.ok) return parent.why;
  const dest = join(parent.dir, rel.split("/").pop()!);
  try {
    // A folder emptied by the removals (a folder that became a file there) gives way; one still holding files here never does.
    if (lstatSync(dest).isDirectory()) { if (readdirSync(dest).length) return "a folder here has that name"; rmdirSync(dest); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
  const tmp = join(parent.dir, `.fleet-in-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(tmp, data, { mode: mode || 0o644, flag: "wx" });
  chmodSync(tmp, mode || 0o644);
  renameSync(tmp, dest);
  return null;
}

// Never hash through a redirected parent. Missing leaves can mean a completed deletion on a previous attempt.
function localContent(root: string, rel: string): string | undefined {
  const parts = rel.split("/");
  let dir = root;
  try {
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      const st = lstatSync(dir);
      if (!st.isDirectory()) return st.isSymbolicLink() ? "redirected" : undefined;
    }
    const path = join(root, rel);
    return lstatSync(path).isDirectory() ? "directory" : fingerprint(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function savePartial({ resultDir, reason }: { resultDir: string; reason: string }, data: Uint8Array | string) {
  const target = join(resultDir, `${reason}.patch`);
  // Retries share a slug directory. Preserve any earlier attempt with different edits.
  try {
    if (lstatSync(target).isFile()) {
      if (readFileSync(target).equals(Buffer.from(data))) return;
      renameSync(target, join(resultDir, `${reason}-${crypto.randomUUID()}.patch`));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  writeFileNoFollow(target, data, { mode: 0o600, durable: true });
}

/**
 * After the run: the final message, and for a build run the folder's changes (files written since staging come back;
 * files that were sent and are gone there are removed here, and nothing else here is touched). The box's codex session
 * log lands in `sessionsHome` so the model it ran on can be read. Throws with the reason on a failed step.
 * Only the coordinator knows when it has durably published the result and recovered any outstanding login.
 */
export async function collect(o: { staged: CollectSource; cwd: string; build: boolean; loginExpiredDir?: string; limitOutput?: { events: string; stderrTail: string; resultDir: string }; sessionsHome: string; transport?: Transport }): Promise<Collected> {
  invariant(RUN_ID.test(o.staged.id), `worker run id must be a short safe label, got ${o.staged.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.staged.id), host = o.staged.host;
  const fin = await pipe(t, host, `d=${d}; [ -d "$d" ] || exit 44; if [ -f "$d/final.txt" ]; then cat "$d/final.txt"; fi`);
  must(fin, "reading the final message");
  const final = new TextDecoder().decode(fin.out);
  let changed: string[] = [], removed: string[] = [], skipped: string[] = [], patch: Uint8Array | undefined;
  // The box stopped the agent at its own deadline: its half-done tree is never handed back.
  const to = await pipe(t, host, `d=${d}; [ -d "$d" ] || exit 44; if [ -e "$d/agent-timeout" ]; then echo timeout; elif [ -e "$d/agent-signal" ]; then cat "$d/agent-signal"; fi`);
  must(to, "reading the agent's outcome");
  const outcome = new TextDecoder().decode(to.out).trim();
  const agentTimedOut = outcome === "timeout", signal = outcome.startsWith("SIG") ? outcome : undefined;
  // An expired login leaves recoverable work, but never applies partial edits or parks a quota retry.
  const archive = o.loginExpiredDir ? { resultDir: o.loginExpiredDir, reason: "login-expired" }
    : !agentTimedOut && !signal && o.limitOutput && limitHit(o.limitOutput.stderrTail, o.limitOutput.events, o.staged.runner)
      ? { resultDir: o.limitOutput.resultDir, reason: "limited" } : null;
  const retrieve = archive || (o.build && !agentTimedOut && !signal);
  if (retrieve && o.staged.git) {
    // One patch against the base, checked against local changes: an edit made here meanwhile is merged or reported, never overwritten.
    const p = await pipe(t, host, handbackCommand(d, o.staged.git));
    must(p, "reading the run's patch");
    if (archive) savePartial(archive, p.out);
    else {
      const r = applyPatch(o.staged.git.root, p.out);
      if (!r.ok) throw new Error(`the run's patch did not apply here (${r.why}); files: ${r.files.join(", ")}`);
      changed = r.files;
      patch = p.out;
    }
  } else if (retrieve) {
    const nul = (b: Uint8Array) => new TextDecoder().decode(b).split("\0").filter(Boolean).map((p) => p.replace(/^\.\//, ""));
    const all = await pipe(t, host, `d=${d}; cd "$d/work" && find . \\( -type f -o -type l \\) -print0`);
    must(all, "listing the folder there");
    const there = nul(all.out);
    // Changed means a new inode change time (a write, rename, copy or mode change all set it; unpacking set it before
    // the stamp) or a path that was never sent. Modification time alone misses a rename.
    const touched = await pipe(t, host, `d=${d}; cd "$d/work" && find . -type f -cnewer "$d/stamp" -print0`);
    must(touched, "finding the changed files");
    const sent = new Set(o.staged.shipped), files = new Set(nul(touched.out));
    const links = await pipe(t, host, `d=${d}; cd "$d/work" && find . -type l -print0`);
    must(links, "listing links there");
    const linkSet = new Set(nul(links.out));
    for (const p of there) if (!sent.has(p) && !linkSet.has(p)) files.add(p);
    for (const p of linkSet) if (!sent.has(p)) skipped.push(`${p} (a link; links never come back)`);
    const kept = o.staged.stayed.map((x) => x.path.toLowerCase());
    for (const p of [...files]) { const lp = p.toLowerCase(); const why = stayReason(p) ?? (unsafeEntry(p) ? "outside the folder" : kept.some((k) => lp === k || lp.startsWith(`${k}/`)) ? "kept here at staging" : null); if (why) { files.delete(p); skipped.push(`${p} (${why})`); } }
    changed = [...files].sort();
    // The whole change set is fetched and read before anything here changes, so a failed transfer changes nothing.
    let byName = new Map<string, TarEntry>();
    if (changed.length) {
      const listed = changed.map((p) => `./${p}\0`).join("");
      const got = await pipe(t, host, `d=${d}; cd "$d/work" && tar --null -cf - -T -`, new TextEncoder().encode(listed));
      must(got, "copying the changes back");
      // Read here, never unpacked by tar: only entries this code sees as regular files are written.
      byName = new Map(readTar(got.out).map((e) => [e.name, e]));
      const bad = changed.filter((p) => byName.get(p)?.kind !== "file");
      if (bad.length) throw new Error(`the box's change set is incomplete (${bad.slice(0, 5).join(", ")}); nothing here was changed`);
    }
    // Removals next, so a file that became a folder (or the reverse) has its old shape gone before the new one lands.
    const thereSet = new Set(there);
    const missing = o.staged.shipped.filter(q => !thereSet.has(q));
    if (archive) {
      savePartial(archive, JSON.stringify({
        changed: changed.map(path => {
          const entry = byName.get(path)!;
          return { path, mode: entry.mode, base64: Buffer.from(entry.data).toString("base64") };
        }),
        removed: missing,
      }));
      changed = [];
    }
    // Check the entire write set before removing anything. A matching destination is already collected.
    const pendingDeletes = archive ? [] : missing;
    const planned = new Map(changed.map(p => [p, digest(byName.get(p)!.data)]));
    function action(p: string): "done" | "apply" | "conflict" {
      const local = localContent(o.cwd, p), target = planned.get(p);
      const before = Object.hasOwn(o.staged.hashes ?? {}, p) ? o.staged.hashes![p] : undefined;
      if (local === target && (local === undefined || local !== before)) return "done";
      if (local === "directory") {
        if (!target && changed.some(q => q.startsWith(p + "/"))) return "done";
        if (target && pendingDeletes.some(q => q.startsWith(p + "/"))) return "apply";
      }
      if (sent.has(p) && !before) return "conflict";
      return local === before ? "apply" : "conflict";
    }
    const conflicts = [...pendingDeletes, ...changed].filter(p => action(p) === "conflict");
    if (conflicts.length) throw new Error(`local changes conflict with Fleet edits: ${conflicts.join(", ")}`);
    for (const p of pendingDeletes) {
      const step = action(p);
      if (step === "conflict") throw new Error(`local deletion conflict: ${p}`);
      if (step === "done") { removed.push(p); continue; }
      invariant(!unsafeEntry(p), `a removed path would leave the task folder: ${p}`);
      const parent = safeDir(o.cwd, dirname(p));
      if (!parent.ok) throw new Error(`local deletion conflict: ${p} (${parent.why})`);
      try { unlinkSync(join(parent.dir, p.split("/").pop()!)); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
      removed.push(p);
    }
    for (const p of changed) {
      const step = action(p);
      if (step === "conflict") throw new Error(`local write conflict: ${p}`);
      if (step === "done") continue;
      const e = byName.get(p)!;
      const why = placeFile(e.data, e.mode, o.cwd, p);
      if (why) throw new Error(`local write conflict: ${p} (${why})`);
    }
  }
  let sessionsDir: string | null = null;
  // Only a codex run has a session log to bring home; a Claude run's folder never feeds this cache.
  const ses = o.staged.runner === "claude" ? { code: 1, out: new Uint8Array(), err: "" } : await pipe(t, host, `d=${d}; if [ -d "$d/${CODEX_DIR}/sessions" ]; then cd "$d/${CODEX_DIR}" && tar -cf - sessions; fi`);
  if (o.staged.runner !== "claude") must(ses, "reading the worker sessions");
  if (ses.code === 0 && ses.out.length) {
    mkdirSync(o.sessionsHome, { recursive: true, mode: 0o700 });
    // Only regular files under sessions/ are kept; a link sent as the folder or inside it carries nothing here.
    let kept = 0;
    for (const e of readTar(ses.out)) {
      if (e.kind !== "file" || unsafeEntry(e.name) || !e.name.startsWith("sessions/")) continue;
      const why = placeFile(e.data, 0o600, o.sessionsHome, e.name);
      if (why) throw new Error(`cannot place worker session ${e.name}: ${why}`);
      kept++;
    }
    if (kept) sessionsDir = o.sessionsHome;
  }
  return { final, changed, removed, skipped, sessionsDir, agentTimedOut, signal, limited: archive?.reason === "limited", ...(patch && { patch }) };
}

/** Everything the run hands back is here now; only from this point may the box's retention evict the run. */
export async function acknowledgeHandback(host: WorkerHost, id: string, transport: Transport = sshTransport): Promise<void> {
  must(await pipe(transport, host, `d=${remoteDir(id)}; [ -d "$d" ] || exit 44; : > "$d/${HANDED_BACK}"`), "acknowledging the handback");
}

export async function recoverBrief(host: WorkerHost, id: string, bytes: number): Promise<string> {
  invariant(RUN_ID.test(id) && Number.isSafeInteger(bytes) && bytes > 0, "invalid Fleet brief");
  const result = await pipe(sshTransport, host, `tail -c ${bytes} ${remoteDir(id)}/prompt.txt`);
  must(result, "reading the brief for a limited run");
  if (result.out.length !== bytes || textHoldsSecret(result.out)) throw new Error("cannot recover Fleet brief");
  return new TextDecoder().decode(result.out);
}

/** Removes the run's folder from the box. The box keeps nothing (ISC-14). */
export async function cleanup(o: { host: WorkerHost; id: string; transport?: Transport; stagingOwner?: string }): Promise<void> {
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  if (o.stagingOwner !== undefined) {
    return must(await pipe(o.transport ?? sshTransport, o.host, `set -e; ${LINK_GUARD}; d=${remoteDir(o.id)}; ${clearOwnedStaging(o.stagingOwner)}`, undefined, 60_000), "cleaning interrupted staging");
  }
  must(await pipe(o.transport ?? sshTransport, o.host, `${LINK_GUARD}; d=${remoteDir(o.id)}; { [ -d "$d" ] && find "$d" -type d -exec chmod u+rwx {} + 2>/dev/null; } ; rc=0; if [ -d "$HOME/fleet-repos" ]; then for b in "$HOME"/fleet-repos/*.git; do [ -d "$b" ] && git -C "$b" worktree remove --force "$d/work" 2>/dev/null; done; fi; rm -rf "$d" || rc=1; if [ -d "$HOME/fleet-repos" ]; then for b in "$HOME"/fleet-repos/*.git; do [ -d "$b" ] || continue; git -C "$b" worktree prune || rc=1; l=$(git -C "$b" worktree list --porcelain) || rc=1; printf '%s\\n' "$l" | grep -qxF "worktree $d/work" && rc=1; done; fi; exit $rc`, undefined, 60_000), "cleaning the run folder");
}
