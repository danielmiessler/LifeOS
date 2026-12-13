/**
 * Leftovers — what the machine watch clears that nobody is using (Vigil ISA F34; machine-overload ISA F2).
 *
 * A pure planner: ps rows, the booted simulators and launchd's job list in, the stops out. PegWatch reads the
 * machine, runs the plan on every watch, and applies it (`applyStops`). Four rules, each with its line:
 *   simulator-idle        a booted iOS Simulator no live session has used for 2 h        → `xcrun simctl shutdown <udid>`
 *   language-server-idle  a language server idle for 6 h, session open or not             → TERM, then KILL
 *   dev-server-idle       a dev server (OrphanReaper's patterns) idle for 12 h, same       → TERM, then KILL
 *   session-runaway       on a CPU peg only: a Claude session's descendant burning half a core for 30 min, any name
 *
 * IDLE FOR N HOURS. ps gives only lifetime CPU time. A process used under 1% of one core over the last N h when either
 * its whole-life CPU time is under 1% of N h (lifetime time bounds the time in any window, so this holds from the first
 * watch), or a sample of its CPU time taken at least N h ago (kept in the watch's state file, one per process every
 * ten minutes at most) shows under 1% of a core since. BURNING for 30 min reads the same samples, else the whole-life
 * average.
 *
 * The older peg rules ride the same planner and guard: a one-shot scan (grep, rg, find, fd, du) at half a core after
 * 10 min, a dev server at half a core after 24 h, and that dev server's own run-dev wrapper when it too is 24 h old.
 *
 * POSITIVE OWNERSHIP (Sol audit 2026-12-12). A process is signalled only when a live claude is above it, or when it is an
 * orphan: re-parented to launchd with nothing live above it but launchd and processes of its own kind. Before that the
 * whole ancestry and every descendant are walked. NEVER STOPPED (ISC-1515): LIFEOS_DETACH_OK on the process, an
 * ancestor or a descendant, or an unread environment on one of ours (unknown protects); a launchd service anywhere above
 * it (a `launchctl list` pid not labelled `application.*`), the session's own host app, or Rex above a session whose
 * claude holds a terminal, being the one host allowed above a session; an app below its session (any `.app/` path, /Volumes included, XPC and extension bundles, /System); an
 * editor anywhere above it; another user's process; a claude process; the watch's own ancestry; anything younger than
 * its line; with `launchctl list` unread, anything at all. The Simulator is reached only through simctl, never a signal.
 *
 * Every stop is one Replay row (`stopEvent`), naming the rule and the program, never its command line, written once the
 * process is confirmed gone. Before each signal the pid's start time and command are read again (pid reuse).
 */

import { invariant } from "../Invariant";

export const SIM_IDLE_S = 2 * 3600;
export const LSP_IDLE_S = 6 * 3600;
export const DEV_IDLE_S = 12 * 3600;
export const RUNAWAY_S = 30 * 60;
/** Idle: under 1% of one core over the window. */
export const IDLE_SHARE = 0.01;
/** Burning: half a core, now and over the window. */
export const RUNAWAY_CPU = 50;
export const RUNAWAY_SHARE = 0.5;
/** A session descendant this busy is sampled, so a later watch can tell how long it has burned. */
export const TRACK_CPU = 25;
export const SAMPLE_EVERY_MS = 10 * 60_000;
export const SAMPLE_KEEP_MS = DEV_IDLE_S * 1000 + 3600_000;
/** Two reads of one process's start time differ by etime's rounding; past this it is another process on the same pid. */
const SAME_START_S = 120;
/** The identity check before a signal: same command, and a start time within this of the planned one. */
const IDENT_START_S = 5;
export const GRACE_MS = 3000;
export const KILL_WAIT_MS = 500;
/** Rex, the terminal multiplexer, runs as a launchd job labelled with this prefix and a per-install hash (main session ruling 2026-12-12: it hosts sessions as an app does). */
export const REX_JOB_PREFIX = "com.superlogical.rex.";
/** macOS `ps` pri of a process at background priority (taskpolicy -b); above it is normal work. */
export const BACKGROUND_PRI = 4;
// The older peg rules (Vigil ISA F32 remediation), now planned and guarded here.
export const SCAN_NAMES = new Set(["grep", "rg", "find", "fd", "du"]);
export const SCAN_MAX_S = 600;
export const DEV_MAX_S = 24 * 3600;

