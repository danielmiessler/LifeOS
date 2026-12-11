// The marks Today draws its facts with (Pulse ISA ISC-813), in the vocabulary /work set (src/app/work/NowView.tsx):
// accent cards, capsules, segment bars, rings, pips and age arcs. Every colour is a theme variable: role tokens for
// state and alarms, the series palette for kinds (src/lib/halo-series.ts), tinted with color-mix, so each theme
// redraws the page in its own colours (ThemeISA HALO-5, HALO-13).
import type { CSSProperties, ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { PanelHeader } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { tint } from "../work/workPalette";
import { sampledScope } from "@/components/SampleMark";

export { tint };

/** One accent per section, so each reads as its own place on the page at a glance. */
export const ACCENT = {
  move: "var(--hand)",
  work: SERIES[1],
  agenda: SERIES[5],
  blockers: "var(--flare)",
  body: SERIES[2],
  mind: SERIES[4],
  decide: SERIES[0],
  deliveries: SERIES[3],
  week: SERIES[5],
  house: SERIES[6],
  ontask: "var(--glow)",
} as const;
export type SectionKey = keyof typeof ACCENT;

/**
 * The names the page's cards carry as `data-section`, which the layout probe (tests/today-layout.browser.ts) finds them by
 * (Pulse ISA F69): the strip, then the three column stacks' cards.
 */
export type SectionName = "strip" | "ontask" | "call" | "todo" | "week" | "house" | "blockers" | "motion" | "deliveries";

/** Calendars in the order they first appear take these, starting with the Agenda's own accent. */
const CALENDAR_SERIES = [SERIES[5], SERIES[1], SERIES[4], SERIES[3], SERIES[2], SERIES[6]];
export function calendarAccents(names: Array<string | null>): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of names) {
    const k = n ?? "Calendar";
    if (!out.has(k)) out.set(k, CALENDAR_SERIES[out.size % CALENDAR_SERIES.length]!);
  }
  return out;
}

/**
 * A section of Today: a glass card washed in its accent, with a lit edge along the top. `sampled` puts the card in the
 * calm-sample scope (`data-sampled`), so an invented row never draws in an alarm or warning tone (Pulse ISA F67).
 */
export function Section({ name, accent, children, className, id, sampled = false }: { name: SectionName; accent: string; children: ReactNode; className?: string; id?: string; sampled?: boolean }) {
  return (
    // The card is as tall as what it holds: nothing in the page stretches it to fill a column (Pulse ISA ISC-1344).
    <section id={id} data-section={name} data-accent={accent} {...sampledScope(sampled)} className={"min-w-0 flex flex-col scroll-mt-24 " + (className ?? "")}>
      {/* The shared glass surface (its backdrop blur, rim and veil) under the card's own accent wash. */}
      <div
        className="glass relative flex flex-col gap-3 min-w-0 overflow-hidden rounded-lg p-4 border border-[color:var(--line-1)]"
        style={{
          background: "linear-gradient(160deg, " + tint(accent, 11) + ", " + tint(accent, 3) + " 46%, transparent 78%), var(--surface-2)",
          boxShadow: "inset 0 0 0 1px " + tint(accent, 22) + ", 0 18px 40px -30px " + tint(accent, 40),
        }}
      >
        <span aria-hidden data-section-edge className="absolute left-0 right-0 top-0 h-[2px]"
          style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 30) + " 55%, transparent)" }} />
        {children}
      </div>
    </section>
  );
}

/** A section's heading: its icon in a disc of its accent, the title, a mono meta and any actions. */
export function SectionHead({ title, icon: Icon, accent, meta, actions }: { title: ReactNode; icon: LucideIcon; accent: string; meta?: ReactNode; actions?: ReactNode }) {
  return (
    <PanelHeader
      className="!mb-0"
      title={
        <span className="inline-flex items-center gap-2.5 min-w-0">
          <span aria-hidden className="inline-flex items-center justify-center w-7 h-7 rounded-full shrink-0"
            style={{ background: tint(accent, 16), boxShadow: "inset 0 0 0 1px " + tint(accent, 45) }}>
            <Icon className="w-[15px] h-[15px]" strokeWidth={1.8} style={{ color: accent }} />
          </span>
          <span className="min-w-0">{title}</span>
        </span>
      }
      meta={meta}
      actions={actions}
      ask={typeof title === "string" ? title : undefined}
    />
  );
}

/** A capsule in a colour: the word in the colour on a faint wash of it. */
export function Capsule({ color, children, title, className, mark }: { color: string; children: ReactNode; title?: string; className?: string; mark?: string }) {
  return (
    <span
      data-mark={mark ?? "pill"}
      title={title}
      className={"inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px] " + (className ?? "")}
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {children}
    </span>
  );
}

