/**
 * The Atlas graph as the record holds it (Atlas ISA F7, ISC-78 and ISC-79; Census ISA ISC-47).
 *
 * atlas.db's graph reaches the local record as `observe`-stream rows with no subject, beside the
 * RES rows Observe already writes, and this module folds them back into the same graph:
 *
 *  - `asset` rows: one per asset that appeared or whose facts changed, carrying every fact atlas.db
 *    holds for it: `{ key, kind, name, status, first, attrs, obs }`, where `obs` is each
 *    collector's observation `{ first, seen, run, fresh, claimed, attrs }`. `{ key, gone: true }`
 *    takes an asset out.
 *  - `edge` rows: the same for an edge, keyed by (kind, src key, dst key):
 *    `{ kind, src, dst, status, first, attrs, obs }`, each observation `{ first, seen, run, fresh }`.
 *  - `sync` rows (one per collector run, already written for ISC-45) gain `at`, `status`, the
 *    collector's run totals and the lists `untouched` / `untouched_edges`: the observations by that
 *    collector that are fresh after the run but were NOT touched by it. A sweeping run (complete
 *    and full) touches every observation it leaves fresh, so its lists are always empty.
 *
 * A row carries no time that moves every hour: an observation's `seen` and `run` change on every
 * run that touches it, so the fold derives them from the sync rows instead. On a sync row for
 * collector C, run R, at T, every observation by C that is fresh in the fold and not in the
 * untouched lists gets seen = T and run = R. That equals atlas.db, where an observation touched by
 * run R has last_run_id = R and last_seen = R's finished_at, and an untouched one keeps both. An
 * asset or edge row still carries `seen` and `run` as atlas.db has them when it is written, so a
 * missed sync row heals on the next write instead of drifting.
 *
 * Sweep invariants (ISC-79): a sync row only moves `seen` and `run`; it never changes `fresh`. An
 * observation stops being fresh only through an asset or edge row, and Observe writes one only when
 * atlas.db changed, which Store.applyRun allows only on a complete, full run of that collector.
 *
 * The asset's last_observed_at and the edge's are not carried: each equals the latest `seen` of its
 * observations (atlas.db sets both from the same run time), and renderGraph derives it, so the
 * compare against atlas.db proves that too.
 *
 * The record refuses any credential-shaped string (Replay ISA ISC-2, ISC-55), and a few attrs hold
 * one that is public by design: a DKIM key published in a DNS TXT record. recordSafeAttrs turns
 * each such string into `{ withheld: "credential-shaped", sha256 }`, and the compare reads atlas.db
 * through the same function, so equal digests still prove equal values while the text stays out.
 *
 * Pure: no SQLite, no record I/O. Atlas/Observe.ts writes the rows; Census/live/atlas.ts folds them
 * in the `things-atlas` slice and reads atlas.db for the compare.
 *
 * @version 1.0.0.0
 */
import { createHash } from "node:crypto";
import { invariant } from "../../TOOLS/Invariant";
import { canonicalJson } from "../../TOOLS/lib/LedgerCore";
import { credentialRefusal } from "../../REPLAY/lib/refuse";

export type Attrs = Record<string, unknown>;

/** One collector's observation of an asset or edge. Asset observations also carry `claimed` and `attrs`. */
export interface ObsFacts {
  first: string;
  /** The finished_at of the last run of this collector that touched it. */
  seen: string;
  /** That run's id. */
  run: number;
  fresh: boolean;
  claimed?: boolean;
  attrs?: Attrs;
}

export interface AssetFacts {
  kind: string;
  name: string;
  status: string;
  first: string;
  attrs: Attrs;
  obs: Record<string, ObsFacts>;
}

export interface EdgeFacts {
  kind: string;
  src: string;
  dst: string;
  status: string;
  first: string;
  attrs: Attrs;
  obs: Record<string, ObsFacts>;
}

/** A collector's run history, as Store.status() and the last-full-sync check read it. */
export interface Totals {
  runs: number;
  successes: number;
  last_run: string | null;
  last_full_success: string | null;
}

