/**
 * Replay views — every other piece of state is a fold of the record.
 *
 * A view is a file under MEMORY/STATE computed from Replay rows. Each one is a module in
 * LIFEOS/REPLAY/views/<file>.ts that default-exports a ViewDef: the streams and classes it
 * reads, a fold, a render and an output path. A module that registers several views (the
 * things view and its per-kind slices) exports them as `views`, an array, which is read in
 * place of the default. The registry loads every file in that directory (dynamic import),
 * sorted by file name.
 *
 * Reading a view (`readView`) loads its checkpoint `<viewsDir>/statvs-views/<name>.checkpoint.json`
 * ({ offsets, state }), folds only the rows past those offsets, and writes the output and
 * the new checkpoint. A checkpoint that will not parse, whose shape is wrong, whose offsets
 * run past a segment's end or land mid-line, or whose segment has gone, is thrown away and
 * the view refolds from the start (ISC-82). A new redaction tombstone also forces a full
 * refold, so redacted content never survives in a checkpoint or output.
 *
 * Fold authors: state must be plain JSON (it is stored in the checkpoint), and a fold must
 * not depend on the order of rows from different writers, because an incremental read folds
 * in batches while a rebuild folds everything in one (hlc, writer) order.
 *
 * Env:
 *   STATVS_VIEWS_SRC — registry directory (default LIFEOS/REPLAY/views). Tests point it at a fixture dir.
 *   STATVS_VIEWS_DIR — where view outputs live (default <claudeDir>/LIFEOS/MEMORY/STATE; under
 *                      `bun test` a per-process temp dir, the record.ts test arm).
 *
 * @version 1.0.0.0
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getClaudeDir } from "../../TOOLS/Paths";
import { invariant } from "../../TOOLS/Invariant";
import { canonicalJson, withKernelLock } from "../../TOOLS/lib/LedgerCore";
import { scanEach, replayDir, replayTestRoot } from "./record";
import type { PrivacyClass, ReplayRow } from "./types";
import { PRIVACY_CLASSES } from "./types";

// ── Contract ──

export interface ViewDef<S = unknown> {
  name: string;
  group?: string;
  streams: string[];
  classes: PrivacyClass[];
  /** Output path relative to the views dir (MEMORY/STATE), e.g. "statvs-views/work.json". */
  path: string;
  init(): S;
  fold(state: S, row: ReplayRow): S;
  render(state: S): unknown;
  /** The live store this view will replace, for `compare` during dual-write. May be async. */
  live?(): unknown;
  /**
   * Bumped when the fold's meaning changes (what it keeps, how it reads a row), so a checkpoint an older fold wrote
   * is refolded from the start instead of being carried on. Absent means 0.
   */
  rev?: number;
}

export interface Checkpoint<S = unknown> {
  v: 1;
  view: string;
  /** The view's output path (relative to the views dir), so a redaction can remove the output without the view's definition. */
  path?: string;
  offsets: Record<string, number>;
  state: S;
  updated: string;
  /** The view's `rev` when this was written; absent means 0. */
  rev?: number;
}

export interface ReadResult<S = unknown> {
  state: S;
  /** Rows passed to fold by this read. */
  folded: number;
  /** True when the checkpoint was missing or unusable, or a tombstone forced a refold. */
  refolded: boolean;
  /** Why it refolded, when it did. */
  reason?: string;
  /** False when the view lock could not be taken: the state is correct, nothing was written. */
  written: boolean;
  output: string;
}

const NAME_RE = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/;
const VIEW_LOCK = { deadlineMs: 5000, retryMs: 10 };

// ── Paths ──

