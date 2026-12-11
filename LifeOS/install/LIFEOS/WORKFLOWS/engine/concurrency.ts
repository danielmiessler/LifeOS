#!/usr/bin/env bun
/**
 * How many scheduled local runs were going at once over a window, read from the run ledger (ISA ISC-340's live check).
 *
 *   bun LIFEOS/WORKFLOWS/engine/concurrency.ts [--hours 24] [--end <ISO>] [--max-share <fraction>] [--max-peak <runs>]
 *
 * Prints one JSON line: the run count, concurrency sampled every 10 s (median, p95, peak), the busiest minute's
 * starts, and the share of starts in the first five minutes of a quarter hour (one third for uniform starts).
 * With --max-share or --max-peak it exits 1 when the window is over either bound.
 */
import { readFileSync } from "node:fs";
import { ledgerPath } from "./paths.ts";

export interface Concurrency {
  runs: number;
  concurrency: { p50: number; p95: number; max: number };
  busiestMinuteStarts: number;
  shareInFirst5OfQuarter: number;
}

/** Concurrency of scheduled local runs started in [start, end), from ledger lines; a cloud run is no load on the Mac (ISC-614). */
export function measure(lines: string[], start: number, end: number): Concurrency {
  const runs: { s: number; f: number }[] = [];
  for (const line of lines) {
    if (!line.includes('"trigger":"schedule"')) continue;
    let r: { started_at?: string; finished_at?: string; runs_on?: string };
    try { r = JSON.parse(line); } catch { continue; }
    if (r.runs_on !== "local") continue;
    const s = Date.parse(r.started_at ?? "");
    if (!(s >= start && s < end)) continue;
    const f = Date.parse(r.finished_at ?? "");
    runs.push({ s, f: Math.max(Number.isFinite(f) ? f : s, s + 1_000) });
  }
  // Sweep the start and finish edges once instead of testing every run at every sample.
  const edges = runs.flatMap((r) => [[r.s, 1], [r.f, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const samples: number[] = [];
  let live = 0, e = 0;
  for (let t = start; t < end; t += 10_000) {
    while (e < edges.length && edges[e][0] <= t) live += edges[e++][1];
    samples.push(live);
  }
  samples.sort((a, b) => a - b);
  const q = (p: number) => samples.length ? samples[Math.min(samples.length - 1, Math.floor(p * samples.length))] : 0;
  const perMinute = new Map<number, number>();
  let firstFive = 0;
  for (const r of runs) {
    const m = Math.floor(r.s / 60_000);
    perMinute.set(m, (perMinute.get(m) ?? 0) + 1);
    if (new Date(r.s).getUTCMinutes() % 15 < 5) firstFive++;
  }
  return {
    runs: runs.length,
    concurrency: { p50: q(0.5), p95: q(0.95), max: samples[samples.length - 1] ?? 0 },
    busiestMinuteStarts: Math.max(0, ...perMinute.values()),
    shareInFirst5OfQuarter: runs.length ? +(firstFive / runs.length).toFixed(3) : 0,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const val = (flag: string) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
  const end = val("--end") ? Date.parse(val("--end")!) : Date.now();
  const start = end - Number(val("--hours") ?? 24) * 3_600_000;
  const out = measure(readFileSync(ledgerPath(), "utf8").split("\n"), start, end);
  const maxShare = val("--max-share"), maxPeak = val("--max-peak");
  // A bound over an empty window proves nothing (a moved ledger, a window in the future), so it fails.
  const bounded = maxShare !== undefined || maxPeak !== undefined;
  const ok = (!bounded || out.runs > 0) && (maxShare === undefined || out.shareInFirst5OfQuarter <= Number(maxShare)) && (maxPeak === undefined || out.concurrency.max < Number(maxPeak));
  console.log(JSON.stringify({ ok, ...out }));
  process.exit(ok ? 0 : 1);
}
