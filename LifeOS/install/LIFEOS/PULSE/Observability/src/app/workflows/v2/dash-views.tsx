"use client";

/**
 * Workflows dashboard drawn as marks (Pulse ISA ISC-1086): every workflow's health and runtime, what is failing now,
 * and what runs next, in theme colours. Pure functions plus presentational components over the inventory the page
 * already loaded; nothing here reads the API.
 */

import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { BAD, GOOD, QUIET, WARN, fmt, type Part } from "@/app/atlas/atlasMarks";
import type { Health, WorkflowRecord } from "../shared";
import type { ActivityRow } from "./api";

export const HEALTH_TONE: Record<Health, string> = { fail: BAD, warn: WARN, ok: GOOD, unknown: QUIET, "on-demand": SERIES[1]!, off: "var(--lead)" };
const HEALTH_WORD: Record<Health, string> = { fail: "failing", warn: "open finding", ok: "last run ok", unknown: "status unknown", "on-demand": "on demand", off: "disabled" };

/** Workflows by health, in the order a reader acts on them. Pure. */
export function healthParts(rows: readonly WorkflowRecord[], healthMap: ReadonlyMap<string, Health>): Part[] {
  const order: Health[] = ["fail", "warn", "unknown", "ok", "on-demand", "off"];
  const n = new Map<Health, number>();
  for (const r of rows) { const h = healthMap.get(r.id) ?? "unknown"; n.set(h, (n.get(h) ?? 0) + 1); }
  return order.filter((h) => (n.get(h) ?? 0) > 0).map((h) => ({ key: h, label: HEALTH_WORD[h], value: n.get(h)!, color: HEALTH_TONE[h] }));
}

/** Workflows by where they run, largest first, each in a series colour. Pure. */
export function runtimeRows(rows: readonly WorkflowRecord[], label: (rt: WorkflowRecord["runtime"]) => string): Array<{ key: string; label: string; value: number; failing: number; color: string }> {
  const m = new Map<string, { value: number; failing: number }>();
  for (const r of rows) { const e = m.get(r.runtime) ?? { value: 0, failing: 0 }; e.value++; if (r.evidence.lastStatus === "error") e.failing++; m.set(r.runtime, e); }
  return [...m.entries()].sort((a, b) => b[1].value - a[1].value).map(([k, e], i) => ({ key: k, label: label(k as WorkflowRecord["runtime"]), ...e, color: SERIES[[1, 4, 5, 2, 6, 3, 0, 7][i % 8]!]! }));
}

/** When each periodic workflow is next expected: its last run plus its period, rolled forward past now. Pure. */
export function nextRuns(rows: readonly WorkflowRecord[], now: number, horizonMin: number): Array<{ id: string; title: string; at: number; periodMinutes: number; runtime: WorkflowRecord["runtime"] }> {
  const out: Array<{ id: string; title: string; at: number; periodMinutes: number; runtime: WorkflowRecord["runtime"] }> = [];
  for (const r of rows) {
    const p = r.trigger.periodMinutes;
    const last = r.evidence.lastRunAt ? Date.parse(r.evidence.lastRunAt) : NaN;
    if (!p || p <= 0 || Number.isNaN(last) || r.paused || !r.enabled) continue;
    const step = p * 60_000;
    let at = last + step;
    if (at < now) at = last + Math.ceil((now - last) / step) * step;
    if (at - now <= horizonMin * 60_000) out.push({ id: r.id, title: r.title, at, periodMinutes: p, runtime: r.runtime });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The time the loaded run history reaches back to, inside the window, and how many runs and failures it holds there. Pure. */
export function readSpan(history: readonly ActivityRow[] | null | undefined, now: number, windowMs = 86_400_000): { from: number; runs: number; failed: number } | null {
  if (!history || history.length === 0) return null;
  const since = now - windowMs;
  const inWin = history.filter((a) => Date.parse(a.at) >= since);
  if (inWin.length === 0) return { from: since, runs: 0, failed: 0 };
  const from = Math.min(...inWin.map((a) => Date.parse(a.at)));
  return { from, runs: inWin.length, failed: inWin.filter((a) => a.status === "error").length };
}

/** A span of minutes as words: "2 h 13 m", "45 m". */
export function spanWords(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return m + " m";
  const h = Math.floor(m / 60), r = m % 60;
  return r ? h + " h " + r + " m" : h + " h";
}

/** The next hours as a strip: each expected run a tick at its time, coloured by runtime; the hours marked below. */
export function NextStrip({ runs, now, hours, color }: { runs: ReadonlyArray<{ id: string; title: string; at: number }>; now: number; hours: number; color: (id: string) => string }) {
  const span = hours * 3_600_000;
  return (
    <div data-next-strip className="flex flex-col gap-1 min-w-0" role="img" aria-label={runs.length + " runs expected in the next " + hours + " hours"}>
      <div className="relative h-[34px] rounded-md min-w-0" style={{ background: tint(SERIES[4]!, 6), boxShadow: "inset 0 0 0 1px " + tint(SERIES[4]!, 18) }}>
        <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[2px]" style={{ background: "var(--hand)" }} />
        {runs.map((r) => {
          const x = Math.max(0, Math.min(1, (r.at - now) / span));
          return <span key={r.id + r.at} title={r.title} className="absolute top-[6px] bottom-[6px] w-[3px] rounded-full" style={{ left: "calc(" + x * 100 + "% - 1px)", background: color(r.id), opacity: 0.9 }} />;
        })}
      </div>
      <div className="flex justify-between font-mono text-[11.5px] text-pewter">
        {Array.from({ length: hours + 1 }, (_, i) => <span key={i}>{i === 0 ? "now" : "+" + i + "h"}</span>)}
      </div>
    </div>
  );
}

export { fmt };
