/**
 * Worker lanes on Fleet machines (Fleet ISA F11): a codex worker (Sol, Astra) runs on a fleet box instead of here, and
 * everything about the run except the model's own work stays on the coordinator. Only the task folder travels, minus
 * every credential-named file and the folder's .git; the brief travels as a file; the box signs in to codex with its own
 * login, and nothing it needs is copied from here. The run's events stream back over the same SSH connection, which is
 * also its lifeline: when the connection closes, the run dies and its files go. After it ends, a build run's changes
 * come back into the folder (changed files written, deleted files removed), the box's session log comes back so the
 * model it actually ran on can be read, and the box keeps nothing.
 *
 * CodexProgress.ts calls this when it is given --host; Worker.ts passes --host through. The private trees never leave.
 */
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { defaultClaudeDir } from "../../TOOLS/Paths";
import { firstSecretShape } from "../../../hooks/lib/egress-shapes";
import { agyHome, agyRunsRoot } from "../../TOOLS/lib/AgyHome";
import { credentialReadDenies } from "../../TOOLS/lib/Sandbox";
import { STATE_STALE_S } from "./check";
import { FLEET_PATH, keepAwake } from "./probe";
import { lifeosDir, loadRoster, loadState, sshTransport } from "./roster";
import { CREDENTIAL_NAMES, ENV_TEMPLATE, PRIVATE_PATHS } from "../jobs/run";
import type { FleetState, Machine, MachineState, Transport } from "./types";

export type WorkerHost = { name: string; ssh: string };
/** Which harness a worker run is: codex (F11), Claude Code (F16, inside the OS sandbox claude-play.ts sets up), or a heavy
 *  shell command a busy coordinator sends out (F30, lib/command.ts, inside the same sandbox). */
export type WorkerRunner = "codex" | "claude" | "command";
export type HostPick = { ok: true; host: WorkerHost; why: string } | { ok: false; reason: string };
/** A run this coordinator already placed on a machine (lib/leases.ts): the machine and what the run is counted as taking. */
export type PlacedRun = { host: string; cores: number; ramGb: number; at: string };
/** What one worker run is counted as taking on its machine until the next Fleet check's load reading includes it. */
export const RUN_SIZE = { cores: 2, ramGb: 4 } as const;

/**
 * How much room a machine has for one more run of this size (ISC-246): the free cores and free memory from its last
 * check, less what the runs placed there since that check take, each over the run's size; the smaller of the two.
 * A run placed before the check is already inside its load reading, so only later ones are subtracted. -1 with no
 * load reading. Pure.
 */
export function roomFor(m: MachineState | undefined, placed: PlacedRun[], size: { cores: number; ramGb: number } = RUN_SIZE): number {
  const l = m?.facts?.load;
  if (!l) return -1;
  const checked = Date.parse(m?.at ?? "");
  const since = placed.filter((p) => !(Date.parse(p.at) <= checked));
  const cores = m?.facts?.cores ?? null, ram = m?.facts?.ramGb ?? null;
  const parts: number[] = [];
  if (cores) parts.push((cores * (1 - l.cpuPct / 100) - since.reduce((s, p) => s + p.cores, 0)) / size.cores);
  if (ram) parts.push((ram - l.memUsedGb - since.reduce((s, p) => s + p.ramGb, 0)) / size.ramGb);
  if (!parts.length) parts.push((200 - l.cpuPct - l.memPct) / 100 - since.length);
  return Math.min(...parts);
}

/** The most a task folder may weigh to travel (2 GiB). A larger folder runs here. */
export const MAX_TRAVEL_BYTES = 2 * 1024 ** 3;

