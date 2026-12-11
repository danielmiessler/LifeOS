"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { selectAgents, useAgentsSelection, type AgentsSelection } from "@/lib/agents-selection";
import { useDevRuns, useDevView } from "@/hooks/useDev";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { devViewRow } from "@/components/dev/dev-model";
import { VendorMark } from "@/components/ui/VendorMark";
import { alpha, fmtAgo, fmtClock, foldStage, modelLabel, nameLabel, stateLabel, toolLabel, type MemberWire, type TeamViewWire } from "@/components/teams/model";
import { UnifiedEmpty, UnifiedSkeleton, UnifiedStyles, useNow } from "./unified-chrome";
import { TrackSamplesContext, useLiveTeamView, useTeamList } from "./unified-data";
import { TrackKey } from "./UnifiedOverview";
import { UnifiedOverview } from "./UnifiedStage";
import {
  clockOrder,
  clockTicks,
  clockWindow,
  clockX,
  concurrency,
  endedAt,
  isEnded,
  memberSpan,
  parseUnifiedView,
  runHref,
  runKey,
  runNumbers,
  selectsRun,
  sourceIsa,
  sourceSelection,
  TRACKS,
  unifiedSources,
  unifiedTotals,
  withUnifiedView,
  ZOOMS,
  type ClockWindow,
  type UnifiedRun,
  type UnifiedSource,
  type UnifiedViewId,
  type Zoom,
} from "./unified-model";

/**
 * Unified on /agents (Pulse ISA F41, ISC-768 to ISC-771, ISC-776 to ISC-778): all dev work at once, both tracks.
 *
 * It opens on the overview: every live Native session that spawned agents and every live Team run as its own small
 * picture of its agents at work (src/components/unified/UnifiedOverview.tsx). One click away, kept in the address as
 * `?view=clock`, is the clock: each run a band in its track's colour and each agent a lane on one shared time axis,
 * with what each is doing now in words. Over both, the totals of the two tracks.
 *
 * It reads only through GET hooks (Native: src/hooks/useDev.ts; Team: ./unified-data.ts), and only live runs' views
 * are polled. A pick makes the run the page's selection, so the Dossier band above follows; each run links to its own tab.
 *
 * A track that never ran is drawn from its shipped sample (Pulse ISA F67) under its Sample mark, and its runs count in
 * the totals only while every track is a sample, so a sample is never added to the reader's own numbers.
 */

/** A pick on Unified: the run becomes the page's one selection (`?focus=`), so the Dossier band follows it. */
export function pickUnifiedRun(run: Pick<UnifiedRun, "selection">, select: (sel: AgentsSelection) => void = selectAgents): void {
  select(run.selection);
}

/** Put the open view in the address without a navigation (`?view=clock`, or none for the overview), so a link or a reload reopens it. */
export function writeUnifiedView(view: UnifiedViewId): void {
  if (typeof window === "undefined") return;
  window.history.replaceState(window.history.state, "", withUnifiedView(window.location.href, view));
}

/** Lanes a run draws for its own agents before the rest share one lane (the lead and the busiest first). */
const RUN_LANES = 8;

export default function UnifiedBoard() {
  const dev = useDevRuns();
  const teams = useTeamList();
  const devSample = dev.sample;
  const teamSample = teams.sample;
  const samples = useMemo<TrackSamples>(() => ({ ...(devSample ? { native: devSample } : {}), ...(teamSample ? { team: teamSample } : {}) }), [devSample, teamSample]);
  const shared = useAgentsSelection();
  const now = useNow(1000);
  const [view, setView] = useState<UnifiedViewId>("overview");
  // Read after mount: the static export pre-renders this page with no address.
  useEffect(() => setView(parseUnifiedView(window.location.search)), []);
  const chooseView = (v: UnifiedViewId) => {
    setView(v);
    writeUnifiedView(v);
  };
  const sources = useMemo(() => unifiedSources(dev.data ?? [], teams.data ?? []), [dev.data, teams.data]);

  return (
    <div className="w-full max-w-[1680px] mx-auto px-3 sm:px-5 lg:px-6 pt-3 pb-5 space-y-5 min-w-0" data-tab="unified">
      <UnifiedStyles />
      {dev.isLoading || teams.isLoading ? (
        <UnifiedSkeleton label="Loading the live work of both tracks" />
      ) : (
        <Gather
          sources={sources}
          acc={[]}
          render={(runs) => (
            <UnifiedView
              runs={runs}
              now={now}
              selected={shared}
              onPick={(r) => pickUnifiedRun(r)}
              view={view}
              onView={chooseView}
              unreachable={{ native: dev.isError, team: teams.isError }}
              samples={samples}
            />
          )}
        />
      )}
    </div>
  );
}

