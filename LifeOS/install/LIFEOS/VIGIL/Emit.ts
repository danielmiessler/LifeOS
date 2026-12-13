/**
 * Vigil emitter shim and best-effort forwarder (Replay migration design §3 Lane A, deleted in p3).
 * `emit` keeps its contract (validate, throw on refusal, return the event) and writes through Replay `writeEvent`,
 * which appends to the legacy outbox and, under dual-write, the record. Vigil's own `source: "vigil"` rows go to
 * the legacy outbox only, through `appendNotification`, because writeEvent refuses that source (P1).
 * `envKeys` lives in TOOLS/lib/EnvKeys.ts. The env file is the install's own (getEnvPath, honours CLAUDE_CONFIG_DIR).
 * @version 0.0.4.1
 */
import { existsSync, readFileSync } from "node:fs";
// Replay comes in as static imports, never a module-scope require(), which raced the top-level-await imports of
// Emit.ts's importers (public issue #2658, @rain77-work). Every engine copy links LIFEOS/REPLAY now
// (missing-adapter.test.ts), so the old no-Replay outbox fallback is gone.
import { writeEvent } from "../REPLAY/lib/event";
import { append as appendLegacy, appendNotification } from "../REPLAY/lib/legacyOutbox";
import { invariant } from "../TOOLS/Invariant";
import { envFileValues } from "../TOOLS/lib/EnvKeys";
import { validateEvent, type VigilEvent } from "./Schema";
import { appendJson, readJson, statePath, writeJson } from "./State";
export { envKeys } from "../TOOLS/lib/EnvKeys";

export function emit(event: VigilEvent): VigilEvent {
  validateEvent(event); invariant(event.dedup_key.length > 0, "event has dedup key");
  // Vigil's own rows, and customer-class events (refused at writeEvent; the errata and community adapters emit them for
  // local routing), keep the legacy outbox path in p1. A customer-class row stays on this machine: forward() withholds
  // every class outside FORWARDABLE_CLASSES, so nothing written here reaches the store.
  if (event.source === "vigil") { appendNotification(event); return event; }
  if (event.privacy_class === "customer") { appendLegacy(event); return event; }
  const r = writeEvent(event);
  if (!r.ok) throw new Error(r.refused);
  invariant(r.event_id === event.id, "the written event keeps the caller's id");
  return event;
}
/**
 * `withheld` counts outbox rows forward() kept local because their privacy_class is not FORWARDABLE_CLASSES; present
 * only when non-zero.
 */
export type ForwardResult = { skipped?: true; sent: number; refused: number; remaining: number; withheld?: number };
/**
 * The privacy classes forward() may upload. Customer-class rows are written to the legacy outbox for the local tick
 * only (emit() above): this Mac's bearer is scoped below customer, and customer events reach the store from apps
 * through the cloud tier. The check is an allowlist on the exact class string, so a row the outbox holds with any
 * other or misspelled class is withheld too, and every POST asserts it before sending.
 */
export const FORWARDABLE_CLASSES: ReadonlySet<string> = new Set(["public", "personal"]);
const forwardable = (e: { privacy_class?: unknown }): boolean => typeof e.privacy_class === "string" && FORWARDABLE_CLASSES.has(e.privacy_class);
const envFile = envFileValues;
/**
 * The store's URL and bearer, or null. Tests never reach the live store: under `bun test` (NODE_ENV=test) VIGIL_URL and
 * VIGIL_TOKEN are ignored, because Bun loads the install's .env into every process whose cwd is under ~/.claude, test
 * children included, so a defined VIGIL_URL there is no proof a test chose it. Only VIGIL_CLOUD_TEST_URL and
 * VIGIL_CLOUD_TEST_TOKEN count, names that never live in .env (the rule lib/cloud.ts replayCredentials keeps for Replay).
 * Outside tests an isolated state dir (replays) never reaches the live store unless the caller names VIGIL_URL itself:
 * fixtures once landed there dated 2027.
 */
export function vigilCredentials(env: NodeJS.ProcessEnv = process.env): { url: string; token: string } | null {
  if (env.NODE_ENV === "test") { const url = env.VIGIL_CLOUD_TEST_URL, token = env.VIGIL_CLOUD_TEST_TOKEN; return url && token ? { url, token } : null; }
  if (env.VIGIL_STATE_DIR && env.VIGIL_URL === undefined) return null;
  const fileEnv = envFile(), url = env.VIGIL_URL ?? fileEnv.VIGIL_URL, token = env.VIGIL_TOKEN ?? fileEnv.VIGIL_TOKEN;
  return url && token ? { url, token } : null;
}
/**
 * The rule forward() uses to pick what still has to go out: an outbox event is unsent unless sent.json records its id
 * or its dedup_key (an event whose key already went out is a repeat, never posted again). `vigil status` counts with the
 * same rule, so its "unsent" matches what forward() would send. public PR #3159 (item 6), @photomohsen
 */
