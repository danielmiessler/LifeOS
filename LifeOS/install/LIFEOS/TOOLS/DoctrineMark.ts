/**
 * DoctrineMark.ts — the statusline's doctrine mark
 *
 * One small per-session file, `MEMORY/STATE/doctrine-mark/<session>.json`, holds three facts written by three hooks
 * that already run: `asked` (MemoryTurnStart: the prompt said "from now on"), `writes` (SystemChangeSurface: a doctrine
 * file was written) and `ended` (TabState Stop: the turn finished). Each writer changes only its own field, so the
 * order the hooks finish in cannot change the answer; `doctrineView()` folds the three into one mark.
 *
 * Doctrine is the Constitution (which holds the Algorithm) and the Preferences. A "from now on" turn is answered by any
 * durable home, not only those two (2026-11-10, run ISA 20261110-al-changes ISC-10): a code check, a skill file or config
 * holds a rule at least as well, and a mark that only doctrine could turn green pushed every standing rule into the
 * always-loaded files. Without an ask, only a doctrine write draws the mark. No model call, nothing printed; every entry
 * point is fail-open for its host hook.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { invariant } from "./Invariant";

export type DoctrineWrite = { label: string; at: number };
/** Turn-one startup size around the last turn that changed doctrine: `before` from the shared snapshot, `after` at Stop. */
export type DoctrineStartup = { before: number; after: number; at: number };
export type DoctrineRecord = { asked: number | null; ended: number | null; writes: DoctrineWrite[]; startup?: DoctrineStartup | null };
/** `added`: startup characters the turn's doctrine change added (negative when it cut), when known and not zero. */
export type DoctrineView = { state: "writing" | "updated" | "missed"; labels: string[]; added?: number };

const SAFE_SESSION = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_WRITES = 20;
/** How long a finished mark stays on the line, as the docs mark. */
export const DOCTRINE_TTL_MS = 15 * 60_000;
/** A "from now on" turn can run long before it reaches the doctrine file. */
export const DOCTRINE_WRITING_TTL_MS = 30 * 60_000;

/** Path tails, so a write under either spelling of the USER symlink matches. */
const TAILS: Array<[string, string]> = [
  ["LIFEOS/CONSTITUTION.md", "CONSTITUTION"],
  ["USER/CONFIG/PREFERENCES.md", "PREFERENCES"],
];

/** The doctrine label for a path, or null when the file is not doctrine. */
export function doctrineLabel(path: string): string | null {
  if (!path) return null;
  const p = path.replace(/\/+$/, "");
  // Doctrine is two documents since 2026-11-06: the Constitution (which holds the Algorithm) and the Preferences.
  // LIFEOS/ALGORITHM/ keeps version history only, so a write there is not a doctrine change.
  for (const [tail, label] of TAILS) if (p.endsWith("/" + tail)) return label;
  return null;
}

const MACHINE = /^(<(task-notification|system-reminder|agent-message|cross-session-message)\b|Another Claude session sent a message)/i;
const ASK = /\b(from now on|from here on|from this point (on|forward)|going forward)\b/i;

