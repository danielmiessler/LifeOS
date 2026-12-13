"use client";

// Telos's drawn instruments (Pulse ISA ISC-819, ISC-821): the life instrument (each dimension's now against its
// ideal as a ring, the gap shaded), the dimension ledger (real bars with the gap hatched), the problem wheel, the goal
// orbit, and the radial gauges the metrics and the day's snapshot read on. Every colour is a theme variable.
import type { CSSProperties, ReactNode } from "react";
import { SERIES } from "@/lib/halo-series";
import { fmtCur, measuredDims, type Dimension, type Goal, type Mission, type Problem } from "./data";
import { ACCENT, GOAL_STATE_TONE, SEVERITY_TONE, goalState, tint, useNarrow } from "./glow";
import { useTelosIds, useTelosSample } from "./sample-context";

// ── Geometry: 0° is twelve o'clock, angles run clockwise ─────────────────────────────────────────────────────────
const rad = (deg: number) => ((deg - 90) * Math.PI) / 180;
export const pt = (cx: number, cy: number, r: number, deg: number) => ({ x: cx + r * Math.cos(rad(deg)), y: cy + r * Math.sin(rad(deg)) });
export function arcD(cx: number, cy: number, r: number, a0: number, a1: number): string {
  if (a1 - a0 >= 359.99) a1 = a0 + 359.99;
  const p0 = pt(cx, cy, r, a0), p1 = pt(cx, cy, r, a1);
  return `M ${p0.x.toFixed(2)} ${p0.y.toFixed(2)} A ${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`;
}

/** Each dimension's colour: a series colour by its place, so the rings and bars tell them apart in every theme. */
const DIM_SERIES = [SERIES[2], SERIES[1], SERIES[6], SERIES[3], SERIES[4], SERIES[5], SERIES[7], SERIES[0]];
export const dimTone = (i: number) => DIM_SERIES[i % DIM_SERIES.length]!;

/** How much of the ideal the measured dimensions reach on average, as the old dial and bars computed it. */
export function idealShare(dimensions: readonly Dimension[]) {
  const measured = measuredDims(dimensions);
  const avg = measured.length ? measured.reduce((a, d) => a + d.cur, 0) / measured.length : null;
  const idealAvg = (measured.length ? measured : dimensions).reduce((a, d) => a + d.ideal, 0) / (measured.length || dimensions.length || 1);
  const pct = avg === null || idealAvg <= 0 ? null : Math.round((avg / idealAvg) * 100);
  return { measured: measured.length, avg, idealAvg, pct, gap: avg === null ? null : idealAvg - avg };
}

function velo(v: number): string {
  if (Math.abs(v) < 0.05) return "steady";
  return `${v > 0 ? "+" : ""}${v.toFixed(1).replace(/\.0$/, "")}`;
}

// ── The life instrument ─────────────────────────────────────────────────────────────────────────────────────────
const SWEEP0 = -135, SWEEP1 = 135;
const at = (v: number) => SWEEP0 + ((SWEEP1 - SWEEP0) * Math.max(0, Math.min(100, v))) / 100;

/** Each dimension as a ring on a 270° sweep: the lit arc is where it stands, the hatched arc is the gap to its ideal,
 *  the bright cross-tick is the ideal. An unmeasured dimension draws a dashed track and a dash, never a 0. */
