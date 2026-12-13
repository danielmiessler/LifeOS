#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * Overlap.ts — how much two or more independent readers of one artifact found, and how much none of them found.
 *
 * Each reader's upheld findings are recorded under one run before they are merged. A finding several readers raised
 * carries the same key in each. Per pair of readers, the overlap gives a capture–recapture estimate (Stats.ts
 * captureRecapture) of how many problems the artifact has, so a second read is judged by what it adds rather than by
 * the fact that it ran.
 *
 * Usage:
 *   bun skills/Assay/Tools/Overlap.ts add --run <slug> --reader <name> --key <finding-key> [--summary "<one line>"]
 *   bun skills/Assay/Tools/Overlap.ts estimate --run <slug> [--json]
 *   bun skills/Assay/Tools/Overlap.ts report [--json]
 *
 * Rows are JSONL at LIFEOS/MEMORY/WORK/<slug>/findings.jsonl under CLAUDE_CONFIG_DIR (default ~/.claude), one row per
 * reader per finding; the same reader and key recorded twice counts once. Exit 0 ok, 1 nothing to estimate, 2 bad arguments.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { invariant } from "../../../LIFEOS/TOOLS/Invariant";
import { captureRecapture, type CaptureRecapture } from "./Stats";
import { claudeDirFor } from "../../../LIFEOS/TOOLS/Paths";

export interface FindingRow { ts: string; reader: string; key: string; summary?: string }
export interface PairTally extends CaptureRecapture { a: string; b: string; n1: number; n2: number; shared: number }
export interface RunTally { run: string; readers: Record<string, number>; pairs: PairTally[] }

const NAME = /^[A-Za-z0-9._-]+$/;
const validName = (s: string) => NAME.test(s) && s !== "." && s !== "..";

export function workRoot(env: Record<string, string | undefined> = process.env): string {
  return join(claudeDirFor(env, homedir()), "LIFEOS", "MEMORY", "WORK");
}

/** Rows from one findings file; a line that is not a valid row is counted in `bad`, never guessed at. */
export function readRows(path: string): { rows: FindingRow[]; bad: number } {
  if (!existsSync(path)) return { rows: [], bad: 0 };
  const rows: FindingRow[] = []; let bad = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (typeof r?.reader === "string" && typeof r?.key === "string" && r.reader && r.key) rows.push(r); else bad++;
    } catch { bad++; }
  }
  return { rows, bad };
}

/** Per reader the distinct keys raised, and per pair of readers the overlap and its estimate. Pure. */
export function tally(run: string, rows: FindingRow[]): RunTally {
  const sets = new Map<string, Set<string>>();
  for (const r of rows) (sets.get(r.reader) ?? sets.set(r.reader, new Set()).get(r.reader)!).add(r.key);
  const names = [...sets.keys()].sort();
  const readers = Object.fromEntries(names.map((n) => [n, sets.get(n)!.size]));
  const pairs: PairTally[] = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
    const A = sets.get(names[i])!, B = sets.get(names[j])!;
    const shared = [...A].filter((k) => B.has(k)).length;
    pairs.push({ a: names[i], b: names[j], n1: A.size, n2: B.size, shared, ...captureRecapture(A.size, B.size, shared) });
  }
  return { run, readers, pairs };
}

/** Appends one finding row to the run's file. */
export function addRow(root: string, run: string, row: FindingRow): string {
  invariant(validName(run), `run slug must be letters, numbers, dot, underscore or hyphen: ${run}`);
  invariant(validName(row.reader), `reader must be letters, numbers, dot, underscore or hyphen: ${row.reader}`);
  invariant(row.key.trim().length > 0 && !row.key.includes("\n"), "key must be one non-empty line");
  invariant(!Number.isNaN(Date.parse(row.ts)), `ts must be a timestamp: ${row.ts}`);
  const dir = join(root, run);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "findings.jsonl");
  appendFileSync(path, JSON.stringify(row) + "\n");
  return path;
}

/** Every run under root that recorded findings from at least two readers. */
export function allRuns(root: string): RunTally[] {
  if (!existsSync(root)) return [];
  const out: RunTally[] = [];
  for (const d of readdirSync(root).sort()) {
    const { rows } = readRows(join(root, d, "findings.jsonl"));
    if (!rows.length) continue;
    const t = tally(d, rows);
    if (t.pairs.length) out.push(t);
  }
  return out;
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const pairLine = (p: PairTally) =>
  `  ${p.a} ${p.n1} · ${p.b} ${p.n2} · both ${p.shared} · found ${p.found} · estimate ${r1(p.estimate)} · missed at least ${r1(p.missed)}`;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function main(argv: string[], env = process.env): number {
  const [cmd, ...rest] = argv;
  const json = rest.includes("--json");
  const root = workRoot(env);
  try {
    if (cmd === "add") {
      const run = flag(rest, "--run"), reader = flag(rest, "--reader"), key = flag(rest, "--key"), summary = flag(rest, "--summary");
      if (!run || !reader || !key) { console.error("add needs --run, --reader and --key"); return 2; }
      const path = addRow(root, run, { ts: new Date().toISOString(), reader, key, ...(summary ? { summary } : {}) });
      console.log(`recorded ${reader}:${key} → ${path}`);
      return 0;
    }
    if (cmd === "estimate") {
      const run = flag(rest, "--run");
      if (!run || !validName(run)) { console.error("estimate needs a valid --run"); return 2; }
      const { rows, bad } = readRows(join(root, run, "findings.jsonl"));
      const t = tally(run, rows);
      if (json) console.log(JSON.stringify({ ...t, bad }));
      else {
        console.log(`${run}: ${Object.entries(t.readers).map(([k, v]) => `${k} ${v}`).join(" · ") || "no findings"}${bad ? ` (${bad} unreadable rows)` : ""}`);
        for (const p of t.pairs) console.log(pairLine(p));
        if (!t.pairs.length) console.log("  needs findings from at least two readers");
      }
      return t.pairs.length ? 0 : 1;
    }
    if (cmd === "report") {
      const runs = allRuns(root);
      const pairs = runs.flatMap((r) => r.pairs);
      const shares = pairs.filter((p) => Math.min(p.n1, p.n2) > 0).map((p) => p.shared / Math.min(p.n1, p.n2));
      const summary = {
        runs: runs.length, pairs: pairs.length,
        meanShare: shares.length ? shares.reduce((s, x) => s + x, 0) / shares.length : null,
        found: pairs.reduce((s, p) => s + p.found, 0), missedAtLeast: pairs.reduce((s, p) => s + p.missed, 0),
      };
      if (json) console.log(JSON.stringify({ summary, runs }));
      else {
        console.log(`${summary.runs} runs with two or more readers, ${summary.pairs} reader pairs`);
        if (summary.meanShare !== null) console.log(`mean share both raised: ${Math.round(summary.meanShare * 100)}% · found ${summary.found} · missed at least ${r1(summary.missedAtLeast)}`);
        for (const r of runs) { console.log(r.run); for (const p of r.pairs) console.log(pairLine(p)); }
      }
      return runs.length ? 0 : 1;
    }
    console.error("usage: Overlap.ts add|estimate|report (see the header)");
    return 2;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
