"use client";

/**
 * Review drawn as marks (Pulse ISA ISC-1050): what waits in the queue by source, age, expiry and confidence, and what
 * was decided (applied items by how their watch reads, watch outcomes, closed and expired items) in theme colours.
 * Every function here is pure or a presentational component over the /api/review payload.
 */

import type { ReactNode } from "react";
import { tint } from "@/app/work/workPalette";
import { SERIES } from "@/lib/halo-series";
import { BAD, BarRow, Donut, GOOD, Legend, QUIET, SegmentBar, WARN, fmt, type Part } from "@/app/atlas/atlasMarks";
import { readerText } from "@/lib/plain-text";

export { readerText };

/** Keys whose values are identifiers, dates or literal patches, never cleaned. */
const RAW_KEYS = new Set(["id", "ledger_id", "key", "created", "closed_at", "ts", "cut", "decided", "rank_as_of", "proposed_patch", "source", "status", "kind", "fix_type", "verdict_kind", "outcome", "class", "rule", "metric", "generator", "month", "date"]);

/** A copy of a payload with every display string run through readerText; identifiers, dates and patches stay as sent. Pure. */
export function cleanForReader<T>(v: T, key = ""): T {
  if (typeof v === "string") return (RAW_KEYS.has(key) ? v : readerText(v)) as T;
  if (Array.isArray(v)) return v.map((x) => cleanForReader(x, key)) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = RAW_KEYS.has(k) && typeof x !== "object" ? x : cleanForReader(x, k);
    return out as T;
  }
  return v;
}

const DAY = 86_400_000;
export const AGE_EDGES: Array<{ key: string; label: string; max: number; color: string }> = [
  { key: "d1", label: "today", max: 1, color: SERIES[2]! },
  { key: "w1", label: "this week", max: 7, color: SERIES[1]! },
  { key: "m1", label: "1–4 weeks", max: 30, color: SERIES[4]! },
  { key: "m3", label: "1–3 months", max: 90, color: SERIES[5]! },
  { key: "old", label: "older", max: Infinity, color: "var(--warn)" },
];

/** Items counted by how long ago they were created, newest first. Pure. */
export function ageParts(items: ReadonlyArray<{ created: string }>, now: number): Part[] {
  const n = AGE_EDGES.map((e) => ({ key: e.key, label: e.label, value: 0, color: e.color }));
  for (const it of items) {
    const t = Date.parse(it.created);
    if (Number.isNaN(t)) continue;
    const d = (now - t) / DAY;
    const i = AGE_EDGES.findIndex((e) => d < e.max);
    n[i < 0 ? n.length - 1 : i]!.value++;
  }
  return n;
}

/** Queue items by how soon they expire: within a week, within a month, later, never. Pure. */
export function expiryParts(items: ReadonlyArray<{ expires_in_days?: number | null }>): Part[] {
  const p: Part[] = [
    { key: "week", label: "expire within 7 days", value: 0, color: BAD },
    { key: "month", label: "within 30 days", value: 0, color: WARN },
    { key: "later", label: "later", value: 0, color: SERIES[1]! },
    { key: "never", label: "no expiry", value: 0, color: QUIET },
  ];
  for (const it of items) {
    const d = it.expires_in_days;
    p[d === null || d === undefined ? 3 : d < 7 ? 0 : d < 30 ? 1 : 2]!.value++;
  }
  return p;
}

/** Queue items by the confidence the filer gave, in tenths from 50% up. Pure. */
export function confidenceParts(items: ReadonlyArray<{ confidence?: number | null }>): Part[] {
  const steps = [0.5, 0.6, 0.7, 0.8, 0.9];
  const p: Part[] = steps.map((s, i) => ({ key: "c" + s, label: Math.round(s * 100) + "%", value: 0, color: SERIES[[5, 4, 3, 1, 2][i]!]! }));
  const low: Part = { key: "low", label: "under 50%", value: 0, color: QUIET };
  for (const it of items) {
    const c = it.confidence;
    if (c === null || c === undefined) continue;
    if (c < 0.5) { low.value++; continue; }
    p[Math.min(4, Math.floor(Math.round(c * 100) / 10) - 5)]!.value++;
  }
  return low.value > 0 ? [low, ...p] : p;
}

export const OUTCOME_COLOR: Record<string, string> = {
  helped: GOOD, worse: BAD, unclear: SERIES[3]!, overdue: WARN, "too-early": SERIES[4]!, "never-measured": QUIET, "no-watch-yet": SERIES[1]!,
};
export const OUTCOME_WORD: Record<string, string> = {
  helped: "helped", worse: "made it worse", unclear: "unclear", overdue: "reading overdue", "too-early": "too early to read", "never-measured": "never measured", "no-watch-yet": "no watch yet",
};
const OUTCOME_ORDER = ["helped", "worse", "unclear", "overdue", "too-early", "no-watch-yet", "never-measured"];

