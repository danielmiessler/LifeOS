"use client";
// The drawn parts of /security (Pulse ISA F44, ISC-974): the attack surface's severities, check results, findings by kind
// and inventory, the targets by type, and the deny rules by tool, in the marks /work, /life and /atlas draw with. Each
// view takes its data as props so tests/glow-security.test.tsx renders them without a server. Colours are theme
// variables only (HALO-13): role tokens for state, the series palette for categories.
import { useState } from "react";
import { BarRow, Donut, Expander, Legend, QuietState, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";

export interface FindingCounts { critical: number; high: number; medium: number; low: number }
export interface CheckSummary { pass: number; fail: number; error: number; skip: number }
export interface Finding { target: string; category: string; check: string; evidence: string }
export interface Target { name: string; type: string; multiTenant?: boolean }

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEV_WORD: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };
/** Severity tones: alarm and warning role tokens for the two that need action, a series colour and quiet for the rest. */
export const SEV_COLOR: Record<Severity, string> = { critical: BAD, high: WARN, medium: SERIES[4], low: QUIET };

/** The finding counts as parts of one whole, most severe first. Pure. */
export function severityParts(fc: FindingCounts): Part[] {
  return SEVERITIES.map((s) => ({ key: s, label: SEV_WORD[s].toLowerCase(), value: Math.max(0, fc[s] ?? 0), color: SEV_COLOR[s] }));
}

/** The last run's checks as parts: passed, failed, errored, skipped. Pure. */
export function checkParts(sm: CheckSummary): Part[] {
  return [
    { key: "pass", label: "passed", value: sm.pass, color: GOOD },
    { key: "fail", label: "failed", value: sm.fail, color: BAD },
    { key: "error", label: "could not run", value: sm.error, color: WARN },
    { key: "skip", label: "skipped", value: sm.skip, color: QUIET },
  ];
}

export interface CategoryRow { category: string; total: number; bySev: Record<Severity, number> }

/** Every finding grouped by its kind (the scanner's category), with how many of each severity, largest first. Pure. */
export function findingsByCategory(findings: Partial<Record<string, Finding[]>>): CategoryRow[] {
  const rows = new Map<string, CategoryRow>();
  for (const s of SEVERITIES) {
    for (const f of findings[s] ?? []) {
      const r = rows.get(f.category) ?? { category: f.category, total: 0, bySev: { critical: 0, high: 0, medium: 0, low: 0 } };
      r.total++;
      r.bySev[s]++;
      rows.set(f.category, r);
    }
  }
  return [...rows.values()].sort((a, b) => b.total - a.total || a.category.localeCompare(b.category));
}

