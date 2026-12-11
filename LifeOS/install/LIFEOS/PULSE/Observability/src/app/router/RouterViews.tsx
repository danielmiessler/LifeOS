/**
 * The /router page's views (Pulse ISA F55). They take the payload as props, so tests render them with
 * renderToStaticMarkup. The share of work by vendor and model leads the page (ShareViews.tsx, ISC-1121 to ISC-1125);
 * this file holds what sits under it: the second-lab readouts, the before-and-after, and the lanes of how the turns went.
 *
 * Every lane shares one time axis, and the routing changes are dotted lines drawn across all of them. Each chart has
 * one value scale, named in its header. A day with no rows is drawn as a "Not recorded" stretch, never as a zero bar. A
 * day with fewer than MIN_TURNS turns is drawn muted and sets no scale, so one quiet day never flattens the rest.
 * Nothing here orders models by a complaint or correction rate, and nothing says a change led to a result.
 */
import type { CSSProperties, ReactNode } from "react";
import { Split } from "lucide-react";
import { EmptyState, Panel, PanelHeader } from "@/components/ui/chrome";
import { RouterSampleChip, SectionMark } from "./SampleChip";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime, fmtDayKeyParts } from "@/lib/time";
import { LongHistory, ShareSection } from "./ShareViews";
import { CardSection } from "./CardViews";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { countWord, noun } from "@/lib/count-words";
import {
  COMPARISON_MIN, MARKER_KIND_LABEL, MIN_TURNS,
  comparisonState, contextSentence, errataTotal, gaps, markerSlots, pct, per100, routeStack, scaleValues,
  type ErrataKind, type MarkerSlot, type RouterMode, type RouterPayload, type RouterResponse, type Side, type UsagePoolGroup, type UsagePools,
} from "./routerData";

const MUTED = 0.35;
/** A whole column on a day under MIN_TURNS turns. */
const THIN_OPACITY = 0.4;
const COLOR = {
  solo: "var(--pewter)",
  secondLab: SERIES[0],
  other: SERIES[2],
  friction: SERIES[3],
  workload: "var(--pewter)",
  marker: "var(--ash)",
} as const;
const ERRATA_COLOR: Record<ErrataKind, string> = { complaint: SERIES[6], correction: SERIES[5], bug: SERIES[7], praise: SERIES[1] };
const ERRATA_LABEL: Record<ErrataKind, string> = { complaint: "Complaint", correction: "Correction", bug: "Bug", praise: "Praise" };

const dayLabel = (d: string) => fmtDayKeyParts(d, { day: "numeric", month: "short" });
const niceMax = (v: number): number => {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
};

// ── Small parts ──

function Swatch({ color, muted }: { color: string; muted?: boolean }) {
  return <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: color, opacity: muted ? MUTED : 1 }} />;
}

function Legend({ items }: { items: { label: string; color: string; muted?: boolean }[] }) {
  return (
    <ul className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-pewter">
      {items.map((i) => (
        <li key={i.label} className="flex items-center gap-1.5"><Swatch color={i.color} muted={i.muted} />{i.label}</li>
      ))}
    </ul>
  );
}

/** A lane: a title, its one value scale, and the plot in a rounded box. */
function Lane({ id, title, scale, legend, children, height = 112, slots }: { id: string; title: string; scale: string; legend?: ReactNode; children: ReactNode; height?: number; slots?: MarkerSlot[] }) {
  return (
    <section data-lane={id} className="mt-5 first:mt-0 min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <h3 className="text-[13.5px] font-semibold text-ash">{title}</h3>
        <span data-scale className="font-mono text-[11.5px] text-pewter">{scale}</span>
      </div>
      <div data-plot className="relative mt-1.5 w-full rounded-xl border border-[color:var(--line-1)] overflow-hidden" style={{ height }}>
        {children}
        {slots && <MarkerLayer slots={slots} />}
      </div>
      {legend}
    </section>
  );
}

