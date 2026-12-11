"use client";

/**
 * /watcher — whether LifeOS is healthy right now (running-work watch ISA, M7 ISC-41).
 *
 * Reading order is the design: one sentence that says how the whole system is, the count of checks in each
 * state, six areas (machine, running work, scheduled work, watchers, services, storage) each with every
 * check's reading, what the watcher caught, then the long-running work the /running page used to hold.
 * Reads /api/vigil/health (LIFEOS/VIGIL/Health.ts through modules/vigil.ts, cached 10 s) and holds no data.
 * Colour carries state only; a check with no reading says so and is never drawn as healthy. Read-only.
 *
 * Before Vigil's first tick (Pulse ISA F67, Decisions 2026-12-06 14:20) the answer files the parts no watcher has filled
 * (each check's first reading, what was caught) under `unavailable`, and the dashboard lays the vigil sample over them,
 * marked. The host's live readings stay its own, and nothing is judged before the watchers run: a live reading draws
 * neutral, never "to review".
 */

import Link from "next/link";
import { countWord } from "@/lib/count-words";
import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Activity, AlertTriangle, CalendarClock, ClipboardCopy, Cpu, Eye, HardDrive, Radar, Server } from "lucide-react";
import { useApi } from "@/lib/api";
import { fmtClock } from "@/lib/time";
import { partSample, type SampleTag } from "@/lib/samples";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { useObserverMode } from "@/contexts/ObserverModeContext";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { RunningWork } from "@/components/watcher/running-work";
import { BarRow, Capsule, Donut, HaloDial, Legend, QuietState, Region, SegmentBar, tint, type Part } from "@/app/atlas/atlasMarks";
import { packColumns } from "@/components/watcher/pack-columns";
import { SERIES } from "@/lib/halo-series";
import { isFirstRun, stateColors, stateLabels } from "@/components/watcher/calm";
import { firstRunLine, firstViewAreas, firstViewCounts, type Area, type Check, type CheckState, type SampleReading } from "@/components/watcher/first-view";
import { SOURCES } from "../../../../samples/registry";

type State = CheckState;
interface Caught { ts: string; source: string; severity: string; title: string; summary: string | null }
interface Health {
  available: boolean; reason?: string; generated_at: string; state: State; line: string; counts: Record<State, number>; areas: Area[];
  caught: Caught[]; caught_total: number; caught_window_hours: number;
  /** Filled by the vigil sample's `checks` part before Vigil's first tick: a healthy reading per check name. */
  sample_checks?: Record<string, SampleReading>;
}

const POLL_MS = 15_000;
const ORDER: Record<State, number> = { bad: 0, watch: 1, unknown: 2, ok: 3 };
// A state's colour on the drawn marks (Pulse ISA F44, ISC-1082) is healthy in the series green and the rest in the role
// tokens once the watchers report; a fresh install's first view, before most checks have a reading, draws the calm accents
// instead (stateColors in components/watcher/calm.ts, Pulse ISA F67).
const STATES: State[] = ["bad", "watch", "unknown", "ok"];
/** A first view's live reading, read from this machine and judged by no watcher yet: neutral, never a state colour. */
const LIVE = "var(--halo)";
/** Whether the page draws its first view (components/watcher/calm.ts), and the sample tag its checks carry, read by every card. */
const FirstRun = createContext<{ calm: boolean; tag: SampleTag | null }>({ calm: false, tag: null });
/** The shipped step that starts the watchers: the same Vigil install the Vigil page offers. */
const START = SOURCES.find((s) => s.source === "vigil")?.make ?? null;
const ICON: Record<string, LucideIcon> = { machine: Cpu, running: Activity, scheduled: CalendarClock, watchers: Radar, services: Server, storage: HardDrive };

/** A state bead: filled where the state is known, a hollow ring where there is no reading; a first view draws no glow. */
function Bead({ state, size = 7, calm = false, color }: { state: State; size?: number; calm?: boolean; color?: string }) {
  const c = color ?? stateColors(calm)[state];
  return <span aria-hidden className="block rounded-full shrink-0" style={state === "unknown" ? { width: size, height: size, border: `1.5px solid ${c}` } : { width: size, height: size, background: c, boxShadow: state === "ok" || calm ? undefined : `0 0 6px color-mix(in srgb, ${c} 55%, transparent)` }} />;
}

