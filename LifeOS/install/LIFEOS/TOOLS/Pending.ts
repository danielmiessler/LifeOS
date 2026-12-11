#!/usr/bin/env bun
/**
 * Pending — open criteria across all ISAs, read-only and on demand.
 *
 * Every ISA states its own open criteria; nothing added them up across ISAs.
 * This reads the ISAs Pursuit reads (`<root>/<child>/ISA.md` under Pursuit's
 * isaDirs(): MEMORY/WORK and the LIFEOS system ISAs, or IDEALSTATE_ISA_DIR) and
 * reports per ISA: open, closed and dropped criteria, unchecked `## Remaining Work`
 * items, phase and age. An ISA's backlog is its open criteria plus its unchecked
 * Remaining Work (ISAFormat.md; CheckCompleteness.md): advisory, never a gate.
 *
 * It carries no parser or phase list of its own:
 *   criteria      parseIsaClaimsText + claimsProgress (lib/IsaClaims.ts): leaves only,
 *                 tombstones dropped, the same count the Work board shows
 *   phase         frontmatter + isaPhase (ISAGate.ts), the reader the gate and hook share
 *   closed phase  isaClosed (IDEALSTATE/Pursuit.ts): the ascent cairn bracket plus stopped phases
 *   roots         isaDirs (IDEALSTATE/Pursuit.ts)
 *
 * Advisory findings: closed_with_open_criteria (a closed phase with open work),
 * idle_with_open_criteria (open work, not updated in more than --idle-days), and
 * unreadable. Never writes, no hook, schedule or settings key.
 *
 * Usage:
 *   bun LIFEOS/TOOLS/Pending.ts [--json] [--root DIR]... [--idle-days N]
 * Exit 0 on a completed scan (findings are not failures), 2 on a bad argument.
 *
 * Credit: public PR #2680, @henrique-franze (invited in discussion #2352);
 * re-implemented here on the local parsers, not applied from the diff.
 *
 * @version 1.0.0.0
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isaClosed, isaDirs } from "../IDEALSTATE/Pursuit";
import { frontmatter, isaPhase } from "./ISAGate";
import { claimsProgress, isaBody, parseIsaClaimsText } from "./lib/IsaClaims";
import { expandPath } from "./Paths";

export type PendingConfig = { roots: string[]; idleDays: number };
export type PendingIsa = { path: string; phase: string; open: number; closed: number; dropped: number; remaining: number; updated: string; ageDays: number };
export type AnomalyKind = "closed_with_open_criteria" | "idle_with_open_criteria" | "unreadable";
export type Anomaly = { path: string; kind: AnomalyKind; detail: string };
export type PendingReport = {
  generatedAt: string;
  config: PendingConfig;
  missingRoots: string[];
  totals: { isas: number; open: number; closed: number; dropped: number; remaining: number };
  isas: PendingIsa[];
  anomalies: Anomaly[];
};

export const DEFAULT_IDLE_DAYS = 14;
const DAY_MS = 86_400_000;
const SHOW = 20;

/** Unchecked `- [ ]` items in `## Remaining Work`, which ends at the next `#`/`##` heading or a `---` rule; fenced lines are skipped. */
export function countRemaining(text: string): number {
  let inSection = false;
  let fence: string | null = null;
  let n = 0;
  for (const line of isaBody(text).split(/\r?\n|\r/)) {
    const f = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) { if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length) fence = null; continue; }
    if (f) { fence = f[1]!; continue; }
    if (/^##\s+Remaining Work\b/i.test(line)) { inSection = true; continue; }
    if (/^#{1,2}\s|^---\s*$/.test(line)) { inSection = false; continue; }
    if (inSection && /^\s*- \[ \]/.test(line)) n++;
  }
  return n;
}

/** One ISA's counts from its text. Pure. */
export function countIsa(text: string): { phase: string; updated: string | undefined; open: number; closed: number; dropped: number; remaining: number } {
  const fm = frontmatter(text);
  const { claims } = parseIsaClaimsText(text);
  const { done, total } = claimsProgress(claims);
  return { phase: isaPhase(fm), updated: fm.updated || undefined, open: total - done, closed: done, dropped: claims.filter((c) => c.dropped).length, remaining: countRemaining(text) };
}

/** Every `<root>/<child>/ISA.md`, one level deep like Pursuit's liveIsas, each real file once. */
function discover(roots: string[]): { files: string[]; missingRoots: string[] } {
  const seen = new Set<string>();
  const files: string[] = [];
  const missingRoots: string[] = [];
  for (const root of roots) {
    if (!existsSync(root)) { missingRoots.push(root); continue; }
    let children: string[];
    try { children = readdirSync(root).sort(); } catch { missingRoots.push(root); continue; }
    for (const child of children) {
      const path = join(root, child, "ISA.md");
      if (!existsSync(path)) continue;
      let real = path;
      try { real = realpathSync(path); } catch { /* keep the lexical path */ }
      if (seen.has(real)) continue;
      seen.add(real);
      files.push(path);
    }
  }
  return { files, missingRoots };
}

