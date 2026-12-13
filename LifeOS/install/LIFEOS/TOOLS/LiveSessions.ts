#!/usr/bin/env bun
/**
 * @version 1.0.0.7
 * LiveSessions — the harness-agnostic registry of interactive sessions.
 *
 * One file per session under MEMORY/STATE/live-sessions/<id>.json, written at
 * SessionStart by KittyEnvPersist (Claude, and Codex through its bridge).
 * At SessionEnd, SessionCleanup removes it only for a deliberate end (/exit,
 * /logout, /clear); any other end (a closed tab, a reboot) keeps it, stamped
 * with endedAt and endReason, until pruneSessions ages it out (public issue
 * #3237). A session whose terminal was killed never reaches SessionEnd, so its
 * file survives too; a surviving file plus a dead harness pid is exactly what
 * `Sessions.ts restore` looks for.
 *
 * Nothing here talks to a harness. It records which one ran the session, where,
 * and under which pid, and composes that harness's own resume command.
 */

import { closeSync, constants as FS, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir, uptime } from 'node:os';
import { execFileSync } from 'node:child_process';
import { invariant } from './Invariant';
import { getClaudeDir, getLifeosDir, lifeosPath } from './Paths';
import { writeFileNoFollow } from './lib/NoFollowWrite';
import { windowsOwnerOnly } from './lib/WindowsAcl';

export type Harness = 'claude' | 'codex';
export const HARNESSES: readonly Harness[] = ['claude', 'codex'] as const;

export interface KittyRef { listenOn: string; windowId: string }

export interface LiveSession {
  sessionId: string;
  harness: Harness;
  cwd: string;
  /** The harness process, when it could be found from the hook's ancestry. */
  pid: number | null;
  startedAt: string;
  kitty: KittyRef | null;
  /** The Rex pane (block id) the session ran in. Its status mark outlives the pane, so restore can read what it last showed. */
  rex?: string | null;
  /** When `Sessions.ts restore` reopened this session. The reopened session's own SessionStart rewrites the entry and drops it. */
  restoredAt?: string;
  /** When SessionEnd fired for a session whose end kept it restorable (not /exit, /logout or /clear). */
  endedAt?: string;
  /** The SessionEnd `reason` that kept it (other, resume …), when the payload carried one. */
  endReason?: string;
}

/** SessionEnd reasons that mean the principal ended the session on purpose: /exit (or Ctrl-D), /logout, /clear. */
export const FORGET_ON_END: readonly string[] = ['prompt_input_exit', 'logout', 'clear'] as const;
const END_REASON_RE = /^[a-z_]{1,40}$/;

/** Does a session that ended for `reason` leave the registry? Only a deliberate end does; any other reason, or none, keeps it restorable. */
export function forgetOnEnd(reason: string | undefined): boolean {
  return typeof reason === 'string' && FORGET_ON_END.includes(reason);
}

export const REX_BLOCK_RE = /^block:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type PsArgs = (pid: number) => { ppid: number; args: string } | null;
export type PidProbe = (pid: number) => boolean;

export function registryDir(): string { return lifeosPath('MEMORY', 'STATE', 'live-sessions'); }

/** The harness this hook process runs under. The bridges set LIFEOS_HARNESS; Claude sets nothing. */
export function harnessFromEnv(env: NodeJS.ProcessEnv = process.env): Harness {
  const h = env.LIFEOS_HARNESS;
  return h === 'codex' ? h : 'claude';
}

/** Does this argv belong to the harness? Matches the executable name as a whole token. */
export function argsMatchHarness(args: string, harness: Harness): boolean {
  return new RegExp(`(^|[\\s/])${harness}(\\s|$)`).test(args);
}

export const defaultPsArgs: PsArgs = (pid) => {
  try {
    const out = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], { encoding: 'utf-8', timeout: 2000 }).trim();
    const m = out.match(/^\s*(\d+)\s+(.*)$/s);
    return m ? { ppid: Number(m[1]), args: m[2] } : null;
  } catch { return null; }
};

