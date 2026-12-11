"use client";
// The marks every Velocity view draws with (Pulse ISA F44, ISC-903): an accented region per section, capsules, tiles,
// meters, segment bars, rings, a donut, dot pips, small columns and the time rings that lead each view. Every colour is
// a theme variable (HALO-13): the series palette for kinds and sections, hand for now, ok and warn for a rise and a
// fall, flare for a cap that regressed. Presentational only: each mark is handed values and never fetches.
import { Fragment, createContext, useContext } from "react";
import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import SampleChip from "@/components/SampleChip";

/** True while a view draws its shipped sample (Pulse ISA F67): every region then says Sample in its own header. */
export const VelocitySampled = createContext(false);

/** A tint of a theme colour for washes and hairlines; the colour itself stays a theme variable. */
export const tint = (color: string, pct: number) => "color-mix(in srgb, " + color + " " + pct + "%, transparent)";

/** The series used for marks that must be told apart: series 1 (body ink) and 7 (red, read as alarm) are kept out. */
export const MARK_SERIES = [SERIES[1], SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7]] as const;
export const markColor = (i: number) => MARK_SERIES[((i % MARK_SERIES.length) + MARK_SERIES.length) % MARK_SERIES.length]!;

/** Whole numbers with separators, fixed to en-US so a test and the page agree. */
export const w0 = (n: number) => Math.round(n).toLocaleString("en-US");

/** A section of a view: a glass card with its accent along the top, a faint wash of it, and an icon-led heading. */
export function Region({ name, accent, icon: Icon, title, meta, action, children, className, testid }: {
  name: string; accent: string; icon: LucideIcon; title: ReactNode; meta?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; testid?: string;
}) {
  const sampled = useContext(VelocitySampled);
  return (
    <section data-region={name} data-accent={accent} data-testid={testid} className={"min-w-0 " + (className ?? "")}>
      <Panel variant="crystal" className="h-full relative overflow-hidden flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 58%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}>
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
          <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>
            <Icon className="w-4 h-4" strokeWidth={1.8} />
          </span>
          <h2 className="text-[17px] font-bold text-halo leading-[22px] min-w-0">{title}</h2>
          {sampled && <SampleChip />}
          {meta && <span className="font-mono text-[12.5px] text-pewter min-w-0">{meta}</span>}
          {action && <span className="ml-auto">{action}</span>}
        </div>
        {children}
      </Panel>
    </section>
  );
}

/** A capsule in a colour: the words in the colour on a faint wash of it. */
export function Capsule({ color, children, title, name }: { color: string; children: ReactNode; title?: string; name?: string }) {
  return (
    <span data-capsule={name} title={title} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[12.5px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}>
      {children}
    </span>
  );
}

/** A labelled readout on a wash of its colour; the value never breaks inside itself. */
export function Tile({ k, v, sub, color, name, icon: Icon, unit, big = false }: { k: ReactNode; v: ReactNode; sub?: ReactNode; color: string; name?: string; icon?: LucideIcon; unit?: string; big?: boolean }) {
  return (
    <div data-tile={name} className="min-w-0 rounded-md px-3 py-2.5 flex flex-col gap-0.5" style={{ background: "linear-gradient(150deg, " + tint(color, 13) + ", " + tint(color, 4) + ")", boxShadow: "inset 0 0 0 1px " + tint(color, 26) }}>
      <div className="flex items-center gap-1.5 min-w-0">
        {Icon && <Icon className="w-3.5 h-3.5 shrink-0" strokeWidth={1.8} style={{ color }} />}
        <span className="text-[12.5px] font-semibold text-ash leading-snug min-w-0">{k}</span>
      </div>
      <div className="flex items-baseline gap-1 min-w-0">
        <span className={"font-mono font-semibold leading-tight whitespace-nowrap tabular-nums " + (big ? "text-[26px]" : "text-[20px]")} style={{ color }}>{v}</span>
        {unit && <span className="text-[13px] text-ash">{unit}</span>}
      </div>
      {sub && <div className="text-[12.5px] text-pewter leading-snug min-w-0">{sub}</div>}
    </div>
  );
}