/** The stretches of the axis a lane has no rows for, drawn over the plot and labelled. */
function Gaps({ axis, has, label = dayLabel }: { axis: string[]; has: (slot: string) => boolean; label?: (slot: string) => string }) {
  const n = axis.length;
  return (
    <>
      {gaps(axis, has).map((g) => (
        <div
          key={g.start}
          data-gap
          title={"Not recorded: " + label(axis[g.start]) + (g.end > g.start ? " to " + label(axis[g.end]) : "")}
          className="absolute top-0 bottom-0 flex items-center justify-center overflow-hidden rounded-lg text-[10.5px] text-pewter"
          style={{ left: (g.start / n) * 100 + "%", width: ((g.end - g.start + 1) / n) * 100 + "%", background: "repeating-linear-gradient(135deg, transparent 0 5px, color-mix(in srgb, var(--pewter) 14%, transparent) 5px 6px)" }}
        >
          <span className="px-1 whitespace-nowrap">Not recorded</span>
        </div>
      ))}
    </>
  );
}

interface Seg { key: string; value: number; color: string; muted?: boolean; origin?: "chosen" | "forced"; title: string }

/**
 * One column per axis slot; each column a stack of segments on a shared scale, never taller than the plot. Slots
 * without a stack draw nothing; a slot in `thin` (fewer than MIN_TURNS turns) is drawn muted as a whole.
 */
function Columns({ axis, max, stacks, thin, label = dayLabel }: { axis: string[]; max: number; stacks: Map<string, Seg[]>; thin?: Set<string>; label?: (slot: string) => string }) {
  return (
    <div className="absolute inset-0 grid" style={{ gridTemplateColumns: "repeat(" + axis.length + ", minmax(0, 1fr))" }}>
      {axis.map((d) => {
        const segs = stacks.get(d);
        const isThin = !!segs && !!thin?.has(d);
        let left = 100;
        return (
          <div key={d} data-thin={isThin ? "" : undefined} className="flex h-full flex-col justify-end overflow-hidden px-[1px] sm:px-[2px]" style={isThin ? { opacity: THIN_OPACITY } : undefined}>
            {segs && [...segs].reverse().map((s) => {
              if (!(s.value > 0) || left <= 0) return null;
              const h = Math.min(left, (s.value / max) * 100);
              left -= h;
              return (
                <div
                  key={s.key}
                  data-seg={s.key}
                  data-origin={s.origin}
                  title={label(d) + ": " + s.title + (isThin ? " (under " + MIN_TURNS + " turns that day)" : "")}
                  className="w-full shrink-0 first:rounded-t-[3px]"
                  style={{ height: h + "%", background: s.color, opacity: s.muted ? MUTED : 1 } as CSSProperties}
                />
              );
            })}
          </div>
        );
      })}
    </div>
  );
}

function AxisLabels({ labels }: { labels: string[] }) {
  if (labels.length === 0) return null;
  const pick = labels.length <= 2 ? labels : [labels[0], labels[Math.floor((labels.length - 1) / 2)], labels[labels.length - 1]];
  return (
    <div className="mt-1.5 flex justify-between gap-2 font-mono text-[11px] text-pewter">
      {pick.map((l, i) => <span key={i} className="min-w-0 truncate">{l}</span>)}
    </div>
  );
}

/** The routing changes as one layer of dotted lines over every lane: one line for each day that had any. */
function MarkerLayer({ slots }: { slots: MarkerSlot[] }) {
  return (
    <div aria-hidden data-marker-layer className="pointer-events-none absolute inset-0">
      {slots.map((s) => (
        <div
          key={s.slot}
          data-marker={s.markers[s.markers.length - 1].kind}
          title={s.markers.map((m) => MARKER_KIND_LABEL[m.kind] + ", " + dayLabel(m.day) + ": " + m.label).join("\n")}
          className="absolute bottom-0 top-0 w-0 border-l border-dotted"
          style={{ left: s.at * 100 + "%", borderColor: COLOR.marker, opacity: 0.45 }}
        />
      ))}
    </div>
  );
}

// ── Headline and comparison ──

/** One readout: a label, a figure and what it is out of, on a quiet raised surface. */
function Readout({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div data-readout-tile className="flex min-w-0 flex-col gap-1 rounded-lg border border-[color:var(--line-1)] px-4 py-3" style={{ background: "var(--surface-1)" }}>
      <span className="text-[12.5px] font-semibold text-ash">{label}</span>
      <span className="font-mono text-[26px] leading-[30px] text-halo">{value}</span>
      <span className="text-[11.5px] leading-[15px] text-pewter">{sub}</span>
    </div>
  );
}

