"use client";
// The drawn parts of /algorithm (Pulse ISA F44, ISC-998): the runs by phase, criteria closed against open, runs by week
// how old each run is, the rule files by stage, the teeth and the evals, in the marks /work, /life and /atlas draw with.
// Each view takes its data as props so tests/glow-algorithm.test.tsx renders them without a server; page.tsx reads
// /api/algorithm and /api/algorithm-tab and mounts them. Colours are theme variables only (HALO-13).
import { countWord } from "@/lib/count-words";
import { useState } from "react";
import { Activity, CalendarRange, CheckCircle2, ShieldCheck } from "lucide-react";
import { Donut, Expander, HaloDial, Legend, MiniTiles, QuietState, Region, Ring, SegmentBar, Swatch, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { Gauge } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { ageShort, ageWords, ageX, criteriaTotals, phaseColor, phaseParts, phaseWord, runAges, runProgress, type RunLite } from "./algorithmData";

export const ACCENT = { runs: SERIES[3], criteria: SERIES[2], time: SERIES[4], versions: SERIES[5], teeth: SERIES[4], evals: SERIES[3] } as const;

const plural = (n: number, one: string, many = one + "s") => fmt(n) + " " + (n === 1 ? one : many);
const Caption = ({ children }: { children: React.ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;
/** A compact Sample tag for a sampled card's header; the page header carries the one action (Pulse ISA F67). */
const chip = (sample: SampleTag | null | undefined) => (sample ? <SampleMark sample={sample} compact /> : undefined);

/** Every run on the dial by the phase it is in, live against ended on the inner ring, the counts beside it. */
export function RunsByPhase({ runs, sample = null }: { runs: readonly RunLite[]; sample?: SampleTag | null }) {
  const parts = phaseParts(runs);
  const live = runs.filter((r) => r.alive).length;
  const tracked = runs.filter((r) => r.tracked || (r.criteria?.length ?? 0) > 0).length;
  const inner: Part[] = [
    { key: "live", label: "live", value: live, color: "var(--hand)" },
    { key: "ended", label: "ended", value: runs.length - live, color: QUIET },
  ];
  return (
    <Region name="algo-runs" accent={ACCENT.runs} title="Runs by phase" icon={<Activity className="w-4 h-4" />} meta={plural(runs.length, "run")} actions={chip(sample)}>
      <HaloDial name="algo-phases" parts={parts} inner={inner} centre={fmt(runs.length)} sub="runs" note={fmt(live) + " live"}
        label={"Runs by phase: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + "; " + live + " live"} />
      <MiniTiles name="algo-run-counts" tiles={[
        { k: "Live", v: fmt(live), c: "var(--hand)", title: "runs whose session is still open" },
        { k: "With an ISA", v: fmt(tracked), c: ACCENT.runs, title: "runs that carry criteria" },
        { k: "Ended", v: fmt(runs.length - live), c: "var(--ash)" },
      ]} />
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-5 gap-y-1 min-w-0" data-phase-legend>
        {parts.map((p) => (
          <li key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px]">
            <Swatch color={p.color} />
            <span className="text-bone min-w-0 break-words">{p.label}</span>
            <span className="font-mono text-halo tabular-nums">{fmt(p.value)}</span>
          </li>
        ))}
      </ul>
    </Region>
  );
}

/** Criteria closed against open: the share closed as a ring, the split as a bar, and the runs with the most still open. */
export function CriteriaPanel({ runs, limit = 9, sample = null }: { runs: readonly RunLite[]; limit?: number; sample?: SampleTag | null }) {
  const [open, setOpen] = useState(false);
  const t = criteriaTotals(runs);
  const rows = runProgress(runs);
  const shown = open ? rows : rows.slice(0, limit);
  const parts: Part[] = [
    { key: "closed", label: "closed", value: t.closed, color: GOOD },
    { key: "partial", label: "partly met", value: t.partial, color: WARN },
    { key: "open", label: "open", value: t.open, color: QUIET },
  ];
  return (
    <Region name="algo-criteria" accent={ACCENT.criteria} title="Criteria, closed against open" icon={<CheckCircle2 className="w-4 h-4" />} meta={plural(t.total, "criterion", "criteria")} actions={chip(sample)}>
      {t.total === 0 ? (
        <QuietState title="No run carries criteria yet" body="A run that writes an ISA lists its criteria here as it closes them." />
      ) : (
        <>
          <div className="flex items-center gap-4 min-w-0">
            <Ring pct={(t.closed / t.total) * 100} color={GOOD} size={84} label={fmt(t.closed) + " of " + fmt(t.total) + " criteria closed"} />
            <div className="flex flex-col gap-2 min-w-0 flex-1">
              <SegmentBar name="algo-criteria" parts={parts} height={12} label={"Criteria: " + parts.map((p) => p.value + " " + p.label).join(", ")} />
              <Legend parts={parts} />
            </div>
          </div>
          {/* The list takes the card's spare height and spreads its rows through it, so a card stretched to the dial's
              height beside it holds no bare lower half; with no spare height it draws as before. */}
          <div className="flex flex-col gap-1.5 min-w-0 flex-1 justify-around" data-run-progress>
            <Caption>Most still open</Caption>
            {shown.map((r) => (
              <div key={r.id} className="grid grid-cols-[minmax(0,1.2fr)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0"
                title={r.name + ": " + fmt(r.done) + " of " + fmt(r.total) + " closed, " + phaseWord(r.phase).toLowerCase() + (r.alive ? ", live" : "")}>
                <span className="flex items-center gap-1.5 min-w-0 text-[13px] text-bone">
                  <Swatch color={phaseColor(r.phase)} round />
                  {/* The name wraps to a second line instead of losing its end, on a phone and in the narrow desktop column. */}
                  <span className="min-w-0 break-words leading-snug">{r.name}</span>
                </span>
                <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ background: "var(--lead)" }}>
                  <span style={{ width: (r.done / Math.max(1, r.total)) * 100 + "%", background: GOOD }} />
                </span>
                <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{fmt(r.done)}</span><span className="text-pewter">/{fmt(r.total)}</span></span>
              </div>
            ))}
            {rows.length > limit && <Expander name="algo-run-progress" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " runs"} less={"The first " + limit} />}
          </div>
        </>
      )}
    </Region>
  );
}

