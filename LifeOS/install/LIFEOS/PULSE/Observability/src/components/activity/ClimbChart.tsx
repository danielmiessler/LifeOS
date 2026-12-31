"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { AlgorithmState, ClimbPoint } from "@/types/algorithm";
import { LIFECYCLE_META } from "@/lib/lifecycle";
import { fmtClock, fmtDate, fmtDateTime } from "@/lib/time";
import { SERIES } from "@/lib/halo-series";

// ─── ClimbChart — the ascent of a run ───
//
// Two truths, each from its own first moment to the same end (2026-07-22 redesign):
//   HILL PROFILE — total ISCs is the mountain's silhouette; closed ISCs the
//     filled ascent. Adding criteria visibly raises the hill (+n markers);
//     closing them gains altitude. Y is criterion COUNT, not ratio, so the hill
//     growing and the climb are separate, visible motions.
//   ACTIVITY RIBBON — per-minute tool calls colored by derived class
//     (exploring/building/verifying/delegating), from tool-activity.jsonl via
//     the server. A run with zero ISC movement still shows a living pulse.
// Every point comes from a work-events.jsonl transition; nothing here depends
// on declared phases.

interface ClimbChartProps {
  state: AlgorithmState;
  /** compact sparkline (row) vs full chart (expanded) */
  variant: "mini" | "full";
}

interface XY {
  x: number;
  y: number;
  point?: ClimbPoint;
  added?: number;
}

// The ribbon is a stacked chart whose classes must be told apart, so its segments take Halo series
// colours (lib/halo-series.ts); "other" stays pewter. Only the ribbon segments use them.
const RIBBON_COLORS: Record<string, string> = {
  e: SERIES[1], // exploring (sky)
  b: SERIES[3], // building (sand)
  v: SERIES[2], // verifying (jade)
  d: SERIES[4], // delegating (lilac)
  o: "var(--pewter)", // other
};

// Halo: a finished climb is quiet ash, never green; a criterion added is warn ("look at this").
const DONE_TONE = "var(--ash)";
const ADDED_TONE = "var(--warn)";

