/**
 * Cloudflare collector — workers, zones, DNS records, worker custom domains, KV/R2/D1.
 * Reads CLOUDFLARE_API_TOKEN from ~/.claude/.env (Authorization header only, never URLs).
 * complete=true only when every page of every listing succeeded.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SNAPSHOT_PATH, type AssetObs, type CollectResult, type Collector, type EdgeObs } from "../Store";
import { getClaudeDir } from "../../../TOOLS/Paths";

const API = "https://api.cloudflare.com/client/v4";

/** Token, or null when there is no .env / no token in it (absent source). */
export function token(): string | null {
  const envPath = join(getClaudeDir(), ".env");
  if (!existsSync(envPath)) return null;
  const env = readFileSync(envPath, "utf8");
  const m = env.match(/^CLOUDFLARE_API_TOKEN=["']?([^"'\n]+)/m);
  return m ? m[1] : null;
}

/** Cloudflare's answer, with any status, to a token that lacks a permission (it sends this one as a 503). Final, not an outage. */
const CF_MISSING_PERMISSION = 10001;

/** A failed CF listing call. Carries the status, the page and the API error codes so a caller can tell "R2 not enabled" from an outage. */
export class CfError extends Error {
  constructor(public path: string, public status: number, public page: number, public codes: number[]) {
    super(`CF ${path} -> ${status}${codes.includes(CF_MISSING_PERMISSION) ? " (the token lacks this permission; Cloudflare sends 503 for it)" : ""}`);
  }
}

/**
 * How many times a CF API call is tried and how long it waits between tries. Exported so a test can record the waits
 * instead of sleeping them.
 */
export const CF_RETRY: { tries: number; baseMs: number; maxWaitMs: number; sleep: (ms: number) => Promise<void> } = {
  tries: 3,
  baseMs: 1000,
  maxWaitMs: 30_000,
  sleep: (ms) => Bun.sleep(ms),
};

/** True when a non-OK answer carries CF error code 10001, read from the JSON error list (never a substring of the body). */
async function missingPermission(res: Response): Promise<boolean> {
  const body = (await res.clone().json().catch(() => null)) as { errors?: Array<{ code?: unknown }> } | null;
  return (body?.errors ?? []).some((e) => e?.code === CF_MISSING_PERMISSION);
}

/**
 * fetch, tried up to CF_RETRY.tries times on a 429, a 5xx or a network error. The waits are baseMs, then three times
 * that, and so on; a Retry-After header wins, capped at maxWaitMs. A 4xx is final, and so is a 5xx carrying code 10001
 * (a missing permission). Cloudflare answers routine 503/504s on per-zone routes and DNS lookups; without a retry each
 * one turned a whole Atlas run PARTIAL. What still fails after the last try is returned (or thrown) as before, so the
 * callers' partial-run handling is unchanged. Ported from public PR #3159 (item 2), @photomohsen.
 */
export async function fetchRetry(
  url: string,
  init: RequestInit,
  o: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  const doFetch = o.fetchImpl ?? fetch;
  const sleep = o.sleep ?? CF_RETRY.sleep;
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null;
    try {
      res = await doFetch(url, init);
    } catch (error) {
      if (attempt >= CF_RETRY.tries) throw error;
    }
    if (res) {
      if (res.ok || attempt >= CF_RETRY.tries) return res;
      if (res.status !== 429 && res.status < 500) return res;
      if (await missingPermission(res)) return res;
    }
    const after = Number(res?.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, CF_RETRY.maxWaitMs) : CF_RETRY.baseMs * 3 ** (attempt - 1));
  }
}

export async function cf(path: string, tok: string, extra?: Record<string, string>): Promise<unknown[]> {
  const out: unknown[] = [];
  let page = 1;
  for (;;) {
    const sep = path.includes("?") ? "&" : "?";
    const res = await fetchRetry(`${API}${path}${sep}per_page=50&page=${page}`, {
      headers: { Authorization: `Bearer ${tok}`, ...extra },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => null)) as { errors?: Array<{ code?: number }> } | null;
      throw new CfError(path, res.status, page, (err?.errors ?? []).flatMap((e) => (typeof e.code === "number" ? [e.code] : [])));
    }
    const body = (await res.json()) as {
      success: boolean;
      result: unknown[];
      result_info?: { page: number; total_pages?: number };
    };
    if (!body.success) throw new Error(`CF ${path} success=false`);
    // Some endpoints (e.g. r2/buckets) wrap the list in an object instead of an array.
    if (Array.isArray(body.result)) out.push(...body.result);
    else if (body.result) return [body.result];
    const info = body.result_info;
    if (!info?.total_pages || info.page >= info.total_pages) return out;
    page++;
  }
}

