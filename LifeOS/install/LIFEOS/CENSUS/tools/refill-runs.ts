#!/usr/bin/env bun
/**
 * Refills the run rows the record is missing (Census ISA ISC-545) from the workflow runs ledger, which holds every run.
 *
 *   bun LIFEOS/CENSUS/tools/refill-runs.ts --since <ISO time> [--apply] [--json]
 *
 * Reads the ledger lines of runs that finished at or after --since, and the record's run rows written from the day
 * before --since on. A run with no row in a final state gets one: a create in its final state when the record holds
 * no row for it (engine/ledger.ts runResCreate, the row a run writes when it finishes), the same create when it holds
 * only a start row without its final create (both the things view and a fold of its own rows apply the later
 * create). A refilled create carries the run's finished_at as its time. No fold holds runs (ISC-544), so ISC-545 is
 * checked against the record's rows. Runs that finished in the last minute are left alone: their own row may still be
 * on its way. Dry run by default.
 *
 * Gaps it fills: run rows a dispatcher wrote into another home's record (a removed slot's, say), and runs that
 * finished while run rows were off.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { replayDir } from "../../REPLAY/lib/record";
import { invariant } from "../../TOOLS/Invariant";
import { RUN_RES_WRITER, runResCreate, type LedgerRecord } from "../../WORKFLOWS/engine/ledger";
import { ledgerPath } from "../../WORKFLOWS/engine/paths";
import { bucketOf } from "../genera";
import { rowPayload } from "../ids";
import { create } from "../res";

const CHUNK = 32 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A run that finished this recently may still be writing its own row (ledger line first, then the RES row). */
const SETTLE_MS = 60 * 1000;

/** Read exactly `len` bytes at `pos`, or fewer only at the end of the file. */
function readFully(fd: number, pos: number, len: number): Buffer {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/**
 * Ledger records that finished at or after `since` (epoch ms), read backwards from the end so a 600 MB ledger is never
 * read whole. The ledger is in append order, which is close to finish order but not exactly, so the read stops only at a
 * whole chunk with no record that recent.
 */
export function ledgerSince(path: string, since: number): LedgerRecord[] {
  if (!existsSync(path)) return [];
  const out: LedgerRecord[] = [];
  const fd = openSync(path, "r");
  try {
    let end = statSync(path).size;
    let carry = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - CHUNK);
      const buf = readFully(fd, start, end - start);
      const all = Buffer.concat([buf, carry]);
      const first = start === 0 ? 0 : all.indexOf(10) + 1;
      carry = start === 0 ? Buffer.alloc(0) : all.subarray(0, first);
      let recent = false;
      for (const line of all.subarray(first).toString("utf8").split("\n")) {
        if (!line.trim()) continue;
        let r: LedgerRecord;
        try { r = JSON.parse(line) as LedgerRecord; } catch { continue; }
        if (!r || typeof r.run_id !== "string" || typeof r.finished_at !== "string") continue;
        if (Date.parse(r.finished_at) >= since) { out.push(r); recent = true; }
      }
      if (!recent) break;
      end = start;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** Run RES id → whether the record holds a final-state row for it, from the run rows written on or after `fromDay`. */
export function runRowsSince(dir: string, fromDay: string): Map<string, boolean> {
  const seen = new Map<string, boolean>();
  const needle = Buffer.from('"subject":"run:');
  for (const cls of ["public", "system", "personal"]) {
    const base = join(dir, cls);
    if (!existsSync(base)) continue;
    for (const day of readdirSync(base).filter((d) => d >= fromDay).sort()) {
      for (const name of readdirSync(join(base, day)).filter((n) => n.endsWith(".jsonl"))) {
        const p = join(base, day, name);
        const fd = openSync(p, "r");
        let buf: Buffer;
        try { buf = readFully(fd, 0, statSync(p).size); } finally { closeSync(fd); }
        for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + needle.length)) {
          const s = buf.lastIndexOf(10, at) + 1;
          const e = buf.indexOf(10, at);
          let row: { subject?: string; op?: string; stream?: string; data?: unknown };
          try { row = JSON.parse(buf.subarray(s, e < 0 ? buf.length : e).toString("utf8")); } catch { if (e < 0) break; at = e + 1 - needle.length; continue; }
          if (e < 0) break;
          at = e + 1 - needle.length; // one line is one row, however often it names a run
          if (row.stream !== "res" || typeof row.subject !== "string" || !row.subject.startsWith("run:")) continue;
          const d = rowPayload(row as never, dir) as { state?: unknown; to?: unknown; verdict?: unknown } | null;
          const final =
            (row.op === "create" && typeof d?.state === "string" && bucketOf("run", d.state) !== "active") ||
            (row.op === "move" && (d?.verdict === undefined || d.verdict === "allowed") && typeof d?.to === "string") ||
            row.op === "retire";
          seen.set(row.subject, (seen.get(row.subject) ?? false) || final);
        }
      }
    }
  }
  return seen;
}

