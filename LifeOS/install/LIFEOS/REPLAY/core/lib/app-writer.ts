/**
 * Replay core — the app writer: how a Cloudflare Worker reports into the record (ISA ISC-318.1).
 *
 * An app queues each row in its own D1 `replay_outbox` table, inside the same D1 batch as the write the row
 * describes, so the app's store and its outbox change together or not at all. The row's seq is assigned by
 * the INSERT itself (one more than the chain's highest), and D1 runs one statement at a time, so seqs are
 * gapless and unique per chain; the (chain, seq) primary key refuses anything else.
 *
 * `ship()` drains the outbox to the core through a service binding (a same-account workers.dev host is not
 * reachable from a Worker over plain fetch): it finalizes each row with row.ts at ship time from the fields
 * stored at queue time, so a resend hashes the same and the core answers duplicate. Payloads over 4096 bytes
 * go up first as bodies. A row the core answers stored or duplicate is marked sent; a refused row, or one in
 * a batch that got no answer, stays queued with the reason, and the next run sends it again. An outage loses
 * nothing (ISC-48).
 *
 * The chain is the intake's one format, writer-slug|-|class|day, with the day taken from the row's own ts.
 * The app name rides in the row's `app` field. Customer-class rows are not written here: a customer app goes
 * through provenance on its own path.
 *
 * Pure: WebCrypto and a D1-shaped handle only, no node:fs, so a Worker bundle can import it. The fleet keeps
 * a byte-identical vendored copy, checked by its sync test.
 *
 * @version 0.0.1.0
 */

import { canonicalJson } from "./canonical";
import { externalizeBody, finalizeRow, writerSlug, WRITER_RE, type CoreRow, type RowFields, type TsBasis } from "./row";

class InvariantViolation extends Error {
  constructor(message: string) { super(`INVARIANT VIOLATION: ${message}`); this.name = "InvariantViolation"; }
}
function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvariantViolation(message);
}

// ── D1 shape (the subset this file uses) ──

export interface StmtLike {
  bind(...values: unknown[]): StmtLike;
  run(): Promise<unknown>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
}
export interface DbLike {
  prepare(sql: string): StmtLike;
  batch(stmts: StmtLike[]): Promise<unknown>;
}
/** The core, reached through a service binding. */
export interface CoreLike { fetch(input: string, init?: RequestInit): Promise<Response> }

export const OUTBOX_SQL = `CREATE TABLE IF NOT EXISTS replay_outbox (
  chain TEXT NOT NULL,
  seq INTEGER NOT NULL,
  fields TEXT NOT NULL,
  queued_at TEXT NOT NULL,
  sent_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  PRIMARY KEY (chain, seq)
)`;
export const OUTBOX_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_replay_outbox_pending ON replay_outbox(sent_at, chain, seq)";

export type AppClass = "public" | "system" | "personal";
const APP_CLASSES: readonly AppClass[] = ["public", "system", "personal"];

/** What an app states about one thing that happened. */
export interface AppRow {
  writer: string;
  stream: string;
  class: AppClass;
  /** ISO time the thing happened. */
  ts: string;
  ts_basis?: TsBasis;
  app?: string;
  kind?: string;
  severity?: string;
  title?: string;
  ref?: string;
  subject?: string;
  data?: unknown;
}

/** The chain an app row lands on. */
export function appChain(writer: string, cls: AppClass, ts: string): string {
  return `${writerSlug(writer)}|-|${cls}|${new Date(ts).toISOString().slice(0, 10)}`;
}

/**
 * The statement that queues one row; run it in the same `db.batch` as the write it records. `when` is a SQL
 * condition (its parameters numbered from ?4) the row is queued under, checked inside the same statement after
 * the app's write ran: an `INSERT OR IGNORE` that ignored, or an UPDATE of a missing id, queues nothing.
 */
export function queueRow(db: DbLike, row: AppRow, opts: { when?: string; whenParams?: unknown[]; now?: string } = {}): StmtLike {
  const now = opts.now ?? new Date().toISOString();
  invariant(opts.when === undefined || (opts.when.length > 0 && !/;/.test(opts.when)), "when is one SQL condition");
  invariant(WRITER_RE.test(row.writer) && !row.writer.includes("@"), `an app writer is a plain writer name (got ${row.writer})`);
  invariant(APP_CLASSES.includes(row.class), `an app row is public, system or personal (got ${String(row.class)})`);
  invariant(typeof row.stream === "string" && /^[a-z][a-z0-9-]*$/.test(row.stream), `stream must be a registered stream name (got ${String(row.stream)})`);
  invariant(Number.isFinite(Date.parse(row.ts)), `ts must be a parseable time (got ${String(row.ts)})`);
  const chain = appChain(row.writer, row.class, row.ts);
  const { class: _cls, ...rest } = row;
  const fields = canonicalJson({ ...rest, ts_basis: row.ts_basis ?? "stated" });
  return db
    .prepare(`INSERT INTO replay_outbox (chain, seq, fields, queued_at) SELECT ?1, COALESCE(MAX(seq), 0) + 1, ?2, ?3 FROM replay_outbox WHERE chain = ?1${opts.when ? ` HAVING ${opts.when}` : ""}`)
    .bind(chain, fields, now, ...(opts.whenParams ?? []));
}