/** Single-object GET (settings, subdomain, schedules). Returns null on any non-OK. */
export async function cfOne(path: string, tok: string): Promise<any | null> {
  const res = await fetchRetry(`${API}${path}`, { headers: { Authorization: `Bearer ${tok}` } });
  if (!res.ok) return null;
  const body = (await res.json()) as { success: boolean; result: unknown };
  return body.success ? body.result : null;
}

/**
 * Degrading wrapper around cf() for listing calls that can legitimately hit a
 * token-scope gap (a narrowly-scoped CLOUDFLARE_API_TOKEN throws on
 * workers/routes 403, then storage/kv/namespaces 401, discarding everything
 * already gathered each time). One missing permission on one resource type must
 * degrade that signal only, never the whole collector — matches Atlas's own
 * doctrine ("a partial page, an API error → PARTIAL run, no sweep, prior state
 * intact"), which the bare cf() calls didn't actually implement for this failure
 * class. Sets `partial` via the caller-owned flag so the run reports incomplete
 * (never sweeps) instead of claiming success over data it couldn't fully see.
 *
 * ported from public PR #1744, @schmetti-dev
 */
async function cfSoft(path: string, tok: string, label: string, onFail: () => void, extra?: Record<string, string>): Promise<unknown[]> {
  try {
    return await cf(path, tok, extra);
  } catch (err) {
    onFail();
    console.error(`[cloudflare] ${label} failed: ${(err as Error).message}`);
    return [];
  }
}

/**
 * How many r2_bucket assets Atlas holds fresh from this collector: the rows a complete sweep would retire.
 * Read from the snapshot Atlas exports after every sync (Atlas keeps no database, ISA F7), which is the
 * graph as the last run left it. No snapshot yet is an empty graph. Overridable so tests need no live
 * snapshot. A read that fails throws, and the caller then holds the sweep.
 */
export const r2Held = {
  count(): number {
    if (!existsSync(SNAPSHOT_PATH)) return 0;
    const snap = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as {
      assets?: Array<{ id: number; kind: string }>;
      observations?: Array<{ asset_id: number; collector: string; fresh: number }>;
    };
    if (!Array.isArray(snap.assets) || !Array.isArray(snap.observations)) throw new Error(`atlas snapshot ${SNAPSHOT_PATH} has no assets or observations`);
    const buckets = new Set(snap.assets.filter((a) => a.kind === "r2_bucket").map((a) => a.id));
    return snap.observations.filter((o) => buckets.has(o.asset_id) && o.collector === "cloudflare" && o.fresh === 1).length;
  },
};

/**
 * CF 10042 on page 1 of the R2 listing means R2 is not enabled on the account, so it owns no buckets: an empty,
 * complete answer. It counts as empty only while Atlas holds no r2_bucket assets, because R2 can lapse later and
 * an empty list would then retire real buckets. With rows held, or when the held count cannot be read, the run
 * stays PARTIAL and the sweep is held.
 * public issue #2381, @mj-deving
 */
function r2NotEnabledIsEmpty(err: unknown): boolean {
  if (!(err instanceof CfError) || err.page !== 1 || !err.codes.includes(10042)) return false;
  try {
    return r2Held.count() === 0;
  } catch {
    return false;
  }
}

/** Bounded-concurrency map — keeps the per-worker fan-out from hammering the API. */
export async function mapPool<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

/** A worker binding as returned by the script settings endpoint. Values are never present. */
interface Binding {
  type: string;
  name?: string;
  service?: string;
  id?: string;
  namespace_id?: string;
  bucket_name?: string;
  jurisdiction?: string;
  database_id?: string;
  index_name?: string;
}

/**
 * The ONE key for an R2 bucket, used by both the bucket listing and worker bindings.
 * The default jurisdiction keeps the bare key every existing row and edge already uses;
 * only a non-default jurisdiction is suffixed. Suffixing "default" would duplicate existing bucket records
 * and make them look like newly observed stores.
 */