export interface LRow {
  pid: number; ppid: number; uid: number;
  /** ps pcpu: percent of one core, recent. */
  cpu: number;
  /** Lifetime CPU seconds (ps `time`). */
  cpuS: number;
  ageS: number;
  /** The bare command name (ps -c). */
  name: string;
  /** The whole command line. */
  args: string;
  /** ps pri (macOS: 4 at background priority, 31 normal); NaN when unread. */
  pri?: number;
  /** The controlling terminal (ps tty): "??" or empty when none. */
  tty?: string;
  detachOk?: boolean;
}
/** A ps row as PegWatch's older rules read it. */
export interface Row { pid: number; ppid: number; cpu: number; ageS: number; comm: string; args: string }
/** Who a process was when it was planned: a pid with another start or command is another process. */
export interface Ident { start: number; args: string }
export interface SimDevice { udid: string; name: string; state: string }
export type Rule = "simulator-idle" | "language-server-idle" | "dev-server-idle" | "session-runaway" | "scan-runaway" | "dev-runaway";
export interface Stop { rule: Rule; pid: number | null; udid: string | null; label: string; why: string; ageS: number; pegOnly: boolean; key: string; ident?: Ident }
export interface Spared { rule: Rule; pid: number | null; udid: string | null; label: string; why: string }
/** One tracked process: its start (epoch s) and its [ms, cpuS] samples, oldest first. */
export interface Tracked { start: number; samples: [number, number][] }
export interface LeftoverState { procs: Record<string, Tracked>; simUse: Record<string, number> }
export interface PlanInput {
  rows: LRow[];
  /** Booted simulators, or null when simctl was not readable. */
  sims: SimDevice[] | null;
  /**
   * Whether Simulator.app is the frontmost app at this watch (the principal using it himself, ISC-1542): true, false, or
   * null when the frontmost app could not be read, which counts as in use. Missing means not read on this platform.
   */
  simFront?: boolean | null;
  /** launchd's jobs by pid with their label (`launchctl list`), or null when unreadable. */
  launchdJobs: ReadonlyMap<number, string> | null;
  myUid: number;
  selfPid: number;
  now: number;
  state: LeftoverState;
  devPatterns: readonly RegExp[];
  /**
   * Each pid's LIFEOS_DETACH_OK: true declared, false read and clear, null or missing unread (unknown protects). Null
   * for the whole map means not read yet: the plan stops nothing and lists in `envNeeded` whose environments to read.
   */
  detach: ReadonlyMap<number, boolean | null> | null;
}
export interface Plan { stops: Stop[]; spared: Spared[]; next: LeftoverState; envNeeded: number[] }

export const emptyState = (): LeftoverState => ({ procs: {}, simUse: {} });

// ── Recognising programs ─────────────────────────────────────────────────────

const RUNTIME = /^(?:node|nodejs|bun|deno|python[\d.]*|Python)$/;
const LSP_NAME = /^(?:typescript-language-server|tsserver(?:\.js)?|vtsls|gopls|rust-analyzer|(?:based)?pyright(?:-langserver)?(?:\.js)?|sourcekit-lsp|clangd|[\w.@-]+-(?:language-server|langserver)(?:\.js|\.mjs)?)$/;
const base = (p: string): string => p.split("/").pop() ?? p;

/** The executable and, when it is a runtime, the script it runs; options skipped. */
function program(args: string): { exe: string; script: string | null; sub: string | null } {
  const t = args.trim().split(/\s+/);
  const exe = t[0] ?? "";
  const rest = t.slice(1).filter((x) => !x.startsWith("-"));
  return { exe, script: RUNTIME.test(base(exe)) ? (rest[0] ?? null) : null, sub: rest[0] ?? null };
}

/** A language server, judged by the program that runs, never by a word in its arguments. */
export function isLanguageServer(args: string): boolean {
  const { exe, script, sub } = program(args);
  const name = base(exe);
  if (LSP_NAME.test(name)) return true;
  if (script && (LSP_NAME.test(base(script)) || /(?:^|\/)(?:based)?pyright\/(?:dist\/)?langserver\.index\.js$/.test(script))) return true;
  if (name === "biome" && (sub === "lsp-proxy" || sub === "__run_server")) return true;
  return name === "ruff" && sub === "server";
}

/** The short name a stop is reported by: the script a runtime runs, else the program. Never the command line. */
export function labelOf(args: string, name: string): string {
  const { exe, script } = program(args);
  const shown = script ? base(script).replace(/\.(?:m?js|cjs|ts|py)$/, "") : base(exe) || name;
  return (shown || name).slice(0, 60);
}