/** Counts of a kind field as parts in the outcome order, unknown kinds last in the quiet tone. Pure. */
export function outcomeParts(items: ReadonlyArray<{ kind: string | null | undefined }>): Part[] {
  const m = new Map<string, number>();
  for (const it of items) { const k = it.kind || "unknown"; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m.entries()]
    .sort((a, b) => (OUTCOME_ORDER.indexOf(a[0]) + 1 || 99) - (OUTCOME_ORDER.indexOf(b[0]) + 1 || 99))
    .map(([k, v]) => ({ key: k, label: OUTCOME_WORD[k] ?? k.replace(/[-_]/g, " "), value: v, color: OUTCOME_COLOR[k] ?? QUIET }));
}

/** Rows by a field, largest first, each in a series colour. Pure. */
export function countRows<T>(items: readonly T[], by: (t: T) => string): Array<{ key: string; value: number; color: string }> {
  const m = new Map<string, number>();
  for (const it of items) { const k = by(it) || "unknown"; m.set(k, (m.get(k) ?? 0) + 1); }
  return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([key, value], i) => ({ key, value, color: SERIES[i % SERIES.length]! }));
}

/** The height in px a column of this count draws at: in proportion to the largest, never under a sliver while it has any. Pure. */
export function columnHeight(value: number, max: number, height: number): number {
  if (!(value > 0)) return 0;
  return Math.max(4, Math.round((value / Math.max(1, max)) * height));
}

/**
 * Upright columns, one per part, each as tall as its count against the largest, standing on one baseline with its count
 * just above it and its label below. No box the full height behind them, so a small count reads small.
 */
export function Columns({ parts, name, label, height = 96 }: { parts: Part[]; name: string; label: string; height?: number }) {
  const max = Math.max(1, ...parts.map((p) => p.value));
  const cols = { gridTemplateColumns: "repeat(" + parts.length + ", minmax(0, 1fr))" };
  return (
    <div data-columns={name} role="img" aria-label={label + ": " + parts.map((p) => p.label + " " + p.value).join(", ")} className="flex flex-col gap-1 min-w-0">
      <div className="grid gap-2 items-end min-w-0 border-b border-line-2" style={{ ...cols, height: height + 22 }}>
        {parts.map((p) => (
          <div key={p.key} data-column={p.key} className="flex flex-col items-stretch justify-end gap-1 min-w-0 h-full" title={p.label + ": " + fmt(p.value)}>
            <span className="font-mono text-[12.5px] text-center tabular-nums leading-none" style={{ color: p.value ? p.color : "var(--pewter)" }}>{fmt(p.value)}</span>
            <span className="block rounded-t-[4px]" style={{ height: columnHeight(p.value, max, height), background: "linear-gradient(180deg, " + p.color + ", " + tint(p.color, 45) + ")", boxShadow: "inset 0 1px 0 " + tint(p.color, 90) }} />
          </div>
        ))}
      </div>
      <div className="grid gap-2 min-w-0" style={cols}>
        {parts.map((p) => <span key={p.key} className="text-[12px] font-semibold text-pewter text-center leading-tight break-words">{p.label}</span>)}
      </div>
    </div>
  );
}

/** Words for a source key ("assay-miss" as "assay miss"). */
export const sourceWord = (s: string) => (s === "algo-run" ? "/algo" : s === "directive" ? "you said" : s === "coach" ? "coaching" : s === "upgrade-skill" ? "upgrade scan" : s === "hillclimb" ? "hill climb" : s.replace(/[-_]/g, " "));

/** The queue by where it came from: one bar per source, the chosen one lit; a click filters the list below. */
export function SourceBars({ rows, active, onPick, total, word = sourceWord }: { rows: Array<{ key: string; value: number; color: string }>; active: string; onPick: (k: string) => void; total: number; word?: (k: string) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <div data-source-bars className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 min-w-0">
      {rows.map((r) => (
        <div key={r.key} className={"min-w-0 rounded " + (active === r.key ? "bg-[color:var(--surface-1)]" : "")} style={active === r.key ? { boxShadow: "inset 2px 0 0 " + r.color } : undefined}>
          <BarRow label={word(r.key)} value={r.value} max={max} color={r.color} title={word(r.key) + ": " + r.value + " of " + total + (active === r.key ? " (showing below; click again for all)" : " (click to show only these below)")} onClick={() => onPick(active === r.key ? "all" : r.key)} />
        </div>
      ))}
    </div>
  );
}

/** A whole as a donut beside its legend, the total in the middle. */
export function DonutKey({ parts, name, label, centre, sub, size = 132, children }: { parts: Part[]; name: string; label: string; centre: ReactNode; sub?: ReactNode; size?: number; children?: ReactNode }) {
  return (
    <div className="flex flex-col sm:flex-row items-center sm:items-center gap-5 min-w-0">
      <Donut parts={parts} name={name} label={label} centre={centre} sub={sub} size={size} />
      <div className="flex flex-col gap-1.5 min-w-0 flex-1 w-full">
        {parts.map((p) => (
          <div key={p.key} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] min-w-0">
            <span aria-hidden className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: p.color }} />
            <span className="text-bone min-w-0 break-words">{p.label}</span>
            <span className="font-mono text-[12.5px] tabular-nums" style={{ color: p.value ? p.color : "var(--pewter)" }}>{fmt(p.value)}</span>
          </div>
        ))}
        {children}
      </div>
    </div>
  );
}