export function Headline({ p }: { p: RouterPayload }) {
  const h = p.headline;
  const fi = h.frictionInterval;
  const subN = h.substantive === 1 ? "1 substantive turn" : h.substantive + " substantive turns";
  return (
    <div data-headline className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <Readout label="Chosen second lab" value={pct(h.chosenSecondLab, h.substantive)} sub={"Of " + subN + ", n = " + h.chosenSecondLab} />
      <Readout label="Main model alone" value={pct(h.soloSubstantive, h.substantive)} sub={"Of " + subN + ", n = " + h.soloSubstantive} />
      <Readout label="Forced second lab" value={pct(h.forcedSecondLab, h.substantive)} sub={"Named, mandated or router mode, n = " + h.forcedSecondLab} />
      <Readout
        label="Friction per 100 turns"
        value={fi ? per100(fi.rate) : "Not recorded"}
        sub={fi ? "95% interval " + per100(fi.lo) + " to " + per100(fi.hi) + ", n = " + h.labeled + " labelled turns" : "No labelled turn in this window"}
      />
    </div>
  );
}

const ORIGIN_COLUMNS = [
  ["chosen", "Chosen", "Chosen", "The session brought it in on its own"],
  ["named", "Named", "Named", "Your prompt named it"],
  ["mandated", "Mandated", "Rule", "The routing rule puts it beside Fable"],
  ["judge", "Judge", "Judge", "The Fable judge moved the turn onto it"],
  ["mode", "Mode", "Mode", "A router mode sent it"],
] as const;

/**
 * Second minds on hard work (ISC-1162): how often Neon or Carbon read the turns the Fable judge scored hard,
 * how often the session chose that itself, and how often Neon or Carbon ran beside Fable, each with its n, then why each
 * model was brought in. Counts only: the rows follow the family order, and nothing says what a number led to.
 */
