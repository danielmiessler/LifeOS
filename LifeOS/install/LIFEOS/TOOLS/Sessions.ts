#!/usr/bin/env bun
/**
 * @version 1.1.1.1
 * Sessions — find the interactive sessions an outage took down, and bring them back.
 *
 *   bun LIFEOS/TOOLS/Sessions.ts list [--since 24h] [--all] [--json]
 *   bun LIFEOS/TOOLS/Sessions.ts restore [<id|name>] [--all] [--since 24h] [--no-continue] [--no-wait] [--dry-run] [--print]
 *   bun LIFEOS/TOOLS/Sessions.ts forget <id> | prune
 *
 * A session is dead when its harness process is gone. Its own transcript says how it died
 * (SessionTranscript.ts): cut off mid-work when its last turn never closed, or only open when it
 * had. `restore` with no target reopens the cut-off ones, each in its own tab at its own
 * directory on that harness's resume, with one first prompt telling it to carry on. `--all` adds
 * the sessions that were open and idle; a name or id restores that one. Tabs open in Rex, in kitty
 * when only its socket is there, and the commands are printed otherwise (or with --print).
 * Slash form: /rs. ISA: a private work record.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type LiveSession, type ProcRow, readSessions, isAlive, aliveSessionIds, argsMatchHarness, defaultProcSnapshot, resumeCommand,
  kittyLaunchArgs, rexLaunchArgs, resolveKittySocket, shellLine, homeRelative, unregisterSession, registryDir, markRestored, unmarkRestored, REX_BLOCK_RE,
} from './LiveSessions';
import { type TurnState, type Written, projectsDir, readTranscript, recentTranscripts, transcriptPath, writtenFiles } from './SessionTranscript';
import { lifeosPath } from './Paths';
import { principalTimezone } from './lib/Timezone';
import { readSessionIdentity } from '../../hooks/lib/session-identity';
import { readMark } from '../../hooks/lib/rex-core';

export interface Row extends LiveSession {
  name: string | null;
  label: string | null;
  alive: boolean;
  /** A registry entry survived: no clean SessionEnd ran, so the session was still open when it died. */
  registered: boolean;
  /** A person ran it in a terminal. Scheduled and SDK runs are never restored. */
  interactive: boolean;
  state: TurnState;
  why: string;
  /** When the session last wrote anything (epoch ms), or null with no transcript. */
  lastActivity: number | null;
  /** The running session that has been writing this dead one's files since it died: its work already has a driver. */
  takenBy?: { sessionId: string; name: string | null; shared: number };
}

export const DEFAULT_WINDOW_MS = 24 * 3_600_000;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** "90m", "24h", "7d" as milliseconds; null for anything else. */
export function parseSince(s: string | undefined): number | null {
  const m = (s ?? '').trim().match(/^(\d+)\s*([mhd])$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2]!.toLowerCase() as 'm' | 'h' | 'd'] : null;
}

export interface GatherOpts {
  /** Transcripts written since this instant are looked at even when the registry no longer names them. */
  sinceMs: number;
  registry?: string;
  projects?: string;
  /** The machine's processes. Read once; an empty list means it could not be read, and gather refuses to go on. */
  procs?: ProcRow[];
  alive?: (e: LiveSession) => boolean;
  aliveIds?: Set<string>;
  identity?: (sessionId: string) => { name: string | null; label: string | null };
  /** What a Rex pane's status mark last held: its state and when that state began (epoch ms). */
  paneState?: (block: string) => { state?: string; since?: number };
  /** The files a transcript's session wrote with its file tools. */
  written?: (path: string) => Written[];
}

const defaultIdentity = (id: string) => { try { const i = readSessionIdentity(id); return { name: i.name ?? null, label: i.label ?? null }; } catch { return { name: null, label: null }; } };
const defaultPaneState = (block: string) => { try { const m = readMark(block); return { state: m.state, since: m.since }; } catch { return {}; } };

/** A dead session's own work is what it wrote in the last stretch before its last write. */
const LAST_STRETCH_MS = 3 * 3_600_000;
/**
 * Taken over is at least two shared files and at least a third of the dead session's last stretch. Sessions on one
 * system can share documentation and ledgers even when their work is unrelated.
 */