export function viewsSrcDir(): string {
  return resolve(process.env.STATVS_VIEWS_SRC || join(import.meta.dir, "..", "views"));
}
/** Env STATVS_VIEWS_DIR, else under `bun test` the per-process temp root (the record.ts test arm), else MEMORY/STATE. */
export function viewsDir(): string {
  if (process.env.STATVS_VIEWS_DIR) return resolve(process.env.STATVS_VIEWS_DIR);
  const test = replayTestRoot();
  return resolve(test ? join(test, "views") : join(getClaudeDir(), "LIFEOS/MEMORY/STATE"));
}
/** Checkpoint path relative to the views dir. */
export function checkpointRel(name: string): string {
  return `statvs-views/${name}.checkpoint.json`;
}

// ── Registry ──

/** Problems with a view definition, empty when it declares everything (ISC-29). */
export function validateView(v: unknown): string[] {
  const p: string[] = [];
  if (!v || typeof v !== "object") return ["not an object"];
  const d = v as Record<string, unknown>;
  const name = d.name;
  if (typeof name !== "string" || !NAME_RE.test(name) || name.split("/").some((s) => s === "." || s === "..")) p.push(`bad name: ${String(name)}`);
  if (d.group !== undefined && typeof d.group !== "string") p.push("group must be a string");
  if (!Array.isArray(d.streams) || d.streams.length === 0 || !d.streams.every((s) => typeof s === "string" && s.length > 0)) p.push("streams must be a non-empty string array");
  if (!Array.isArray(d.classes) || d.classes.length === 0 || !d.classes.every((c) => PRIVACY_CLASSES.includes(c as PrivacyClass))) p.push("classes must be a non-empty array of privacy classes");
  const path = d.path;
  if (typeof path !== "string" || path.length === 0 || isAbsolute(path) || path.split(/[\\/]/).some((s) => s === ".." || s === "")) p.push(`bad path: ${String(path)}`);
  else if (typeof name === "string" && path === checkpointRel(name)) p.push("path collides with the checkpoint");
  for (const fn of ["init", "fold", "render"]) if (typeof d[fn] !== "function") p.push(`${fn} must be a function`);
  if (d.live !== undefined && typeof d.live !== "function") p.push("live must be a function");
  if (d.rev !== undefined && !(Number.isInteger(d.rev) && (d.rev as number) >= 0)) p.push("rev must be a non-negative integer");
  return p;
}

export interface Registry {
  views: ViewDef[];
  /** "<file>: <problem>" for every file that failed to load or validate; those views are excluded. */
  problems: string[];
}

const registryCache = new Map<string, Registry>();

/** Load every view module in the registry dir, sorted by file name. Cached per dir. */
export async function loadViews(src = viewsSrcDir()): Promise<Registry> {
  const key = resolve(src);
  const hit = registryCache.get(key);
  if (hit) return hit;
  const views: ViewDef[] = [];
  const problems: string[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(key, { withFileTypes: true })
      .filter((f) => f.isFile() && /\.(ts|js)$/.test(f.name) && !/\.test\.(ts|js)$/.test(f.name) && !f.name.startsWith("_") && !f.name.endsWith(".d.ts"))
      .map((f) => f.name)
      .sort();
  } catch { /* no registry dir yet: no views */ }
  const seen = new Set<string>();
  for (const f of files) {
    let mod: { default?: unknown; views?: unknown };
    try { mod = await import(join(key, f)); } catch (e) { problems.push(`${f}: import failed: ${(e as Error).message}`); continue; }
    for (const def of Array.isArray(mod.views) ? mod.views : [mod.default]) {
      const p = validateView(def);
      if (p.length > 0) { problems.push(...p.map((x) => `${f}: ${x}`)); continue; }
      const v = def as ViewDef;
      if (seen.has(v.name)) { problems.push(`${f}: duplicate view name ${v.name}`); continue; }
      seen.add(v.name);
      views.push(v);
    }
  }
  const reg = { views, problems };
  registryCache.set(key, reg);
  return reg;
}

/** Forget cached registries (tests swap STATVS_VIEWS_SRC). */
export function clearViewCache(): void {
  registryCache.clear();
}