/** Up to this many runs, each bar in "How runs went" carries its run's name. */
export const NAMED_RUNS = 12;

const AGE_TICKS: Array<[number, string]> = [[1, "1h"], [24, "1d"], [168, "1w"], [720, "1mo"], [4380, "6mo"]];

/** Every run as a bar as long as its age on a log scale, oldest first, in its phase's colour; ended runs are dimmer. */
export function RunsOverTime({ runs, now, sample = null }: { runs: readonly RunLite[]; now: Date; sample?: SampleTag | null }) {
  const ages = runAges(runs, now);
  const maxH = Math.max(2, ...ages.map((a) => a.hours));
  const week = ages.filter((a) => a.hours < 168).length;
  const done = runs.filter((r) => r.currentPhase === "COMPLETE").length;
  const oldestLive = ages.find((a) => a.alive);
  const phases = phaseParts(runs);
  const named = ages.length <= NAMED_RUNS;
  const ticks = AGE_TICKS.filter(([h]) => h <= maxH);
  return (
    <Region name="algo-time" accent={ACCENT.time} title="How runs went" icon={<CalendarRange className="w-4 h-4" />} meta="age of every run" actions={chip(sample)}>
      <MiniTiles name="algo-time-counts" tiles={[
        { k: "This week", v: fmt(week), c: ACCENT.time, title: "runs started in the last seven days" },
        { k: "Complete", v: fmt(done), c: GOOD },
        // The tile's large type holds a short age ("<1h", "5h"); its title gives the words and the run's name.
        { k: "Oldest live", v: oldestLive ? ageShort(oldestLive.hours) : "none", c: "var(--hand)", title: oldestLive ? oldestLive.name + ", started " + ageWords(oldestLive.hours) + " ago" : undefined },
      ]} />
      {ages.length === 0 ? (
        <QuietState title="No run has a start time yet" body="Each run's bar draws here once it records when it began." />
      ) : (
        <div className="flex flex-col gap-1.5 min-w-0 flex-1">
          <Caption>Each run by how long ago it started, oldest first</Caption>
          {/* The bars take the card's spare height (each up to 14 px thick), so a card stretched beside the taller dial is
              filled by its chart; with no spare height each bar is 5 px as before. */}
          <div data-run-ages role="img" aria-label={"Run ages: " + ages.map((a) => a.name + " " + ageWords(a.hours)).join(", ")} className="relative flex flex-col justify-around gap-[2px] min-w-0 flex-1">
            {/* With named runs no reference line is drawn, so none crosses a run's name; the axis under the bars carries the scale. */}
            {!named && ticks.map(([h]) => (
              <span key={h} aria-hidden className="absolute top-0 bottom-0 w-px" style={{ left: ageX(h, maxH) * 100 + "%", background: "var(--line-1)" }} />
            ))}
            {ages.map((a) => {
              const title = a.name + ": started " + ageWords(a.hours) + " ago, " + phaseWord(a.phase).toLowerCase() + (a.alive ? ", live" : "");
              const bar = <span className="block h-full rounded-full" style={{ width: Math.max(1.5, ageX(a.hours, maxH) * 100) + "%", background: phaseColor(a.phase), opacity: a.alive ? 1 : 0.55 }} />;
              // A dozen runs or fewer each carry their name over the bar, so the chart reads without hovering; more than
              // that draws the dense bars alone, as before.
              return named ? (
                <span key={a.id} data-run-age={a.id} title={title} className="relative flex flex-col gap-0.5 min-w-0">
                  <span className="text-[12px] leading-tight text-ash break-words min-w-0">{a.name}<span className="font-mono text-pewter whitespace-nowrap"> · {ageWords(a.hours)}</span></span>
                  <span className="relative block h-[7px] rounded-full" style={{ background: tint(phaseColor(a.phase), 8) }}>{bar}</span>
                </span>
              ) : (
                <span key={a.id} title={title} className="relative block min-h-[5px] max-h-[14px] grow basis-[5px] rounded-full" style={{ background: tint(phaseColor(a.phase), 8) }}>{bar}</span>
              );
            })}
          </div>
          {/* The scale reads end to end: 0 at the left, the oldest run's age at the right, the round ticks between. */}
          <div className="relative h-[16px] text-[12px] font-mono text-pewter" aria-hidden data-age-axis>
            <span className="absolute left-0">0</span>
            {ticks.filter(([h]) => ageX(h, maxH) > 0.08 && ageX(h, maxH) < 0.88).map(([h, w]) => (
              <span key={h} className="absolute -translate-x-1/2" style={{ left: ageX(h, maxH) * 100 + "%" }}>{w}</span>
            ))}
            <span className="absolute right-0">{ageShort(maxH)}</span>
          </div>
        </div>
      )}
      <Legend parts={phases} />
    </Region>
  );
}