/** How many area columns the width holds: one on a phone, two from md, three from xl (the Tailwind breakpoints). */
function useAreaColumns(): 1 | 2 | 3 {
  return useSyncExternalStore(
    (on) => { const qs = [matchMedia("(min-width: 768px)"), matchMedia("(min-width: 1280px)")]; qs.forEach((q) => q.addEventListener("change", on)); return () => qs.forEach((q) => q.removeEventListener("change", on)); },
    () => (matchMedia("(min-width: 1280px)").matches ? 3 : matchMedia("(min-width: 768px)").matches ? 2 : 1),
    () => 3,
  );
}

/** The six areas packed into columns of near-equal height (Pulse ISA F44, ISC-1082): a two-check area stacks under
 *  a longer one instead of standing half empty beside it. Once the watchers report, each column's last card stretches to
 *  the row's foot; a first view lets every card size to its content (F67 wave 9: two stretched cards stood half empty). */
function AreaColumns({ areas, quiet }: { areas: Area[]; quiet?: Health }) {
  const n = useAreaColumns();
  const { calm } = useContext(FirstRun);
  // A first view with nothing caught and no sample for it packs the quiet catch card in with the areas.
  const cards: Array<{ key: string; area: Area | null }> = [...areas.map((a) => ({ key: a.key, area: a })), ...(quiet ? [{ key: "caught", area: null }] : [])];
  // A card's height in check rows: its header, summary and bar weigh about five rows. A first view lists every check
  // on its own row, so each check weighs one; the quiet catch card weighs about four.
  const cols = packColumns(cards, n, ({ area: a }) => !a ? 4 : calm ? a.checks.length + 4 : a.checks.filter((c) => c.state !== "unknown").length + (a.checks.some((c) => c.state === "unknown") ? 1 : 0) + 5);
  return (
    <div className="grid gap-5 min-w-0 items-start" style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }} data-area-columns={n}>
      {cols.map((col, i) => (
        <div key={i} className={"flex flex-col gap-5 min-w-0" + (calm ? "" : " self-stretch")}>
          {col.map((c, j) => c.area
            ? <AreaCard key={c.key} area={c.area} grow={!calm && j === col.length - 1} calm={calm} />
            : <QuietCaught key={c.key} data={quiet!} />)}
        </div>
      ))}
    </div>
  );
}

/**
 * An area's summary without its "X: No reading" parts, which the card gathers into one designed row instead (Pulse ISA
 * F67: a fresh install's areas read as a wall of "No reading"). An area whose summary holds nothing else draws no line at
 * all: its rows say what is read and what is not, so four cards never repeat one sentence (F67 wave 7). Pure.
 */
function calmSummary(area: Pick<Area, "summary" | "checks">): string {
  if (area.summary == null) return ""; // withheld while observer mode is on (Pulse ISA F73)
  const known = area.summary.split(" · ").map((s) => s.trim()).filter((s) => s && !/:\s*No reading$/i.test(s));
  if (known.length) return known.join(" · ");
  return area.checks.length ? "" : area.summary;
}

/** One check's row, opening to what it measures. A first view draws a live reading neutral and a sample reading healthy. */
function CheckRow({ c, calm }: { c: Check; calm: boolean }) {
  const COLOR = stateColors(calm);
  const live = calm && !c.sampled && c.state !== "unknown";
  const waiting = c.state === "unknown";
  return (
    <li className="min-w-0" data-pending-check={calm && waiting ? c.name : undefined} data-sample-check={c.sampled ? c.name : undefined}>
      <details className="group min-w-0">
        <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer rounded-[2px] hover:bg-surface-1 grid items-center gap-x-2.5 min-h-[30px] min-w-0" style={{ gridTemplateColumns: "10px minmax(0,1fr) auto" }} title={c.detail}>
          <Bead state={live ? "ok" : c.state} calm={calm} color={live ? LIVE : undefined} />
          <span className={`truncate text-[14.5px] ${calm || c.state === "ok" || waiting ? "font-medium text-ash" : "font-bold text-halo"}`}>{c.name}</span>
          <span className={"font-mono text-[12.5px] whitespace-nowrap" + (waiting && calm ? " text-pewter" : "")} style={waiting && calm ? undefined : { color: calm || c.state === "ok" ? "var(--bone)" : COLOR[c.state] }}>{waiting && calm ? "on first run" : c.readout}</span>
        </summary>
        <p data-literal className="pl-[20px] pb-2 pt-0.5 text-[13.5px] font-medium leading-snug text-bone [overflow-wrap:anywhere]">{c.detail}</p>
      </details>
    </li>
  );
}

