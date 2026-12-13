/**
 * Atlas Store — the LifeOS asset graph in memory, read from and written to the Replay record (Atlas ISA F7).
 *
 * Atlas keeps no database of its own. The graph
 * is the `things-atlas` view's second fold over the graph rows Atlas writes (Graph.ts); Observe.ts reads that
 * fold, hands it to a Store, and writes back what a collector run changed. This file holds no I/O at all:
 *
 * - applyRun is the reconcile, ported from the SQLite store it replaces with the same rules: one observation
 *   per collector (never a singular source field); attrs are the per-key merge of the collectors' own claims,
 *   the kind's authority last (ATTR_AUTHORITY); only a complete, successful FULL run of a collector may mark
 *   its observations unfresh, so a targeted or partial run cannot expire anything (C3, ISC-79); an asset is
 *   active while any observation is fresh, then stale after two days, then expired after fourteen.
 * - The named queries (owns, blast, exposed, reach, stale, unregistered, injection, status, insights) answer
 *   from the graph exactly as the SQL did (ISC-80), with SQLite's json_extract value rules where a query
 *   compared attrs.
 * - exportSnapshot writes the redacted Pulse snapshot in its old shape (ISC-82): integer asset ids minted from
 *   the canonical key, so they never move between runs; credential attrs stripped (C25).
 *
 * No secret values, ever: credential-class assets carry references only, and every attrs value passes
 * recordSafeAttrs before it enters the graph, so a credential-shaped string is held as its digest.
 *
 * @version 2.0.0.0
 */

import { createHash } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import { invariant } from "../../TOOLS/Invariant";
import {
  edgeId, initGraph, lastSeen, nextRunId, noteTransition, recordSafeAttrs, reindexGraph,
  type AssetFacts, type Attrs, type EdgeFacts, type GraphState, type ObsFacts,
} from "./Graph";

export const ATLAS_DIR = process.env.ATLAS_DIR ?? join(homedir(), ".local/state/lifeos/atlas");
export const SNAPSHOT_PATH = join(ATLAS_DIR, "snapshot.json");
export const EVENTS_PATH = join(ATLAS_DIR, "events.jsonl");
/** Held while a collector run reads the fold and writes its rows, so two Atlas processes never diff the same fold. */
export const WRITE_LOCK_PATH = join(ATLAS_DIR, "write.lock");

/** Days without any fresh observation before an asset transitions. */
const STALE_AFTER_DAYS = 2;
const EXPIRE_AFTER_DAYS = 14;

/**
 * An asset's attrs are the per-key merge of every collector's own observation of it, so no
 * collector can erase facts another one owns by running later. When two collectors set the
 * same key, the one named here for the asset's kind wins; otherwise the latest sighting does.
 * Credentials: the secrets collector reads the registry and the tier detector, so its
 * priority, vendor and classification outrank the Cloudflare collector's binding-derived
 * guess ("deployed only, not in the env file"), which is only true when secrets never saw it.
 */
const ATTR_AUTHORITY: Record<string, string> = { credential: "secrets" };

// ── Collector contract ────────────────────────────────────────────────

export interface AssetObs {
  kind: string;
  /** Canonical, provider-scoped key, e.g. "cloudflare:worker:mysite", "domain:example.com". */
  key: string;
  name: string;
  attrs?: Record<string, unknown>;
}

export interface EdgeObs {
  kind: string;
  srcKey: string;
  dstKey: string;
  /** Kinds used to auto-create shell assets when the endpoint isn't otherwise observed. */
  srcKind?: string;
  dstKind?: string;
  attrs?: Record<string, unknown>;
}

export interface CollectResult {
  /** True ONLY when enumeration finished with no errors/truncation. Gates sweeping. */
  complete: boolean;
  /** True when the source is absent by design on this install (a stripped private tool, an app never installed). The run stays incomplete, so it sweeps nothing, but it is no fault. */
  skipped?: boolean;
  assets: AssetObs[];
  edges: EdgeObs[];
}

export interface Collector {
  name: string;
  collect(scope?: string): Promise<CollectResult>;
}

/**
 * Edge kinds that propagate operational failure (used by blast-radius).
 * HOLDS belongs here: an asset holding a credential breaks when that credential rotates,
 * so `blast credential:X` correctly returns everything that needs the new value.
 * OWNS is deliberately absent: `src OWNS dst` means src holds dst, so walking it inbound would put
 * an owner (a zone, a host) into its child's blast, the reverse of what every other kind here
 * means. Deleting the owner is answered by owns(), not blast().
 * public issue #2411, @pybe
 */
