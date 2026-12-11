"use client";

/**
 * Socrates drawn as marks (Pulse ISA ISC-1062): every standing question as a tick on one dial, grouped by domain and
 * coloured by its latest answer, with a dot where its answer is overdue; the domains, the answer freshness and the
 * findings as bars and rings beside it. Pure functions plus presentational components over the /api/socrates payload.
 */

import { HaloDial as RingDial, Radial, DialLabel, P } from "@/app/risk/HaloDial";
import { SERIES } from "@/lib/halo-series";
import { tint } from "@/app/work/workPalette";
import { BAD, GOOD, QUIET, WARN, fmt, type Part } from "@/app/atlas/atlasMarks";

export type Verdict = "fail" | "unknown" | "pass";
export const VERDICT_COLOR: Record<Verdict | "unanswerable", string> = { fail: BAD, unknown: WARN, pass: GOOD, unanswerable: QUIET };
export const SEVERITY_LEN: Record<string, number> = { critical: 30, high: 23, medium: 16, low: 12 };

export interface DialQ { id: string; domain: string; text: string; severity: string; verdict: Verdict | "unanswerable"; late: boolean }

/** Questions laid round the dial: grouped by domain (domains in name order), each with its angle. Pure. */
export function dialLayout(qs: readonly DialQ[], gap = 5): { ticks: Array<DialQ & { phi: number }>; domains: Array<{ domain: string; mid: number; n: number }> } {
  const byDomain = new Map<string, DialQ[]>();
  for (const q of qs) byDomain.set(q.domain, [...(byDomain.get(q.domain) ?? []), q]);
  const order = [...byDomain.keys()].sort();
  const n = qs.length;
  if (n === 0) return { ticks: [], domains: [] };
  const step = (360 - gap * order.length) / n;
  const rank = (v: DialQ["verdict"]) => ({ fail: 0, unknown: 1, pass: 2, unanswerable: 3 })[v];
  const ticks: Array<DialQ & { phi: number }> = [];
  const domains: Array<{ domain: string; mid: number; n: number }> = [];
  let at = gap / 2;
  for (const d of order) {
    const list = [...byDomain.get(d)!].sort((a, b) => rank(a.verdict) - rank(b.verdict) || a.id.localeCompare(b.id));
    const start = at;
    for (const q of list) { ticks.push({ ...q, phi: at + step / 2 }); at += step; }
    domains.push({ domain: d, mid: (start + at) / 2, n: list.length });
    at += gap;
  }
  return { ticks, domains };
}

/** The question dial: a tick per question in its answer's colour, as long as its severity, a dot outside it when the answer is overdue. */
export function QuestionDial({ qs, passing, active }: { qs: readonly DialQ[]; passing: number; active: number }) {
  const { ticks, domains } = dialLayout(qs);
  const late = qs.filter((q) => q.late && q.verdict !== "unanswerable").length;
  return (
    <div data-question-dial className="px-12 sm:px-14 max-w-[400px] lg:max-w-none mx-auto w-full min-w-0">
      <RingDial label={qs.length + " standing questions round the dial by domain: " + passing + " of " + active + " answered pass, " + late + " overdue"}
        value={passing} caption={"of " + active + " passing"} sub={late > 0 ? late + " overdue" : "all on time"} alarm={false}>
        {ticks.map((t) => (
          <g key={t.id}>
            <title>{t.id + " · " + t.verdict + (t.late && t.verdict !== "unanswerable" ? " · overdue" : "") + " · " + t.text}</title>
            <Radial phi={t.phi} r0={156} r1={156 + (t.verdict === "unanswerable" ? 8 : SEVERITY_LEN[t.severity] ?? 14)} stroke={VERDICT_COLOR[t.verdict]} width={t.verdict === "unanswerable" ? 2 : 4} opacity={t.verdict === "unanswerable" ? 0.7 : 1} />
            {t.late && t.verdict !== "unanswerable" && (() => { const [x, y] = P(194, t.phi); return <circle cx={x} cy={y} r={3.4} fill={WARN} />; })()}
          </g>
        ))}
        {/* On a phone the dial shrinks to about 0.6 of its size, so its domain names are drawn larger there to stay readable. */}
        {domains.map((d) => <DialLabel key={d.domain} phi={d.mid} r={204} fill="var(--bone)" weight={600} className="text-[20px] sm:text-[15px]">{d.domain}</DialLabel>)}
      </RingDial>
    </div>
  );
}