function AreaCard({ area, grow = false, calm = false }: { area: Area; grow?: boolean; calm?: boolean }) {
  const { tag } = useContext(FirstRun);
  const COLOR = stateColors(calm), LABEL = stateLabels(calm);
  const Icon = ICON[area.key] ?? Eye;
  if (calm) {
    // A first view: every check on its own row in the order the area names them, no verdict capsule and no summary (nothing
    // is judged before the watchers run), and the card's own Sample mark when any row is a sample reading.
    const sampled = area.checks.filter((c) => c.sampled).length, waiting = area.checks.filter((c) => !c.sampled && c.state === "unknown").length, live = area.checks.length - sampled - waiting;
    const parts: Part[] = [{ key: "live", label: "read live", value: live, color: LIVE }, { key: "sample", label: "sample", value: sampled, color: COLOR.ok }, { key: "waiting", label: "on first run", value: waiting, color: COLOR.unknown }];
    return (
      <section className="contents" {...sampledScope(sampled && tag ? tag : null)}>
      <Region name={"area-" + area.key} accent={sampled ? COLOR.ok : LIVE} title={area.title} icon={<Icon className="w-4 h-4" />}
        meta={countWord(area.checks.length, "check")} actions={sampled && tag ? <SampleMark sample={tag} compact /> : undefined}>
        <SegmentBar name={"area-" + area.key} height={8} parts={parts} label={area.title + ": " + parts.map((p) => p.value + " " + p.label).join(", ")} />
        <ul className="flex flex-col min-w-0">
          {area.checks.map((c) => <CheckRow key={c.name} c={c} calm />)}
        </ul>
      </Region>
      </section>
    );
  }
  const checks = area.checks.map((c, i) => ({ c, i })).sort((a, b) => ORDER[a.c.state] - ORDER[b.c.state] || a.i - b.i).filter(({ c }) => c.state !== "unknown");
  const waiting = area.checks.filter((c) => c.state === "unknown");
  const summary = calmSummary(area);
  return (
    <Region name={"area-" + area.key} className={grow ? "flex-1" : undefined} accent={COLOR[area.state]} title={area.title} icon={<Icon className="w-4 h-4" />}
      meta={countWord(area.checks.length, "check")} actions={<Capsule color={COLOR[area.state]}>{LABEL[area.state]}</Capsule>}>
      {summary && <p className="text-[14px] font-medium leading-snug text-ash break-words">{summary}</p>}
      <SegmentBar name={"area-" + area.key} height={8} parts={STATES.map((s) => ({ key: s, label: LABEL[s].toLowerCase(), value: area.checks.filter((c) => c.state === s).length, color: COLOR[s] }))}
        label={area.title + ": " + STATES.map((s) => area.checks.filter((c) => c.state === s).length + " " + LABEL[s].toLowerCase()).join(", ")} />
      <ul className="flex flex-col min-w-0">
        {checks.map(({ c }) => <CheckRow key={c.name} c={c} calm={false} />)}
        {waiting.length > 0 && (
          <li className="min-w-0" data-waiting={waiting.length}>
            {/* the checks with no reading yet, gathered into one designed row: each named on a dashed tag, the row opening to
                what each measures (F67 wave 7: four cards repeated one "Waiting for a first reading" sentence) */}
            <details className="group min-w-0 mt-1 pt-2 border-t border-dashed border-[color:var(--line-2)]">
              <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer rounded-[2px] hover:bg-surface-1 flex flex-col gap-1.5 min-w-0" title="Open for what each check measures">
                <span className="flex items-center gap-2 min-w-0">
                  <Bead state="unknown" />
                  <span className="text-[12.5px] font-semibold text-pewter">Read on {waiting.length === 1 ? "its" : "their"} first run</span>
                  <span className="ml-auto font-mono text-[12.5px] text-pewter whitespace-nowrap">{waiting.length}</span>
                </span>
                <span className="flex flex-wrap gap-1.5 pl-[17px] min-w-0">
                  {waiting.map((c) => (
                    <span key={c.name} data-pending-check={c.name} className="inline-flex items-center rounded-full border border-dashed border-[color:var(--line-3)] px-2 py-[1px] text-[12.5px] font-medium text-ash max-w-full [overflow-wrap:anywhere]">{c.name}</span>
                  ))}
                </span>
              </summary>
              <ul className="pl-[20px] pb-2 pt-0.5 flex flex-col gap-1 min-w-0">
                {waiting.map((c) => <li key={c.name} data-literal className="text-[13.5px] font-medium leading-snug text-bone [overflow-wrap:anywhere]"><span className="font-semibold text-halo">{c.name}</span> · {c.detail}</li>)}
              </ul>
            </details>
          </li>
        )}
      </ul>
    </Region>
  );
}

