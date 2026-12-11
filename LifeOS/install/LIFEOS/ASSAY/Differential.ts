#!/usr/bin/env bun
/**
 * Differential: recorded inputs as the oracle (Assay ISA F-diff, ISC-447..452; AssaySystem.md § Differential checks).
 *
 * Feeds each recorded input (Replay rows, or a JSONL fixture) on stdin to an old and a new command, compares what they
 * print stage by stage, and reports each difference only as its shape, grouped by fingerprint. No value is ever kept.
 *
 *   bun LIFEOS/ASSAY/Differential.ts run <spec.json> [--json] [--debug]
 *
 * Spec: { "inputs": { "file": "inputs.jsonl" } | { "replay": { "streams": ["s"], "days": 7, "limit": 200 } }, "pick"?: "data.request",
 *         "old": { "cmd": ["bun", "handler.ts"], "ref"?: "HEAD", "paths"?: ["src"] }, "new": { "cmd": [...] },
 *         "cwd"?: ".", "threshold"?: 1, "intended"?: ["prompt|$.text|value"], "timeoutMs"?: 20000 }
 * Exit 0 agreement reached · 1 below threshold · 2 nothing to compare (verifier unavailable).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { objectText, scan } from "../REPLAY/lib/record";

export interface Side { cmd: string[]; ref?: string; paths?: string[] }
export interface DiffSpec {
  inputs: { file?: string; replay?: { streams: string[]; days?: number; limit?: number }; pick?: string };
  old: Side; new: Side;
  cwd?: string; threshold?: number; intended?: string[]; timeoutMs?: number;
}
/** Where and how one input's outputs first part: never the values themselves. */
export interface Shape { input: number; stage: string; path: string; kind: "value" | "type" | "length" | "missing-old" | "missing-new"; oldLen: number; newLen: number; firstDiffAt: number | null }
export interface Group { fingerprint: string; count: number; intended: boolean; example: Shape }
export interface DiffReport { total: number; matched: number; intended: number; unexplained: number; matchRate: number; agreeRate: number; threshold: number; pass: boolean; groups: Group[] }
export type DiffOutcome = { ok: true; report: DiffReport } | { ok: false; unavailable: string };

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x)) ?? "undefined";
/** A key is kept in a path only when it reads as an identifier; anything else (an email, a sentence, an id with spaces) is masked. */
const keyPart = (k: string) => (/^[A-Za-z_][\w-]{0,40}$/.test(k) ? `.${k}` : ".{key}");
const kindOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

/** The first place two JSON values differ, depth first, with the two values found there. */
export function firstDiff(a: unknown, b: unknown, path = "$"): { path: string; kind: Shape["kind"]; a: unknown; b: unknown } | null {
  if (canon(a) === canon(b)) return null;
  if (kindOf(a) !== kindOf(b)) return { path, kind: "type", a, b };
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) { const d = firstDiff(a[i], b[i], `${path}[${i}]`); if (d) return d; }
    return { path, kind: "length", a, b };
  }
  if (a && b && typeof a === "object") {
    const x = a as Record<string, unknown>, y = b as Record<string, unknown>;
    for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
      const p = path + keyPart(k);
      if (!(k in x)) return { path: p, kind: "missing-old", a: undefined, b: y[k] };
      if (!(k in y)) return { path: p, kind: "missing-new", a: x[k], b: undefined };
      const d = firstDiff(x[k], y[k], p); if (d) return d;
    }
  }
  return { path, kind: "value", a, b };
}

/** A command's output as named stages: `{"stages": {...}}` in key order, else the whole output as one stage. A failed run is its exit. */
function stagesOf(r: ReturnType<typeof spawnSync>): Array<[string, unknown]> {
  if (r.status !== 0) return [["exit", { code: r.status, signal: r.signal ?? null }]];
  const out = String(r.stdout ?? "");
  let v: unknown;
  try { v = JSON.parse(out); } catch { return [["stdout", out]]; }
  const s = v && typeof v === "object" && !Array.isArray(v) ? (v as { stages?: unknown }).stages : undefined;
  return s && typeof s === "object" && !Array.isArray(s) ? Object.entries(s as Record<string, unknown>) : [["output", v]];
}