const TAKEN_OVER_AT = 2;
const TAKEN_OVER_SHARE = 1 / 3;

/**
 * The running session that has written the most of a dead session's last-stretch files since it died, when that is
 * enough of them. That session is doing the dead one's work, so telling the dead one to carry on would put two on it.
 */
export function takenOverBy(own: Written[], died: number, live: { sessionId: string; writes: Written[] }[]): { sessionId: string; shared: number } | null {
  // Measured back from its last write, not its last record: a session can sit for hours after its work stopped and still take a late notification.
  const before = own.filter((w) => w.at <= died);
  const lastWrite = before.reduce((m, w) => Math.max(m, w.at), 0);
  const mine = new Set(before.filter((w) => w.at >= lastWrite - LAST_STRETCH_MS).map((w) => w.file));
  let best: { sessionId: string; shared: number } | null = null;
  if (mine.size < TAKEN_OVER_AT) return best;
  for (const l of live) {
    const shared = new Set(l.writes.filter((w) => w.at > died && mine.has(w.file)).map((w) => w.file)).size;
    if (shared >= TAKEN_OVER_AT && shared >= mine.size * TAKEN_OVER_SHARE && (!best || shared > best.shared)) best = { sessionId: l.sessionId, shared };
  }
  return best;
}

/** A pane is reused by the next session started in it, so its mark speaks for a dead session only when the working state began before that session's last write. */
const PANE_SLACK_MS = 60_000;

/**
 * Every session restore could care about: each registry entry, plus each interactive session whose
 * transcript was written inside the window and whose entry a clean shutdown removed. Each one
 * carries whether it is running and how its last turn stands.
 */
export function gather(opts: GatherOpts): Row[] {
  const registry = opts.registry ?? registryDir();
  const projects = opts.projects ?? projectsDir();
  // One reading of the process list decides who is running. A list that could not be read (an overloaded machine is
  // the usual reason to be here) would make every running session look dead, so nothing is decided without it.
  const procs = opts.aliveIds && opts.alive ? [] : (opts.procs ?? defaultProcSnapshot());
  if (!(opts.aliveIds && opts.alive) && procs.length === 0) throw new Error('could not read the process list, so nothing can be called dead; try again');
  const aliveIds = opts.aliveIds ?? aliveSessionIds({ dir: registry, procs: () => procs });
  const running = new Map(procs.map((p) => [p.pid, p.args]));
  const alive = opts.alive ?? ((e: LiveSession) => e.pid !== null && argsMatchHarness(running.get(e.pid) ?? '', e.harness));
  const identity = opts.identity ?? defaultIdentity;
  const paneState = opts.paneState ?? defaultPaneState;
  const recent = new Map(recentTranscripts(opts.sinceMs, projects).map((t) => [t.sessionId, t]));
  const rows: Row[] = [];
  const seen = new Set<string>();
  const paths = new Map<string, string>();

  for (const e of readSessions(registry)) {
    seen.add(e.sessionId);
    const isLive = alive(e) || aliveIds.has(e.sessionId);
    const path = recent.get(e.sessionId)?.path ?? (e.harness === 'claude' ? transcriptPath(e.sessionId, e.cwd, projects, false) : null);
    let state: TurnState = 'unknown', why = e.harness === 'claude' ? 'no transcript to resume from' : 'no transcript to read', lastActivity: number | null = null, interactive = true;
    if (path && !isLive) {
      paths.set(e.sessionId, path);
      const read = readTranscript(path);
      state = read.state; why = read.why; interactive = read.interactive;
      try { lastActivity = statSync(path).mtimeMs; } catch { /* gone */ }
      // The turn had closed, but the pane still showed work: the session was waiting on something it had started.
      if (state === 'idle' && e.rex && REX_BLOCK_RE.test(e.rex) && lastActivity !== null) {
        const mark = paneState(e.rex);
        if (mark.state === 'working' && typeof mark.since === 'number' && mark.since <= lastActivity + PANE_SLACK_MS) {
          state = 'interrupted'; why = 'its pane still showed work running when it died';
        }
      }
    } else if (isLive) { why = 'running'; }
    rows.push({ ...e, ...identity(e.sessionId), alive: isLive, registered: true, interactive, state, why, lastActivity });
  }

  for (const t of recent.values()) {
    if (seen.has(t.sessionId) || aliveIds.has(t.sessionId)) continue;
    const read = readTranscript(t.path);
    if (!read.interactive || !read.cwd) continue;
    paths.set(t.sessionId, t.path);
    rows.push({
      sessionId: t.sessionId, harness: 'claude', cwd: read.cwd, pid: null, kitty: null, rex: null,
      startedAt: new Date(t.mtimeMs).toISOString(), ...identity(t.sessionId),
      alive: false, registered: false, interactive: true, state: read.state, why: read.why, lastActivity: t.mtimeMs,
    });
  }
  markTakenOver(rows, { sinceMs: opts.sinceMs, paths, identity, written: opts.written ?? writtenFiles,
    live: [...new Set([...aliveIds, ...rows.filter((r) => r.alive).map((r) => r.sessionId)])].flatMap((id) => { const t = recent.get(id); return t ? [{ sessionId: id, path: t.path }] : []; }) });
  return rows.sort((a, b) => (a.lastActivity ?? Date.parse(a.startedAt)) - (b.lastActivity ?? Date.parse(b.startedAt)));
}