export function r2Key(name: string, jurisdiction?: string): string {
  return jurisdiction && jurisdiction !== "default" ? `cloudflare:r2:${name}:${jurisdiction}` : `cloudflare:r2:${name}`;
}

/** Resolve a data-store binding to the Atlas asset it points at, or null if it isn't one. */
function datastoreTarget(b: Binding, d1ByUuid: Map<string, string>): { key: string; kind: string } | null {
  if (b.type === "kv_namespace" && b.namespace_id) return { key: `cloudflare:kv:${b.namespace_id}`, kind: "kv_namespace" };
  if (b.type === "r2_bucket" && b.bucket_name) return { key: r2Key(b.bucket_name, b.jurisdiction), kind: "r2_bucket" };
  if (b.type === "vectorize" && b.index_name) return { key: `cloudflare:vectorize:${b.index_name}`, kind: "vectorize_index" };
  if (b.type === "d1" || b.type === "d1_database") {
    // Bindings carry the uuid; the asset is keyed by name. An unmapped uuid means the
    // database listing didn't include it — skip rather than invent a key.
    const uuid = b.id ?? b.database_id;
    const name = uuid ? d1ByUuid.get(uuid) : undefined;
    if (name) return { key: `cloudflare:d1:${name}`, kind: "d1_database" };
  }
  return null;
}