/** Every check on the dial by state, the areas on the inner ring by theirs, and the counts and the line beside it. */
function HealthGlance({ data, areas, calm, tag }: { data: Health; areas: Area[]; calm: boolean; tag: SampleTag | null }) {
  const COLOR = stateColors(calm), LABEL = stateLabels(calm);
  const total = STATES.reduce((n, s) => n + data.counts[s], 0);
  const fv = firstViewCounts(areas);
  const caughtN = data.caught.length;
  const parts: Part[] = calm
    ? [{ key: "live", label: "Read live", value: fv.live, color: LIVE }, { key: "sample", label: "Sample", value: fv.sampled, color: COLOR.ok }, { key: "waiting", label: "On first run", value: fv.waiting, color: COLOR.unknown }].filter((p) => p.value > 0)
    : STATES.filter((s) => data.counts[s]).map((s) => ({ key: s, label: LABEL[s], value: data.counts[s], color: COLOR[s] }));
  const inner: Part[] = calm ? [] : STATES.map((s) => ({ key: s, label: LABEL[s] + " areas", value: data.areas.filter((a) => a.state === s).length, color: COLOR[s] })).filter((p) => p.value > 0);
  const tiles: Array<[string, number | string, string, string]> = calm
    ? [
      ["Read live", fv.live, "from this machine just now", LIVE],
      [tag ? "Sample readings" : "On first run", tag ? fv.sampled : fv.waiting, tag ? "until the watchers' first run" : "read once the watchers run", COLOR.ok],
      ["Caught", caughtN, partSample(data, "caught") ? "sample alerts in the last day" : caughtN ? "alerts in the last day" : "nothing so far", SERIES[1]],
      ["Checked", fmtClock(data.generated_at, "not yet"), "rereads every 15 seconds", SERIES[4]],
    ]
    : [
      ["Wrong", data.counts.bad, data.counts.bad ? "broken now" : "nothing broken", data.counts.bad ? COLOR.bad : "var(--ash)"],
      ["Watch", data.counts.watch, data.counts.watch ? "worth a look" : "nothing drifting", data.counts.watch ? COLOR.watch : "var(--ash)"],
      ["Healthy", data.counts.ok, data.counts.unknown ? data.counts.unknown + " more waiting for a first reading" : "every check has a reading", COLOR.ok],
      ["Checked", fmtClock(data.generated_at, "not yet"), "rereads every 15 seconds", SERIES[4]],
    ];
  const line = calm ? firstRunLine(fv) : null;
  // The dial's second line sits under "checks" in the ring, so a phone reads it too (F67 wave 9: the note beside it hides there).
  const sub = calm ? <><span className="block">checks</span><span className="block mt-0.5 font-mono font-normal text-[12px] text-ash">{fv.live} live · {fv.sampled ? fv.sampled + " sample" : fv.waiting + " to come"}</span></> : "checks";
  return (
    <section className="contents" {...sampledScope(calm ? tag : null)}>
    <Region name="watcher-glance" accent={calm ? COLOR.ok : COLOR[data.state]} title="Right now" icon={<Eye className="w-4 h-4" />} meta={countWord(total, "check") + " across " + countWord(data.areas.length, "area")}
      actions={calm && tag ? <SampleMark sample={tag} compact /> : undefined}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] gap-6 items-center min-w-0">
        <HaloDial name="watcher-checks" parts={parts} inner={inner} centre={total} sub={sub} note={calm ? undefined : data.counts.bad + " wrong · " + data.counts.watch + " to watch"}
          label={"Checks by state: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + (inner.length ? "; areas: " + inner.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") : "")} />
        <div className="flex flex-col gap-4 min-w-0">
          <p className="flex items-start gap-3.5 font-sans font-light text-[22px] sm:text-[28px] leading-[1.18] text-halo min-w-0 break-words">
            <span className="mt-[0.4em]"><Bead state={calm ? "ok" : data.state} size={11} calm={calm} color={calm ? LIVE : undefined} /></span>
            <span data-testid="watcher-line" className="min-w-0">{line ? line.lead : data.line}</span>
          </p>
          {line?.then && <p className="-mt-2 pl-[25px] text-[14.5px] font-medium leading-snug text-ash break-words">{line.then}</p>}
          <div className="grid grid-cols-2 gap-2.5 min-w-0" data-watcher-counts>
            {tiles.map(([k, v, sub, c]) => (
              <div key={k} className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
                <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
                <div className="font-sans font-light text-[28px] leading-tight tabular-nums" style={{ color: c }}>{v}</div>
                <div className="text-[12.5px] font-semibold text-ash leading-snug break-words">{sub}</div>
              </div>
            ))}
          </div>
          <Legend parts={calm ? parts : inner} />
        </div>
      </div>
    </Region>
    </section>
  );
}