/** Walk up from a hook's parent until the harness process is found. */
export function findHarnessPid(harness: Harness, startPid: number, ps: PsArgs = defaultPsArgs, maxHops = 12): number | null {
  let pid = startPid;
  for (let i = 0; i < maxHops && pid > 1; i++) {
    const row = ps(pid);
    if (!row) return null;
    if (argsMatchHarness(row.args, harness)) return pid;
    pid = row.ppid;
  }
  return null;
}

function entryPath(sessionId: string, dir: string): string {
  invariant(/^[A-Za-z0-9._-]{4,}$/.test(sessionId), `session id is a plain token: ${sessionId}`);
  return join(dir, `${sessionId}.json`);
}

function privateRegistry(dir: string, create = false): boolean {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return false;
  invariant(st.isDirectory(), 'the session registry is a real directory');
  if (process.platform === 'win32') {
    const acl = windowsOwnerOnly(dir);
    invariant(acl.ok, `the session registry is owner-only: ${acl.reason}`);
    return true;
  }
  const uid = process.getuid?.();
  invariant(st.uid === uid, 'the session registry belongs to the current user');
  if ((st.mode & 0o777) !== 0o700) {
    const fd = openSync(dir, FS.O_RDONLY | FS.O_DIRECTORY | FS.O_NOFOLLOW);
    try {
      invariant(fstatSync(fd).uid === uid, 'the session registry belongs to the current user');
      fchmodSync(fd, 0o700);
    } finally {
      closeSync(fd);
    }
  }
  return true;
}

export function registerSession(entry: LiveSession, dir: string = registryDir()): string {
  invariant(HARNESSES.includes(entry.harness), `known harness: ${entry.harness}`);
  invariant(entry.cwd.startsWith('/'), `absolute cwd: ${entry.cwd}`);
  invariant(entry.pid === null || (Number.isInteger(entry.pid) && entry.pid > 1), `pid is null or a real process id: ${entry.pid}`);
  invariant(!Number.isNaN(Date.parse(entry.startedAt)), `startedAt parses: ${entry.startedAt}`);
  invariant(entry.rex == null || REX_BLOCK_RE.test(entry.rex), `rex is null or a block id: ${entry.rex}`);
  invariant(entry.restoredAt === undefined || !Number.isNaN(Date.parse(entry.restoredAt)), `restoredAt parses: ${entry.restoredAt}`);
  invariant(entry.endedAt === undefined || !Number.isNaN(Date.parse(entry.endedAt)), `endedAt parses: ${entry.endedAt}`);
  invariant(entry.endReason === undefined || END_REASON_RE.test(entry.endReason), `endReason is a plain reason word: ${entry.endReason}`);
  const path = entryPath(entry.sessionId, dir);
  privateRegistry(dir, true);
  writeFileNoFollow(path, JSON.stringify(entry, null, 2) + '\n', { root: dir, mode: 0o600 });
  return path;
}