export default function ClimbChart({ state, variant }: ClimbChartProps) {
  const W = variant === "mini" ? 128 : 720;
  const H = variant === "mini" ? 30 : 150;
  const PAD = variant === "mini" ? 2 : 14;
  const RIBBON_H = 26;

  // The full chart scales its 720-unit viewBox to the container, so a fixed
  // fontSize shrank to ~5 px at 390 and grew at 1440. k converts screen px to
  // viewBox units, keeping every label at a true 12 px (Halo: nothing under 11).
  const boxRef = useRef<HTMLDivElement>(null);
  const [k, setK] = useState(1);
  useEffect(() => {
    if (variant === "mini") return;
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      // maxHeight caps the drawing at 1:1, so it only ever scales down (k ≥ 1).
      if (w > 0) setK(Math.max(1, W / w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant, W]);
  const FS = 12 * k;

  const { donePath, doneArea, totalPath, dots, addMarkers, climbComplete, pct, maxTotal, startedAt, start, end } =
    useMemo(() => {
      const raw: ClimbPoint[] = state.climb?.length
        ? state.climb
        : state.progress?.total
          ? [{ ts: state.phaseStartedAt || Date.now(), done: state.progress.done, total: state.progress.total }]
          : [];

      // After the clock was set back the points are not in time order, so both ends look at all of them.
      const times = raw.map((p) => p.ts);
      const startedAt = Math.min(state.algorithmStartedAt || Date.now(), Date.now(), ...times);
      const end = Math.max(state.active ? Date.now() : state.completedAt ?? startedAt, startedAt, ...times);
      // The climb's axis starts at the first climb point: a run opened weeks before it would
      // squeeze the whole climb against the right edge. With no time between the first
      // point and the end there is no climb to spread, and the run's start stays.
      const first = Math.min(...times);
      const start = first < end ? first : startedAt;
      const span = Math.max(end - start, 1);
      const maxTotal = Math.max(1, ...raw.map((p) => p.total));

      const xOf = (ts: number) => PAD + ((ts - start) / span) * (W - PAD * 2);
      const yOf = (count: number) => H - PAD - (count / maxTotal) * (H - PAD * 2);

      // Done series (the ascent) + total series (the hill silhouette), both as
      // step paths — criteria move in discrete steps, not slopes.
      const donePts: XY[] = [{ x: xOf(start), y: yOf(0) }];
      const totalPts: XY[] = [{ x: xOf(start), y: yOf(raw.length ? 0 : 0) }];
      const addMarkers: { x: number; y: number; n: number }[] = [];
      let prevTotal = 0;
      for (const p of raw) {
        donePts.push({ x: xOf(p.ts), y: yOf(p.done), point: p });
        totalPts.push({ x: xOf(p.ts), y: yOf(p.total) });
        // The total a climb starts with is no growth, and on the axis start its +n would cover the counts.
        if (p.total > prevTotal && p.ts > start) {
          addMarkers.push({ x: xOf(p.ts), y: yOf(p.total), n: p.total - prevTotal });
        }
        prevTotal = p.total;
      }
      const last = raw[raw.length - 1];
      donePts.push({ x: xOf(end), y: yOf(last?.done ?? 0) });
      totalPts.push({ x: xOf(end), y: yOf(last?.total ?? 0) });

      const stepPath = (pts: XY[]) => {
        let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
        for (let i = 1; i < pts.length; i++) d += ` H ${pts[i].x.toFixed(1)} V ${pts[i].y.toFixed(1)}`;
        return d;
      };

      const donePath = stepPath(donePts);
      const doneArea = `${donePath} V ${(H - PAD).toFixed(1)} H ${donePts[0].x.toFixed(1)} Z`;
      const totalPath = stepPath(totalPts);

      const lastDone = last?.done ?? 0;
      const lastTotal = last?.total ?? 0;

      return {
        donePath,
        doneArea,
        totalPath,
        dots: donePts.filter((p) => p.point),
        addMarkers,
        climbComplete: lastTotal > 0 && lastDone >= lastTotal,
        pct: lastTotal > 0 ? Math.round((lastDone / lastTotal) * 100) : 0,
        maxTotal,
        startedAt,
        start,
        end,
      };
    }, [state, W, H, PAD]);

  // Ribbon buckets clipped to the run's time domain: work before the first criterion shows too.
  // The server sends the last half hour only, so the ribbon starts at its first bar.
  const ribbon = useMemo(() => {
    const buckets = (state.activity?.ribbon ?? []).filter((r) => r.t + 60_000 >= startedAt && r.t <= end);
    if (variant === "mini" || buckets.length === 0) return [];
    const from = Math.max(buckets[0].t, startedAt);
    const span = Math.max(end - from, 1);
    const minuteW = Math.max(2, (60_000 / span) * (W - PAD * 2));
    const maxCalls = Math.max(...buckets.map((r) => r.e + r.b + r.v + r.d + r.o), 1);
    return buckets
      .map((r) => ({
        from,
        x: PAD + ((Math.max(r.t, from) - from) / span) * (W - PAD * 2),
        w: Math.min(minuteW, W - PAD),
        segs: (["e", "b", "v", "d", "o"] as const)
          .map((k) => ({ k, n: r[k] as number }))
          .filter((s) => s.n > 0),
        total: r.e + r.b + r.v + r.d + r.o,
        maxCalls,
      }));
  }, [state.activity, variant, startedAt, end, W, PAD]);

  const startDay = fmtDate(state.algorithmStartedAt);

  // Halo: the live ascent is the instrument (halo white); a finished climb is quiet ash.
  const lineColor = climbComplete ? DONE_TONE : state.active ? "var(--halo)" : "var(--pewter)";

  if (variant === "mini") {
    return (
      <svg width={W} height={H} className="shrink-0" aria-label={`Climb ${pct}%`}>
        <path d={doneArea} fill={lineColor} opacity={0.08} />
        <path d={totalPath} fill="none" stroke="var(--pewter)" strokeWidth={1} opacity={0.6} strokeDasharray="2 2" />
        <path d={donePath} fill="none" stroke={lineColor} strokeWidth={1.5} opacity={0.9} />
        {dots.map((p, i) => (
          <circle
            key={i}
            cx={p.x}
            cy={p.y}
            r={1.8}
            fill={p.point && p.point.done === p.point.total ? DONE_TONE : lineColor}
          />
        ))}
      </svg>
    );
  }

  return (
    <div className="w-full" ref={boxRef}>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" style={{ maxHeight: H }} aria-label={`Climb chart ${pct}%`}>
        {/* criterion-count gridlines; counts sit just above each line at the left
            edge (inside the plot, where the ascent has not yet risen), so they
            never collide with the +n markers that gather at the right. */}
        {Array.from({ length: Math.min(maxTotal, 4) }, (_, i) => {
          const count = Math.round(((i + 1) / Math.min(maxTotal, 4)) * maxTotal);
          const y = H - PAD - (count / maxTotal) * (H - PAD * 2);
          return (
            <g key={i}>
              <line x1={PAD} x2={W - PAD} y1={y} y2={y} stroke="color-mix(in srgb, var(--ash) 13%, transparent)" strokeWidth={1} />
              <text x={PAD + 2 * k} y={y - 3 * k} fontSize={FS} fill="var(--pewter)" fontFamily="var(--mono)">
                {count}
              </text>
            </g>
          );
        })}
        {/* hill silhouette — total criteria */}
        <path d={totalPath} fill="none" stroke="var(--pewter)" strokeWidth={1.5} strokeDasharray="3 3" opacity={0.8} />
        {/* the ascent — closed criteria */}
        <path d={doneArea} fill={lineColor} opacity={0.07} />
        <path d={donePath} fill="none" stroke={lineColor} strokeWidth={2} strokeLinejoin="round" />
        {/* +n markers where the hill grew */}
        {addMarkers.map((m, i) => {
          // Near the right edge the marker hangs left of its step instead of being clipped.
          const nearEdge = m.x + 3 * k + 4 * FS * 0.62 > W - PAD;
          return (
            <text
              key={i}
              x={nearEdge ? m.x - 3 * k : m.x + 3 * k}
              y={Math.max(m.y - 4 * k, PAD + FS * 0.8)}
              fontSize={FS}
              textAnchor={nearEdge ? "end" : "start"}
              fill={ADDED_TONE}
              fontFamily="var(--mono)"
            >
              +{m.n}
            </text>
          );
        })}
        {dots.map((p, i) => (
          <circle key={i} cx={p.x} cy={p.y} r={3} fill={p.point && p.point.done === p.point.total ? DONE_TONE : lineColor}>
            <title>
              {p.point ? `${p.point.done}/${p.point.total} at ${fmtClock(p.point.ts)}` : ""}
            </title>
          </circle>
        ))}
        {/* completion marker — resolved from the ascent table, same as the terminal tab */}
        {climbComplete && (
          <text x={W - PAD - 4 * k} y={PAD + FS * 0.8} fontSize={FS} fontWeight={700} textAnchor="end" fill={DONE_TONE} style={{ filter: "grayscale(1)" }}>
            {LIFECYCLE_META.cairn.icon} {LIFECYCLE_META.cairn.label.toLowerCase()}
          </text>
        )}
        {/* the axis leaves out the wait before the first point, so say when the run began */}
        {state.algorithmStartedAt > 0 && state.algorithmStartedAt < start && startDay !== fmtDate(start) && (
          <text x={PAD + 2 * k} y={H - 3 * k} fontSize={FS} fill="var(--pewter)" fontFamily="var(--mono)">
            started {startDay}
          </text>
        )}
      </svg>

      {/* activity ribbon — tool calls per minute, colored by derived class */}
      {ribbon.length > 0 && (
        <svg
          viewBox={`0 0 ${W} ${RIBBON_H}`}
          className="w-full mt-0.5"
          style={{ maxHeight: RIBBON_H }}
          aria-label="Tool activity per minute"
        >
          {ribbon.map((col, i) => {
            const colH = Math.max(2, (Math.min(col.total, col.maxCalls) / col.maxCalls) * (RIBBON_H - 4));
            let yCursor = RIBBON_H - 2;
            return (
              <g key={i}>
                <title>{`${col.total} tool calls`}</title>
                {col.segs.map((s) => {
                  const segH = (s.n / col.total) * colH;
                  yCursor -= segH;
                  return (
                    <rect
                      key={s.k}
                      x={col.x}
                      y={yCursor}
                      width={Math.max(col.w - 1, 1.5)}
                      height={segH}
                      fill={RIBBON_COLORS[s.k]}
                      opacity={0.85}
                      rx={0.5}
                    />
                  );
                })}
              </g>
            );
          })}
          <text x={PAD} y={Math.min(FS, RIBBON_H - 2)} fontSize={Math.min(FS, RIBBON_H - 4)} fontWeight={600} fill="var(--pewter)">
            activity from {fmtDateTime(ribbon[0].from)}
          </text>
        </svg>
      )}
    </div>
  );
}