export async function getView(name: string, src?: string): Promise<ViewDef | null> {
  return (await loadViews(src)).views.find((v) => v.name === name) ?? null;
}

// ── Reading rows ──

function objectPath(dir: string, h: string): string {
  return join(dir, "objects", h.slice(0, 2), `${h}.json`);
}

/** A large payload lives in objects/; give the fold the data itself. A redacted row keeps data null. */
function hydrate(row: ReplayRow, recordDir: string): ReplayRow {
  if (row.data !== null || !row.obj || !/^[a-f0-9]{64}$/.test(row.obj)) return row;
  try { return { ...row, data: JSON.parse(readFileSync(objectPath(recordDir, row.obj), "utf8")) }; } catch { return row; }
}

const isTombstone = (r: ReplayRow) => r.stream === "statvs" && r.kind === "redact";
const wants = (def: ViewDef, r: ReplayRow) => def.streams.includes(r.stream) && def.classes.includes(r.class);

/** Classes and streams to scan for a view: its own plus the system/replay rows that carry tombstones. */
function scanFilter(def: ViewDef): { streams: string[]; classes: PrivacyClass[] } {
  return {
    streams: [...new Set([...def.streams, "statvs"])],
    classes: [...new Set<PrivacyClass>([...def.classes, "system"])],
  };
}

// ── Checkpoints ──

/** Why a checkpoint cannot be trusted, or null when it can (ISC-82). */
function checkpointProblem(cp: unknown, recordDir: string, def: ViewDef): string | null {
  if (!cp || typeof cp !== "object") return "checkpoint is not an object";
  const c = cp as Partial<Checkpoint>;
  if (c.v !== 1 || c.view !== def.name) return "checkpoint version or view name mismatch";
  if ((c.rev ?? 0) !== (def.rev ?? 0)) return "the view's fold changed since the checkpoint";
  if (!("state" in c)) return "checkpoint has no state";
  if (!c.offsets || typeof c.offsets !== "object" || Array.isArray(c.offsets)) return "checkpoint offsets missing";
  for (const [rel, off] of Object.entries(c.offsets)) {
    if (typeof off !== "number" || !Number.isInteger(off) || off < 0) return `bad offset for ${rel}`;
    if (rel.split("/").some((s) => s === ".." || s === "")) return `bad segment name ${rel}`;
    const abs = join(recordDir, rel);
    let size: number;
    try { size = statSync(abs).size; } catch { return `segment ${rel} is gone`; }
    if (off > size) return `offset ${off} past the end of ${rel} (${size})`;
    if (off > 0) {
      // The byte before the offset must end a line, or a rewrite moved the rows underneath us.
      const fd = openSync(abs, "r");
      try {
        const b = Buffer.alloc(1);
        readSync(fd, b, 0, 1, off - 1);
        if (b[0] !== 10) return `offset ${off} lands mid-line in ${rel}`;
      } finally { closeSync(fd); }
    }
  }
  return null;
}

function readCheckpoint(path: string): { cp: Checkpoint | null; problem?: string } {
  if (!existsSync(path)) return { cp: null, problem: "no checkpoint" };
  try { return { cp: JSON.parse(readFileSync(path, "utf8")) as Checkpoint }; } catch (e) { return { cp: null, problem: `checkpoint unreadable: ${(e as Error).message}` }; }
}

// ── Writing ──

function within(root: string, p: string): boolean {
  return p === root || p.startsWith(root + sep);
}