export const OPERATIONAL_EDGE_KINDS = ["SERVES", "ROUTE", "CALLS", "DEPENDS_ON", "RUNS_ON", "DEPLOYED_FROM", "HOLDS"];

// ── Rows the queries return (the SQL rows' shapes) ────────────────────

export interface AssetRef { kind: string; canonical_key: string; display_name: string; status: string }
/** An asset with its attrs as JSON text, as the SQL returned them. */
export interface AssetRefAttrs extends AssetRef { attrs: string }
export interface AssetRow extends AssetRefAttrs { id: number; first_observed_at: string; last_observed_at: string }
export interface StatusRow { collector: string; last_run: string | null; successes: number; runs: number }
export interface StoreStatus {
  collectors: StatusRow[];
  assets: Array<{ kind: string; status: string; n: number }>;
  totals: { assets: number; edges: number };
}

/** A SQL value as `json_extract` returns it: booleans as 1/0, objects and arrays as JSON text, absent as null. */
export function jx(attrs: Attrs, key: string): string | number | null {
  const v = attrs[key];
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string") return v;
  return JSON.stringify(v);
}

/** Integer asset id for the snapshot: the first 52 bits of sha256(canonical key), so it never moves between runs. */
export function mintAssetId(key: string): number {
  return Number.parseInt(createHash("sha256").update(key).digest("hex").slice(0, 13), 16);
}

/** Attrs as the graph holds them: plain JSON (what a JSON column kept), every credential-shaped string as its digest. */
function graphAttrs(raw: unknown, what: string): { attrs: Attrs; withheld: number } {
  const text = JSON.stringify(raw ?? {});
  invariant(text !== undefined, `atlas: ${what} attrs do not serialize`);
  const v = JSON.parse(text) as unknown;
  invariant(v !== null && typeof v === "object" && !Array.isArray(v), `atlas: ${what} attrs are not an object`);
  return recordSafeAttrs(v as Attrs);
}

/** SQLite's BINARY text order. */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

// ── Store ─────────────────────────────────────────────────────────────

export class Store {
  readonly graph: GraphState;
  private adj: { out: Map<string, EdgeFacts[]>; in: Map<string, EdgeFacts[]> } | null = null;

  constructor(graph: GraphState = initGraph()) {
    invariant(!!graph && graph.v === 1 && typeof graph.assets === "object" && typeof graph.edges === "object"
      && typeof graph.collectors === "object", "atlas: a Store needs a v1 graph state");
    this.graph = graph;
  }