/** The row as the core will see it: the same bytes every time it is built. */
export async function buildRow(chain: string, seq: number, fields: string): Promise<{ row: CoreRow; body?: { sha256: string; text: string } }> {
  const f = JSON.parse(fields) as Omit<RowFields, "chain" | "seq">;
  const { fields: out, body } = await externalizeBody({ ...f, chain, seq } as RowFields);
  return { row: await finalizeRow(out), body };
}

export interface ShipResult {
  pending: number;
  sent: number;
  duplicate: number;
  refused: Array<{ chain: string; seq: number; reason: string }>;
  /** Set when the run stopped early: no token, an unanswered batch, or a body the core would not take. */
  error?: string;
}

const BATCH_ROWS = 200;
const BATCH_BYTES = 900_000;

/**
 * Send queued rows to the core, oldest chain first. Never throws for a network or core failure; it reports it.
 * `newest` sends the most recently queued rows first instead (insertion order, so rows queued in the same millisecond still come out last-in first), so a row that has to land now (a high error) never
 * waits behind a backlog; the core records the seqs it skipped as a gap, and the next oldest-first run fills it.
 */
export async function ship(db: DbLike, core: CoreLike, token: string | undefined, opts: { limit?: number; newest?: boolean; now?: () => string } = {}): Promise<ShipResult> {
  const now = opts.now ?? (() => new Date().toISOString());
  const res: ShipResult = { pending: 0, sent: 0, duplicate: 0, refused: [] };
  const queued = (await db.prepare(`SELECT chain, seq, fields FROM replay_outbox WHERE sent_at IS NULL ORDER BY ${opts.newest ? "rowid DESC" : "chain, seq"} LIMIT ?1`).bind(opts.limit ?? 1000).all<{ chain: string; seq: number; fields: string }>()).results;
  res.pending = queued.length;
  if (queued.length === 0) return res;
  if (!token) return { ...res, error: "no Replay token configured; rows stay queued" };
  const auth = { Authorization: `Bearer ${token}` };

  const built: Array<{ row: CoreRow; size: number }> = [];
  for (const q of queued) {
    const { row, body } = await buildRow(q.chain, q.seq, q.fields);
    if (body) {
      let ok = false;
      try {
        const r = await core.fetch(`https://core/bodies/${body.sha256}`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: body.text });
        const a = (await r.json().catch(() => ({}))) as { status?: string; reason?: string; error?: string };
        ok = r.ok && (a.status === "stored" || a.status === "duplicate" || a.status === "masked");
        if (!ok) await markFailed(db, q.chain, q.seq, `body ${a.status ?? r.status}: ${a.reason ?? a.error ?? ""}`.trim());
      } catch (e) {
        return { ...res, error: `body upload failed: ${(e as Error).message}` };
      }
      if (!ok) { res.refused.push({ chain: q.chain, seq: q.seq, reason: "body-refused" }); continue; }
    }
    built.push({ row, size: canonicalJson(row).length + 1 });
  }

  for (let i = 0; i < built.length;) {
    const batch: CoreRow[] = [];
    let bytes = 12;
    while (i < built.length && batch.length < BATCH_ROWS && (batch.length === 0 || bytes + built[i]!.size < BATCH_BYTES)) { batch.push(built[i]!.row); bytes += built[i]!.size; i++; }
    let answer: { results?: Array<{ chain: string; seq: number; status: string; reason?: string }> };
    try {
      const r = await core.fetch("https://core/rows", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ rows: batch }) });
      answer = (await r.json().catch(() => ({}))) as typeof answer;
      if (!r.ok || !Array.isArray(answer.results) || answer.results.length !== batch.length) {
        return { ...res, error: `core answered ${r.status} to a batch of ${batch.length}; rows stay queued` };
      }
    } catch (e) {
      return { ...res, error: `core unreachable: ${(e as Error).message}; rows stay queued` };
    }
    const at = now();
    const marks: StmtLike[] = [];
    answer.results!.forEach((a, k) => {
      const sent = batch[k]!;
      invariant(a.chain === sent.chain && a.seq === sent.seq, `the core answered ${a.chain}#${a.seq} for ${sent.chain}#${sent.seq}`);
      if (a.status === "stored" || a.status === "duplicate") {
        marks.push(db.prepare("UPDATE replay_outbox SET sent_at = ?1, attempts = attempts + 1, last_error = NULL WHERE chain = ?2 AND seq = ?3").bind(at, sent.chain, sent.seq));
        if (a.status === "stored") res.sent++; else res.duplicate++;
      } else {
        marks.push(db.prepare("UPDATE replay_outbox SET attempts = attempts + 1, last_error = ?1 WHERE chain = ?2 AND seq = ?3").bind(`refused: ${a.reason ?? "unknown"}`, sent.chain, sent.seq));
        res.refused.push({ chain: sent.chain, seq: sent.seq, reason: a.reason ?? "unknown" });
      }
    });
    if (marks.length > 0) await db.batch(marks);
  }
  return res;
}

async function markFailed(db: DbLike, chain: string, seq: number, why: string): Promise<void> {
  await db.prepare("UPDATE replay_outbox SET attempts = attempts + 1, last_error = ?1 WHERE chain = ?2 AND seq = ?3").bind(why.slice(0, 300), chain, seq).run();
}