/**
 * Stamps each cut-off session with the running session that has taken its work, when one has. Only a cut-off session
 * is asked: it is the one restore tells to carry on, and a session whose turn had closed reopens with nothing sent.
 */
function markTakenOver(rows: Row[], o: { sinceMs: number; paths: Map<string, string>; live: { sessionId: string; path: string }[]; identity: NonNullable<GatherOpts['identity']>; written: (path: string) => Written[] }): void {
  const dead = rows.filter((r) => !r.alive && r.interactive && r.state === 'interrupted' && !r.restoredAt && r.lastActivity !== null && r.lastActivity >= o.sinceMs && o.paths.has(r.sessionId));
  if (dead.length === 0 || o.live.length === 0) return;
  const earliest = Math.min(...dead.map((r) => r.lastActivity!));
  // Each running transcript is read once; a session that wrote nothing since the first death took over nothing.
  const live = o.live.map((l) => ({ sessionId: l.sessionId, writes: o.written(l.path).filter((w) => w.at > earliest) })).filter((l) => l.writes.length >= TAKEN_OVER_AT);
  if (live.length === 0) return;
  for (const r of dead) {
    const after = live.filter((l) => l.writes.some((w) => w.at > r.lastActivity!));
    if (after.length === 0) continue;
    const by = takenOverBy(o.written(o.paths.get(r.sessionId)!), r.lastActivity!, after);
    if (by) { const i = o.identity(by.sessionId); r.takenBy = { ...by, name: i.label ?? i.name }; }
  }
}

const lastSeen = (r: Row) => r.lastActivity ?? Date.parse(r.startedAt);
/** A Claude session resumes from its transcript; with none on disk there is nothing to reopen. */
const resumable = (r: Row) => r.harness !== 'claude' || r.lastActivity !== null;
const reopenable = (r: Row, sinceMs: number) => !r.alive && r.interactive && resumable(r) && !r.restoredAt && lastSeen(r) >= sinceMs;
const restorable = (r: Row, sinceMs: number) => reopenable(r, sinceMs) && !r.takenBy;

/** Cut-off sessions restore would have told to carry on, held because a running session is already doing their work. */
export function takenOver(rows: Row[], sinceMs: number): Row[] {
  return rows.filter((r) => reopenable(r, sinceMs) && !!r.takenBy);
}

/** Who has a taken-over session's files, in one line. */
export function takenNote(r: Row): string {
  const by = r.takenBy;
  return by ? `${by.sessionId.slice(0, 8)} ${by.name ?? '(unnamed)'} is running and has written ${by.shared} of the files it was working on since it died` : '';
}

