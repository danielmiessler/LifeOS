"use client";
// Atlas's drawing marks (Pulse ISA F44, ISC-859): sections with an accent, capsules, segment bars, rings, bar rows and
// pips, in the vocabulary /work and /life draw with. Every colour is a theme variable or a tint of one (HALO-13).
import { createContext, useContext, type ReactNode } from "react";
import { Panel } from "@/components/ui/chrome";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { SectionAsk } from "@/components/Ask";
import { tint } from "@/app/work/workPalette";
import { SERIES } from "@/lib/halo-series";
import ObserverBoundary from "@/components/ObserverBoundary";

export { tint };
/** Good, warning and alarm tones: the series green, then the role tokens. */
export const GOOD = SERIES[2];
export const WARN = "var(--warn)";
export const BAD = "var(--flare)";
export const QUIET = "var(--slate)";

export const fmt = (n: number) => n.toLocaleString("en-US");

/** A section of the page: one glass card with its accent along the top and a faint wash of it. */
const SampledCardsContext = createContext<SampleTag | null>(null);

/**
 * Every titled Region inside draws the sample's small mark in its own header and sits in the calm-sample scope (Pulse ISA
 * F67: a sampled card says so in its header, and sample data never wears alarm styling). The page's one setup action
 * stays where the page puts it. With no sample (the reader's own data) it changes nothing (ISC-1331).
 */
/** The sample the cards around this point are drawn from, or null for the reader's own data. */
export function useSampledCards(): SampleTag | null {
  return useContext(SampledCardsContext);
}

export function SampledCards({ sample, children }: { sample: SampleTag | null; children: ReactNode }) {
  return <SampledCardsContext.Provider value={sample}>{children}</SampledCardsContext.Provider>;
}

export function Region({ name, accent, children, className, title, meta, icon, actions, ask }: {
  name: string; accent: string; children: ReactNode; className?: string; title?: ReactNode; meta?: ReactNode; icon?: ReactNode; actions?: ReactNode;
  /** The section's name for its ask (Pulse ISA F62); a plain-text title is used when omitted, false draws none. */
  ask?: string | false;
}) {
  const sample = useContext(SampledCardsContext);
  const end = sample ? <>{actions}<SampleMark sample={sample} compact /></> : actions;
  return (
    <section data-region={name} className={"min-w-0 " + (className ?? "")} {...sampledScope(sample)}>
      <Panel
        variant="crystal"
        className="h-full relative overflow-hidden flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        {title && (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 min-w-0">
            {icon && <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>{icon}</span>}
            <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{title}</h2>
            {ask !== false && <SectionAsk label={ask ?? title} />}
            {meta && <span className="font-mono text-[12px] text-pewter">{meta}</span>}
            {end && <div className="ml-auto flex flex-wrap items-center gap-2">{end}</div>}
          </div>
        )}
        {/* Observer mode: a section that throws draws its placeholder here and the page goes on (Pulse ISA ISC-1470). */}
        <ObserverBoundary>{children}</ObserverBoundary>
      </Panel>
    </section>
  );
}

/** A word in a colour on a faint wash of it. */
export function Capsule({ color, children, title }: { color: string; children: ReactNode; title?: string }) {
  return (
    <span title={title} className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}>
      {children}
    </span>
  );
}

/** A small square of colour that keys a legend row to its mark. */
export function Swatch({ color, round = false }: { color: string; round?: boolean }) {
  return <span aria-hidden className={"inline-block w-2.5 h-2.5 shrink-0 " + (round ? "rounded-full" : "rounded-[3px]")} style={{ background: color }} />;
}

export interface Part { key: string; label: string; value: number; color: string }

/** A whole as one bar of segments, each in its colour and as wide as its share. */
export function SegmentBar({ parts, label, name, height = 10 }: { parts: Part[]; label: string; name: string; height?: number }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-segment-bar={name} role="img" aria-label={label} title={label} className="flex rounded-full overflow-hidden gap-[2px] w-full" style={{ height, background: "var(--lead)" }}>
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label + " " + fmt(p.value)} style={{ width: (p.value / Math.max(1, total)) * 100 + "%", minWidth: 3, background: p.color }} />
      ))}
    </div>
  );
}