  /**
   * Apply one collector run to the graph. Sweeps only when the run is complete and full-scope.
   * `now` is the run's time and `runId` its id (default: one past every run the graph knows).
   */
  applyRun(collector: string, scope: string, result: CollectResult, opts: { now?: string; runId?: number } = {}): { runId: number; swept: boolean; withheld: number } {
    invariant(typeof collector === "string" && collector.length > 0, "atlas: a run needs its collector");
    invariant(typeof scope === "string" && scope.length > 0, "atlas: a run needs its scope");
    invariant(!!result && Array.isArray(result.assets) && Array.isArray(result.edges) && typeof result.complete === "boolean",
      `atlas: ${collector} returned a result without assets, edges and complete`);
    const g = this.graph;
    const now = opts.now ?? new Date().toISOString();
    invariant(Number.isFinite(Date.parse(now)), `atlas: run time ${now} is not a time`);
    const floor = nextRunId(g);
    const runId = opts.runId ?? floor;
    invariant(Number.isInteger(runId) && runId >= floor, `atlas: run id ${runId} is not past every run the graph holds (${floor - 1})`);
    this.adj = null;
    // Credential-shaped attr strings this run held as digests (Graph.ts recordSafeAttrs), for the sync row.
    let withheld = 0;
    const safe = (raw: unknown, what: string): Attrs => { const r = graphAttrs(raw, what); withheld += r.withheld; return r.attrs; };

    // key → kind of every asset this run upserted or swept: the ones whose attrs are recomputed below.
    const touched = new Map<string, string>();
    const ensure = (kind: string, key: string, name: string, rawAttrs: Record<string, unknown>): AssetFacts => {
      invariant(typeof key === "string" && key.length > 0, `atlas: ${collector} emitted an asset or edge end with no key`);
      invariant(typeof kind === "string" && kind.length > 0, `atlas: ${collector} emitted ${key} with no kind`);
      invariant(typeof name === "string", `atlas: ${collector} emitted ${key} with no name`);
      const have = g.assets[key];
      if (touched.has(key) && have) return have;
      if (!have) {
        g.assets[key] = { kind, name, status: "active", first: now, attrs: safe(rawAttrs, key), obs: {} };
        touched.set(key, kind);
        return g.assets[key]!;
      }
      // An existing asset keeps its kind; the first sighting in a run names it (an edge end names it by its key's tail).
      // A sighting revives a stale or expired asset, and the revival is a transition like any other (the SQLite
      // store set the status before its status pass looked, so it never logged one; the record's fold does).
      if (have.status !== "active") noteTransition(g, { key, event: `${have.status}->active`, at: now, detail: name });
      have.name = name;
      have.status = "active";
      touched.set(key, have.kind);
      return have;
    };

    // A collector may emit one asset more than once in a run (a richer pass, then a generic one). Its
    // observation is the per-key merge of those emissions, later ones winning.
    const own = new Map<string, Record<string, unknown>>();
    for (const a of result.assets) {
      const asset = ensure(a.kind, a.key, a.name, a.attrs ?? {});
      const merged = { ...(own.get(a.key) ?? {}), ...(a.attrs ?? {}) };
      own.set(a.key, merged);
      const o = asset.obs[collector];
      asset.obs[collector] = { first: o?.first ?? now, seen: now, run: runId, fresh: true, claimed: true, attrs: safe(merged, `${a.key} by ${collector}`) };
    }
    // An edge end is a sighting, not an attrs claim: it refreshes the observation and leaves its attrs alone.
    const sight = (asset: AssetFacts): void => {
      const o = asset.obs[collector];
      if (o) { o.seen = now; o.run = runId; o.fresh = true; return; }
      asset.obs[collector] = { first: now, seen: now, run: runId, fresh: true, claimed: false, attrs: {} };
    };
    for (const e of result.edges) {
      invariant(typeof e.kind === "string" && e.kind.length > 0, `atlas: ${collector} emitted an edge with no kind`);
      sight(ensure(e.srcKind ?? "unknown", e.srcKey, e.srcKey.split(":").pop() ?? e.srcKey, {}));
      sight(ensure(e.dstKind ?? "unknown", e.dstKey, e.dstKey.split(":").pop() ?? e.dstKey, {}));
      const id = edgeId(e.kind, e.srcKey, e.dstKey);
      const attrs = safe(e.attrs ?? {}, `edge ${id}`);
      const edge = g.edges[id];
      if (!edge) g.edges[id] = { kind: e.kind, src: e.srcKey, dst: e.dstKey, status: "active", first: now, attrs, obs: {} };
      else { edge.status = "active"; edge.attrs = attrs; }
      const eo = g.edges[id]!.obs[collector];
      g.edges[id]!.obs[collector] = { first: eo?.first ?? now, seen: now, run: runId, fresh: true };
    }

    // SWEEP GATE — the only path that can un-fresh observations. The assets it un-freshes get their
    // attrs recomputed below, so a withdrawn claim leaves the asset in this run.
    let swept = false;
    if (result.complete && scope === "full") {
      for (const [key, a] of Object.entries(g.assets)) {
        const o = a.obs[collector];
        if (!o || o.run === runId || !o.fresh) continue;
        o.fresh = false;
        if (!touched.has(key)) touched.set(key, a.kind);
      }
      for (const e of Object.values(g.edges)) {
        const o = e.obs[collector];
        if (o && o.run !== runId) o.fresh = false;
      }
      swept = true;
    }

    // Canonical attrs: per-key fold of the observations, the latest fresh one last and the kind's
    // authority after it, so a targeted run by one collector cannot wipe facts another collector owns.
    // Only FRESH observations count while any exists: a stale one is a claim its collector has withdrawn.
    // With no fresh observation the asset is itself going stale, and its last known attrs (the stale fold) stand.
    for (const [key, kind] of touched) {
      const a = g.assets[key]!;
      const obs = Object.entries(a.obs)
        .map(([c, o]) => ({ collector: c, fresh: o.fresh, seen: o.seen, claimed: o.claimed === true, attrs: o.attrs ?? {} }))
        .sort((x, y) => Number(x.fresh) - Number(y.fresh) || cmp(x.seen, y.seen) || cmp(x.collector, y.collector));
      // No collector has ever claimed attrs (only edge-end sightings, or observations written before claims
      // were marked): keep the asset's attrs as they are. An emitted asset with empty attrs IS a claim.
      if (!obs.some((o) => o.claimed || Object.keys(o.attrs).length > 0)) continue;
      const counted = obs.some((o) => o.fresh) ? obs.filter((o) => o.fresh) : obs;
      const auth = ATTR_AUTHORITY[kind];
      const folded: Attrs = {};
      for (const o of [...counted.filter((o) => o.collector !== auth), ...counted.filter((o) => o.collector === auth)]) {
        Object.assign(folded, o.attrs);
      }
      a.attrs = clone(folded);
    }

    this.deriveStatuses(now);
    const t = g.collectors[collector] ?? { runs: 0, successes: 0, last_run: null, last_full_success: null };
    g.collectors[collector] = {
      runs: t.runs + 1,
      successes: t.successes + (result.complete ? 1 : 0),
      last_run: t.last_run !== null && t.last_run > now ? t.last_run : now,
      last_full_success: result.complete && scope === "full" && !(t.last_full_success !== null && t.last_full_success > now) ? now : t.last_full_success,
    };
    if (runId > (g.lastRun ?? 0)) g.lastRun = runId;
    reindexGraph(g);
    return { runId, swept, withheld };
  }