export function unregisterSession(sessionId: string, dir: string = registryDir()): boolean {
  const path = entryPath(sessionId, dir);
  if (!privateRegistry(dir)) return false;
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The SessionEnd step for the registry (public issue #3237). A deliberate end (forgetOnEnd) removes the entry; any
 * other end keeps it restorable, stamped with endedAt and the reason, until pruneSessions ages it out. Returns what
 * happened: 'forgotten', 'kept', or 'absent' when there was no entry to keep.
 */
export function endSession(sessionId: string, reason: string | undefined, dir: string = registryDir(), at: string = new Date().toISOString()): 'forgotten' | 'kept' | 'absent' {
  if (forgetOnEnd(reason)) return unregisterSession(sessionId, dir) ? 'forgotten' : 'absent';
  const entry = readSessions(dir).find((e) => e.sessionId === sessionId);
  if (!entry) return 'absent';
  const endReason = typeof reason === 'string' && END_REASON_RE.test(reason) ? reason : undefined;
  const { endReason: _previous, ...rest } = entry;
  registerSession({ ...rest, endedAt: at, ...(endReason ? { endReason } : {}) }, dir);
  return 'kept';
}

export function readSessions(dir: string = registryDir()): LiveSession[] {
  if (!privateRegistry(dir)) return [];
  const out: LiveSession[] = [];
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (!f.isFile() || !f.name.endsWith('.json')) continue;
    try {
      const e = JSON.parse(readFileSync(join(dir, f.name), 'utf-8')) as LiveSession;
      if (e && typeof e.sessionId === 'string' && HARNESSES.includes(e.harness) && typeof e.cwd === 'string') out.push(e);
    } catch { /* a torn write is not a session */ }
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export const defaultPidProbe: PidProbe = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Retain dead sessions as restorable for a limited time so readers do not scan stale entries indefinitely. */
export const RESTORE_KEEP_DAYS = 7;
/**
 * Removes every entry whose session is dead and started more than `keepDays` ago; a recent dead one stays, since a killed
 * terminal leaves exactly that and `Sessions.ts restore` reads it. Returns the ids removed. Cheap enough for SessionStart.
 */
export function pruneSessions(dir: string = registryDir(), keepDays: number = RESTORE_KEEP_DAYS, now: number = Date.now(), alive: (e: LiveSession) => boolean = (e) => isAlive(e)): string[] {
  invariant(keepDays >= 1, "a dead session stays restorable for at least a day");
  const cutoff = now - keepDays * 86_400_000, removed: string[] = [];
  for (const e of readSessions(dir)) {
    const started = Date.parse(e.startedAt);
    if (!Number.isFinite(started) || started > cutoff || alive(e)) continue;
    if (unregisterSession(e.sessionId, dir)) removed.push(e.sessionId);
  }
  return removed;
}

/** `sysctl -n kern.boottime` output ("{ sec = 1700000000, usec = 0 } Tue Nov 14 ...") as epoch ms, or null. */
export function parseBootTime(out: string): number | null {
  const m = out.match(/\bsec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/);
  return m ? Number(m[1]) * 1000 + Math.floor(Number(m[2]) / 1000) : null;
}

let bootCache: number | null | undefined;
/**
 * When this machine last booted, as epoch ms, read once per process: `sysctl -n kern.boottime` on macOS, the
 * kernel uptime elsewhere. Null when neither can be read, and then liveness skips the boot check.
 */
export function bootTimeMs(): number | null {
  if (bootCache !== undefined) return bootCache;
  let ms: number | null = null;
  if (process.platform === 'darwin') {
    try { ms = parseBootTime(execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { encoding: 'utf-8', timeout: 2000 })); } catch { ms = null; }
  }
  if (ms === null) { const up = uptime(); ms = up > 0 ? Date.now() - up * 1000 : null; }
  bootCache = ms;
  return ms;
}

/**
 * Alive means the recorded pid exists AND still runs the recorded harness.
 * A reused pid running something else is dead for our purposes. No pid means
 * we could not see the harness at start; treat as dead so restore can offer it.
 * A session that started before the last boot is dead whatever its pid runs now:
 * pids start over after a reboot, and a new harness can land on the old number
 * (public PR #3238, @bvcyberguardian).
 */
export function isAlive(entry: LiveSession, probe: PidProbe = defaultPidProbe, ps: PsArgs = defaultPsArgs, bootMs: number | null = bootTimeMs()): boolean {
  if (entry.pid === null) return false;
  const started = Date.parse(entry.startedAt);
  if (bootMs !== null && Number.isFinite(started) && started < bootMs) return false;
  if (!probe(entry.pid)) return false;
  const row = ps(entry.pid);
  return !!row && argsMatchHarness(row.args, entry.harness);
}

// ───────────── which sessions are running right now (the one answer every surface reads) ─────────────

/** One running process: its pid, its argv, and when it started (epoch ms). */
export interface ProcRow { pid: number; args: string; startMs: number }
export type ProcSnapshot = () => ProcRow[];

/** `ps` etime ([[dd-]hh:]mm:ss) as milliseconds. */
export function parseEtime(s: string): number {
  const m = s.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return 0;
  return ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])) * 1000;
}

/** Every process on the machine, in one `ps` call. */
export const defaultProcSnapshot: ProcSnapshot = () => {
  try {
    const now = Date.now();
    const out = execFileSync('ps', ['-axo', 'pid=,etime=,args='], { encoding: 'utf-8', timeout: 3000, maxBuffer: 16 * 1024 * 1024 });
    const rows: ProcRow[] = [];
    for (const line of out.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.*)$/);
      if (m) rows.push({ pid: Number(m[1]), args: m[3]!, startMs: now - parseEtime(m[2]!) });
    }
    return rows;
  } catch { return []; }
};