export function scan(config: PendingConfig, now: Date = new Date()): PendingReport {
  const { files, missingRoots } = discover(config.roots);
  const isas: PendingIsa[] = [];
  const anomalies: Anomaly[] = [];
  for (const path of files) {
    let text: string;
    let mtime: number;
    try { text = readFileSync(path, "utf8"); mtime = statSync(path).mtimeMs; } catch (e) {
      anomalies.push({ path, kind: "unreadable", detail: (e as Error).message.split("\n")[0]! });
      continue;
    }
    const c = countIsa(text);
    const stamp = c.updated && !Number.isNaN(Date.parse(c.updated)) ? Date.parse(c.updated) : mtime;
    const ageDays = Math.max(0, Math.floor((now.getTime() - stamp) / DAY_MS));
    const row: PendingIsa = { path, phase: c.phase, open: c.open, closed: c.closed, dropped: c.dropped, remaining: c.remaining, updated: new Date(stamp).toISOString(), ageDays };
    isas.push(row);
    const work = row.open + row.remaining;
    if (!work) continue;
    const what = `${row.open} open criteria, ${row.remaining} Remaining Work items`;
    if (isaClosed(row.phase)) anomalies.push({ path, kind: "closed_with_open_criteria", detail: `phase ${row.phase}, ${what}` });
    else if (ageDays > config.idleDays) anomalies.push({ path, kind: "idle_with_open_criteria", detail: `not updated in ${ageDays} days, ${what}` });
  }
  const sum = (k: "open" | "closed" | "dropped" | "remaining") => isas.reduce((n, i) => n + i[k], 0);
  return {
    generatedAt: now.toISOString(),
    config,
    missingRoots,
    totals: { isas: isas.length, open: sum("open"), closed: sum("closed"), dropped: sum("dropped"), remaining: sum("remaining") },
    isas,
    anomalies,
  };
}

export function formatHuman(r: PendingReport): string {
  const t = r.totals;
  const out = [`Pending: ${t.isas} ISAs, ${t.open} open criteria, ${t.closed} closed, ${t.dropped} dropped, ${t.remaining} unchecked Remaining Work items`];
  for (const m of r.missingRoots) out.push(`  missing root: ${m}`);
  const withWork = r.isas.filter((i) => i.open + i.remaining > 0).sort((a, b) => b.open + b.remaining - (a.open + a.remaining) || a.path.localeCompare(b.path));
  if (withWork.length) {
    out.push("", `ISAs with open criteria (${withWork.length}):`);
    for (const i of withWork.slice(0, SHOW)) out.push(`  ${String(i.open).padStart(4)} open criteria  ${String(i.remaining).padStart(3)} remaining  ${(i.phase || "unknown").padEnd(10)} ${i.ageDays}d  ${i.path}`);
    if (withWork.length > SHOW) out.push(`  … ${withWork.length - SHOW} more (--json lists every ISA)`);
  }
  for (const kind of ["closed_with_open_criteria", "idle_with_open_criteria", "unreadable"] as const) {
    const list = r.anomalies.filter((a) => a.kind === kind);
    if (!list.length) continue;
    out.push("", `${kind} (${list.length}):`);
    for (const a of list.slice(0, SHOW)) out.push(`  ${a.path}: ${a.detail}`);
    if (list.length > SHOW) out.push(`  … ${list.length - SHOW} more (--json lists them all)`);
  }
  return out.join("\n");
}

export class UsageError extends Error {}

export const USAGE = "Usage: bun LIFEOS/TOOLS/Pending.ts [--json] [--root DIR]... [--idle-days N]\n  Open criteria across all ISAs. Read-only. Default roots are Pursuit's isaDirs().";

export function parseArgs(argv: string[]): { config: PendingConfig; json: boolean; help: boolean } {
  const roots: string[] = [];
  let idleDays = DEFAULT_IDLE_DAYS;
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json") json = true;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--root" || a === "--idle-days") {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new UsageError(`${a} needs a value`);
      if (a === "--root") roots.push(expandPath(v));
      else {
        if (!/^\d+$/.test(v) || Number(v) < 1) throw new UsageError(`--idle-days must be a positive whole number, got "${v}"`);
        idleDays = Number(v);
      }
    } else throw new UsageError(`unknown argument "${a}"`);
  }
  return { config: { roots: roots.length ? roots : isaDirs(), idleDays }, json, help };
}

function main(): void {
  let args: ReturnType<typeof parseArgs>;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`Pending: ${e.message}\n${USAGE}`);
    process.exit(2);
  }
  if (args.help) { console.log(USAGE); return; }
  const report = scan(args.config);
  console.log(args.json ? JSON.stringify(report, null, 2) : formatHuman(report));
}

if (import.meta.main) main();