/**
 * Reads each live run's view through its own track's hook, one run per link of the chain, and hands the whole set to
 * `render` at the end. A chain, not a list, because a hook cannot be called once per item of a list that changes length.
 */
function Gather({ sources, acc, render }: { sources: UnifiedSource[]; acc: UnifiedRun[]; render: (runs: UnifiedRun[]) => ReactNode }) {
  if (sources.length === 0) return <>{render(acc)}</>;
  const [head, ...rest] = sources;
  const key = `${head.track}:${head.run.id}`;
  return head.track === "native" ? (
    <NativeLink key={key} source={head} rest={rest} acc={acc} render={render} />
  ) : (
    <TeamLink key={key} source={head} rest={rest} acc={acc} render={render} />
  );
}

type LinkProps<S> = { source: S; rest: UnifiedSource[]; acc: UnifiedRun[]; render: (runs: UnifiedRun[]) => ReactNode };

function fed(source: UnifiedSource, q: { data?: TeamViewWire | null; isLoading: boolean; error: Error | null }): UnifiedRun {
  return {
    track: source.track,
    id: source.run.id,
    title: source.run.title,
    started: source.run.started,
    criteria: source.run.criteria,
    isa: sourceIsa(source),
    ended: source.ended ?? null,
    selection: sourceSelection(source),
    view: q.data ?? null,
    loading: q.isLoading,
    error: q.error ? q.error.message : null,
  };
}

function NativeLink({ source, rest, acc, render }: LinkProps<Extract<UnifiedSource, { track: "native" }>>) {
  const q = useDevView(source.run.id, devViewRow(source.run, null), source.ended === undefined);
  return <Gather sources={rest} acc={[...acc, fed(source, q)]} render={render} />;
}

function TeamLink({ source, rest, acc, render }: LinkProps<Extract<UnifiedSource, { track: "team" }>>) {
  const q = useLiveTeamView(source.run.id, source.ended === undefined);
  return <Gather sources={rest} acc={[...acc, fed(source, q)]} render={render} />;
}

/* ── the view ── */

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Each track's Sample tag while its list is the shipped sample. */
export type TrackSamples = Partial<Record<"native" | "team", SampleTag>>;

/**
 * The runs the totals count: every run while every track is a sample (the page is all sample, under its marks); else
 * only the runs of tracks that are the reader's own, so a sampled track never adds to the reader's numbers.
 */
export function countedRuns(runs: UnifiedRun[], samples: TrackSamples): UnifiedRun[] {
  const allSampled = !!samples.native && !!samples.team;
  return allSampled ? runs : runs.filter((r) => !samples[r.track]);
}

const VIEWS: Array<{ id: UnifiedViewId; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "clock", label: "Clock" },
];

/**
 * The whole of Unified for a set of runs: the header with the view switch, the totals, then the open view (the
 * overview of run pictures, or the clock). `runs` come in any order; each view orders them itself.
 */