/** The shape of one input's first difference, or null when every stage agrees. */
export function compareStages(input: number, oldStages: Array<[string, unknown]>, newStages: Array<[string, unknown]>): Shape | null {
  const o = new Map(oldStages), n = new Map(newStages);
  // A crash on either side is the first thing that differs, whatever stages the other side printed.
  const names = [...new Set([...oldStages.map(([k]) => k), ...newStages.map(([k]) => k)])];
  for (const stage of names.includes("exit") ? ["exit", ...names.filter((k) => k !== "exit")] : names) {
    const d = firstDiff(o.get(stage), n.get(stage));
    if (!d) continue;
    const ca = d.a === undefined ? "" : canon(d.a), cb = d.b === undefined ? "" : canon(d.b);
    let at: number | null = null;
    if (typeof d.a === "string" && typeof d.b === "string") { at = 0; while (at < ca.length && ca[at] === cb[at]) at++; }
    return { input, stage, path: d.path, kind: d.kind, oldLen: ca.length, newLen: cb.length, firstDiffAt: at };
  }
  return null;
}

export const fingerprintOf = (s: Pick<Shape, "stage" | "path" | "kind">) => `${s.stage}|${s.path.replace(/\[\d+\]/g, "[*]")}|${s.kind}`;

const pickPath = (v: unknown, path?: string) => (path ? path.split(".").reduce<unknown>((x, k) => (x && typeof x === "object" ? (x as Record<string, unknown>)[k] : undefined), v) : v);

function loadInputs(spec: DiffSpec, specDir: string): unknown[] | string {
  const i = spec.inputs;
  if (i?.file) {
    const p = resolve(specDir, i.file);
    if (!existsSync(p)) return `input file not found: ${i.file}`;
    return readFileSync(p, "utf8").split("\n").filter((l) => l.trim()).map((l) => pickPath(JSON.parse(l), i.pick));
  }
  if (i?.replay) {
    const { streams, days = 7, limit = 200 } = i.replay;
    if (!Array.isArray(streams) || !streams.length) return "replay.streams names no stream";
    const since = Date.now() - days * 86_400_000;
    const rows = scan({ streams, fromDate: new Date(since).toISOString().slice(0, 10) }).rows.filter((r) => Date.parse(r.ts) >= since).slice(-limit);
    return rows.map((r) => {
      const data = r.data ?? (r.obj ? (() => { const t = objectText(r.obj!); return t === null ? null : JSON.parse(t); })() : null);
      return pickPath({ ...r, data }, i.pick ?? "data");
    });
  }
  return "inputs names neither file nor replay";
}

const validCmd = (c: unknown): c is string[] => Array.isArray(c) && c.length > 0 && c.every((x) => typeof x === "string" && x.length > 0);

/** The committed tree at `ref` (optionally only `paths`), exported with git archive into a temp dir; node_modules is linked from the repo. */
function exportRef(root: string, ref: string, paths: string[] | undefined): { dir: string } | { error: string } {
  const dir = mkdtempSync(join(tmpdir(), "differential-")), tar = join(dir, ".ref.tar");
  const a = spawnSync("git", ["archive", "--format=tar", "-o", tar, ref, ...(paths ?? [])], { cwd: root, encoding: "utf8" });
  if (a.status !== 0) { rmSync(dir, { recursive: true, force: true }); return { error: `git archive ${ref} failed: ${String(a.stderr).trim().slice(0, 200)}` }; }
  const x = spawnSync("tar", ["-xf", tar, "-C", dir], { encoding: "utf8" });
  rmSync(tar, { force: true });
  if (x.status !== 0) { rmSync(dir, { recursive: true, force: true }); return { error: "tar extract failed" }; }
  if (existsSync(join(root, "node_modules")) && !existsSync(join(dir, "node_modules"))) symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  return { dir };
}