/** The quiet window as a strip of its hours, none of them marked: a designed "nothing caught" rather than an empty box. */
function QuietHours({ hours }: { hours: number }) {
  const n = Math.max(1, Math.min(48, Math.round(hours)));
  return (
    <figure data-quiet-hours={n} className="m-0 flex flex-col gap-1 min-w-0 w-full sm:max-w-[420px]">
      <span aria-hidden className="flex gap-[3px] h-[14px] min-w-0">
        {Array.from({ length: n }, (_, i) => <span key={i} className="flex-1 rounded-[2px]" style={{ background: tint(SERIES[2], i === n - 1 ? 46 : 16) }} />)}
      </span>
      <figcaption className="flex justify-between text-[12px] font-semibold text-pewter"><span>{n} h ago</span><span>now</span></figcaption>
    </figure>
  );
}

/** A first view's catch card with nothing caught, packed in among the areas: what lands here, and the quiet hours so far. */
function QuietCaught({ data }: { data: Health }) {
  const window = data.caught_window_hours >= 24 ? "24 hours" : data.caught_window_hours === 1 ? "hour" : `${data.caught_window_hours} hours`;
  return (
    <Region name="watcher-caught" accent={SERIES[2]} title="Caught" icon={<AlertTriangle className="w-4 h-4" />} meta={"last " + window}
      actions={<Link href="/vigil" className="text-[13px] font-semibold text-ash hover:text-halo transition-colors">Every event on Vigil</Link>}>
      <div className="flex flex-col gap-3 min-w-0" data-caught-quiet>
        <div className="flex flex-col gap-0.5 min-w-0">
          <span className="text-[15px] font-bold text-halo">Nothing caught</span>
          <span className="text-[13.5px] font-medium leading-snug text-ash">An alert at medium or above from the machine, a service, a workflow or running work lands here.</span>
        </div>
        <QuietHours hours={data.caught_window_hours} />
      </div>
    </Region>
  );
}

