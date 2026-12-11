/**
 * ReceiptReport.ts — what the receipt store says about where Assay's measurements come from (assay-everywhere ISC-56
 * to ISC-58). `Proof.ts report [--days N] [--json]` prints it.
 *
 *   by_source   receipts per ideal-state source: an ISA, a skill intent, the ask, or none (a reason only), with the
 *               reason-only share and the commonest reasons, so a caller that names nothing shows up by name.
 *   by_intent   every intent with receipts in the window: runs, passes, pass rate, and `saturated` when it passed
 *               every one of at least SATURATION_RUNS runs (Anthropic, Demystifying evals: a suite that never fails
 *               has stopped measuring, so it needs harder cases or a move to the regression set).
 *
 * Read-only. Pure over the receipts it is handed; `readReceipts` is the one store reader.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { receiptDir } from "../../../LIFEOS/TOOLS/lib/ProofReceipt.ts";
import { intentNames } from "./IntentRubric.ts";

export const SATURATION_RUNS = 30;

/** The receipt fields the report reads; everything else is ignored. */
export type ReceiptView = {
  ran_at?: string;
  verdict?: string;
  ideal_state?: { kind?: string; path?: string; reason?: string; source?: string; skill?: string; intent?: string };
};

export type SourceKind = "isa" | "intent" | "ask" | "none" | "unbound";
export type IntentRow = { skill: string; intent: string; path: string; runs: number; passes: number; pass_rate: number; saturated: boolean };
export type ReceiptReport = {
  days: number;
  total: number;
  by_source: Record<SourceKind, number>;
  /** none / total, or null with no receipts. */
  reason_only_share: number | null;
  top_reasons: { reason: string; count: number }[];
  by_intent: IntentRow[];
};

/** Which ideal state a receipt names. A v1 receipt has none at all ("unbound"). */
export function sourceOf(r: ReceiptView): { kind: SourceKind; skill?: string; intent?: string; path?: string } {
  const s = r.ideal_state;
  if (!s || typeof s.kind !== "string") return { kind: "unbound" };
  if (s.kind === "ask") return { kind: "ask" };
  if (s.kind === "none") return { kind: "none" };
  if (s.kind === "isa" && typeof s.path === "string") {
    // Older intent receipts carry no `source`; the path still names the intent.
    const named = s.source === "intent" && s.skill && s.intent ? { skill: s.skill, intent: s.intent } : intentNames(s.path);
    return named ? { kind: "intent", ...named, path: s.path } : { kind: "isa" };
  }
  return { kind: "unbound" };
}

const round = (x: number) => Math.round(x * 1000) / 1000;

export function receiptReport(receipts: ReceiptView[], o: { days: number; now?: Date }): ReceiptReport {
  const now = (o.now ?? new Date()).getTime();
  const from = now - o.days * 86_400_000;
  const by_source: Record<SourceKind, number> = { isa: 0, intent: 0, ask: 0, none: 0, unbound: 0 };
  const reasons = new Map<string, number>();
  const intents = new Map<string, IntentRow>();
  let total = 0;
  for (const r of receipts) {
    const t = Date.parse(r.ran_at ?? "");
    if (!(t >= from && t <= now)) continue;
    // A reference receipt records a file that is not a produced output; it measures nothing.
    if (r.verdict === "reference") continue;
    total++;
    const s = sourceOf(r);
    by_source[s.kind]++;
    if (s.kind === "none") {
      const why = String(r.ideal_state?.reason ?? "").replace(/[0-9a-f]{12,}/g, "…").trim().slice(0, 120) || "(no reason)";
      reasons.set(why, (reasons.get(why) ?? 0) + 1);
    }
    if (s.kind === "intent") {
      const key = `${s.skill}/${s.intent}`;
      const row = intents.get(key) ?? { skill: s.skill!, intent: s.intent!, path: s.path!, runs: 0, passes: 0, pass_rate: 0, saturated: false };
      row.runs++;
      if (r.verdict === "pass") row.passes++;
      intents.set(key, row);
    }
  }
  const by_intent = [...intents.values()].map((x) => ({ ...x, pass_rate: round(x.passes / x.runs), saturated: x.runs >= SATURATION_RUNS && x.passes === x.runs }))
    .sort((a, b) => b.runs - a.runs || a.skill.localeCompare(b.skill) || a.intent.localeCompare(b.intent));
  return {
    days: o.days, total, by_source,
    reason_only_share: total ? round(by_source.none / total) : null,
    top_reasons: [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([reason, count]) => ({ reason, count })),
    by_intent,
  };
}

/** Receipts written in the last `days` days. A file older than the window by mtime is not parsed. */
export function readReceipts(days: number, dir: string = receiptDir(), now = Date.now()): ReceiptView[] {
  const from = now - days * 86_400_000;
  const out: ReceiptView[] = [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(n)) continue;
    const p = join(dir, n);
    try {
      if (statSync(p).mtimeMs < from) continue;
      out.push(JSON.parse(readFileSync(p, "utf8")) as ReceiptView);
    } catch { /* a torn or vanished receipt is skipped */ }
  }
  return out;
}

export function formatReceiptReport(r: ReceiptReport): string {
  const pct = (x: number | null) => (x === null ? "—" : `${(x * 100).toFixed(1)}%`);
  const s = r.by_source;
  const lines = [
    `Receipts, last ${r.days} days: ${r.total}`,
    `  ISA ${s.isa} · intent ${s.intent} · ask ${s.ask} · none ${s.none}${s.unbound ? ` · unbound ${s.unbound}` : ""} (reason only: ${pct(r.reason_only_share)})`,
    ...(r.top_reasons.length ? ["", "Commonest reasons for none:", ...r.top_reasons.map((x) => `  ${x.count}  ${x.reason}`)] : []),
    "",
    r.by_intent.length ? "| intent | runs | pass rate | |" : "No intent receipts in the window.",
    ...(r.by_intent.length ? ["|---|---|---|---|"] : []),
    ...r.by_intent.map((x) => `| ${x.skill}/${x.intent} | ${x.runs} | ${pct(x.pass_rate)} | ${x.saturated ? "saturated" : ""} |`),
  ];
  return lines.join("\n");
}