export function SecondMinds({ p }: { p: RouterPayload }) {
  const h = p.headline;
  const rows = p.origins ?? [];
  const hardN = h.hard === 1 ? "1 hard turn" : h.hard + " hard turns";
  const fableN = h.fable === 1 ? "1 Fable turn" : h.fable + " Fable turns";
  return (
    <section data-second-minds className="flex min-w-0 flex-col gap-4">
      <div>
        <h2 className="inline-flex items-center gap-2.5 text-[22px] font-bold leading-[26px] text-halo">Second minds on hard work<SectionMark /></h2>
        <p data-hard-line className="mt-1 text-[13.5px] text-ash">
          A turn is hard when the Fable judge scores its prompt at or above its threshold. The judge scored {h.judged} of {h.turns} turns in this window; it skips short prompts, slash commands, and turns while Fable&apos;s budget or a router mode holds it.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Readout label="Hard turns with a second mind" value={pct(h.hardGoogle, h.hard)} sub={"A Google model read it: " + h.hardGoogle + " of " + hardN} />
        <Readout label="Second mind chosen unasked" value={pct(h.hardGoogleChosen, h.hard)} sub={"The session chose a Google model itself: " + h.hardGoogleChosen + " of " + hardN} />
        <Readout label="Fable with a Google model beside" value={pct(h.fableGoogle, h.fable)} sub={h.fableGoogle + " of " + fableN} />
      </div>
      <Panel variant="crystal" className="min-w-0">
        <PanelHeader title="Why each model was brought in" meta={h.from > h.to ? undefined : dayLabel(h.from) + " to " + dayLabel(h.to)} actions={<SectionMark />} />
        <p className="mb-2 text-[12.5px] text-pewter">Turns each model worked in beside a turn&apos;s main model, by why it was there. A turn's own main model is not counted here.</p>
        {rows.length === 0 ? (
          <p className="text-[13.5px] text-pewter">No model besides each turn&apos;s main one worked in this window.</p>
        ) : (
          <table data-origin-table className="w-full table-fixed text-[12.5px]">
            <thead>
              <tr className="text-left text-[11.5px] text-pewter">
                <th scope="col" className="w-[20%] py-1 pr-2 font-semibold">Model</th>
                {ORIGIN_COLUMNS.map(([k, label, short, why]) => (
                  <th key={k} scope="col" title={why} className="py-1 pl-1.5 text-right font-semibold">
                    <span className="sm:hidden">{short}</span>
                    <span className="hidden sm:inline">{label}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.model} data-origin-row={r.model} className="border-t border-[color:var(--line-1)]">
                  <th scope="row" className="truncate py-1.5 pr-2 text-left font-normal text-ash">{r.model}</th>
                  {ORIGIN_COLUMNS.map(([k]) => (
                    <td key={k} className={"py-1.5 pl-1.5 text-right font-mono " + (r[k] ? "text-halo" : "text-pewter")}>{r[k]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </section>
  );
}

function shareCell(k: number, n: number) {
  return n <= 0 ? "Not recorded" : pct(k, n) + " (n = " + n + ")";
}

function frictionCell(s: Side) {
  const fi = s.frictionInterval;
  if (!fi) return "Not recorded";
  return per100(fi.rate) + " (95% interval " + per100(fi.lo) + " to " + per100(fi.hi) + ", n = " + s.labeled + ")";
}

const spanText = (s: Side) => (s.from > s.to ? "no days yet" : dayLabel(s.from) + " to " + dayLabel(s.to) + ", " + (s.days === 1 ? "1 recorded day" : s.days + " recorded days"));

export function Comparison({ c }: { c: RouterPayload["comparison"] }) {
  const s = comparisonState(c);
  return (
    <Panel variant="crystal" className="min-w-0">
      <PanelHeader title="Before and after the newest routing card" meta={c ? dayLabel(c.marker.day) : undefined} actions={<SectionMark />} />
      {!c && <p className="text-[13.5px] text-pewter">No routing card marker yet, so there is nothing to compare.</p>}
      {c && (
        <p data-comparison-spans className="mb-2 text-[12.5px] text-pewter">
          Before: {spanText(c.before)}. After: {spanText(c.after)}. The marker&apos;s own day sits on neither side.
          {c.before.shortened && " The before side starts later than the 30 days before the card, because the record read reaches back no further."}
        </p>
      )}
      {c && !s.ready && (
        <div data-comparison="building" className="text-[13.5px] text-ash">
          <p className="font-semibold">Building: {s.n} of {COMPARISON_MIN}</p>
          <p className="mt-1 text-pewter">Shown once both sides hold at least {COMPARISON_MIN} substantive turns. Before has {c.before.substantive}, after has {c.after.substantive}.</p>
        </div>
      )}
      {c && s.ready && (
        <div data-comparison="ready" className="overflow-x-auto rounded-xl">
          <table className="w-full text-[13.5px]">
            <thead>
              <tr className="text-left text-[12px] text-pewter">
                <th scope="col" className="py-1 pr-4 font-semibold">Measure</th>
                <th scope="col" className="py-1 pr-4 font-semibold">Before</th>
                <th scope="col" className="py-1 font-semibold">After</th>
              </tr>
            </thead>
            <tbody>
              {([
                ["Chosen second lab", (x: Side) => x.chosenSecondLab],
                ["Main model alone", (x: Side) => x.soloSubstantive],
                ["Forced second lab", (x: Side) => x.forcedSecondLab],
              ] as const).map(([label, k]) => (
                <tr key={label} className="border-t border-[color:var(--line-1)]">
                  <th scope="row" className="py-1.5 pr-4 text-left font-normal text-ash">{label}</th>
                  <td className="py-1.5 pr-4 font-mono text-halo">{shareCell(k(c.before), c.before.substantive)}</td>
                  <td className="py-1.5 font-mono text-halo">{shareCell(k(c.after), c.after.substantive)}</td>
                </tr>
              ))}
              <tr data-comparison-friction={s.frictionReady ? "ready" : "building"} className="border-t border-[color:var(--line-1)]">
                <th scope="row" className="py-1.5 pr-4 text-left font-normal text-ash">Friction per 100 labelled turns</th>
                {s.frictionReady ? (
                  <>
                    <td className="py-1.5 pr-4 font-mono text-halo">{frictionCell(c.before)}</td>
                    <td className="py-1.5 font-mono text-halo">{frictionCell(c.after)}</td>
                  </>
                ) : (
                  <td colSpan={2} className="py-1.5 text-pewter">
                    Building: {s.labeled} of {COMPARISON_MIN} labelled turns. Shown once both sides hold {COMPARISON_MIN}; before has {c.before.labeled}, after has {c.after.labeled}.
                  </td>
                )}
              </tr>
            </tbody>
          </table>
          <p className="mt-2 text-[12px] text-pewter">{c.marker.label}. Other edits in the same weeks overlap this window.</p>
        </div>
      )}
    </Panel>
  );
}

// ── The lanes ──

type Pt = { day: string; i: number; rate: number; lo: number; hi: number; thin: boolean };

export function Timeline({ p }: { p: RouterPayload }) {
  const axis = p.axis;
  const n = axis.length;
  const byDay = new Map(p.days.map((d) => [d.day, d]));
  const recorded = (d: string) => byDay.has(d);
  const thin = new Set(p.days.filter((d) => d.turns < MIN_TURNS).map((d) => d.day));

  // Lane A: substantive turns by route.
  const aMax = niceMax(Math.max(0, ...scaleValues(p.days, (d) => d.turns, (d) => d.substantive)));
  const aStacks = new Map<string, Seg[]>(p.days.map((d) => {
    const r = routeStack(d);
    return [d.day, [
      { key: "solo", value: r.solo, color: COLOR.solo, title: r.solo + " main model alone" },
      { key: "chosen", value: r.chosen, color: COLOR.secondLab, origin: "chosen", title: r.chosen + " chosen second lab" },
      { key: "forced", value: r.forced, color: COLOR.secondLab, muted: true, origin: "forced", title: r.forced + " forced second lab" },
      { key: "other", value: r.other, color: COLOR.other, title: r.other + " other help" },
    ]];
  }));

  // Lane C: friction, 7-day rolling with its interval. A point whose week holds fewer than MIN_TURNS labelled turns is
  // muted and sets no scale.
  const pts: (Pt | null)[] = p.friction.map((f, i) => (f.rate === null || f.lo === null || f.hi === null ? null : { day: f.day, i, rate: f.rate, lo: f.lo, hi: f.hi, thin: f.n < MIN_TURNS }));
  const known = pts.filter((q): q is Pt => q !== null);
  const fMax = niceMax(Math.max(10, ...scaleValues(known, (q) => (q.thin ? 0 : MIN_TURNS), (q) => q.hi)));
  const runs: Pt[][] = [];
  let cur: Pt[] = [];
  for (const q of pts) {
    if (!q || (cur.length && cur[cur.length - 1].thin !== q.thin)) { if (cur.length) runs.push(cur); cur = []; }
    if (q) cur.push(q);
  }
  if (cur.length) runs.push(cur);
  const y = (v: number) => Math.max(0, 100 - (v / fMax) * 100);
  const frictionKnown = new Set(known.map((q) => q.day));

  // Lane C2: the principal's own Errata a day, as counts by kind.
  const errataThin = new Set(axis.filter((d) => (byDay.get(d)?.turns ?? 0) < MIN_TURNS));
  const eMax = niceMax(Math.max(1, ...scaleValues(p.errata, (e) => (errataThin.has(e.day) ? 0 : MIN_TURNS), errataTotal)));
  const eStacks = new Map<string, Seg[]>(p.errata.map((e) => [e.day, (["complaint", "correction", "bug", "praise"] as ErrataKind[]).map((k) => ({ key: k, value: e[k], color: ERRATA_COLOR[k], title: e[k] + " " + ERRATA_LABEL[k].toLowerCase() }))]));

  // Lane D: workload and doctrine churn.
  const dMax = niceMax(Math.max(0, ...scaleValues(p.days, (d) => d.turns, (d) => d.turns)));
  const dStacks = new Map<string, Seg[]>(p.days.map((d) => [d.day, [{ key: "turns", value: d.turns, color: COLOR.workload, title: countWord(d.turns, "turn") }]]));

  const slots = markerSlots(p.markers, axis, (m) => m.day);
  const thinNote = ", muted days have under " + MIN_TURNS + " turns";

  return (
    <Panel variant="crystal" className="min-w-0">
      <PanelHeader title="How the turns went" meta={dayLabel(axis[0] ?? p.window.from) + " to " + dayLabel(axis[axis.length - 1] ?? p.window.to)} actions={<SectionMark />} />
      <p data-context className="mb-3 text-[12.5px] text-pewter">{contextSentence(p.context) + " The dotted lines in each chart are the routing changes."}</p>
      <div data-timeline className="relative min-w-0">
        <Lane
          slots={slots}
          id="routes"
          title="Substantive turns by route"
          scale={"0 to " + aMax + " turns a day" + (thin.size ? thinNote : "")}
          legend={<Legend items={[
            { label: "Main model alone", color: COLOR.solo },
            { label: "Chosen second lab", color: COLOR.secondLab },
            { label: "Forced second lab", color: COLOR.secondLab, muted: true },
            { label: "Other help", color: COLOR.other },
          ]} />}
        >
          <Columns axis={axis} max={aMax} stacks={aStacks} thin={thin} />
          <Gaps axis={axis} has={recorded} />
        </Lane>

        <Lane slots={slots} id="friction" title="Corrections and frustration per 100 labelled turns" scale={"7-day rolling, 0 to " + fMax + ", band is the 95% interval"}>
          <svg role="img" aria-label="Friction per 100 labelled turns, 7-day rolling" className="absolute inset-0 h-full w-full" viewBox={"0 0 " + n + " 100"} preserveAspectRatio="none">
            {runs.map((r, k) => (
              <g key={k} data-run={r[0].thin ? "thin" : "full"} opacity={r[0].thin ? THIN_OPACITY : 1}>
                {r.length === 1 ? (
                  <>
                    <line data-point-interval x1={r[0].i + 0.5} x2={r[0].i + 0.5} y1={y(r[0].hi)} y2={y(r[0].lo)} stroke={COLOR.friction} strokeOpacity={0.45} strokeWidth={6} vectorEffect="non-scaling-stroke" />
                    <line data-point x1={r[0].i + 0.2} x2={r[0].i + 0.8} y1={y(r[0].rate)} y2={y(r[0].rate)} stroke={COLOR.friction} strokeWidth={3} vectorEffect="non-scaling-stroke" />
                  </>
                ) : (
                  <>
                    <polygon
                      data-band
                      points={[...r.map((q) => (q.i + 0.5) + "," + y(q.hi)), ...[...r].reverse().map((q) => (q.i + 0.5) + "," + y(q.lo))].join(" ")}
                      fill={COLOR.friction}
                      fillOpacity={0.18}
                    />
                    <polyline data-line points={r.map((q) => (q.i + 0.5) + "," + y(q.rate)).join(" ")} fill="none" stroke={COLOR.friction} strokeWidth={2} vectorEffect="non-scaling-stroke" />
                  </>
                )}
              </g>
            ))}
          </svg>
          <Gaps axis={axis} has={(d) => frictionKnown.has(d)} />
        </Lane>

        <Lane
          slots={slots}
          id="errata"
          title="Errata a day"
          scale={"0 to " + eMax + " entries a day" + (p.errata.some((e) => errataThin.has(e.day)) ? thinNote : "")}
          legend={<Legend items={(["complaint", "correction", "bug", "praise"] as ErrataKind[]).map((k) => ({ label: ERRATA_LABEL[k], color: ERRATA_COLOR[k] }))} />}
          height={84}
        >
          <Columns axis={axis} max={eMax} stacks={eStacks} thin={errataThin} />
        </Lane>

        <Lane slots={slots} id="workload" title="Turns a day" scale={"0 to " + countWord(dMax, "turn") + (thin.size ? thinNote : "") + "; the numbers below count other doctrine commits"} height={84}>
          <Columns axis={axis} max={dMax} stacks={dStacks} thin={thin} />
          <Gaps axis={axis} has={recorded} />
        </Lane>
        <div data-churn-row className="relative mt-1 hidden h-4 font-mono text-[10.5px] text-pewter sm:block">
          {axis.map((d, i) => p.churn[d] ? (
            <span key={d} data-churn={p.churn[d]} title={dayLabel(d) + ": " + p.churn[d] + " other doctrine commits"} className="absolute -translate-x-1/2" style={{ left: ((i + 0.5) / n) * 100 + "%" }}>{p.churn[d]}</span>
          ) : null)}
        </div>
        <p data-churn-note className="mt-1 hidden font-mono text-[10.5px] text-pewter sm:block">The numbers under the bars: other doctrine commits that day.</p>

      </div>
      <AxisLabels labels={axis.map(dayLabel)} />
    </Panel>
  );
}

export function SetupState({ reason }: { reason: string }) {
  return (
    <Panel>
      <div data-setup>
        <EmptyState icon={Split} title="Nothing recorded yet" hint={reason} />
      </div>
    </Panel>
  );
}

export function BuildingState() {
  return (
    <Panel>
      <div data-building>
        <EmptyState icon={Split} title="Building the Router view" hint="The first build of a window reads the route record and the doctrine history. This page fills in by itself when it is ready." />
      </div>
    </Panel>
  );
}

/** What a failed load says: one plain sentence, never the error's own text. */
export const LOAD_FAILED = "The Router view could not load just now. Pulse may be restarting; this page tries again by itself.";

/** The page body for one fetch state: a failed load, the first wait, a building window, or the payload. */
export function RouterBody({ data, error }: { data: RouterResponse | undefined; error: unknown }) {
  if (error && !data) return <p data-load-failed className="text-warn text-[14px]">{LOAD_FAILED}</p>;
  if (!data) return <p className="text-pewter text-[14px]">Loading…</p>;
  return (
    <>
      {error ? <p data-load-failed className="text-warn text-[14px]">{LOAD_FAILED}</p> : null}
      {data.state === "building" ? <BuildingState /> : <RouterView p={data} />}
    </>
  );
}

/** Banner shown at the top of /router while a router mode is in force (ISC-1140). */
export function ModeBanner({ mode }: { mode: RouterMode }) {
  const reason = mode.reason.trim();
  const why = mode.why.trim();
  return (
    <section
      data-router-mode={mode.name}
      aria-label={"Router mode: " + mode.label}
      className="min-w-0"
    >
      <Panel
        variant="crystal"
        className="min-w-0"
        style={{ borderColor: "var(--line-2)", borderLeftWidth: 3, borderLeftColor: "var(--hand)" }}
      >
        <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
            <span aria-hidden className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: "var(--hand)" }} />
            <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-pewter">Router mode</span>
            <h2 className="min-w-0 font-sans text-[17px] font-bold leading-[22px] tracking-[0.01em] text-halo">{mode.label}</h2>
          </div>
          <span className="whitespace-nowrap font-mono text-[12px] text-pewter">{"Since " + fmtDateTime(mode.since)}</span>
        </div>
        {why && <p className="mt-2 text-[14px] leading-relaxed text-bone">{why}</p>}
        {reason && (
          <p data-router-mode-reason className="mt-1.5 text-[13px] leading-relaxed text-ash">
            <span className="font-medium text-pewter">Reason: </span>
            {reason}
          </p>
        )}
      </Panel>
    </section>
  );
}

const POOL_GROUP: Record<UsagePoolGroup["type"], { title: string; detail?: string }> = {
  claude: { title: "Claude Max plans", detail: "Included use" },
  team: { title: "Team organization seats", detail: "Per use · monthly cap" },
  credits: { title: "Anthropic API credits" },
  antigravity: { title: "Antigravity plan" },
  chatgpt: { title: "ChatGPT plan" },
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const poolDate = (at: number) => fmtDateTime(new Date(at));

function windowDetails(label: string, left: number | null, reset: number | null) {
  return label + " · " + (left === null ? "—" : left + "% left") + (reset === null ? "" : " · Resets " + poolDate(reset));
}

function poolDetails(type: UsagePoolGroup["type"], row: UsagePoolGroup["rows"][number]): string[] {
  if ("spentCents" in row) {
    return [row.spentCents === null || row.capCents === null
      ? "Spend unavailable"
      : usd.format(row.spentCents / 100) + " of " + usd.format(row.capCents / 100)];
  }
  if ("usdLeft" in row) {
    const balance = row.usdLeft === null ? "Balance unavailable" : usd.format(row.usdLeft) + " left";
    return row.expiresAt === null ? [balance] : [balance, "Expires " + poolDate(row.expiresAt)];
  }
  const weekly = windowDetails("Weekly", row.weeklyLeft, row.weeklyResetAt);
  if (row.shortLeft === null && row.shortResetAt === null) return [weekly];
  return [weekly, windowDetails(type === "claude" ? "Fable" : "5-hour", row.shortLeft, row.shortResetAt)];
}

/** A plan's windows as meters: how much of each is left and when it resets; spend and credit rows have none. Pure. */
function poolMeters(type: UsagePoolGroup["type"], row: UsagePoolGroup["rows"][number]): Array<{ label: string; left: number | null; reset: number | null }> {
  if ("spentCents" in row || "usdLeft" in row) return [];
  const out: Array<{ label: string; left: number | null; reset: number | null }> = [{ label: "Weekly", left: row.weeklyLeft, reset: row.weeklyResetAt }];
  if (row.shortLeft !== null || row.shortResetAt !== null) out.push({ label: type === "claude" ? "Fable" : "5-hour", left: row.shortLeft, reset: row.shortResetAt });
  return out;
}

function UsagePoolsPanel({ pools }: { pools: UsagePools }) {
  return (
    <section aria-labelledby="usage-pools-heading" className="min-w-0">
      <h2 id="usage-pools-heading" className="mb-3 inline-flex items-center gap-2.5 text-[22px] font-bold leading-[26px] text-halo">Usage pools<SectionMark /></h2>
      <Panel className="min-w-0">
        {pools.state === "setup" ? (
          <EmptyState icon={Split} title="No usage pools configured" hint="Pool readings appear here after LifeOS records the first usage cache." />
        ) : (
          <div className="grid min-w-0 gap-x-8 gap-y-5 md:grid-cols-2">
            {pools.groups.map((group) => (
              <section key={group.type} data-pool-type={group.type} className="min-w-0 border-t border-[color:var(--line-1)] pt-3">
                <h3 className="text-[15px] font-semibold text-halo">{POOL_GROUP[group.type].title}</h3>
                {POOL_GROUP[group.type].detail && <p className="text-[12px] text-pewter">{POOL_GROUP[group.type].detail}</p>}
                <ul className="mt-2 space-y-2">
                  {group.rows.map((row, index) => (
                    <li key={index} className="min-w-0 rounded-md bg-[var(--surface-1)] px-3.5 py-3">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <span data-literal className="min-w-0 text-[14.5px] font-semibold text-bone [overflow-wrap:anywhere]">{row.name}</span>
                        <span className="text-[12.5px] text-pewter">{row.access}</span>
                      </div>
                      {poolMeters(group.type, row).length > 0 ? (
                        <div className="mt-2.5 flex flex-col gap-2.5">
                          {poolMeters(group.type, row).map((m) => (
                            <div key={m.label} data-pool-meter={m.label} className="flex flex-col gap-1 min-w-0" title={m.label + ": " + (m.left === null ? "no reading" : m.left + "% left") + (m.reset === null ? "" : ", resets " + poolDate(m.reset))}>
                              <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-[12.5px]">
                                <span className="font-semibold text-ash">{m.label}</span>
                                <span className="tabular-nums text-pewter"><span className="font-mono text-[14px] text-halo">{m.left === null ? "—" : m.left + "%"}</span> left{m.reset === null ? "" : " · resets " + poolDate(m.reset)}</span>
                              </div>
                              <span aria-hidden className="relative block h-[8px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                                <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: Math.max(2, m.left ?? 0) + "%", background: SERIES[1] }} />
                              </span>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] tabular-nums text-ash">
                          {poolDetails(group.type, row).map((detail) => <span key={detail}>{detail}</span>)}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </Panel>
    </section>
  );
}

/** The whole page below its header: one payload in. The share of work leads; how the turns went sits under it. */
export function RouterView({ p }: { p: RouterPayload }) {
  // A shipped sample stands in for a ledger never set up (Pulse ISA F67): the whole view is the sample, marked once at its head.
  const sample = sampleOf(p);
  if (p.state === "setup") {
    return (
      <div className="flex min-w-0 flex-col gap-8">
        {p.mode && <ModeBanner mode={p.mode} />}
        <SetupState reason={p.setup?.reason ?? "No turn has been recorded yet."} />
        {p.pools && <UsagePoolsPanel pools={p.pools} />}
        <LongHistory share={p.claudeShare} />
      </div>
    );
  }
  return (
    <RouterSampleChip.Provider value={sample ? <SampleMark sample={sample} compact /> : null}>
    <div className="flex min-w-0 flex-col gap-10 pt-2" data-sampled={sample ? "" : undefined}>
      {sample && <div className="flex min-w-0" data-router-sample><SampleMark sample={sample} /></div>}
      {p.mode && <ModeBanner mode={p.mode} />}
      <ShareSection p={p} />
      <SecondMinds p={p} />
      {p.pools && <UsagePoolsPanel pools={p.pools} />}
      <CardSection versions={p.card?.versions} />
      <LongHistory share={p.claudeShare} />
      <section data-turns-section className="flex min-w-0 flex-col gap-8">
        <div>
          <h2 className="inline-flex items-center gap-2.5 text-[22px] font-bold leading-[26px] text-halo">Second labs and friction<SectionMark /></h2>
          <p className="mt-1 text-[13.5px] text-ash">How often a second lab worked on substantive turns, and how the turns went, on the same days.</p>
        </div>
        <Headline p={p} />
        <Comparison c={p.comparison} />
        <Timeline p={p} />
      </section>
    </div>
    </RouterSampleChip.Provider>
  );
}