/** One stacked bar per domain: pass, fail, unknown and unanswerable as coloured segments; a click filters the list. */
export function DomainBars({ domains, active, onPick }: { domains: ReadonlyArray<{ domain: string; pass: number; fail: number; unknown: number; unanswerable: number }>; active: string | null; onPick: (d: string | null) => void }) {
  const max = Math.max(1, ...domains.map((d) => d.pass + d.fail + d.unknown + d.unanswerable));
  const sorted = [...domains].sort((a, b) => b.fail - a.fail || b.unknown - a.unknown || a.domain.localeCompare(b.domain));
  return (
    <div data-domain-bars className="flex flex-col gap-1 min-w-0">
      {sorted.map((d) => {
        const segs: Array<[keyof typeof VERDICT_COLOR, number]> = [["fail", d.fail], ["unknown", d.unknown], ["pass", d.pass], ["unanswerable", d.unanswerable]];
        const total = d.pass + d.fail + d.unknown + d.unanswerable;
        const on = active === d.domain;
        return (
          <button key={d.domain} type="button" onClick={() => onPick(on ? null : d.domain)} title={d.domain + ": " + segs.map(([k, v]) => v + " " + k).join(", ") + (on ? " (showing; click again for all)" : " (click to show only this domain)")}
            className={"grid grid-cols-[minmax(0,6.5rem)_minmax(0,1fr)_auto] items-center gap-x-3 py-1 rounded text-left min-w-0 hover:bg-[color:var(--surface-1)] " + (on ? "bg-[color:var(--surface-1)]" : "")}>
            <span className={"text-[13px] min-w-0 break-words " + (on ? "text-hand font-semibold" : "text-bone")}>{d.domain}</span>
            <span aria-hidden className="flex h-[9px] gap-[2px] rounded-full overflow-hidden" style={{ width: Math.max(6, (total / max) * 100) + "%", background: "var(--lead)" }}>
              {segs.filter(([, v]) => v > 0).map(([k, v]) => <span key={k} style={{ flex: v, background: k === "unanswerable" ? tint(QUIET, 80) : VERDICT_COLOR[k] }} />)}
            </span>
            <span className="font-mono text-[12.5px] tabular-nums text-right" style={{ color: d.fail ? BAD : d.unknown ? WARN : "var(--halo)" }}>{d.fail ? d.fail + " fail" : d.unknown ? d.unknown + " unknown" : fmt(total)}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Active questions by cadence, each split into answered on time and overdue. Pure. */
export function cadenceRows(rows: ReadonlyArray<{ cadence: string; late: boolean }>): Array<{ cadence: string; onTime: number; late: number }> {
  const order = ["hourly", "daily", "weekly", "monthly"];
  const m = new Map<string, { onTime: number; late: number }>();
  for (const r of rows) { const e = m.get(r.cadence) ?? { onTime: 0, late: 0 }; if (r.late) e.late++; else e.onTime++; m.set(r.cadence, e); }
  return [...m.entries()].sort((a, b) => (order.indexOf(a[0]) + 1 || 9) - (order.indexOf(b[0]) + 1 || 9)).map(([cadence, e]) => ({ cadence, ...e }));
}

/** How much of its cadence each answer has used: share of questions answered within a quarter, half, a whole cadence, and past twice it. Pure. */
export function freshnessParts(rows: ReadonlyArray<{ used: number | null }>): Part[] {
  const p: Part[] = [
    { key: "fresh", label: "within a quarter of its cadence", value: 0, color: GOOD },
    { key: "half", label: "within its cadence", value: 0, color: SERIES[1]! },
    { key: "due", label: "past its cadence", value: 0, color: WARN },
    { key: "late", label: "past twice it", value: 0, color: BAD },
    { key: "never", label: "never answered", value: 0, color: QUIET },
  ];
  for (const r of rows) {
    const u = r.used;
    p[u === null ? 4 : u <= 0.25 ? 0 : u <= 1 ? 1 : u <= 2 ? 2 : 3]!.value++;
  }
  return p;
}

export function CadenceColumns({ rows }: { rows: ReadonlyArray<{ cadence: string; onTime: number; late: number }> }) {
  const max = Math.max(1, ...rows.map((r) => r.onTime + r.late));
  return (
    <div data-cadence-columns className="grid gap-3 min-w-0" style={{ gridTemplateColumns: "repeat(" + Math.max(1, rows.length) + ", minmax(0, 1fr))" }}>
      {rows.map((r, i) => {
        const c = SERIES[[1, 4, 5, 6][i % 4]!]!;
        return (
          <div key={r.cadence} className="flex flex-col gap-1 min-w-0" title={r.cadence + ": " + r.onTime + " on time, " + r.late + " overdue"}>
            <span className="font-mono text-[12.5px] text-center tabular-nums text-halo">{r.onTime + r.late}{r.late > 0 && <span style={{ color: WARN }}> · {r.late} late</span>}</span>
            <div className="relative h-[84px] rounded-md overflow-hidden flex flex-col justify-end" style={{ background: tint(c, 6), boxShadow: "inset 0 0 0 1px " + tint(c, 16) }}>
              {r.late > 0 && <span style={{ height: (r.late / max) * 100 + "%", background: WARN }} />}
              <span style={{ height: (r.onTime / max) * 100 + "%", background: "linear-gradient(180deg, " + c + ", " + tint(c, 55) + ")" }} />
            </div>
            <span className="text-[12px] font-semibold text-pewter text-center">{r.cadence}</span>
          </div>
        );
      })}
    </div>
  );
}