export function UnifiedView({
  runs,
  now,
  selected,
  onPick,
  view = "overview",
  onView = () => {},
  unreachable = { native: false, team: false },
  initialZoom = "all",
  samples = {},
}: {
  runs: UnifiedRun[];
  now: number;
  selected: AgentsSelection | null;
  onPick: (run: UnifiedRun) => void;
  view?: UnifiedViewId;
  onView?: (v: UnifiedViewId) => void;
  unreachable?: { native: boolean; team: boolean };
  initialZoom?: Zoom;
  /** Each track's Sample tag while it is the shipped sample: its mark is drawn, and its runs count only when all are. */
  samples?: TrackSamples;
}) {
  const totals = unifiedTotals(countedRuns(runs, samples), now);
  const liveRuns = runs.filter((r) => !isEnded(r)).length;
  const marks = [samples.native, samples.team].filter((t, i, all): t is SampleTag => !!t && all.findIndex((x) => x?.source === t.source) === i);

  if (runs.length === 0) {
    return (
      <UnifiedEmpty>
        <p className="mt-3 text-bone font-medium text-[16px] leading-relaxed">
          When a Native session spawns agents or a Team run starts, it appears here beside the others: every agent drawn at work, both tracks together.
        </p>
        <p className="mt-3 text-ash font-medium text-[14px]">When a track has no live run, its latest ended run shows here, marked Ended.</p>
        {(unreachable.native || unreachable.team) && (
          <p className="mt-3 text-[13.5px] font-semibold" style={{ color: "var(--warn)" }}>
            {unreachable.native && unreachable.team ? "The Native and Team records are" : unreachable.native ? "The Native record is" : "The Team record is"} not being served yet, so {unreachable.native && unreachable.team ? "their" : "its"} runs cannot show here.
          </p>
        )}
      </UnifiedEmpty>
    );
  }

  const nTrack = totals.native.runs;
  const tTrack = totals.team.runs;
  const lead = [
    nTrack ? plural(nTrack, "Native session", "Native sessions") : null,
    tTrack ? plural(tTrack, "Team run", "Team runs") : null,
  ].filter(Boolean).join(" and ");
  // A track with no live run shows its last ended one, and the header says which (ISC-808).
  const idle = runs.filter(isEnded).map((r) => `${TRACKS[r.track].label} ended ${endedAt(r.ended as string, now)}`);
  const said =
    liveRuns === 0
      ? `Nothing is building right now. The last run of each track is shown, ended.`
      : `${lead} ${liveRuns === 1 ? "is" : "are"} building right now, ${plural(totals.working, "agent", "agents")} working.${idle.length ? ` ${idle.join(", ")}.` : ""}`;
  // A sampled track is an example, never live work (Pulse ISA F67): the line says so before it counts anything.
  const headline = marks.length > 0 ? `In this sample, ${said.charAt(0).toLowerCase()}${said.slice(1)}` : said;

  return (
    <TrackSamplesContext.Provider value={samples}>
    <div data-unified data-view={view} className="space-y-5 min-w-0">
      <section aria-labelledby="unified-title" className="min-w-0">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <div className="flex items-center gap-3 min-w-0">
              <h2 id="unified-title" className="uv-title">All Dev Work</h2>
              {/* One small tag for the section; the page's one action is the band's mark above (Pulse ISA F67). */}
              {marks[0] && (
                <span data-unified-sample className="min-w-0">
                  <SampleMark sample={marks[0]} compact />
                </span>
              )}
            </div>
            <p className="mt-1 text-[14.5px] font-medium text-bone leading-snug">
              {headline}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <TrackKey />
            <div role="group" aria-label="Unified view" className="flex rounded-md p-0.5" style={{ border: "1px solid var(--line-2)" }}>
              {VIEWS.map((v) => (
                <button
                  key={v.id}
                  type="button"
                  data-unified-view={v.id}
                  aria-pressed={view === v.id}
                  onClick={() => onView(v.id)}
                  className="rounded-[5px] px-3 py-1 text-[13px] font-semibold whitespace-nowrap transition-colors"
                  style={view === v.id ? { background: alpha("var(--hand)", 0.14), color: "var(--hand)" } : { color: "var(--ash)" }}
                >
                  {v.label}
                </button>
              ))}
            </div>
          </div>
        </div>
        <Totals totals={totals} />
        {(unreachable.native || unreachable.team) && (
          <p className="mt-2 text-[13px] font-semibold" style={{ color: "var(--warn)" }}>
            {unreachable.native ? "The Native record" : "The Team record"} is not being served, so only the other track is shown.
          </p>
        )}
      </section>

      {view === "overview" ? (
        <UnifiedOverview
          runs={runs}
          now={now}
          selected={(r) => selectsRun(selected, r)}
          onPick={onPick}
          firstFeatured={runs.find((r) => selectsRun(selected, r)) ? runKey(runs.find((r) => selectsRun(selected, r))!) : null}
        />
      ) : (
        <ClockView runs={runs} now={now} selected={selected} onPick={onPick} initialZoom={initialZoom} />
      )}
    </div>
    </TrackSamplesContext.Provider>
  );
}