export function LifeInstrument({ dimensions, onDimClick }: { dimensions: readonly Dimension[]; onDimClick?: (id: string) => void }) {
  // On a phone the ring draws at about half size, so its type is set larger in the viewBox (12 px or more on the
  // screen) and the in-ring labels give way to the ledger just below, which names every dimension.
  const narrow = useNarrow();
  const k = narrow ? 1.85 : 1;
  const n = dimensions.length;
  if (n === 0) return null;
  const S = 560, C = S / 2;
  const share = idealShare(dimensions);
  const step = Math.min(36, 150 / n);
  const sw = Math.max(10, step - 14);
  const r0 = 212;
  // The sweep leaves the bottom quarter open, so the box stops just under the 0 and 100 labels.
  const H = 496;
  return (
    <>
    <svg data-life-instrument viewBox={`0 0 ${S} ${H}`} role="img" aria-label={`Current against ideal across ${n} life dimensions: ${share.pct === null ? "nothing measured yet" : `${share.pct}% of the ideal state on average`}`} style={{ width: "100%", maxWidth: 560, height: "auto", display: "block", overflow: "visible" }}>
      <defs>
        <radialGradient id="tg-core" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={tint("var(--hand)", 16)} />
          <stop offset="70%" stopColor={tint("var(--midnight)", 0)} />
        </radialGradient>
      </defs>
      <circle cx={C} cy={C} r={r0 - n * step + 4} fill="url(#tg-core)" />
      {/* The 0–100 scale: one tick per point, a long tick every 25, numbered. */}
      {Array.from({ length: 101 }, (_, v) => {
        const major = v % 25 === 0, mid = v % 5 === 0;
        const a = pt(C, C, 246, at(v)), b = pt(C, C, major ? 232 : mid ? 237 : 240, at(v));
        return <line key={v} x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke="var(--halo)" strokeOpacity={major ? 0.75 : mid ? 0.4 : 0.16} strokeWidth={major ? 1.6 : 1} />;
      })}
      {[0, 25, 50, 75, 100].map((v) => {
        const p = pt(C, C, 262, at(v));
        return <text key={v} className="tg-ring-scale" x={p.x} y={p.y + 4} textAnchor="middle" fontSize={12 * k} fill="var(--pewter)" fontFamily="var(--mono)">{v}</text>;
      })}
      {dimensions.map((d, i) => {
        const r = r0 - i * step;
        const tone = dimTone(i);
        const cur = d.cur === null ? null : Math.max(0, Math.min(100, d.cur));
        const ideal = Math.max(0, Math.min(100, d.ideal));
        const start = pt(C, C, r, SWEEP0);
        const end = cur === null ? null : pt(C, C, r, at(cur));
        const i0 = pt(C, C, r - sw / 2 - 3, at(ideal)), i1 = pt(C, C, r + sw / 2 + 3, at(ideal));
        const title = `${d.label}: ${cur === null ? "not measured" : `${Math.round(cur)} of ${Math.round(ideal)}`}`;
        return (
          <g key={d.id} data-dim-ring={d.id} role={onDimClick ? "button" : undefined} tabIndex={onDimClick ? 0 : undefined} style={{ cursor: onDimClick ? "pointer" : "default" }}
            onClick={onDimClick ? () => onDimClick(d.id) : undefined}
            onKeyDown={onDimClick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onDimClick(d.id); } } : undefined}>
            <title>{title}</title>
            <path d={arcD(C, C, r, SWEEP0, SWEEP1)} fill="none" stroke="var(--lead)" strokeOpacity={cur === null ? 0.9 : 0.55} strokeWidth={cur === null ? sw - 8 : sw} strokeLinecap={cur === null ? "butt" : "round"} strokeDasharray={cur === null ? "2 7" : undefined} />
            {cur !== null && ideal > cur && (
              <>
                <path d={arcD(C, C, r, at(cur), at(ideal))} fill="none" stroke={tint(tone, 20)} strokeWidth={sw} />
                <path d={arcD(C, C, r, at(cur), at(ideal))} fill="none" stroke={tint(tone, 55)} strokeWidth={sw - 4} strokeDasharray="1.5 5" />
              </>
            )}
            {cur !== null && cur > 0 && (
              <>
                <path d={arcD(C, C, r, SWEEP0, at(cur))} fill="none" stroke={tint(tone, 35)} strokeWidth={sw + 8} strokeLinecap="round" />
                <path d={arcD(C, C, r, SWEEP0, at(cur))} fill="none" stroke={tone} strokeWidth={sw} strokeLinecap="round" />
              </>
            )}
            {end && <circle cx={end.x} cy={end.y} r={sw / 2 + 2} fill="var(--midnight)" stroke={tone} strokeWidth={2.5} />}
            <line x1={i0.x} y1={i0.y} x2={i1.x} y2={i1.y} stroke="var(--halo)" strokeWidth={2.5} strokeLinecap="round" />
            {!narrow && <text className="tg-ring-label" x={start.x + sw / 2 + 8} y={start.y + 5} textAnchor="start" fontSize={13} fontWeight={600} fill={cur === null ? "var(--pewter)" : tone}>
              {d.label}
              <tspan fill="var(--halo)" fontFamily="var(--mono)" fontWeight={500} dx={6}>{fmtCur(d.cur)}</tspan>
            </text>}
          </g>
        );
      })}
      <text x={C} y={C + 6} textAnchor="middle" fontSize={64} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">
        {share.pct === null ? "—" : share.pct}
        {share.pct !== null && <tspan fontSize={24} fill="var(--ash)">%</tspan>}
      </text>
      <text className="tg-ring-caption" x={C} y={C + 32 + (k - 1) * 8} textAnchor="middle" fontSize={14 * k} fill="var(--bone)">of your ideal state</text>
      {!narrow && <text className="tg-ring-sub" x={C} y={C + 52} textAnchor="middle" fontSize={12} fill="var(--pewter)" fontFamily="var(--mono)">{`${share.measured} of ${n} measured`}</text>}
    </svg>
    {/* On a phone the ring's open bottom is too small for this line beside the ideal ticks, so it sits under the ring. */}
    {narrow && <div className="tg-ring-sub" style={{ textAlign: "center", marginTop: 2, fontSize: 12.5, color: "var(--pewter)", fontFamily: "var(--mono)" }}>{`${share.measured} of ${n} measured`}</div>}
    </>
  );
}