/** Atomically write `content` to <root>/<rel>, confined to root after dereferencing symlinks. */
export function writeWithin(root: string, rel: string, content: string): string {
  invariant(typeof rel === "string" && rel.length > 0 && !isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."), `view path must be relative and stay inside its root: ${rel}`);
  mkdirSync(root, { recursive: true });
  const rootReal = realpathSync(root);
  const target = resolve(rootReal, rel);
  invariant(within(rootReal, target), `view path escapes its root: ${rel}`);
  mkdirSync(dirname(target), { recursive: true });
  const parentReal = realpathSync(dirname(target));
  invariant(within(rootReal, parentReal), `view directory resolves outside its root: ${rel}`);
  const final = join(parentReal, target.slice(target.lastIndexOf(sep) + 1));
  const tmp = `${final}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, content, { flag: "wx" });
  renameSync(tmp, final);
  return final;
}

/** How a render result is stored: a string verbatim, anything else as pretty JSON. */
export function serialize(rendered: unknown): string {
  return typeof rendered === "string" ? rendered : JSON.stringify(rendered ?? null, null, 2) + "\n";
}

/** A stored output in comparable form: canonical JSON when it parses, the raw text otherwise. */
export function comparable(text: string): string {
  try { return canonicalJson(JSON.parse(text)); } catch { return text; }
}

// ── Folding ──

export interface FoldOptions {
  recordDir?: string;
  outDir?: string;
}

/** One view to fold, as far as `until` (segment rel → byte offset) when given, else the whole record. */
export interface FoldJob { def: ViewDef; until?: Record<string, number> }
interface FoldOut { state: unknown; offsets: Record<string, number>; folded: number; failed: boolean; error?: unknown }

/**
 * Fold one or more views in one ordered pass over the record, a row at a time (ISC-552): memory holds the views'
 * states and one chunk of each segment being read, never the rows themselves.
 *
 * A first pass over the statvs rows collects the tombstones, each with where it sits, because a fold never sees a
 * row a tombstone names, scrubbed yet or not (ISC-65), wherever the tombstone lands in the order. A job with
 * `until` counts only the tombstones and rows its checkpoint had reached. The second pass hands each row to every
 * job that wants it; each job gets its own copy, since a fold may keep and later change what it was given. A fold
 * that throws fails its own job and leaves the others running.
 */
function foldMany(jobs: FoldJob[], recordDir: string): FoldOut[] {
  if (jobs.length === 0) return [];
  const run = jobs.map((j) => {
    const cls = scanFilter(j.def).classes;
    const out = { def: j.def, until: j.until, cls, streams: new Set(j.def.streams), own: new Set(j.def.classes), gone: new Set<string>(), state: undefined as unknown, folded: 0, failed: false, error: undefined as unknown };
    try { out.state = j.def.init(); } catch (e) { out.failed = true; out.error = e; }
    return out;
  });
  const classes = PRIVACY_CLASSES.filter((c) => run.some((j) => j.cls.includes(c)));
  const reached = (until: Record<string, number> | undefined, rel: string, end: number) => {
    if (!until) return true;
    const u = until[rel];
    return u !== undefined && end <= u;
  };

  const first = scanEach({ dir: recordDir, streams: ["statvs"], classes }, (r, seg, end) => {
    if (!isTombstone(r)) return;
    const t = (r.data as { target?: unknown } | null)?.target;
    if (typeof t !== "string") return;
    for (const j of run) if (j.cls.includes(seg.class) && reached(j.until, seg.rel, end)) j.gone.add(t);
  });

  // The second pass reads no further than the first did, so a tombstone that lands between the two is past both and
  // the next read finds it. When every job stops at a checkpoint, no segment is read past the furthest one either.
  const until: Record<string, number> = { ...first.offsets };
  if (run.every((j) => j.until)) {
    for (const rel of Object.keys(until)) until[rel] = Math.min(until[rel]!, Math.max(0, ...run.map((j) => j.until![rel] ?? 0)));
  }
  const streams = [...new Set(run.flatMap((j) => [...j.streams]))];
  const pass = scanEach({ dir: recordDir, classes, streams, until }, (row, seg, end) => {
    const takers = run.filter((j) => !j.failed && j.cls.includes(seg.class) && reached(j.until, seg.rel, end) && j.streams.has(row.stream) && j.own.has(row.class) && !j.gone.has(row.id));
    for (let i = 0; i < takers.length; i++) {
      const j = takers[i]!;
      // Every taker but the last gets its own copy, made before any fold has touched the row.
      const mine = i < takers.length - 1 ? structuredClone(row) : row;
      try { j.state = j.def.fold(j.state, hydrate(mine, recordDir)); j.folded++; } catch (e) { j.failed = true; j.error = e; }
    }
  });
  const read = { ...first.offsets, ...pass.offsets };
  return run.map((j) => ({
    state: j.state, folded: j.folded, failed: j.failed, error: j.error,
    offsets: j.until ?? Object.fromEntries(Object.entries(read).filter(([rel]) => j.cls.includes(rel.slice(0, rel.indexOf("/")) as PrivacyClass))),
  }));
}

function full<S>(def: ViewDef<S>, recordDir: string): { state: S; offsets: Record<string, number>; folded: number } {
  const r = foldMany([{ def: def as ViewDef }], recordDir)[0]!;
  if (r.failed) throw r.error;
  return { state: r.state as S, offsets: r.offsets, folded: r.folded };
}

/** Write a view's output and checkpoint; returns the output text it wrote, rendered once. */
function persist<S>(def: ViewDef<S>, outDir: string, state: S, offsets: Record<string, number>): string {
  invariant(Object.values(offsets).every((o) => Number.isInteger(o) && o >= 0), "checkpoint offsets must be non-negative integers");
  const cp: Checkpoint<S> = { v: 1, view: def.name, path: def.path, offsets, state, updated: new Date().toISOString(), ...(def.rev ? { rev: def.rev } : {}) };
  invariant(NAME_RE.test(def.name), `view name must be a safe path: ${def.name}`);
  const cpText = JSON.stringify(cp);
  invariant(cpText !== undefined, "a view's checkpoint must serialize to JSON");
  const text = serialize(def.render(state));
  writeWithin(outDir, def.path, text);
  writeWithin(outDir, checkpointRel(def.name), cpText);
  return text;
}

/**
 * Read a view: fold only the rows past its checkpoint, then write its output and checkpoint.
 * A missing or untrustworthy checkpoint, or a new tombstone, refolds from the start.
 */
export function readViewDef<S>(def: ViewDef<S>, opts: FoldOptions = {}): ReadResult<S> {
  const recordDir = resolve(opts.recordDir ?? replayDir());
  const outDir = resolve(opts.outDir ?? viewsDir());
  const cpPath = join(outDir, checkpointRel(def.name));
  const output = join(outDir, def.path);

  const compute = (): Omit<ReadResult<S>, "written" | "output"> & { offsets: Record<string, number>; dirty: boolean } => {
    const { cp, problem: readProblem } = readCheckpoint(cpPath);
    const problem = readProblem ?? checkpointProblem(cp, recordDir, def as ViewDef);
    if (problem || !cp) {
      const r = full(def, recordDir);
      return { state: r.state, offsets: r.offsets, folded: r.folded, refolded: true, reason: problem ?? "no checkpoint", dirty: true };
    }
    const f = scanFilter(def as ViewDef);
    // The rows past the checkpoint are folded as they are read. A tombstone among them ends the read: the state
    // folded so far is dropped (it is this read's own parse of the checkpoint) and the view refolds from the start.
    let state = cp.state as S;
    let folded = 0;
    const { offsets, stopped } = scanEach({ dir: recordDir, streams: f.streams, classes: f.classes, since: cp.offsets }, (r) => {
      if (isTombstone(r)) return false;
      if (wants(def as ViewDef, r)) { state = def.fold(state, hydrate(r, recordDir)); folded++; }
      return true;
    });
    if (stopped) {
      const r = full(def, recordDir);
      return { state: r.state, offsets: r.offsets, folded: r.folded, refolded: true, reason: "a redaction landed since the checkpoint", dirty: true };
    }
    const moved = Object.entries(offsets).some(([k, v]) => cp.offsets[k] !== v);
    return { state, offsets, folded, refolded: false, dirty: folded > 0 || moved || !existsSync(output) };
  };

  const locked = withKernelLock(cpPath + ".lock", () => {
    const r = compute();
    if (r.dirty) persist(def, outDir, r.state, r.offsets);
    return r;
  }, VIEW_LOCK);
  if (locked.ok) {
    const { offsets: _o, dirty: _d, ...rest } = locked.value;
    return { ...rest, written: true, output };
  }
  // Someone else holds the view: answer from the record without writing.
  const r = compute();
  const { offsets: _o, dirty: _d, ...rest } = r;
  return { ...rest, written: false, output };
}

/** Read a registered view by name. */
export async function readView(name: string, opts: FoldOptions & { src?: string } = {}): Promise<ReadResult> {
  const def = await getView(name, opts.src);
  if (!def) throw new Error(`no registered view named ${name}`);
  return readViewDef(def, opts);
}

export interface RebuildResult {
  view: string;
  rows: number;
  output: string;
  /** Canonical form of what was written. */
  canonical: string;
}

/** Full fold of a view from `recordDir` into `outDir`, replacing its output and checkpoint there. */
export function rebuildDef(def: ViewDef, opts: FoldOptions & { until?: Record<string, number> } = {}): RebuildResult {
  const recordDir = resolve(opts.recordDir ?? replayDir());
  const outDir = resolve(opts.outDir ?? viewsDir());
  const r = rebuildMany([{ def, ...(opts.until ? { until: opts.until } : {}) }], { recordDir, outDir })[0]!;
  if (!r.ok) throw r.error;
  return r.result;
}

/**
 * Rebuild several views from `recordDir` into `outDir` in one pass over the record (the drill's path, ISC-552).
 * A job with `until` is rebuilt exactly as far as that checkpoint reached. A view whose fold, render or write
 * fails is reported in its own slot; the others are still written.
 */
export function rebuildMany(jobs: FoldJob[], opts: FoldOptions = {}): ({ ok: true; result: RebuildResult } | { ok: false; error: unknown })[] {
  const recordDir = resolve(opts.recordDir ?? replayDir());
  const outDir = resolve(opts.outDir ?? viewsDir());
  return foldMany(jobs, recordDir).map((r, i) => {
    if (r.failed) return { ok: false as const, error: r.error };
    const def = jobs[i]!.def;
    try {
      const text = persist(def, outDir, r.state, r.offsets);
      return { ok: true as const, result: { view: def.name, rows: r.folded, output: join(outDir, def.path), canonical: comparable(text) } };
    } catch (e) { return { ok: false as const, error: e }; }
  });
}

export async function rebuild(name: string, opts: FoldOptions & { src?: string } = {}): Promise<RebuildResult> {
  const def = await getView(name, opts.src);
  if (!def) throw new Error(`no registered view named ${name}`);
  return rebuildDef(def, opts);
}

// ── Compare ──

export interface CompareResult {
  view: string;
  equal: boolean;
  /** What the record side was compared against. */
  against: "live" | "output";
  rows: number;
  /** Paths where the two sides differ, capped at 20. */
  diff?: string[];
  reason?: string;
}

/** Paths (a.b[2]) where two JSON values differ, capped. */
export function jsonDiff(a: unknown, b: unknown, path = "$", out: string[] = [], cap = 20): string[] {
  if (out.length >= cap) return out;
  if (canonicalJson(a) === canonicalJson(b)) return out;
  const isObj = (x: unknown) => x !== null && typeof x === "object";
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) out.push(`${path}.length: ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && out.length < cap; i++) jsonDiff(a[i], b[i], `${path}[${i}]`, out, cap);
    return out;
  }
  if (isObj(a) && isObj(b) && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = a as Record<string, unknown>, kb = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(ka), ...Object.keys(kb)])].sort()) {
      if (out.length >= cap) break;
      // compareDef passes (live, record): a key missing from `a` exists only in the record.
      if (!(k in ka)) out.push(`${path}.${k}: only in record`);
      else if (!(k in kb)) out.push(`${path}.${k}: only in live`);
      else jsonDiff(ka[k], kb[k], `${path}.${k}`, out, cap);
    }
    return out;
  }
  out.push(`${path}: differs`);
  return out;
}