/** Legend for a segment bar: each part a swatch, its words and its count, wrapping on a phone. */
export function Legend({ parts, className }: { parts: Part[]; className?: string }) {
  return (
    <ul className={"flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] min-w-0 " + (className ?? "")}>
      {parts.map((p) => (
        <li key={p.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <Swatch color={p.color} />
          <span className="text-ash">{p.label}</span>
          <span className="font-mono text-bone">{fmt(p.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** A 0–100 share as a ring in a colour, the number (or a word) inside. */
export function Ring({ pct, color, size = 64, label, display }: { pct: number | null; color: string; size?: number; label: string; display?: ReactNode }) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const frac = pct === null ? 0 : Math.max(0, Math.min(1, pct / 100));
  return (
    <svg data-ring={pct === null ? "none" : Math.round(pct)} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 22)} strokeWidth={5} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={5} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 5} textAnchor="middle" fontSize={size >= 72 ? 17 : 14} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {display ?? (pct === null ? "–" : Math.round(pct) + "%")}
      </text>
    </svg>
  );
}

/** A labelled bar: the words, a track filled to its share of max in a colour, the number. Rows grow with their words. */
export function BarRow({ label, value, max, color, note, title, onClick }: {
  label: ReactNode; value: number; max: number; color: string; note?: ReactNode; title?: string; onClick?: () => void;
}) {
  const body = (
    <>
      <span className="min-w-0 text-[13px] text-bone leading-snug break-words">{label}{note && <span className="text-pewter"> {note}</span>}</span>
      <span aria-hidden className="h-[7px] rounded-full overflow-hidden self-center" style={{ background: "var(--lead)" }}>
        <span className="block h-full rounded-full" style={{ width: Math.max(3, (value / Math.max(1, max)) * 100) + "%", background: color }} />
      </span>
      <span className="font-mono text-[12.5px] text-halo text-right tabular-nums">{fmt(value)}</span>
    </>
  );
  const cls = "grid items-center gap-x-3 py-1 min-w-0 w-full text-left grid-cols-[minmax(0,1.3fr)_minmax(48px,1fr)_auto]";
  return onClick ? (
    <button type="button" onClick={onClick} title={title} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{body}</button>
  ) : (
    <div title={title} className={cls}>{body}</div>
  );
}

/** One pip per unit, coloured by its state: n units read at a glance. */
export function Pips({ items, label, name }: { items: Array<{ key: string; color: string; title: string }>; label: string; name: string }) {
  return (
    <div data-pips={name} role="img" aria-label={label} title={label} className="flex flex-wrap gap-[4px]">
      {items.map((p) => <span key={p.key} title={p.title} className="w-[11px] h-[11px] rounded-[3px]" style={{ background: p.color, boxShadow: "inset 0 0 0 1px " + tint(p.color, 60) }} />)}
    </div>
  );
}

/** A few small readouts in a row, each its label over its value in a colour on a wash of it. */
export function MiniTiles({ name, tiles }: { name: string; tiles: Array<{ k: string; v: string; c: string; title?: string }> }) {
  if (tiles.length === 0) return null;
  return (
    <div data-mini-tiles={name} className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "repeat(" + tiles.length + ", minmax(0, 1fr))" }}>
      {tiles.map((t) => (
        <div key={t.k} title={t.title} className="min-w-0 rounded-md px-2.5 py-1.5" style={{ background: tint(t.c, 10), boxShadow: "inset 0 0 0 1px " + tint(t.c, 24) }}>
          <div className="text-[12px] font-semibold text-pewter leading-tight">{t.k}</div>
          <div className="font-mono text-[16px] font-semibold leading-snug" style={{ color: t.c }}>{t.v}</div>
        </div>
      ))}
    </div>
  );
}

/** A whole as a ring of arcs, each part in its colour, with a readout in the middle. */
export function Donut({ parts, size = 120, centre, sub, label, name, thickness = 14 }: {
  parts: Part[]; size?: number; centre: ReactNode; sub?: ReactNode; label: string; name: string; thickness?: number;
}) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  const r = size / 2 - thickness / 2 - 2, c = 2 * Math.PI * r, gap = parts.length > 1 ? 2 : 0;
  let at = 0;
  return (
    <figure data-donut={name} role="img" aria-label={label} className="relative shrink-0 m-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={"0 0 " + size + " " + size} aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--lead)" strokeWidth={thickness} />
        {total > 0 && parts.filter((p) => p.value > 0).map((p) => {
          const len = (p.value / total) * c;
          const seg = (
            <circle key={p.key} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={p.color} strokeWidth={thickness}
              strokeDasharray={Math.max(0.8, len - gap).toFixed(2) + " " + c.toFixed(2)} strokeDashoffset={(-at).toFixed(2)}
              transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"}><title>{p.label + " " + fmt(p.value)}</title></circle>
          );
          at += len;
          return seg;
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
        <div className="font-sans font-light text-halo leading-none tabular-nums" style={{ fontSize: Math.round(size / 5.2) }}>{centre}</div>
        {sub && <div className="mt-1 text-[12px] font-semibold text-pewter leading-tight">{sub}</div>}
      </div>
    </figure>
  );
}

/** A plain-words state for a section with nothing to draw, or a feed that could not be read. */
export function QuietState({ icon, title, body, tone = "quiet" }: { icon?: ReactNode; title: string; body?: ReactNode; tone?: "quiet" | "good" | "warn" }) {
  const c = tone === "good" ? GOOD : tone === "warn" ? WARN : "var(--pewter)";
  return (
    <div data-quiet-state={tone} className="flex items-start gap-3 rounded-md px-3.5 py-3 min-w-0"
      style={{ background: "linear-gradient(90deg, " + tint(c, 10) + ", " + tint(c, 2) + " 85%)", boxShadow: "inset 0 0 0 1px " + tint(c, 22) }}>
      {icon && <span className="shrink-0 mt-0.5" style={{ color: c }}>{icon}</span>}
      <div className="min-w-0">
        <div className="text-[14px] font-semibold text-bone">{title}</div>
        {body && <div className="mt-0.5 text-[13px] text-ash leading-snug">{body}</div>}
      </div>
    </div>
  );
}

/** A quiet text button that opens or closes a longer list. */
export function Expander({ open, onToggle, more, less, name }: { open: boolean; onToggle: () => void; more: string; less: string; name: string }) {
  return (
    <button type="button" data-expander={name} aria-expanded={open} onClick={onToggle}
      className="self-start inline-flex items-center gap-1 whitespace-nowrap text-[13px] font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] hover:border-[color:var(--halo)] cursor-pointer">
      {open ? less : more}
    </button>
  );
}


/**
 * A dial of radial bars: each item an arc on its own ring, from twelve o'clock clockwise, as long as its share of the
 * largest (the largest sweeps 300°, so the dial's gap stays readable). The middle carries a readout. Its words live in
 * the legend beside it (HTML), so nothing in the SVG shrinks below 12 px on a phone.
 */
export function RadialBars({ items, size = 220, centre, sub, label, name }: {
  items: Part[]; size?: number; centre: ReactNode; sub?: ReactNode; label: string; name: string;
}) {
  const c = size / 2, n = Math.max(1, items.length);
  const outer = c - 6, inner = size * 0.31;
  const step = (outer - inner) / n, w = Math.max(4, step * 0.62);
  const max = Math.max(1, ...items.map((p) => p.value));
  const arc = (r: number, frac: number) => {
    const a = Math.min(0.9999, frac) * (300 / 360) * Math.PI * 2;
    const x = c + r * Math.sin(a), y = c - r * Math.cos(a);
    return "M" + c + " " + (c - r) + " A" + r + " " + r + " 0 " + (a > Math.PI ? 1 : 0) + " 1 " + x.toFixed(2) + " " + y.toFixed(2);
  };
  return (
    <figure data-radial={name} role="img" aria-label={label} className="relative shrink-0 m-0" style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={"0 0 " + size + " " + size} aria-hidden>
        {items.map((p, i) => {
          const r = outer - i * step - step / 2;
          return (
            <g key={p.key}>
              <path d={arc(r, 1)} fill="none" stroke="var(--lead)" strokeWidth={w} strokeLinecap="round" />
              {p.value > 0 && <path d={arc(r, p.value / max)} fill="none" stroke={p.color} strokeWidth={w} strokeLinecap="round"><title>{p.label + " " + fmt(p.value)}</title></path>}
            </g>
          );
        })}
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
        <div className="font-sans font-light text-halo leading-none tabular-nums" style={{ fontSize: Math.round(size / 7.5) }}>{centre}</div>
        {sub && <div className="mt-1 text-[12px] font-semibold text-pewter leading-tight max-w-[40%]">{sub}</div>}
      </div>
    </figure>
  );
}

/** A legend for a dial: one row per ring, outermost first, its swatch, words and count. */
export function RingLegend({ items, onPick }: { items: Part[]; onPick?: (key: string) => void }) {
  return (
    <ul className="flex flex-col gap-1 min-w-0">
      {items.map((p) => {
        const body = (<><Swatch color={p.color} /><span className="text-bone min-w-0 break-words">{p.label}</span><span className="font-mono text-halo">{fmt(p.value)}</span></>);
        const cls = "grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2 text-[13px] w-full text-left";
        return (
          <li key={p.key}>
            {onPick ? <button type="button" onClick={() => onPick(p.key)} className={cls + " cursor-pointer rounded hover:bg-[color:var(--surface-1)]"}>{body}</button> : <div className={cls}>{body}</div>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * A matrix of counts: rows against columns, each cell a square whose fill deepens with its count, in the row's colour
 * (or the column's, when given), the count inside. Columns past phoneCols hide under sm, so a phone gets a readable
 * matrix, not a shrunk one.
 */
export function HeatMatrix({ rows, cols, value, rowColor, colColor, rowLabel, colLabel, colShort, phoneCols = 4, name, label, rowNote }: {
  rows: string[]; cols: string[]; value: (r: string, c: string) => number; rowColor?: (r: string) => string; colColor?: (c: string) => string;
  rowLabel: (r: string) => ReactNode; colLabel: (c: string) => string; phoneCols?: number; name: string; label: string; rowNote?: (r: string) => ReactNode;
  /** A short column label drawn below sm, where the full one would break mid-word; the full label stays in its title. */
  colShort?: (c: string) => string;
}) {
  let max = 1;
  for (const r of rows) for (const c of cols) max = Math.max(max, value(r, c));
  const hide = (i: number) => (i >= phoneCols ? " hidden sm:table-cell" : "");
  return (
    <table data-matrix={name} aria-label={label} className="w-full border-separate border-spacing-[3px] text-[12.5px] table-fixed">
      <thead>
        <tr>
          <th className="w-[34%] sm:w-[26%]" />
          {cols.map((c, i) => (
            <th key={c} scope="col" className={"font-semibold text-pewter text-[12px] leading-tight align-bottom pb-1 break-words" + hide(i)}>
              {colShort ? (<><span className="sm:hidden" title={colLabel(c)}>{colShort(c)}</span><span className="hidden sm:inline">{colLabel(c)}</span></>) : colLabel(c)}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r}>
            <th scope="row" className="text-left font-semibold text-bone leading-snug pr-2 break-words">
              {rowLabel(r)}{rowNote && <span className="block text-[12px] font-normal text-pewter">{rowNote(r)}</span>}
            </th>
            {cols.map((c, i) => {
              const v = value(r, c);
              const col = colColor ? colColor(c) : rowColor ? rowColor(r) : "var(--halo)";
              return (
                <td key={c} title={String(rowLabel(r)) + " × " + colLabel(c) + ": " + v} className={"p-0" + hide(i)}>
                  <div className="h-[30px] rounded-[4px] flex items-center justify-center font-mono text-[12px]"
                    style={{ background: v ? tint(col, 14 + Math.round(66 * Math.sqrt(v / max))) : "var(--lead)", color: v ? (v / max > 0.45 ? "var(--abyss)" : "var(--halo)") : "var(--pewter)", boxShadow: v ? "inset 0 0 0 1px " + tint(col, 40) : undefined }}>
                    {v ? fmt(v) : "·"}
                  </div>
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A pager for a long list: where you are in it, and Newer/Older (or Previous/Next) to move a page. */
export function Pager({ page, size, total, onPage, name, prev = "Previous", next = "Next" }: {
  page: number; size: number; total: number; onPage: (p: number) => void; name: string; prev?: string; next?: string;
}) {
  if (total <= size) return null;
  const last = Math.ceil(total / size) - 1;
  const btn = "font-semibold text-ash hover:text-halo border-b border-[color:var(--line-2)] cursor-pointer disabled:opacity-40 disabled:cursor-default whitespace-nowrap";
  return (
    <div data-pager={name} className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3 text-[13px]">
      <span className="font-mono text-pewter whitespace-nowrap">{fmt(page * size + 1)}–{fmt(Math.min(total, (page + 1) * size))} of {fmt(total)}</span>
      <button type="button" disabled={page === 0} onClick={() => onPage(page - 1)} className={btn}>{prev}</button>
      <button type="button" disabled={page >= last} onClick={() => onPage(page + 1)} className={btn}>{next}</button>
    </div>
  );
}

/**
 * The tab's signature dial, in the /work ring's language: one glowing Halo ring, each part a sector of it as wide as its
 * share, filled with ticks (one per unit, packed tighter when a sector is busy) in the part's colour; an inner ring of
 * arcs for a second split of the same whole; the largest sectors named outside the ring on a wide screen, and a readout
 * in the middle. Every colour is a theme variable or a part's own.
 */
const HD_W = 600, HD_H = 440, HD_CX = 300, HD_CY = 220, HD_R = 138;
/**
 * A sector label broken into lines that fit `avail` user units at `size`, so a label of any length sits inside the dial's
 * frame (a long model id ran past the frame's left edge on /usage). Breaks after a space, "-", "_", "/" or "."; a single
 * piece still too long is drawn squeezed to the width (`squeeze`). Widths are estimated at 0.6 em a character. Pure.
 */
export function hdLabelLines(text: string, avail: number, size: number): Array<{ text: string; squeeze: number | null }> {
  const em = size * 0.6, max = Math.max(1, Math.floor(avail / em));
  if (text.length <= max) return [{ text, squeeze: null }];
  const pieces = text.match(/[^\s\-_/.]+[\s\-_/.]*|[\s\-_/.]+/g) ?? [text];
  const lines: string[] = [];
  let cur = "";
  for (const p of pieces) {
    if (cur && (cur + p).trimEnd().length > max) { lines.push(cur.trimEnd()); cur = ""; }
    cur += p;
  }
  if (cur) lines.push(cur.trimEnd());
  return lines.map((l) => ({ text: l, squeeze: l.length > max ? Math.floor(avail) : null }));
}

const hdP = (r: number, deg: number): [number, number] => [HD_CX + r * Math.sin((deg * Math.PI) / 180), HD_CY - r * Math.cos((deg * Math.PI) / 180)];
const hdArc = (r: number, a0: number, a1: number) => {
  const [x0, y0] = hdP(r, a0), [x1, y1] = hdP(r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

/** Where each part's sector starts and ends, clockwise from twelve, with a small gap between sectors. Pure. */
export function dialSectors(parts: readonly Part[], gap = 1.6): Array<{ part: Part; a0: number; a1: number }> {
  const live = parts.filter((p) => p.value > 0);
  const total = live.reduce((s, p) => s + p.value, 0);
  if (total <= 0) return [];
  const g = live.length > 1 ? gap : 0;
  const avail = 360 - g * live.length;
  let at = g / 2;
  return live.map((part) => {
    const a0 = at, a1 = at + (part.value / total) * avail;
    at = a1 + g;
    return { part, a0, a1 };
  });
}

/** Which sectors get a name outside the ring: the largest first, none closer than minGap degrees to another. Pure. */
export function dialLabels(sectors: ReadonlyArray<{ part: Part; a0: number; a1: number }>, max = 6, minGap = 34, minSpan = 12): string[] {
  const picked: Array<{ key: string; mid: number }> = [];
  for (const s of [...sectors].sort((x, y) => y.part.value - x.part.value)) {
    if (picked.length >= max || s.a1 - s.a0 < minSpan) continue;
    const mid = (s.a0 + s.a1) / 2;
    if (picked.some((p) => { const d = Math.abs(p.mid - mid); return Math.min(d, 360 - d) < minGap; })) continue;
    picked.push({ key: s.part.key, mid });
  }
  return picked.map((p) => p.key);
}

export function HaloDial({ parts, inner = [], centre, sub, note, label, name, valueText = (p: Part) => fmt(p.value), sectorLabels = true }: {
  parts: Part[]; inner?: Part[]; centre: ReactNode; sub?: ReactNode; note?: ReactNode; label: string; name: string;
  /** How a sector's value reads in its label and title, with its unit (minutes, %); a plain count by default. */
  valueText?: (p: Part) => string;
  /** Name the largest sectors around the ring; off where the dial draws small and a legend beside it names every part. */
  sectorLabels?: boolean;
}) {
  const sectors = dialSectors(parts);
  const rings = dialSectors(inner, 2.4);
  const named = new Set(dialLabels(sectors));
  const pool = "hd-pool-" + name;
  return (
    <figure data-halo-dial={name} className="relative m-0 w-full max-w-[560px] mx-auto min-w-0">
      <svg viewBox={sectorLabels ? "0 0 " + HD_W + " " + HD_H : (HD_CX - HD_R - 50) + " " + (HD_CY - HD_R - 50) + " " + (2 * HD_R + 100) + " " + (2 * HD_R + 100)} className="block w-full h-auto" role="img" aria-label={label}>
        <title>{label}</title>
        <defs>
          <radialGradient id={pool} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--lapis)" stopOpacity={0.5} />
            <stop offset="70%" stopColor="var(--lapis)" stopOpacity={0.16} />
            <stop offset="100%" stopColor="var(--lapis)" stopOpacity={0} />
          </radialGradient>
        </defs>
        <circle cx={HD_CX} cy={HD_CY} r={HD_R + 44} fill={"url(#" + pool + ")"} />
        <circle cx={HD_CX} cy={HD_CY} r={HD_R + 28} fill="none" stroke="var(--line-1)" strokeWidth={1} />
        <circle cx={HD_CX} cy={HD_CY} r={HD_R - 30} fill="none" stroke="var(--line-1)" strokeWidth={1} />
        <circle cx={HD_CX} cy={HD_CY} r={HD_R} fill="none" stroke="var(--halo)" strokeOpacity={0.08} strokeWidth={14} />
        <circle cx={HD_CX} cy={HD_CY} r={HD_R} fill="none" stroke="var(--halo)" strokeOpacity={0.55} strokeWidth={1.5} />
        {sectors.map(({ part, a0, a1 }) => {
          const span = a1 - a0;
          const n = Math.max(1, Math.min(part.value, Math.floor(span / 0.85)));
          const step = n > 1 ? span / n : 0;
          return (
            <g key={part.key} data-dial-sector={part.key}>
              <title>{part.label + " " + valueText(part)}</title>
              <path d={hdArc(HD_R, a0, a1)} fill="none" stroke={part.color} strokeOpacity={0.55} strokeWidth={5} />
              {Array.from({ length: n }, (_, i) => {
                const deg = n > 1 ? a0 + step * (i + 0.5) : (a0 + a1) / 2;
                const [x0, y0] = hdP(HD_R + 7, deg), [x1, y1] = hdP(HD_R + 22, deg);
                return <line key={i} x1={x0.toFixed(2)} y1={y0.toFixed(2)} x2={x1.toFixed(2)} y2={y1.toFixed(2)} stroke={part.color} strokeOpacity={0.9} strokeWidth={1.1} />;
              })}
            </g>
          );
        })}
        {sectors.map(({ part, a0 }) => {
          const [x0, y0] = hdP(HD_R - 6, a0 - 0.8), [x1, y1] = hdP(HD_R + 26, a0 - 0.8);
          return <line key={"b" + part.key} x1={x0.toFixed(2)} y1={y0.toFixed(2)} x2={x1.toFixed(2)} y2={y1.toFixed(2)} stroke="var(--halo)" strokeOpacity={0.35} strokeWidth={1} />;
        })}
        {rings.map(({ part, a0, a1 }) => (
          <path key={"i" + part.key} data-dial-inner={part.key} d={hdArc(HD_R - 17, a0, a1)} fill="none" stroke={part.color} strokeWidth={9} strokeLinecap="butt">
            <title>{part.label + " " + valueText(part)}</title>
          </path>
        ))}
        <g className="hidden sm:inline">
          {sectors.filter((s) => sectorLabels && named.has(s.part.key)).map(({ part, a0, a1 }) => {
            const mid = (a0 + a1) / 2;
            const [lx, ly] = hdP(HD_R + 40, mid);
            const [tx, ty] = hdP(HD_R + 24, mid);
            const anchor = lx > HD_CX + 12 ? "start" : lx < HD_CX - 12 ? "end" : "middle";
            const dy = ly < HD_CY - HD_R ? -8 : ly > HD_CY + HD_R ? 10 : 0;
            // The room the label has inside the frame on its side, less a margin; a longer label wraps or squeezes into it.
            const avail = (anchor === "end" ? lx : anchor === "start" ? HD_W - lx : 2 * Math.min(lx, HD_W - lx)) - 8;
            const lines = hdLabelLines(part.label, avail, 13);
            // Extra lines grow away from the ring: upward above it, downward elsewhere.
            const lift = ly < HD_CY - HD_R ? (lines.length - 1) * 15 : 0;
            const y0 = ly + dy - 3 - lift;
            return (
              <g key={"l" + part.key}>
                <line x1={tx.toFixed(2)} y1={ty.toFixed(2)} x2={lx.toFixed(2)} y2={(ly + dy * 0.4).toFixed(2)} stroke={part.color} strokeOpacity={0.6} strokeWidth={1} />
                <text x={lx.toFixed(2)} y={y0.toFixed(2)} textAnchor={anchor} fontSize={13} fontWeight={600} fill="var(--halo)">
                  {lines.map((l, i) => (
                    <tspan key={i} x={lx.toFixed(2)} dy={i === 0 ? 0 : 15} {...(l.squeeze ? { textLength: l.squeeze, lengthAdjust: "spacingAndGlyphs" } : {})}>{l.text}</tspan>
                  ))}
                </text>
                <text x={lx.toFixed(2)} y={(y0 + (lines.length - 1) * 15 + 16).toFixed(2)} textAnchor={anchor} fontSize={12} fontFamily="var(--mono)" fill={part.color}>{valueText(part)}</text>
              </g>
            );
          })}
        </g>
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
        <div className="font-sans font-light text-halo leading-none tabular-nums text-[34px] sm:text-[46px]">{centre}</div>
        {sub && <div className="mt-1.5 text-[12.5px] font-semibold text-pewter leading-tight">{sub}</div>}
        {note && <div className="hidden sm:block mt-1 text-[12px] font-mono text-ash leading-tight max-w-[36%]">{note}</div>}
      </div>
    </figure>
  );
}