/** A dot in a colour, for a legend or a state. */
export function Dot({ color, size = 7, glow = false, className }: { color: string; size?: number; glow?: boolean; className?: string }) {
  return (
    <span aria-hidden data-mark="dot" className={"inline-block rounded-full shrink-0 " + (className ?? "")}
      style={{ width: size, height: size, background: color, boxShadow: glow ? "0 0 0 3px " + tint(color, 22) + ", 0 0 8px " + tint(color, 60) : undefined }} />
  );
}

export interface Part { key: string; label: string; value: number; color: string }

/** A whole as one bar of segments, each in its colour and as wide as its share. */
export function SegmentBar({ parts, label, name, height = 10, className }: { parts: Part[]; label: string; name: string; height?: number; className?: string }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0);
  return (
    <div data-mark="segments" data-segment-bar={name} role="img" aria-label={label} title={label}
      className={"flex rounded-full overflow-hidden gap-px w-full " + (className ?? "")} style={{ height, background: "var(--lead)" }}>
      {total > 0 && parts.filter((p) => p.value > 0).map((p) => (
        <span key={p.key} data-segment={p.key} title={p.label + " " + p.value}
          style={{ width: Math.max(1.5, (p.value / total) * 100) + "%", background: p.color }} />
      ))}
    </div>
  );
}

/** The parts of a segment bar as a legend: swatch, label, count. */
export function Legend({ parts, className }: { parts: Part[]; className?: string }) {
  return (
    <div className={"flex flex-wrap gap-x-3.5 gap-y-1 min-w-0 " + (className ?? "")}>
      {parts.map((p) => (
        <span key={p.key} className="inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap">
          <span aria-hidden className="w-2 h-2 rounded-[2px]" style={{ background: p.color }} />
          <span className="text-ash font-medium">{p.label}</span>
          <span className="font-mono font-semibold" style={{ color: p.value > 0 ? "var(--halo)" : "var(--pewter)" }}>{p.value.toLocaleString("en-US")}</span>
        </span>
      ))}
    </div>
  );
}

const ARC = (cx: number, cy: number, r: number, deg: number): [number, number] => [cx + r * Math.sin((deg * Math.PI) / 180), cy - r * Math.cos((deg * Math.PI) / 180)];
const arcPath = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = ARC(cx, cy, r, a0), [x1, y1] = ARC(cx, cy, r, a1);
  return "M" + x0.toFixed(2) + " " + y0.toFixed(2) + "A" + r + " " + r + " 0 " + (a1 - a0 > 180 ? 1 : 0) + " 1 " + x1.toFixed(2) + " " + y1.toFixed(2);
};

/**
 * A bounded value as a ring in a colour: a 270° track, the value arc with a bead, the numeral inside.
 * The label and delta sit under it; a null value draws the empty track and a dash.
 */
export function Ring({ value, max = 100, accent, label, delta, deltaTone, unit, size = 84, display }: {
  value: number | null | undefined; max?: number; accent: string; label?: ReactNode; delta?: string; deltaTone?: string; unit?: string; size?: number; display?: string;
}) {
  const has = typeof value === "number" && Number.isFinite(value) && max > 0;
  const frac = has ? Math.max(0, Math.min(1, (value as number) / max)) : 0;
  const A0 = 225, SPAN = 270, end = A0 + SPAN * frac;
  const [bx, by] = ARC(40, 40, 30, end);
  const shown = has ? display ?? String(Math.round(value as number)) : "–";
  return (
    <div className="flex flex-col items-center text-center min-w-0" data-mark="ring" data-ring-value={has ? Math.round(value as number) : ""}>
      <div className="relative" style={{ width: size, height: size * 0.92 }}>
        <svg viewBox="0 0 80 74" width={size} height={size * 0.92} className="block overflow-visible" aria-hidden>
          <path d={arcPath(40, 40, 30, A0, A0 + SPAN)} fill="none" stroke={tint(accent, 18)} strokeWidth={6} strokeLinecap="round" />
          {has && frac > 0.003 && (
            <path d={arcPath(40, 40, 30, A0, end)} fill="none" stroke={accent} strokeWidth={6} strokeLinecap="round"
              style={{ filter: "drop-shadow(0 0 4px " + tint(accent, 55) + ")" }} />
          )}
          {has && <circle cx={bx} cy={by} r={4.2} fill="var(--abyss)" stroke={accent} strokeWidth={2} />}
        </svg>
        <div className="absolute inset-x-0 font-sans font-light text-halo leading-none tabular-nums whitespace-nowrap"
          style={{ top: size * 0.3, fontSize: Math.round(size * (shown.length > 3 ? 0.22 : 0.29)) }}>
          {shown}{has && unit && <small className="ml-0.5 text-[12px] font-normal text-ash">{unit}</small>}
        </div>
      </div>
      {label && <div className="text-[12.5px] font-semibold text-bone whitespace-nowrap">{label}</div>}
      {delta && <div className="font-mono text-[12px] whitespace-nowrap" style={{ color: deltaTone ?? "var(--pewter)" }}>{delta}</div>}
    </div>
  );
}

