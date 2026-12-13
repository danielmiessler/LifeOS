/**
 * Session use (Fleet ISA F27): which Fleet machines each Claude session on this Mac is using, and for what, so the
 * status line can show it on that session's own row and mark those machines in the Fleet area.
 *
 * One small file per run, `MEMORY/STATE/fleet/use/<session>/<id>.json`, written by the launcher as the run starts and
 * removed as it ends, and a per-session wake file beside the folder (`<session>.wake`) touched on both, so the status
 * line redraws at once instead of replaying a frame for up to 30 seconds (STATUSLINE/fast/wake). The holder's process id
 * keeps a row honest: a reader drops a row whose holder is gone, one older than six hours and one it cannot parse.
 * Kept apart from the placement leases (lib/leases.ts) on purpose (a design review's call): a row here never changes
 * where a run is placed (ISC-1127), and the status line reads it without a lock.
 *
 * Never followed: a session folder or a row that is a symlink, or a row that is not a small regular file (review of
 * cbcadfd900). Import-light on purpose: the status line reads it on every refresh.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

export type UseKind = "worker" | "skiff" | "job" | "browser";
export interface UseRow { id: string; session: string; host: string; kind: UseKind; label: string; pid: number; at: string }
export type Alive = (pid: number) => boolean;

const KINDS: ReadonlySet<string> = new Set<UseKind>(["worker", "skiff", "job", "browser"]);
/** A session id that is safe as one directory name (the session-shape file's own rule). */
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROW_FILE = /^[A-Za-z0-9-]{8,64}\.json$/;
const TMP_FILE = /^\.[A-Za-z0-9-]{8,64}\.json\.\d+\.tmp$/;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
/** A row no run outlives: the longest a worker run may take (lib/leases.ts). */
export const USE_LONGEST_MS = 6 * 3_600_000;
/** A row is a few hundred bytes; anything larger is not ours and is never read whole. */
const ROW_MAX_BYTES = 4096;

export const useRoot = (root: string): string => join(root, "MEMORY", "STATE", "fleet", "use");
/** The session name a run is recorded under when no Claude session started it (a scheduled job, a bare CLI call), so every surface still shows it (ISC-1550). */
export const UNATTENDED = "unattended";
/** The wake name every write and removal touches, whatever its session: each session's status line watches it (ISC-1553). */
export const ALL_WAKE = "all";
/** The file the status line's replay gate watches for this session (`wake:MEMORY/STATE/fleet/use/<session>.wake`). */
export const wakePath = (root: string, session: string): string => join(useRoot(root), `${session}.wake`);

/**
 * Whether the holder still runs. Every launcher runs as this user, so EPERM means the id now belongs to another user's
 * process and the holder is gone (review of cbcadfd900).
 */
export const pidAlive: Alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/**
 * A label the status line may draw (ISC-1122): letters, digits, dot, dash and underscore, with one slash only when the
 * name is already two clean parts (a worker's `slug/lane`, whose lane is kept whole and the slug cut to fit), at most 24
 * characters. Callers pass the run's own name; this is the backstop, so a command keeps only its program's name, a path
 * its last part, and a URL, a query or an assignment reads as `run`.
 */
export function safeLabel(s: string): string {
  const first = String(s).trim().split(/\s+/)[0] ?? "";
  if (/:\/\/|[?=&@]/.test(first)) return "run";
  const parts = first.split("/").filter(Boolean);
  const clean = (p: string) => p.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (parts.length === 2 && !first.startsWith("/") && parts.every((p) => SEGMENT.test(p))) {
    const lane = clean(parts[1]!).slice(0, 12), room = 24 - 1 - lane.length;
    const slug = clean(parts[0]!).slice(0, room).replace(/[-.]+$/, "");
    return slug && lane ? `${slug}/${lane}` : lane || slug || "run";
  }
  return clean(parts.at(-1) ?? "").slice(0, 24).replace(/[-.]+$/, "") || "run";
}

/**
 * The session a launcher runs for: `LIFEOS_FLEET_SESSION` when a caller names one, else Claude Code's own
 * `CLAUDE_CODE_SESSION_ID`, which a session's subagents inherit. A test run (`NODE_ENV=test`) records nothing unless it
 * names its session, so a suite never writes into the live session's row.
 */
export function sessionOf(env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.LIFEOS_FLEET_SESSION;
  const s = named || (env.NODE_ENV === "test" ? undefined : env.CLAUDE_CODE_SESSION_ID);
  return s && SESSION_ID.test(s) ? s : null;
}