/** Dead, a person's, inside the window, not already reopened, and its last turn never closed. */
export function cutOff(rows: Row[], sinceMs: number): Row[] {
  return rows.filter((r) => restorable(r, sinceMs) && r.state === 'interrupted');
}

/** Dead and inside the window with a closed (or unreadable) last turn, still open when it died: what `--all` adds. */
export function openIdle(rows: Row[], sinceMs: number): Row[] {
  return rows.filter((r) => restorable(r, sinceMs) && r.state !== 'interrupted' && r.registered);
}

/** The first prompt a cut-off session gets. It states the situation and the outcome, and approves nothing. */
export function carryOnPrompt(why: string): string {
  return [
    `This session's process died with work unfinished: ${why}. The session-restore command (/rs) reopened it and sent this message; the principal did not type it.`,
    'Everything this session was running when it died is gone: background commands, agents, workflows, servers. Check what actually landed (files, git, the ISA, task output) before relying on any of it, and whether another session has picked this work up since; if one has, say so and stop. Otherwise carry the interrupted work through to done or to a real blocker.',
    'This message approves nothing. If the work had stopped to ask something or was held at a gate, ask again in one line. If nothing was in flight, say so in one line and stop.',
  ].join('\n\n');
}

export function promptFile(sessionId: string): string { return lifeosPath('MEMORY', 'STATE', 'session-restore', `${sessionId}.prompt`); }

export type Terminal = { kind: 'rex'; session: string | null } | { kind: 'kitty'; socket: string } | { kind: 'print' };

/**
 * Where tabs open: the Rex session holding this pane (named by the pane's own id, never left to Rex's default), a kitty
 * this process runs in, the only Rex session on the machine, then a kitty socket an earlier session saved.
 */
export function resolveTerminal(env: NodeJS.ProcessEnv = process.env, rexSessions: () => string[] = listRexSessions, kittySocket: (env: NodeJS.ProcessEnv) => string | null = resolveKittySocket): Terminal {
  if (REX_BLOCK_RE.test(env.REX_BLOCK ?? '')) return { kind: 'rex', session: env.REX_BLOCK! };
  if (env.KITTY_LISTEN_ON) return { kind: 'kitty', socket: env.KITTY_LISTEN_ON };
  const sessions = rexSessions();
  if (sessions.length === 1) return { kind: 'rex', session: sessions[0]! };
  const saved = kittySocket({});
  return saved ? { kind: 'kitty', socket: saved } : { kind: 'print' };
}

function listRexSessions(): string[] {
  try {
    const res = spawnSync('rex', ['--autostart=false', 'ls', '--json'], { encoding: 'utf-8', timeout: 5000 });
    if (res.status !== 0) return [];
    const list = JSON.parse(res.stdout)?.sessions;
    return Array.isArray(list) ? list.map((s: any) => String(s?.session_id ?? '')).filter(Boolean) : [];
  } catch { return []; }
}

export interface Plan { row: Row; continues: boolean; argv: string[]; launch: string[] | null; title: string }

/** The launch for one session: its resume argv, the carry-on prompt only when it was cut off, and the terminal call. */
export function plan(r: Row, term: Terminal, opts: { noContinue?: boolean } = {}): Plan {
  const continues = r.state === 'interrupted' && r.harness === 'claude' && !opts.noContinue;
  const argv = resumeCommand(r, undefined, continues ? promptFile(r.sessionId) : undefined);
  const title = r.label ?? r.name ?? r.harness;
  const launch = term.kind === 'rex' ? rexLaunchArgs(term.session, r, argv, title)
    : term.kind === 'kitty' ? kittyLaunchArgs(term.socket, r, argv, title) : null;
  return { row: r, continues, argv, launch, title };
}

// ───────────────────────────── the command line ─────────────────────────────

function hhmm(ms: number | null): string {
  if (ms === null) return '     ';
  const d = new Date(ms);
  const day = d.toLocaleDateString('en-CA', { timeZone: principalTimezone(), month: '2-digit', day: '2-digit' });
  return `${day} ${d.toLocaleTimeString('en-GB', { timeZone: principalTimezone(), hour: '2-digit', minute: '2-digit' })}`;
}