function CaughtPanel({ data, calm, mark }: { data: Health; calm: boolean; mark?: ReactNode }) {
  const window = data.caught_window_hours >= 24 ? "24 hours" : data.caught_window_hours === 1 ? "hour" : `${data.caught_window_hours} hours`;
  const quiet = data.caught.length === 0;
  return (
    <Region name="watcher-caught" accent={quiet || calm ? SERIES[2] : "var(--warn)"} title={`Caught in the last ${window}`} icon={<AlertTriangle className="w-4 h-4" />} meta={data.caught_total > data.caught.length ? `${data.caught.length} of ${data.caught_total}` : String(data.caught_total)} actions={<>{mark}<Link href="/vigil" className="text-[13px] font-semibold text-ash hover:text-halo transition-colors">Every event on Vigil</Link></>}>
      {quiet ? (
        <div className="flex flex-col sm:flex-row sm:items-center gap-x-8 gap-y-3 min-w-0" data-caught-quiet>
          <div className="flex flex-col gap-0.5 min-w-0 flex-1">
            <span className="text-[15px] font-bold text-halo">Nothing caught</span>
            <span className="text-[13.5px] font-medium leading-snug text-ash">No machine, service, workflow or running-work alert at medium or above.</span>
          </div>
          <QuietHours hours={data.caught_window_hours} />
        </div>
      ) : (
        <>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-8 gap-y-3 min-w-0" data-caught-marks>
          <div className="flex flex-col gap-1.5 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">By severity, of the {data.caught.length} shown</span>
            {(() => { const sev: Part[] = [["critical", "var(--flare)"], ["high", "var(--warn)"], ["medium", SERIES[4]]].map(([k, c]) => ({ key: k!, label: k!, value: data.caught.filter((e) => e.severity === k).length, color: c! })).filter((p) => p.value > 0);
              const top = sev.reduce<Part | null>((m, p) => (m && m.value >= p.value ? m : p), null);
              return (
                <div className="flex items-center gap-5 min-w-0" data-caught-severity>
                  <Donut name="caught-severity" parts={sev} size={128} thickness={15} centre={data.caught.length} sub="shown" label={"Caught by severity: " + sev.map((p) => p.value + " " + p.label).join(", ")} />
                  <div className="flex flex-col gap-2 min-w-0">
                    {sev.map((p) => (
                      <div key={p.key} className="flex items-baseline gap-2 min-w-0">
                        <span aria-hidden className="block w-2.5 h-2.5 rounded-[3px] shrink-0 self-center" style={{ background: p.color }} />
                        <span className="font-sans font-light text-[24px] leading-none tabular-nums" style={{ color: p.color }}>{p.value}</span>
                        <span className="text-[13.5px] font-semibold text-ash">{p.label}</span>
                      </div>
                    ))}
                    {top && <span className="text-[12.5px] font-semibold text-pewter leading-snug">mostly {top.label}</span>}
                  </div>
                </div>
              ); })()}
          </div>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-[12.5px] font-semibold text-pewter">By where it came from</span>
            {(() => { const m = new Map<string, number>(); for (const e of data.caught) m.set(e.source, (m.get(e.source) ?? 0) + 1); const rows = [...m].sort((a, b) => b[1] - a[1]); const C = [SERIES[3], SERIES[4], SERIES[5], SERIES[7], SERIES[2], SERIES[1]];
              return rows.slice(0, 5).map(([k, v], i) => <BarRow key={k} label={k} value={v} max={rows[0]![1]} color={C[i % C.length]!} />); })()}
          </div>
        </div>
        <ul className="grid gap-x-10 xl:grid-cols-2 min-w-0">
          {data.caught.map((e) => (
            <li key={`${e.ts}-${e.title}`} className="min-w-0">
              <details className="group min-w-0">
                <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer min-w-0 rounded-[2px] hover:bg-surface-1" title={e.summary ?? e.title}>
                  <span className="grid gap-x-2 gap-y-0.5 min-h-[28px] py-1 sm:py-0 items-center min-w-0 grid-cols-[10px_minmax(0,1fr)] sm:grid-cols-[10px_minmax(0,1fr)_auto]">
                    <span aria-hidden className="block w-[3px] rounded-[1px] row-span-2 sm:row-span-1 self-center" style={e.severity === "medium" ? { height: 11, background: "var(--ash)" } : { height: 16, background: "var(--halo)", boxShadow: "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" }} />
                    <span className="min-w-0 text-[14.5px] font-semibold text-halo leading-snug break-words sm:truncate">{e.title}</span>
                    <span className={"font-mono text-[12.5px] whitespace-nowrap " + (e.severity === "critical" ? "text-flare" : "text-pewter")}>{fmtClock(e.ts)} · {e.source}</span>
                  </span>
                </summary>
                <p data-literal className="pl-[18px] pb-2 pt-0.5 text-[13.5px] font-medium leading-snug text-bone [overflow-wrap:anywhere]"><span className="font-bold text-halo">{e.title}</span>{e.summary && e.summary !== e.title ? <> · {e.summary}</> : null}</p>
              </details>
            </li>
          ))}
        </ul>
        </>
      )}
    </Region>
  );
}

/**
 * A first view's one strip: the page's one action that starts the watchers, and what is live and what is a sample. With the
 * vigil sample laid over the parts no watcher has filled, it is that sample's mark and action; without one (a sample that
 * did not load) it copies the same Vigil install as a prompt.
 */
