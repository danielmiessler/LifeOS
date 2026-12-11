"use client";

/**
 * The share views of /router (Pulse ISA F55, ISC-1121 to ISC-1125): where the work goes now, and the 100% stacked area
 * of how that split has moved, with a dotted line on each day a routing change landed.
 *
 * A share is of model turns: one model working in one turn counts once, so a turn Opus and Neon both worked in counts
 * once for each, and a day's bands always fill the full height. A day under MIN_TURNS turns draws no bands: it is left
 * blank and says its count, so a share from two turns never reads like one from two hundred. Nothing here says why a share moved; the lines show when a change landed and no more.
 */
import { useMemo, useState } from "react";
import { Panel, PanelHeader } from "@/components/ui/chrome";
import { SectionMark } from "./SampleChip";
import { VendorMark } from "@/components/ui/VendorMark";
import { SERIES } from "@/lib/halo-series";
import { fmtDayKeyParts } from "@/lib/time";
import { countWord, noun } from "@/lib/count-words";
import {
  LAB_LABEL, LAB_ORDER, MARKER_KIND_LABEL, MARKER_LIST_SHOWN, SHARE_MIN, deltaText, markerSlots, shareNow, sharePct,
  UNIT_WORD, asBuckets, shareRuns, shareSeries, slotName, stackShares, weekOf,
  type Lab, type MarkerSlot, type RouteMarker, type RouterPayload, type ShareBy, type ShareKey, type ShareNow, type SharePoint,
  type ShareRow, type ShareSeries, type ShareWork, cardAnchor,
} from "./routerData";

// ── Colour: a vendor's models read as one family ──

const mix = (a: string, pct: number, b: string): string => "color-mix(in oklab, " + a + " " + pct + "%, " + b + ")";
const GROUND = "var(--midnight)";
const LIGHT = "var(--halo)";
const LAB_COLOR: Record<Lab, string> = {
  anthropic: mix(mix(SERIES[7], 70, SERIES[6]), 78, GROUND), google: SERIES[5], openai: SERIES[4], xai: SERIES[0], local: SERIES[2], unknown: "var(--pewter)",
};
const MODEL_COLOR: Record<string, string> = {
  Opus: mix(mix(SERIES[7], 58, SERIES[6]), 70, GROUND), Fable: SERIES[6], Sonnet: SERIES[3], Haiku: mix(SERIES[3], 50, LIGHT),
  Neon: SERIES[5], Carbon: SERIES[1], Argon: mix(SERIES[1], 55, LIGHT),
  Sol: SERIES[4], Astra: mix(SERIES[4], 55, LIGHT), Grok: SERIES[0],
};
export const shareColor = (k: { key: string; lab: Lab }, by: ShareBy): string =>
  by === "vendor" ? LAB_COLOR[k.lab] : MODEL_COLOR[k.key] ?? (k.lab === "unknown" ? "var(--pewter)" : mix(LAB_COLOR[k.lab], 55, GROUND));

const dayLabel = (d: string) => fmtDayKeyParts(d, { day: "numeric", month: "short" });
const num = (n: number): string => n.toLocaleString("en-US");
const KIND_GLYPH: Record<RouteMarker["kind"], string> = { card: "◆", registry: "■", judge: "▲", mode: "●" };
const KIND_SHORT: Record<RouteMarker["kind"], string> = { card: "Rules", registry: "Lineup", judge: "Judge", mode: "Mode" };

// ── Small parts ──

function Swatch({ color, tall }: { color: string; tall?: boolean }) {
  return <span aria-hidden className={"inline-block shrink-0 rounded-[3px] " + (tall ? "h-7 w-1.5" : "h-2.5 w-2.5")} style={{ background: color }} />;
}