/**
 * Fold the whole record and compare its render with the view's live store (live()), as
 * canonical JSON. A view with no live() is compared against its own output file. Any
 * difference is unequal: there is no tolerance, so neither side is ever preferred (ISC-59).
 */
export async function compareDef(def: ViewDef, opts: { recordDir?: string; outDir?: string } = {}): Promise<CompareResult> {
  const recordDir = resolve(opts.recordDir ?? replayDir());
  const r = full(def, recordDir);
  const record = def.render(r.state);
  let other: unknown;
  let against: CompareResult["against"];
  if (def.live) {
    against = "live";
    try { other = await def.live(); } catch (e) { return { view: def.name, equal: false, against, rows: r.folded, reason: `live() failed: ${(e as Error).message}` }; }
  } else {
    against = "output";
    const p = join(resolve(opts.outDir ?? viewsDir()), def.path);
    let text: string;
    try { text = readFileSync(p, "utf8"); } catch { return { view: def.name, equal: false, against, rows: r.folded, reason: "no live() and no output file" }; }
    try { other = JSON.parse(text); } catch { other = text; }
  }
  const recText = typeof record === "string" ? comparable(record) : canonicalJson(record);
  const otherText = typeof other === "string" ? comparable(other) : canonicalJson(other);
  if (recText === otherText) return { view: def.name, equal: true, against, rows: r.folded };
  const parse = (t: string): unknown => { try { return JSON.parse(t); } catch { return t; } };
  return { view: def.name, equal: false, against, rows: r.folded, diff: jsonDiff(parse(otherText), parse(recText)) };
}

