"use client";
// The drawn parts of /hillclimb (Pulse ISA F44, ISC-1022): every climb by state, each target's metric against its
// baseline and goal, experiments run, kept and dropped, the hills by source and the ideas by kind and chance, in the
// marks /work, /life and /atlas draw with. Each view takes its data as props so tests/glow-hillclimb.test.tsx renders
// them without a server; page.tsx reads /api/hillclimb and mounts them. Colours are theme variables only (HALO-13).
import { countWord } from "@/lib/count-words";
import { useState, type ComponentProps, type ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight, FlaskConical, History, Lightbulb, Mountain, Sparkles, TriangleAlert } from "lucide-react";
import { BarRow, Capsule, Expander, HaloDial, HeatMatrix, Legend, QuietState, Region, Ring, SegmentBar, Swatch, GOOD, QUIET, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { SERIES } from "@/lib/halo-series";
import { fmtDate, fmtDateTime } from "@/lib/time";
import {
  STATE_COLOR, STATE_WORD, cap, chanceBands, climbState, gain, num, sourceColor, sourceLabel, stateParts, tally, towardGoal,
  type ClimbView, type PointView, type Status,
} from "./hillclimbData";

export const ACCENT = { glance: SERIES[3], experiments: SERIES[2], hills: SERIES[5], ideas: SERIES[4], history: SERIES[7] } as const;
const KIND_COLORS = [SERIES[3], SERIES[4], SERIES[5], SERIES[2], SERIES[7], SERIES[1]];
const Caption = ({ children }: { children: ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;
/** A climb target as the ledger names it (a file, a judge, a page), with any home-folder prefix dropped: the page never shows a home path. */
const showTarget = (t: string) => t.replace(/(^|[\s(])~\//g, "$1");

/**
 * A dial without its outside labels (they ran off the card's edge, and each dial's legend beside it already names every
 * part), so the ring fills its column. On a phone, draw the count below the dial to keep it readable.
 */
function Dial(props: ComponentProps<typeof HaloDial>) {
  return (
    <div className="min-w-0 flex flex-col items-center gap-1">
      <HaloDial {...props} sectorLabels={false} />
      {props.note && <span className="sm:hidden font-mono text-[12px] text-ash text-center">{props.note}</span>}
    </div>
  );
}

/** A readout tile: its label, its value in a colour on a wash of it, and a line under it. */
function Tile({ k, v, sub, c }: { k: string; v: ReactNode; sub?: string; c: string }) {
  return (
    <div className="min-w-0 rounded-md px-3 py-2" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
      <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
      <div className="font-sans font-light text-[26px] leading-tight tabular-nums" style={{ color: c }}>{v}</div>
      {sub && <div className="font-mono text-[12px] text-ash leading-snug">{sub}</div>}
    </div>
  );
}

/** Every climb on the dial by state, experiments kept against dropped on the inner ring, the six counts beside it. */
export function ClimbGlance({ s, sample = null }: { s: Status; sample?: SampleTag | null }) {
  const parts = stateParts(s.climbs);
  // The dial's ticks are experiments (one per experiment, in the colour of its climb's state), so a busy state reads
  // dense; the inner ring is the climbs themselves by state.
  const expParts: Part[] = parts.map((p) => ({ ...p, value: s.climbs.filter((c) => climbState(c) === p.key).reduce((n, c) => n + c.experiments, 0) }));
  return (
    <Region ask={false} name="hc-glance" accent={ACCENT.glance} title="Climbs" icon={<Mountain className="w-4 h-4" />} meta={s.climbs.length + " on record"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
        <Dial name="hc-states" parts={expParts} inner={parts} centre={fmt(s.climbs.length)} sub="climbs" note={countWord(s.counts.experiments, "experiment")}
            label={"Experiments by the state of their climb: " + expParts.map((p) => p.value + " in " + p.label.toLowerCase()).join(", ") + "; climbs: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
        <div className="flex flex-col gap-4 min-w-0">
  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 min-w-0" data-stat-strip>
          <Tile k="Running" v={fmt(s.counts.running)} sub={s.counts.idle ? s.counts.idle + " idle 14+ days" : "all moving"} c={STATE_COLOR.running} />
          <Tile k="Experiments" v={fmt(s.counts.experiments)} sub={s.counts.kept + " kept"} c={ACCENT.experiments} />
          <Tile k="Wins" v={fmt(s.counts.wins)} sub={"of " + s.counts.closed + " closed"} c={GOOD} />
          <Tile k="Not re-checked" v={fmt(s.counts.unchecked)} c={s.counts.unchecked ? "var(--warn)" : "var(--ash)"} />
          <Tile k="Hills" v={s.hills.loading && !s.hills.at ? "…" : fmt(s.counts.hills)} sub={s.hills.unverifiedUpgrades ? "+" + s.hills.unverifiedUpgrades + " unchecked upgrades" : undefined} c={ACCENT.hills} />
          <Tile k="Ideas" v={fmt(s.counts.ideas)} sub={fmt(s.ideas.proposalsTotal) + " untested · " + fmt(s.ideas.review.length) + " filed"} c={ACCENT.ideas} />
        </div>
  <ul className="flex flex-col gap-1 min-w-0" data-state-legend>
            <li className="grid grid-cols-[10px_minmax(0,1fr)_56px_80px] gap-x-2 text-[12px] font-semibold text-pewter"><span /><span>State</span><span className="text-right">climbs</span><span className="text-right">experiments</span></li>
            {parts.map((p, i) => (
              <li key={p.key} className="grid grid-cols-[10px_minmax(0,1fr)_56px_80px] items-center gap-x-2 text-[13px]">
                <Swatch color={p.color} /><span className="text-bone min-w-0 break-words">{p.label}</span><span className="font-mono text-halo text-right">{fmt(p.value)}</span><span className="font-mono text-ash text-right">{fmt(expParts[i]!.value)}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Region>
  );
}

/** Experiments per climb, kept against dropped, the busiest first, with the whole as one bar. */
export function ExperimentsPanel({ climbs, limit = 9, sample = null }: { climbs: readonly ClimbView[]; limit?: number; sample?: SampleTag | null }) {
  const [open, setOpen] = useState(false);
  // Every climb on record, the busiest first, so "All N climbs" is the same N as the Climbs card above.
  const rows = [...climbs].sort((a, b) => b.experiments - a.experiments || a.target.localeCompare(b.target));
  const kept = climbs.reduce((n, c) => n + c.kept, 0), all = climbs.reduce((n, c) => n + c.experiments, 0);
  const max = Math.max(1, ...rows.map((c) => c.experiments));
  const shown = open ? rows : rows.slice(0, limit);
  return (
    <Region ask={false} name="hc-experiments" accent={ACCENT.experiments} title="Experiments, kept and dropped" icon={<FlaskConical className="w-4 h-4" />} meta={fmt(all) + " run"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      {rows.length === 0 ? (
        <QuietState title="No experiment has run yet" body="Each climb's experiments land here, kept against dropped." />
      ) : (
        <>
          <SegmentBar name="hc-kept" height={12} parts={[{ key: "kept", label: "kept", value: kept, color: GOOD }, { key: "dropped", label: "dropped", value: all - kept, color: QUIET }]} label={kept + " of " + all + " experiments kept"} />
          <Legend parts={[{ key: "kept", label: "kept", value: kept, color: GOOD }, { key: "dropped", label: "dropped", value: all - kept, color: QUIET }]} />
          <div className="flex flex-col gap-3 min-w-0" data-experiments>
            {shown.map((c) => (
              <div key={c.id} className="grid grid-cols-[minmax(0,1.3fr)_minmax(60px,1fr)_auto] items-center gap-x-3 min-w-0" title={showTarget(c.target) + ": " + c.kept + " kept of " + c.experiments}>
                <span className="flex items-start gap-1.5 min-w-0 text-[13px] text-bone"><span className="mt-[5px]"><Swatch color={STATE_COLOR[climbState(c)]} round /></span><span className="flex flex-col min-w-0"><span data-literal className="min-w-0 leading-snug break-words">{showTarget(c.target)}</span>{c.metric && <span className="text-[12px] text-ash leading-snug break-words">{cap(c.metric)}</span>}</span></span>
                <span aria-hidden className="h-[8px] rounded-full overflow-hidden flex" style={{ width: Math.max(6, (c.experiments / max) * 100) + "%", background: QUIET }}>
                  <span style={{ width: (c.kept / Math.max(1, c.experiments)) * 100 + "%", minWidth: c.kept ? 4 : 0, background: GOOD }} />
                </span>
                <span className="font-mono text-[12.5px] text-right tabular-nums whitespace-nowrap"><span className="text-halo">{c.kept}</span><span className="text-pewter">/{c.experiments}</span></span>
              </div>
            ))}
            {rows.length > limit && <Expander name="hc-experiments" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + rows.length + " climbs"} less={"The first " + limit} />}
          </div>
          {/* A short footer of the whole: it closes the card where a few climbs leave it shorter than the glance beside it. */}
          <div className="mt-auto grid grid-cols-3 gap-2 min-w-0 pt-1" data-experiments-summary>
            {[
              ["Kept rate", all > 0 ? Math.round((kept / all) * 100) + "%" : "–", GOOD],
              ["Per climb", rows.length > 0 ? String(Math.round(all / rows.length)) : "–", SERIES[3]],
              ["Climbs", String(rows.length), "var(--ash)"],
            ].map(([k, v, col]) => (
              <div key={k} className="min-w-0 rounded-md px-2.5 py-1.5" style={{ background: tint(col!, 8), boxShadow: "inset 0 0 0 1px " + tint(col!, 20) }}>
                <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
                <div className="font-mono text-[13.5px] leading-snug" style={{ color: col }}>{v}</div>
              </div>
            ))}
          </div>
        </>
      )}
    </Region>
  );
}

/**
 * The sign of the move from baseline to best, as the number itself moved: a climb that wants a lower number and got one
 * reads "−1.8", never "+1.8", while the colour still says the move was good. `g` is the gain, positive when better.
 */
export function moveSign(g: number, direction: ClimbView["direction"]): string {
  return (g > 0) === (direction === "higher") ? "+" : "−";
}

/** One climb's experiments against its baseline and goal: kept dots lit, dropped dots dim, the baseline dashed, the goal dotted. */
export function Series({ c, accent, height = 84 }: { c: ClimbView; accent: string; height?: number }) {
  const pts = c.series.filter((p) => p.value != null) as Array<PointView & { value: number }>;
  // A short or empty series gets a short, quiet strip, so an idle climb's card is not mostly an empty chart.
  const W = 320, H = pts.length < 4 ? Math.min(height, 60) : height, P = 8;
  if (c.baseline == null || pts.length === 0) {
    return <div className="text-[13px] text-pewter rounded-md flex items-center px-3 h-10 border border-dashed border-line-1">{c.baseline == null ? "No baseline yet" : "No measured experiments yet"}</div>;
  }
  const goal = c.ceiling != null && Number.isFinite(c.ceiling) && Math.abs(c.ceiling - c.baseline) <= Math.max(1, Math.abs(c.baseline)) * 3 ? c.ceiling : null;
  const vals = [c.baseline, ...pts.map((p) => p.value), ...(goal != null ? [goal] : [])];
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (hi === lo) { hi += 1; lo -= 1; }
  const x = (i: number) => P + (pts.length === 1 ? (W - 2 * P) / 2 : (i / (pts.length - 1)) * (W - 2 * P));
  const y = (v: number) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  let run = c.baseline;
  const frontier = pts.map((p, i) => { if (p.kept) run = p.value; return (i === 0 ? "M" : "L") + " " + x(i).toFixed(1) + " " + y(run).toFixed(1); }).join(" ");
  return (
    <svg viewBox={"0 0 " + W + " " + H} preserveAspectRatio="none" className="w-full block rounded-md" style={{ height: H, background: tint(accent, pts.length < 4 ? 3 : 5) }} role="img"
      aria-label={c.experiments + " experiments against a baseline of " + num(c.baseline) + (goal != null ? " and a goal of " + num(goal) : "")}>
      <line x1={P} x2={W - P} y1={y(c.baseline)} y2={y(c.baseline)} stroke="var(--pewter)" strokeDasharray="3 4" strokeWidth={1} vectorEffect="non-scaling-stroke" />
      {goal != null && <line x1={P} x2={W - P} y1={y(goal)} y2={y(goal)} stroke={GOOD} strokeOpacity={0.7} strokeDasharray="1 3" strokeWidth={1.2} vectorEffect="non-scaling-stroke" />}
      <path d={frontier} fill="none" stroke={accent} strokeWidth={1.8} vectorEffect="non-scaling-stroke" />
      {pts.map((p, i) => (
        <line key={p.n} x1={x(i)} x2={x(i)} y1={y(p.value)} y2={y(p.value)} stroke={p.kept ? GOOD : "var(--slate)"} strokeWidth={p.kept ? 8 : 5} strokeLinecap="round" vectorEffect="non-scaling-stroke">
          <title>{"#" + p.n + " " + (p.kept ? "Kept" : "Reverted") + " · " + num(p.value) + (p.kind ? " · " + p.kind : "") + "\n" + p.hypothesis}</title>
        </line>
      ))}
    </svg>
  );
}

/** One climb as a card: its target and metric, its state, the series against baseline and goal, its pips of kept and
 *  dropped experiments, its budget ring and its four readouts. */
export function ClimbCard({ c, sample = null }: { c: ClimbView; sample?: SampleTag | null }) {
  const st = climbState(c);
  const accent = STATE_COLOR[st];
  const g = gain(c);
  const tg = towardGoal(c);
  const Arrow = c.direction === "higher" ? ArrowUpRight : ArrowDownRight;
  const used = c.budget?.limit ? (c.budget.used / c.budget.limit) * 100 : null;
  return (
    <Region ask={false} name={"climb-" + c.id} accent={accent}>
      <div className="flex items-start justify-between gap-3 min-w-0">
        <div className="min-w-0">
          <div data-literal className="text-[16px] font-semibold text-halo leading-snug break-words">{showTarget(c.target)}</div>
          <div className="mt-1 text-[13px] text-ash flex items-center gap-1.5 min-w-0"><Arrow className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color: accent }} /><span className="min-w-0 break-words">{cap(c.metric)}</span></div>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <span className="flex items-center gap-2">{sample && <SampleMark sample={sample} compact />}<Capsule color={accent}>{c.status === "open" ? (st === "idle" ? "Idle" : "Running") : c.win ? "Win" : STATE_WORD[st]}</Capsule></span>
          {c.status !== "open" && (c.check === "verified" ? <Capsule color={GOOD}>Re-checked</Capsule> : <Capsule color="var(--warn)">Not re-checked</Capsule>)}
        </div>
      </div>
      <Series c={c} accent={accent} />
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 min-w-0" data-climb-readouts>
        {[
          ["Baseline", num(c.baseline), "var(--ash)"],
          ["Best", num(c.best) + (g != null && g !== 0 ? " (" + moveSign(g, c.direction) + num(Math.abs(g)) + ")" : ""), g != null && g > 0 ? GOOD : "var(--halo)"],
          ["Kept", c.kept + " of " + c.experiments, SERIES[3]],
          [c.status === "open" ? "Budget left" : "Closed", c.status === "open" ? (c.budget?.left != null ? c.budget.left + " of " + c.budget.limit : "Until plateau") : fmtDate(c.closedAt), "var(--ash)"],
        ].map(([k, v, col]) => (
          <div key={k} className="min-w-0 rounded-md px-2.5 py-1.5" style={{ background: tint(col!, 8), boxShadow: "inset 0 0 0 1px " + tint(col!, 20) }}>
            <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
            <div className="font-mono text-[13.5px] leading-snug break-words" style={{ color: col }}>{v}</div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 min-w-0">
        {c.experiments > 0 && (
          <div className="flex flex-col gap-1 min-w-0 flex-1">
            <Caption>Experiments, kept lit</Caption>
            <div className="flex flex-wrap gap-[3px]" role="img" aria-label={c.kept + " of " + c.experiments + " experiments kept"}>
              {Array.from({ length: Math.min(c.experiments, 60) }, (_, i) => {
                const p = c.series[i];
                const k = p ? p.kept : i < c.kept;
                return <span key={i} title={p ? "#" + p.n + " " + (p.kept ? "kept" : "dropped") : undefined} className="w-[9px] h-[9px] rounded-[2px]" style={{ background: k ? GOOD : tint("var(--slate)", 80) }} />;
              })}
              {c.experiments > 60 && <span className="font-mono text-[12px] text-pewter">+{c.experiments - 60}</span>}
            </div>
          </div>
        )}
        {tg != null && (
          <div className="flex items-center gap-2 shrink-0" title={"Goal " + num(c.ceiling)}>
            <Ring pct={tg} color={GOOD} size={52} label={"The best result is " + Math.round(tg) + "% of the way from baseline to the goal of " + num(c.ceiling)} />
            <span className="text-[12.5px] text-ash leading-tight">toward<br />goal {num(c.ceiling)}</span>
          </div>
        )}
        {used != null && c.status === "open" && (
          <div className="flex items-center gap-2 shrink-0">
            <Ring pct={used} color={accent} size={52} label={c.budget!.used + " of " + c.budget!.limit + " experiments of budget used"} />
            <span className="text-[12.5px] text-ash leading-tight">budget<br />used</span>
          </div>
        )}
      </div>
      {c.needs && <div className="text-[13px] font-semibold flex items-center gap-1.5" style={{ color: "var(--warn)" }}><TriangleAlert className="w-3.5 h-3.5" strokeWidth={1.8} />{c.needs}</div>}
      {c.stop?.note && <p className="text-[13px] leading-snug text-ash break-words">{c.stop.note}</p>}
      {/* A sampled climb's id is the sample's own fixture name, which means nothing to a reader: it shows the date alone (Pulse ISA F67). */}
      {sample
        ? <div className="text-[12.5px] text-pewter">Last moved {fmtDate(c.lastAt)}</div>
        : <div className="font-mono text-[12px] text-pewter break-all" data-literal>{c.id} · last moved {fmtDate(c.lastAt)}</div>}
    </Region>
  );
}

/** The Hills tab: the survey by source on a donut and by workflow as bars, the unchecked upgrades, and every hill
 *  steepest first, its score as a bar in its source's colour. */
export function HillsTab({ s, limit = 24, sample = null }: { s: Status; limit?: number; sample?: SampleTag | null }) {
  const [open, setOpen] = useState(false);
  const h = s.hills;
  const max = Math.max(1, ...h.list.map((x) => x.score));
  const bySource = tally(h.list, (x) => x.source).map(([k, v]) => ({ key: k, label: sourceLabel(k), value: v, color: sourceColor(k) }));
  const byFlow = tally(h.list, (x) => x.workflow);
  const named = (x: { target: string }) => (x.target === "(no skill)" ? "No skill named" : showTarget(x.target));
  const byTarget = tally(h.list, named);
  // The steepest hill of each source, steepest first: four different kinds of trouble rather than four of the same one.
  const topPerSource = bySource.map((p) => h.list.filter((x) => x.source === p.key).reduce((a, x) => (x.score > a.score ? x : a))).sort((a, b) => b.score - a.score);
  const shown = open ? h.list : h.list.slice(0, limit);
  return (
    <div className="flex flex-col gap-5 min-w-0">
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-5 items-stretch min-w-0">
        <Region ask={false} name="hc-hills" accent={ACCENT.hills} title="What is worth climbing" icon={<Mountain className="w-4 h-4" />} meta={countWord(h.list.length, "hill")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          <p className="text-[13.5px] text-ash">
            HillClimb&apos;s survey of what is worth climbing, steepest first{h.since ? ", since " + fmtDate(h.since) : ""}. {h.at ? "Surveyed " + fmtDateTime(h.at) + "." : h.loading ? "The survey is running." : ""}
            {h.error && <span style={{ color: "var(--warn)" }}> The survey failed: {h.error}.</span>}
          </p>
          {h.list.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
              <Dial name="hc-hill-sources" parts={bySource} inner={byFlow.map(([k, v], i) => ({ key: k, label: k, value: v, color: KIND_COLORS[i % KIND_COLORS.length]! }))} centre={fmt(h.list.length)} sub="hills" note={"steepest " + max}
                label={"Hills by source: " + bySource.map((p) => p.value + " " + p.label).join(", ")} />
              <div className="flex flex-col gap-0.5 min-w-0">
                <Caption>By where it came from</Caption>
                {bySource.map((p) => <BarRow key={p.key} label={p.label} value={p.value} max={Math.max(1, bySource[0]!.value)} color={p.color} />)}
              </div>
            </div>
          )}
        </Region>
        <Region ask={false} name="hc-hill-flows" accent={SERIES[4]} title="Who would climb them" icon={<Sparkles className="w-4 h-4" />} meta={countWord(byFlow.length, "workflow")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          {byFlow.length > 0 ? (
            <div className="flex flex-col gap-0.5 min-w-0">
              <Caption>By the workflow that climbs it</Caption>
              {byFlow.map(([k, v], i) => <BarRow key={k} label={k} value={v} max={Math.max(1, byFlow[0]![1])} color={KIND_COLORS[i % KIND_COLORS.length]!} />)}
            </div>
          ) : <p className="text-[13px] text-ash">No hill names a workflow yet.</p>}
          {h.unavailable.length > 0 && <p className="text-[13px] text-ash">Not surveyed yet (nothing readable there): {h.unavailable.map((u) => sourceLabel(u.source)).join(", ")}.</p>}
          {h.unverifiedUpgrades > 0 && (
            <div className="mt-auto flex items-center justify-between gap-3 flex-wrap rounded-md px-3.5 py-3" style={{ background: tint("var(--warn)", 10), boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 26) }}>
              <div className="min-w-0"><div className="text-[15px] font-semibold text-halo">{h.unverifiedUpgrades} applied upgrades never checked</div><div className="text-[13px] text-ash">Each one is a change we made without measuring whether it helped.</div></div>
              <a href="/review" className="text-[13px] font-semibold underline underline-offset-4 text-ash hover:text-halo">Open Review</a>
            </div>
          )}
        </Region>
      </div>
      {h.list.length === 0 && !h.loading && <QuietState icon={<Mountain className="w-4 h-4" />} title="No hills found" body="The survey found nothing steeper than the unchecked upgrades." />}
      {h.list.length === 0 && h.loading && <QuietState icon={<Mountain className="w-4 h-4" />} title="The survey is running" body="HillClimb is re-reading the complaints, the eval suites and its own ledger; the hills draw here when it finishes." />}
      {h.list.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] gap-5 items-stretch min-w-0">
          <Region ask={false} name="hc-hill-matrix" accent={SERIES[3]} title="Where they come from, by who climbs them" icon={<Mountain className="w-4 h-4" />} meta={countWord(bySource.length, "source") + " × " + countWord(byFlow.length, "workflow")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
            <HeatMatrix name="hc-hill-matrix" rows={bySource.map((p) => p.key)} cols={byFlow.map(([k]) => k)} value={(r, c) => h.list.filter((x) => x.source === r && x.workflow === c).length}
              rowColor={sourceColor} rowLabel={sourceLabel} colLabel={(c) => c} phoneCols={5}
              label={"Hills by source and workflow: " + bySource.map((p) => p.label + " " + p.value).join(", ")} />
          </Region>
          <Region ask={false} name="hc-hill-top" accent={SERIES[5]} title="The steepest from each source" icon={<Sparkles className="w-4 h-4" />} meta={countWord(byTarget.length, "target") + " in all"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
            <ol className="grid grid-cols-1 md:grid-cols-2 gap-2.5 min-w-0" data-hill-top>
              {topPerSource.slice(0, 4).map((x, i) => {
                const col = sourceColor(x.source);
                return (
                  <li key={i} className="min-w-0 flex flex-col gap-2 rounded-lg px-3.5 py-3" style={{ background: "linear-gradient(150deg, " + tint(col, 12) + ", transparent 70%)", boxShadow: "inset 2px 0 0 " + col + ", inset 0 0 0 1px " + tint(col, 22) }}>
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="inline-flex items-center justify-center w-7 h-7 rounded-full font-mono text-[13px] font-semibold shrink-0" style={{ background: tint(col, 22), color: col, boxShadow: "inset 0 0 0 1px " + tint(col, 50) }}>{i + 1}</span>
                      <span className="font-mono text-[12px] text-pewter">{x.workflow}</span>
                      <span className="ml-auto font-mono text-[15px] font-semibold" style={{ color: col }}>{x.score}</span>
                    </div>
                    <div data-literal className="text-[15px] font-semibold text-halo leading-snug break-words">{named(x)}</div>
                    <div><Capsule color={col}>{sourceLabel(x.source)}</Capsule></div>
                    <p data-literal title={x.evidence} className="text-[13px] leading-snug text-ash break-words line-clamp-3">{x.evidence}</p>
                  </li>
                );
              })}
            </ol>
          </Region>
        </div>
      )}
      {h.list.length > 0 && (
        <Region ask={false} name="hc-hill-list" accent={ACCENT.hills} title="Every hill, steepest first" icon={<Mountain className="w-4 h-4" />} meta={"showing " + shown.length + " of " + h.list.length} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          <ol className="grid grid-cols-1 xl:grid-cols-2 gap-x-8 min-w-0" data-hills>
            {shown.map((x, i) => {
              const col = sourceColor(x.source);
              return (
                <li key={i} className="min-w-0 grid grid-cols-[40px_minmax(0,1fr)] gap-3 py-2.5 border-b border-line-1">
                  <div className="flex flex-col items-stretch gap-1 pt-0.5">
                    <span className="font-mono text-[15px] font-semibold text-center leading-none" style={{ color: col }}>{x.score}</span>
                    <span aria-hidden className="h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: (x.score / max) * 100 + "%", background: col }} /></span>
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap"><span data-literal className="text-[14px] font-semibold text-halo break-words">{x.target === "(no skill)" ? "No skill named" : showTarget(x.target)}</span><Capsule color={col}>{sourceLabel(x.source)}</Capsule><span className="font-mono text-[12px] text-pewter">{x.workflow}</span></div>
                    <p className="mt-1 text-[13px] leading-snug text-ash break-words line-clamp-2" title={x.evidence} data-literal>{x.evidence}</p>
                  </div>
                </li>
              );
            })}
          </ol>
          {h.list.length > limit && <Expander name="hc-hills" open={open} onToggle={() => setOpen((o) => !o)} more={"All " + h.list.length + " hills"} less={"The steepest " + limit} />}
        </Region>
      )}
    </div>
  );
}

/** The Ideas tab: what is filed for a decision, and the dreamed proposals by kind, by chance and by climb, then each one. */
export function IdeasTab({ s, sample = null }: { s: Status; sample?: SampleTag | null }) {
  const { review, proposals, proposalsTotal } = s.ideas;
  const kinds = tally(proposals, (p) => p.kind ?? "unsorted").map(([k, v], i) => ({ key: k, label: cap(k), value: v, color: KIND_COLORS[i % KIND_COLORS.length]! }));
  const kindColor = new Map(kinds.map((k) => [k.key, k.color]));
  const bands = chanceBands(proposals);
  const bandMax = Math.max(1, ...bands.map((b) => b.value));
  const byClimb = tally(proposals, (p) => p.target);
  return (
    <div className="flex flex-col gap-5 min-w-0">
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-5 min-w-0">
        <Region ask={false} name="hc-proposals-glance" accent={ACCENT.ideas} title="Dreamed, not yet tested" icon={<Sparkles className="w-4 h-4" />} meta={fmt(proposalsTotal) + " of " + countWord(s.counts.ideas, "idea")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          {proposals.length === 0 ? <QuietState title="No untested proposals" body="Every dreamed proposal has been measured." /> : (
            <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-6 items-center min-w-0">
              <Dial name="hc-kinds" parts={kinds} centre={fmt(proposals.length)} sub="shown here" note={fmt(proposalsTotal) + " in all"}
                inner={[{ key: "likely", label: "chance 50% or more", value: proposals.filter((p) => (p.p ?? 0) >= 0.5).length, color: GOOD }, { key: "less", label: "chance under 50%", value: proposals.filter((p) => p.p != null && p.p < 0.5).length, color: QUIET }]}
                label={"Proposals by kind: " + kinds.map((k) => k.value + " " + k.label).join(", ")} />
              <div className="flex flex-col gap-3 min-w-0">
                <Legend parts={kinds} />
                <div className="flex flex-col gap-1 min-w-0">
                  <Caption>By judged chance of helping</Caption>
                  <div data-chance-bands className="grid grid-cols-5 gap-2 items-end h-[96px] min-w-0" role="img" aria-label={"Proposals by chance: " + bands.map((b) => b.value + " at " + b.label).join(", ")}>
                    {bands.map((b, i) => (
                      <div key={b.key} className="flex flex-col justify-end items-stretch gap-1 h-full min-w-0" title={b.label + ": " + b.value}>
                        <span className="font-mono text-[12px] text-center text-halo">{b.value}</span>
                        <span className="block rounded-[3px]" style={{ height: (b.value / bandMax) * 70 + "%", minHeight: b.value ? 3 : 0, background: tint(ACCENT.ideas, 35 + i * 15) }} />
                      </div>
                    ))}
                  </div>
                  <div className="grid grid-cols-5 gap-2 text-[12px] font-mono text-pewter text-center">{bands.map((b) => <span key={b.key} className="min-w-0">{b.label}</span>)}</div>
                </div>
              </div>
            </div>
          )}
        </Region>
        <Region ask={false} name="hc-likely" accent={SERIES[3]} title="Most likely to help" icon={<Lightbulb className="w-4 h-4" />} meta={proposals.filter((p) => p.p != null).length + " judged"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          {proposals.length === 0 && <QuietState title="Nothing to rank" body="Proposals are ranked here by their judged chance once a generation is dreamed." />}
          {proposals.some((p) => p.p != null) && (
            <div className="flex flex-col gap-1.5 min-w-0" data-top-chance>
              {[...proposals].filter((p) => p.p != null).sort((a, b) => (b.p ?? 0) - (a.p ?? 0)).slice(0, 10).map((p) => (
                <div key={p.climb + ":" + p.id} className="grid grid-cols-[minmax(0,1fr)_minmax(50px,90px)_auto] items-center gap-x-3 min-w-0" title={p.hypothesis}>
                  <span data-literal className="text-[13px] text-bone truncate">{p.hypothesis}</span>
                  <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: (p.p ?? 0) * 100 + "%", background: kindColor.get(p.kind ?? "unsorted") ?? ACCENT.ideas }} /></span>
                  <span className="font-mono text-[12.5px] text-halo tabular-nums">{Math.round((p.p ?? 0) * 100)}%</span>
                </div>
              ))}
            </div>
          )}
          {byClimb.length > 0 && (
            <div className="flex flex-col gap-0.5 min-w-0">
              <Caption>By climb</Caption>
              {byClimb.map(([k, v], i) => <BarRow key={k} label={<span data-literal className="block truncate" title={showTarget(k)}>{showTarget(k)}</span>} value={v} max={Math.max(1, byClimb[0]![1])} color={KIND_COLORS[i % KIND_COLORS.length]!} />)}
            </div>
          )}
        </Region>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5 items-start min-w-0">
      {proposals.length > 0 && (
        <Region ask={false} name="hc-kind-chance" accent={ACCENT.ideas} title="Kind against judged chance" icon={<Sparkles className="w-4 h-4" />} meta={countWord(kinds.length, "kind") + " × 5 bands"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          <HeatMatrix name="hc-kind-chance" rows={kinds.map((k) => k.key)} cols={bands.map((b) => b.key)} value={(r, c) => proposals.filter((p) => (p.kind ?? "unsorted") === r && p.p != null && "b" + Math.min(4, Math.max(0, Math.floor(p.p * 5))) === c).length}
            rowColor={(r) => kindColor.get(r) ?? ACCENT.ideas} rowLabel={(r) => cap(r)} colLabel={(c) => bands.find((b) => b.key === c)?.label ?? c} phoneCols={5}
            label={"Proposals by kind and judged chance: " + kinds.map((k) => k.label + " " + k.value).join(", ")} />
          <p className="text-[12.5px] text-pewter">Each cell counts the proposals of that kind whose judged chance of helping falls in that band.</p>
        </Region>
      )}
      <Region ask={false} name="hc-review" accent={SERIES[2]} title="Filed for your decision" icon={<Lightbulb className="w-4 h-4" />} meta={fmt(review.length) + " of " + countWord(s.counts.ideas, "idea")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
          <p className="text-[13px] text-ash">Changes HillClimb proposed into the Upgrades queue. Decide them on <a className="underline underline-offset-4 hover:text-halo" href="/review">Review</a>.</p>
          {review.length === 0 ? <QuietState title="Nothing waiting" body="HillClimb has no open records in the queue." /> : (
            <ul className="flex flex-col gap-2 min-w-0">{review.map((r) => (
              <li key={r.id} className="flex items-start justify-between gap-3 min-w-0 rounded-md px-3 py-2" style={{ background: tint(SERIES[2], 7), boxShadow: "inset 0 0 0 1px " + tint(SERIES[2], 18) }}>
                <div className="min-w-0"><div data-literal className="text-[13.5px] text-halo break-words">{r.claim}</div><div className="mt-1 font-mono text-[12px] text-pewter">{cap(r.status)} · {fmtDate(r.created)}{r.target ? " · " + r.target : ""}</div></div>
                <a className="shrink-0 text-[13px] font-semibold underline underline-offset-4 text-ash hover:text-halo" href="/review">Review</a>
              </li>
            ))}</ul>
          )}
        </Region>
      </div>

      {proposals.length > 0 && (
        <section className="flex flex-col gap-2 min-w-0">
          <h2 className="text-[17px] leading-[22px] font-bold text-halo">Every untested proposal</h2>
          <p className="text-[13px] text-ash">Proposals from HillClimb&apos;s idea generations that no experiment has measured yet, open climbs first, then by the judged chance they help.{proposalsTotal > proposals.length ? " Showing " + proposals.length + "." : ""}</p>
          <ul className="grid grid-cols-1 xl:grid-cols-2 gap-3 min-w-0" data-proposals>{proposals.map((p) => {
            const col = kindColor.get(p.kind ?? "unsorted") ?? SERIES[1];
            return (
              <li key={p.climb + ":" + p.id} className="flex gap-3 min-w-0 rounded-lg px-3.5 py-3" style={{ background: "linear-gradient(120deg, " + tint(col, 9) + ", transparent 70%)", boxShadow: "inset 0 0 0 1px " + tint(col, 20) }}>
                {p.p != null && <Ring pct={p.p * 100} color={col} size={48} label={"Chance " + Math.round(p.p * 100) + "%"} />}
                <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap font-mono text-[12px] text-pewter">
                    <Capsule color={p.climbStatus === "open" ? SERIES[3] : "var(--pewter)"}>{p.climbStatus === "open" ? "Open climb" : "Closed climb"}</Capsule>
                    <span data-literal className="text-ash break-words">{showTarget(p.target)}</span><span>Gen {p.generation}</span>{p.kind && <Capsule color={col}>{cap(p.kind)}</Capsule>}{p.p != null && <span>Chance {Math.round(p.p * 100)}%</span>}
                  </div>
                  <p data-literal className="text-[13.5px] leading-snug text-bone break-words">{p.hypothesis}</p>
                  {p.origin && <div className="font-mono text-[12px] text-pewter break-words">{p.origin}</div>}
                </div>
              </li>
            );
          })}</ul>
        </section>
      )}
    </div>
  );
}

/** The History tab's header: how the closed climbs ended, as one bar and a legend, and how many were re-checked. */
export function HistoryGlance({ closed, sample = null }: { closed: readonly ClimbView[]; sample?: SampleTag | null }) {
  const parts = stateParts(closed);
  const checked = closed.filter((c) => c.check === "verified").length;
  return (
    <Region ask={false} name="hc-history" accent={ACCENT.history} title="How closed climbs ended" icon={<History className="w-4 h-4" />} meta={closed.length + " closed"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)] gap-6 items-center min-w-0">
        <Dial name="hc-endings" parts={parts.map((p) => ({ ...p, value: closed.filter((c) => STATE_WORD[climbState(c)] === p.label).reduce((n, c) => n + c.experiments, 0) }))} centre={fmt(closed.length)} sub="closed climbs" note={countWord(closed.reduce((n, c) => n + c.experiments, 0), "experiment")}
          inner={parts}
          label={"Closed climbs: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
        <div className="flex flex-col gap-3 min-w-0 flex-1">
          <SegmentBar name="hc-endings" parts={parts} height={12} label={"Closed climbs by ending: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
          <Legend parts={parts} />
          <SegmentBar name="hc-rechecked" height={8} parts={[{ key: "yes", label: "re-checked", value: checked, color: GOOD }, { key: "no", label: "not re-checked", value: closed.length - checked, color: "var(--warn)" }]} label={checked + " of " + closed.length + " closed climbs re-checked"} />
          <Legend parts={[{ key: "yes", label: "re-checked", value: checked, color: GOOD }, { key: "no", label: "not re-checked", value: closed.length - checked, color: "var(--warn)" }]} />
          <div className="flex flex-col gap-0.5 min-w-0" data-ending-experiments>
            <Caption>Experiments spent, by how the climb ended</Caption>
            {parts.map((p) => {
              const v = closed.filter((c) => STATE_WORD[climbState(c)] === p.label).reduce((n, c) => n + c.experiments, 0);
              return <BarRow key={p.key} label={p.label} value={v} max={Math.max(1, closed.reduce((n, c) => n + c.experiments, 0))} color={p.color} />;
            })}
          </div>
        </div>
      </div>
    </Region>
  );
}