/** Each instrument as a small tile in its state's tone: ok in the good tone, stale or failing in warning or alarm. */
export function InstrumentTiles({ health }: { health: Record<string, string> }) {
  const tone = (s: string) => (s === "ok" ? GOOD : s === "never" ? QUIET : s === "stale" ? WARN : BAD);
  const entries = Object.entries(health).sort((a, b) => (a[1] === "ok" ? 1 : 0) - (b[1] === "ok" ? 1 : 0));
  return (
    <div data-instrument-tiles className="grid grid-cols-2 sm:grid-cols-3 gap-1.5 min-w-0">
      {entries.map(([id, s]) => (
        <div key={id} title={id.replace(/-/g, " ") + ": " + s} className="min-w-0 rounded-md px-2 py-1 flex items-center gap-1.5" style={{ background: tint(tone(s), 9), boxShadow: "inset 0 0 0 1px " + tint(tone(s), 22) }}>
          <span aria-hidden className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: tone(s) }} />
          <span className="text-[12px] leading-tight font-semibold text-bone break-words min-w-0">{id.replace(/-/g, " ")}</span>
          {s !== "ok" && <span className="ml-auto font-mono text-[11.5px] shrink-0" style={{ color: tone(s) }}>{s}</span>}
        </div>
      ))}
    </div>
  );
}

export { Legend, SegmentBar };

/** The thin coloured line along a panel's top edge and its tint, so each section reads in its own colour. */
export function accentStyle(c: string) {
  return { backgroundImage: "linear-gradient(160deg, " + tint(c, 8) + ", transparent 50%)", boxShadow: "inset 0 0 0 1px " + tint(c, 18) };
}
export function AccentLine({ color }: { color: string }) {
  return <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px] pointer-events-none" style={{ background: "linear-gradient(90deg, " + color + ", " + tint(color, 0) + ")" }} />;
}

export interface ScoreRow { generator: string; recommended: number; accepted: number; applied: number; verified: number; hit_rate: number | null; brier: number | null }
const STAGES: Array<{ k: "recommended" | "accepted" | "applied" | "verified"; label: string; color: string }> = [
  { k: "recommended", label: "recommended", color: SERIES[1]! },
  { k: "accepted", label: "accepted", color: SERIES[3]! },
  { k: "applied", label: "applied", color: SERIES[5]! },
  { k: "verified", label: "verified", color: GOOD },
];

/**
 * The month's scorecard as a funnel per generator: how many it recommended, and of those how many were accepted,
 * applied and verified, as nested bars against the busiest generator, with its hit rate and Brier score beside.
 */
export function ScoreRows({ rows, pct, num, label = (g) => g }: { rows: readonly ScoreRow[]; pct: (n: number | null) => string; num: (n: number | null) => string; label?: (generator: string) => string }) {
  const max = Math.max(1, ...rows.map((r) => r.recommended));
  return (
    <div data-score-rows className="flex flex-col gap-1 min-w-0">
      <Legend parts={STAGES.map((s) => ({ key: s.k, label: s.label, value: rows.reduce((t, r) => t + r[s.k], 0), color: s.color }))} />
      <div className="flex flex-col mt-2 min-w-0">
        {rows.map((r) => (
          <div key={r.generator} className="grid grid-cols-1 sm:grid-cols-[minmax(0,8rem)_minmax(0,1fr)] items-center gap-x-3 gap-y-1 py-1.5 border-b border-line-1 min-w-0">
            <span className="text-[13px] font-semibold text-ash min-w-0 break-words" title={r.generator}>{label(r.generator)}</span>
            <span aria-hidden className="relative h-[9px] rounded-full min-w-0" style={{ background: "var(--lead)" }}>
              {STAGES.map((s) => r[s.k] > 0 && (
                <span key={s.k} className="absolute left-0 top-0 bottom-0 rounded-full" style={{ width: Math.max(2, (r[s.k] / max) * 100) + "%", background: s.k === "recommended" ? tint(s.color, 45) : s.color }} />
              ))}
            </span>
            {/* each count says what it counts, and the forecast score says what it is, in words (Pulse ISA F67) */}
            <span className="sm:col-start-2 flex flex-wrap gap-x-2 gap-y-0.5 text-[12px] tabular-nums text-pewter min-w-0"
              title={"Hit rate: the share of its scored predictions that came true. Forecast error (a Brier score): how far its stated odds were from what happened, 0 is perfect."}>
              {STAGES.map((s) => <span key={s.k} className="whitespace-nowrap"><span className="font-mono" style={{ color: r[s.k] ? s.color : undefined }}>{r[s.k]}</span> {s.label}</span>)}
              <span className="whitespace-nowrap text-bone">hit rate <span className="font-mono">{pct(r.hit_rate)}</span></span>
              <span className="whitespace-nowrap text-bone">forecast error <span className="font-mono">{num(r.brier)}</span></span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