  /** Canonical lifecycle derives from ALL observations: active if ANY fresh; stale/expired by age. */
  private deriveStatuses(now: string): void {
    const t = Date.parse(now);
    const staleCutoff = new Date(t - STALE_AFTER_DAYS * 864e5).toISOString();
    const expireCutoff = new Date(t - EXPIRE_AFTER_DAYS * 864e5).toISOString();
    for (const [key, a] of Object.entries(this.graph.assets)) {
      const last = lastSeen(a.obs, a.first);
      const next = Object.values(a.obs).some((o) => o.fresh) ? "active"
        : last < expireCutoff ? "expired"
          : last < staleCutoff ? "stale"
            : a.status;
      if (next === a.status) continue;
      noteTransition(this.graph, { key, event: `${a.status}->${next}`, at: now, detail: a.name });
      a.status = next;
    }
    for (const e of Object.values(this.graph.edges)) {
      e.status = Object.values(e.obs).some((o) => o.fresh) ? "active" : "stale";
    }
  }

  // ── Reading ─────────────────────────────────────────────────────────

  private edges(): { out: Map<string, EdgeFacts[]>; in: Map<string, EdgeFacts[]> } {
    if (this.adj) return this.adj;
    const out = new Map<string, EdgeFacts[]>();
    const inn = new Map<string, EdgeFacts[]>();
    for (const e of Object.values(this.graph.edges)) {
      (out.get(e.src) ?? out.set(e.src, []).get(e.src)!).push(e);
      (inn.get(e.dst) ?? inn.set(e.dst, []).get(e.dst)!).push(e);
    }
    this.adj = { out, in: inn };
    return this.adj;
  }

  private ref(key: string): AssetRef {
    const a = this.graph.assets[key]!;
    return { kind: a.kind, canonical_key: key, display_name: a.name, status: a.status };
  }

  private refAttrs(key: string): AssetRefAttrs {
    return { ...this.ref(key), attrs: JSON.stringify(this.graph.assets[key]!.attrs) };
  }

