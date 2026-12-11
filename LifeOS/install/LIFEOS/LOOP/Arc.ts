/**
 * Arc — the Loop's weekly speed: direction (Loop ISA ISC-19.2, 26, 49, 50).
 *
 * The daily reconcile already computes the pursuit graph (`LIFEOS/IDEALSTATE/Pursuit.ts`); the arc
 * reads it once a week and gives every ideal-state row one move:
 *
 *   pursued, sensed            → let be
 *   pursued, no sensor         → upgrade "needs a sensor"
 *   declined                   → let be
 *   stalled                    → upgrade "pursuit stopped running"
 *   unpursued, proposal open   → let be "proposal waiting"
 *   unpursued, nothing open    → upgrade "needs a pursuit"
 *
 * and every standing condition whose threat signal nothing measures gets an upgrade naming the
 * missing sensor (ISC-26: "nothing knows when you last ate").
 *
 * Migration, like the weeks speed: `ideal-recommend` still makes the proposals, so arc rows are info
 * and record-only. A row is written only when its move changes (derived memory
 * `MEMORY/STATE/loop/arc-last.json`), so an unchanged row does not produce another weekly entry.
 *
 * @version 0.0.3.0
 */
import { join } from "node:path";
import type { EventInput } from "../REPLAY/lib/event";
import type { ReconcileReport } from "../IDEALSTATE/Reconcile";
import type { PursuitRow } from "../IDEALSTATE/Pursuit";
import type { Rec } from "../IDEALSTATE/Recommend";
import type { Condition } from "./Conditions";
import { guarded, loadConditions, loadConfig, realWriter, type Writer } from "./Tick";
import { accepted, fileMemory, STALE_HOURS, WITHHELD, type Memory } from "./Weeks";

export type ArcMove = { speed: "arc"; rowId: string; kind: "let-be" | "upgrade"; reason: string; text: string; condition?: true };

/** A row's own words, plain and short, for a proposal the principal can answer with a y. */
export const plain = (t: string) => { const p = t.replace(/\*\*/g, "").replace(/\s+/g, " ").trim(); return p.length > 100 ? `${p.slice(0, 99)}…` : p; };

/** The rows Pursuit itself counts (Pursuit.summarize): every target, every active goal. North stars and closed goals have nothing to pursue. */
export const inScope = (p: PursuitRow | null | undefined): p is PursuitRow => !!p && typeof p === "object" && (p.type === "target" || (p.type === "goal" && p.status === "active"));

export function arcMoves(input: { pursuit: PursuitRow[]; recs: Rec[]; conditions: Condition[]; sensors: string[]; labels?: Record<string, string> }): ArcMove[] {
  const name = (id: string) => (input.labels?.[id] ? `\u201c${plain(input.labels[id]!)}\u201d (${id})` : id);
  const open = new Map(input.recs.filter((r) => r.kind === "build" && r.status === "open" && r.serves).map((r) => [r.serves!, r.id] as const));
  const out: ArcMove[] = [];
  const move = (rowId: string, kind: ArcMove["kind"], reason: string, text: string, condition = false) => out.push({ speed: "arc", rowId, kind, reason, text, ...(condition ? { condition: true as const } : {}) });
  for (const p of input.pursuit) {
    if (!inScope(p)) continue;
    if (p.state === "declined") move(p.id, "let-be", "declined", `${p.id} is declined${p.reason ? `: ${p.reason}` : ""}.`);
    else if (p.state === "stalled") move(p.id, "upgrade", "pursuit stopped running", `The pursuit of ${name(p.id)} stopped running.`);
    else if (p.state === "unpursued") {
      const rec = open.get(p.id);
      if (rec) move(p.id, "let-be", `proposal waiting: ${rec}`, `${p.id} has a pursuit proposal waiting for a yes.`);
      else move(p.id, "upgrade", "needs a pursuit", `Nothing pursues ${name(p.id)}, in ${p.file} § ${p.section}.`);
    } else if (p.type === "target" && !p.sensed) move(p.id, "upgrade", "needs a sensor", `Nothing measures ${name(p.id)}, so the Loop cannot see it move.`);
    else move(p.id, "let-be", "pursued", `${p.id} is pursued.`);
  }
  for (const c of input.conditions) {
    if (input.sensors.includes(c.threat.signal)) move(c.id, "let-be", "measured", `${c.threat.signal} is measured for ${c.label}.`);
    else move(c.id, "upgrade", "needs a sensor", `Nothing measures ${c.threat.signal} yet, so the ${c.label} condition (${c.id}) can only ask.`, true);
  }
  return out;
}