const isClaude = (r: LRow): boolean => r.name === "claude" || /^(?:\S*\/)?claude(?:\s|$)/.test(r.args);
/** An app's or the system's own process: anything run from inside an app bundle anywhere on disk (/Volumes included), an XPC or extension bundle, or /System. */
const isApp = (r: LRow): boolean => /^\/System\//.test(r.args) || /\.app\//.test(r.args) || /\.(?:xpc|appex)\/Contents\//.test(r.args);
/** The principal's editors, in a terminal or not: a language server under one is the editor's. */
const EDITOR = /^(?:n?vim?|gvim|mvim|emacs(?:-[\d.]+)?|emacsclient|hx|helix|zed|zed-editor|code|code-insiders|codium|cursor|windsurf|kak|micro|nano|subl|sublime_text|idea|webstorm|goland|pycharm|rustrover|clion|phpstorm|rider|fleet|lapce|xed)$/i;
const isEditor = (r: LRow): boolean => EDITOR.test(r.name) || EDITOR.test(base(r.args.trim().split(/\s+/)[0] ?? ""));

// ── Who owns a process ───────────────────────────────────────────────────────

function descendantsOf(pid: number, kids: Map<number, LRow[]>): LRow[] {
  const out: LRow[] = [], todo = [pid], seen = new Set([pid]);
  while (todo.length) for (const c of kids.get(todo.pop()!) ?? []) if (!seen.has(c.pid)) { seen.add(c.pid); out.push(c); todo.push(c.pid); }
  return out;
}

// ── Formatting ───────────────────────────────────────────────────────────────

export function fmtAge(s: number): string {
  if (s >= 2 * 86400) return `${Math.round(s / 86400)} days`;
  if (s >= 3600) return `${Math.round(s / 360) / 10} h`;
  return `${Math.max(1, Math.round(s / 60))} min`;
}
const fmtCpu = (s: number): string => (s >= 120 ? `${Math.round(s / 6) / 10} min` : `${Math.round(s)} s`);

// ── The plan ─────────────────────────────────────────────────────────────────

const startOf = (r: LRow, now: number): number => Math.round(now / 1000 - r.ageS);

/** The newest sample taken at or before `cutoff` and no older than `oldest`, or null: an older sample averages over too long to prove the window. */
function sampleBefore(t: Tracked | undefined, cutoff: number, oldest: number): [number, number] | null {
  let best: [number, number] | null = null;
  for (const s of t?.samples ?? []) if (s[0] <= cutoff) best = s;
  return best && best[0] >= oldest ? best : null;
}

/** Why the process counts as idle for `windowS`, or null. */
function idleFor(r: LRow, windowS: number, t: Tracked | undefined, now: number): string | null {
  if (r.ageS < windowS) return null;
  if (r.cpuS < IDLE_SHARE * windowS) return `idle: ${fmtCpu(r.cpuS)} of CPU in its whole ${fmtAge(r.ageS)} life`;
  const s = sampleBefore(t, now - windowS * 1000, now - 2 * windowS * 1000);
  if (!s) return null;
  const used = r.cpuS - s[1], span = (now - s[0]) / 1000;
  return used >= 0 && used < IDLE_SHARE * span ? `idle: ${fmtCpu(used)} of CPU in the last ${fmtAge(span)}` : null;
}

/** Why the process counts as burning half a core for `windowS`, or null. */
function burning(r: LRow, windowS: number, t: Tracked | undefined, now: number): string | null {
  if (r.cpu < RUNAWAY_CPU || r.ageS < windowS) return null;
  const s = sampleBefore(t, now - windowS * 1000, now - 2 * windowS * 1000);
  const share = s ? (r.cpuS - s[1]) / ((now - s[0]) / 1000) : r.cpuS / r.ageS;
  if (share < RUNAWAY_SHARE) return null;
  return `at ${Math.round(r.cpu)}% now and ${Math.round(share * 100)}% of a core over the last ${fmtAge(s ? (now - s[0]) / 1000 : r.ageS)}`;
}

type Owner = { ok: true; kind: "session" | "orphan" } | { ok: false; why: string };

