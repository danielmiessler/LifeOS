/**
 * Atlas reads its graph from the record and writes each collector run back to it (Atlas ISA F7;
 * Census ISA F10, ISC-45..ISC-47, ISC-65).
 *
 * Atlas keeps no database. The graph is the `things-atlas` view's second fold over the graph rows
 * Atlas writes (Graph.ts), read incrementally from the view's checkpoint (readAtlas, openStore).
 * A collector run is committed by commitRun, under one write lock so two Atlas processes never diff
 * the same fold:
 *
 *  1. read the fold, and apply the run to a copy of it in memory (Store.applyRun: the reconcile,
 *     the sweep gate and the statuses);
 *  2. append one subject-less `asset` or `edge` row per asset or edge whose facts changed, the
 *     skipped kinds and the keys the subject guard refuses included (ISC-78; Graph.ts diffGraph);
 *  3. append one `observe` row (subject `<kind>:<key>`, op `observe`) per RES that APPEARED,
 *     CHANGED or EXPIRED, mapped from the graph the same way the slice compares it
 *     (Census/live/atlas.ts), an asset that left the graph written as its gone state with
 *     `data.absent: true` (ISC-45);
 *  4. append the run's `sync` row: {collector, scope, run, complete, appeared, changed, expired,
 *     unchanged, refused}, so a quiet run is still on the record, plus the graph part the fold needs:
 *     the run's time and status, the collector's run totals, and the observations the run left
 *     fresh without touching (empty for a sweeping run).
 *
 * Each row that lands is folded into the copy commitRun returns, so the caller holds exactly what
 * the record holds, without a second read.
 *
 * An unchanged asset or edge writes nothing. Rows go only to the `observe` stream, which streams.ts
 * registers `ship: false`: estate-class rows (credential, ingest, capability, control) never leave
 * the machine unsealed (ISC-46). The writer asserts that flag before it writes, and writes nothing
 * while the stream is unregistered. A credential RES carries its name, vendor and tier only.
 *
 * A collector that throws, a fold that cannot be read or a run that will not apply writes nothing
 * and is a failed run. Once the run has applied in memory, nothing in the write step can fail it
 * (ISC-65): a refused row or any failure, an impossible state included, is written as a Replay
 * event (source `atlas`, kind infra, high for an InvariantViolation, medium otherwise, deduplicated
 * per collector run), printed to stderr, and returned in the result. The facts that did not land are
 * written again by the collector's next run, which diffs its own result against the fold.
 *
 * Concept: LIFEOS/DOCUMENTATION/Census/CensusSystem.md
 * @version 2.0.0.0
 */
import { invariant, InvariantViolation } from "../../TOOLS/Invariant";
import { canonicalJson, withKernelLock } from "../../TOOLS/lib/LedgerCore";
import { append } from "../../REPLAY/lib/record";
import { writeEvent } from "../../REPLAY/lib/event";
import { streamDef } from "../../REPLAY/streams";
import type { ViewDef } from "../../REPLAY/lib/views";
import type { ThingsState, ThingsView } from "../../REPLAY/views/things";
import type { AppendResult, ReplayInput, ReplayRow } from "../../REPLAY/lib/types";
import { GENERA, bucketOf, canonicalState, validSubject } from "../genera";
import { atlasSource, mapGraphAssets, type ObservedRes } from "../live/atlas";
import { ASSET_ROW, EDGE_ROW, SYNC_ROW, applySync, assetPayload, diffGraph, edgePayload, foldGraphRow, initGraph, type GraphState, type GraphSync } from "./Graph";
import { atlasState } from "../sources/atlas";
import { Store, WRITE_LOCK_PATH, type CollectResult, type Collector } from "./Store";

export const OBSERVE_STREAM = "observe";
export const ATLAS_WRITER = "tool:Atlas";

export type Change = "appeared" | "changed" | "expired";

