"use client";

// Telos glow-up (Pulse ISA ISC-819): the drawn marks every TELOS band shares. Each band gets one accent from the
// theme's series palette, and every count, state, share and age is drawn as a mark (ring, segment bar, pips, arc,
// capsule) beside its number, the vocabulary /work uses. Every colour is a theme variable (HALO-13).
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { SERIES } from "@/lib/halo-series";
import { BandSampleMark, useTelosIds, useTelosSample } from "./sample-context";
import { isObserverTag } from "../../../../../samples/overlay";

/** True on a phone-width viewport (640 px or less), so long collections can show fewer items before their expand.
 *  Starts false (the static render) and settles on mount. */
export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 640px)");
    const on = () => setNarrow(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return narrow;
}

/** A tint of a theme colour for washes and hairlines; the colour itself stays a theme variable. */
export const tint = (color: string, pct: number) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;

/** One accent per band, so each section reads as its own instrument. */
export const ACCENT = {
  overview: "var(--hand)",
  problems: SERIES[6],
  mission: SERIES[1],
  metrics: SERIES[5],
  challenges: SERIES[3],
  strategies: SERIES[4],
  projects: SERIES[2],
  team: SERIES[7],
} as const;

/** A project's or work item's status: moving is the done green, a look is gold, stuck is the one alarm. */
export const STATUS_TONE: Record<"green" | "amber" | "red", string> = {
  green: SERIES[2],
  amber: SERIES[3],
  red: "var(--flare)",
};
export const STATUS_WORD: Record<"green" | "amber" | "red", string> = { green: "moving", amber: "needs a look", red: "stuck" };

/** Severity as heat: high is the alarm, medium its lighter sibling, low steps back. */
export const SEVERITY_TONE: Record<string, string> = { high: "var(--flare)", med: "var(--warn)", low: "var(--pewter)" };

/** A goal's state as its title records it: a goal marked DROPPED or ACHIEVED in TELOS.md says so in its title. */
export type GoalState = "active" | "achieved" | "dropped";
export function goalState(title: string): GoalState {
  if (/\bDROPPED\b/.test(title)) return "dropped";
  if (/\bACHIEVED\b/.test(title)) return "achieved";
  return "active";
}
export const GOAL_STATE_TONE: Record<GoalState, string> = { active: SERIES[1], achieved: SERIES[2], dropped: "var(--pewter)" };

/** A metric's value as drawn: "41/77" is a ratio (a ring), "709/0" under a label with a slash is a pair of counts,
 *  a bare number is a count, anything else is shown as written. */
export type ParsedMetric =
  | { kind: "ratio"; a: number; b: number }
  | { kind: "pair"; a: number; b: number; la: string; lb: string }
  | { kind: "count"; n: number }
  | { kind: "text" };
export function parseMetric(value: string, label: string): ParsedMetric {
  const v = (value ?? "").trim();
  const two = v.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/);
  if (two) {
    const a = parseFloat(two[1]!), b = parseFloat(two[2]!);
    const halves = label.split("/").map((s) => s.trim()).filter(Boolean);
    if (halves.length === 2) return { kind: "pair", a, b, la: halves[0]!, lb: halves[1]! };
    if (b > 0) return { kind: "ratio", a, b };
    return { kind: "pair", a, b, la: "", lb: "" };
  }
  const one = v.match(/^(\d+(?:\.\d+)?)$/);
  if (one) return { kind: "count", n: parseFloat(one[1]!) };
  return { kind: "text" };
}

/** A share as a tone: most of the way there reads green, half reads gold, less reads the alarm. */
export function ratioTone(frac: number): string {
  if (frac >= 0.9) return SERIES[2];
  if (frac >= 0.5) return SERIES[3];
  return "var(--flare)";
}

export interface Part {
  key: string;
  label: string;
  value: number;
  color: string;
}