/** The second view (ISC-768, ISC-770, ISC-777): every run a band, every agent a lane, all on one shared clock. */
function ClockView({ runs, now, selected, onPick, initialZoom }: { runs: UnifiedRun[]; now: number; selected: AgentsSelection | null; onPick: (r: UnifiedRun) => void; initialZoom: Zoom }) {
  const [zoom, setZoom] = useState<Zoom>(initialZoom);
  const ordered = clockOrder(runs);
  const w = clockWindow(runs, now, zoom);
  return (
    <section aria-labelledby="unified-clock-title" data-clock data-t0={w.t0} data-t1={w.t1} className="halo-section min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2 mb-3">
        <h3 id="unified-clock-title" className="uv-title">The Clock</h3>
        <div role="group" aria-label="Clock window" className="flex flex-wrap gap-1.5">
          {ZOOMS.map((z) => (
            <button
              key={z.id}
              type="button"
              aria-pressed={zoom === z.id}
              data-zoom={z.id}
              onClick={() => setZoom(z.id)}
              className="rounded-md px-2.5 py-1 text-[12.5px] font-semibold border whitespace-nowrap transition-colors"
              style={zoom === z.id ? { borderColor: "var(--hand)", color: "var(--hand)" } : { borderColor: "var(--line-2)", color: "var(--ash)" }}
            >
              {z.label}
            </button>
          ))}
        </div>
      </div>
      <ClockAxis w={w} />
      <Ribbon runs={runs} w={w} now={now} />
      <div className="space-y-3 mt-2">
        {ordered.map((r) => (
          <RunBlock key={`${r.track}:${r.id}`} run={r} w={w} now={now} selected={selectsRun(selected, r)} onPick={onPick} />
        ))}
      </div>
      <p className="mt-3 text-[12.5px] font-medium text-pewter leading-snug">
        Each bar is an agent at work; each mark on it is one of its latest tool calls. The right edge is now.
      </p>
    </section>
  );
}

/* ── totals ── */