/** What a sync row tells the graph fold. */
export interface GraphSync {
  collector: string;
  run: number;
  at: string;
  status: string;
  totals: Totals;
  /** Asset keys whose observation by this collector is fresh after the run but was not touched by it. */
  untouched?: string[];
  /** The same for edges, as [kind, src, dst]. */
  untouched_edges?: Array<[string, string, string]>;
}

export interface GraphState {
  v: 1;
  assets: Record<string, AssetFacts>;
  edges: Record<string, EdgeFacts>;
  collectors: Record<string, Totals>;
  /** collector → ids whose observation by it is fresh: what a sync row walks. Derived; never rendered. */
  fresh: { a: Record<string, Record<string, 1>>; e: Record<string, Record<string, 1>> };
  /** Graph rows the fold could not read (a bug in the writer); rendered, so the compare shows them. */
  bad: number;
  /**
   * The highest run id any sync row named, so the next run's id is always new (nextRunId). Derived;
   * never rendered. A checkpoint written before it existed lacks it, and nextRunId reads the totals then.
   */
  lastRun?: number;
  /**
   * The latest status transitions, newest last, derived from asset rows whose status differs from the
   * asset's status in the fold (ISC-82: the snapshot's lifecycle list). Capped at LIFECYCLE_KEEP.
   * Derived; never rendered, because a checkpoint written before it existed holds none of the older ones.
   */
  lifecycle?: LifecycleEvent[];
}

/** One status transition of an asset, as the Pulse snapshot lists it. */
export interface LifecycleEvent {
  key: string;
  /** `<old status>-><new status>`. */
  event: string;
  /** When the row that made it was written (the record row's ts), or the run time for an in-memory apply. */
  at: string;
  /** The asset's name then. */
  detail: string;
}

export const LIFECYCLE_KEEP = 200;

/** The graph as the compare reads it, from the record or from atlas.db. */
export interface GraphView {
  assets: Record<string, AssetFacts & { last: string }>;
  edges: Record<string, EdgeFacts & { last: string }>;
  collectors: Record<string, Totals>;
  bad?: number;
}

export const ASSET_ROW = "asset";
export const EDGE_ROW = "edge";
export const SYNC_ROW = "sync";

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0;
const isRun = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0;

export const WITHHELD = "credential-shaped";

/**
 * Attrs as the record may hold them: every string leaf the record would refuse as credential-shaped
 * becomes `{ withheld: "credential-shaped", sha256 }` (sha256 of the string). Keys are left alone.
 * Returns the safe copy and how many strings it withheld.
 */
export function recordSafeAttrs(attrs: Attrs): { attrs: Attrs; withheld: number } {
  let withheld = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      if (credentialRefusal(v, { slugs: true }) === null) return v;
      withheld++;
      return { withheld: WITHHELD, sha256: createHash("sha256").update(v).digest("hex") };
    }
    if (Array.isArray(v)) return v.map(walk);
    if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(attrs) as Attrs;
  return { attrs: out, withheld };
}

/** An edge's id in the fold: the (kind, src, dst) triple, unambiguous whatever the keys hold. */
export function edgeId(kind: string, src: string, dst: string): string {
  return JSON.stringify([kind, src, dst]);
}

export function initGraph(): GraphState {
  return { v: 1, assets: {}, edges: {}, collectors: {}, fresh: { a: {}, e: {} }, bad: 0 };
}

function validObs(o: unknown, asset: boolean): o is ObsFacts {
  if (!isObj(o) || !isStr(o.first) || !isStr(o.seen) || !isRun(o.run) || typeof o.fresh !== "boolean") return false;
  if (!asset) return o.claimed === undefined && o.attrs === undefined;
  return typeof o.claimed === "boolean" && isObj(o.attrs);
}

function validObsMap(m: unknown, asset: boolean): m is Record<string, ObsFacts> {
  return isObj(m) && Object.entries(m).every(([c, o]) => isStr(c) && validObs(o, asset));
}