/** A whole as one bar of segments, each in its colour and as wide as its share; an empty whole is the bare track. */
export function SegmentBar({ parts, name, height = 8, className }: { parts: readonly Part[]; name: string; height?: number; className?: string }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const label = parts.map((p) => `${p.label} ${p.value}`).join(", ");
  return (
    <div
      data-segment-bar={name}
      role="img"
      aria-label={label}
      title={label}
      className={className}
      style={{ display: "flex", height, borderRadius: 999, overflow: "hidden", gap: 1, background: "var(--lead)", minWidth: 0 }}
    >
      {parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={`${p.label} ${p.value}`} style={{ width: `${(p.value / Math.max(1, total)) * 100}%`, background: p.color }} />
      ))}
    </div>
  );
}

/** A part of a whole as a ring with the number inside. No whole draws the bare track and a dash. */
export function Ring({ value, max, accent, size = 44, stroke = 4, center, name, title }: {
  value: number;
  max: number;
  accent: string;
  size?: number;
  stroke?: number;
  center?: ReactNode;
  name?: string;
  title?: string;
}) {
  const r = (size - stroke) / 2 - 1;
  const c = 2 * Math.PI * r;
  const frac = max > 0 ? Math.max(0, Math.min(1, value / max)) : 0;
  const pct = max > 0 ? Math.round(frac * 100) : null;
  const label = title ?? (max > 0 ? `${value} of ${max}` : "nothing to measure yet");
  return (
    <svg data-ring={name ?? ""} data-ring-value={value} data-ring-max={max} width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} style={{ flexShrink: 0, overflow: "visible" }}>
      <title>{label}</title>
      {Array.from({ length: 24 }, (_, i) => {
        const a = (i / 24) * 2 * Math.PI - Math.PI / 2;
        const lit = frac > 0 && i / 24 < frac;
        const r1 = r + stroke / 2 + 1.5, r2 = r1 + (i % 6 === 0 ? 3.5 : 2);
        return <line key={i} x1={size / 2 + r1 * Math.cos(a)} y1={size / 2 + r1 * Math.sin(a)} x2={size / 2 + r2 * Math.cos(a)} y2={size / 2 + r2 * Math.sin(a)} stroke={lit ? accent : "var(--halo)"} strokeOpacity={lit ? 0.85 : 0.18} strokeWidth={1} />;
      })}
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(accent, 8)} stroke={tint(accent, 22)} strokeWidth={stroke} />
      {frac > 0 && (
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={accent}
          strokeWidth={stroke}
          strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={`${(frac * c).toFixed(2)} ${c.toFixed(2)}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      )}
      <text x={size / 2} y={size / 2 + Math.round(size / 11)} textAnchor="middle" fontSize={Math.round(size / 3.6)} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {center ?? (pct === null ? "–" : pct)}
        {center === undefined && pct !== null && <tspan fontSize={Math.round(size / 5)} fill="var(--pewter)" fontWeight={500}>%</tspan>}
      </text>
    </svg>
  );
}

/** A capsule in a colour: the word in the colour on a faint wash of it. A dashed capsule is an absence. */
export function Capsule({ color, children, title, dot, dashed, mono, onClick, name, wrap }: {
  color: string;
  children: ReactNode;
  title?: string;
  dot?: boolean;
  dashed?: boolean;
  mono?: boolean;
  onClick?: () => void;
  name?: string;
  /** Let a long label wrap; a short one stays on one line, never cut. */
  wrap?: boolean;
}) {
  const text = typeof children === "string" || typeof children === "number" ? String(children) : undefined;
  title = title ?? text;
  const style: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
    maxWidth: "100%",
    borderRadius: 999,
    padding: "1px 9px",
    fontSize: 12,
    fontWeight: 600,
    lineHeight: "18px",
    fontFamily: mono ? "var(--mono)" : undefined,
    color,
    background: dashed ? "transparent" : tint(color, 13),
    boxShadow: dashed ? "none" : `inset 0 0 0 1px ${tint(color, 30)}`,
    border: dashed ? `1px dashed ${tint(color, 45)}` : undefined,
    cursor: onClick ? "pointer" : undefined,
    overflowWrap: wrap ? "break-word" : undefined,
    whiteSpace: wrap ? "normal" : "nowrap",
  };
  const body = (
    <>
      {dot && <span aria-hidden style={{ width: 6, height: 6, borderRadius: 999, background: color, flexShrink: 0 }} />}
      <span style={{ minWidth: 0 }}>{children}</span>
    </>
  );
  if (onClick) {
    return (
      <span
        role="button"
        tabIndex={0}
        data-capsule={name ?? ""}
        title={title}
        style={style}
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onClick(); } }}
      >
        {body}
      </span>
    );
  }
  return <span data-capsule={name ?? ""} title={title} style={style}>{body}</span>;
}

/** A TELOS id as a disc in its band's accent; the lead item is lit. */
export function IdDisc({ id, accent, lit, size = 30 }: { id: string; accent: string; lit?: boolean; size?: number }) {
  const ids = useTelosIds();
  const shown = ids.short(id);
  return (
    <span
      data-id-disc={id}
      aria-label={ids.long(id)}
      title={shown !== id ? ids.long(id) : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        minWidth: size,
        height: size,
        padding: "0 7px",
        flexShrink: 0,
        borderRadius: 999,
        fontFamily: "var(--mono)",
        fontSize: shown.length > 3 ? 11 : 12.5,
        fontWeight: 700,
        color: lit ? "var(--abyss)" : accent,
        background: lit ? accent : tint(accent, 14),
        boxShadow: lit ? `0 0 0 3px ${tint(accent, 22)}, 0 0 18px ${tint(accent, 32)}` : `inset 0 0 0 1.5px ${tint(accent, 55)}`,
      }}
    >
      {shown}
    </span>
  );
}

/** A level out of a few as filled pips (severity, a score). */
export function Pips({ n, of, accent, label }: { n: number; of: number; accent: string; label: string }) {
  return (
    <span role="img" aria-label={label} title={label} data-pips={n} style={{ display: "inline-flex", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
      {Array.from({ length: of }, (_, i) => (
        <span key={i} style={{ width: 4, height: 6 + i * 3, borderRadius: 1, background: i < n ? accent : "var(--lead)" }} />
      ))}
    </span>
  );
}

/** An age string as the work feed writes it ("21h", "3d", "2w") → days; anything else is unknown. */
export function ageDays(eta: string | undefined | null): number | null {
  const m = (eta ?? "").trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d|w|mo|y)$/i);
  if (!m) return null;
  const n = parseFloat(m[1]!);
  const unit = m[2]!.toLowerCase();
  const perDay: Record<string, number> = { m: 1 / 1440, min: 1 / 1440, h: 1 / 24, d: 1, w: 7, mo: 30, y: 365 };
  return n * (perDay[unit] ?? 1);
}

/** How old a thread is: an arc that fills over sixty days, the age beside it. */
export function AgeArc({ eta, accent }: { eta: string; accent: string }) {
  const days = ageDays(eta);
  const r = 6, c = 2 * Math.PI * r;
  const frac = days === null ? 0 : Math.min(1, days / 60);
  const tone = days !== null && days > 30 ? "var(--warn)" : accent;
  return (
    <span data-age={days === null ? "" : days.toFixed(2)} title={eta ? `open ${eta}` : "age unknown"} style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, fontFamily: "var(--mono)", fontSize: 12, color: "var(--ash)", whiteSpace: "nowrap" }}>
      <svg width={15} height={15} viewBox="0 0 16 16" aria-hidden>
        <circle cx={8} cy={8} r={r} fill="none" stroke="var(--lead)" strokeWidth={2} />
        {frac > 0 && <circle cx={8} cy={8} r={r} fill="none" stroke={tone} strokeWidth={2} strokeDasharray={`${(c * frac).toFixed(2)} ${c.toFixed(2)}`} transform="rotate(-90 8 8)" />}
      </svg>
      {eta}
    </span>
  );
}

/** The band's own surface on top of the shared `.glass` class (its backdrop blur comes from the class): the veil, fill, rim and an accent-lit top edge. */
const BAND_SURFACE = (accent: string): CSSProperties => ({
  position: "relative",
  borderRadius: 12,
  padding: "20px 22px 22px",
  minWidth: 0,
  background: "linear-gradient(180deg, var(--glass-veil) 0%, transparent 38%), var(--surface-2)",
  border: "1px solid var(--line-1)",
  borderTopColor: "var(--rim)",
  boxShadow: `inset 0 1px 0 ${tint(accent, 30)}, var(--glass-shadow)`,
});

/** A band of the page: a glass panel with its accent lit along the top, a heading row, an optional strip of drawn stats. */
/**
 * Whether a band opens folded: on a phone while /telos draws the shipped sample (Pulse ISA F67), every band shows its
 * heading, a short faded preview of what it holds (FoldPreview) and one "Show" control, so a first look reads as sample
 * content without a 16,000 px stack.
 * The reader's own TELOS, and every width above a phone, opens every band as before. So does observer mode's stand-in
 * (Pulse ISA F73): there the example plays the reader's own TELOS on a stream, and a fold would cut every band's stats,
 * metrics and charts off mid-card at 240 px (13 cut text boxes at 390 against 1 with observer off).
 */
export function useBandFold(): { folded: boolean; open: () => void } {
  const sample = useTelosSample();
  const narrow = useNarrow();
  const [opened, setOpened] = useState(false);
  return { folded: bandFolded(foldsSample(sample), narrow, opened), open: () => setOpened(true) };
}

/** Whether the sample a band draws may fold it: the first-install sample does, observer mode's stand-in never. Pure. */
export function foldsSample(sample: unknown): boolean {
  return !!sample && !isObserverTag(sample);
}

/** The fold rule on its own: a sampled band on a phone opens folded until the reader opens it. Pure. */
export function bandFolded(sampled: boolean, narrow: boolean, opened: boolean): boolean {
  return sampled && narrow && !opened;
}

/**
 * A folded band's preview: the top of what the band holds, faded out at the foot, then its one "Show" control. A first
 * look at /telos on a phone reads as sample content, never a column of bare titles (Pulse ISA F67, 390). The preview is
 * inert, so nothing inside it takes a tap or a focus; the control below opens the whole band in place.
 */
export function FoldPreview({ children, label, accent, onOpen, height = 240 }: { children: ReactNode; label: string; accent?: string; onOpen: () => void; height?: number }) {
  return (
    <>
      <div data-band-preview inert aria-hidden
        style={{ position: "relative", maxHeight: height, overflow: "hidden", marginBottom: 8, maskImage: "linear-gradient(180deg, #000 62%, transparent)", WebkitMaskImage: "linear-gradient(180deg, #000 62%, transparent)" }}>
        {children}
      </div>
      <BandFoldButton label={label} accent={accent} onOpen={onOpen} />
    </>
  );
}

/** A folded band's one control: "Show <band>", opening the band in place. */
export function BandFoldButton({ label, accent = "var(--ash)", onOpen }: { label: string; accent?: string; onOpen: () => void }) {
  return (
    <button type="button" data-band-open onClick={onOpen} aria-expanded={false}
      style={{ display: "inline-flex", alignItems: "center", gap: 8, minHeight: 32, fontSize: 13.5, fontWeight: 600, color: "var(--bone)", borderBottom: `1px solid ${tint(accent, 55)}`, cursor: "pointer" }}>
      <span aria-hidden style={{ color: accent }}>▸</span>
      Show {label.toLowerCase()}
    </button>
  );
}

export function GlowBand({ id, name, accent, title, sub, meta, actions, stats, children, className, sampleMark = true }: {
  id?: string;
  name: string;
  accent: string;
  title: ReactNode;
  sub?: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  stats?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** Draw the page's compact Sample mark beside the title while /telos draws the shipped sample (Pulse ISA F67); a band
   *  drawn from a source of its own passes false and carries that source's mark instead. */
  sampleMark?: boolean;
}) {
  const fold = useBandFold();
  return (
    <section id={id} data-band={name} data-accent={accent} data-folded={fold.folded ? "" : undefined} className={"glass tg-band " + (className ?? "")} style={BAND_SURFACE(accent)}>
      <span aria-hidden style={{ position: "absolute", left: 18, right: 18, top: 0, height: 2, borderRadius: 2, background: `linear-gradient(90deg, ${accent}, ${tint(accent, 30)} 45%, transparent)` }} />
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: "8px 20px", marginBottom: stats ? 14 : 16, minWidth: 0 }}>
        <div style={{ minWidth: 0, flex: "1 1 260px" }}>
          <h2 style={{ margin: 0, fontSize: 18, lineHeight: "24px", fontWeight: 700, color: "var(--halo)" }}>
            <span aria-hidden style={{ display: "inline-block", width: 10, height: 10, borderRadius: 3, marginRight: 10, verticalAlign: "1px", background: accent, boxShadow: `0 0 12px ${tint(accent, 60)}` }} />
            <span>{title}</span>
            {sampleMark && <BandSampleMark />}
            {meta !== undefined && <span className="tg-band-meta" style={{ marginLeft: 10, fontFamily: "var(--mono)", fontSize: 12.5, fontWeight: 500, color: accent, whiteSpace: "nowrap" }}>{meta}</span>}
          </h2>
          {sub && <p style={{ margin: "4px 0 0", fontSize: 14, color: "var(--ash)", maxWidth: "72ch" }}>{sub}</p>}
        </div>
        {actions && <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>{actions}</div>}
      </header>
      {fold.folded ? (
        <FoldPreview label={typeof title === "string" ? title : "this section"} accent={accent} onOpen={fold.open}>
          {stats ? <div data-band-stats style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(230px, 100%), 1fr))", gap: 12 }}>{stats}</div> : children}
        </FoldPreview>
      ) : (
        <>
          {stats && <div data-band-stats style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(230px, 100%), 1fr))", gap: 12, marginBottom: 18 }}>{stats}</div>}
          {children}
        </>
      )}
    </section>
  );
}

/** One drawn stat in a band's strip: a mark, the number, what it counts. */
export function StatCell({ label, value, accent, mark, note, name }: { label: string; value: ReactNode; accent: string; mark?: ReactNode; note?: ReactNode; name?: string }) {
  // The note takes the card's full width on its own row, under the mark too, so a line of it never runs close to
  // the card's edge; a note of " · " parts wraps between its parts, never inside one.
  const body = typeof note === "string" && note.includes(" · ") ? <PartLine items={note.split(" · ")} style={{ marginTop: 0 }} /> : note;
  return (
    <div data-stat-cell={name ?? label} style={{ display: "grid", gridTemplateColumns: mark ? "auto minmax(0, 1fr)" : "minmax(0, 1fr)", alignItems: "center", columnGap: 12, rowGap: 7, minWidth: 0, borderRadius: 10, padding: "10px 12px", background: `linear-gradient(135deg, ${tint(accent, 11)}, ${tint(accent, 2)} 80%)`, boxShadow: `inset 0 0 0 1px ${tint(accent, 22)}` }}>
      {mark}
      <div style={{ display: "flex", alignItems: "baseline", columnGap: 8, rowGap: 2, flexWrap: "wrap", minWidth: 0 }}>
        <span style={{ fontSize: 24, lineHeight: "26px", fontWeight: 300, color: "var(--halo)", fontFamily: "var(--mono)", whiteSpace: "nowrap" }}>{value}</span>
        <span style={{ fontSize: 13, fontWeight: 600, color: accent }}>{label}</span>
      </div>
      {note && <div style={{ gridColumn: "1 / -1", fontSize: 12, lineHeight: "17px", color: "var(--ash)", fontFamily: "var(--mono)", minWidth: 0 }}>{body}</div>}
    </div>
  );
}

/** A count sentence that wraps only between its parts,
 *  with room after each part, so a slightly wider face cannot push a word past the card's edge. A joiner of " "
 *  breaks a sentence into phrases the same way. */
export function PartLine({ items, style, joiner = " · " }: { items: readonly string[]; style?: CSSProperties; joiner?: string }) {
  if (items.length === 0) return null;
  return (
    <span data-part-line style={{ display: "flex", flexWrap: "wrap", columnGap: 10, rowGap: 2, marginTop: 5, minWidth: 0, ...style }}>
      {items.map((t, i) => <span key={i} style={{ whiteSpace: "nowrap" }}>{i < items.length - 1 ? `${t}${joiner}` : t}</span>)}
    </span>
  );
}

/** A card's surface in its accent: a wash, a rim, and a lit left edge. */
export function cardStyle(accent: string, opts: { lit?: boolean; faded?: boolean } = {}): CSSProperties {
  return {
    position: "relative",
    minWidth: 0,
    borderRadius: 10,
    padding: "12px 14px 12px 16px",
    background: `linear-gradient(135deg, ${tint(accent, opts.lit ? 15 : 9)}, ${tint(accent, 2)} 78%)`,
    boxShadow: opts.lit ? `inset 0 0 0 1.5px ${tint(accent, 55)}, 0 0 22px ${tint(accent, 14)}` : `inset 0 0 0 1px ${tint(accent, 22)}`,
    opacity: opts.faded ? 0.35 : 1,
    transition: "opacity 160ms, box-shadow 160ms",
    cursor: "pointer",
    textAlign: "left",
  };
}

/** The lit left edge a card draws in its accent. */
export function Edge({ accent }: { accent: string }) {
  return <span aria-hidden data-card-edge style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 3, borderTopLeftRadius: 10, borderBottomLeftRadius: 10, background: accent }} />;
}

/** A clickable card that stays keyboard-reachable (Enter and Space). */
export function CardButton({ accent, lit, faded, onClick, onMouseEnter, onMouseLeave, children, className, data, pad }: {
  accent: string;
  lit?: boolean;
  faded?: boolean;
  onClick?: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  children: ReactNode;
  className?: string;
  data?: Record<string, string>;
  /** A tighter padding for dense lists. */
  pad?: string;
}) {
  return (
    <div
      {...data}
      role="button"
      tabIndex={0}
      className={className}
      data-accent={accent}
      style={pad ? { ...cardStyle(accent, { lit, faded }), padding: pad } : cardStyle(accent, { lit, faded })}
      onClick={onClick}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick?.(); } }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      <Edge accent={accent} />
      {children}
    </div>
  );
}

/** Ids as clickable capsules that trace; none is drawn as a dashed absence with its word. */
export function RefCapsules({ label, ids, accent, onTrace, name }: { label: string; ids: readonly string[]; accent: string; onTrace: (id: string | null) => void; name?: string }) {
  const words = useTelosIds().long;
  return (
    <span data-refs={name ?? label} style={{ display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 5, minWidth: 0 }}>
      <span style={{ fontSize: 12, color: "var(--pewter)" }}>{label}:</span>
      {ids.length > 0
        ? ids.map((id) => <Capsule key={id} color={accent} mono={words(id) === id} onClick={() => onTrace(id)} title={`trace ${words(id)}`}>{words(id)}</Capsule>)
        : <Capsule color="var(--pewter)" dashed>none</Capsule>}
    </span>
  );
}

/** A long list shown to a cap, with a toggle to show the rest; every item stays one click away. */
export function Capped<T>({ items, cap, render, more }: { items: readonly T[]; cap: number; render: (item: T) => ReactNode; more: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, cap);
  return (
    <>
      {shown.map(render)}
      {items.length > cap && (
        <button
          type="button"
          data-capped-toggle
          onClick={(e) => { e.stopPropagation(); setAll((v) => !v); }}
          onKeyDown={(e) => e.stopPropagation()}
          style={{ fontSize: 12, fontWeight: 600, color: "var(--ash)", borderBottom: "1px solid var(--line-2)", cursor: "pointer", whiteSpace: "nowrap" }}
        >
          {all ? "show fewer" : `+${items.length - cap} more ${more}`}
        </button>
      )}
    </>
  );
}

/**
 * A goal's or project's life dimensions as capsules, each named and coloured by the TELOS dimension it points at, so an
 * id like "creative_freedom" reads "Creative Freedom". An id no dimension carries is drawn as written.
 */
export function DimCapsules({ ids, dimensions }: { ids: readonly string[]; dimensions: readonly { id: string; label: string; color: string }[] }) {
  return (
    <>
      {ids.map((d) => {
        const dim = dimensions.find((x) => x.id === d);
        return <Capsule key={d} color={dim ? `var(${dim.color})` : `var(--${d})`} dot>{dim ? dim.label : d}</Capsule>;
      })}
    </>
  );
}