  /** Keys reachable from `key` over active edges of `kinds`, `dir` out (src→dst) or in (dst→src); `key` itself excluded. */
  private closure(key: string, kinds: readonly string[], dir: "out" | "in"): string[] {
    if (!this.graph.assets[key]) return [];
    const want = new Set(kinds);
    const adj = dir === "out" ? this.edges().out : this.edges().in;
    const seen = new Set<string>([key]);
    const queue = [key];
    while (queue.length) {
      const k = queue.shift()!;
      for (const e of adj.get(k) ?? []) {
        if (e.status !== "active" || !want.has(e.kind)) continue;
        const next = dir === "out" ? e.dst : e.src;
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    seen.delete(key);
    return [...seen].filter((k) => this.graph.assets[k]).sort(cmp);
  }

  /** Every asset key, in key order. */
  keys(): string[] {
    return Object.keys(this.graph.assets).sort(cmp);
  }

  assetByKey(key: string): AssetRow | null {
    const a = this.graph.assets[key];
    if (!a) return null;
    return { id: mintAssetId(key), ...this.refAttrs(key), first_observed_at: a.first, last_observed_at: lastSeen(a.obs, a.first) };
  }

  /** Everything reachable from `key` via outbound OWNS edges (what deleting it orphans/destroys). */
  owns(key: string): AssetRef[] {
    return this.closure(key, ["OWNS"], "out").map((k) => this.ref(k));
  }

  /** Inbound blast radius: what operationally relies on `key`, directly or transitively. */
  blast(key: string): AssetRef[] {
    return this.closure(key, OPERATIONAL_EDGE_KINDS, "in").map((k) => this.ref(k));
  }

  /**
   * Credential exposure: which credentials `key` holds, directly or through what it owns.
   * The incident-response direction — "this asset is compromised, what did it leak?" — as
   * opposed to blast(), which answers "what breaks if I rotate this?". Traversal follows
   * OWNS (a compromised host owns its services) and HOLDS (the thing that stores a secret).
   */
  exposed(key: string): AssetRefAttrs[] {
    return this.closure(key, ["OWNS", "HOLDS"], "out")
      .filter((k) => this.graph.assets[k]!.kind === "credential")
      .map((k) => this.refAttrs(k));
  }

  /**
   * Every credential the graph knows, whatever its status, with the assets actively holding it: the
   * rotation surface for each name, including deployed-only secrets the env file never had. One row per
   * name, holders sorted; a name on two credential assets lists the holders of both.
   */
  credentialHolders(): Array<{ name: string; holders: string[] }> {
    const inn = this.edges().in;
    const byName = new Map<string, Set<string>>();
    for (const key of this.keys()) {
      const a = this.graph.assets[key]!;
      if (a.kind !== "credential") continue;
      const set = byName.get(a.name) ?? byName.set(a.name, new Set()).get(a.name)!;
      for (const e of inn.get(key) ?? []) if (e.kind === "HOLDS" && e.status === "active" && this.graph.assets[e.src]) set.add(e.src);
    }
    return [...byName.entries()].sort((x, y) => cmp(x[0], y[0])).map(([name, s]) => ({ name, holders: [...s].sort(cmp) }));
  }

  stale(): Array<AssetRef & { last_observed_at: string }> {
    return Object.entries(this.graph.assets)
      .filter(([, a]) => a.status !== "active")
      .map(([k, a]) => ({ ...this.ref(k), last_observed_at: lastSeen(a.obs, a.first) }))
      .sort((x, y) => cmp(x.last_observed_at, y.last_observed_at) || cmp(x.canonical_key, y.canonical_key));
  }

  /** Domains something actively SERVES but no security-plane target MONITORS (Bunker registration gap). */
  unregistered(): Array<{ kind: string; canonical_key: string; display_name: string; served_by: string | null }> {
    const inn = this.edges().in;
    const out: Array<{ kind: string; canonical_key: string; display_name: string; served_by: string | null }> = [];
    for (const key of this.keys()) {
      const a = this.graph.assets[key]!;
      // The SQL's NOT LIKE '%.workers.dev' was case-insensitive.
      if (a.kind !== "domain" || a.status !== "active" || key.toLowerCase().endsWith(".workers.dev")) continue;
      const incoming = inn.get(key) ?? [];
      // One server named, as the SQL's LIMIT 1 did; the lowest key, so the answer never depends on write order.
      const servers = incoming.filter((e) => e.kind === "SERVES" && e.status === "active").map((e) => e.src).filter((k) => this.graph.assets[k]).sort(cmp);
      if (servers.length === 0) continue;
      const monitored = incoming.some((e) => e.kind === "MONITORS" && e.status === "active" && this.graph.assets[e.src]?.kind === "target");
      if (monitored) continue;
      out.push({ kind: a.kind, canonical_key: key, display_name: a.name, served_by: this.graph.assets[servers[0]!]!.name });
    }
    return out;
  }

  /** The active GUARDED_BY controls of `key`, as [control key, control attrs]. */
  private controls(key: string): Array<[string, Attrs]> {
    return (this.edges().out.get(key) ?? [])
      .filter((e) => e.kind === "GUARDED_BY" && e.status === "active" && this.graph.assets[e.dst])
      .map((e): [string, Attrs] => [e.dst, this.graph.assets[e.dst]!.attrs])
      .sort((x, y) => cmp(x[0], y[0]));
  }

  /**
   * Injection census: every ingestion surface with the controls standing between
   * it and agent context.
   *
   * Ranking is by RESIDUAL exposure, not by reach. Reach is uniform — every
   * surface flows into one context that holds every capability — so sorting by
   * what a surface can touch would put all of them at the top and tell you
   * nothing. What actually varies is trust class, whether the content persists
   * past the session, and whether anything BLOCKS as opposed to merely advising.
   */
  injectionSurfaces(): Array<Record<string, unknown>> {
    const trustRank = (t: unknown) => (t === "untrusted" ? 0 : t === "semi" ? 1 : 2);
    const rows = this.keys()
      .filter((k) => { const a = this.graph.assets[k]!; return a.kind === "ingest" && a.status === "active"; })
      .map((k) => {
        const a = this.graph.assets[k]!;
        const ctl = this.controls(k);
        // json_extract(mode) != 'blocking' is NULL, so never counted, for a control with no mode.
        const mode = (c: Attrs) => jx(c, "mode");
        return {
          canonical_key: k, display_name: a.name, status: a.status,
          trust: jx(a.attrs, "trust"), channel: jx(a.attrs, "channel"), persists: jx(a.attrs, "persists"),
          authenticated: jx(a.attrs, "authenticated"), notes: jx(a.attrs, "notes"),
          blocking: ctl.filter(([, c]) => mode(c) === "blocking").length,
          advisory: ctl.filter(([, c]) => mode(c) !== null && mode(c) !== "blocking").length,
          fail_open: ctl.filter(([, c]) => jx(c, "fail_open") === 1).length,
          controls: ctl.length ? ctl.map(([ck]) => ck).join(", ") : null,
        };
      });
    // SQL order: trust rank, blocking ASC, persists DESC (NULL last), key.
    const desc = (x: string | number | null, y: string | number | null) =>
      x === y ? 0 : x === null ? 1 : y === null ? -1 : x > y ? -1 : 1;
    return rows.sort((x, y) => trustRank(x.trust) - trustRank(y.trust) || x.blocking - y.blocking
      || desc(x.persists, y.persists) || cmp(x.canonical_key, y.canonical_key));
  }

  /** Capabilities agent context grants, with the controls gating each one. */
  injectionCapabilities(): Array<Record<string, unknown>> {
    const rows = this.keys()
      .filter((k) => { const a = this.graph.assets[k]!; return a.kind === "capability" && a.status === "active"; })
      .map((k) => {
        const a = this.graph.assets[k]!;
        const ctl = this.controls(k);
        // A fail-open human gate is a prompt rule nothing in code enforces, so it is not a gate.
        const gated = ctl.filter(([, c]) => jx(c, "mode") === "blocking"
          || (jx(c, "mode") === "human-gate" && (jx(c, "fail_open") ?? 0) === 0)).length;
        return {
          canonical_key: k, display_name: a.name,
          blast: jx(a.attrs, "blast"), reversible: jx(a.attrs, "reversible"),
          gated, controls: ctl.length ? ctl.map(([ck]) => ck).join(", ") : null,
        };
      });
    // SQL order: gated ASC, reversible ASC (NULL first), key.
    const asc = (x: string | number | null, y: string | number | null) =>
      x === y ? 0 : x === null ? -1 : y === null ? 1 : x < y ? -1 : 1;
    return rows.sort((x, y) => x.gated - y.gated || asc(x.reversible, y.reversible) || cmp(x.canonical_key, y.canonical_key));
  }

  /**
   * What an injection at `key` could ultimately drive: outbound closure over
   * FLOWS_INTO then GRANTS. The answer for any surface wired into agent context
   * is "everything the deputy can do" — which is the point of running it.
   */
  injectionReach(key: string): Array<{ kind: string; canonical_key: string; display_name: string; attrs: string }> {
    const rank = (k: string) => (k === "capability" ? 0 : k === "credential" ? 1 : 2);
    return this.closure(key, ["FLOWS_INTO", "GRANTS", "OWNS", "HOLDS"], "out")
      .map((k) => { const r = this.refAttrs(k); return { kind: r.kind, canonical_key: r.canonical_key, display_name: r.display_name, attrs: r.attrs }; })
      .sort((x, y) => rank(x.kind) - rank(y.kind) || cmp(x.canonical_key, y.canonical_key));
  }

  /** The latest time any collector finished a complete full run, in ms (0 when none has). */
  lastFullSyncAt(): number {
    let best = "";
    for (const t of Object.values(this.graph.collectors)) if (t.last_full_success && t.last_full_success > best) best = t.last_full_success;
    return best ? Date.parse(best) : 0;
  }

  status(): StoreStatus {
    const collectors = Object.keys(this.graph.collectors).sort(cmp).map((c) => {
      const t = this.graph.collectors[c]!;
      return { collector: c, last_run: t.last_run, successes: t.successes, runs: t.runs };
    });
    const groups = new Map<string, { kind: string; status: string; n: number }>();
    for (const a of Object.values(this.graph.assets)) {
      const k = `${a.kind}\u0000${a.status}`;
      const g = groups.get(k) ?? groups.set(k, { kind: a.kind, status: a.status, n: 0 }).get(k)!;
      g.n++;
    }
    const assets = [...groups.values()].sort((x, y) => cmp(x.kind, y.kind) || cmp(x.status, y.status));
    const edges = Object.values(this.graph.edges).filter((e) => e.status === "active").length;
    return { collectors, assets, totals: { assets: Object.keys(this.graph.assets).length, edges } };
  }

  /** Deterministic structural metrics — the factual half of the Insights tab (no inference). */
  insights(): Record<string, unknown> {
    const assets = Object.entries(this.graph.assets);
    const active = assets.filter(([, a]) => a.status === "active");
    const activeEdges = Object.values(this.graph.edges).filter((e) => e.status === "active");
    const countBy = <T>(xs: T[], f: (x: T) => string) => {
      const m = new Map<string, number>();
      for (const x of xs) m.set(f(x), (m.get(f(x)) ?? 0) + 1);
      return [...m.entries()].map(([kind, n]) => ({ kind, n })).sort((a, b) => b.n - a.n || cmp(a.kind, b.kind));
    };
    const out = this.edges().out;
    const inn = this.edges().in;
    const isWorker = ([, a]: [string, AssetFacts]) => a.kind === "worker";
    const workers = active.filter(isWorker);
    const servesOrRoutes = (k: string) => (out.get(k) ?? []).some((e) => (e.kind === "SERVES" || e.kind === "ROUTE") && e.status === "active");
    const injection = (() => {
      const s = this.injectionSurfaces();
      const untrusted = s.filter((r) => r.trust === "untrusted");
      return {
        surfaces: s.length,
        untrusted: untrusted.length,
        persistent: s.filter((r) => r.persists === 1 || r.persists === true).length,
        ungoverned: untrusted.filter((r) => Number(r.blocking) + Number(r.advisory) === 0).length,
        advisory_only: untrusted.filter((r) => Number(r.blocking) === 0 && Number(r.advisory) > 0).length,
        // The compounding class: attacker text that survives the session and
        // re-enters context later, with nothing blocking it on the way in.
        persistent_ungoverned: untrusted.filter(
          (r) => (r.persists === 1 || r.persists === true) && Number(r.blocking) === 0,
        ).map((r) => r.canonical_key),
        capabilities: active.filter(([, a]) => a.kind === "capability").length,
        irreversible_capabilities: this.injectionCapabilities().filter((c) => c.reversible === 0 || c.reversible === false).length,
      };
    })();
    return {
      census: countBy(active, ([, a]) => a.kind),
      edge_census: countBy(activeEdges, (e) => e.kind),
      // Operation: workers with NO invocation path at all — not served (custom domain
      // or workers.dev), not routed, not called by another worker, no cron, no queue.
      // This is the real "dead deploy" signal; a missing custom-domain alone is NOT.
      unwired_workers: workers.filter(([k, a]) =>
        jx(a.attrs, "workers_dev") !== 1 && jx(a.attrs, "cron") !== 1 && jx(a.attrs, "queue_consumer") !== 1
        && !servesOrRoutes(k)
        && !(inn.get(k) ?? []).some((e) => e.kind === "CALLS" && e.status === "active")).length,
      // How workers are actually wired — the honest breakdown.
      worker_wiring: {
        total: workers.length,
        served: new Set(activeEdges.filter((e) => (e.kind === "SERVES" || e.kind === "ROUTE") && this.graph.assets[e.src]?.kind === "worker").map((e) => e.src)).size,
        workers_dev: workers.filter(([, a]) => jx(a.attrs, "workers_dev") === 1).length,
        cron: workers.filter(([, a]) => jx(a.attrs, "cron") === 1).length,
        service_binding_target: new Set(activeEdges.filter((e) => e.kind === "CALLS").map((e) => e.dst)).size,
      },
      // Operation: live projects with no repo edge (of any status) — provenance gap.
      projects_no_repo: active.filter(([k, a]) => a.kind === "project" && !(out.get(k) ?? []).some((e) => e.kind === "DEPLOYED_FROM")).length,
      // Interconnection: zones ranked by what they own — the blast-radius map.
      blast_zones: (() => {
        const m = new Map<string, number>();
        for (const e of activeEdges) if (e.kind === "OWNS" && this.graph.assets[e.src]?.kind === "domain") m.set(e.src, (m.get(e.src) ?? 0) + 1);
        return [...m.entries()].sort((x, y) => y[1] - x[1] || cmp(x[0], y[0])).slice(0, 8)
          .map(([k, owns]) => ({ zone: this.graph.assets[k]!.name, owns }));
      })(),
      // Data-store sprawl.
      data_stores: countBy(active.filter(([, a]) => ["d1_database", "r2_bucket", "kv_namespace"].includes(a.kind)), ([, a]) => a.kind)
        .sort((x, y) => cmp(x.kind, y.kind)),
      // Security: domains served but with no curated auth-boundary target (see unregistered() semantics).
      auth_curation_gaps: this.unregistered().length,
      // Security: multi-tenant/auth-bearing targets present, for context on what SHOULD be curated.
      curated_targets: active.filter(([, a]) => a.kind === "target").length,
      // Security: trust boundaries. `ungoverned` is the headline — an untrusted
      // surface with no control of any kind between it and agent context.
      // `advisory_only` is the second tier: something is watching, nothing stops it.
      injection,
      // Unseen for two days or more and still worth a look. Expired assets (fourteen days) are kept as history, nothing
      // purges them, so they are counted on their own: folded into one number it only ever grows and reads as work to do.
      stale: assets.filter(([, a]) => a.status === "stale").length,
      expired: assets.filter(([, a]) => a.status === "expired").length,
      totals: this.status().totals,
    };
  }

  /** Redacted snapshot for Pulse — credential-class assets are summarized, attrs stripped. */
  exportSnapshot(): Record<string, unknown> {
    const ids = new Map<number, string>();
    const idOf = (key: string): number => {
      const id = mintAssetId(key);
      const other = ids.get(id);
      invariant(other === undefined || other === key, `atlas: assets ${other} and ${key} mint the same snapshot id ${id}`);
      ids.set(id, key);
      return id;
    };
    const assets = this.keys().map((k) => {
      const a = this.graph.assets[k]!;
      return {
        id: idOf(k), kind: a.kind, canonical_key: k, display_name: a.name, status: a.status,
        first_observed_at: a.first, last_observed_at: lastSeen(a.obs, a.first),
        attrs: a.kind === "credential" ? "{}" : JSON.stringify(a.attrs),
      };
    });
    // USES edges keep their attrs for the Pulse Models tab: status, lanes, source, model ids, and the
    // where-used labels in `files` (repo-relative paths, or the Raycast leg's synced command titles).
    // No credential value reaches them; they are as private as the asset display names beside them.
    const edges = Object.keys(this.graph.edges).sort(cmp).map((id) => {
      const e = this.graph.edges[id]!;
      return { kind: e.kind, src: idOf(e.src), dst: idOf(e.dst), status: e.status, attrs: e.kind === "USES" ? JSON.stringify(e.attrs) : null };
    });
    const observations = this.keys().flatMap((k) => Object.entries(this.graph.assets[k]!.obs).sort((x, y) => cmp(x[0], y[0]))
      .map(([collector, o]: [string, ObsFacts]) => ({ asset_id: idOf(k), collector, fresh: o.fresh ? 1 : 0, last_seen: o.seen })));
    const lifecycle = [...(this.graph.lifecycle ?? [])].reverse().slice(0, 50)
      .map((ev) => ({ asset_id: idOf(ev.key), event: ev.event, at: ev.at, detail: ev.detail }));
    const unregistered = this.unregistered();
    return { assets, edges, observations, lifecycle, unregistered, status: this.status(), generated_at: new Date().toISOString() };
  }
}