/** The prompt asks for a standing rule, which is a doctrine change. */
export function isDoctrineAsk(prompt: string): boolean {
  const t = (prompt ?? "").trim();
  if (!t || t.startsWith("/") || MACHINE.test(t)) return false;
  return ASK.test(t.replace(/[‘’ʼ`]/g, "'"));
}

export function doctrineDir(lifeosRoot: string, env: Record<string, string | undefined> = process.env): string {
  return env.LIFEOS_DOCTRINE_MARK_DIR || join(lifeosRoot, "MEMORY", "STATE", "doctrine-mark");
}

/** This session's file, or "" when the id cannot name one. */
export function doctrinePath(dir: string, sessionId: string): string {
  return SAFE_SESSION.test(sessionId ?? "") ? join(dir, `${sessionId}.json`) : "";
}

export function readDoctrine(path: string): DoctrineRecord {
  const empty: DoctrineRecord = { asked: null, ended: null, writes: [] };
  if (!path) return empty;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as Partial<DoctrineRecord>;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const writes = Array.isArray(j.writes)
      ? j.writes.filter((w): w is DoctrineWrite => !!w && typeof w.label === "string" && typeof w.at === "number")
      : [];
    const s = j.startup as Partial<DoctrineStartup> | null | undefined;
    const startup = s && [s.before, s.after, s.at].every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0)
      ? { before: s.before!, after: s.after!, at: s.at! } : null;
    return { asked: num(j.asked), ended: num(j.ended), writes, ...(startup ? { startup } : {}) };
  } catch { return empty; }
}

function update(dir: string, sessionId: string, change: (r: DoctrineRecord) => DoctrineRecord): void {
  const path = doctrinePath(dir, sessionId);
  if (!path) return;
  const next = change(readDoctrine(path));
  invariant(next.writes.length <= MAX_WRITES, "doctrine mark keeps at most 20 writes");
  invariant(next.writes.every((w) => w.label.length > 0 && Number.isFinite(w.at)), "doctrine writes carry a label and a time");
  invariant([next.asked, next.ended].every((v) => v === null || Number.isFinite(v)), "doctrine times are numbers or null");
  invariant(!next.startup || [next.startup.before, next.startup.after, next.startup.at].every((v) => Number.isFinite(v) && v >= 0), "startup sizes are non-negative numbers");
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, path);
}

export const markAsked = (dir: string, sessionId: string, at = Date.now()): void =>
  update(dir, sessionId, (r) => ({ ...r, asked: at }));

export const markEnded = (dir: string, sessionId: string, at = Date.now()): void =>
  update(dir, sessionId, (r) => ({ ...r, ended: at }));

export const recordWrite = (dir: string, sessionId: string, label: string, at = Date.now()): void =>
  update(dir, sessionId, (r) => ({ ...r, writes: [...r.writes, { label, at }].slice(-MAX_WRITES) }));

/** Stop only closes a turn that asked; any other turn leaves the file alone, so a quiet session writes nothing. */
export function endTurn(dir: string, sessionId: string, at = Date.now()): void {
  const path = doctrinePath(dir, sessionId);
  if (!path) return;
  const r = readDoctrine(path);
  if (r.asked !== null && (r.ended === null || r.ended < r.asked)) markEnded(dir, sessionId, at);
}

// ── Writes made by any tool ──
//
// PostToolObserver sees Edit and Write only, so a doctrine file rewritten from a shell (`bun -e`, a heredoc) went
// unseen (a shortcut added to a doctrine file from a Bash call fired no mark).
// At Stop the turn's tool calls are read back: a doctrine file whose modified time falls inside a call that names the
// file was written by this turn, whatever the tool. A peer session's write cannot be credited, because it would have
// to land inside one of this session's calls that also names that exact file.

export type CallSpan = { text: string; start: number; end: number; ok: boolean };
export type DoctrineFile = { label: string; path: string; needle: string };

/** The doctrine files under a LifeOS install root (`~/.claude`), with the text a call names them by. */
export function doctrineFiles(claudeRoot: string): DoctrineFile[] {
  const lifeos = join(claudeRoot, "LIFEOS");
  const files: DoctrineFile[] = [
    { label: "CONSTITUTION", path: join(lifeos, "CONSTITUTION.md"), needle: "CONSTITUTION.md" },
    ...TAILS.slice(1).map(([tail, label]) => ({ label, path: join(lifeos, tail), needle: tail.split("/").pop()! })),
  ];
  return files;
}

/** Slack around a call's start and finish, for clock skew and the transcript stamping a call after it began. */
const SPAN_SLACK_MS = 3000;

/** The doctrine writes this turn's calls made: each file whose mtime falls inside a successful call that names it. */
export function writesInTurn(calls: CallSpan[], files: Array<DoctrineFile & { mtime: number }>): DoctrineWrite[] {
  const out: DoctrineWrite[] = [];
  for (const f of files) {
    if (!Number.isFinite(f.mtime) || f.mtime <= 0) continue;
    const hit = calls.some((c) => c.ok && c.text.includes(f.needle) && f.mtime >= c.start - SPAN_SLACK_MS && f.mtime <= c.end + SPAN_SLACK_MS);
    if (hit) out.push({ label: f.label, at: f.mtime });
  }
  return out;
}

/** Record writes the post-tool leg missed; one already recorded (or listed twice) within the slack is the same write. */
export function recordTurnWrites(dir: string, sessionId: string, writes: DoctrineWrite[]): DoctrineWrite[] {
  const path = doctrinePath(dir, sessionId);
  if (!path || writes.length === 0) return [];
  const seen = [...readDoctrine(path).writes];
  const fresh: DoctrineWrite[] = [];
  for (const w of writes) {
    if (seen.some((k) => k.label === w.label && Math.abs(k.at - w.at) <= SPAN_SLACK_MS)) continue;
    seen.push(w);
    fresh.push(w);
  }
  if (fresh.length) update(dir, sessionId, (r) => ({ ...r, writes: [...r.writes, ...fresh].sort((a, b) => a.at - b.at).slice(-MAX_WRITES) }));
  return fresh;
}

// ── Startup size: what a doctrine change costs every session (2026-12-05) ──
//
// The four startup files load into every turn, and they grew one bullet at a time with no one seeing the sum. One shared
// snapshot (`startup-size.json` beside the session files) holds the last size a Stop measured; a turn that wrote doctrine
// since that snapshot carries before and after, and the mark shows the difference. Every Stop in the measuring window
// refreshes the snapshot, so a peer's change is charged to the peer's turn, not the next one.

export type StartupSnapshot = { chars: number; at: number };
const DOCTRINE_LABELS = new Set(TAILS.map(([, label]) => label));

export function startupSnapshotPath(dir: string): string {
  return join(dir, "startup-size.json");
}

export function readStartupSnapshot(dir: string): StartupSnapshot | null {
  try {
    const j = JSON.parse(readFileSync(startupSnapshotPath(dir), "utf8")) as Partial<StartupSnapshot>;
    return typeof j.chars === "number" && typeof j.at === "number" && j.chars >= 0 && Number.isFinite(j.at) ? { chars: j.chars, at: j.at } : null;
  } catch { return null; }
}

function writeStartupSnapshot(dir: string, snap: StartupSnapshot): void {
  invariant(Number.isFinite(snap.chars) && snap.chars >= 0 && Number.isFinite(snap.at), "startup snapshot is a size and a time");
  mkdirSync(dir, { recursive: true });
  const path = startupSnapshotPath(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(snap));
  renameSync(tmp, path);
}

/** Measure the startup files, charge this session's doctrine writes since the snapshot with the change, refresh the snapshot. */
export function noteStartup(dir: string, sessionId: string, chars: number, now = Date.now()): void {
  const path = doctrinePath(dir, sessionId);
  if (!path || !Number.isFinite(chars) || chars < 0) return;
  const snap = readStartupSnapshot(dir);
  const wrote = snap !== null && readDoctrine(path).writes.some((w) => DOCTRINE_LABELS.has(w.label) && w.at > snap.at - SPAN_SLACK_MS);
  if (snap && wrote) update(dir, sessionId, (r) => ({ ...r, startup: { before: snap.chars, after: chars, at: now } }));
  writeStartupSnapshot(dir, { chars, at: now });
}

// ── Durable homes: where a "from now on" may land besides doctrine ──

/** Root-relative path of `abs` under the install, reading the USER symlink's real location as `LIFEOS/USER/`. */
function relToRoot(abs: string, claudeRoot: string, userReal: string | null): string | null {
  const root = claudeRoot.replace(/\/+$/, "");
  if (abs.startsWith(root + "/")) return abs.slice(root.length + 1);
  if (userReal && abs.startsWith(userReal + "/")) return `LIFEOS/USER/${abs.slice(userReal.length + 1)}`;
  return null;
}

function realUserDir(claudeRoot: string): string | null {
  try { return realpathSync(join(claudeRoot, "LIFEOS", "USER")); } catch { return null; }
}

/** `abs` with symlinks resolved (its directory's, when the file itself is absent), so `/tmp` and `/private/tmp` spellings agree. */
function realOrSelf(abs: string): string {
  try { return realpathSync(abs); } catch { /* absent file */ }
  try { return join(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; }
}

/**
 * The durable-home label for a path, or null when a rule written there would not be held: doctrine (`CONSTITUTION`,
 * `PREFERENCES`), a code check (`CHECK:` any .ts or .sh in the install: hooks, tools, tests, gates), a skill file
 * (`SKILL:` skills/, commands/, agents/, USER/CUSTOMIZATIONS/SKILLS/) or config (`CONFIG:` USER/CONFIG/, settings*.json).
 * Memory, work records and anything outside the install are not homes.
 */
export function durableHomeLabel(path: string, claudeRoot: string, userReal: string | null = realUserDir(claudeRoot)): string | null {
  const doctrine = doctrineLabel(path);
  if (doctrine) return doctrine;
  const abs = resolve(path);
  const real = realOrSelf(abs);
  const rel = relToRoot(abs, claudeRoot, userReal) ?? relToRoot(real, claudeRoot, userReal) ?? relToRoot(real, realOrSelf(claudeRoot), userReal);
  if (!rel || rel.includes("node_modules/") || /^LIFEOS\/(USER\/)?MEMORY\//.test(rel)) return null;
  if (rel === "LIFEOS/CONSTITUTION.md") return "CONSTITUTION";
  if (rel === "LIFEOS/USER/CONFIG/PREFERENCES.md") return "PREFERENCES";
  if (/\.(ts|tsx|sh)$/.test(rel)) return `CHECK:${rel}`;
  if (/^(skills|commands|agents|LIFEOS\/USER\/CUSTOMIZATIONS\/SKILLS)\//.test(rel)) return `SKILL:${rel}`;
  if (/^LIFEOS\/USER\/CONFIG\//.test(rel) || /^settings(\.[\w-]+)?\.json$/.test(rel)) return `CONFIG:${rel}`;
  return null;
}

const PATH_TOKEN = /(?:~|\$\{?HOME\}?)?\/?[\w.@+-]+(?:\/[\w.@+-]+)+/g;
/** Input keys that name a file a call writes (Edit, Write, MultiEdit, NotebookEdit) or the command that may write one (Bash). */
const PATH_KEYS = ["file_path", "notebook_path", "path", "command"] as const;
/** Bound on the paths one turn's calls are checked for, so a huge command cannot stall Stop. */
const MAX_TURN_PATHS = 400;

/** Path-like tokens a call names: from its path and command fields when its text is a JSON input, else from the text. */
export function namedPaths(text: string): string[] {
  let sources: string[] = [text];
  try {
    const j = JSON.parse(text) as Record<string, unknown> | null;
    if (j && typeof j === "object" && !Array.isArray(j)) sources = PATH_KEYS.map((k) => j[k]).filter((v): v is string => typeof v === "string");
  } catch { /* not JSON: scan the text itself */ }
  return [...new Set(sources.flatMap((s) => s.match(PATH_TOKEN) ?? []))];
}

function resolveToken(token: string, claudeRoot: string, home: string): string {
  const fromHome = token.match(/^(?:~|\$\{?HOME\}?)\/(.*)$/);
  if (fromHome) return resolve(home, fromHome[1]!);
  return token.startsWith("/") ? resolve(token) : resolve(claudeRoot, token);
}

/**
 * The durable-home writes this turn's calls made: each path a successful call names, inside a durable home, whose mtime
 * falls inside that call. The same rule as writesInTurn, so a peer session's write is never credited.
 */
export function durableWritesInTurn(calls: CallSpan[], claudeRoot: string, home = process.env.HOME ?? homedir()): DoctrineWrite[] {
  const userReal = realUserDir(claudeRoot);
  const mtimes = new Map<string, number>();
  const out: DoctrineWrite[] = [];
  let checked = 0;
  for (const c of calls) {
    if (!c.ok) continue;
    for (const token of namedPaths(c.text)) {
      if (++checked > MAX_TURN_PATHS) return out;
      const abs = resolveToken(token, claudeRoot, home);
      const label = durableHomeLabel(abs, claudeRoot, userReal);
      if (!label) continue;
      if (!mtimes.has(abs)) {
        let m = 0;
        try { m = statSync(abs).mtimeMs; } catch { /* absent: not written */ }
        mtimes.set(abs, m);
      }
      const mtime = mtimes.get(abs)!;
      if (mtime > 0 && mtime >= c.start - SPAN_SLACK_MS && mtime <= c.end + SPAN_SLACK_MS && !out.some((w) => w.label === label && w.at === mtime)) out.push({ label, at: mtime });
    }
  }
  return out;
}

/**
 * Stop: record this turn's doctrine writes from its calls, then close an asking turn. An asking turn also credits a
 * write to any durable home. `readCalls` runs only for an asking turn or when a doctrine file changed in the last six
 * hours, so an ordinary turn costs a few stats.
 */
export async function closeTurn(dir: string, sessionId: string, claudeRoot: string, readCalls: () => CallSpan[] | Promise<CallSpan[]>, now = Date.now(),
  sizeOf: () => number | Promise<number> = async () => (await import("./StartupContext")).turnOneChars(claudeRoot)): Promise<void> {
  const path = doctrinePath(dir, sessionId);
  if (!path) return;
  const files = doctrineFiles(claudeRoot).map((f) => {
    let mtime = 0;
    try { mtime = statSync(f.path).mtimeMs } catch { /* absent */ }
    return { ...f, mtime };
  });
  const r = readDoctrine(path);
  const asking = r.asked !== null && (r.ended === null || r.ended < r.asked);
  const recentDoctrine = files.some((f) => now - f.mtime < 6 * 3_600_000);
  if (asking || recentDoctrine) {
    const calls = await readCalls();
    recordTurnWrites(dir, sessionId, [
      ...(recentDoctrine ? writesInTurn(calls, files) : []),
      ...(asking ? durableWritesInTurn(calls, claudeRoot) : []),
    ]);
    try { noteStartup(dir, sessionId, await sizeOf(), now); } catch { /* fail-open: the mark draws without a size */ }
  }
  endTurn(dir, sessionId, now);
}

/** The mark to draw, or null for none. */
export function doctrineView(r: DoctrineRecord, now: number): DoctrineView | null {
  const last = r.writes.reduce((m, w) => Math.max(m, w.at), -Infinity);
  const since = (from: number) => [...new Set(r.writes.filter((w) => w.at >= from).map((w) => w.label))];
  if (r.asked !== null && last < r.asked) {
    if (r.ended === null || r.ended < r.asked) return now - r.asked > DOCTRINE_WRITING_TTL_MS ? null : { state: "writing", labels: [] };
    return now - r.ended > DOCTRINE_TTL_MS ? null : { state: "missed", labels: [] };
  }
  if (!Number.isFinite(last) || now - last > DOCTRINE_TTL_MS) return null;
  const view: DoctrineView = { state: "updated", labels: since(r.asked !== null ? r.asked : now - DOCTRINE_TTL_MS) };
  const added = r.startup && r.startup.at >= last - SPAN_SLACK_MS ? r.startup.after - r.startup.before : 0;
  if (added !== 0) view.added = added;
  return view;
}
