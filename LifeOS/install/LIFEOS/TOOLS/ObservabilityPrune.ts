#!/usr/bin/env bun
/**
 * ObservabilityPrune — keep MEMORY/OBSERVABILITY/*.jsonl inside CortexHealth's caps.
 *
 * Rows older than --days (default 30) move to OBSERVABILITY/ARCHIVE/<name>.before-<date>.jsonl.gz;
 * rows without a parseable ts/timestamp are kept. Dry-run by default; --apply writes.
 * bunker-runs.jsonl keeps 7 days instead and its per-revision close files compact.
 * The 🧠 "Prune memory observability logs" action resolves here.
 *
 *   bun LIFEOS/TOOLS/ObservabilityPrune.ts            # report
 *   bun LIFEOS/TOOLS/ObservabilityPrune.ts --apply    # write
 *   add --json for one machine-readable summary line (the nightly workflow step)
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { invariant } from "./Invariant";
import { pruneWindow } from "./lib/JsonlPrune";
import { lifeosPath } from "./Paths";

// The race-safe window pruner is TOOLS/lib/JsonlPrune.ts, which ships with the tools, so every install prunes
// every log (public issue #2320, @gjaworski86). Only the run ledger's extra step, compacting Bunker's per-revision
// close files, needs the Bunker harness, which a public install does not ship. It loads by a computed path; without
// it bunker-runs.jsonl (which a tree without Bunker never has) is still pruned by window, with nothing to compact.
type PruneReport = { archivedRows: number; archivedBytes: number; compacted: number; backedOff: string[] };
type Ledger = { pruneLedger: (p: string, o: { days: number; apply: boolean; archiveDir: string }) => PruneReport };
function loadLedger(): Ledger | null {
  const path = join(import.meta.dir, "..", "PULSE", "Bunker", "src", "ledger.ts");
  return existsSync(path) ? (require(path) as Ledger) : null;
}
const ledger = loadLedger();

// A fresh install has no OBSERVABILITY folder until the first log is written; the nightly run then has nothing to do.
const ROOT_PATH = lifeosPath("MEMORY", "OBSERVABILITY");
const ROOT = existsSync(ROOT_PATH) ? realpathSync(ROOT_PATH) : null;
const args = new Set(process.argv.slice(2));
const apply = args.has("--apply");
const daysArg = process.argv.find((a) => a.startsWith("--days="));
const days = daysArg ? Number(daysArg.split("=")[1]) : 30;
invariant(Number.isFinite(days) && days > 0, `bad --days: ${daysArg}`);
const cutoff = Date.now() - days * 86_400_000;
const stamp = new Date(cutoff).toISOString().slice(0, 10);
const archiveDir = join(ROOT ?? ROOT_PATH, "ARCHIVE");
// Every write stays inside OBSERVABILITY: a symlinked ARCHIVE would land the gzip wherever the link points.
if (ROOT && apply) {
  mkdirSync(archiveDir, { recursive: true });
  const real = realpathSync(archiveDir);
  invariant(real.startsWith(ROOT + sep), `ARCHIVE resolves outside OBSERVABILITY: ${real}`);
}
const BUNKER_LEDGER = "bunker-runs.jsonl";
const BUNKER_DAYS = 7;

let freed = 0;
const report: string[] = [];
// Every rewrite goes through the race-safe window: these logs take appends
// while the prune runs, and an in-place overwrite dropped whatever landed
// between read and write.
for (const f of (ROOT ? readdirSync(ROOT) : []).filter((n) => n.endsWith(".jsonl")).sort()) {
  const p = join(ROOT!, f);
  const st = lstatSync(p); // lstat: a symlinked log is skipped, never renamed or replaced
  if (!st.isFile() || st.size < 1_000_000) continue;
  if (f === BUNKER_LEDGER && ledger) {
    // The run ledger keeps a shorter full-history window; close evidence lives
    // in its per-revision files, which only ever compact (Bunker ISC-37/37b).
    const r = ledger.pruneLedger(p, { days: BUNKER_DAYS, apply, archiveDir });
    freed += r.archivedBytes;
    report.push(`${f}: archive ${r.archivedRows} rows (${(r.archivedBytes / 1048576).toFixed(1)} MiB, keep ${BUNKER_DAYS}d)${apply ? `, ${r.compacted} revision files compacted` : ""}${r.backedOff.length ? `, backed off: ${r.backedOff.join(" ")}` : ""}`);
    continue;
  }
  const keepDays = f === BUNKER_LEDGER ? BUNKER_DAYS : days;
  const r = pruneWindow(p, { cutoff: Date.now() - keepDays * 86_400_000, apply, archiveDir });
  if (r.archivedRows === 0) continue;
  freed += r.archivedBytes;
  report.push(`${f}: archive ${r.archivedRows} rows (${(r.archivedBytes / 1048576).toFixed(1)} MiB)`);
}
if (args.has("--json")) {
  console.log(JSON.stringify({ applied: apply, keep_days: days, bunker_keep_days: BUNKER_DAYS, cutoff: stamp, freed_bytes: freed, files: report }));
} else {
  console.log(`ObservabilityPrune (${apply ? "APPLIED" : "dry-run"}, keep ${days}d, cutoff ${stamp})`);
  for (const r of report) console.log("  " + r);
  console.log(`  ${(freed / 1048576).toFixed(1)} MiB ${apply ? "moved to ARCHIVE/" : "would move to ARCHIVE/"}`);
}