/** The runs band, or the plain-words state that stands in for it when the runs feed is loading or unread. */
export function RunsBand({ state, runs, now, sample = null }: { state: "ready" | "loading" | "failed"; runs: readonly RunLite[]; now: Date; sample?: SampleTag | null }) {
  if (state === "loading") return <QuietState icon={<Activity className="w-4 h-4" />} title="Reading the runs" body="Runs by phase, their criteria and their ages draw here in a moment." />;
  if (state === "failed") return <QuietState tone="warn" icon={<Activity className="w-4 h-4" />} title="The runs could not be read" body="The rules and files below still work; the runs draw here on the next refresh." />;
  if (runs.length === 0) return <QuietState icon={<Activity className="w-4 h-4" />} title="No runs on record yet" body="Each piece of work the Algorithm runs lands here with its phase and criteria." />;
  return (
    <div data-runs-band className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)_minmax(0,1fr)] gap-5 min-w-0">
      <RunsByPhase runs={runs} sample={sample} />
      <CriteriaPanel runs={runs} sample={sample} />
      <RunsOverTime runs={runs} now={now} sample={sample} />    </div>
  );
}

/** The rule files by stage as one bar of bytes, with each stage's file count. */
export function StageStrip({ parts, counts }: { parts: Part[]; counts: Record<string, number> }) {
  const total = parts.reduce((n, p) => n + p.value, 0);
  return (
    <div data-stage-strip className="flex flex-col gap-2 min-w-0">
      <Caption>The chain by stage, {fmt(Math.round(total / 1024))} KB of rules</Caption>
      <SegmentBar name="algo-stages" parts={parts} height={12} label={"Rule files by stage: " + parts.map((p) => p.label + " " + Math.round(p.value / 1024) + " KB").join(", ")} />
      <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] min-w-0">
        {parts.map((p) => (
          <li key={p.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <Swatch color={p.color} />
            <span className="text-ash">{p.label}</span>
            <span className="font-mono text-bone">{plural(counts[p.key] ?? 0, "file")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The teeth: every criterion a run must meet, by what enforces it, as a donut with the counts beside it. */
export function Teeth({ claims, versions, version }: { claims: { total: number; hook: number; check: number; self: number }; versions: number; version: string }) {
  const parts: Part[] = [
    { key: "hook", label: "Hook, blocks mechanically", value: claims.hook, color: SERIES[3] },
    { key: "check", label: "Check, run and recorded", value: claims.check, color: SERIES[4] },
    { key: "self", label: "Self, attested and watched", value: claims.self, color: QUIET },
  ];
  return (
    <div data-teeth className="flex flex-col sm:flex-row sm:items-center gap-6 min-w-0">
      <Donut name="algo-teeth" parts={parts} size={150} thickness={18} centre={fmt(claims.total)} sub="criteria"
        label={"Criteria by what enforces them: " + parts.map((p) => p.value + " " + p.key).join(", ")} />
      <div className="flex flex-col gap-3 min-w-0 flex-1">
        <MiniTiles name="algo-teeth-tiles" tiles={[
          { k: "Hook", v: fmt(claims.hook), c: SERIES[3], title: "teeth that block mechanically, no honor system" },
          { k: "Check", v: fmt(claims.check), c: SERIES[4], title: "gates the run executes and records" },
          { k: "Self", v: fmt(claims.self), c: "var(--ash)", title: "honest self-attestation, watched for decay" },
          { k: "Versions", v: versions >= 20 ? "20+" : fmt(versions), c: ACCENT.versions, title: "current v" + version + ", every edit is a new frozen version" },
        ]} />
        <ul className="flex flex-col gap-1 text-[13px] min-w-0">
          <li className="text-ash"><span className="text-bone">Criteria</span>: what must be true when a run completes</li>
          {parts.map((p) => (
            <li key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)] items-center gap-x-2"><Swatch color={p.color} /><span className="text-ash">{p.label}</span></li>
          ))}
          <li className="text-ash"><span className="text-bone">Versions</span>: current v{version}; every edit is a new frozen version</li>
        </ul>
      </div>
    </div>
  );
}

export interface EvalSuiteRow {
  suite: string;
  status?: "ok" | "no-verdict" | "unreadable";
  reason?: string;
  passed: boolean | null;
  pass_to_k: number | null;
  cases?: unknown[];
}

export function isVerifiedEval(suite: Pick<EvalSuiteRow, "status">): boolean {
  return (suite.status ?? "ok") === "ok";
}

/** The eval suites at a glance: passing against regressed on a donut, the mean pass^k as a ring, and the case count. */
export function EvalsGlance({ suites }: { suites: readonly EvalSuiteRow[] }) {
  if (suites.length === 0) return <QuietState title="No eval suite has run yet" body="Suites the Algorithm elects report here after their first run." />;
  const verified = suites.filter(isVerifiedEval);
  if (verified.length === 0) return <QuietState title="No verified eval suites yet" />;
  const pass = verified.filter((s) => s.passed).length;
  const regressed = verified.length - pass;
  const parts: Part[] = [
    { key: "pass", label: "passing", value: pass, color: GOOD },
    { key: "fail", label: "regressed", value: regressed, color: BAD },
  ];
  const mean = (verified.reduce((n, s) => n + (s.pass_to_k ?? 0), 0) / verified.length) * 100;
  const cases = verified.reduce((n, s) => n + (s.cases?.length ?? 0), 0);
  return (
    <div data-evals-glance className="flex flex-col sm:flex-row sm:items-center gap-6 min-w-0">
      <Donut name="algo-evals-glance" parts={parts} size={150} thickness={18} centre={fmt(verified.length)} sub={verified.length === suites.length ? "suites" : "verified suites"} label={pass + " of " + verified.length + " suites passing"} />
      <div className="flex flex-col gap-3 min-w-0 flex-1">
        <MiniTiles name="algo-evals-tiles" tiles={[
          { k: "Passing", v: fmt(pass), c: GOOD },
          { k: "Regressed", v: fmt(regressed), c: BAD },
          { k: "Cases", v: fmt(cases), c: "var(--ash)" },
        ]} />
        <div className="flex items-center gap-3 min-w-0">
          <Ring pct={mean} color={ACCENT.evals} size={64} label={"Mean pass^k across suites " + Math.round(mean) + "%"} />
          <span className="text-[13px] text-ash leading-snug">Mean pass^k across verified suites, each suite's share of trials that passed on every try</span>
        </div>
      </div>
    </div>
  );
}

/** The "Evals at a glance" region, with the Sample mark while the suites are the shipped sample (Pulse ISA F67, ISC-1325). */
export function EvalsGlanceRegion({ suites, sample }: { suites: readonly EvalSuiteRow[]; sample: SampleTag | null }) {
  return (
    <Region name="algo-evals-glance" accent={ACCENT.evals} icon={<ShieldCheck className="w-4 h-4" />} title="Evals at a glance" meta={countWord(suites.length, "suite")}>
      {sample && <SampleMark sample={sample} />}
      <EvalsGlance suites={suites} />
    </Region>
  );
}

/** The eval suites as one bar, passing against regressed. */
export function EvalsStrip({ suites }: { suites: ReadonlyArray<Pick<EvalSuiteRow, "passed" | "status">> }) {
  const verified = suites.filter(isVerifiedEval);
  if (verified.length === 0) return null;
  const pass = verified.filter((s) => s.passed).length;
  const parts: Part[] = [
    { key: "pass", label: "passing", value: pass, color: GOOD },
    { key: "fail", label: "regressed", value: verified.length - pass, color: BAD },
  ];
  return (
    <div data-evals-strip className="flex flex-col gap-2 min-w-0">
      <SegmentBar name="algo-evals" parts={parts} height={12} label={pass + " of " + verified.length + " suites passing"} />
      <Legend parts={parts} />
    </div>
  );
}

export function EvalSuiteCards({ suites }: { suites: readonly EvalSuiteRow[] }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-x-6 gap-y-5">
      {suites.map((s) => {
        const verified = isVerifiedEval(s);
        return (
          <Gauge
            key={s.suite}
            className="!w-full"
            value={verified ? Math.round((s.pass_to_k ?? 0) * 100) : null}
            max={100}
            unit={verified ? "%" : undefined}
            alarm={verified && !s.passed}
            label={<span title={s.suite} className="inline-flex items-center gap-1.5 max-w-full"><ShieldCheck size={12} className="shrink-0" /><span className="truncate">{s.suite}</span></span>}
            delta={verified
              ? <span title={`pass^k · ${s.passed ? "passing" : "regressed"} · ${s.cases?.length ?? 0} cases`} className={`block truncate ${s.passed ? "" : "text-flare"}`}>pass^k · {s.passed ? "passing" : "REGRESSED"} · {countWord(s.cases?.length ?? 0, "case")}</span>
              : <span className="block whitespace-normal break-words">{s.status === "unreadable" ? "Unreadable result" : "No verdict"}{s.reason && <span className="block">{s.reason}</span>}</span>}
          />
        );
      })}
    </div>
  );
}