/** Claude Code's own per-process registry: `sessions/<pid>.json` under its config root, holding that process's session id. */
export function harnessRegistryDir(): string { return join(getClaudeDir(), 'sessions'); }

export interface AliveOpts {
  /** Our registry (default MEMORY/STATE/live-sessions). */
  dir?: string;
  /** Claude Code's per-process registry (default ~/.claude/sessions). */
  harnessDir?: string;
  procs?: ProcSnapshot;
}

let aliveCache: { key: string; at: number; ids: Set<string> } | null = null;
const ALIVE_CACHE_MS = 2000;

/**
 * The ids of every session whose harness process is running now. This is the one answer to "is this session live"
 * (Agents ISA ISC-87): Pulse's work board, the Native tab and the Team tab all read it, and none of them guesses
 * from how recently a row was touched. One `ps` snapshot decides which claude and codex processes run; each running
 * process then names its session from the harness's own registry (Claude Code's `<pid>.json`) and from ours, and when
 * the two disagree (a `/clear` or a resume in the same process) the session that started latest is the live one.
 * A pid that is gone, or now runs something else, holds no session. Cached two seconds, since Pulse polls.
 */
export function aliveSessionIds(opts: AliveOpts = {}): Set<string> {
  const dir = opts.dir ?? registryDir();
  const harnessDir = opts.harnessDir ?? harnessRegistryDir();
  const key = `${dir}\u0000${harnessDir}`;
  if (!opts.procs && aliveCache && aliveCache.key === key && Date.now() - aliveCache.at < ALIVE_CACHE_MS) return new Set(aliveCache.ids);

  const running = new Map<number, { harness: Harness; startMs: number }>();
  for (const p of (opts.procs ?? defaultProcSnapshot)()) {
    const harness = HARNESSES.find((h) => argsMatchHarness(p.args, h));
    if (harness) running.set(p.pid, { harness, startMs: p.startMs });
  }
  // Per running pid, the newest session that names it.
  const best = new Map<number, { sessionId: string; at: number }>();
  const offer = (pid: number, sessionId: string, at: number) => {
    const cur = best.get(pid);
    if (!cur || at > cur.at) best.set(pid, { sessionId, at });
  };

  for (const [pid, proc] of running) {
    if (proc.harness !== 'claude') continue;
    try {
      const j = JSON.parse(readFileSync(join(harnessDir, `${pid}.json`), 'utf-8')) as { sessionId?: unknown; startedAt?: unknown };
      if (typeof j.sessionId === 'string' && j.sessionId.length > 0) offer(pid, j.sessionId, typeof j.startedAt === 'number' ? j.startedAt : proc.startMs);
    } catch { /* no harness file for this process */ }
  }

  if (running.size > 0 && privateRegistry(dir)) {
    // An entry is written at SessionStart, after its process began, so anything older than the oldest running
    // harness cannot name a running one; the stat keeps a poll from parsing a thousand dead entries.
    const oldest = Math.min(...[...running.values()].map((r) => r.startMs)) - 60_000;
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      const path = join(dir, f.name);
      try {
        if (statSync(path).mtimeMs < oldest) continue;
        const e = JSON.parse(readFileSync(path, 'utf-8')) as LiveSession;
        if (!e || typeof e.sessionId !== 'string' || e.pid === null || typeof e.pid !== 'number') continue;
        const proc = running.get(e.pid);
        if (!proc || proc.harness !== e.harness) continue;
        const at = Date.parse(e.startedAt);
        offer(e.pid, e.sessionId, Number.isFinite(at) ? at : 0);
      } catch { /* a torn write is not a session */ }
    }
  }

  const ids = new Set([...best.values()].map((b) => b.sessionId));
  if (!opts.procs) aliveCache = { key, at: Date.now(), ids: new Set(ids) };
  return ids;
}

function real(p: string): string { try { return realpathSync(p); } catch { return p; } }

/**
 * The harness's own resume argv, run from entry.cwd. The launcher moves to the config root unless told to stay,
 * and Claude finds a session only from the directory it ran in, so a session recorded anywhere else resumes with
 * the launcher's local flag. `firstPromptFile` is a prompt the launcher reads once, deletes and submits.
 */