export function runDifferential(spec: DiffSpec, specDir: string, opts: { onCrash?: (side: "old" | "new", stderr: string) => void } = {}): DiffOutcome {
  if (!validCmd(spec.old?.cmd) || !validCmd(spec.new?.cmd)) return { ok: false, unavailable: "old.cmd and new.cmd must each be a non-empty array of strings" };
  if (!spec.old.ref && canon(spec.old.cmd) === canon(spec.new.cmd)) return { ok: false, unavailable: "old and new are the same command with no old.ref; nothing differs" };
  const threshold = spec.threshold ?? 1;
  if (!(threshold > 0 && threshold <= 1)) return { ok: false, unavailable: "threshold is a number in (0, 1]" };
  let inputs: unknown[] | string;
  try { inputs = loadInputs(spec, specDir); } catch (e) { return { ok: false, unavailable: `inputs unreadable: ${(e as Error).message.slice(0, 200)}` }; }
  if (typeof inputs === "string") return { ok: false, unavailable: inputs };
  if (!inputs.length) return { ok: false, unavailable: "no inputs to compare" };
  const cwd = resolve(specDir, spec.cwd ?? ".");
  let oldCwd = cwd, cleanup: string | null = null;
  if (spec.old.ref) {
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
    if (top.status !== 0) return { ok: false, unavailable: "old.ref needs cwd inside a git repository" };
    const root = String(top.stdout).trim(), ex = exportRef(root, spec.old.ref, spec.old.paths);
    if ("error" in ex) return { ok: false, unavailable: ex.error };
    cleanup = ex.dir; oldCwd = join(ex.dir, relative(root, cwd));
  }
  let crashed = false;
  const run = (name: "old" | "new", side: Side, at: string, input: unknown) => {
    const r = spawnSync(side.cmd[0]!, side.cmd.slice(1), { cwd: at, input: JSON.stringify(input), encoding: "utf8", timeout: spec.timeoutMs ?? 20_000, maxBuffer: 64 << 20 });
    // The first crash only, and only to a caller that asked: stderr can carry input text, so it never enters the report.
    if (r.status !== 0 && !crashed && opts.onCrash) { crashed = true; opts.onCrash(name, String(r.stderr ?? r.error ?? "").slice(-800)); }
    return r;
  };
  const intended = new Set(spec.intended ?? []), groups = new Map<string, Group>();
  let matched = 0, intendedCount = 0;
  try {
    inputs.forEach((input, i) => {
      const s = compareStages(i, stagesOf(run("old", spec.old, oldCwd, input)), stagesOf(run("new", spec.new, cwd, input)));
      if (!s) { matched++; return; }
      const fp = fingerprintOf(s), isIntended = intended.has(fp);
      if (isIntended) intendedCount++;
      const g = groups.get(fp);
      if (g) g.count++; else groups.set(fp, { fingerprint: fp, count: 1, intended: isIntended, example: s });
    });
  } finally { if (cleanup) rmSync(cleanup, { recursive: true, force: true }); }
  const total = inputs.length, agreeRate = (matched + intendedCount) / total;
  return { ok: true, report: { total, matched, intended: intendedCount, unexplained: total - matched - intendedCount, matchRate: matched / total, agreeRate, threshold, pass: agreeRate >= threshold, groups: [...groups.values()].sort((a, b) => b.count - a.count) } };
}

export function formatReport(r: DiffReport): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
  const lines = [`Differential: ${r.matched + r.intended} of ${r.total} agree (${pct(r.agreeRate)}, threshold ${pct(r.threshold)}); ${r.groups.length} kind${r.groups.length === 1 ? "" : "s"} of difference, ${r.unexplained} unexplained. ${r.pass ? "PASS" : "FAIL"}`];
  for (const g of r.groups) lines.push(`  ${String(g.count).padStart(6)}× ${g.fingerprint}${g.intended ? "  (intended)" : ""}  e.g. input ${g.example.input}: old ${g.example.oldLen} chars, new ${g.example.newLen}${g.example.firstDiffAt !== null ? `, first differs at ${g.example.firstDiffAt}` : ""}`);
  return lines.join("\n");
}

if (import.meta.main) {
  const [cmd, specPath, ...rest] = process.argv.slice(2);
  if (cmd !== "run" || !specPath) { console.error("usage: bun LIFEOS/ASSAY/Differential.ts run <spec.json> [--json] [--debug]"); process.exit(2); }
  let spec: DiffSpec;
  try { spec = JSON.parse(readFileSync(specPath, "utf8")); } catch (e) { console.error(`spec unreadable: ${(e as Error).message}`); process.exit(2); }
  // --debug prints the first crashing side's stderr, which can carry input text: for a person at a terminal, never in an ISA row.
  const o = runDifferential(spec, dirname(resolve(specPath)), rest.includes("--debug") ? { onCrash: (side, err) => console.error(`first crash (${side}):\n${err}`) } : {});
  if (!o.ok) { console.error(`verifier unavailable: ${o.unavailable}`); process.exit(2); }
  console.log(rest.includes("--json") ? JSON.stringify(o.report, null, 2) : formatReport(o.report));
  process.exit(o.report.pass ? 0 : 1);
}