export async function compare(name: string, opts: { recordDir?: string; outDir?: string; src?: string } = {}): Promise<CompareResult> {
  const def = await getView(name, opts.src);
  if (!def) throw new Error(`no registered view named ${name}`);
  return compareDef(def, opts);
}

// ── Redaction and drill support ──

/**
 * Drop every view checkpoint, and its output, that folded the segment `segRel`: after a
 * redaction those files may hold the scrubbed content (ISC-65). Each view is removed under
 * its lock, so a read in flight finishes first; the next read refolds from the record,
 * which skips tombstoned rows. Returns the names of the views removed.
 */
export function invalidateViewsFor(segRel: string, outDir = viewsDir()): string[] {
  const root = resolve(outDir);
  const dir = join(root, "statvs-views");
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".checkpoint.json")); } catch { return []; }
  const removed: string[] = [];
  for (const n of names) {
    const name = n.slice(0, -".checkpoint.json".length);
    const cpPath = join(dir, n);
    const r = withKernelLock(cpPath + ".lock", () => {
      let cp: Partial<Checkpoint> | null = null;
      try { cp = JSON.parse(readFileSync(cpPath, "utf8")) as Partial<Checkpoint>; } catch { cp = null; }
      // An unreadable checkpoint cannot prove it never saw the segment, so it goes too.
      if (cp && cp.offsets && typeof cp.offsets === "object" && !(segRel in cp.offsets)) return false;
      const rel = typeof cp?.path === "string" ? cp.path : `statvs-views/${name}.json`;
      invariant(!isAbsolute(rel) && !rel.split(/[\\/]/).includes(".."), `view output path must stay inside the views dir: ${rel}`);
      for (const p of [join(root, rel), cpPath]) { try { unlinkSync(p); } catch { /* already gone */ } }
      return true;
    }, VIEW_LOCK);
    if (r.ok && r.value) removed.push(name);
  }
  return removed;
}