function FirstRunStrip({ tag }: { tag: SampleTag | null }) {
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  // Observer mode hides what the watchers read, so an empty-looking answer is no first run: no setup step (Pulse ISA ISC-1447).
  const { observerMode } = useObserverMode();
  const copy = async () => {
    if (!START) return;
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(START.prompt);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  const words = "Load, disk, processes and Pulse itself are this machine's own, read just now. Nothing is judged before the watchers' first run.";
  if (tag) {
    return (
      <div data-first-run className="flex flex-col gap-1.5 min-w-0">
        <div data-band="sample" className="flex min-w-0"><SampleMark sample={tag} /></div>
        <p className="text-[13px] leading-snug text-ash min-w-0">{words}</p>
      </div>
    );
  }
  return (
    <div data-first-run className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0 rounded-lg px-3 py-2"
      style={{ background: tint(SERIES[2], 8), boxShadow: "inset 0 0 0 1px " + tint(SERIES[2], 30) }}>
      <span className="inline-flex items-center gap-1.5 rounded-full border border-[color:var(--line-3)] px-2 py-[1px] text-[11.5px] font-semibold uppercase tracking-[0.06em] text-halo whitespace-nowrap">
        <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: SERIES[2] }} />Live
      </span>
      <span className="min-w-0 text-[13px] leading-snug text-ash">Not template content: {words} Most watchers have not run yet, so most checks wait for their first reading.</span>
      {START && !observerMode && (
        <button type="button" onClick={copy} title={START.prompt}
          className="inline-flex items-center gap-1.5 min-h-[30px] min-w-0 max-w-full rounded-md border border-[color:var(--line-3)] bg-[color:var(--surface-3)] px-2.5 py-1 text-left text-[13px] font-semibold leading-snug text-halo cursor-pointer hover:border-[color:var(--halo)] transition-colors">
          <ClipboardCopy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">Start the watchers</span>
        </button>
      )}
      {state === "copied" && <span role="status" className="text-[12px] text-pewter">Prompt copied. Paste it into your assistant.</span>}
      {state === "manual" && START && (
        <span role="status" className="flex flex-col gap-1 basis-full min-w-0 text-[12px] text-pewter">
          Copy this into your assistant:
          <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{START.prompt}</code>
        </span>
      )}
    </div>
  );
}

export default function WatcherPage() {
  const { data, isError } = useApi<Health>("/api/vigil/health", { refetchInterval: POLL_MS, staleTime: 5_000 });
  const ok = !!data && data.available !== false;
  // Before Vigil's first tick the vigil sample stands in for each reading no watcher has made (Pulse ISA F67).
  const tag = ok ? partSample(data, "checks") : null;
  const caughtTag = ok ? partSample(data, "caught") : null;
  // a fresh install's first view: the watchers have not run, or most checks still wait for a first reading
  const calm = ok && (!!tag || isFirstRun(data.counts));
  const areas = ok ? (calm && tag && data.sample_checks ? firstViewAreas(data.areas, data.sample_checks) : data.areas) : [];

  return (
    <PageShell>
      <PageHeader icon={Eye} title="Watcher" subtitle="Whether LifeOS is healthy right now: the machine, running work, scheduled work, services, storage, and the watchers themselves" />
      {!ok ? (
        <QuietState tone={isError ? "warn" : "quiet"} icon={<Eye className="w-4 h-4" />} title={isError ? "The health read is unavailable" : data?.reason ?? "Reading the health of every area"} body={isError ? "The watchers keep running on their own; their verdict draws here when Pulse answers." : "The machine, running work, scheduled work, watchers, services and storage draw here in a moment."} />
      ) : (
        <FirstRun.Provider value={{ calm, tag }}>
        <div data-testid="watcher-page" className="flex flex-col gap-y-8 min-w-0">
          {calm && <FirstRunStrip tag={tag} />}
          <HealthGlance data={data} areas={areas} calm={calm} tag={tag} />

          <p className="-mb-6 text-[13px] font-semibold text-pewter">Open any check for what it measures and where its limit is.</p>
          <AreaColumns areas={areas} quiet={calm && data.caught.length === 0 ? data : undefined} />

          {!(calm && data.caught.length === 0) && (
            <section className="contents" {...sampledScope(caughtTag)}>
              <CaughtPanel data={data} calm={calm} mark={caughtTag ? <SampleMark sample={caughtTag} compact /> : undefined} />
            </section>
          )}

          <section id="running" className="flex flex-col gap-y-6 min-w-0 scroll-mt-24">
            <h2 className="font-sans font-light text-[24px] leading-[1.2] text-halo">Long-running work</h2>
            <RunningWork calm={calm} />
          </section>
        </div>
        </FirstRun.Provider>
      )}
    </PageShell>
  );
}