export function planLeftovers(i: PlanInput): Plan {
  const by = new Map(i.rows.map((r) => [r.pid, r]));
  const kids = new Map<number, LRow[]>();
  for (const r of i.rows) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r]);
  const self = new Set<number>();
  for (let p = by.get(i.selfPid), n = 0; p && n < 64; p = by.get(p.ppid), n++) self.add(p.pid);
  self.add(i.selfPid);
  for (const d of descendantsOf(i.selfPid, kids)) self.add(d.pid);

  /** Every ancestor above the process, nearest first, up to (not including) launchd; null when the chain breaks or loops. */
  const ancestorsOf = (r: LRow): LRow[] | null => {
    const out: LRow[] = [], seen = new Set([r.pid]);
    for (let pid = r.ppid; pid > 1; ) {
      const p = by.get(pid);
      if (!p || seen.has(pid)) return null;
      seen.add(pid); out.push(p); pid = p.ppid;
    }
    return out;
  };
  const isSession = (r: LRow): boolean => (ancestorsOf(r) ?? []).some(isClaude);
  const envNeeded = new Set<number>();
  /** The guard every signal rule passes: positive ownership, then every protection across the whole ancestry and every descendant. */
  const guard = (r: LRow, ownKind: (p: LRow) => boolean, sessionOnly: boolean): Owner => {
    if (r.uid !== i.myUid) return { ok: false, why: "another user's process" };
    if (isClaude(r)) return { ok: false, why: "a Claude session itself" };
    if (r.name === "launchd_sim") return { ok: false, why: "the simulator is shut down only through simctl" };
    if (!i.launchdJobs) return { ok: false, why: "launchd's job list was not readable, so a launchd service could be anywhere above it" };
    const up = ancestorsOf(r);
    if (!up) return { ok: false, why: "its parent left the process table mid-read" };
    const down = descendantsOf(r.pid, kids);
    const session = up.findIndex(isClaude);
    const below = session < 0 ? up : up.slice(0, session);
    // Detach: on the process, any ancestor, any descendant; ours and unread is unknown, and unknown protects. Above the
    // session's claude an environment ps cannot read (an interactive shell, often) is covered by claude's own, which
    // was read and carries what it inherited; a declaration there still protects.
    const strict = session < 0 ? [r, ...up, ...down] : [r, ...up.slice(0, session + 1), ...down];
    const above = session < 0 ? [] : up.slice(session + 1);
    for (const p of [...strict, ...above]) {
      if (p.uid !== i.myUid) continue;
      envNeeded.add(p.pid);
      const d = i.detach?.get(p.pid);
      if (i.detach && d === true) return { ok: false, why: `declared LIFEOS_DETACH_OK (${p === r ? "itself" : down.includes(p) ? "a child" : "a parent"})` };
      if (i.detach && (d === null || d === undefined) && strict.includes(p)) return { ok: false, why: `the environment of ${p === r ? "the process" : down.includes(p) ? "a child" : "a parent"} could not be read` };
    }
    // The one launchd job allowed above a session besides its application.* app is Rex hosting an interactive session:
    // its claude holds a terminal. A claude with no terminal (Relay, workflows, a job-run claude) stays protected.
    const interactive = session >= 0 && !!up[session]!.tty && up[session]!.tty !== "??";
    for (const [n, p] of [r, ...up].entries()) {
      const label = i.launchdJobs.get(p.pid);
      const host = interactive && n - 1 > session && label !== undefined && label.startsWith(REX_JOB_PREFIX);
      if (label !== undefined && !label.startsWith("application.") && !host) return { ok: false, why: `a launchd service (${label}) runs ${p === r ? "it" : "something above it"}` };
      if (isEditor(p)) return { ok: false, why: `started under an editor (${labelOf(p.args, p.name)})` };
    }
    for (const p of [r, ...below]) {
      if (isApp(p)) return { ok: false, why: p === r ? "an app's or the system's own process" : `started by an app (${labelOf(p.args, p.name)})` };
      if (i.launchdJobs.has(p.pid)) return { ok: false, why: `started by an app launchd runs (${i.launchdJobs.get(p.pid)})` };
    }
    if (session >= 0) return { ok: true, kind: "session" };
    if (sessionOnly) return { ok: false, why: "not started by a Claude session" };
    // An orphan: re-parented to launchd, with nothing live above it but its own kind.
    if (up.every(ownKind)) return { ok: true, kind: "orphan" };
    return { ok: false, why: "not started by a Claude session, and something live that is not its kind is above it" };
  };

  const stops: Stop[] = [], spared: Spared[] = [];
  const next: LeftoverState = { procs: {}, simUse: {} };
  const isDev = (p: LRow) => !isLanguageServer(p.args) && i.devPatterns.some((re) => re.test(p.args));
  const isScan = (p: LRow) => SCAN_NAMES.has(base(p.name)) || SCAN_NAMES.has(base(p.args.trim().split(/\s+/)[0] ?? ""));
  const planned = new Set<number>();
  const consider = (r: LRow, rule: Rule, why: string, ownKind: (p: LRow) => boolean, sessionOnly: boolean, pegOnly: boolean) => {
    if (planned.has(r.pid)) return;
    planned.add(r.pid);
    const label = labelOf(r.args, r.name);
    const g = guard(r, ownKind, sessionOnly);
    if (!g.ok) { spared.push({ rule, pid: r.pid, udid: null, label, why: g.why }); return; }
    if (rule === "session-runaway" && !(Number(r.pri) > BACKGROUND_PRI)) {
      spared.push({ rule, pid: r.pid, udid: null, label, why: Number.isNaN(Number(r.pri)) || r.pri === undefined ? "its priority could not be read" : "already at background priority, so it yields to the principal's apps by itself" });
      return;
    }
    const start = startOf(r, i.now);
    stops.push({ rule, pid: r.pid, udid: null, label, why, ageS: r.ageS, pegOnly, key: `${rule}:${r.pid}:${start}`, ident: { start, args: r.args } });
  };

  for (const r of i.rows) {
    if (r.pid <= 1 || self.has(r.pid)) continue;
    const start = startOf(r, i.now);
    const prev = i.state.procs[String(r.pid)];
    const t = prev && Math.abs(prev.start - start) <= SAME_START_S ? prev : undefined;
    const lsp = isLanguageServer(r.args), dev = isDev(r), scan = isScan(r);

    // Sample what a later watch may need to judge: the servers, and a session's busy work.
    if (lsp || dev || (r.cpu >= TRACK_CPU && isSession(r))) {
      const samples = (t?.samples ?? []).filter((s) => i.now - s[0] <= SAMPLE_KEEP_MS);
      const last = samples[samples.length - 1];
      if (!last || i.now - last[0] >= SAMPLE_EVERY_MS) samples.push([i.now, r.cpuS]);
      next.procs[String(r.pid)] = { start: t?.start ?? start, samples };
    }

    const idle = lsp ? idleFor(r, LSP_IDLE_S, t, i.now) : dev ? idleFor(r, DEV_IDLE_S, t, i.now) : null;
    if (idle) { consider(r, lsp ? "language-server-idle" : "dev-server-idle", idle, lsp ? (p) => isLanguageServer(p.args) : isDev, false, false); continue; }
    if (dev) {
      const burn = burning(r, DEV_MAX_S, t, i.now);
      if (burn) {
        consider(r, "dev-runaway", `a dev server ${burn}`, isDev, false, true);
        // Its run-dev wrapper goes with it only when it is itself a dev-server command past the same line (ISC-1422).
        const w = by.get(r.ppid);
        if (w && w.pid > 1 && !self.has(w.pid) && isDev(w) && w.ageS >= DEV_MAX_S) consider(w, "dev-runaway", "the run-dev wrapper of a runaway dev server", isDev, false, true);
        continue;
      }
    }
    if (scan) {
      const burn = burning(r, SCAN_MAX_S, t, i.now);
      if (burn) { consider(r, "scan-runaway", `a scan ${burn}`, isScan, false, true); continue; }
    }
    const burn = burning(r, RUNAWAY_S, t, i.now);
    if (burn && isSession(r)) consider(r, "session-runaway", burn, () => false, true, true);
  }

  // Simulators: boot age from the device's launchd_sim, use from a live session's descendants.
  const sessionWork = i.rows.filter((r) => !self.has(r.pid) && !isClaude(r) && isSession(r));
  const principalUsing = i.simFront === true || i.simFront === null;
  const usedNow = (udid: string) => principalUsing || sessionWork.some((r) => r.args.includes(udid) || /(?:^|[\s/])(?:simctl|xcodebuild)(?:\s|$)/.test(r.args));
  if (i.sims === null) {
    // No inventory this watch: keep every last use seen, refreshed where a session is using the device now.
    for (const [udid, ms] of Object.entries(i.state.simUse)) next.simUse[udid] = usedNow(udid) ? i.now : ms;
  }
  for (const d of i.sims ?? []) {
    if (d.state !== "Booted") continue;
    const lastUse = usedNow(d.udid) ? i.now : i.state.simUse[d.udid];
    if (lastUse !== undefined) next.simUse[d.udid] = lastUse;
    const sim = i.rows.find((r) => r.name === "launchd_sim" && r.args.includes(d.udid));
    if (!sim) { spared.push({ rule: "simulator-idle", pid: null, udid: d.udid, label: d.name, why: "no launchd_sim names it, so its boot time is unknown" }); continue; }
    const idleS = lastUse === undefined ? sim.ageS : Math.min(sim.ageS, (i.now - lastUse) / 1000);
    if (idleS < SIM_IDLE_S) continue;
    stops.push({ rule: "simulator-idle", pid: null, udid: d.udid, label: d.name, why: `booted ${fmtAge(sim.ageS)} ago and no session has used it for ${fmtAge(idleS)}`, ageS: sim.ageS, pegOnly: false, key: `simulator-idle:${d.udid}:${startOf(sim, i.now)}` });
  }
  // Environments not read yet: nothing is signalled until they are.
  return { stops: i.detach ? stops : stops.filter((s) => s.pid === null), spared: i.detach ? spared : spared.filter((s) => s.pid === null), next, envNeeded: [...envNeeded] };
}