/** The scanned targets by type (site, worker…), each a series colour, largest first. Pure. */
export function targetTypeParts(targets: readonly Target[]): Part[] {
  const n = new Map<string, number>();
  for (const t of targets) n.set(t.type, (n.get(t.type) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([type, v], i) => ({ key: type, label: type, value: v, color: SERIES[(i + 1) % SERIES.length]! }));
}

const plainCategory = (c: string) => c.replace(/[-_]/g, " ");

/**
 * The four severities as tiles that filter the findings list: each its count in its colour, a bar of its share of
 * every finding, and a tick when it is the filter. A tile with nothing open reads in the quiet tone.
 */
export function SeverityTiles({ counts, active, onPick }: { counts: FindingCounts; active: Severity | null; onPick: (s: Severity | null) => void }) {
  const total = Math.max(1, SEVERITIES.reduce((n, s) => n + (counts[s] ?? 0), 0));
  return (
    <div data-severity-tiles className="grid grid-cols-2 md:grid-cols-4 gap-3 min-w-0">
      {SEVERITIES.map((s) => {
        const v = counts[s] ?? 0;
        const c = v > 0 ? SEV_COLOR[s] : "var(--pewter)";
        const on = active === s;
        return (
          <button key={s} type="button" aria-pressed={on} onClick={() => onPick(on ? null : s)} title={(on ? "Show critical and high again" : "Show only " + s + " findings")}
            className="text-left rounded-lg px-3.5 py-2.5 min-w-0 cursor-pointer flex flex-col gap-1.5 transition-shadow"
            style={{ background: "linear-gradient(140deg, " + tint(c, on ? 22 : 12) + ", " + tint(c, 2) + " 80%)", boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(c, on ? 70 : 26) }}>
            <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-pewter"><Swatch color={SEV_COLOR[s]} round />{SEV_WORD[s]}{on && <span className="ml-auto text-[12px] text-halo">filtering</span>}</span>
            <span className="font-sans font-light text-[30px] leading-none tabular-nums" style={{ color: c }}>{fmt(v)}</span>
            <span aria-hidden className="block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
              <span className="block h-full rounded-full" style={{ width: (v > 0 ? Math.max(3, (v / total) * 100) : 0) + "%", background: SEV_COLOR[s] }} />
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** The last run's checks as one bar, passed through skipped, with the words and counts under it. */
export function CheckResults({ summary }: { summary: CheckSummary | null }) {
  if (!summary) return <QuietState title="No check results yet" body="The next hourly scan writes them; the findings above are from the last scan that finished." />;
  const parts = checkParts(summary);
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div data-check-results className="flex flex-col gap-2 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Last run's checks · {fmt(total)}</span>
      <SegmentBar name="checks" parts={parts} height={12} label={"Checks in the last run: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

/** What the scanner watches: each inventory count as a bar against the largest, so their sizes read at a glance. */
export function InventoryBars({ rows }: { rows: Array<{ key: string; label: string; value: number | null; color: string }> }) {
  const max = Math.max(1, ...rows.map((r) => r.value ?? 0));
  return (
    <div data-inventory className="flex flex-col gap-0.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">What it watches</span>
      {rows.map((r) => r.value === null
        ? <div key={r.key} className="text-[13px] text-ash py-1">{r.label}: not read yet</div>
        : <BarRow key={r.key} label={r.label} value={r.value} max={max} color={r.color} />)}
    </div>
  );
}

/** Findings by kind: one row per category, its bar split by severity in severity colours, its total at the end. */
export function FindingKinds({ rows, limit = 8 }: { rows: CategoryRow[]; limit?: number }) {
  const [open, setOpen] = useState(false);
  if (rows.length === 0) return <QuietState tone="good" title="No findings on the current surface" body="Every check the last scan ran came back clean." />;
  const max = Math.max(1, ...rows.map((r) => r.total));
  const shown = open ? rows : rows.slice(0, limit);
  return (
    <div data-finding-kinds className="flex flex-col gap-1.5 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Findings by kind, every severity</span>
      {shown.map((r) => (
        <div key={r.category} className="grid grid-cols-[minmax(0,1.3fr)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0"
          title={plainCategory(r.category) + ": " + SEVERITIES.filter((s) => r.bySev[s]).map((s) => r.bySev[s] + " " + s).join(", ")}>
          <span className="text-[13px] text-bone break-words min-w-0">{plainCategory(r.category)}</span>
          <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
            {SEVERITIES.map((s) => r.bySev[s] > 0 && <span key={s} style={{ width: (r.bySev[s] / max) * 100 + "%", minWidth: 3, background: SEV_COLOR[s] }} />)}
          </span>
          <span className="font-mono text-[12.5px] text-halo text-right tabular-nums">{fmt(r.total)}</span>
        </div>
      ))}
      {rows.length > limit && <Expander name="finding-kinds" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " kinds"} less={"The first " + limit} />}
    </div>
  );
}

/** The targets by type as one bar with its legend, and how many are shared with other tenants. */
export function TargetTypes({ targets }: { targets: readonly Target[] }) {
  if (targets.length === 0) return <QuietState title="No targets discovered yet" body="Discovery runs four times a day and fills this in." />;
  const parts = targetTypeParts(targets);
  const multi = targets.filter((t) => t.multiTenant).length;
  return (
    <div data-target-types className="flex flex-col gap-2 min-w-0">
      <span className="text-[12.5px] font-semibold text-pewter">Discovered targets by type · {fmt(targets.length)}{multi > 0 ? " · " + fmt(multi) + " multi-tenant" : ""}</span>
      <SegmentBar name="target-types" parts={parts} height={12} label={"Discovered targets by type: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
      <Legend parts={parts} />
    </div>
  );
}

/** The deny rules by the tool they stop: a donut with the total in the middle, and a bar per tool. */
export function DenyByTool({ groups }: { groups: Array<{ tool: string; count: number }> }) {
  const total = groups.reduce((n, g) => n + g.count, 0);
  if (total === 0) return <QuietState title="The deny list is empty" body="Nothing is hard-denied in settings.json; the other two layers still hold." tone="warn" />;
  const parts: Part[] = groups.map((g, i) => ({ key: g.tool, label: g.tool, value: g.count, color: SERIES[i % SERIES.length]! }));
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <div data-deny-by-tool className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0">
      <Donut name="deny-tools" parts={parts} size={148} thickness={18} centre={fmt(total)} sub="deny rules"
        label={"Deny rules by tool: " + parts.map((p) => p.label + " " + p.value).join(", ")} />
      <div className="flex flex-col gap-0.5 min-w-0 flex-1">
        {parts.map((p) => <BarRow key={p.key} label={p.label} value={p.value} max={max} color={p.color} />)}
      </div>
    </div>
  );
}