/** A view's live checkpoint offsets and output text, read together under its lock: the pair the drill compares a rebuild against. */
export function snapshotView(def: ViewDef, outDir = viewsDir()): { offsets: Record<string, number> | null; text: string | null; stale?: true } {
  const root = resolve(outDir);
  const cpPath = join(root, checkpointRel(def.name));
  const read = () => {
    let offsets: Record<string, number> | null = null;
    try {
      const cp = JSON.parse(readFileSync(cpPath, "utf8")) as Checkpoint;
      // Written by an older fold (ViewDef.rev): the live file is that fold's output, so there is nothing to compare a
      // rebuild by this fold against until the view is next read.
      if (cp?.v === 1 && cp.view === def.name && (cp.rev ?? 0) !== (def.rev ?? 0)) return { offsets: null, text: null, stale: true as const };
      if (cp?.v === 1 && cp.view === def.name && cp.offsets && typeof cp.offsets === "object" && Object.values(cp.offsets).every((o) => Number.isInteger(o) && o >= 0)) offsets = cp.offsets;
    } catch { offsets = null; }
    let text: string | null = null;
    try { text = readFileSync(join(root, def.path), "utf8"); } catch { text = null; }
    return { offsets, text };
  };
  const r = withKernelLock(cpPath + ".lock", read, VIEW_LOCK);
  return r.ok ? r.value : read();
}