/** The older peg rules' pure classifier, kept for PegWatch's ISC-1422 tests: the runaways in `rows` with why. The planner's guarded rules are what act. */
export function runaways(rows: Row[], devPatterns: readonly RegExp[]): { row: Row; why: string }[] {
  const out: { row: Row; why: string }[] = [];
  for (const r of rows) {
    if (r.cpu < RUNAWAY_CPU || r.pid <= 1 || r.pid === process.pid) continue;
    const b = r.comm.split("/").pop() ?? r.comm;
    if (SCAN_NAMES.has(b) && r.ageS >= SCAN_MAX_S) out.push({ row: r, why: `scan ${b} at ${r.cpu}% for ${Math.round(r.ageS / 60)} min` });
    else if (r.ageS >= DEV_MAX_S && devPatterns.some((p) => p.test(r.args))) out.push({ row: r, why: `dev server at ${r.cpu}% for ${Math.round(r.ageS / 3600)} h` });
  }
  return out;
}

/** The wrapper a runaway dev server dies with (its `bun run dev`), or null: only a parent that is itself a dev-server command. */
export function wrapperOf(row: Row, rows: Row[], devPatterns: readonly RegExp[]): number | null {
  const parent = row.ppid > 1 ? rows.find((r) => r.pid === row.ppid) : undefined;
  return parent && devPatterns.some((p) => p.test(parent.args)) ? parent.pid : null;
}