export interface RefillPlan { since: string; ledger: number; present: number; create: LedgerRecord[]; close: LedgerRecord[] }

/** What a refill since `since` would write. Reads the record at STATVS_DIR (replayDir), where apply() writes. */
export function plan(since: string, opts: { ledger?: string; dir?: string; now?: number } = {}): RefillPlan {
  const sinceMs = Date.parse(since);
  invariant(Number.isFinite(sinceMs), `--since must be a time: ${since}`);
  const settled = (opts.now ?? Date.now()) - SETTLE_MS;
  const records = ledgerSince(opts.ledger ?? ledgerPath(), sinceMs).filter((r) => Date.parse(r.finished_at) <= settled);
  const fromDay = new Date(sinceMs - DAY_MS).toISOString().slice(0, 10);
  const seen = runRowsSince(opts.dir ?? replayDir(), fromDay);
  const out: RefillPlan = { since, ledger: records.length, present: 0, create: [], close: [] };
  for (const r of records) {
    let id: string;
    try { id = runResCreate(r).id; } catch { continue; } // a status GENERA does not know: the run's own row would refuse it too
    const has = seen.get(id);
    if (has === true) out.present++;
    else if (has === false) out.close.push(r);
    else out.create.push(r);
  }
  return out;
}

export function apply(p: RefillPlan): { created: number; closed: number; refused: string[] } {
  const res = { created: 0, closed: 0, refused: [] as string[] };
  const opts = { writer: RUN_RES_WRITER };
  for (const r of p.create) {
    const { id, init } = runResCreate(r);
    const w = create(id, init, { ...opts, ts: r.finished_at });
    if (w.ok || "spooled" in w) res.created++;
    else res.refused.push(`${id}: ${w.refused}`);
  }
  // A run with a start row and no end row: its final create closes it. The fold holds
  // no runs (ISC-544), so a set or move cannot find it; the things view applies a later create field by field.
  for (const r of p.close) {
    const { id, init } = runResCreate(r);
    const w = create(id, init, { ...opts, ts: r.finished_at });
    if (w.ok || "spooled" in w) res.closed++;
    else res.refused.push(`${id}: ${w.refused}`);
  }
  return res;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--since");
  const since = at >= 0 ? argv[at + 1] : undefined;
  if (!since) {
    console.error("usage: refill-runs.ts --since <ISO time> [--apply] [--json]");
    process.exit(2);
  }
  const p = plan(since);
  const summary = { since, ledger_runs: p.ledger, present: p.present, to_create: p.create.length, to_close: p.close.length };
  if (!argv.includes("--apply")) {
    console.log(argv.includes("--json") ? JSON.stringify(summary) : `Dry run since ${since}: ${p.ledger} runs in the ledger, ${p.present} already in the record, ${p.create.length} to create, ${p.close.length} to close. Add --apply to write.`);
    process.exit(0);
  }
  const done = apply(p);
  console.log(JSON.stringify({ ...summary, ...done, refused: done.refused.slice(0, 20), refused_count: done.refused.length }));
  process.exit(done.refused.length ? 1 : 0);
}