export function planArc(moves: ArcMove[], now: string): EventInput[] {
  return moves.map((m): EventInput => ({
    source: "loop", ts: now, kind: "life", severity: "info",
    title: m.kind === "upgrade" ? "Ideal-state row needs a move" : "Ideal-state row let be",
    summary: m.text.slice(0, 500),
    privacy_class: "personal",
    dedup_key: `loop:arc:${m.rowId}:${m.kind}:${m.reason.replace(/[^a-z0-9]+/gi, "-").slice(0, 40)}:${now.slice(0, 10)}`,
    meta: { speed: "arc", move: m.kind, row: m.rowId, reason: m.reason.slice(0, 200) },
  })).map((e) => (accepted(e) ? e : { ...e, summary: WITHHELD, meta: { ...e.meta, reason: WITHHELD } }));
}

// ── Filing: a few upgrade moves become proposals in the Upgrades queue (ISC-25, 25.1, 26, 52) ──

/** At most this many Loop proposals wait for the principal's yes at once (HillClimbing § 13: attention is the scarce resource). */
export const PROPOSAL_BUDGET = 3;
/** Most direct first: a sensor makes a gap visible, a stalled pursuit already had a yes, a new pursuit is the biggest ask. */
const RANK: Record<string, number> = { "needs a sensor": 0, "pursuit stopped running": 1, "needs a pursuit": 2 };
const RECOMMEND: Record<string, (id: string) => string> = {
  "needs a sensor": (id) => `Add a sensor for ${id}: name what would measure it (a file the evidence gather writes, an app reading, or a question the Loop asks), then bind it so the Loop sees the gap move.`,
  "pursuit stopped running": (id) => `Restart or replace the pursuit that serves ${id}, or decline the row with a reason.`,
  "needs a pursuit": (id) => `Name one pursuit for ${id} (a workflow, an ISA, or a well-timed prompt to the principal), or decline the row with a reason.`,
};
export type ProposalInput = { source: "loop"; serves: string; claim: string; current_state: string; recommendation: string; target_surface: string; confidence: number };
/**
 * `open` is how many Loop proposals are in flight (waiting for a yes, or accepted and waiting on work);
 * `inFlight` is the rows they serve, so a row never has two proposals at once, however it is reworded.
 */
export type Filer = { open: number; inFlight?: Set<string>; file: (input: ProposalInput) => { created: boolean; id: string; reason?: string } };

/** A condition's missing sensor comes first: it blocks the hours speed, where a nudge is worth most. */
const rank = (m: ArcMove) => (m.condition ? -1 : RANK[m.reason]!);

/**
 * File the most direct upgrade moves until the open budget is full. A row already in flight is skipped;
 * a duplicate claim the store holds costs nothing (a rejected claim stays rejected until the row's words or
 * reason change); a store fault costs that one proposal, never the rest.
 */
export function fileArc(moves: ArcMove[], filer: Filer): { filed: string[]; problems: string[] } {
  const room = Math.max(0, PROPOSAL_BUDGET - filer.open);
  const busy = new Set(filer.inFlight ?? []);
  const filed: string[] = [], problems: string[] = [];
  const queue = moves.filter((m) => m.kind === "upgrade" && m.reason in RANK).map((m, i) => ({ m, i })).sort((a, b) => rank(a.m) - rank(b.m) || a.i - b.i).map((x) => x.m);
  for (const m of queue) {
    if (filed.length >= room) break;
    if (busy.has(m.rowId)) continue;
    try {
      const r = filer.file({ source: "loop", serves: m.rowId, claim: m.text, current_state: m.text, recommendation: RECOMMEND[m.reason]!(m.rowId), target_surface: "context", confidence: 0.6 });
      if (r.created) { filed.push(r.id); busy.add(m.rowId); }
      else if (r.reason !== "duplicate") problems.push(`proposal refused for ${m.rowId}: ${r.reason ?? "unknown"}`);
    } catch (e) { problems.push(`proposal not filed for ${m.rowId}: ${msg(e)}`); }
  }
  return { filed, problems };
}

/** The real queue: expire ignored proposals first, then count what the Loop has in flight. */
export function storeFiler(): Filer & { inFlight: Set<string> } {
  const u = require("../TOOLS/Upgrades") as typeof import("../TOOLS/Upgrades");
  u.expireSweep();
  const mine = u.listUpgrades().filter((r) => r.source === "loop" && (r.status === "recommended" || r.status === "accepted"));
  return { open: mine.length, inFlight: new Set(mine.map((r) => r.serves).filter((s): s is string => !!s)), file: (i) => u.addUpgrade(i) };
}

export type ArcResult = { now: string; rows: number; moves: number; upgrades: number; written: number; skipped: number; filed: number; problems: string[] };

type ArcOptions = { now?: Date; report?: ReconcileReport | null; recs?: Rec[]; conditions?: Condition[]; sensors?: string[]; writer?: Writer; memory?: Memory; filer?: Filer | null };
const ephemeral = (): Memory => { let last: Record<string, string> = {}; return { load: () => ({ ...last }), save: (m) => { last = { ...m }; } }; };
const msg = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0] : String(e)).slice(0, 160);