export function resumeCommand(entry: LiveSession, lifeosDir: string = getLifeosDir(), firstPromptFile?: string): string[] {
  switch (entry.harness) {
    case 'claude': {
      const local = real(entry.cwd) !== dirname(real(lifeosDir));
      // The real tree, never a SubRouter slot's folder of links, which is rebuilt under a running tab.
      // The bun binary by its own path: a restored kitty tab starts with kitty's environment, where a bare `bun`
      // may not be on PATH (public PR #3238, @bvcyberguardian).
      return [process.execPath, join(real(lifeosDir), 'TOOLS', 'lifeos.ts'), ...(local ? ['-l'] : []), '-r', entry.sessionId, ...(firstPromptFile ? ['--first-prompt-file', firstPromptFile] : [])];
    }
    case 'codex': return ['codex', 'resume', entry.sessionId];
  }
}

/** Stamps a session as reopened, creating the entry for one the registry no longer held. */
export function markRestored(entry: LiveSession, dir: string = registryDir(), at: string = new Date().toISOString()): string {
  const { sessionId, harness, cwd, pid, startedAt, kitty, rex } = entry;
  return registerSession({ sessionId, harness, cwd, pid, startedAt, kitty, rex: rex ?? null, restoredAt: at }, dir);
}

/** Takes the stamp back after a launch that failed: the entry returns to what it was, or goes when restore had created it. */
export function unmarkRestored(entry: LiveSession, wasRegistered: boolean, dir: string = registryDir()): void {
  if (!wasRegistered) { unregisterSession(entry.sessionId, dir); return; }
  const { sessionId, harness, cwd, pid, startedAt, kitty, rex } = entry;
  registerSession({ sessionId, harness, cwd, pid, startedAt, kitty, rex: rex ?? null }, dir);
}

/** rex argv that opens the resume in a new tab of a Rex session, without taking focus. `session` is a session id or a pane's block id, which names the session that holds it; null leaves the choice to Rex. */
export function rexLaunchArgs(session: string | null, entry: LiveSession, argv: string[], title: string): string[] {
  invariant(argv.length > 0, 'a command to launch');
  const label = title.replace(/^-+/, '').trim() || 'restored';
  return ['rex', 'window', 'new', ...(session ? ['-s', session] : []), label, '-c', entry.cwd, '--focus=false', '--json', '--', ...argv];
}

/**
 * kitty remote-control argv that opens the resume in a new tab at the session's cwd. kitty starts the command with its own
 * environment, not the shell's, so a bare `claude` (which lifeos.ts spawns by name) is not on PATH there; the command runs
 * through a login interactive shell, which reads the PATH the shell rc files set (public issue #3237).
 */
export function kittyLaunchArgs(socket: string, entry: LiveSession, argv: string[], title: string, env: NodeJS.ProcessEnv = process.env): string[] {
  invariant(argv.length > 0, 'a command to launch');
  const shell = env.SHELL && env.SHELL.startsWith('/') ? env.SHELL : '/bin/zsh';
  return ['kitten', '@', '--to', socket, 'launch', '--type=tab', `--cwd=${entry.cwd}`, `--tab-title=${title}`, shell, '-lic', `exec ${shellLine(argv)}`];
}

/** The kitty socket for this terminal: the live env first, then the last one a session persisted. */
export function resolveKittySocket(env: NodeJS.ProcessEnv = process.env, stateDir: string = lifeosPath('MEMORY', 'STATE')): string | null {
  if (env.KITTY_LISTEN_ON) return env.KITTY_LISTEN_ON;
  try {
    const j = JSON.parse(readFileSync(join(stateDir, 'kitty-env.json'), 'utf-8'));
    const s = typeof j?.KITTY_LISTEN_ON === 'string' ? j.KITTY_LISTEN_ON : null;
    if (s && s.startsWith('unix:') && existsSync(s.slice(5))) return s;
  } catch { /* no persisted socket */ }
  return null;
}

/** Shell-quote an argv for the printed fallback. */
export function shellLine(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');
}

export function homeRelative(p: string): string {
  const h = homedir();
  return p.startsWith(h) ? '~' + p.slice(h.length) : p;
}