/** Why a machine cannot take a codex worker run right now, or null when it can. Pure. */
export function workerRefusal(row: Machine | undefined, m: MachineState | undefined, stateAt: string | undefined, nowMs = Date.now(), runner: WorkerRunner = "codex"): string | null {
  if (!row) return "is not enrolled in Fleet";
  if (row.self) return "is this machine; run without --host";
  if (!m || !stateAt) return "has no Fleet check yet; run fleet check";
  // Use the machine's row timestamp because a check of any peer can refresh the state file timestamp.
  const age = (t: string | undefined) => { const ms = t ? Date.parse(t) : NaN; return Number.isNaN(ms) ? Infinity : nowMs / 1000 - ms / 1000; };
  if (age(m.at) > STATE_STALE_S || age(stateAt) > STATE_STALE_S) return "has a stale Fleet check; run fleet check"; // a missing or unreadable time is stale
  if (!m.reachable) return `is unreachable (${m.error ?? "no answer"})`;
  if (m.trouble) return `is in trouble (${m.trouble.detail}); new runs wait until a check reads it clear`;
  if (!m.capabilities.jobs) return `takes no jobs (${m.capabilities.why.jobs ?? "unknown"})`;
  if (runner === "claude") return claudeRefusal(m);
  if (runner === "command") return commandRefusal(m);
  if (!m.facts?.tools.codex) return "has no codex installed";
  if (!m.facts.logins.codex) return "has codex signed out; sign it in on that machine (codex login --device-auth)";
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
  if (!f.logins.claude) return "has Claude Code signed out; run fleet signin " + m.name;
  if (f.os === "macos" && !f.tools.sandboxExec) return "cannot sandbox a Claude run (no sandbox-exec)";
  if (f.os === "linux" && !f.bwrapOk) return "cannot sandbox a Claude run (" + (f.tools.bwrap ? "bubblewrap is refused" : "no bubblewrap") + ")";
  return null;
}

/**
 * Which machine runs the worker. A name picks that machine or says why it cannot. `auto` (ISC-246) picks, among the
 * eligible machines with room for one more run, the one with the fewest runs already placed on it, then the most room,
 * so runs that start together spread across idle machines before any machine takes a second; it says why none
 * qualify. Pure given its inputs.
 */
export function pickWorkerHost(want: string, o: { roster?: Machine[]; state?: FleetState | null; nowMs?: number; runner?: WorkerRunner; placed?: PlacedRun[]; size?: { cores: number; ramGb: number }; os?: "macos" | "linux" } = {}): HostPick {
  const roster = o.roster ?? loadRoster().machines;
  const state = o.state === undefined ? loadState() : o.state;
  const byName = new Map((state?.machines ?? []).map((m) => [m.name, m]));
  const runner = o.runner ?? "codex";
  const refusal = (r: Machine) => workerRefusal(r, byName.get(r.name), state?.at, o.nowMs, runner);
  if (want !== "auto") {
    const row = roster.find((r) => r.name === want);
    const why = workerRefusal(row, row ? byName.get(row.name) : undefined, state?.at, o.nowMs, runner);
    return why ? { ok: false, reason: `${want} ${why}` } : { ok: true, host: { name: row!.name, ssh: row!.ssh }, why: `${want} as named` };
  }
  const placed = o.placed ?? [];
  const on = (r: Machine) => placed.filter((p) => p.host === r.name);
  const room = (r: Machine) => roomFor(byName.get(r.name), on(r), o.size);
  const full = (r: Machine) => { const m = byName.get(r.name); return (m?.facts?.cores || m?.facts?.ramGb) && room(r) < 1 ? "has no room for another run" : null; };
  // A manual-only machine is used only when named (ISC-263).
  // A run that must see the coordinator's own OS (Fleet ISC-1509) skips machines on another one.
  const osWhy = (r: Machine) => (o.os && byName.get(r.name)?.facts?.os !== o.os ? `is not ${o.os}` : null);
  const why = (r: Machine) => refusal(r) ?? osWhy(r) ?? (r.prefer === "manual" ? "is manual-only; name it to use it" : null) ?? full(r);
  // Less-often machines only when no other has room; then ISC-246's spread (fewest runs placed), with a preferred machine
  // Use preference to break ties after comparing capacity so a preferred machine does not receive every run.
  const less = (r: Machine) => (r.prefer === "less" ? 1 : 0);
  const pref = (r: Machine) => (r.prefer === "prefer" ? 0 : 1);
  const eligible = roster.filter((r) => !r.self && why(r) === null)
    .sort((a, b) => less(a) - less(b) || on(a).length - on(b).length || pref(a) - pref(b) || room(b) - room(a) || a.name.localeCompare(b.name));
  if (!eligible.length) {
    const reasons = roster.filter((r) => !r.self).map((r) => `${r.name} ${why(r)}`);
    return { ok: false, reason: `no fleet machine can take a ${runner === "claude" ? "Claude Code" : runner === "command" ? "heavy command" : "codex"} run: ${reasons.join("; ") || "none enrolled"}` };
  }
  const best = eligible[0]!;
  const n = on(best).length;
  return { ok: true, host: { name: best.name, ssh: best.ssh }, why: `${best.name}: room for ${Math.floor(room(best))} more, ${n === 0 ? "no run" : n === 1 ? "1 run" : `${n} runs`} placed there, best of ${eligible.length} that qualify` };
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
      else { travel.push(rel); bytes += st.isFile() ? st.size : 0; }
    }
  };
  walk(dir);
  return { travel, stay, bytes };
}