/** What an observe row's data holds, as the things fold reads it (create/observe payload). */
export interface ObservePayload {
  title?: string;
  state: string;
  data?: Record<string, unknown>;
  unset?: string[];
}

export interface Delta {
  id: string;
  kind: string;
  change: Change;
  payload: ObservePayload;
}

export interface ObserveRun {
  collector: string;
  scope: string;
  runId: number;
  complete: boolean;
  skipped?: boolean;
  assets?: number;
  edges?: number;
}

export interface ObserveOptions {
  /** The record (default replayDir()). */
  recordDir?: string;
  /** Where the things-atlas slice's output and checkpoint live (default viewsDir()). */
  outDir?: string;
  /** The append to use (default the record's own); tests may wrap it. */
  append?: (input: ReplayInput) => AppendResult;
  /** The write lock (default WRITE_LOCK_PATH, beside Atlas's state). */
  lockPath?: string;
  /** How long to wait for another Atlas process's run to finish writing (default 10 minutes). */
  lockWaitMs?: number;
}

export interface ObserveResult {
  ok: boolean;
  appeared: number;
  changed: number;
  expired: number;
  unchanged: number;
  /** Assets left out by a named ATLAS_KIND_MAP skip. */
  skipped: number;
  /** Assets with no mapping, no valid id or no state for their status. */
  unmapped: number;
  /** Rows the record refused (each counted by the record too). */
  refused: number;
  /** Deltas left unwritten because the subject guard now refuses their id (Census ISC-74). */
  withheld?: number;
  /** Graph rows written (ISC-78): assets and edges whose facts changed or left the graph; attr strings held as digests. */
  graph?: { assets: number; edges: number; withheld: number };
  /** Rows appended or spooled, the sync row included. */
  rows: number;
  ms: number;
  error?: string;
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** The gone state an asset reads as once it has left the graph. */
function goneState(kind: string, current: string): string | null {
  if (bucketOf(kind, current) === "gone") return current;
  return atlasState(kind, "expired");
}

/**
 * The rows a run owes the record: `prev` is what the record holds (data may carry `absent`),
 * `seen` is the graph now. Pure; deltas are sorted by id.
 */
export function diffAtlas(prev: ReadonlyMap<string, ObservedRes>, seen: ReadonlyMap<string, ObservedRes>): { deltas: Delta[]; unchanged: number } {
  const deltas: Delta[] = [];
  let unchanged = 0;
  for (const s of seen.values()) {
    const p = prev.get(s.id);
    if (!p) {
      deltas.push({ id: s.id, kind: s.kind, change: "appeared", payload: { title: s.title, state: s.state, data: { ...s.data } } });
      continue;
    }
    if (p.title === s.title && p.state === s.state && canonicalJson(p.data) === canonicalJson(s.data)) {
      unchanged++;
      continue;
    }
    const expired = bucketOf(s.kind, s.state) === "gone" && bucketOf(p.kind, p.state) !== "gone";
    const payload: ObservePayload = { title: s.title, state: s.state, data: { ...s.data } };
    const unset = Object.keys(p.data).filter((k) => !Object.hasOwn(s.data, k)).sort();
    if (unset.length) payload.unset = unset;
    deltas.push({ id: s.id, kind: s.kind, change: expired ? "expired" : "changed", payload });
  }
  for (const p of prev.values()) {
    if (seen.has(p.id) || p.data.absent === true) continue;
    const gone = goneState(p.kind, p.state);
    if (gone === null) continue;
    deltas.push({ id: p.id, kind: p.kind, change: "expired", payload: { state: gone, data: { absent: true } } });
  }
  deltas.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { deltas, unchanged };
}

// ── Reading the fold ──

interface Slice {
  def: ViewDef<ThingsState>;
  render: (s: ThingsState) => ThingsView;
  read: (def: ViewDef<ThingsState>, opts: { recordDir?: string; outDir?: string }) => { state: ThingsState };
}

const slices = new Map<string, Slice>();

/** The things-atlas view for these options. Loaded on first use: the things view imports every live source. */
async function slice(opts: ObserveOptions): Promise<Slice> {
  const k = `${opts.recordDir ?? ""}\u0000${opts.outDir ?? ""}`;
  const have = slices.get(k);
  if (have) return have;
  const { sliceView, renderThings } = await import("../../REPLAY/views/things");
  const { readViewDef } = await import("../../REPLAY/lib/views");
  const s: Slice = { def: sliceView(atlasSource({ recordDir: opts.recordDir, outDir: opts.outDir })), render: renderThings, read: readViewDef };
  slices.set(k, s);
  return s;
}

/** Atlas's RES in the things view, as the observe rows folded them. */
function recordedRes(view: ThingsView): Map<string, ObservedRes> {
  const out = new Map<string, ObservedRes>();
  for (const r of Object.values(view.res)) {
    const d = r.data ?? {};
    if (typeof d.atlas_kind !== "string") continue;
    out.set(r.id, { id: r.id, kind: r.kind, title: r.title, state: r.state ?? "", data: { ...d } });
  }
  return out;
}

function graphOf(state: ThingsState): GraphState {
  const g = (state.ext as GraphState | undefined) ?? initGraph();
  invariant(g.v === 1 && isObj(g.assets) && isObj(g.edges) && isObj(g.collectors), "atlas: the things-atlas fold does not hold a v1 graph");
  return g;
}

/** The graph as the record holds it, read forward from the slice's checkpoint. */
export async function readAtlas(opts: ObserveOptions = {}): Promise<{ graph: GraphState; res: Map<string, ObservedRes> }> {
  const s = await slice(opts);
  const read = s.read(s.def, { recordDir: opts.recordDir, outDir: opts.outDir });
  return { graph: graphOf(read.state), res: recordedRes(s.render(read.state)) };
}

/** A Store over the graph as the record holds it now: what every Atlas query reads. */
export async function openStore(opts: ObserveOptions = {}): Promise<Store> {
  return new Store((await readAtlas(opts)).graph);
}

// ── Writing a run ──

/** The graph part of a run's sync row, from the graph after the run. */
function graphSync(next: GraphState, run: ObserveRun, at: string): GraphSync {
  const totals = next.collectors[run.collector];
  invariant(totals !== undefined && totals.runs > 0, `atlas: run ${run.runId} of ${run.collector} applied, but the collector has no totals`);
  // An observation this run touched has run = this run; a fresh one it did not touch keeps its time.
  const untouched = Object.entries(next.assets)
    .filter(([, a]) => { const o = a.obs[run.collector]; return o?.fresh === true && o.run !== run.runId; })
    .map(([key]) => key).sort();
  const untouchedEdges = Object.values(next.edges)
    .filter((e) => { const o = e.obs[run.collector]; return o?.fresh === true && o.run !== run.runId; })
    .map((e): [string, string, string] => [e.kind, e.src, e.dst])
    .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  return {
    collector: run.collector, run: run.runId, at, status: run.complete ? "success" : "partial", totals: { ...totals },
    ...(untouched.length ? { untouched } : {}), ...(untouchedEdges.length ? { untouched_edges: untouchedEdges } : {}),
  };
}

function refusedForPersonal(r: AppendResult): boolean {
  return !r.ok && "refused" in r && /^Personal data refused/.test(r.refused);
}

/**
 * Append what one applied run changed. `prev` is the fold the run was applied to, `next` the graph
 * after it, `res` the RES the record holds. Folds every graph row that lands into `cur` (which
 * starts as `prev` and is mutated). Throws only on an impossible state; the caller records it.
 */
function writeRun(prev: GraphState, next: GraphState, res: Map<string, ObservedRes>, run: ObserveRun & { at: string; withheld: number },
  cur: GraphState, result: ObserveResult, opts: ObserveOptions): void {
  const def = streamDef(OBSERVE_STREAM);
  if (!def) throw new Error(`the ${OBSERVE_STREAM} stream is not registered (Census F3 not applied); nothing written`);
  // Estate rows may be written only to a stream that never ships (ISC-46).
  invariant((def as { ship?: unknown }).ship === false, `the ${OBSERVE_STREAM} stream must be ship:false before Atlas writes estate rows to it`);
  const write = opts.append ?? append;
  const landed = (r: AppendResult): ReplayRow | null => (r.ok ? r.row : null);

  // The whole graph (ISC-78): the fold moved forward by this run's sync row, against the graph after the run.
  // Folding the rows that differ and then the sync row gives `next` (Graph.ts diffGraph).
  const gsync = graphSync(next, run, run.at);
  const expected = clone(prev);
  applySync(expected, gsync);
  const gd = diffGraph(expected, next);
  const graph = { assets: 0, edges: 0, withheld: run.withheld };
  result.graph = graph;
  const writeGraph = (kind: string, data: Record<string, unknown>): boolean => {
    const input = { writer: ATLAS_WRITER, stream: OBSERVE_STREAM, class: "system", kind, data } as ReplayInput;
    let r = write(input);
    if (refusedForPersonal(r)) r = write({ ...input, class: "personal" });
    if (!r.ok && "refused" in r) { result.refused++; return false; }
    result.rows++;
    const row = landed(r);
    if (row) foldGraphRow(cur, row);
    return true;
  };
  for (const a of gd.assets) {
    invariant(typeof a.key === "string" && a.key.length > 0, "atlas observe: a graph asset row needs its key");
    if (writeGraph(ASSET_ROW, assetPayload(a.key, a.facts))) graph.assets++;
  }
  for (const e of gd.edges) {
    invariant(e.kind.length > 0 && e.src.length > 0 && e.dst.length > 0, "atlas observe: a graph edge row needs its kind and both ends");
    if (writeGraph(EDGE_ROW, edgePayload(e))) graph.edges++;
  }

  // The RES (ISC-45): mapped from the graph after the run, against what the record holds.
  const seen = mapGraphAssets(next);
  result.skipped = seen.skipped;
  result.unmapped = seen.unmapped;
  const { deltas, unchanged } = diffAtlas(res, seen.res);
  result.unchanged = unchanged;
  for (const d of deltas) {
    invariant(d.id.startsWith(`${d.kind}:`), `atlas observe: bad subject ${d.id}`);
    // The subject guard reads the People store, so a key recorded as valid can be refused later, when a
    // contact's names appear in it. That is an expected failure, not an impossible state: the delta is
    // left unwritten and counted, and the rest of the run lands (Census ISC-74; public issue #2418, @theNetworkChuck).
    if (validSubject(d.id) !== null) { result.withheld = (result.withheld ?? 0) + 1; continue; }
    invariant(canonicalState(d.kind, d.payload.state) === d.payload.state, `atlas observe: ${d.payload.state} is not a declared ${d.kind} state`);
    invariant(!isObj(d.payload.data) || d.kind !== "credential" || Object.keys(d.payload.data).every((k) => ["atlas_kind", "species", "vendor", "tier", "absent"].includes(k)),
      `atlas observe: a credential RES carries only name, vendor and tier`);
    const input = { writer: ATLAS_WRITER, stream: OBSERVE_STREAM, class: GENERA[d.kind]!.class, kind: d.change, subject: d.id, op: "observe", data: d.payload } as ReplayInput;
    let r = write(input);
    // The class only rises: a title the record reads as personal makes the row (and so the RES) personal.
    if (refusedForPersonal(r) && input.class !== "personal") r = write({ ...input, class: "personal" });
    if (!r.ok && "refused" in r) { result.refused++; continue; }
    if (r.ok && (r.row as { subject?: unknown }).subject !== d.id) {
      result.rows++;
      throw new Error(`the record dropped the row's subject (Census F3 not applied); stopped after ${d.id}`);
    }
    result.rows++;
    result[d.change]++;
  }

  const sync = write({
    writer: ATLAS_WRITER, stream: OBSERVE_STREAM, class: "system", kind: SYNC_ROW,
    data: {
      collector: run.collector, scope: run.scope, run: run.runId, complete: run.complete,
      ...(run.skipped ? { skipped: true } : {}),
      ...(run.assets !== undefined ? { assets: run.assets } : {}), ...(run.edges !== undefined ? { edges: run.edges } : {}),
      appeared: result.appeared, changed: result.changed, expired: result.expired, unchanged: result.unchanged, refused: result.refused,
      ...(result.withheld ? { withheld: result.withheld } : {}),
      graph: { assets: graph.assets, edges: graph.edges, ...(graph.withheld ? { withheld_values: graph.withheld } : {}) },
      at: gsync.at, status: gsync.status, totals: gsync.totals,
      ...(gsync.untouched ? { untouched: gsync.untouched } : {}), ...(gsync.untouched_edges ? { untouched_edges: gsync.untouched_edges } : {}),
    },
  });
  if (!sync.ok && "refused" in sync) { result.refused++; throw new Error(`sync row refused: ${sync.refused}`); }
  result.rows++;
  const row = landed(sync);
  if (row) foldGraphRow(cur, row);
  if (result.refused > 0) throw new Error(`${result.refused} observe row(s) refused by the record`);
}

export interface Committed {
  runId: number;
  swept: boolean;
  observe: ObserveResult;
  /** The graph as the record now holds it: the fold read under the lock, plus every row this run landed. */
  graph: GraphState;
}

/**
 * Commit one collector run: under the write lock, read the fold, apply the run in memory, append what
 * changed, and return the graph the record now holds. Throws, having written nothing, when the lock,
 * the fold or the apply fails. Once the run has applied, a write failure never throws: it is a Replay
 * event and an ok:false observe result (ISC-65).
 */
export async function commitRun(collector: string, scope: string, result: CollectResult, opts: ObserveOptions & { now?: string } = {}): Promise<Committed> {
  const s = await slice(opts);
  const locked = withKernelLock(opts.lockPath ?? WRITE_LOCK_PATH, (): Committed => {
    const t0 = Date.now();
    const read = s.read(s.def, { recordDir: opts.recordDir, outDir: opts.outDir });
    const prev = graphOf(read.state);
    const res = recordedRes(s.render(read.state));
    const store = new Store(clone(prev));
    const at = opts.now ?? new Date().toISOString();
    const applied = store.applyRun(collector, scope, result, { now: at });
    const run = { collector, scope, runId: applied.runId, complete: result.complete, ...(result.skipped ? { skipped: true } : {}), assets: result.assets.length, edges: result.edges.length, at, withheld: applied.withheld };
    const observe: ObserveResult = { ok: true, appeared: 0, changed: 0, expired: 0, unchanged: 0, skipped: 0, unmapped: 0, refused: 0, rows: 0, ms: 0 };
    let impossible = false;
    try {
      writeRun(prev, store.graph, res, run, prev, observe, opts);
    } catch (e) {
      impossible = e instanceof InvariantViolation;
      const err = e as Error;
      observe.ok = false;
      observe.error = impossible ? `${err?.name ?? "Error"}: ${err?.message ?? String(e)}` : (err?.message ?? String(e));
    }
    observe.ms = Date.now() - t0;
    if (!observe.ok) {
      if (impossible) console.error(`  ↳ observe ${collector}: ${observe.error} (recorded as a Replay event; the run stays applied)`);
      recordObserveFailure(run, observe, impossible);
    }
    return { runId: applied.runId, swept: applied.swept, observe, graph: prev };
  }, { deadlineMs: opts.lockWaitMs ?? 10 * 60_000, retryMs: 100 });
  if (!locked.ok) throw new Error(`atlas: the write lock was not taken (${locked.message}); nothing written`);
  return locked.value;
}

// ── A collector run, and a write step that can never fail it (ISC-65) ──

/** The event source every observe-failure event carries. */
export const OBSERVE_EVENT_SOURCE = "atlas";

/** Write one observe failure as a Replay event. Best effort: a refused or failed write is printed, never thrown. */
function recordObserveFailure(run: ObserveRun, r: ObserveResult, impossible: boolean): void {
  const what = impossible ? "an impossible state in the write step" : "the run's rows did not all land";
  const base = {
    source: OBSERVE_EVENT_SOURCE,
    ts: new Date().toISOString(),
    kind: "infra" as const,
    severity: impossible ? ("high" as const) : ("medium" as const),
    title: `Atlas observe failed for ${run.collector}`.slice(0, 140),
    privacy_class: "personal" as const,
    dedup_key: `atlas-observe-failed:${run.collector}:${run.scope}:${run.runId}`,
    meta: { collector: run.collector, scope: run.scope, run: run.runId, impossible, rows: r.rows, refused: r.refused },
  };
  const tail = `Run ${run.runId} applied and stays ok; the collector's next run writes again what this one did not land.`;
  try {
    let sent = writeEvent({ ...base, summary: `${what}: ${r.error ?? "unknown"}. ${tail}`.slice(0, 1000) });
    // The error text may read as credential-shaped to the event checks; the failure is still recorded, without it.
    if (!sent.ok) sent = writeEvent({ ...base, summary: `${what} (detail withheld: ${sent.refused}). ${tail}`.slice(0, 1000) });
    if (!sent.ok) console.error(`  ↳ observe ${run.collector}: the failure event was refused (${sent.refused})`);
  } catch (e) {
    console.error(`  ↳ observe ${run.collector}: the failure event could not be written (${(e as Error)?.message ?? String(e)})`);
  }
}

export type CollectorRun =
  | { ok: true; runId: number; swept: boolean; result: CollectResult; observe: ObserveResult; graph: GraphState }
  | { ok: false; error: string };

/**
 * One collector run, as Atlas's sync runs it: collect, then commit. A collector that throws, or a
 * run that will not apply, writes nothing and is a failed run. Once the run has applied, it is ok
 * whatever the write step does (ISC-65). `onApplied` runs before the caller logs the write step.
 */
export async function runCollector(
  collector: Collector,
  scope: string,
  opts: ObserveOptions & { now?: string; onApplied?: (applied: { runId: number; swept: boolean; result: CollectResult }) => void } = {},
): Promise<CollectorRun> {
  let result: CollectResult;
  let c: Committed;
  const { onApplied, ...commitOpts } = opts;
  try {
    result = await collector.collect(scope === "full" ? undefined : scope);
    c = await commitRun(collector.name, scope, result, commitOpts);
  } catch (err) {
    // A failed collector writes NOTHING: prior graph state stays intact.
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  try { onApplied?.({ runId: c.runId, swept: c.swept, result }); } catch { /* the log line is not the sync */ }
  return { ok: true, runId: c.runId, swept: c.swept, result, observe: c.observe, graph: c.graph };
}

/** One line for the sync log: what the record got from this run. */
export function observeLine(collector: string, r: ObserveResult): string {
  const graph = r.graph ? `, graph ${r.graph.assets} asset and ${r.graph.edges} edge rows` : "";
  const counts = `+${r.appeared} ~${r.changed} -${r.expired} (${r.unchanged} unchanged)${graph}, ${r.rows} rows, ${r.ms} ms`;
  return r.ok ? `  ↳ observe ${collector}: ${counts}` : `  ↳ observe ${collector}: ${counts}; ${r.error}`;
}

/** Print observeLine, to stderr when the write step did not fully land. */
export function logObserve(collector: string, r: ObserveResult): void {
  (r.ok ? console.log : console.error)(observeLine(collector, r));
}