export function Segmented<T extends string>({ label, options, value, onChange }: { label: string; options: { id: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} data-segmented={label} className="inline-flex shrink-0 rounded-lg border border-[color:var(--line-2)] p-0.5" style={{ background: "var(--surface-1)" }}>
      {options.map((o) => (
        <button
          key={o.id}
          type="button"
          aria-pressed={o.id === value}
          onClick={() => onChange(o.id)}
          className={"whitespace-nowrap rounded-md px-2.5 py-1 text-[12.5px] font-semibold " + (o.id === value ? "text-halo" : "text-pewter hover:text-ash")}
          style={{ background: o.id === value ? "var(--surface-3)" : "transparent" }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** A change in points, drawn in the same neutral ink whichever way it went: a share that rose is not good or bad. */
function Delta({ delta }: { delta: number | null }) {
  if (delta === null) return null;
  const r = Math.round(delta);
  return (
    <span data-delta className="shrink-0 whitespace-nowrap rounded border border-[color:var(--line-1)] px-1.5 py-[1px] font-mono text-[11.5px] text-ash">
      {(r > 0 ? "▲ " : r < 0 ? "▼ " : "· ") + deltaText(delta) + " pts"}
    </span>
  );
}

/** One key's share day by day, as a small line placed by date, so a gap in the record is a longer stretch; its last point carries the "now" mark. */
function Spark({ values, color }: { values: { t: number; v: number }[]; color: string }) {
  if (values.length < 2) return <span aria-hidden className="inline-block h-[18px] w-[60px] shrink-0" />;
  const vs = values.map((p) => p.v);
  const max = Math.max(0.0001, ...vs), min = Math.min(...vs);
  const span = Math.max(0.02, max - min);
  const t0 = values[0].t, tSpan = Math.max(1, values[values.length - 1].t - t0);
  const pts = values.map((p) => [((p.t - t0) / tSpan) * 56 + 2, 15 - ((p.v - min) / span) * 12] as const);
  const last = pts[pts.length - 1];
  return (
    <svg aria-hidden data-spark width={60} height={18} viewBox="0 0 60 18" className="shrink-0">
      <polyline points={pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ")} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={last[0]} cy={last[1]} r={2} fill="var(--hand)" />
    </svg>
  );
}

// ── Where the work goes now ──

/** How many models the "now" card lists before its "Show all" control. */
const NOW_MODELS_SHOWN = 10;
const dayNumber = (day: string): number => Date.parse(day + "T00:00:00Z") / 86_400_000;
const sparkOf = (series: ShareSeries, key: string): { t: number; v: number }[] => series.points.filter((p) => !p.thin && p.total > 0).map((p) => ({ t: dayNumber(p.slot), v: (p.counts[key] ?? 0) / p.total }));

function NowCard({ by, now, series, unit, models }: { by: ShareBy; now: ShareNow; series: ShareSeries; unit: string; models?: ShareNow }) {
  const lead = now.rows[0];
  const riser = now.compared ? [...now.rows].filter((r) => r !== lead && (r.delta ?? 0) >= 0.5).sort((a, b) => (b.delta ?? 0) - (a.delta ?? 0))[0] ?? null : null;
  const shown = by === "vendor" ? now.rows : now.rows.slice(0, NOW_MODELS_SHOWN);
  const rest = by === "vendor" ? [] : now.rows.slice(NOW_MODELS_SHOWN);
  const row = (r: ShareRow) => (
    <li key={r.key} data-now-row={r.key} className="min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        {by === "vendor" ? <VendorMark vendor={r.lab} size={16} style={{ color: shareColor(r, by) }} /> : <Swatch color={shareColor(r, by)} />}
        <span className="shrink-0 whitespace-nowrap text-[14px] font-semibold text-bone">{r.label}</span>
        {by === "model" && (
          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-[11.5px] text-pewter"><VendorMark vendor={r.lab} size={14} className="text-pewter" />{LAB_LABEL[r.lab]}</span>
        )}
        <span className="ml-auto shrink-0 font-mono text-[14px] text-halo">{sharePct(r.share)}</span>
      </div>
      <div className="mt-1 flex items-center gap-2">
        <span className="relative h-[3px] min-w-0 flex-1 overflow-hidden rounded-full" style={{ background: "var(--line-1)" }}>
          <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: Math.max(r.share * 100, r.n > 0 ? 1 : 0) + "%", background: shareColor(r, by) }} />
        </span>
        <span className="shrink-0 font-mono text-[11px] text-pewter">{"n = " + num(r.n)}</span>
        <Delta delta={r.delta} />
        <Spark values={sparkOf(series, r.key)} color={shareColor(r, by)} />
      </div>
      {by === "vendor" && models && r.n > 0 && (
        <div data-vendor-models className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11.5px] text-pewter">
          {models.rows.filter((m) => m.lab === r.lab && m.n > 0).map((m) => (
            <span key={m.key} className="flex items-center gap-1 whitespace-nowrap"><Swatch color={shareColor(m, "model")} />{m.label + " " + sharePct(m.share)}</span>
          ))}
        </div>
      )}
    </li>
  );
  return (
    <div data-share-now={by} className="min-w-0">
      {/* near opaque, so the room's own readouts never show through the figures (Pulse ISA F67) */}
      <Panel variant="crystal" className="h-full min-w-0" style={{ background: "color-mix(in srgb, var(--abyss) 86%, transparent)" }}>
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-2 font-mono text-[11.5px] uppercase tracking-[0.14em] text-pewter">{(by === "vendor" ? "Vendors" : "Models") + " · last " + (now.days === 1 ? "day" : now.days + " days")}<SectionMark /></span>
          <span className="font-mono text-[11.5px] text-pewter">{dayLabel(now.from) + " to " + dayLabel(now.to)}</span>
        </div>
        {!lead ? (
          <p data-now-empty className="mt-4 text-[13.5px] text-pewter">{unit === "handed" ? "No work was handed to another model in these days." : "No turn was recorded in these days."}</p>
        ) : (
          <>
            <div data-now-lead className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {by === "vendor" ? <VendorMark vendor={lead.lab} size={30} style={{ color: shareColor(lead, by) }} /> : <Swatch tall color={shareColor(lead, by)} />}
              <span className="text-[27px] font-bold leading-[28px] text-halo">{lead.label}</span>
              {by === "model" && <VendorMark vendor={lead.lab} size={20} className="text-ash" />}
              <span className="font-mono text-[34px] leading-[30px] text-halo">{sharePct(lead.share)}</span>
              <Delta delta={lead.delta} />
            </div>
            <div data-now-sub className="mt-2 flex flex-wrap gap-x-2 gap-y-0.5 text-[12.5px] leading-[18px] text-pewter">
              <span className="whitespace-nowrap">{num(lead.n) + " of " + num(now.total) + " model turns."}</span>
              {now.rows[1] && <span className="whitespace-nowrap">{"Next: " + now.rows.slice(1, 3).map((r) => r.label + " " + sharePct(r.share)).join(", ") + "."}</span>}
              {riser && <span data-riser className="whitespace-nowrap text-ash">{"Rising fastest: " + riser.label + ", " + deltaText(riser.delta!) + " pts."}</span>}
            </div>
            <div data-split-bar aria-hidden className="mt-3 flex h-2.5 w-full shrink-0 gap-[2px] overflow-hidden rounded-full">
              {now.rows.filter((r) => r.n > 0).map((r) => <span key={r.key} title={r.label + " " + sharePct(r.share)} style={{ width: r.share * 100 + "%", minWidth: 3, background: shareColor(r, by) }} />)}
            </div>
            <ul className={"mt-4 grid gap-x-6 gap-y-3 " + (by === "model" ? "sm:grid-cols-2" : "")}>{shown.map(row)}</ul>
            {rest.length > 0 && (
              <details className="mt-3">
                <summary className="cursor-pointer select-none text-[12.5px] text-pewter hover:text-ash">{"Show all " + countWord(now.rows.length, "model")}</summary>
                <ul className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2">{rest.map(row)}</ul>
              </details>
            )}
            {!now.compared && (
              <p data-now-uncompared className="mt-3 text-[12px] text-pewter">{"The change against the " + (now.days === 1 ? "day" : now.days + " days") + " before appears once both periods hold " + SHARE_MIN + " model turns."}</p>
            )}
          </>
        )}
      </Panel>
    </div>
  );
}

// ── The 100% stacked area ──

type Pt = [number, number];
const VB = 1000;
const r1 = (v: number): string => (Math.round(v * 10) / 10).toString();

/**
 * A smooth curve through the points, as path segments after the first point. Each segment eases from one value to the
 * next with both control points at the midpoint in x, so every boundary of a stack is the same blend of its two end
 * values at every x: the bands keep their order and their sum between the days, and none ever crosses another or
 * leaves the range of its points. (A curve fitted to each boundary alone can cross its neighbour between two days.)
 */
export function curveSegments(pts: Pt[]): string {
  let d = "";
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i], [x1, y1] = pts[i + 1];
    const xm = (x0 + x1) / 2;
    d += " C" + r1(xm) + "," + r1(y0) + " " + r1(xm) + "," + r1(y1) + " " + r1(x1) + "," + r1(y1);
  }
  return d;
}

/** The label column beside the chart: each band's name and share at the reference point, pushed apart so none overlaps. */
export function edgeLabels(series: ShareSeries, ref: SharePoint, heightPx: number, gapPx = 17): { key: ShareKey; share: number; at: number; top: number }[] {
  const bands = stackShares(ref, series.keys);
  const out = series.keys
    .map((key, i) => ({ key, share: bands[i].y1 - bands[i].y0, at: (1 - (bands[i].y0 + bands[i].y1) / 2) * heightPx, top: 0 }))
    .filter((b) => b.share > 0)
    .sort((a, b) => a.at - b.at);
  out.forEach((b, i) => { b.top = Math.max(b.at, i > 0 ? out[i - 1].top + gapPx : 8); });
  for (let i = out.length - 1; i >= 0; i--) out[i].top = Math.min(out[i].top, i === out.length - 1 ? heightPx - 8 : out[i + 1].top - gapPx);
  return out;
}

export const CHART_HEIGHT = 340;
/** Past this many slots a slot is too narrow for words on it: a change mark is its glyph alone, and a thin slot says its count in the readout. */
export const DENSE_SLOTS = 24;
/** On a phone the same holds past this many slots. */
export const PHONE_SLOTS = 8;
/** Past this many slots a thin slot's count no longer fits on it ("3 turns" is wider than one of 24 hours), so it is told in the readout only. */
export const THIN_LABEL_SLOTS = 14;

export function StackedShareChart({
  id, axis, series, slots, by, slotLabel, axisLabel = slotLabel, sizeWord, sizePer, thinWord, gapWord = "Not recorded", edge = true, cardLinks,
}: {
  id: string; axis: string[]; series: ShareSeries; slots: MarkerSlot[]; by: ShareBy;
  slotLabel: (slot: string) => string;
  /** A shorter name for the labels under the axis; the slot's own label when left out. */
  axisLabel?: (slot: string) => string;
  /** What a slot's size counts ("turns", "messages"), for the strip under the chart and the readout. */
  sizeWord: string;
  /** What an empty stretch says: "Not recorded" for days and weeks; an hour inside the record with no turn says "No turns". */
  gapWord?: string;
  /** What one slot is, for "turns per day"; read from sizeWord when left out. */
  sizePer?: string;
  /** What a thin slot says beside its count, e.g. "turns" gives "2 turns". */
  thinWord: string;
  edge?: boolean;
  /** Anchors of the routing card versions on the page; a card mark whose version is listed links to it. */
  cardLinks?: Set<string>;
}) {
  const [hovered, setHover] = useState<number | null>(null);
  const n = Math.max(1, axis.length);
  // A window change can shorten the axis under a hover a touch screen never cleared.
  const hover = hovered !== null && hovered < axis.length ? hovered : null;
  const bySlot = useMemo(() => new Map(series.points.map((p) => [p.slot, p])), [series]);
  const runs = useMemo(() => shareRuns(axis, series.points), [axis, series]);
  const cx = (i: number) => ((i + 0.5) / n) * VB;
  const Y = (f: number) => (1 - f) * VB;

  const paths = useMemo(() => runs.flatMap((run) => {
    const stacks: { y0: number; y1: number }[][] = [];
    for (let i = run.start; i <= run.end; i++) stacks.push(stackShares(bySlot.get(axis[i])!, series.keys));
    const xL = (run.start / n) * VB, xR = ((run.end + 1) / n) * VB;
    return series.keys.map((k, ki) => {
      const upper: Pt[] = stacks.map((s, j) => [cx(run.start + j), Y(s[ki].y1)]);
      const lower: Pt[] = stacks.map((s, j) => [cx(run.start + j), Y(s[ki].y0)]);
      const up: Pt[] = [[xL, upper[0][1]], ...upper, [xR, upper[upper.length - 1][1]]];
      const down: Pt[] = [[xL, lower[0][1]], ...lower, [xR, lower[lower.length - 1][1]]].reverse() as Pt[];
      return { key: k, run: run.start, d: "M" + r1(up[0][0]) + "," + r1(up[0][1]) + curveSegments(up) + " L" + r1(down[0][0]) + "," + r1(down[0][1]) + curveSegments(down) + " Z" };
    });
  }), [runs, series, axis, bySlot, n]);

  // A slot with no row is not recorded. A slot whose row holds none of the work being counted (a recorded day with nothing handed off) is idle, which is a different thing and is named differently in the readout.
  const gapRuns: { start: number; end: number }[] = [];
  { let s = -1; axis.forEach((d, i) => { if (!bySlot.has(d)) { if (s < 0) s = i; } else if (s >= 0) { gapRuns.push({ start: s, end: i - 1 }); s = -1; } }); if (s >= 0) gapRuns.push({ start: s, end: axis.length - 1 }); }
  const thin = axis.map((d, i) => ({ i, p: bySlot.get(d) })).filter((x) => x.p && x.p.total > 0 && x.p.thin);
  const full = series.points.filter((p) => p.total > 0 && !p.thin);
  const ref = full[full.length - 1] ?? null;
  const labels = edge && ref ? edgeLabels(series, ref, CHART_HEIGHT) : [];
  const refIsLast = !!ref && ref.slot === axis[axis.length - 1];
  const maxSize = Math.max(1, ...series.points.map((p) => p.size));
  const step = Math.max(1, Math.ceil(n / 8));
  // A phone fits about four labels under the plot, so only every other labelled slot shows there.
  const narrowStep = step * Math.max(1, Math.ceil(Math.min(n, 8) / 4));
  const hp = hover === null ? null : bySlot.get(axis[hover]) ?? null;
  const hoverSlot = hover === null ? null : slots.find((s) => s.slot === hover) ?? null;
  // With a few changes far apart there is room to say what each was, beside its mark.
  const railWords = slots.length > 0 && slots.length <= 3 && slots.every((s, i) => i === 0 || s.at - slots[i - 1].at >= 0.3);

  return (
    <div data-share-chart={id} className="flex min-w-0 gap-2">
      <div aria-hidden className="relative mt-6 hidden w-8 shrink-0 font-mono text-[10.5px] text-pewter sm:block" style={{ height: "var(--share-h)" }}>
        {[100, 75, 50, 25, 0].map((v) => <span key={v} className="absolute right-0 -translate-y-1/2" style={{ top: 100 - v + "%" }}>{v + "%"}</span>)}
      </div>
      <div className="min-w-0 flex-1">
        <div data-change-rail className="relative h-6">
          {slots.map((s) => {
            const newest = s.markers[s.markers.length - 1];
            // A slot holding a card change links to that change's version in the routing card below (ISC-1134).
            const link = cardLinks ? [...s.markers].reverse().find((m) => m.kind === "card" && cardLinks.has(cardAnchor(m.ts))) : undefined;
            const Mark = link ? "a" : "span";
            return (
              <Mark
                key={s.slot}
                data-change-mark={newest.kind}
                data-card-link={link ? cardAnchor(link.ts) : undefined}
                href={link ? "#" + cardAnchor(link.ts) : undefined}
                title={s.markers.map((m) => MARKER_KIND_LABEL[m.kind] + ", " + dayLabel(m.day) + ": " + m.label).join("\n") + (link ? "\nClick to see what it changed." : "")}
                className={"absolute bottom-0.5 -translate-x-1/2 whitespace-nowrap font-mono text-[10.5px] leading-none " + (hover === s.slot ? "text-halo" : "text-ash") + (link ? " cursor-pointer hover:text-halo" : "")}
                style={{ left: s.at * 100 + "%" }}
              >
                {KIND_GLYPH[newest.kind] + (s.markers.length > 1 && n <= DENSE_SLOTS ? " ×" + s.markers.length : "")}
                {railWords && (
                  <span data-change-words data-literal className={"absolute bottom-0 hidden max-w-[300px] truncate font-sans text-[11.5px] text-ash sm:block " + (s.at < 0.5 ? "left-full ml-2" : "right-full mr-2")}>{newest.label}</span>
                )}
              </Mark>
            );
          })}
        </div>
        <div
          data-plot
          className="relative w-full overflow-hidden rounded-lg border border-[color:var(--line-1)]"
          style={{ height: "var(--share-h)", background: "var(--surface-1)" }}
          onPointerMove={(e) => { const b = e.currentTarget.getBoundingClientRect(); setHover(Math.min(n - 1, Math.max(0, Math.floor(((e.clientX - b.left) / Math.max(1, b.width)) * n)))); }}
          onPointerLeave={() => setHover(null)}
        >
          <svg role="img" aria-label={"Share by " + (by === "vendor" ? "vendor" : "model") + ", stacked to 100%"} className="absolute inset-0 h-full w-full" viewBox={"0 0 " + VB + " " + VB} preserveAspectRatio="none">
            {paths.map((p) => <path key={p.run + ":" + p.key.key} data-band={p.key.key} d={p.d} fill={shareColor(p.key, by)} stroke={GROUND} strokeWidth={1} strokeOpacity={0.55} vectorEffect="non-scaling-stroke" />)}
            {[25, 50, 75].map((v) => <line key={v} x1={0} x2={VB} y1={Y(v / 100)} y2={Y(v / 100)} stroke={GROUND} strokeOpacity={0.28} strokeWidth={1} vectorEffect="non-scaling-stroke" />)}
            {slots.map((s) => <line key={s.slot} data-change-line={s.markers[s.markers.length - 1].kind} x1={s.at * VB} x2={s.at * VB} y1={0} y2={VB} stroke="var(--halo)" strokeOpacity={hover === s.slot ? 1 : 0.7} strokeWidth={1.25} strokeDasharray="2 4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />)}
            {hover !== null && <line x1={cx(hover)} x2={cx(hover)} y1={0} y2={VB} stroke="var(--hand)" strokeWidth={1} vectorEffect="non-scaling-stroke" />}
          </svg>
          {gapRuns.map((g) => {
            const w = (g.end - g.start + 1) / n;
            return <span key={g.start} data-gap className={"pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 whitespace-nowrap text-[11px] text-pewter" + (w > 0.3 ? "" : w > 0.08 ? " hidden sm:inline" : " hidden")} style={{ left: ((g.start + g.end + 1) / 2 / n) * 100 + "%" }}>{gapWord}</span>;
          })}
          {n <= THIN_LABEL_SLOTS && thin.map((x) => (
            <span
              key={x.i}
              data-thin-label
              className={"pointer-events-none absolute top-1/2 -translate-y-1/2 whitespace-nowrap font-mono text-[10.5px] text-pewter " + (n > PHONE_SLOTS ? "hidden sm:inline " : "") + (x.i === 0 ? "" : x.i === n - 1 ? "-translate-x-full" : "-translate-x-1/2")}
              style={{ left: (x.i === 0 ? 0 : x.i === n - 1 ? 1 : (x.i + 0.5) / n) * 100 + "%", marginLeft: x.i === 0 ? 6 : x.i === n - 1 ? -6 : 0 }}
            >
              {num(x.p!.size) + " " + (x.p!.size === 1 ? thinWord.replace(/s$/, "") : thinWord)}
            </span>
          ))}
          {paths.length === 0 && thin.length > 0 && (
            <span data-all-thin className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 px-3 text-center text-[12px] text-pewter">
              {"Too few " + thinWord + " in each slot here to draw a share. Hover one for its count."}
            </span>
          )}
          {hover !== null && (
            <div
              data-readout
              className={"glass-raised pointer-events-none absolute top-2 z-10 w-[210px] max-w-[calc(100%-16px)] rounded-lg p-2.5 text-[12px] " + ((hover + 0.5) / n > 0.5 ? "left-2" : "right-2")}
            >
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-semibold text-halo">{slotLabel(axis[hover])}</span>
                {hp && <span className="font-mono text-[11px] text-pewter">{num(hp.size) + " " + sizeWord}</span>}
              </div>
              {!hp ? <p className="mt-1 text-pewter">{gapWord}</p> : hp.total <= 0 ? <p data-readout-idle className="mt-1 text-pewter">None of this work here.</p> : (
                <ul className="mt-1.5 grid gap-1">
                  {series.keys.map((k) => ({ k, v: (hp.counts[k.key] ?? 0) / hp.total })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v).map(({ k, v }) => (
                    <li key={k.key} className="flex items-center gap-1.5">
                      {by === "vendor" ? <VendorMark vendor={k.lab} size={14} style={{ color: shareColor(k, by) }} /> : <Swatch color={shareColor(k, by)} />}
                      <span className="min-w-0 flex-1 truncate text-bone">{k.label}</span>
                      <span className="font-mono text-halo">{(v * 100).toFixed(1) + "%"}</span>
                    </li>
                  ))}
                </ul>
              )}
              {hp && hp.thin && hp.total > 0 && <p className="mt-1.5 text-pewter">{"Too few " + sizeWord + " to read much into."}</p>}
              {hoverSlot && <p className="mt-1.5 border-t border-[color:var(--line-1)] pt-1.5 text-ash">{hoverSlot.markers.map((m) => KIND_SHORT[m.kind] + ": " + m.label).join(" · ")}</p>}
            </div>
          )}
        </div>
        <div data-size-strip aria-hidden className="mt-1.5 grid h-8 items-end" style={{ gridTemplateColumns: "repeat(" + n + ", minmax(0, 1fr))" }}>
          {axis.map((d, i) => {
            const p = bySlot.get(d);
            return <span key={d} data-size-bar title={slotLabel(d) + ": " + (p ? num(p.size) + " " + sizeWord : "not recorded")} className="w-[46%] min-w-[2px] max-w-[28px] justify-self-center rounded-t-[2px]" style={{ height: p ? Math.max(4, (p.size / maxSize) * 100) + "%" : 0, background: hover === i ? "var(--ash)" : "var(--slate)" }} />;
          })}
        </div>
        <div className="mt-1 grid font-mono text-[10.5px] text-pewter" style={{ gridTemplateColumns: "repeat(" + n + ", minmax(0, 1fr))" }}>
          {axis.map((d, i) => (
            <span key={d} data-axis-label={(n - 1 - i) % step === 0 ? "" : undefined} className={"overflow-visible whitespace-nowrap " + (i === n - 1 ? "justify-self-end text-halo" : i === 0 ? "justify-self-start" : "justify-self-center") + ((n - 1 - i) % narrowStep === 0 ? "" : " invisible sm:visible")}>
              {(n - 1 - i) % step === 0 ? (i === 0 || (d.length > 10 && d.endsWith("T00")) ? slotLabel(d) : axisLabel(d)) : ""}
            </span>
          ))}
        </div>
        <p className="mt-0.5 font-mono text-[10.5px] text-pewter">{"Bars: " + sizeWord + " per " + (sizePer ?? (sizeWord === "messages" ? "week" : "day")) + ", tallest " + num(maxSize)}</p>
        {edge && ref && (
          <ul data-edge-list className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] lg:hidden">
            <li className="font-mono text-[10.5px] text-pewter">{"At " + slotLabel(ref.slot)}</li>
            {[...labels].sort((a, b) => b.share - a.share).map((l) => (
              <li key={l.key.key} className="flex items-center gap-1 whitespace-nowrap text-bone">{by === "vendor" ? <VendorMark vendor={l.key.lab} size={14} style={{ color: shareColor(l.key, by) }} /> : <Swatch color={shareColor(l.key, by)} />}{l.key.label}<span className="font-mono text-halo">{sharePct(l.share)}</span></li>
            ))}
          </ul>
        )}
      </div>
      {edge && (
        <div data-edge-labels aria-hidden className="relative mt-6 hidden w-[132px] shrink-0 lg:block" style={{ height: CHART_HEIGHT }}>
          {ref && <span className="absolute -top-5 left-3 whitespace-nowrap font-mono text-[10.5px] text-pewter">{"At " + slotLabel(ref.slot)}</span>}
          {refIsLast && (
            <svg className="absolute left-0 top-0" width={12} height={CHART_HEIGHT}>
              {labels.map((l) => <line key={l.key.key} x1={0} y1={l.at} x2={12} y2={l.top} stroke="var(--line-2)" strokeWidth={1} />)}
            </svg>
          )}
          {labels.map((l) => (
            <span key={l.key.key} data-edge-label={l.key.key} className="absolute left-3 flex w-[118px] -translate-y-1/2 items-center gap-1.5 text-[12px]" style={{ top: l.top }}>
              {by === "vendor" ? <VendorMark vendor={l.key.lab} size={14} style={{ color: shareColor(l.key, by) }} /> : <Swatch color={shareColor(l.key, by)} />}
              <span className="min-w-0 flex-1 truncate text-bone">{l.key.label}</span>
              <span className="font-mono text-halo">{sharePct(l.share)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** The chart's key: models grouped under their vendor, and what the three change marks mean. */
function ChartKey({ series, by, kinds = true }: { series: ShareSeries; by: ShareBy; kinds?: boolean }) {
  const groups = LAB_ORDER.map((lab) => ({ lab, keys: series.keys.filter((k) => k.lab === lab) })).filter((g) => g.keys.length > 0);
  return (
    <div data-chart-key className="mb-1 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[12px] text-ash">
      {by === "vendor"
        ? series.keys.map((k) => <span key={k.key} className="flex items-center gap-1.5 whitespace-nowrap"><VendorMark vendor={k.lab} size={14} style={{ color: shareColor(k, by) }} />{k.label}</span>)
        : groups.map((g) => (
          <span key={g.lab} className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="flex items-center gap-1 font-mono text-[10.5px] uppercase tracking-[0.12em] text-pewter"><VendorMark vendor={g.lab} size={14} className="text-ash" />{LAB_LABEL[g.lab]}</span>
            {g.keys.map((k) => <span key={k.key} className="flex items-center gap-1.5 whitespace-nowrap"><Swatch color={shareColor(k, by)} />{k.label}</span>)}
          </span>
        ))}
      {kinds && (
        <span className="ml-auto flex flex-wrap items-center gap-3 font-mono text-[11px] text-pewter">
          {(["card", "registry", "judge", "mode"] as const).map((k) => <span key={k}>{KIND_GLYPH[k] + " " + KIND_SHORT[k]}</span>)}
        </span>
      )}
    </div>
  );
}

// ── The change list ──

function ChangeRow({ m, pending, link }: { m: RouteMarker; pending?: boolean; link?: boolean }) {
  return (
    <li data-marker-row data-pending={pending ? "" : undefined} title={pending ? "Its day is not recorded yet, so it is not on the chart." : undefined} className={"flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 sm:flex-nowrap sm:whitespace-nowrap" + (pending ? " opacity-70" : "")}>
      <span className="w-[52px] shrink-0 font-mono text-pewter">{dayLabel(m.day)}</span>
      <span className="w-[62px] shrink-0 rounded border border-[color:var(--line-1)] px-1.5 text-center font-mono text-[10.5px] uppercase tracking-[0.08em] text-ash">{KIND_SHORT[m.kind]}</span>
      {link
        ? <a data-marker-label data-literal data-card-link={cardAnchor(m.ts)} href={"#" + cardAnchor(m.ts)} className="order-last basis-full text-bone underline decoration-[color:var(--line-2)] underline-offset-2 hover:text-halo sm:order-none sm:min-w-0 sm:flex-1 sm:basis-0 sm:truncate" title={m.label + " · see what it changed"}>{m.label}</a>
        : <span data-marker-label data-literal className="order-last basis-full text-bone sm:order-none sm:min-w-0 sm:flex-1 sm:basis-0 sm:truncate" title={m.label}>{m.label}</span>}
      <span className="ml-auto shrink-0 whitespace-nowrap font-mono text-[11px] text-pewter sm:ml-0">{m.commits === 1 ? "1 commit" : m.commits + " commits"}</span>
    </li>
  );
}

/** The changes drawn on a chart, newest first: the newest MARKER_LIST_SHOWN, then a control for the rest. A collapsed list starts closed. */
export function ChangeList({ slots, pending = [], collapsed = false, cardLinks }: { slots: MarkerSlot[]; pending?: RouteMarker[]; collapsed?: boolean; cardLinks?: Set<string> }) {
  const waiting = new Set(pending);
  const rows = [...slots.flatMap((s) => s.markers), ...pending].reverse();
  if (rows.length === 0) return <p data-marker-list="empty" className="mt-4 text-[12.5px] text-pewter">No routing change landed in these days.</p>;
  const list = (items: RouteMarker[]) => <ol className="mt-2 grid min-w-0 gap-1.5 text-[12.5px]">{items.map((m, i) => <ChangeRow key={m.ts + i} m={m} pending={waiting.has(m)} link={m.kind === "card" && !!cardLinks?.has(cardAnchor(m.ts))} />)}</ol>;
  const summary = <summary className="mt-2 cursor-pointer select-none text-[12.5px] text-pewter hover:text-ash">{"Show all " + rows.length + (rows.length === 1 ? " change" : " changes")}</summary>;
  if (collapsed) return <details data-marker-list="collapsed" className="mt-3 min-w-0">{summary}{list(rows)}</details>;
  const rest = rows.slice(MARKER_LIST_SHOWN);
  return (
    <div data-marker-list="open" className="mt-4 min-w-0">
      <h4 className="font-mono text-[11.5px] uppercase tracking-[0.14em] text-pewter">{"Routing changes in these days · " + rows.length}</h4>
      {pending.length > 0 && <p data-pending-note className="mt-1 text-[12px] text-pewter">{(pending.length === 1 ? "The dimmed change is" : "The " + pending.length + " dimmed changes are") + " newer than the last recorded day, so " + (pending.length === 1 ? "it joins" : "they join") + " the chart above after the next nightly roll."}</p>}
      {list(rows.slice(0, MARKER_LIST_SHOWN))}
      {rest.length > 0 && <details data-marker-more className="min-w-0">{summary}{list(rest)}</details>}
    </div>
  );
}

// ── The section ──

const chartVars = { ["--share-h" as string]: "clamp(220px, 46vw, " + CHART_HEIGHT + "px)" };

export function ShareSection({ p, initialBy = "model", initialWork = "all" }: { p: RouterPayload; initialBy?: ShareBy; initialWork?: ShareWork }) {
  const [by, setBy] = useState<ShareBy>(initialBy);
  const [work, setWork] = useState<ShareWork>(initialWork);
  const span = p.now;
  const unit = p.share.unit;
  const series = useMemo(() => shareSeries(p.share.rows, by, work, p.share.thinBelow), [p.share, by, work]);
  const cardLinks = useMemo(() => new Set((p.card?.versions ?? []).map((v) => cardAnchor(v.ts))), [p.card]);
  const recent = useMemo(() => ({ vendor: shareSeries(asBuckets(p.recent), "vendor", work), model: shareSeries(asBuckets(p.recent), "model", work) }), [p.recent, work]);
  const slots = useMemo(() => markerSlots(p.share.markers, p.share.axis, (m) => (m as RouteMarker & { slot: string }).slot), [p.share]);
  const listSlots = useMemo(() => markerSlots(p.markers, p.axis, (m) => m.day), [p.markers, p.axis]);
  const word = UNIT_WORD[unit];
  const hasWork = series.points.some((x) => x.total > 0);
  return (
    <section data-share-section className="flex min-w-0 flex-col gap-5" style={chartVars}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="min-w-0 inline-flex items-center gap-2.5 text-[22px] font-bold leading-[26px] text-halo">Where the work goes<SectionMark /></h2>
        <Segmented label="Count" value={work} onChange={setWork} options={[{ id: "all", label: "All work" }, { id: "handed", label: "Handed off" }]} />
      </div>
      <div className="grid min-w-0 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <NowCard by="vendor" now={shareNow(p.recent, span, "vendor", work)} series={recent.vendor} unit={work} models={shareNow(p.recent, span, "model", work)} />
        <NowCard by="model" now={shareNow(p.recent, span, "model", work)} series={recent.model} unit={work} />
      </div>
      <Panel variant="crystal" className="min-w-0">
        <PanelHeader
          title="Share over time"
          ask="Share over time"
          meta={p.share.axis.length ? (unit === "hour" ? "By hour, " : unit === "week" ? "By week, " : "By day, ") + slotName(p.share.axis[0], unit, unit === "week") + " to " + slotName(p.share.axis[p.share.axis.length - 1], unit, unit === "week") : undefined}
          actions={<><SectionMark /><Segmented label="Split by" value={by} onChange={setBy} options={[{ id: "model", label: "Models" }, { id: "vendor", label: "Vendors" }]} /></>}
        />
        {!hasWork ? (
          <p data-share-empty className="py-8 text-center text-[13.5px] text-pewter">{work === "handed" ? "No work was handed to another model in this window." : "No turn is recorded in this window."}</p>
        ) : (
          <>
            <ChartKey series={series} by={by} />
            <StackedShareChart id="share" axis={p.share.axis} series={series} slots={slots} by={by} slotLabel={(s) => slotName(s, unit)} axisLabel={(s) => slotName(s, unit, true)} sizeWord="turns" sizePer={word} thinWord="turns" gapWord={unit === "hour" ? "No turns" : "Not recorded"} cardLinks={cardLinks} />
            <p data-share-note className="mt-3 text-[12px] leading-[17px] text-pewter">
              {work === "all"
                ? "Each band is a share of that " + word + "'s model turns: one model working in one turn counts once, so a turn two models worked in counts once for each."
                : "Each band is a share of the turns a model worked in without carrying them as the main model."}
              {" The bands fill the full height. A dotted line marks the " + word + " a routing change landed in; it shows when, and says nothing about why a share moved. " + (word === "hour" ? "An " : "A ") + word + " with under " + p.share.thinBelow + " turns is left blank" + (p.share.axis.length <= THIN_LABEL_SLOTS ? " and shows its count." : "; hover it for its count.") + (cardLinks.size ? " Click a ◆ to see what that routing card change said." : "")}
            </p>
          </>
        )}
        <ChangeList slots={listSlots} pending={p.pending} cardLinks={cardLinks} />
      </Panel>
    </section>
  );
}

// ── The long history: Claude families by week ──

export const LONG_THIN_MESSAGES = 500;
const FAMILY_STACK = ["Opus", "Fable", "Sonnet", "Haiku", "Other"] as const;

export function LongHistory({ share }: { share: RouterPayload["claudeShare"] }) {
  const weekLabel = (w: string) => "Week of " + dayLabel(w);
  const series = useMemo((): ShareSeries => {
    const used = FAMILY_STACK.filter((f) => share.weeks.some((w) => w.families[f] > 0));
    return {
      keys: used.map((f) => ({ key: f === "Other" ? "Other:anthropic" : f, label: f, lab: "anthropic" as Lab })),
      points: share.weeks.map((w) => ({
        slot: w.week, total: w.messages, size: w.messages, thin: w.messages < LONG_THIN_MESSAGES,
        counts: Object.fromEntries(used.map((f) => [f === "Other" ? "Other:anthropic" : f, w.families[f]])),
      })),
    };
  }, [share.weeks]);
  const slots = useMemo(() => markerSlots(share.markers, share.axis, (m) => weekOf(m.day)), [share.markers, share.axis]);
  return (
    <div data-lane="claude-share" className="min-w-0" style={chartVars}>
      <Panel variant="crystal" className="min-w-0">
        <PanelHeader title="The long view" meta={<span data-scale>{share.label + ", share of messages a week"}</span>} actions={<SectionMark />} />
        {share.weeks.length === 0 ? (
          <p className="text-[13.5px] text-pewter">The daily usage store has no rows yet.</p>
        ) : (
          <>
            <p className="mb-2 text-[12.5px] text-pewter">{"A different count from the chart above: messages a week, " + share.label.toLowerCase() + ", since the week of " + dayLabel(share.axis[0]) + ". Other vendors are not in this store. A week with under " + LONG_THIN_MESSAGES + " messages is left blank" + (share.axis.length <= THIN_LABEL_SLOTS ? " and shows its count." : "; hover it for its count.")}</p>
            <ChartKey series={series} by="model" />
            <StackedShareChart id="long" axis={share.axis} series={series} slots={slots} by="model" slotLabel={weekLabel} axisLabel={dayLabel} sizeWord="messages" thinWord="msgs" />
            <ChangeList slots={slots} collapsed />
          </>
        )}
      </Panel>
    </div>
  );
}