function fmt(r: Row): string {
  const name = r.label ?? r.name ?? '(unnamed)';
  return `${r.sessionId.slice(0, 8)}  ${hhmm(r.lastActivity)}  ${name.padEnd(30).slice(0, 30)}  ${r.why}`;
}

export interface Parsed { flags: Set<string>; since: string | null; query: string | undefined }

/** The arguments of one subcommand. A flag it does not know is an error, never ignored: `--dryrun` must not run a real restore. */
export function parseArgs(args: string[], known: string[]): Parsed {
  const flags = new Set<string>();
  let since: string | null = null, query: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--since' || a.startsWith('--since=')) {
      const v = a === '--since' ? args[++i] : a.slice('--since='.length);
      if (!v || parseSince(v) === null) throw new Error(`--since takes a span like 90m, 24h or 7d, not "${v ?? ''}"`);
      since = v;
    } else if (a.startsWith('-')) {
      if (!known.includes(a)) throw new Error(`unknown option ${a}; this command takes ${known.join(', ')} and --since <span>`);
      flags.add(a);
    } else if (query === undefined) query = a;
    else throw new Error(`one session at a time: "${query}" and "${a}" were both given`);
  }
  return { flags, since, query };
}

function windowOf(p: Parsed): { sinceMs: number; label: string } {
  return { sinceMs: Date.now() - (p.since ? parseSince(p.since)! : DEFAULT_WINDOW_MS), label: p.since ?? '24h' };
}

/** One session by id prefix or a unique part of its name. A miss in the window looks again across a week, then takes a full id straight from its transcript. */
function pick(all: Row[], q: string, wide = false): Row {
  const byId = all.filter((r) => r.sessionId === q || (q.length >= 6 && r.sessionId.startsWith(q)));
  if (byId.length === 1) return byId[0]!;
  const lq = q.toLowerCase();
  const byName = all.filter((r) => (r.name ?? '').toLowerCase().includes(lq) || (r.label ?? '').toLowerCase().includes(lq));
  if (byName.length === 1) return byName[0]!;
  const c = byId.length ? byId : byName;
  if (c.length === 0 && !wide) return pick(gather({ sinceMs: Date.now() - 7 * 86_400_000 }), q, true);
  if (c.length === 0) {
    // A full id the window and the registry no longer hold: its transcript is still the record.
    const path = SESSION_ID_RE.test(q) ? transcriptPath(q) : null;
    const read = path ? readTranscript(path) : null;
    if (path && read?.cwd) {
      const at = statSync(path).mtimeMs;
      const procs = defaultProcSnapshot();
      if (procs.length === 0) throw new Error('could not read the process list, so nothing can be called dead; try again');
      return { sessionId: q, harness: 'claude', cwd: read.cwd, pid: null, kitty: null, rex: null, startedAt: new Date(at).toISOString(), ...defaultIdentity(q),
        alive: aliveSessionIds({ procs: () => procs }).has(q), registered: false, interactive: read.interactive, state: read.state, why: read.why, lastActivity: at };
    }
    throw new Error(`no session matches "${q}"; run \`list\``);
  }
  throw new Error(`"${q}" matches ${c.length} sessions:\n${c.map(fmt).join('\n')}`);
}