/** One arc run. Inputs, writer and memory are injectable; an injected writer gets an in-memory memory. */
export function arc(opts: ArcOptions = {}): ArcResult {
  const nowDate = opts.now ?? new Date();
  const now = nowDate.toISOString();
  const problems: string[] = [];
  let report = opts.report;
  if (report === undefined) {
    try { const { readJson, statePath } = require("../IDEALSTATE/Store") as typeof import("../IDEALSTATE/Store"); report = readJson<ReconcileReport | null>(statePath("reconcile.json"), null); }
    catch (e) { problems.push(`reconcile report unreadable: ${msg(e)}`); report = null; }
  }
  let pursuit: PursuitRow[] = [];
  if (!report) { if (!problems.length) problems.push("no reconcile report yet"); }
  else if (Date.parse(report.generated_at ?? "") < nowDate.getTime() - STALE_HOURS * 3_600_000 || !Number.isFinite(Date.parse(report.generated_at ?? ""))) problems.push(`reconcile report stale: generated ${report.generated_at ?? "never"}`);
  else if (!Array.isArray(report.pursuit)) problems.push("no pursuit graph in the reconcile report");
  else {
    const bad = report.pursuit.filter((p) => !p || typeof p !== "object" || typeof (p as PursuitRow).id !== "string").length;
    if (bad) problems.push(`${bad} malformed pursuit entr${bad === 1 ? "y" : "ies"} skipped`);
    pursuit = report.pursuit.filter((p) => !!p && typeof p === "object" && typeof (p as PursuitRow).id === "string");
  }
  let recs = opts.recs;
  if (!recs) { try { recs = (require("../IDEALSTATE/Recommend") as typeof import("../IDEALSTATE/Recommend")).loadStore().recs; } catch (e) { problems.push(`proposals unreadable: ${msg(e)}`); recs = []; } }
  const conditions = opts.conditions ?? loadConditions(undefined, problems);
  const sensors = opts.sensors ?? loadConfig(undefined, problems).sensors ?? [];
  let labels: Record<string, string> = {};
  try { labels = Object.fromEntries((require("../IDEALSTATE/Rows") as typeof import("../IDEALSTATE/Rows")).allRows().filter((r) => r.id).map((r) => [r.id!, r.text])); } catch (e) { problems.push(`row words unreadable: ${msg(e)}`); }
  const moves = arcMoves({ pursuit, recs, conditions, sensors, labels });
  const writer = guarded(() => opts.writer ?? realWriter(1));
  const memory = opts.memory ?? (opts.writer ? ephemeral() : fileMemory(join(import.meta.dir, "..", "MEMORY", "STATE", "loop", "arc-last.json")));
  const last = memory.load();
  let written = 0, skipped = 0;
  for (const e of planArc(moves, now)) {
    const row = String(e.meta?.row), state = `${e.meta?.move}|${e.meta?.reason}`;
    if (last[row] === state) { skipped++; continue; }
    const r: { ok: boolean; skipped?: boolean; error?: string } = writer.once(e);
    if (!r.ok) { problems.push(`refused: ${row}${r.error ? ` (${r.error})` : ""}`); continue; }
    last[row] = state;
    if (r.skipped) skipped++; else written++;
  }
  try { memory.save(last); } catch (e) { problems.push(`memory unwritable: ${msg(e)}`); }
  const upgrades = moves.filter((m) => m.kind === "upgrade").length;
  // Filing touches the real queue only on a real run: an injected writer means a test, and a test files only through an injected filer.
  let filed = 0;
  try {
    const filer = opts.filer !== undefined ? opts.filer : opts.writer ? null : storeFiler();
    if (filer) { const f = fileArc(moves, filer); filed = f.filed.length; problems.push(...f.problems); }
  } catch (e) { problems.push(`proposals not filed: ${msg(e)}`); }
  const beat: EventInput = { source: "loop", ts: now, kind: "infra", severity: problems.length ? "medium" : "info", title: "Loop arc run", summary: `${moves.length} row(s), ${upgrades} needing a move, ${written} written, ${skipped} unchanged, ${problems.length} problem(s)${problems.length ? `: ${problems[0]}` : ""}`.slice(0, 300), privacy_class: "personal", dedup_key: `loop:arc-run:${now}`, meta: { speed: "arc", rows: pursuit.length + conditions.length, moves: moves.length, upgrades, written, skipped, filed } };
  if (!writer.always(beat).ok) problems.push("heartbeat refused");
  return { now, rows: pursuit.length + conditions.length, moves: moves.length, upgrades, written, skipped, filed, problems };
}