// ── Compare streak (ISC-36) ──

export interface CompareStreak {
  view: string;
  /** Consecutive calendar days (UTC), ending at the latest day with a compare row, on which every compare of this view was equal. */
  streak: number;
  /** Latest UTC day with a compare row for this view, or null when none exists. */
  latest: string | null;
  /** Days in the streak, oldest first. */
  days: string[];
  /** UTC days on which at least one compare row differed. */
  failed: string[];
  /** Hours from the first compare in the streak to the last; runs either side of midnight UTC count two days but span minutes. */
  span_hours: number;
}

const DAY_MS = 86_400_000;

/**
 * Reads the `compare --record` rows for one view and returns the run of consecutive days on which the view
 * rebuilt from the record equalled the live store. A day with any differing compare breaks the run, and a
 * day with no compare row breaks it too, so a stopped schedule cannot count as proof (ISC-36).
 */
export function compareStreak(rows: Pick<ReplayRow, "stream" | "kind" | "data" | "ts">[], view: string, opts: { since?: string } = {}): CompareStreak {
  const sinceMs = opts.since ? Date.parse(opts.since) : -Infinity;
  const byDay = new Map<string, boolean>();
  const times = new Map<string, number[]>();
  for (const r of rows) {
    if (r.stream !== "statvs" || r.kind !== "compare") continue;
    const d = r.data as { view?: unknown; equal?: unknown } | null;
    if (!d || d.view !== view) continue;
    const ms = Date.parse(r.ts);
    if (!Number.isFinite(ms) || ms < sinceMs) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) ?? true) && d.equal === true);
    times.set(day, [...(times.get(day) ?? []), ms]);
  }
  const failed = [...byDay].filter(([, ok]) => !ok).map(([d]) => d).sort();
  const latest = [...byDay.keys()].sort().pop() ?? null;
  const days: string[] = [];
  if (latest) {
    for (let ms = Date.parse(`${latest}T00:00:00Z`); ; ms -= DAY_MS) {
      const day = new Date(ms).toISOString().slice(0, 10);
      if (byDay.get(day) !== true) break;
      days.unshift(day);
    }
  }
  const first = days.length ? Math.min(...times.get(days[0]!)!) : 0;
  const last = days.length ? Math.max(...times.get(days[days.length - 1]!)!) : 0;
  return { view, streak: days.length, latest, days, failed, span_hours: Math.round(((last - first) / 3_600_000) * 10) / 10 };
}