/** An asset row's payload, or null when it is not one. */
export function readAssetRow(d: unknown): { key: string; gone: true } | ({ key: string } & AssetFacts) | null {
  if (!isObj(d) || !isStr(d.key)) return null;
  if (d.gone === true) return { key: d.key, gone: true };
  if (!isStr(d.kind) || typeof d.name !== "string" || !isStr(d.status) || !isStr(d.first) || !isObj(d.attrs) || !validObsMap(d.obs, true)) return null;
  return { key: d.key, kind: d.kind, name: d.name, status: d.status, first: d.first, attrs: d.attrs, obs: d.obs };
}

/** An edge row's payload, or null when it is not one. */
export function readEdgeRow(d: unknown): ({ gone: true; kind: string; src: string; dst: string }) | EdgeFacts | null {
  if (!isObj(d) || !isStr(d.kind) || !isStr(d.src) || !isStr(d.dst)) return null;
  if (d.gone === true) return { gone: true, kind: d.kind, src: d.src, dst: d.dst };
  if (!isStr(d.status) || !isStr(d.first) || !isObj(d.attrs) || !validObsMap(d.obs, false)) return null;
  return { kind: d.kind, src: d.src, dst: d.dst, status: d.status, first: d.first, attrs: d.attrs, obs: d.obs };
}

function validTotals(t: unknown): t is Totals {
  return isObj(t) && isRun(t.runs) && isRun(t.successes) && t.successes <= t.runs
    && (t.last_run === null || isStr(t.last_run)) && (t.last_full_success === null || isStr(t.last_full_success));
}

/** A sync row's graph part, null for a sync row written before the graph rows existed (no `at`), or "bad". */
export function readSyncRow(d: unknown): GraphSync | null | "bad" {
  if (!isObj(d) || d.at === undefined) return null;
  if (!isStr(d.collector) || !isRun(d.run) || !isStr(d.at) || !isStr(d.status) || !validTotals(d.totals)) return "bad";
  if (d.untouched !== undefined && !(Array.isArray(d.untouched) && d.untouched.every(isStr))) return "bad";
  if (d.untouched_edges !== undefined && !(Array.isArray(d.untouched_edges)
    && d.untouched_edges.every((e) => Array.isArray(e) && e.length === 3 && e.every(isStr)))) return "bad";
  return {
    collector: d.collector, run: d.run, at: d.at, status: d.status, totals: d.totals,
    ...(d.untouched ? { untouched: d.untouched as string[] } : {}),
    ...(d.untouched_edges ? { untouched_edges: d.untouched_edges as Array<[string, string, string]> } : {}),
  };
}

function index(idx: Record<string, Record<string, 1>>, id: string, obs: Record<string, ObsFacts>, on: boolean): void {
  for (const [c, o] of Object.entries(obs)) {
    if (!o.fresh) continue;
    if (on) (idx[c] ??= {})[id] = 1;
    else if (idx[c]) {
      delete idx[c][id];
      if (Object.keys(idx[c]).length === 0) delete idx[c];
    }
  }
}

const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** Replace (or remove) one asset's facts in the fold. Mutates `state`. */
export function putAsset(state: GraphState, key: string, facts: AssetFacts | null): void {
  const prev = state.assets[key];
  if (prev) index(state.fresh.a, key, prev.obs, false);
  if (facts === null) { delete state.assets[key]; return; }
  state.assets[key] = clone(facts);
  index(state.fresh.a, key, facts.obs, true);
}

/** Replace (or remove) one edge's facts in the fold. Mutates `state`. */
export function putEdge(state: GraphState, id: string, facts: EdgeFacts | null): void {
  const prev = state.edges[id];
  if (prev) index(state.fresh.e, id, prev.obs, false);
  if (facts === null) { delete state.edges[id]; return; }
  invariant(edgeId(facts.kind, facts.src, facts.dst) === id, `atlas graph: edge facts do not match their id ${id}`);
  state.edges[id] = clone(facts);
  index(state.fresh.e, id, facts.obs, true);
}