export function isPendingWith(saved: ReadonlyArray<string | { id: string; dedup_key?: string }>): (e: Pick<VigilEvent, "id" | "dedup_key">) => boolean {
  const sentIds = new Set(saved.map((x) => typeof x === "string" ? x : x.id));
  const sentKeys = new Set(saved.flatMap((x) => typeof x === "string" || !x.dedup_key ? [] : [x.dedup_key]));
  return (e) => !sentIds.has(e.id) && !sentKeys.has(e.dedup_key);
}
/**
 * A store Worker over its CPU budget answers a batch it could take in smaller pieces with 503, or with Cloudflare error
 * 1102 (Worker exceeded resource limits) under another 5xx. forward() halves the batch on such an answer.
 */
const overloaded = async (res: Response): Promise<boolean> => res.status === 503 || (res.status >= 500 && /\b1102\b/.test(await res.clone().text().catch(() => "")));
/** `rows`: the outbox already parsed by the caller (the tick), so the 14-day outbox is not parsed again here. */
export async function forward(opts: { url?: string; token?: string; batch?: number; fetchImpl?: typeof fetch; rows?: VigilEvent[] } = {}): Promise<ForwardResult> {
  const credentials = vigilCredentials(), url = opts.url ?? credentials?.url, token = opts.token ?? credentials?.token;
  const rows: VigilEvent[] = opts.rows ?? (existsSync(statePath("outbox.jsonl")) ? readFileSync(statePath("outbox.jsonl"), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)) : []);
  const saved = readJson<Array<string | { id: string; dedup_key: string }>>(statePath("sent.json"), []); const sentIds = new Set(saved.map((x) => typeof x === "string" ? x : x.id)), sentKeys = new Set(saved.flatMap((x) => typeof x === "string" ? [] : [x.dedup_key])); const unsent = rows.filter(isPendingWith(saved));
  const pending = unsent.filter(forwardable), withheld = unsent.length - pending.length;
  const result = (r: ForwardResult): ForwardResult => withheld > 0 ? { ...r, withheld } : r;
  if (!url) return result({ skipped: true, sent: 0, refused: 0, remaining: pending.length });
  if (!token) return result({ sent: 0, refused: 0, remaining: pending.length });
  let count = 0, refused = 0; let size = Math.min(100, Math.max(1, opts.batch ?? 100));
  const post = (batch: VigilEvent[]) => {
    invariant(batch.every(forwardable), "forward never uploads a privacy class outside FORWARDABLE_CLASSES");
    return (opts.fetchImpl ?? fetch)(`${url.replace(/\/$/, "")}/events`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(batch) });
  };
  const mark = (batch: VigilEvent[]) => {
    invariant(batch.every((e) => e.id && e.dedup_key), "sent batch identities exist");
    batch.forEach((e) => { sentIds.add(e.id); sentKeys.add(e.dedup_key); });
    const records = rows.filter((e) => sentIds.has(e.id) || sentKeys.has(e.dedup_key)).map((e) => ({ id: e.id, dedup_key: e.dedup_key }));
    invariant(records.every((e) => e.id && e.dedup_key), "sent records have identities");
    writeJson(statePath("sent.json"), records);
  };
  // An overloaded store (see `overloaded`) halves the batch and the same events are tried again, so a long backlog
  // drains over normal ticks instead of stalling on its first batch forever; only a batch of 1 that still gets that
  // answer ends the tick. Any other non-2xx ends it as before. public PR #3159 (item 5), @photomohsen
  for (let i = 0; i < pending.length;) {
    const batch = pending.slice(i, i + size);
    try {
      const res = await post(batch);
      if (res.ok) { mark(batch); count += batch.length; i += batch.length; continue; }
      if (batch.length > 1 && await overloaded(res)) { size = Math.floor(batch.length / 2); continue; }
      if (res.status !== 400 && res.status !== 403) break;
      for (const event of batch) {
        const single = await post([event]);
        if (single.ok) { mark([event]); count++; continue; }
        if (single.status !== 400 && single.status !== 403) return result({ sent: count, refused, remaining: pending.length - count - refused });
        const record = { id: event.id, dedup_key: event.dedup_key, source: event.source, status: single.status, error: (await single.text()).slice(0, 200), ts: new Date().toISOString() };
        invariant(record.id && record.dedup_key && record.source && [400, 403].includes(record.status) && record.error.length <= 200 && Number.isFinite(Date.parse(record.ts)), "refused event record is valid");
        appendJson(statePath("refused.jsonl"), record); mark([event]); refused++;
      }
      i += batch.length;
    } catch { break; }
  }
  return result({ sent: count, refused, remaining: pending.length - count - refused });
}