/** Prioritize's confidence as five rising pips, filled to the score. */
export function ScorePips({ score, accent }: { score: number; accent: string }) {
  const s = Math.max(0, Math.min(5, Math.round(score)));
  return (
    <span data-mark="pips" role="img" aria-label={"confidence " + score + " of 5"} title={"confidence " + score + "/5"} className="inline-flex items-end gap-[2px] shrink-0">
      {Array.from({ length: 5 }, (_, i) => (
        <span key={i} className="w-[4px] rounded-[1px]" style={{ height: 6 + i * 2, background: i < s ? accent : "var(--lead)" }} />
      ))}
    </span>
  );
}

/** A small arc that fills by a fraction, for freshness and age. */
export function ArcMark({ frac, color, size = 15, title }: { frac: number; color: string; size?: number; title?: string }) {
  const r = 6, c = 2 * Math.PI * r;
  const f = Math.max(0, Math.min(1, frac));
  return (
    <svg data-mark="arc" width={size} height={size} viewBox="0 0 16 16" className="shrink-0" role={title ? "img" : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {title && <title>{title}</title>}
      <circle cx={8} cy={8} r={r} fill="none" stroke={tint(color, 22)} strokeWidth={2.2} />
      {f > 0 && <circle cx={8} cy={8} r={r} fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round"
        strokeDasharray={(c * f).toFixed(2) + " " + c.toFixed(2)} transform="rotate(-90 8 8)" />}
    </svg>
  );
}

/** The rank as a numbered disc in an accent; the first is larger and lit. */
export function RankDisc({ n, accent, lead = false }: { n: number; accent: string; lead?: boolean }) {
  const size = lead ? 30 : 24;
  const style: CSSProperties = {
    width: size, height: size,
    color: lead ? "var(--abyss)" : accent,
    background: lead ? accent : tint(accent, 14),
    boxShadow: lead ? "0 0 0 3px " + tint(accent, 22) + ", 0 0 16px " + tint(accent, 35) : "inset 0 0 0 1.5px " + tint(accent, 60),
  };
  return (
    <span data-mark="rank" aria-label={"Rank " + n}
      className={"inline-flex items-center justify-center rounded-full shrink-0 font-mono font-bold " + (lead ? "text-[14px]" : "text-[12.5px]")} style={style}>
      {n}
    </span>
  );
}

/**
 * A code span as a reader sees it: the config folder in a home path reads "your config folder", any other home or
 * absolute path its last part, and a rule's wildcard star "…" (a star in prose reads as markdown, ISC-825). Pure.
 */
export function codeText(s: string): string {
  return s
    .replace(/(?:~|\/(?:Users|home)\/[^/\s]+)\/\.claude\/?/g, "your config folder")
    .replace(/(?:~|\/(?:Users|opt|private|var|home))\/(?:[^\s,;:)]*\/)?([^\s,;:)/]+)/g, "$1")
    .replace(/\*/g, "…");
}

/**
 * Text from the data (an Achilles title, a recommendation) with its backticked spans drawn as inline code: mono on a
 * faint chip, so no literal backtick shows on the page (ISC-825). Code reads through codeText (no raw home path, no
 * bare star). A span left open stays plain text.
 */
export function Prose({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  const parts = text.split(/\x60([^\x60\n]+)\x60/);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) => i % 2 === 1
        ? <code key={i} data-inline-code className="font-mono text-[0.9em] px-[0.3em] py-px rounded-[4px] [overflow-wrap:anywhere]"
            style={{ background: tint("var(--halo)", 9), boxShadow: "inset 0 0 0 1px " + tint("var(--halo)", 14) }}>{codeText(p)}</code>
        : p)}
    </>
  );
}

/**
 * The Sample tag alone, for a surface drawn from shipped sample data whose action already sits on the card beside it, so
 * the page names each setup step once (Pulse ISA F67). The tag is SampleMark's, without its button.
 */
export function SampleChip() {
  return (
    <span data-sample-chip title="Invented sample data. None of it is yours."
      className="inline-flex items-center gap-1.5 rounded-full border border-[color:var(--line-2)] px-2 py-[1px] text-[11.5px] font-semibold uppercase tracking-[0.06em] text-ash whitespace-nowrap">
      <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0 bg-[color:var(--pewter)]" />
      Sample
    </span>
  );
}