/**
 * A sync row: every observation by the run's collector that is fresh and not in the untouched lists
 * was touched by this run, so its `seen` and `run` move to the run's. Freshness never changes here
 * (ISC-79). The collector's totals become the row's. Mutates `state`.
 */
export function applySync(state: GraphState, s: GraphSync): void {
  const skipA = new Set(s.untouched ?? []);
  const skipE = new Set((s.untouched_edges ?? []).map(([k, a, b]) => edgeId(k, a, b)));
  for (const key of Object.keys(state.fresh.a[s.collector] ?? {})) {
    if (skipA.has(key)) continue;
    const o = state.assets[key]?.obs[s.collector];
    invariant(o?.fresh === true, `atlas graph: fresh index names ${key} for ${s.collector}, but the fold has no fresh observation`);
    o.seen = s.at;
    o.run = s.run;
  }
  for (const id of Object.keys(state.fresh.e[s.collector] ?? {})) {
    if (skipE.has(id)) continue;
    const o = state.edges[id]?.obs[s.collector];
    invariant(o?.fresh === true, `atlas graph: fresh index names edge ${id} for ${s.collector}, but the fold has no fresh observation`);
    o.seen = s.at;
    o.run = s.run;
  }
  state.collectors[s.collector] = { ...s.totals };
  if (s.run > (state.lastRun ?? 0)) state.lastRun = s.run;
}

/** Record one status transition, keeping the newest LIFECYCLE_KEEP. Mutates `state`. */
export function noteTransition(state: GraphState, ev: LifecycleEvent): void {
  invariant(isStr(ev.key) && isStr(ev.event) && typeof ev.at === "string", "atlas graph: a lifecycle event needs its key, event and time");
  const list = (state.lifecycle ??= []);
  list.push({ ...ev });
  if (list.length > LIFECYCLE_KEEP) list.splice(0, list.length - LIFECYCLE_KEEP);
}

/**
 * The id the next collector run takes: one past every run the fold knows of (the sync rows' ids, every
 * observation's run, and the collectors' run counts, which equal the highest id while ids run 1..N).
 */
export function nextRunId(state: GraphState): number {
  let max = state.lastRun ?? 0;
  let total = 0;
  for (const t of Object.values(state.collectors)) total += t.runs;
  if (total > max) max = total;
  for (const a of Object.values(state.assets)) for (const o of Object.values(a.obs)) if (o.run > max) max = o.run;
  for (const e of Object.values(state.edges)) for (const o of Object.values(e.obs)) if (o.run > max) max = o.run;
  return max + 1;
}

/** Rebuild the fresh index from the facts. Mutates `state`; for a state changed outside putAsset and putEdge. */
export function reindexGraph(state: GraphState): void {
  state.fresh = { a: {}, e: {} };
  for (const [key, a] of Object.entries(state.assets)) index(state.fresh.a, key, a.obs, true);
  for (const [id, e] of Object.entries(state.edges)) index(state.fresh.e, id, e.obs, true);
}

/** Fold one observe-stream row into the graph. Rows that are not graph rows pass through. Mutates and returns `state`. */
export function foldGraphRow(state: GraphState, row: { kind?: string; subject?: unknown; data: unknown; ts?: unknown }): GraphState {
  invariant(!!state && state.v === 1 && isObj(state.assets) && isObj(state.edges) && isObj(state.fresh), "atlas graph: fold state must be a v1 graph state");
  // Graph rows carry no subject; a RES row (subject + op) is the things fold's.
  if (row.subject !== undefined) return state;
  if (row.kind === ASSET_ROW) {
    const a = readAssetRow(row.data);
    if (!a) { state.bad++; return state; }
    if ("gone" in a) putAsset(state, a.key, null);
    else {
      const { key, ...facts } = a;
      // A status change is a lifecycle transition, timed by the row that carried it (ISC-82).
      const was = state.assets[key]?.status;
      if (was !== undefined && was !== facts.status) {
        noteTransition(state, { key, event: `${was}->${facts.status}`, at: typeof row.ts === "string" ? row.ts : "", detail: facts.name });
      }
      putAsset(state, key, facts);
    }
  } else if (row.kind === EDGE_ROW) {
    const e = readEdgeRow(row.data);
    if (!e) { state.bad++; return state; }
    const id = edgeId(e.kind, e.src, e.dst);
    putEdge(state, id, "gone" in e ? null : e);
  } else if (row.kind === SYNC_ROW) {
    const s = readSyncRow(row.data);
    if (s === "bad") { state.bad++; return state; }
    if (s) applySync(state, s);
  }
  return state;
}