/** The stops to act on now: the peg-only rule waits for a CPU peg. */
export const due = (p: Plan, pegged: boolean): Stop[] => p.stops.filter((s) => pegged || !s.pegOnly);

// ── Acting on it ─────────────────────────────────────────────────────────────

const TITLES: Record<Rule, (l: string) => string> = {
  "simulator-idle": (l) => `Shut down an idle iOS Simulator (${l})`,
  "language-server-idle": (l) => `Stopped an idle language server (${l})`,
  "dev-server-idle": (l) => `Stopped an idle dev server (${l})`,
  "session-runaway": (l) => `Stopped a runaway tool call (${l}) pegging the Mac`,
  "scan-runaway": (l) => `Stopped a runaway scan (${l}) pegging the Mac`,
  "dev-runaway": (l) => `Stopped a runaway dev server (${l}) pegging the Mac`,
};

/** The one Replay row a stop writes: the rule, the program and why, never its command line. */
export function stopEvent(s: Stop, now: number): Record<string, unknown> & { source: "pegwatch"; dedup_key: string } {
  invariant((s.pid === null) !== (s.udid === null), `a stop names a process or a device, not both or neither: ${s.key}`);
  invariant(s.label.length > 0 && s.key.length > 0, "a stop carries a label and a key");
  const runaway = s.rule === "session-runaway" || s.rule === "scan-runaway" || s.rule === "dev-runaway";
  return {
    source: "pegwatch", ts: new Date(now).toISOString(), kind: "infra", severity: runaway ? "medium" : "low",
    title: TITLES[s.rule](s.label).slice(0, 140),
    summary: `${s.pid !== null ? "It was" : "The device was"} ${s.why}.${runaway ? "" : " Nobody was using it; it starts again when needed."}`.slice(0, 1000),
    ref: "LIFEOS/TOOLS/PegWatch.ts", url: null, privacy_class: "personal", dedup_key: `pegwatch:stop:${s.key}`,
    meta: { rule: s.rule, pid: s.pid, udid: s.udid, label: s.label, age_s: Math.round(s.ageS) },
  };
}