function cmdList(args: string[]): number {
  const p = parseArgs(args, ['--all', '--json']);
  const { sinceMs, label } = windowOf(p);
  const all = gather({ sinceMs });
  if (p.flags.has('--json')) { console.log(JSON.stringify(p.flags.has('--all') ? all : all.filter((r) => !r.alive && lastSeen(r) >= sinceMs), null, 2)); return 0; }
  if (p.flags.has('--all')) {
    if (all.length === 0) { console.log('no sessions on record'); return 0; }
    for (const r of all) console.log(`${r.alive ? 'live' : 'dead'}  ${r.state.padEnd(11)}  ${fmt(r)}`);
    return 0;
  }
  const cut = cutOff(all, sinceMs), idle = openIdle(all, sinceMs);
  const done = all.filter((r) => !r.alive && r.restoredAt && lastSeen(r) >= sinceMs);
  console.log(`Cut off mid-work in the last ${label} (${cut.length}) — \`restore\` reopens these and tells them to carry on`);
  for (const r of cut) console.log(`  ${fmt(r)}`);
  console.log(`\nOpen but idle when they died (${idle.length}) — \`restore --all\` adds these`);
  for (const r of idle) console.log(`  ${fmt(r)}`);
  const held = takenOver(all, sinceMs);
  if (held.length) {
    console.log(`\nLeft closed, a running session has the work (${held.length}) — \`restore <id>\` reopens one anyway`);
    for (const r of held) console.log(`  ${r.sessionId.slice(0, 8)}  ${hhmm(r.lastActivity)}  ${(r.label ?? r.name ?? '(unnamed)').padEnd(30).slice(0, 30)}  ${takenNote(r)}`);
  }
  if (done.length) console.log(`\nAlready reopened (${done.length}): ${done.map((r) => r.sessionId.slice(0, 8)).join(' ')}`);
  console.log(`\n${all.filter((r) => r.alive).length} running. Wider window: --since 7d.`);
  return 0;
}

/** How long a reopened session gets to show up as running before restore says it did not. */
const COME_UP_MS = 30_000;

function runningNow(): Set<string> {
  const procs = defaultProcSnapshot();
  return procs.length ? aliveSessionIds({ procs: () => procs }) : new Set<string>();
}

/** The reopened sessions that never showed up as running inside the limit. */
export function notUp<T extends { sessionId: string }>(opened: T[], opts: { timeoutMs?: number; stepMs?: number; running?: () => Set<string> } = {}): T[] {
  const deadline = Date.now() + (opts.timeoutMs ?? COME_UP_MS), running = opts.running ?? runningNow;
  let missing = opened;
  while (missing.length > 0) {
    const up = running();
    missing = missing.filter((r) => !up.has(r.sessionId));
    if (missing.length === 0 || Date.now() >= deadline) break;
    Bun.sleepSync(opts.stepMs ?? 2000);
  }
  return missing;
}