function parseRow(text: string): UseRow | null {
  try {
    const r = JSON.parse(text) as Partial<UseRow>;
    if (typeof r.id !== "string" || typeof r.session !== "string" || !SESSION_ID.test(r.session)) return null;
    if (typeof r.host !== "string" || !HOST.test(r.host) || typeof r.kind !== "string" || !KINDS.has(r.kind)) return null;
    if (typeof r.label !== "string" || !Number.isInteger(r.pid) || (r.pid as number) <= 0) return null;
    if (typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) return null;
    return { id: r.id, session: r.session, host: r.host, kind: r.kind as UseKind, label: safeLabel(r.label), pid: r.pid as number, at: r.at };
  } catch { return null; }
}

const isLive = (r: UseRow, nowMs: number, alive: Alive): boolean => {
  const age = nowMs - Date.parse(r.at);
  return age < USE_LONGEST_MS && age > -60_000 && alive(r.pid);
};

/** A real directory, never a symlink to one. */
const isDir = (p: string): boolean => { try { return lstatSync(p).isDirectory(); } catch { return false; } };

/**
 * Every row file in one session's folder, parsed or null. Read only: nothing here opens a file for writing (ISC-1127).
 * A folder or row that is a symlink, a row that is not a regular file and one over 4 KiB are skipped unread.
 */