/** A value as a bar against a maximum, the bar in a colour on its faint track. */
export function Meter({ value, max, color, height = 8, name }: { value: number; max: number; color: string; height?: number; name?: string }) {
  const w = max > 0 ? Math.max(value > 0 ? 1.5 : 0, Math.min(100, (Math.abs(value) / max) * 100)) : 0;
  return (
    <div data-meter={name} aria-hidden className="w-full rounded-full overflow-hidden" style={{ height, background: tint(color, 14) }}>
      <div className="h-full rounded-full" style={{ width: w + "%", background: color }} />
    </div>
  );
}

/** A whole as one bar of segments, each in its colour and as wide as its share. */
export function SegmentBar({ parts, label, name, height = 10 }: { parts: { key: string; value: number; color: string; label?: string }[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-[2px] w-full shrink-0" style={{ height, background: "var(--lead)" }}>
      {total > 0 && parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={(p.label ?? p.key) + " " + w0(p.value)} style={{ width: Math.max(0.8, (p.value / total) * 100) + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** A 0–100 share as a ring in a colour, the reading inside. */
export function Ring({ value, color, size = 72, label, display }: { value: number; color: string; size?: number; label: string; display: string }) {
  const r = size / 2 - 6, c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(1, value / 100));
  return (
    <svg data-ring={Math.round(value)} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 22)} strokeWidth={6} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 5} textAnchor="middle" fontSize={size >= 80 ? 17 : 14} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{display}</text>
    </svg>
  );
}

const pt = (c: number, r: number, deg: number) => [c + r * Math.sin((deg * Math.PI) / 180), c - r * Math.cos((deg * Math.PI) / 180)] as const;
const arcPath = (c: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = pt(c, r, a0), [x1, y1] = pt(c, r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

/** A whole as a ring of arcs, each in its colour and as long as its share, a number in the middle. */
export function Donut({ parts, size = 128, centre, sub, label, name }: { parts: { key: string; value: number; color: string; label: string }[]; size?: number; centre: string; sub: string; label: string; name: string }) {
  const c = size / 2, r = size / 2 - 11;
  const shown = parts.filter((p) => p.value > 0);
  const total = shown.reduce((s, p) => s + p.value, 0);
  const gap = shown.length > 1 ? 3 : 0;
  let at = 0;
  return (
    <svg data-donut={name} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={c} cy={c} r={r} fill="none" stroke="var(--lead)" strokeWidth={14} />
      {total > 0 && shown.map((p) => {
        const span = (p.value / total) * 360;
        const a0 = at + gap / 2, a1 = Math.max(a0 + 1, at + span - gap / 2);
        at += span;
        if (span >= 359.5) return <circle key={p.key} data-arc={p.key} cx={c} cy={c} r={r} fill="none" stroke={p.color} strokeWidth={14} />;
        return <path key={p.key} data-arc={p.key} d={arcPath(c, r, a0, a1)} fill="none" stroke={p.color} strokeWidth={14}><title>{p.label}</title></path>;
      })}
      <text x={c} y={c + 4} textAnchor="middle" fontSize={size >= 120 ? 24 : 19} fontWeight={300} fill="var(--halo)">{centre}</text>
      <text x={c} y={c + 21} textAnchor="middle" fontSize={12} fontFamily="var(--mono)" fill="var(--pewter)">{sub}</text>
    </svg>
  );
}

/** A count out of a total as dots: the lit ones in the colour, the rest a faint track. */
export function Pips({ total, lit, color, label, name, max = 120 }: { total: number; lit: number; color: string; label: string; name: string; max?: number }) {
  const n = Math.min(total, max);
  return (
    <div data-pips={name} data-lit={lit} role="img" aria-label={label} title={label} className="flex flex-wrap gap-[3px] min-w-0">
      {Array.from({ length: n }, (_, i) => (
        <span key={i} className="w-[9px] h-[9px] rounded-[2px]" style={{ background: i < lit ? color : tint("var(--ash)", 16) }} />
      ))}
    </div>
  );
}

/** Small columns, one per value, the last one on the hand: a trend at a glance. */
export function Columns({ values, color, height = 44, label, name, last = true }: { values: number[]; color: string; height?: number; label: string; name: string; last?: boolean }) {
  const max = Math.max(1e-9, ...values.map((v) => Math.abs(v)));
  return (
    <div data-columns={name} role="img" aria-label={label} title={label} className="flex items-end gap-[3px] w-full" style={{ height }}>
      {values.map((v, i) => (
        <span key={i} className="flex-1 min-w-[3px] rounded-t-[2px]"
          style={{ height: Math.max(v ? 6 : 2, (Math.abs(v) / max) * 100) + "%", background: v < 0 ? "var(--flare)" : last && i === values.length - 1 ? "var(--hand)" : i === values.length - 1 ? color : tint(color, 55) }} />
      ))}
    </div>
  );
}

/** A change against the window before, as a capsule: a rise in the growth green, a fall in warn (neither is a failure). */
export function DeltaCapsule({ now, prev, name }: { now: number; prev: number | null | undefined; name?: string }) {
  if (prev === null || prev === undefined) return null;
  const d = now - prev;
  const r = prev ? Math.round((d / prev) * 100) : null;
  const color = d > 0 ? SERIES[2] : d < 0 ? "var(--warn)" : "var(--ash)";
  const arrow = d > 0 ? "▲" : d < 0 ? "▼" : "■";
  return <Capsule color={color} name={name} title={"previous window " + w0(prev)}>{arrow} {r === null ? (d > 0 ? "+" : "") + w0(d) : (r > 0 ? "+" : "") + r + "%"} vs previous</Capsule>;
}

export interface TimeRingSeries { key: string; label: string; color: string; values: number[] }

/**
 * The view's lead measure: one ring per series, nested, each slot a real unit of time (a week, a day) laid clockwise so
 * the newest ends at twelve under the hand. A band's width is its value against that series' own largest slot; the
 * newest band is drawn full, older ones in a softer wash. The readout sits in HTML in the middle so it wraps.
 */
export function TimeRings({ series, slotTitles, value, unit, caption, sub, nowLabel, startLabel, ariaLabel, name }: {
  series: TimeRingSeries[]; slotTitles?: string[]; value: ReactNode; unit?: ReactNode; caption?: ReactNode; sub?: ReactNode;
  nowLabel?: string; startLabel?: string; ariaLabel: string; name: string;
}) {
  const C = 200, R0 = 158, STEP = series.length > 2 ? 24 : 30;
  const n = Math.max(1, ...series.map((s) => s.values.length));
  const w = 360 / n, gap = Math.min(w * 0.2, 3);
  const inner = R0 - STEP * (series.length - 1) - 16;
  return (
    <figure data-time-rings={name} data-slots={n} className="relative mx-auto w-full max-w-[380px] min-w-0" role="img" aria-label={ariaLabel}>
      <svg viewBox="0 0 400 400" className="block w-full h-auto overflow-visible" aria-hidden>
        <circle cx={C} cy={C} r={inner} fill={tint(series[0]?.color ?? "var(--halo)", 5)} stroke="var(--line-2)" strokeWidth={1} />
        {series.map((s, si) => {
          const r = R0 - si * STEP;
          const max = Math.max(1e-9, ...s.values.map((v) => Math.abs(v)));
          return (
            <g key={s.key} data-ring-series={s.key}>
              <circle cx={C} cy={C} r={r} fill="none" stroke={tint(s.color, 12)} strokeWidth={16} />
              {s.values.map((v, i) => {
                if (!v) return null;
                const a0 = i * w + gap / 2, a1 = Math.max(a0 + 0.6, (i + 1) * w - gap / 2);
                const newest = i === s.values.length - 1;
                return (
                  <path key={i} d={arcPath(C, r, a0, a1)} fill="none" stroke={v < 0 ? "var(--flare)" : s.color} strokeOpacity={newest ? 1 : 0.62}
                    strokeWidth={3 + 13 * (Math.abs(v) / max)} strokeLinecap="butt">
                    <title>{(slotTitles?.[i] ? slotTitles[i] + ": " : "") + w0(v) + " " + s.label.toLowerCase()}</title>
                  </path>
                );
              })}
            </g>
          );
        })}
        {Array.from({ length: n }, (_, i) => {
          const [x0, y0] = pt(C, R0 + 12, i * w), [x1, y1] = pt(C, R0 + (i === 0 ? 20 : 16), i * w);
          return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--ash)" strokeOpacity={i === 0 ? 0.9 : 0.35} strokeWidth={i === 0 ? 2 : 1} />;
        })}
        <line x1={C} y1={C - R0 - 28} x2={C} y2={C - inner + 8} stroke="var(--hand)" strokeWidth={2.6} />
        <circle cx={C} cy={C - inner + 8} r={3.4} fill="var(--hand)" />
        {nowLabel && <text x={C - 12} y={C - R0 - 18} textAnchor="end" fontSize={17} fontWeight={600} fill="var(--hand)">{nowLabel}</text>}
        {startLabel && <text x={C + 12} y={C - R0 - 18} textAnchor="start" fontSize={16} fontFamily="var(--mono)" fill="var(--ash)">{startLabel}</text>}
      </svg>
      <figcaption className="absolute inset-x-[25%] top-[36%] flex flex-col items-center text-center min-w-0">
        <div className="flex items-baseline gap-1.5 font-light text-halo leading-none whitespace-nowrap" style={{ fontSize: "clamp(30px, 8.5vw, 44px)" }}>
          {value}
          {unit && <span className="text-[15px] font-normal text-ash">{unit}</span>}
        </div>
        {caption && <div className="mt-2 text-[13px] font-semibold text-ash leading-snug">{caption}</div>}
        {sub && <div className="mt-1 font-mono text-[12px] text-pewter leading-snug">{sub}</div>}
      </figcaption>
    </figure>
  );
}

/** The ring's key: each nested series with its colour and total. */
export function RingKey({ items }: { items: { key: string; label: string; color: string; value: string }[] }) {
  return (
    <div data-ring-key className="flex flex-wrap justify-center gap-x-4 gap-y-1.5 text-[12.5px]">
      {items.map((i) => (
        <span key={i.key} className="inline-flex items-center gap-1.5 whitespace-nowrap text-ash">
          <span aria-hidden className="w-2.5 h-2.5 rounded-full" style={{ background: i.color }} />{i.label} <span className="font-mono text-bone">{i.value}</span>
        </span>
      ))}
    </div>
  );
}

/** A closed list behind an expand: the summary line, a chevron, and the rows when open. */
export function More({ label, children, name }: { label: string; children: ReactNode; name: string }) {
  return (
    <details data-more={name} className="group min-w-0">
      <summary className="inline-flex items-center gap-1.5 cursor-pointer text-[13px] font-semibold text-ash hover:text-halo list-none [&::-webkit-details-marker]:hidden">
        {/* A right caret while closed, a down caret while open, as the page's other folded lists draw it. */}
        <span aria-hidden className="inline-block w-[1em] text-center group-open:hidden">▸</span>
        <span aria-hidden className="hidden w-[1em] text-center group-open:inline-block">▾</span>
        {label}
      </summary>
      <div className="mt-3 min-w-0">{children}</div>
    </details>
  );
}

/** A plain-words state for a section with nothing to draw: what is missing and why, never how to fix it in code. */
export function Quietly({ title, children, name }: { title: string; children: ReactNode; name: string }) {
  return (
    <div data-quiet={name} className="flex flex-col gap-1 rounded-md px-3.5 py-3 min-w-0" style={{ background: tint("var(--ash)", 6), boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
      <div className="text-[14.5px] font-semibold text-bone">{title}</div>
      <div className="text-[13.5px] text-ash leading-snug">{children}</div>
    </div>
  );
}

/** The view's headline numbers as coloured pips beside the title. */
export function HeaderPips({ pips }: { pips: { k: string; v: string; c: string }[] }) {
  if (pips.length === 0) return null;
  return (
    <div data-header-stats className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-[12.5px] min-w-0">
      {pips.map((p) => (
        <span key={p.k} className="inline-flex items-center gap-1.5 whitespace-nowrap text-ash">
          <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: p.c }} />{p.k} <span className="font-semibold text-halo">{p.v}</span>
        </span>
      ))}
    </div>
  );
}

/** Each view's own accent, used by the view switch and its lead region. */
export const VIEW_ACCENT = { deeds: SERIES[2], commits: SERIES[1], prs: SERIES[4], workshop: SERIES[3] } as const;

/** A name cut at its natural joints: after each _ - . / : and where a lower-case letter meets a capital. Pure. */
export function breakParts(s: string): string[] {
  return s.split(/(?<=[_\-./:])|(?<=[a-z])(?=[A-Z])/).filter((p) => p !== "");
}

/** A repo, project or model name that wraps at its natural joints (a line-break chance at each), never mid-word. */
export function Breakable({ s }: { s: string }) {
  return <>{breakParts(s).map((p, i) => <Fragment key={i}>{i > 0 && <wbr />}{p}</Fragment>)}</>;
}