function cmdRestore(args: string[]): number {
  const p = parseArgs(args, ['--all', '--no-continue', '--dry-run', '--print', '--no-wait']);
  const dry = p.flags.has('--dry-run'), print = p.flags.has('--print'), everything = p.flags.has('--all');
  const { sinceMs, label } = windowOf(p);
  const all = gather({ sinceMs });
  const targets = p.query ? [pick(all, p.query)] : [...cutOff(all, sinceMs), ...(everything ? openIdle(all, sinceMs) : [])];
  const held = p.query ? [] : takenOver(all, sinceMs);
  for (const r of held) console.log(`held ${r.sessionId.slice(0, 8)}  ${r.label ?? r.name ?? r.harness}: ${takenNote(r)}; reopen it anyway with: restore ${r.sessionId.slice(0, 8)}`);
  if (targets.length === 0) {
    const idle = openIdle(all, sinceMs).length;
    console.log(`nothing was cut off mid-work in the last ${label}${!everything && idle ? `; ${idle} session(s) were open but idle (restore --all)` : ''}`);
    return 0;
  }
  const term: Terminal = print ? { kind: 'print' } : resolveTerminal();
  let failures = 0;
  const opened: Row[] = [];
  for (const r of targets) {
    const short = r.sessionId.slice(0, 8);
    if (r.alive) { console.log(`skip ${short}: its ${r.harness} process is still running`); continue; }
    if (!r.interactive) { console.log(`skip ${short}: a scheduled or SDK run, not a terminal session`); continue; }
    if (!resumable(r)) { console.log(`skip ${short}: no transcript to resume from`); continue; }
    // Named outright, so it opens; the person is told who already has its files.
    if (r.takenBy) console.log(`note ${short}: ${takenNote(r)}`);
    const pl = plan(r, term, { noContinue: p.flags.has('--no-continue') });
    const what = `${short}  ${pl.title}`;
    // A preview only: the prompt file it names is written by a real run, so use --print for commands to paste.
    if (dry) { console.log(pl.launch ? shellLine(pl.launch) : `cd ${shellLine([r.cwd])} && ${shellLine(pl.argv)}`); continue; }
    if (pl.continues) {
      const file = promptFile(r.sessionId);
      mkdirSync(join(file, '..'), { recursive: true });
      writeFileSync(file, carryOnPrompt(r.why) + '\n', 'utf-8');
    }
    if (!pl.launch) { console.log(`cd ${shellLine([r.cwd])} && ${shellLine(pl.argv)}`); continue; }
    // One at a time: each resume starts a harness and its hooks, and the usual reason to be here is a machine that was overloaded.
    if (opened.length > 0) Bun.sleepSync(1500);
    // Stamped before the tab opens, so a second restore running beside this one never opens the same session.
    markRestored(r);
    const res = spawnSync(pl.launch[0]!, pl.launch.slice(1), { encoding: 'utf-8', timeout: 15_000 });
    if (res.status === 0) {
      opened.push(r);
      console.log(`restored ${what}  (${r.why}${pl.continues ? '; told to carry on' : '; reopened, nothing sent'})`);
    } else if (res.status === null) {
      // No answer inside the limit: the tab may exist, so the stamp stays and a bare restore will not open a second one.
      failures++;
      console.error(`no answer opening ${what}; check for its tab, and retry with: restore ${short}`);
    } else {
      failures++;
      unmarkRestored(r, r.registered);
      console.error(`failed ${what}: ${(res.stderr || res.stdout || '').trim()}\nrun by hand: cd ${shellLine([r.cwd])} && ${shellLine(pl.argv)}`);
    }
  }
  // A tab that opened is not a session that came back: the launcher can still refuse inside it. Each one has to show up as running.
  if (opened.length > 0 && !p.flags.has('--no-wait')) {
    for (const r of notUp(opened)) {
      failures++;
      console.error(`${r.sessionId.slice(0, 8)}  ${r.label ?? r.name ?? r.harness} has a tab but is not running after ${COME_UP_MS / 1000}s; look at its tab, and retry with: restore ${r.sessionId.slice(0, 8)}`);
    }
  }
  if (!p.query && !dry) {
    const idle = everything ? 0 : openIdle(all, sinceMs).length;
    console.log(`\n${opened.length} reopened in ${term.kind === 'print' ? 'no terminal (commands printed)' : term.kind} from the last ${label}${idle ? `; ${idle} that were open but idle left closed (restore --all)` : ''}${held.length ? `; ${held.length} left closed because a running session has the work` : ''}`);
  }
  return failures ? 1 : 0;
}

function registryRows(): Row[] {
  return readSessions().map((e) => ({ ...e, ...defaultIdentity(e.sessionId), alive: isAlive(e), registered: true, interactive: true, state: 'unknown' as TurnState, why: '', lastActivity: null }));
}

function cmdForget(args: string[]): number {
  const q = args[0];
  if (!q) { console.error('usage: forget <id|name>'); return 2; }
  const r = pick(registryRows(), q, true);
  console.log(unregisterSession(r.sessionId) ? `forgot ${r.sessionId}` : `no entry for ${r.sessionId}`);
  return 0;
}

function cmdPrune(): number {
  let n = 0;
  for (const r of registryRows()) if (!r.alive && unregisterSession(r.sessionId)) n++;
  console.log(`pruned ${n} dead entries from ${homeRelative(registryDir())}`);
  return 0;
}

function main(argv: string[]): number {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case 'list': case 'ls': case undefined: return cmdList(rest);
      case 'restore': case 'rs': return cmdRestore(rest);
      case 'forget': return cmdForget(rest);
      case 'prune': return cmdPrune();
      default:
        console.error('usage: Sessions.ts list [--since 24h] [--all] [--json] | restore [<id|name>] [--all] [--since 24h] [--no-continue] [--no-wait] [--dry-run] [--print] | forget <id> | prune');
        return 2;
    }
  } catch (e) {
    console.error(String(e instanceof Error ? e.message : e));
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
