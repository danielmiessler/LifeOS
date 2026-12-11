#!/usr/bin/env bun
/**
 * Replay core planner statistics — runs `PRAGMA optimize` on every month index database that holds rows (Replay ISA
 * ISC-315).
 *
 * Without sqlite_stat1, SQLite may scan the primary key from the cursor for reads that filter by stream or session.
 * Statistics let the planner estimate selectivity and seek rows_stream or rows_session.
 * The statistics are planner hints only: no row of the index changes, and dropping sqlite_stat1 undoes it.
 *
 * A database with no rows is skipped, because statistics of an empty table would steer the planner wrong once rows
 * arrive; the daily replay-drill run picks it up the first day it has rows. Rerunning is cheap: optimize re-analyzes
 * only tables whose size changed enough to matter.
 *
 * Library: optimizeIndexes(dbs) over any D1-shaped databases. CLI, through Airlock.ts (the one Cloudflare credential
 * path), databases from USER/STATVS/core-worker.json (STATVS_CORE_WORKER_CONFIG overrides):
 *   bun LIFEOS/REPLAY/core/tools/optimize.ts [--json]
 *
 * @version 0.0.1.0
 */
import { invariant } from "../../../TOOLS/Invariant";
import type { D1Like } from "../worker/src/index-store";
import { cfD1, configuredDatabases } from "./backfill-subject";

/** analyze every table that needs it, including ones this connection never queried (0x10000), with ANALYZE on (0x02). */
export const OPTIMIZE_SQL = "PRAGMA optimize=0x10002";

export interface OptimizeResult {
  /** Rows in the index (0 means skipped). */
  rows: number;
  /** Whether optimize ran. */
  optimized: boolean;
  /** sqlite_stat1 entries for the rows table after the run. */
  stats: number;
}

/** Run optimize on each database that has rows; report what each holds. Writes only planner statistics. */
export async function optimizeIndexes(dbs: Map<string, D1Like>): Promise<Record<string, OptimizeResult>> {
  invariant(dbs.size > 0, "optimize needs at least one index database");
  const out: Record<string, OptimizeResult> = {};
  for (const [key, db] of dbs) {
    const n = (await db.prepare("SELECT COUNT(*) AS n FROM rows").first<{ n: number }>())?.n ?? 0;
    if (n === 0) { out[key] = { rows: 0, optimized: false, stats: 0 }; continue; }
    await db.prepare(OPTIMIZE_SQL).run();
    const stats = (await db.prepare("SELECT COUNT(*) AS n FROM sqlite_stat1 WHERE tbl = 'rows'").first<{ n: number }>())?.n ?? 0;
    out[key] = { rows: n, optimized: true, stats };
  }
  return out;
}

if (import.meta.main) {
  const { lifeosPath } = await import("../../../TOOLS/Paths");
  const json = process.argv.includes("--json");
  const ids = configuredDatabases(process.env.STATVS_CORE_WORKER_CONFIG || lifeosPath("USER", "STATVS", "core-worker.json"));
  const report = await optimizeIndexes(new Map([...ids].map(([k, id]) => [k, cfD1(id)])));
  if (json) console.log(JSON.stringify(report));
  else for (const [k, r] of Object.entries(report)) console.log(`${k}: ${r.optimized ? `${r.rows} rows, ${r.stats} planner statistics` : "empty, skipped"}`);
  // A database that has rows but no statistics after the run means optimize did not take: fail the step.
  process.exit(Object.values(report).some((r) => r.optimized && r.stats === 0) ? 1 : 0);
}