export interface StopDeps {
  signal: (pid: number, sig: "SIGTERM" | "SIGKILL") => boolean;
  /** Who holds the pid now (start time and command), or null when nobody does. */
  identity: (pid: number) => Ident | null;
  /** True only once simctl has shut the device down and no longer lists it booted. */
  shutdown: (udid: string) => Promise<boolean>;
  write: (e: Record<string, unknown>) => unknown;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

/** The pid still belongs to the process that was planned: same command, same start within etime's rounding. */
export const sameProcess = (now: Ident | null, planned: Ident | undefined): boolean =>
  now !== null && planned !== undefined && now.args === planned.args && Math.abs(now.start - planned.start) <= IDENT_START_S;

/**
 * TERM each process that is still the one planned, KILL what is still it after the grace, shut the devices down; one
 * Replay row for each stop confirmed done (the process gone, or its pid now someone else's; the device no longer booted).
 */
export async function applyStops(stops: readonly Stop[], deps: StopDeps, graceMs = GRACE_MS): Promise<Stop[]> {
  const sent: Stop[] = [];
  for (const s of stops) if (s.pid !== null && sameProcess(deps.identity(s.pid), s.ident) && deps.signal(s.pid, "SIGTERM")) sent.push(s);
  if (sent.length) {
    await deps.sleep(graceMs);
    let killed = false;
    for (const s of sent) if (sameProcess(deps.identity(s.pid!), s.ident)) { deps.signal(s.pid!, "SIGKILL"); killed = true; }
    if (killed) await deps.sleep(KILL_WAIT_MS);
  }
  const done = sent.filter((s) => !sameProcess(deps.identity(s.pid!), s.ident));
  for (const s of stops) if (s.udid !== null && (await deps.shutdown(s.udid))) done.push(s);
  for (const s of done) deps.write(stopEvent(s, deps.now()));
  return done;
}

/** What the watch log keeps of a stop: the pid, the rule and the program, never the command line. */
export const stopRecord = (s: Stop): { pid: number | null; rule: Rule; label: string } => ({ pid: s.pid, rule: s.rule, label: s.label });

export function formatPlan(p: Plan, pegged: boolean, done: readonly Stop[]): string {
  const lines = [`Leftovers (CPU pegged now: ${pegged ? "yes" : "no"})`];
  const what = (s: { pid: number | null; udid: string | null; label: string }) => `${s.pid !== null ? `pid ${s.pid}` : `device ${s.udid}`} ${s.label}`;
  for (const s of p.stops) {
    const verb = done.includes(s) ? "stopped" : "would stop";
    lines.push(`  ${verb}  ${s.rule}  ${what(s)}: ${s.why}${s.pegOnly ? ` (only on a CPU peg${pegged ? "" : "; not now"})` : ""}`);
  }
  for (const s of p.spared) lines.push(`  spared  ${s.rule}  ${what(s)}: ${s.why}`);
  if (!p.stops.length) lines.push("  nothing to stop");
  return lines.join("\n");
}

/** One watch's step. `plan` prints and touches nothing; `no-fix` stops nothing and keeps the samples; `apply` acts. */
export async function runLeftoverStep(o: {
  pegged: boolean; mode: "apply" | "no-fix" | "plan"; input: PlanInput;
  apply: (stops: Stop[]) => Promise<Stop[]>; save: (s: LeftoverState) => void;
}): Promise<{ plan: Plan; done: Stop[]; text: string }> {
  const plan = planLeftovers(o.input);
  const done = o.mode === "apply" ? await o.apply(due(plan, o.pegged)) : [];
  if (o.mode !== "plan") o.save(plan.next);
  return { plan, done, text: formatPlan(plan, o.pegged, done) };
}

// ── Reading the machine's output ─────────────────────────────────────────────

/** ps `time`: macOS [[dd-]hh:]mm:ss.cc, procps [dd-]hh:mm:ss. NaN when unreadable. */
export function parseCpuTime(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(s.trim());
  if (!m) return NaN;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

function etimeS(s: string): number {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : NaN;
}

/** `ps -ww -Ao pid=,ppid=,uid=,pri=,pcpu=,time=,etime=,tty=,args=` with the bare names from `ps -Aceo pid=,comm=`. Unreadable lines are dropped. */
export function parsePsRows(text: string, names: ReadonlyMap<number, string>): LRow[] {
  return text.split("\n").flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(l);
    if (!m) return [];
    const cpuS = parseCpuTime(m[6]!), ageS = etimeS(m[7]!);
    if (!Number.isFinite(cpuS) || !Number.isFinite(ageS)) return [];
    const pid = Number(m[1]), args = m[9]!.trim();
    return [{ pid, ppid: Number(m[2]), uid: Number(m[3]), pri: Number(m[4]), cpu: Number(m[5]), cpuS, ageS, tty: m[8]!, name: names.get(pid) ?? base(args.split(/\s+/)[0] ?? ""), args }];
  });
}