/** The latest `seen` of a set of observations (ISO strings sort by time); `first` when there are none. */
export function lastSeen(obs: Record<string, ObsFacts>, first: string): string {
  let last = "";
  for (const o of Object.values(obs)) if (o.seen > last) last = o.seen;
  return last || first;
}

/** The fold as the compare reads it: every asset and edge with its derived last time, and the collector totals. */
export function renderGraph(state: GraphState | undefined): GraphView {
  const s = state ?? initGraph();
  const assets: GraphView["assets"] = {};
  for (const key of Object.keys(s.assets).sort()) {
    const a = s.assets[key]!;
    assets[key] = { ...clone(a), last: lastSeen(a.obs, a.first) };
  }
  const edges: GraphView["edges"] = {};
  for (const id of Object.keys(s.edges).sort()) {
    const e = s.edges[id]!;
    edges[id] = { ...clone(e), last: lastSeen(e.obs, e.first) };
  }
  const collectors: GraphView["collectors"] = {};
  for (const c of Object.keys(s.collectors).sort()) collectors[c] = { ...s.collectors[c]! };
  return { assets, edges, collectors, ...(s.bad > 0 ? { bad: s.bad } : {}) };
}

export interface GraphDelta {
  assets: Array<{ key: string; facts: AssetFacts | null }>;
  edges: Array<{ id: string; facts: EdgeFacts | null; kind: string; src: string; dst: string }>;
}

/**
 * The graph rows atlas.db owes the record. `expected` is the record's fold with this run's sync row
 * already applied (applySync), `now` is atlas.db: an asset or edge is written when its facts differ,
 * and taken out when atlas.db no longer has it. Writing the rows and then the sync row folds to
 * `now`: the sync row only moves seen/run of observations this run touched, and a written row
 * already carries atlas.db's seen/run for them. Pure; sorted by id.
 */
export function diffGraph(expected: GraphState, now: { assets: Record<string, AssetFacts>; edges: Record<string, EdgeFacts> }): GraphDelta {
  const out: GraphDelta = { assets: [], edges: [] };
  for (const key of Object.keys(now.assets).sort()) {
    const n = now.assets[key]!;
    const p = expected.assets[key];
    if (!p || canonicalJson(p) !== canonicalJson(n)) out.assets.push({ key, facts: n });
  }
  for (const key of Object.keys(expected.assets).sort()) if (!Object.hasOwn(now.assets, key)) out.assets.push({ key, facts: null });
  for (const id of Object.keys(now.edges).sort()) {
    const n = now.edges[id]!;
    const p = expected.edges[id];
    if (!p || canonicalJson(p) !== canonicalJson(n)) out.edges.push({ id, facts: n, kind: n.kind, src: n.src, dst: n.dst });
  }
  for (const id of Object.keys(expected.edges).sort()) {
    if (Object.hasOwn(now.edges, id)) continue;
    const e = expected.edges[id]!;
    out.edges.push({ id, facts: null, kind: e.kind, src: e.src, dst: e.dst });
  }
  return out;
}

/** An asset row's data. */
export function assetPayload(key: string, facts: AssetFacts | null): Record<string, unknown> {
  return facts === null ? { key, gone: true } : { key, ...clone(facts) };
}

/** An edge row's data. */
export function edgePayload(d: GraphDelta["edges"][number]): Record<string, unknown> {
  return d.facts === null ? { kind: d.kind, src: d.src, dst: d.dst, gone: true } : clone(d.facts) as unknown as Record<string, unknown>;
}