function Totals({ totals }: { totals: ReturnType<typeof unifiedTotals> }) {
  const floor = totals.toolsFloor ? "+" : "";
  const stats: Array<{ id: string; label: string; value: number; native: number; team: number; shown?: string; title?: string }> = [
    { id: "runs", label: "Runs live", value: totals.runs, native: totals.native.runs, team: totals.team.runs },
    { id: "working", label: "Agents working", value: totals.working, native: totals.native.working, team: totals.team.working },
    {
      id: "tools",
      label: "Tool calls · 10 min",
      value: totals.tools10m,
      native: totals.native.tools10m,
      team: totals.team.tools10m,
      shown: `${totals.tools10m}${floor}`,
      title: totals.toolsFloor ? "At least this many: each agent's record carries its five newest calls, and some agent made all five in the last ten minutes." : undefined,
    },
    { id: "closed", label: "Criteria closed", value: totals.closed, native: totals.native.closed, team: totals.team.closed, title: "Criteria of each live run's ISA ticked with evidence, summed over the runs" },
  ];
  return (
    <dl className="mt-4 grid grid-cols-2 lg:grid-cols-4 gap-x-6 gap-y-5">
      {stats.map((s) => (
        <div key={s.id} data-total={s.id} data-value={s.value} data-native={s.native} data-team={s.team} title={s.title} className="min-w-0">
          <dt className="text-[12.5px] font-semibold text-pewter">{s.label}</dt>
          <dd className="mt-0.5">
            <span className="block text-halo tabular-nums" style={{ fontFamily: "var(--jura)", fontSize: 34, fontWeight: 300, lineHeight: 1.15 }}>
              {s.shown ?? s.value}
            </span>
            <SplitBar native={s.native} team={s.team} />
            <span className="mt-1 flex flex-wrap gap-x-2 font-mono text-[12px] leading-snug">
              <span style={{ color: TRACKS.native.color }}>{`Native ${s.native}`}</span>
              <span className="text-pewter">·</span>
              <span style={{ color: TRACKS.team.color }}>{`Team ${s.team}`}</span>
            </span>
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** One bar split between the tracks by their share; an empty track bar when both are zero. */
function SplitBar({ native, team }: { native: number; team: number }) {
  const sum = native + team;
  return (
    <span aria-hidden className="mt-2 flex h-[5px] rounded-full overflow-hidden" style={{ background: "var(--line-1)", maxWidth: 220 }}>
      {sum > 0 && <span style={{ width: `${(native / sum) * 100}%`, background: TRACKS.native.color }} />}
      {sum > 0 && <span style={{ width: `${(team / sum) * 100}%`, background: TRACKS.team.color }} />}
    </span>
  );
}

/* ── the clock ── */

/** Every row of the clock lays out on this one grid, so every lane spans the same width and the same window. */
const ROW_GRID = "grid grid-cols-1 md:grid-cols-[minmax(200px,300px)_minmax(0,1fr)] md:gap-x-5 min-w-0";
/** The least gap, in percent of the lane, between two tick labels on a phone. */
const PHONE_TICK_GAP = 16;
/** The rail every run block draws on its left; rows outside a block keep the same inset so lanes line up. */
const RAIL = 3;

/** The tick lines and the now edge, drawn in every lane so they read as one grid down the clock. */
function Grid({ ticks }: { ticks: Array<{ x: number; hinge?: boolean }> }) {
  return (
    <>
      {ticks.map((t, i) => (
        <span
          key={i}
          aria-hidden
          className="absolute top-0 bottom-0"
          style={t.hinge ? { left: `${t.x}%`, width: 0, borderLeft: "1px dashed var(--line-3)" } : { left: `${t.x}%`, width: 1, background: "var(--line-1)" }}
        />
      ))}
      <span aria-hidden className="absolute top-0 bottom-0 right-0" style={{ width: 1, background: alpha("var(--hand)", 0.55) }} />
    </>
  );
}

/**
 * The one time axis (ISC-770): round times along the top, now at the right edge. On a folded clock a dashed hinge
 * marks where the pressed past ends and the last hour begins, and the caption says so.
 */
function ClockAxis({ w }: { w: ClockWindow }) {
  const ticks = clockTicks(w).filter((t) => t.x < 92);
  // On a phone a label needs about a seventh of the lane: a tick nearer than that to the last one kept (the hinge always
  // kept) shows from sm up only, so labels never run into each other.
  // The "now" label at the right edge counts as kept, so no tick label runs into it either.
  const kept: number[] = [100];
  const phone = new Set<number>();
  for (const t of [...ticks].sort((a, b) => Number(!!b.hinge) - Number(!!a.hinge) || a.x - b.x)) {
    if (t.hinge || kept.every((x) => Math.abs(x - t.x) >= PHONE_TICK_GAP)) {
      phone.add(t.t);
      kept.push(t.x);
    }
  }
  const from = fmtClock(new Date(w.t0).toISOString());
  return (
    <div className={ROW_GRID} style={{ paddingLeft: RAIL + 12 }}>
      <div className="hidden md:flex flex-col justify-end text-[12px] font-semibold text-pewter pb-1 leading-snug">
        <span>{`${from} to now`}</span>
        {w.hinge != null && <span className="font-medium">{`before ${fmtClock(new Date(w.hinge).toISOString())} pressed left`}</span>}
      </div>
      <div data-clock-axis className="relative h-7 border-b border-line-1">
        {ticks.map((t) => (
          <span
            key={t.t}
            data-tick={t.t}
            data-hinge={t.hinge ? "true" : undefined}
            className={`absolute bottom-1 font-mono text-[11.5px] whitespace-nowrap ${t.hinge ? "text-bone font-bold" : "text-ash"} ${phone.has(t.t) ? "" : "hidden sm:block"}`}
            style={{ left: `${t.x}%`, transform: t.x < 6 ? "none" : "translateX(-50%)" }}
          >
            {fmtClock(new Date(t.t).toISOString())}
          </span>
        ))}
        <span className="absolute bottom-1 right-0 font-mono text-[11.5px] font-bold" style={{ color: "var(--hand)" }}>
          now
        </span>
      </div>
    </div>
  );
}

/** How many agents were at work when, stacked by track over the shared clock. */
function Ribbon({ runs, w, now }: { runs: UnifiedRun[]; w: ClockWindow; now: number }) {
  const pts = concurrency(runs, w, now);
  const peak = Math.max(1, ...pts.map((p) => p.native + p.team));
  const H = 56;
  const X = (t: number) => clockX(t, w) * 10;
  const Y = (v: number) => H - (v / peak) * (H - 4);
  const nativeTop = pts.map((p) => `${X(p.t).toFixed(1)},${Y(p.native).toFixed(1)}`);
  const teamTop = pts.map((p) => `${X(p.t).toFixed(1)},${Y(p.native + p.team).toFixed(1)}`);
  const nativeArea = `M0,${H} L${nativeTop.join(" L")} L1000,${H} Z`;
  const teamArea = `M${teamTop.join(" L")} L${[...nativeTop].reverse().join(" L")} Z`;
  const nowNative = pts[pts.length - 1]?.native ?? 0;
  const nowTeam = pts[pts.length - 1]?.team ?? 0;
  return (
    <div className={ROW_GRID} style={{ paddingLeft: RAIL + 12 }}>
      <div className="py-2 min-w-0">
        <div className="text-[13px] font-semibold text-bone">Agents at work</div>
        <div className="font-mono text-[12px] text-pewter leading-snug">
          {`now ${nowNative + nowTeam} · peak ${peak}`}
        </div>
      </div>
      <div data-ribbon className="relative" style={{ height: H }}>
        <Grid ticks={clockTicks(w)} />
        <svg viewBox={`0 0 1000 ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full" aria-label={`Agents at work over time: ${nowNative} Native and ${nowTeam} Team now, at most ${peak} at once`} role="img">
          <path d={nativeArea} fill={alpha(TRACKS.native.color, 0.32)} />
          <path d={teamArea} fill={alpha(TRACKS.team.color, 0.36)} />
          <polyline points={nativeTop.join(" ")} fill="none" stroke={TRACKS.native.color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          <polyline points={teamTop.join(" ")} fill="none" stroke={TRACKS.team.color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
    </div>
  );
}

/** A member's line in words: what it is doing now, or what it last did and when. */
function doingNow(m: MemberWire, now: number): string {
  const last = m.lastTool;
  const call = last ? `${toolLabel(last.name)}${last.summary ? ` · ${last.summary}` : ""}` : null;
  switch (m.state) {
    case "working":
      return call ? `Now: ${call}` : "Working, no tool call yet";
    case "stalled":
      return `Stalled: silent since ${fmtAgo(m.lastActive, now)}`;
    case "done":
      return call ? `Done ${fmtAgo(m.lastActive, now)} · last: ${call}` : `Done ${fmtAgo(m.lastActive, now)}`;
    case "idle":
      return call ? `Idle · last: ${call}, ${fmtAgo(last?.at ?? null, now)}` : "Idle";
    default:
      return "Not started";
  }
}

function stateTone(state: MemberWire["state"], color: string): string {
  if (state === "working") return color;
  if (state === "stalled") return "var(--flare)";
  if (state === "done") return "var(--ok)";
  return "var(--pewter)";
}

/** One live run: its header in its track's colour and one lane per agent, all on the shared clock. */
function RunBlock({ run, w, now, selected, onPick }: { run: UnifiedRun; w: ClockWindow; now: number; selected: boolean; onPick: (r: UnifiedRun) => void }) {
  const track = TRACKS[run.track];
  const c = track.color;
  const n = runNumbers(run, now);
  const ticks = clockTicks(w);
  const members = run.view?.members ?? [];
  const { lead, shown, folded } = foldStage(members, RUN_LANES);
  const lanes = [...(lead ? [lead] : []), ...shown];
  const startMs = Date.parse(run.started);
  const a = clockX(startMs, w);
  const ended = isEnded(run);
  const endMs = ended ? Date.parse(run.ended as string) : NaN;
  const b = Number.isFinite(endMs) ? clockX(endMs, w) : 100;
  const meta = [
    `started ${fmtClock(run.started)}`,
    ended ? `Ended ${endedAt(run.ended as string, now)}` : null,
    !ended && run.view ? `${n.working} of ${plural(n.agents, "agent", "agents")} working` : null,
    !ended && run.view ? `${n.tools10m}${n.toolsFloor ? "+" : ""} calls in 10 min` : null,
    n.total ? `${n.closed}/${n.total} criteria closed` : null,
  ].filter(Boolean);

  return (
    <section
      data-run={run.id}
      data-track={run.track}
      data-track-color={c}
      data-selected={selected ? "true" : undefined}
      data-ended={ended ? "true" : undefined}
      aria-label={`${track.label}: ${run.title}${ended ? ", ended" : ""}`}
      className="rounded-r-md min-w-0 transition-colors"
      style={{
        borderLeft: `${RAIL}px solid ${c}`,
        paddingLeft: 12,
        background: `linear-gradient(90deg, ${alpha(c, selected ? 0.16 : 0.07)}, transparent 55%)`,
        boxShadow: selected ? `inset 0 0 0 1px ${alpha("var(--hand)", 0.6)}` : "none",
      }}
    >
      <div className={ROW_GRID}>
        <div className="py-2 pr-2 min-w-0">
          <div className="flex items-start gap-2 min-w-0">
            <span data-track-label className="shrink-0 mt-[3px] rounded-sm px-1.5 py-px font-mono text-[11px] font-bold uppercase tracking-wide" style={{ color: c, background: alpha(c, 0.16), border: `1px solid ${alpha(c, 0.45)}` }}>
              {track.label}
            </span>
            <button
              type="button"
              data-pick={run.id}
              aria-current={selected ? "true" : undefined}
              onClick={() => onPick(run)}
              title={`${run.title}: select it, so the band above shows it`}
              className={`min-w-0 text-left text-[15px] font-bold leading-snug line-clamp-2 [overflow-wrap:anywhere] hover:text-halo ${selected ? "text-hand" : "text-bone"}`}
            >
              {run.title}
            </button>
          </div>
          <div className="mt-1 font-mono text-[12px] text-pewter leading-snug [overflow-wrap:anywhere]">{meta.join(" · ")}</div>
          <a
            href={runHref(run)}
            data-open-tab={track.tab}
            className="mt-1 inline-flex items-center gap-1 text-[12.5px] font-semibold underline decoration-dotted underline-offset-4 hover:text-halo"
            style={{ color: c }}
          >
            {`Open on the ${track.label} tab`}
            <span aria-hidden>→</span>
          </a>
        </div>
        <div className="relative min-h-[18px] md:min-h-0" data-run-lane>
          <Grid ticks={ticks} />
          <span
            data-run-span
            data-start={startMs}
            className={`${ended ? "" : "uv-live "}absolute rounded-full`}
            title={`${track.label} · started ${fmtClock(run.started)}${ended ? ` · ended ${endedAt(run.ended as string, now)}` : ""}`}
            style={{ left: `${a}%`, right: `${100 - b}%`, top: "50%", height: 8, marginTop: -4, background: ended ? alpha(c, 0.4) : `linear-gradient(90deg, ${alpha(c, 0.35)}, ${c}, ${alpha(c, 0.35)})` }}
          />
        </div>
      </div>

      {run.loading && !run.view && <div className="pb-2 text-[13px] font-medium text-ash">Reading its agents…</div>}
      {!run.loading && !run.view && (
        <div className="pb-2 text-[13px] font-medium" style={{ color: "var(--warn)" }}>
          {`Its view could not be read${run.error ? `: ${run.error}` : "."}`}
        </div>
      )}
      {lanes.map((m) => (
        <AgentRow key={m.name} m={m} run={run} w={w} ticks={ticks} now={now} />
      ))}
      {folded.length > 0 && <FoldedRow members={folded} run={run} w={w} ticks={ticks} now={now} />}
    </section>
  );
}

function AgentRow({ m, run, w, ticks, now }: { m: MemberWire; run: UnifiedRun; w: ClockWindow; ticks: Array<{ x: number }>; now: number }) {
  const span = memberSpan(m, run.started, now);
  const a = clockX(span.a, w);
  const b = clockX(span.b, w);
  const working = m.state === "working";
  const color = m.color || "var(--ash)";
  const line = doingNow(m, now);
  const calls = (m.recentTools?.length ? m.recentTools : m.lastTool ? [m.lastTool] : []).filter((t) => {
    const at = Date.parse(t.at);
    return Number.isFinite(at) && at >= w.t0 && at <= w.t1;
  });
  const name = nameLabel(m.name, run.view?.run.track ?? run.track);
  return (
    <div className={ROW_GRID} data-agent={m.name} data-state={m.state}>
      <div className="py-1 pr-2 min-w-0">
        {/* The name wraps rather than cuts, so every agent's name is whole at every width. */}
        <div className="flex items-baseline gap-x-2 min-w-0">
          <span aria-hidden className="shrink-0 self-center" style={{ width: 7, height: 7, borderRadius: 99, background: stateTone(m.state, color), boxShadow: working ? `0 0 0 3px ${alpha(color, 0.25)}` : "none" }} />
          <span className="min-w-0 flex flex-wrap items-baseline gap-x-2">
            <span className="text-[13.5px] font-semibold leading-snug [overflow-wrap:anywhere]" style={{ color }}>{name}</span>
            <span className="inline-flex items-center gap-1 font-mono text-[11.5px] text-pewter whitespace-nowrap">
              <VendorMark model={m.model} size={14} />
              {modelLabel(m.model)}
            </span>
          </span>
          <span className="sr-only">{stateLabel(m.state)}</span>
        </div>
        <div data-doing className={`pl-[15px] text-[12.5px] leading-snug line-clamp-1 [overflow-wrap:anywhere] ${working ? "text-bone" : "text-ash"}`} title={line}>
          {line}
        </div>
      </div>
      <div className="relative h-5 md:h-auto md:min-h-[34px]">
        <Grid ticks={ticks} />
        {span.b >= w.t0 && (
          <span
            data-agent-span
            className="absolute rounded-full"
            style={{
              left: `${a}%`,
              width: `max(3px, ${b - a}%)`,
              top: "50%",
              height: working ? 6 : 4,
              marginTop: working ? -3 : -2,
              background: span.a < w.t0 ? `linear-gradient(90deg, transparent, ${alpha(color, working ? 0.8 : 0.45)} 18px)` : alpha(color, working ? 0.8 : 0.45),
            }}
          />
        )}
        {calls.map((t, i) => (
          <span
            key={`${t.at}-${i}`}
            data-call={t.name}
            title={`${toolLabel(t.name)} · ${t.summary} · ${fmtClock(t.at)}`}
            className="absolute rounded-full"
            style={{ left: `${clockX(Date.parse(t.at), w)}%`, top: "50%", width: 7, height: 7, margin: "-3.5px 0 0 -3.5px", background: color, boxShadow: `0 0 6px ${alpha(color, 0.7)}`, outline: "1.5px solid var(--midnight)" }}
          />
        ))}
        {working && <span aria-hidden className="absolute rounded-full" style={{ right: -4, top: "50%", width: 9, height: 9, marginTop: -4.5, background: color, boxShadow: `0 0 0 3px ${alpha(color, 0.3)}` }} />}
      </div>
    </div>
  );
}

/** The agents past the run's lanes, sharing one lane: each one's span faint, the count in words. */
function FoldedRow({ members, run, w, ticks, now }: { members: MemberWire[]; run: UnifiedRun; w: ClockWindow; ticks: Array<{ x: number }>; now: number }) {
  const working = members.filter((m) => m.state === "working").length;
  return (
    <div className={ROW_GRID} data-folded={members.length}>
      <div className="py-1 pr-2 min-w-0 text-[13px] font-semibold text-ash">
        {`${plural(members.length, "more agent", "more agents")}${working ? ` · ${working} working` : ""}`}
      </div>
      <div className="relative h-5 md:h-auto md:min-h-[26px]">
        <Grid ticks={ticks} />
        {members.map((m) => {
          const s = memberSpan(m, run.started, now);
          if (s.b < w.t0) return null;
          const a = clockX(s.a, w);
          return <span key={m.name} className="absolute rounded-full" style={{ left: `${a}%`, width: `max(2px, ${clockX(s.b, w) - a}%)`, top: "50%", height: 3, marginTop: -1.5, background: alpha(m.color || "var(--ash)", 0.3) }} />;
        })}
      </div>
    </div>
  );
}