/** The box-side layout for one run, under Fleet's own folder so fleet clean and the leftover probe see it (ISC-14). */
export const remoteDir = (id: string) => `"$HOME/fleet/worker/${id}"`;
const RUN_ID = /^[A-Za-z0-9._-]{1,120}$/;
/** The run's scratch codex home on the box, holding only a link to the box's own login. worker-play.ts names the same folder. */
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

async function pipe(transport: Transport, host: WorkerHost, command: string, input?: Uint8Array | ReadableStream<Uint8Array>, timeoutMs = 600_000): Promise<{ code: number; out: Uint8Array; err: string }> {
  const { argv, env } = transport(host, command);
  const p = Bun.spawn(argv, { stdin: input ?? "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out: new Uint8Array(out), err };
}
const must = (r: { code: number; err: string }, what: string) => { if (r.code !== 0) throw new Error(`${what} failed (exit ${r.code}): ${r.err.trim().slice(-300)}`); };

/** The box-side supervisor: imports nothing but node builtins, so the box's own bun runs it. */
export const PLAY_FILE = join(import.meta.dir, "..", "jobs", "worker-play.ts");
/** The box-side supervisor for a Claude Code run: the same lifeline, inside the OS sandbox (ISC-125). */
export const CLAUDE_PLAY_FILE = join(import.meta.dir, "..", "jobs", "claude-play.ts");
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

export type Staged = { host: WorkerHost; id: string; shipped: string[]; stayed: Manifest["stay"]; bytes: number; runner?: WorkerRunner };

/**
 * Puts one run on the box: a private run folder, the task folder minus what stays, the brief, the supervisor, and a
 * scratch codex home holding a link to the box's own codex login. Throws with the reason on any failure, and removes
 * whatever it already put there.
 */
export async function stage(o: { host: WorkerHost; id: string; cwd: string; prompt: string; transport?: Transport; runner?: WorkerRunner }): Promise<Staged> {
  const claude = o.runner === "claude";
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.id);
  const priv = privateTreeRefusal(o.cwd);
  if (priv) throw new Error(priv);
  const m = manifest(o.cwd);
  if (m.bytes > MAX_TRAVEL_BYTES) throw new Error(`the task folder is ${Math.round(m.bytes / 1024 ** 2)} MB, over the ${MAX_TRAVEL_BYTES / 1024 ** 3} GB a worker folder may carry; run it here`);
  try {
    must(await pipe(t, o.host, `set -e; umask 077; d=${d}; chmod -R u+rwX "$d" 2>/dev/null || true; rm -rf "$d"; ${claude ? `mkdir -p "$d/work" "$d/home" "$d/tmp"` : `mkdir -p "$d/work" "$d/${CODEX_DIR}"; if [ -f "$HOME/.codex/auth.json" ]; then ln -s "$HOME/.codex/auth.json" "$d/${CODEX_DIR}/auth.json"; fi`}`), "making the run folder");
    const listFile = join(mkdtempSync(join(tmpdir(), "fleet-worker-")), "list");
    try {
      // NUL-separated and ./-prefixed, so no name is read as a tar option or a -C line.
      writeFileSync(listFile, m.travel.map((p) => `./${p}\0`).join(""));
      const tar = Bun.spawn(["tar", "--null", "-cf", "-", "-C", o.cwd, "-T", listFile], { stdout: "pipe", stderr: "pipe", env: { ...process.env, COPYFILE_DISABLE: "1" } });
      const put = await pipe(t, o.host, `set -e; d=${d}; tar -xf - -C "$d/work"; touch "$d/stamp"; sleep 1`, tar.stdout);
      const tc = await tar.exited;
      if (tc !== 0) throw new Error(`tar of the task folder exited ${tc}: ${(await new Response(tar.stderr).text()).trim().slice(-300)}`);
      must(put, "copying the task folder");
    } finally { rmSync(dirname(listFile), { recursive: true, force: true }); }
    must(await pipe(t, o.host, `d=${d}; cat > "$d/prompt.txt"`, new TextEncoder().encode(o.prompt)), "writing the brief");
    // The doctrine, copied from the install at this moment, read-only, and gone with the run folder (Fleet ISC-1128).
    for (const f of contextFiles()) must(await pipe(t, o.host, `set -e; umask 077; d=${d}; mkdir -p "$d/context"; cat > "$d/context/${f.name}"; chmod 0400 "$d/context/${f.name}"`, f.bytes), `writing ${f.name}`);
    must(await pipe(t, o.host, `d=${d}; cat > "$d/play.ts"`, readFileSync(claude ? CLAUDE_PLAY_FILE : PLAY_FILE)), "writing the supervisor");
    must(await pipe(t, o.host, `d=${d}; cat > "$d/view.ts"`, readFileSync(VIEW_FILE)), "writing the Rex view");
  } catch (e) {
    await cleanup({ host: o.host, id: o.id, transport: t }).catch(() => undefined);
    throw e;
  }
  return { host: o.host, id: o.id, shipped: m.travel, stayed: m.stay, bytes: m.bytes, ...(claude ? { runner: "claude" as const } : {}) };
}

/** What the coordinator asks of one codex run on a box. `net: "local"` is CodexProgress's `--net local`. */
export type RemoteSpec = { model: string; effort: string; sandbox: string; net?: "off" | "local"; title?: string; /** The machine's fleet name: the label of its Rex group (ISC-1559). */ group?: string };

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

/** The command that runs codex on the box under the supervisor; its stdin is the lifeline. */
export function playCommand(id: string, spec: RemoteSpec): string {
  invariant(RUN_ID.test(id), `worker run id must be a short safe label, got ${id}`);
  const json = JSON.stringify({ ...spec, deny: boxDenies() }).replace(/'/g, "'\\''");
  return `export PATH=${FLEET_PATH}; d=${remoteDir(id)}; ${keepAwake(`bun "$d/play.ts" "$d" '${json}'`)}`;
}

/** Spawns the remote run as a detached local process (the ssh), stdin held open, so CodexProgress supervises it like a local child. */
export function spawnRemote(staged: Staged, spec: RemoteSpec, transport: Transport = sshTransport) {
  const { argv, env } = transport(staged.host, playCommand(staged.id, { ...spec, group: spec.group ?? staged.host.name }));
  return spawn(argv[0]!, argv.slice(1), { stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, ...env } });
}

/** A tar listing entry that would write outside the folder it is unpacked into. Pure. */
export function unsafeEntry(name: string): boolean {
  const n = name.replace(/^\.\//, "");
  return n.startsWith("/") || n.split("/").includes("..");
}

export type Collected = { final: string; changed: string[]; removed: string[]; skipped: string[]; sessionsDir: string | null };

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

/**
 * After the run: the final message, and for a build run the folder's changes (files written since staging come back;
 * files that were sent and are gone there are removed here, and nothing else here is touched). The box's codex session
 * log lands in `sessionsHome` so the model it ran on can be read. Throws with the reason on a failed step.
 */
export async function collect(o: { staged: Staged; cwd: string; build: boolean; sessionsHome: string; transport?: Transport }): Promise<Collected> {
  invariant(RUN_ID.test(o.staged.id), `worker run id must be a short safe label, got ${o.staged.id}`);
  const t = o.transport ?? sshTransport, d = remoteDir(o.staged.id), host = o.staged.host;
  const fin = await pipe(t, host, `d=${d}; if [ -f "$d/final.txt" ]; then cat "$d/final.txt"; fi`);
  must(fin, "reading the final message");
  const final = new TextDecoder().decode(fin.out);
  let changed: string[] = [], removed: string[] = [], skipped: string[] = [];
  if (o.build) {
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
    for (const p of [...files]) { const why = stayReason(p) ?? (unsafeEntry(p) ? "outside the folder" : null); if (why) { files.delete(p); skipped.push(`${p} (${why})`); } }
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
    for (const p of o.staged.shipped.filter((q) => !thereSet.has(q))) {
      invariant(!unsafeEntry(p), `a removed path would leave the task folder: ${p}`);
      const parent = safeDir(o.cwd, dirname(p));
      if (!parent.ok) { skipped.push(`${p} (not removed: ${parent.why})`); continue; }
      try { unlinkSync(join(parent.dir, p.split("/").pop()!)); removed.push(p); }
      catch (e) { const code = (e as NodeJS.ErrnoException).code; if (code === "ENOENT" || code === "ENOTDIR") removed.push(p); else if (code === "EISDIR" || code === "EPERM") skipped.push(`${p} (not removed: a folder here)`); else throw e; }
    }
    if (changed.length) {
      const placed: string[] = [];
      for (const p of changed) {
        const e = byName.get(p);
        const why = !e ? "missing from what the box sent" : e.kind !== "file" ? "not a regular file" : placeFile(e.data, e.mode, o.cwd, p);
        if (why) skipped.push(`${p} (${why})`); else placed.push(p);
      }
      changed = placed;
    }
  }
  let sessionsDir: string | null = null;
  // Only a codex run has a session log to bring home; a Claude run's folder never feeds this cache.
  const ses = o.staged.runner === "claude" ? { code: 1, out: new Uint8Array(), err: "" } : await pipe(t, host, `d=${d}; if [ -d "$d/${CODEX_DIR}/sessions" ]; then cd "$d/${CODEX_DIR}" && tar -cf - sessions; fi`);
  if (ses.code === 0 && ses.out.length) {
    mkdirSync(o.sessionsHome, { recursive: true, mode: 0o700 });
    // Only regular files under sessions/ are kept; a link sent as the folder or inside it carries nothing here.
    let kept = 0;
    for (const e of readTar(ses.out)) {
      if (e.kind !== "file" || unsafeEntry(e.name) || !e.name.startsWith("sessions/")) continue;
      if (placeFile(e.data, 0o600, o.sessionsHome, e.name) === null) kept++;
    }
    if (kept) sessionsDir = o.sessionsHome;
  }
  return { final, changed, removed, skipped, sessionsDir };
}

/** Removes the run's folder from the box. The box keeps nothing (ISC-14). */
export async function cleanup(o: { host: WorkerHost; id: string; transport?: Transport }): Promise<void> {
  invariant(RUN_ID.test(o.id), `worker run id must be a short safe label, got ${o.id}`);
  must(await pipe(o.transport ?? sshTransport, o.host, `d=${remoteDir(o.id)}; chmod -R u+rwX "$d" 2>/dev/null; rm -rf "$d"`, undefined, 60_000), "cleaning the run folder");
}