// ── The dimension ledger: real bars, the gap hatched ────────────────────────────────────────────────────────────
export function DimensionLedger({ dimensions, onDimClick }: { dimensions: readonly Dimension[]; onDimClick?: (id: string) => void }) {
  if (dimensions.length === 0) {
    return (
      <div className="dim-bars-empty">
        No life-area dimensions populated yet. Run <code>/interview ideal-state</code> or drop files into <code>LIFEOS/USER/TELOS/IDEAL_STATE/</code>.
      </div>
    );
  }
  const share = idealShare(dimensions);
  return (
    <div data-dim-ledger style={{ minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
        <span style={{ fontSize: 16, fontWeight: 700, color: "var(--halo)" }}>Life Dimensions</span>
        <span className="mono" style={{ fontSize: 13, color: "var(--ash)", whiteSpace: "nowrap" }}>
          {`${fmtCur(share.avg)} of ${Math.round(share.idealAvg)} · `}
          <span style={{ color: "var(--warn)" }}>{share.gap === null ? "not measured" : share.gap > 0 ? `${Math.round(share.gap)} to go` : "at ideal"}</span>
        </span>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {dimensions.map((d, i) => {
          const tone = dimTone(i);
          const cur = d.cur === null ? 0 : Math.max(0, Math.min(100, d.cur));
          const ideal = Math.max(0, Math.min(100, d.ideal));
          return (
            <div key={d.id} data-dim-row={d.id}
              role={onDimClick ? "button" : undefined} tabIndex={onDimClick ? 0 : undefined}
              onClick={onDimClick ? () => onDimClick(d.id) : undefined}
              onKeyDown={onDimClick ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onDimClick(d.id); } } : undefined}
              className="tg-dim-row" style={{ cursor: onDimClick ? "pointer" : "default" }}>
              <span style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 14, fontWeight: 600, color: "var(--bone)", minWidth: 0 }}>
                <span aria-hidden style={{ width: 9, height: 9, borderRadius: 3, background: d.cur === null ? "transparent" : tone, border: d.cur === null ? `1px dashed ${tone}` : undefined, flexShrink: 0 }} />
                <span style={{ overflowWrap: "break-word" }}>{d.label}</span>
              </span>
              <span className="tg-dim-bar" role="img" aria-label={d.cur === null ? `${d.label}: not measured` : `${d.label}: ${Math.round(cur)} of ${Math.round(ideal)}, ${d.velo === null ? "no trend yet" : `velocity ${d.velo}`}`}
                style={{ position: "relative", height: 14, borderRadius: 999, background: "var(--lead)", overflow: "hidden", minWidth: 0 }}>
                {d.cur !== null && ideal > cur && (
                  <span style={{ position: "absolute", top: 0, bottom: 0, left: `${cur}%`, width: `${ideal - cur}%`, background: `repeating-linear-gradient(135deg, ${tint(tone, 34)} 0 3px, ${tint(tone, 8)} 3px 7px)` }} />
                )}
                {d.cur !== null && cur > 0 && (
                  <span style={{ position: "absolute", top: 0, bottom: 0, left: 0, width: `${Math.max(cur, 1.5)}%`, borderRadius: 999, background: `linear-gradient(90deg, ${tint(tone, 55)}, ${tone})`, boxShadow: `0 0 10px ${tint(tone, 55)}` }} />
                )}
                <span style={{ position: "absolute", top: -1, bottom: -1, left: `calc(${ideal}% - 2px)`, width: 2, background: "var(--halo)" }} />
              </span>
              <span className="mono" style={{ display: "flex", alignItems: "baseline", gap: 8, fontSize: 13, whiteSpace: "nowrap" }}>
                <span style={{ color: d.cur === null ? "var(--pewter)" : "var(--halo)", fontWeight: 600 }} title={d.cur === null ? "not measured" : undefined}>{`${fmtCur(d.cur)}/${Math.round(ideal)}`}</span>
                {d.velo !== null && (
                  <span style={{ fontSize: 12, color: d.velo > 0.15 ? SERIES[2] : d.velo < -0.15 ? "var(--flare)" : "var(--pewter)" }} title={`velocity ${d.velo}`}>{`${d.velo > 0.15 ? "↗" : d.velo < -0.15 ? "↘" : "·"} ${velo(d.velo)}`}</span>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Radial gauges ───────────────────────────────────────────────────────────────────────────────────────────────
/** A 270° gauge with a tick scale: the value lit, the rest the bare track. */
export function Gauge({ value, max, accent, size = 120, center, sub, name, title }: { value: number; max: number; accent: string; size?: number; center?: ReactNode; sub?: string; name?: string; title?: string }) {
  const C = size / 2, r = size / 2 - 12, sw = Math.max(6, size / 14);
  const frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const a1 = SWEEP0 + 270 * frac;
  const label = title ?? (max > 0 ? `${value} of ${max}` : String(value));
  return (
    <svg data-gauge={name ?? ""} data-gauge-value={value} data-gauge-max={max} width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} style={{ flexShrink: 0, overflow: "visible" }}>
      <title>{label}</title>
      {Array.from({ length: 28 }, (_, i) => {
        const a = SWEEP0 + (270 * i) / 27;
        const p = pt(C, C, r + sw / 2 + 3, a), q = pt(C, C, r + sw / 2 + (i % 9 === 0 ? 9 : 6), a);
        return <line key={i} x1={p.x} y1={p.y} x2={q.x} y2={q.y} stroke={a <= a1 && frac > 0 ? accent : "var(--halo)"} strokeOpacity={a <= a1 && frac > 0 ? 0.9 : 0.2} strokeWidth={1} />;
      })}
      <path d={arcD(C, C, r, SWEEP0, SWEEP1)} fill="none" stroke="var(--lead)" strokeWidth={sw} strokeLinecap="round" />
      {frac > 0 && <path d={arcD(C, C, r, SWEEP0, a1)} fill="none" stroke={tint(accent, 30)} strokeWidth={sw + 6} strokeLinecap="round" />}
      {frac > 0 && <path d={arcD(C, C, r, SWEEP0, a1)} fill="none" stroke={accent} strokeWidth={sw} strokeLinecap="round" />}
      <text x={C} y={C + size / 14} textAnchor="middle" fontSize={size / 4.2} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">{center ?? (max > 0 ? Math.round(frac * 100) : "–")}</text>
      {sub && <text x={C} y={C + size / 14 + size / 7} textAnchor="middle" fontSize={Math.max(10, size / 11)} fill="var(--pewter)" fontFamily="var(--mono)">{sub}</text>}
    </svg>
  );
}

/** Draw one tick per unit up to the cap. */
export function TickRing({ n, accent, size = 120, cap = 120, sub }: { n: number; accent: string; size?: number; cap?: number; sub?: string }) {
  const C = size / 2, r = size / 2 - 8;
  const shown = Math.min(cap, Math.max(0, Math.round(n)));
  const slots = Math.max(shown, 60);
  return (
    <svg data-tick-ring={shown} width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${n}`} style={{ flexShrink: 0 }}>
      <title>{`${n}`}</title>
      {Array.from({ length: slots }, (_, i) => {
        const a = (360 * i) / slots;
        const on = i < shown;
        const p = pt(C, C, r, a), q = pt(C, C, r - (on ? 12 : 6), a);
        return <line key={i} x1={p.x} y1={p.y} x2={q.x} y2={q.y} stroke={on ? accent : "var(--lead)"} strokeOpacity={on ? 0.45 + 0.55 * ((i % 10) / 9) : 1} strokeWidth={1.6} strokeLinecap="round" />;
      })}
      <text x={C} y={C + size / 14} textAnchor="middle" fontSize={size / 4.2} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">{Math.round(n)}</text>
      {sub && <text x={C} y={C + size / 14 + size / 7} textAnchor="middle" fontSize={Math.max(10, size / 11)} fill="var(--pewter)" fontFamily="var(--mono)">{sub}</text>}
    </svg>
  );
}

/** Two counts as two concentric arcs on one dial (a pair like queued and inbox). */
export function PairDial({ a, b, la, lb, ca, cb, size = 120 }: { a: number; b: number; la: string; lb: string; ca: string; cb: string; size?: number }) {
  const C = size / 2, max = Math.max(1, a, b), sw = 9;
  const ring = (r: number, v: number, c: string) => (
    <>
      <path d={arcD(C, C, r, SWEEP0, SWEEP1)} fill="none" stroke="var(--lead)" strokeWidth={sw} strokeLinecap="round" />
      {v > 0 && <path d={arcD(C, C, r, SWEEP0, SWEEP0 + (270 * v) / max)} fill="none" stroke={c} strokeWidth={sw} strokeLinecap="round" />}
    </>
  );
  return (
    <svg data-pair-dial width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${la} ${a}, ${lb} ${b}`} style={{ flexShrink: 0 }}>
      <title>{`${la} ${a} · ${lb} ${b}`}</title>
      {ring(size / 2 - 10, a, ca)}
      {ring(size / 2 - 24, b, cb)}
      <text x={C} y={C + 6} textAnchor="middle" fontSize={size / 5} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">{a}</text>
    </svg>
  );
}

/** A level out of ten as a half dial of ten segments (mood, energy). */
export function SegmentArc({ v, of, accent, label, value, size = 92 }: { v: number; of: number; accent: string; label: string; value: string; size?: number }) {
  const C = size / 2, r = size / 2 - 8, segs = 10, lit = Math.round((v / Math.max(1, of)) * segs);
  return (
    <svg data-segment-arc={label} width={size} height={size * 0.68} viewBox={`0 0 ${size} ${size * 0.68}`} role="img" aria-label={`${label} ${v} of ${of}`} style={{ flexShrink: 0, overflow: "visible" }}>
      <title>{`${label} ${v} of ${of}`}</title>
      {Array.from({ length: segs }, (_, i) => {
        const a0 = -90 + (180 * i) / segs + 2, a1 = -90 + (180 * (i + 1)) / segs - 2;
        return <path key={i} d={arcD(C, C, r, a0, a1)} fill="none" stroke={i < lit ? accent : "var(--lead)"} strokeWidth={9} />;
      })}
      <text x={C} y={C - 4} textAnchor="middle" fontSize={18} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">{value}</text>
    </svg>
  );
}

// ── The problem wheel ───────────────────────────────────────────────────────────────────────────────────────────
/** Every problem as a sector of one wheel: the sector's colour is its severity, the inner band lights when a mission
 *  addresses it, the outer band when it names what it affects. */
export function ProblemWheel({ problems, missions, onPick }: { problems: readonly Problem[]; missions: readonly Mission[]; onPick?: (id: string) => void }) {
  const ids = useTelosIds();
  const n = problems.length;
  if (n === 0) return null;
  const S = 300, C = S / 2, gap = n > 1 ? 3 : 0, w = 360 / n;
  const addressed = new Set(missions.flatMap((m) => m.addresses ?? []));
  const linked = problems.filter((p) => p.affects.length > 0).length;
  return (
    <svg data-problem-wheel viewBox={`0 0 ${S} ${S}`} role="img" aria-label={`${n} problems, ${addressed.size} addressed by a mission, ${linked} linked to what they affect`} style={{ width: "100%", maxWidth: 300, height: "auto", display: "block", overflow: "visible" }}>
      {problems.map((p, i) => {
        const a0 = i * w + gap / 2, a1 = (i + 1) * w - gap / 2, mid = (a0 + a1) / 2;
        const tone = SEVERITY_TONE[p.severity] ?? "var(--pewter)";
        const lab = pt(C, C, 140, mid);
        return (
          <g key={p.id} data-wheel-problem={p.id} style={{ cursor: onPick ? "pointer" : "default" }} onClick={onPick ? () => onPick(p.id) : undefined}>
            <title>{`${ids.long(p.id)} ${p.title} · severity ${p.severity}${addressed.has(p.id) ? " · addressed" : ""}`}</title>
            <path d={arcD(C, C, 104, a0, a1)} fill="none" stroke={tint(tone, 75)} strokeWidth={30} />
            <path d={arcD(C, C, 78, a0, a1)} fill="none" stroke={addressed.has(p.id) ? ACCENT.mission : "var(--lead)"} strokeWidth={10} strokeDasharray={addressed.has(p.id) ? undefined : "2 3"} />
            <path d={arcD(C, C, 126, a0, a1)} fill="none" stroke={p.affects.length ? ACCENT.problems : "var(--lead)"} strokeWidth={5} strokeDasharray={p.affects.length ? undefined : "2 3"} />
            <text x={lab.x} y={lab.y + 4} textAnchor="middle" fontSize={11.5} fontWeight={700} fill="var(--bone)" fontFamily="var(--mono)">{ids.short(p.id)}</text>
          </g>
        );
      })}
      <text x={C} y={C + 2} textAnchor="middle" fontSize={40} fontWeight={300} fill="var(--halo)" fontFamily="var(--mono)">{n}</text>
      <text x={C} y={C + 22} textAnchor="middle" fontSize={11.5} fill="var(--ash)">problems</text>
      <text x={C} y={C + 38} textAnchor="middle" fontSize={10.5} fill="var(--pewter)" fontFamily="var(--mono)">{`${addressed.size} addressed`}</text>
    </svg>
  );
}

// ── The goal orbit ──────────────────────────────────────────────────────────────────────────────────────────────
/** The missions at the centre and every goal on an orbit by its horizon year (nearest inside), coloured by state.
 *  A goal with no year rides the outer dashed orbit. */
export function GoalOrbit({ goals, missions, yearOf, onPick }: { goals: readonly Goal[]; missions: readonly Mission[]; yearOf: (title: string) => number | null; onPick?: (g: Goal) => void }) {
  const ids = useTelosIds();
  // The shipped sample names its missions in words at the centre instead of "M0 · M1" (Pulse ISA F67).
  const sampled = !!useTelosSample();
  if (goals.length === 0) return null;
  const S = 340, C = S / 2;
  const years = Array.from(new Set(goals.map((g) => yearOf(g.title)).filter((y): y is number => y !== null))).sort();
  const orbits = [...years.map((y) => ({ key: String(y), label: `by ${y}`, year: y as number | null })), { key: "open", label: "no year", year: null }];
  const radius = (k: number) => 62 + (k * 96) / Math.max(1, orbits.length - 1);
  const centre = sampled ? (missions.length === 1 ? "1 mission" : `${missions.length} missions`) : missions.map((m) => m.id).join(" · ") || "—";
  return (
    <svg data-goal-orbit viewBox={`0 0 ${S} ${S}`} role="img" aria-label={`${goals.length} goals on ${orbits.length} horizons`} style={{ width: "100%", maxWidth: 340, height: "auto", display: "block", overflow: "visible" }}>
      {orbits.map((o, k) => {
        const r = radius(k);
        const lp = pt(C, C, r, 0);
        return (
          <g key={o.key}>
            <circle cx={C} cy={C} r={r} fill="none" stroke="var(--halo)" strokeOpacity={o.year === null ? 0.18 : 0.26} strokeDasharray={o.year === null ? "3 5" : undefined} />
            <text x={lp.x + 4} y={lp.y - 4} fontSize={10.5} fill="var(--pewter)" fontFamily="var(--mono)">{o.label}</text>
          </g>
        );
      })}
      <circle cx={C} cy={C} r={34} fill={tint(ACCENT.mission, 18)} stroke={ACCENT.mission} strokeWidth={1.5} />
      <text x={C} y={C + 4} textAnchor="middle" fontSize={12} fontWeight={700} fill="var(--halo)" fontFamily={sampled ? undefined : "var(--mono)"}>{centre}</text>
      {orbits.map((o, k) => {
        const on = goals.filter((g) => yearOf(g.title) === o.year);
        const r = radius(k);
        return on.map((g, j) => {
          const a = 30 + (j * 300) / Math.max(1, on.length) + k * 17;
          const p = pt(C, C, r, a);
          const state = goalState(g.title);
          const tone = GOAL_STATE_TONE[state];
          return (
            <g key={g.id} data-orbit-goal={g.id} style={{ cursor: onPick ? "pointer" : "default" }} onClick={onPick ? () => onPick(g) : undefined}>
              <title>{`${ids.long(g.id)} · ${state} · ${g.title}`}</title>
              <line x1={C} y1={C} x2={p.x} y2={p.y} stroke={tone} strokeOpacity={0.12} />
              <circle cx={p.x} cy={p.y} r={state === "dropped" ? 9 : 12} fill={state === "dropped" ? "var(--midnight)" : tint(tone, 30)} stroke={tone} strokeWidth={1.6} strokeDasharray={state === "dropped" ? "2 2" : undefined} />
              <text x={p.x} y={p.y + 3.5} textAnchor="middle" fontSize={9.5} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{ids.short(g.id)}</text>
            </g>
          );
        });
      })}
    </svg>
  );
}

/** A compact legend row: swatches with their words. */
export function Legend({ items, style }: { items: Array<{ color: string; label: string; dashed?: boolean }>; style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", fontSize: 11.5, color: "var(--ash)", ...style }}>
      {items.map((it) => (
        <span key={it.label} style={{ display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap" }}>
          <span aria-hidden style={{ width: 10, height: 6, borderRadius: 2, background: it.dashed ? "transparent" : it.color, border: it.dashed ? `1px dashed ${it.color}` : undefined }} />
          {it.label}
        </span>
      ))}
    </div>
  );
}