export const cloudflare: Collector = {
  name: "cloudflare",
  async collect(): Promise<CollectResult> {
  // Absent source ⇒ degrade, never throw (ratchet gate 3). `atlas sync` runs
  // every collector and turns the failure count into its exit code, so throwing
  // because this machine simply lacks the source makes sync exit non-zero forever
  // on most public installs. A source that EXISTS but is malformed still throws.
    const tok = token();
    if (tok === null) return { complete: false, assets: [], edges: [] };
    const assets: AssetObs[] = [];
    const edges: EdgeObs[] = [];
    // Set when a per-zone/per-resource call fails on a token-scope gap rather than
    // a wholesale outage — everything gathered so far (and after) is still real
    // and worth writing, but the run can't claim enumeration-complete, so it must
    // never sweep (Store.applyRun's gate). A throw here would discard the WHOLE
    // collector's output (zones/DNS/workers/KV/R2/D1) over one missing permission
    // on one zone: a token lacking "Workers Routes:Read" turns a single zone's
    // routes lookup into a total loss instead of a partial one.
    let partial = false;

    const accounts = (await cf("/accounts", tok)) as Array<{ id: string; name: string }>;
    const acct = accounts[0];
    if (!acct) throw new Error("no CF account visible to token");

    // Account workers.dev subdomain — the host suffix for every workers.dev-enabled script.
    const sub = (await cfOne(`/accounts/${acct.id}/workers/subdomain`, tok)) as { subdomain?: string } | null;
    const wdevSuffix = sub?.subdomain ? `${sub.subdomain}.workers.dev` : null;

    const zones = (await cf("/zones", tok)) as Array<{ id: string; name: string; status: string }>;
    for (const z of zones) {
      assets.push({ kind: "domain", key: `domain:${z.name}`, name: z.name, attrs: { is_zone: true, zone_status: z.status } });
      // Zone worker ROUTES (pattern-based, not custom domains) — a real serving path.
      // Token-scope gaps are per-zone (a token can be scoped to some zones' Workers
      // Routes permission and not others), so one zone's 403 degrades only this
      // signal for that zone, never the rest of the collector.
      const routes = (await cfSoft(`/zones/${z.id}/workers/routes`, tok, `routes lookup for zone ${z.name}`, () => { partial = true; })) as Array<{ pattern: string; script?: string }>;
      for (const rt of routes) {
        if (!rt.script) continue;
        const host = rt.pattern.replace(/^https?:\/\//, "").split("/")[0].replace(/^\*\./, "");
        if (host) edges.push({ kind: "ROUTE", srcKey: `cloudflare:worker:${rt.script}`, dstKey: `domain:${host}`, srcKind: "worker", dstKind: "domain" });
      }
      const records = (await cfSoft(`/zones/${z.id}/dns_records`, tok, `DNS records for zone ${z.name}`, () => { partial = true; })) as Array<{ type: string; name: string; content: string; proxied?: boolean }>;
      for (const r of records) {
        const key = `dns:${z.name}/${r.type}/${r.name}`;
        assets.push({ kind: "dns_record", key, name: `${r.type} ${r.name}`, attrs: { content: r.content, proxied: r.proxied ?? false } });
        edges.push({ kind: "OWNS", srcKey: `domain:${z.name}`, dstKey: key, srcKind: "domain", dstKind: "dns_record" });
        if (r.name !== z.name && r.name.endsWith(`.${z.name}`)) {
          assets.push({ kind: "domain", key: `domain:${r.name}`, name: r.name, attrs: { is_zone: false } });
          edges.push({ kind: "OWNS", srcKey: `domain:${z.name}`, dstKey: `domain:${r.name}`, srcKind: "domain", dstKind: "domain" });
        }
      }
    }

    const kv = (await cfSoft(`/accounts/${acct.id}/storage/kv/namespaces`, tok, "KV namespaces", () => { partial = true; })) as Array<{ id: string; title: string }>;
    for (const ns of kv) assets.push({ kind: "kv_namespace", key: `cloudflare:kv:${ns.id}`, name: ns.title });

    // R2 buckets are jurisdiction-specific; query both "default" and "eu" jurisdictions.
    // fnv (FedRAMP) is not probed as it returns 403 for ordinary accounts.
    // public PR #2096, @timrutzen
    const jurisdictions = ["default", "eu"];
    for (const jurisdiction of jurisdictions) {
      let r2: Array<{ name?: string; buckets?: Array<{ name: string }> }> = [];
      try {
        r2 = (await cf(`/accounts/${acct.id}/r2/buckets`, tok, { "cf-r2-jurisdiction": jurisdiction })) as typeof r2;
      } catch (err) {
        if (!r2NotEnabledIsEmpty(err)) {
          partial = true;
          console.error(`[cloudflare] R2 buckets (${jurisdiction}) failed: ${(err as Error).message}`);
        }
      }
      // Endpoint wraps the list: result = { buckets: [...] } → cf() returns [wrapper].
      const buckets = r2.flatMap((item) => (item.buckets ? item.buckets : item.name ? [{ name: item.name }] : []));
      for (const b of buckets) {
        assets.push({
          kind: "r2_bucket",
          key: r2Key(b.name, jurisdiction),
          name: b.name,
          attrs: { jurisdiction },
        });
      }
    }

    const d1 = (await cfSoft(`/accounts/${acct.id}/d1/database`, tok, "D1 databases", () => { partial = true; })) as Array<{ uuid: string; name: string }>;
    for (const db of d1) assets.push({ kind: "d1_database", key: `cloudflare:d1:${db.name}`, name: db.name, attrs: { uuid: db.uuid } });

    // Vectorize indexes are a data store like D1 and R2: a corpus of embeddings a worker depends on.
    // Once untracked: a live index had no asset row.
    const vec = (await cfSoft(`/accounts/${acct.id}/vectorize/v2/indexes`, tok, "Vectorize indexes", () => { partial = true; })) as Array<{ name: string; config?: { dimensions?: number; metric?: string } }>;
    for (const v of vec) assets.push({ kind: "vectorize_index", key: `cloudflare:vectorize:${v.name}`, name: v.name, attrs: { dimensions: v.config?.dimensions ?? null, metric: v.config?.metric ?? null } });

    // D1 assets are keyed by NAME but bindings reference the uuid — map it before the
    // worker loop so a binding can be resolved to the asset it actually points at.
    const d1ByUuid = new Map(d1.map((db) => [db.uuid, db.name]));

    const workers = (await cfSoft(`/accounts/${acct.id}/workers/scripts`, tok, "worker scripts", () => { partial = true; })) as Array<{ id: string; modified_on?: string }>;
    // Per-worker wiring: cron schedules, workers.dev enablement, and bindings
    // (service → CALLS edge, queue → consumer flag). Bounded fan-out.
    await mapPool(workers, 8, async (w) => {
      const [sched, settings, subdomain] = await Promise.all([
        cfOne(`/accounts/${acct.id}/workers/scripts/${w.id}/schedules`, tok),
        cfOne(`/accounts/${acct.id}/workers/scripts/${w.id}/settings`, tok),
        cfOne(`/accounts/${acct.id}/workers/scripts/${w.id}/subdomain`, tok),
      ]);
      // GHSA-mqwg-v87w-pggm (@elhoim): cfOne returns null on any non-OK, a 429
      // included. A lost settings read drops this worker's HOLDS/CALLS/SERVES
      // edges; a run that claims complete would then sweep them to stale.
      if (sched === null || settings === null || subdomain === null) {
        partial = true;
        console.error(`[cloudflare] per-worker wiring for ${w.id} incomplete; run marked partial`);
      }
      const cron = Array.isArray(sched?.schedules) && sched.schedules.length > 0;
      const workersDev = subdomain?.enabled === true;
      const bindings = (settings?.bindings ?? []) as Binding[];
      const queueConsumer = bindings.some((b) => b.type === "queue");

      assets.push({
        kind: "worker",
        key: `cloudflare:worker:${w.id}`,
        name: w.id,
        attrs: { modified_on: w.modified_on ?? null, cron, workers_dev: workersDev, queue_consumer: queueConsumer },
      });
      // A worker on workers.dev is reachable there — record it as a served host.
      if (workersDev && wdevSuffix) {
        const host = `${w.id}.${wdevSuffix}`;
        assets.push({ kind: "domain", key: `domain:${host}`, name: host, attrs: { workers_dev: true } });
        edges.push({ kind: "SERVES", srcKey: `cloudflare:worker:${w.id}`, dstKey: `domain:${host}`, srcKind: "worker", dstKind: "domain" });
      }
      // Service bindings: this worker CALLS the bound service worker.
      // secret_text bindings: this worker HOLDS that credential. Cloudflare's own settings
      // response is the AUTHORITY for which secrets a deployed worker carries — source
      // grepping misses everything pushed via `wrangler secret put`, which is most of it.
      // Names only; the API never returns secret values.
      for (const b of bindings) {
        if (b.type === "service" && b.service) {
          edges.push({ kind: "CALLS", srcKey: `cloudflare:worker:${w.id}`, dstKey: `cloudflare:worker:${b.service}`, srcKind: "worker", dstKind: "worker" });
        }
        if (b.type === "secret_text" && b.name) {
          // Emit the credential ASSET too, not just the edge. An edge alone makes the store
          // auto-create an attribute-less stub, so a deployed-only secret lands in the graph
          // with no vendor, no provenance, and no way to tell "we know nothing about this"
          // from "nobody has judged its blast radius yet". Only DERIVED facts go here —
          // priority stays absent until a human classifies it in RegistryOverlay.md, because
          // inventing a severity is worse than admitting the gap. A registry-classified key
          // overwrites this in the secrets collector.
          assets.push({
            kind: "credential",
            key: `credential:${b.name}`,
            name: b.name,
            attrs: { vendor: "Cloudflare", classification: "worker secret (deployed only, not in the env file)" },
          });
          edges.push({ kind: "HOLDS", srcKey: `cloudflare:worker:${w.id}`, dstKey: `credential:${b.name}`, srcKind: "worker", dstKind: "credential" });
        }
        // Data-store bindings: this worker DEPENDS_ON the store it can read and write.
        // Without these, `blast` on a D1/R2/KV returned empty and a data blast radius
        // was invisible — the whole point of asking "what does compromising this reach".
        const store = datastoreTarget(b, d1ByUuid);
        if (store) {
          edges.push({ kind: "DEPENDS_ON", srcKey: `cloudflare:worker:${w.id}`, dstKey: store.key, srcKind: "worker", dstKind: store.kind, attrs: { binding: b.name ?? null } });
        }
      }
    });

    const wDomains = (await cfSoft(`/accounts/${acct.id}/workers/domains`, tok, "worker custom domains", () => { partial = true; })) as Array<{ hostname: string; service: string; zone_name: string }>;
    for (const d of wDomains) {
      assets.push({ kind: "domain", key: `domain:${d.hostname}`, name: d.hostname, attrs: { is_zone: false, worker_custom_domain: true } });
      edges.push({ kind: "SERVES", srcKey: `cloudflare:worker:${d.service}`, dstKey: `domain:${d.hostname}`, srcKind: "worker", dstKind: "domain" });
      if (d.zone_name && d.hostname !== d.zone_name) {
        edges.push({ kind: "OWNS", srcKey: `domain:${d.zone_name}`, dstKey: `domain:${d.hostname}`, srcKind: "domain", dstKind: "domain" });
      }
    }

    return { complete: !partial, assets, edges };
  },
};