function rowsIn(dir: string): { name: string; row: UseRow | null }[] {
  if (!isDir(dirname(dir)) || !isDir(dir)) return [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: { name: string; row: UseRow | null }[] = [];
  for (const name of names) {
    if (!ROW_FILE.test(name)) continue;
    const p = join(dir, name);
    try { const st = lstatSync(p); if (!st.isFile() || st.size > ROW_MAX_BYTES) continue; } catch { continue; }
    let text: string;
    try { text = readFileSync(p, "utf8"); } catch { continue; }
    out.push({ name, row: parseRow(text) });
  }
  return out;
}

/** This session's live use, oldest first (ISC-1123): never another session's, never a dead, old or torn row. */
export function sessionUse(session: string | null | undefined, o: { root: string; nowMs?: number; alive?: Alive }): UseRow[] {
  if (!session || !SESSION_ID.test(session)) return [];
  const nowMs = o.nowMs ?? Date.now(), alive = o.alive ?? pidAlive;
  return rowsIn(join(useRoot(o.root), session))
    .map((x) => x.row)
    .filter((r): r is UseRow => r !== null && r.session === session && isLive(r, nowMs, alive))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

/**
 * Every live run out on the fleet from this Mac, whoever started it (ISC-1550), oldest first: each session's folder read
 * by the same rule as sessionUse. Read only and lock-free, so the status line and Pulse may call it on every draw.
 */
export function allUse(o: { root: string; nowMs?: number; alive?: Alive }): UseRow[] {
  const nowMs = o.nowMs ?? Date.now(), alive = o.alive ?? pidAlive, base = useRoot(o.root);
  if (!isDir(base)) return [];
  let names: string[];
  try { names = readdirSync(base); } catch { return []; }
  const out: UseRow[] = [];
  for (const s of names) {
    if (!SESSION_ID.test(s)) continue;
    for (const x of rowsIn(join(base, s))) if (x.row !== null && x.row.session === s && isLive(x.row, nowMs, alive)) out.push(x.row);
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
}

/** Touch the session's wake file, creating it, so the status line redraws now. */
function touchWake(root: string, session: string): void {
  if (!isDir(useRoot(root))) return;
  touchOne(wakePath(root, session));
  // Whatever became of the session's own file, every session's status line is told (ISC-1553).
  if (session !== ALL_WAKE) touchOne(wakePath(root, ALL_WAKE));
}
/** Create or touch one wake file. Never through a link: the open refuses one, and the time is set on the open file, not the path. */
function touchOne(p: string): void {
  try {
    const fd = openSync(p, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { if (fstatSync(fd).isFile()) { const t = new Date(); futimesSync(fd, t, t); } } finally { closeSync(fd); }
  } catch { /* display only */ }
}

/** Clear dead rows, stale temp files and the empty folder of one session (a writer's own sweep, ISC-1123). */
function sweep(dir: string, keep: string | null, nowMs: number, alive: Alive): void {
  if (!isDir(dirname(dir)) || !isDir(dir)) return;
  for (const x of rowsIn(dir)) if (x.row === null || (x.row.id !== keep && !isLive(x.row, nowMs, alive))) { try { rmSync(join(dir, x.name), { force: true }); } catch { /* left for the next writer */ } }
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) if (TMP_FILE.test(n)) { try { const st = lstatSync(join(dir, n)); if (st.isFile() && nowMs - st.mtimeMs > 60_000) rmSync(join(dir, n), { force: true }); } catch { /* gone */ } }
  if (keep === null) { try { rmdirSync(dir); } catch { /* a run is still out */ } }
}

/** Rows this process still holds, removed on exit if the run never reached its own end. */
const held = new Map<string, { root: string; session: string }>();
let exitHooked = false;
const dropHeld = (): void => {
  for (const [f, h] of held) {
    try { rmSync(f, { force: true }); } catch { /* the next reader drops it */ }
    try { rmdirSync(dirname(f)); } catch { /* another run of this session is still out */ }
    touchWake(h.root, h.session);
  }
  held.clear();
};

/**
 * Record that this process is using `host` for the session it runs in (ISC-1121), and return the function that ends it.
 * Display only: nothing here ever throws into a launcher, and any failure records nothing. Outside a Claude session the
 * run is recorded as unattended (ISC-1550); a test run that names no session records nothing.
 */
export function beginUse(o: { root: string; host: string; kind: UseKind; label: string; env?: NodeJS.ProcessEnv; pid?: number; nowMs?: number; alive?: Alive }): () => void {
  try {
    const env = o.env ?? process.env;
    // No Claude session started it: recorded all the same (ISC-1550), except in a test run, which records only what it names.
    const session = sessionOf(env) ?? (env.NODE_ENV === "test" ? null : UNATTENDED);
    if (!session || typeof o.host !== "string" || !HOST.test(o.host) || !KINDS.has(o.kind) || typeof o.root !== "string" || !o.root) return () => {};
    const pid = o.pid ?? process.pid;
    if (!Number.isInteger(pid) || pid <= 0) return () => {};
    const nowMs = o.nowMs ?? Date.now(), alive = o.alive ?? pidAlive;
    const row: UseRow = { id: randomUUID(), session, host: o.host, kind: o.kind, label: safeLabel(o.label), pid, at: new Date(nowMs).toISOString() };
    const base = useRoot(o.root), dir = join(base, session), file = join(dir, `${row.id}.json`);
    // A sibling run of this session may remove the empty folder between our mkdir and our write, so try a few times (the
    // unattended folder is shared by every run no session started). The temp
    // file is created exclusively, so nothing planted at its name is ever written through.
    let written = false;
    for (let i = 0; i < 4 && !written; i++) {
      const tmp = join(dir, `.${row.id}.json.${process.pid}.tmp`);
      try {
        mkdirSync(base, { recursive: true, mode: 0o700 });
        if (!isDir(base)) return () => {};
        try { mkdirSync(dir, { mode: 0o700 }); } catch { /* already there */ }
        if (!isDir(dir)) return () => {};
        const fd = openSync(tmp, "wx", 0o600);
        try { writeSync(fd, JSON.stringify(row) + "\n"); } finally { closeSync(fd); }
        renameSync(tmp, file);
        written = true;
      } catch { try { rmSync(tmp, { force: true }); } catch { /* nothing to remove */ } }
    }
    if (!written) return () => {};
    sweep(dir, row.id, nowMs, alive);
    // Other sessions' folders left by a killed launcher: cleared once untouched for six hours.
    try {
      for (const s of readdirSync(base)) {
        if (s === session || !SESSION_ID.test(s)) continue;
        const d = join(base, s);
        try { const st = lstatSync(d); if (st.isDirectory() && nowMs - st.mtimeMs > USE_LONGEST_MS) sweep(d, null, nowMs, alive); } catch { /* gone */ }
      }
      // A finished session's wake file, once its folder is gone and it is six hours untouched.
      for (const w of readdirSync(base)) {
        const m = /^(.+)\.wake$/.exec(w);
        if (!m || m[1] === session || m[1] === ALL_WAKE || !SESSION_ID.test(m[1]!)) continue;
        try { const st = lstatSync(join(base, w)); if (st.isFile() && nowMs - st.mtimeMs > USE_LONGEST_MS && !isDir(join(base, m[1]!))) rmSync(join(base, w), { force: true }); } catch { /* gone */ }
      }
    } catch { /* nothing to sweep */ }
    touchWake(o.root, session);
    held.set(file, { root: o.root, session });
    if (!exitHooked) { exitHooked = true; process.once("exit", dropHeld); }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      held.delete(file);
      try { rmSync(file, { force: true }); } catch { /* the next reader drops it: its holder is gone */ }
      try { rmdirSync(dir); } catch { /* another run of this session is still out */ }
      touchWake(o.root, session);
    };
  } catch { return () => {}; }
}