/** `lsappinfo info -only bundleid <front asn>` output: whether Simulator.app is in front, or null when unreadable (ISC-1542). Pure. */
export function parseFrontSimulator(text: string): boolean | null {
  const m = /bundleID="([^"]+)"/.exec(text);
  return m ? m[1] === "com.apple.iphonesimulator" : null;
}

/** `xcrun simctl list devices booted -j`: the booted devices, or null when the output is not that. */
export function parseSimctl(json: string): SimDevice[] | null {
  try {
    const d = (JSON.parse(json) as { devices?: unknown }).devices;
    if (!d || typeof d !== "object") return null;
    return Object.values(d as Record<string, unknown>).flatMap((list) => (Array.isArray(list) ? list : []))
      .flatMap((x: { udid?: unknown; name?: unknown; state?: unknown }) => (typeof x?.udid === "string" && typeof x.name === "string" && x.state === "Booted" ? [{ udid: x.udid, name: x.name, state: "Booted" }] : []));
  } catch { return null; }
}

/** `launchctl list`: the jobs launchd is running, pid to label (tabs or spaces), or null when the output is not that. */
export function parseLaunchctl(text: string): Map<number, string> | null {
  if (!/^PID\s+Status\s+Label/m.test(text)) return null;
  return new Map(text.split("\n").flatMap((l) => { const m = /^(\d+)\s+\S+\s+(\S.*?)\s*$/.exec(l); return m ? [[Number(m[1]), m[2]!] as [number, string]] : []; }));
}

/**
 * Each pid's LIFEOS_DETACH_OK from `ps -ww -o pid=,command=` against `ps -ww -E -o pid=,command=`: the environment is
 * what follows the plain command on the -E line, so a command line that only mentions the tag never reads as carrying
 * it. True declared, false read and clear, null when no environment follows (unread, or empty: unknown either way).
 */
export function parseEnvState(plain: string, withEnv: string): Map<number, boolean | null> {
  const cmd = new Map<number, string>();
  for (const l of plain.split("\n")) { const m = /^\s*(\d+)\s(.*)$/.exec(l); if (m) cmd.set(Number(m[1]), m[2]!.trim()); }
  const out = new Map<number, boolean | null>();
  for (const l of withEnv.split("\n")) {
    const m = /^\s*(\d+)\s(.*)$/.exec(l);
    if (!m) continue;
    const pid = Number(m[1]), c = cmd.get(pid);
    if (c === undefined) continue;
    const line = m[2]!.trim();
    const env = line.startsWith(c) ? line.slice(c.length).trim() : "";
    out.set(pid, /\S+=/.test(env) ? /(?:^|\s)LIFEOS_DETACH_OK=/.test(env) : null);
  }
  return out;
}

/** The saved state, shape-checked; anything else is a fresh start. */
export function readState(text: string | null): LeftoverState {
  try {
    const s = JSON.parse(text ?? "") as LeftoverState;
    if (!s || typeof s.procs !== "object" || typeof s.simUse !== "object") return emptyState();
    return s;
  } catch { return emptyState(); }
}

export function assertState(s: LeftoverState): void {
  for (const [pid, t] of Object.entries(s.procs)) {
    invariant(/^\d+$/.test(pid) && Number.isFinite(t.start), `leftover state: process ${pid} carries a start`);
    invariant(t.samples.every(([ms, c]) => Number.isFinite(ms) && Number.isFinite(c)), `leftover state: process ${pid} samples are numbers`);
  }
  for (const [udid, ms] of Object.entries(s.simUse)) invariant(udid.length > 0 && Number.isFinite(ms), "leftover state: a simulator use is a time");
}
