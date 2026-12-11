"use client";

/**
 * Pulse chrome kit — the ONE set of page-structure primitives, drawn in the
 * Halo vocabulary (2026-11-16): light and hairlines on a deep-blue room, not
 * boxes. Every route page renders inside PageShell; sections, readouts, tabs
 * and tags come from here. Colours come only from the tokens in globals.css
 * (halo / hand / flare and the ink / line / dim / status names). Guide:
 * Observability/HALO-GUIDE.md.
 *
 *   PageShell    the page frame (no sheet: the page sits on the room)
 *   PageHeader   Jura title, ash subtitle, hairline under it
 *   Panel        a hairline section by default; variant="crystal" for glass
 *   PanelHeader  Jura 700 heading, mono pewter count, optional actions
 *   TickRule     the counting tick scale under a heading
 *   StatTile     a readout: Jura light numeral, label, mono sub-line
 *   Gauge        a 270° ring readout for any bounded value
 *   IndexRow     a ranked row: rank tick, mono code, name, mono readout
 *   TabBar       text tabs; the current one is chartreuse with an underline
 *   Pill         an inline tag: a bead and a word, no capsule
 *   EmptyState   nothing-here placeholder
 */

import { cn } from "@/lib/utils";
import { SectionAsk } from "@/components/Ask";
import type { LucideIcon } from "lucide-react";
import { Fragment, type ReactNode, type CSSProperties } from "react";

/* ── Dimension + status colour table (single source for tag/tab tinting) ── */

export type Dim =
  | "health" | "money" | "freedom" | "creative" | "relationships" | "rhythms"
  | "blue" | "ok" | "warn" | "err" | "neutral";

const DIM_COLOR: Record<Dim, string> = {
  health: "var(--health)",
  money: "var(--money)",
  freedom: "var(--freedom)",
  creative: "var(--creative)",
  relationships: "var(--relationships)",
  rhythms: "var(--rhythms)",
  // "blue" was the old accent; in Halo the instrument is white.
  blue: "var(--halo)",
  ok: "var(--ok)",
  warn: "var(--warn)",
  err: "var(--flare)",
  neutral: "var(--ash)",
};

/** The token colour for a dimension or status (for text, ticks, beads). */
export function dimColor(dim: Dim): string {
  return DIM_COLOR[dim];
}

const mix = (c: string, pct: number) => `color-mix(in srgb, ${c} ${pct}%, transparent)`;

/**
 * Inline tint for a consumer that still wants a tinted chip. Halo prefers a
 * bead + text (Pill), so this is faint: a whisper of fill and a hairline rim.
 */
export function dimStyle(dim: Dim, active = true): CSSProperties {
  const c = DIM_COLOR[dim];
  return {
    background: active ? mix(c, 9) : "transparent",
    color: active ? c : "var(--ash)",
    border: `1px solid ${active ? mix(c, 32) : "var(--line-1)"}`,
  };
}

/* ── PageShell — the outer frame of every route page ── */

export function PageShell({
  children,
  fullBleed = false,
  className,
}: {
  children: ReactNode;
  /** Full-viewport dashboards (agents) — no padding, no max width. */
  fullBleed?: boolean;
  className?: string;
}) {
  if (fullBleed) {
    return <div className={cn("flex flex-col flex-1 min-h-0 page-enter", className)}>{children}</div>;
  }
  // No sheet: the page sits straight on the room. glass-sheet is kept as a
  // hook for older selectors and draws nothing.
  return (
    <div className="max-w-[1680px] mx-auto w-full px-4 sm:px-8 pt-6 pb-14 page-enter">
      <div className={cn("glass-sheet pulse-page flex flex-col gap-8 min-w-0", className)}>
        {children}
      </div>
    </div>
  );
}

/* ── PageHeader — Jura title, ash subtitle, actions; a hairline beneath ── */

export function PageHeader({
  title,
  subtitle,
  icon: Icon,
  actions,
  tabs,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: LucideIcon;
  actions?: ReactNode;
  /** A TabBar drawn on the title line, so a tabbed page spends one row on its header, not two.
   *  The header's hairline becomes the tab rule, so pass the TabBar with className="border-b-0". */
  tabs?: ReactNode;
  className?: string;
}) {
  const heading = (
    <div className={cn("min-w-0", tabs && "pb-2")}>
      <h1 className="flex items-center gap-3 text-halo font-light text-[30px] sm:text-[32px] leading-[1.15]">
        {Icon && <Icon className="w-6 h-6 text-pewter shrink-0" strokeWidth={1.5} />}
        <span className="min-w-0">{title}</span>
      </h1>
      {subtitle && <p className="mt-2 text-[15px] leading-snug text-ash">{subtitle}</p>}
    </div>
  );
  return (
    <div
      className={cn("pulse-page-header flex flex-wrap items-end justify-between gap-x-6 gap-y-3", className)}
      style={tabs ? { paddingBottom: 0 } : undefined}
      data-header-tabs={tabs ? "" : undefined}
    >
      {tabs ? (
        <div className="flex flex-wrap items-end gap-x-10 gap-y-2 min-w-0">
          {heading}
          {tabs}
        </div>
      ) : heading}
      {/* public issue #2671, @fzzzz1: actions wrap and shrink instead of clipping at phone width */}
      {actions && <div className={cn("flex items-center gap-2 flex-wrap min-w-0", tabs && "pb-2.5")}>{actions}</div>}
    </div>
  );
}

/* ── Panel — a section of the page ── */

export function Panel({
  children,
  className,
  hover = false,
  as: Tag = "div",
  style,
  onClick,
  variant = "section",
}: {
  children?: ReactNode;
  className?: string;
  /** Lights the rule (section) or the rim (crystal) on hover. */
  hover?: boolean;
  as?: "div" | "section" | "article" | "li";
  style?: CSSProperties;
  onClick?: () => void;
  /**
   * "section" (default): a hairline on the room with one lit tick, no box.
   * "crystal": translucent glass, for where a surface is truly needed
   * (a dense table, a popover-like group, content over a busy chart).
   */
  variant?: "section" | "crystal";
}) {
  // Clickable panels stay keyboard-reachable: role/tabIndex + Enter/Space.
  const interactive = onClick
    ? {
        role: "button" as const,
        tabIndex: 0,
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onClick();
          }
        },
      }
    : {};
  return (
    <Tag
      className={cn(
        variant === "crystal" ? "glass rounded-lg p-5" : "halo-section pb-1",
        (hover || onClick) && "glass-hover",
        onClick && "cursor-pointer",
        className
      )}
      style={style}
      onClick={onClick}
      {...interactive}
    >
      {children}
    </Tag>
  );
}

/* ── PanelHeader — heading row inside a section ── */

export function PanelHeader({
  title,
  icon: Icon,
  meta,
  actions,
  className,
  ask,
}: {
  title: ReactNode;
  icon?: LucideIcon;
  /** A count or short status: drawn in mono pewter beside the heading. */
  meta?: ReactNode;
  actions?: ReactNode;
  className?: string;
  /** The section's name for its ask (Pulse ISA F62); a plain-text title is used when omitted, false draws none. */
  ask?: string | false;
}) {
  return (
    <div className={cn("pulse-section-header flex flex-wrap items-baseline gap-x-2.5 gap-y-1.5 mb-3 min-w-0", className)}>
      {Icon && <Icon className="w-4 h-4 text-pewter shrink-0 self-center" strokeWidth={1.6} />}
      <span className="font-sans text-[17px] leading-[22px] font-bold tracking-[0.01em] text-halo min-w-0">
        {title}
      </span>
      {ask !== false && <SectionAsk label={ask ?? title} />}
      {meta && <span className={cn("font-mono text-[12px] text-pewter", !actions && "ml-auto")}>{meta}</span>}
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2 min-w-0">{actions}</div>}
    </div>
  );
}

/* ── TickRule — the counting tick scale under a heading ──
 * Every tick is a real unit (an item, a day, a run). lit ticks are halo,
 * bad ticks are flare (failures only, drawn last), the rest are slate.
 * Never draw a decorative scale. */

export function TickRule({
  total,
  lit = 0,
  bad = 0,
  heights,
  className,
  label,
}: {
  total: number;
  /** How many ticks from the start are lit (halo). */
  lit?: number;
  /** How many ticks at the end are failures (flare). */
  bad?: number;
  /** Optional 0–1 heights per tick (a check-in, a 14-night history). */
  heights?: number[];
  className?: string;
  /** Accessible description, e.g. "3 of 15 in progress". */
  label?: string;
}) {
  const n = Math.max(0, Math.min(400, Math.floor(total)));
  const step = n > 60 ? 5 : 9;
  const w = Math.max(1, (n - 1) * step + 2);
  return (
    <div className={cn("w-full border-b border-[color:var(--line-1)] mb-3 mt-1 overflow-hidden", className)} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <svg width={w} height={13} viewBox={`0 0 ${w} 13`} className="block max-w-full" preserveAspectRatio="xMinYMax meet">
        {Array.from({ length: n }, (_, i) => {
          const isBad = i >= n - bad;
          const isLit = !isBad && i < lit;
          const h = heights?.[i] !== undefined ? 3 + Math.max(0, Math.min(1, heights[i])) * 9 : isLit || isBad ? 11 : 5;
          const x = 1 + i * step;
          return (
            <line key={i} x1={x} x2={x} y1={13} y2={13 - h}
              stroke={isBad ? "var(--flare)" : isLit ? "var(--halo)" : heights ? "var(--ash)" : "var(--slate)"}
              strokeOpacity={heights && !isLit && !isBad ? 0.7 : 1}
              strokeWidth={isLit || isBad ? 2 : 1.6} />
          );
        })}
      </svg>
    </div>
  );
}

/* ── StatTile — a readout: number + label (no tile) ── */

export function StatTile({
  label,
  value,
  unit,
  icon: Icon,
  dim,
  sub,
  className,
  onClick,
  active,
}: {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  icon?: LucideIcon;
  /** Tints the value with a dimension/status colour (err draws flare: alarms only). */
  dim?: Dim;
  sub?: ReactNode;
  className?: string;
  /** When set, the readout becomes a clickable filter toggle (cursor, hover, keyboard, current mark). */
  onClick?: () => void;
  /** Marks the readout as the currently applied filter (chartreuse tick). */
  active?: boolean;
}) {
  const tile = (
    <Panel className={cn("flex flex-col gap-1.5 min-w-0", className)} hover={!!onClick}>
      <div className="flex items-center gap-2 min-w-0">
        {Icon && <Icon className="w-4 h-4 text-pewter shrink-0" strokeWidth={1.6} />}
        <span className="pulse-stat-label font-sans text-[12.5px] font-semibold tracking-[0.01em] text-ash truncate">{label}</span>
      </div>
      <div className="flex items-baseline gap-1.5 min-w-0">
        <span
          className="pulse-stat-value leading-none"
          style={dim ? { color: DIM_COLOR[dim] } : { color: "var(--halo)" }}
        >
          {value}
        </span>
        {unit && <span className="text-[14px] text-ash">{unit}</span>}
      </div>
      {sub && <div className="font-mono text-[12px] text-pewter min-w-0">{sub}</div>}
    </Panel>
  );

  if (!onClick) return tile;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={!!active}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      className="relative cursor-pointer min-w-0"
    >
      {tile}
      {/* The applied filter is "current": a chartreuse tick over the rule. */}
      <span aria-hidden className="absolute left-0 top-[-1px] h-[2px] w-10 transition-opacity" style={{ background: "var(--hand)", opacity: active ? 1 : 0 }} />
    </div>
  );
}

/* ── Gauge — a ring readout (270° track, halo value arc, bead) ──
 * For any single bounded value (0–100, a score, a % of goal). */

const gp = (cx: number, cy: number, r: number, deg: number): [number, number] => [
  cx + r * Math.sin((deg * Math.PI) / 180),
  cy - r * Math.cos((deg * Math.PI) / 180),
];
const garc = (cx: number, cy: number, r: number, a0: number, a1: number) => {
  const [x0, y0] = gp(cx, cy, r, a0);
  const [x1, y1] = gp(cx, cy, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};

export function Gauge({
  value,
  max = 100,
  display,
  unit,
  label,
  delta,
  alarm = false,
  size = 80,
  className,
}: {
  value: number | null | undefined;
  max?: number;
  /** What the numeral shows (defaults to the rounded value). */
  display?: ReactNode;
  unit?: ReactNode;
  label?: ReactNode;
  /** One mono line under the label ("+2", "−0.3 vs avg"). */
  delta?: ReactNode;
  /** Draw the value arc in flare: only when the value itself is a failure. */
  alarm?: boolean;
  size?: number;
  className?: string;
}) {
  const has = typeof value === "number" && Number.isFinite(value) && max > 0;
  const frac = has ? Math.max(0, Math.min(1, (value as number) / max)) : 0;
  const A0 = 225, SPAN = 270;
  const end = A0 + SPAN * frac;
  const [bx, by] = gp(40, 36, 27, end);
  const ticks = Array.from({ length: 11 }, (_, i) => {
    const a = A0 + (SPAN * i) / 10;
    const major = i === 0 || i === 5 || i === 10;
    const [x0, y0] = gp(40, 36, 31, a);
    const [x1, y1] = gp(40, 36, major ? 36 : 34, a);
    return <line key={i} x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--bone)" strokeOpacity={major ? 0.7 : 0.35} strokeWidth={1} />;
  });
  const stroke = alarm ? "var(--flare)" : "var(--halo)";
  return (
    <div className={cn("relative text-center min-w-0", className)} style={{ width: size * 1.25 }}>
      <svg viewBox="0 0 80 72" width={size} height={size * 0.9} className="block mx-auto overflow-visible" aria-hidden>
        <path d={garc(40, 36, 27, A0, A0 + SPAN)} fill="none" stroke="var(--lead)" strokeWidth={3} />
        {ticks}
        {has && frac > 0.002 && (
          <path d={garc(40, 36, 27, A0, end)} fill="none" stroke={stroke} strokeWidth={3}
            style={{ filter: "drop-shadow(0 0 3px color-mix(in srgb, var(--halo) 45%, transparent))" }} />
        )}
        {has && <circle cx={bx} cy={by} r={2.6} fill={stroke} />}
      </svg>
      <div className="absolute inset-x-0 font-sans font-light text-halo whitespace-nowrap leading-none"
        style={{ top: size * 0.3, fontSize: Math.round(size * (String(has ? display ?? Math.round(value as number) : "—").length > 3 ? 0.24 : 0.31)) }}>
        {has ? display ?? Math.round(value as number) : "—"}
        {unit && <small className="ml-0.5 text-[13px] font-normal text-ash">{unit}</small>}
      </div>
      {label && <div className="mt-0.5 text-[12.5px] font-semibold text-ash whitespace-nowrap truncate">{label}</div>}
      {delta && <div className="font-mono text-[12px] text-pewter whitespace-nowrap">{delta}</div>}
    </div>
  );
}

/* ── IndexRow — one row of a ranked index list ──
 * [rank tick][mono code][name][mono readout]. No pills, no dividers:
 * spacing separates rows. rank 0 is the brightest. */

export function IndexRow({
  rank = 2,
  code,
  name,
  readout,
  alarm = false,
  className,
}: {
  rank?: 0 | 1 | 2;
  code?: ReactNode;
  name: ReactNode;
  readout?: ReactNode;
  /** The readout is a failure: it turns flare (the value only, never the row). */
  alarm?: boolean;
  className?: string;
}) {
  const tick = rank === 0
    ? { height: 16, background: "var(--halo)", boxShadow: "0 0 6px color-mix(in srgb, var(--halo) 45%, transparent)" }
    : rank === 1 ? { height: 11, background: "var(--ash)" } : { height: 7, background: "var(--slate)" };
  return (
    <div className={cn("grid items-center gap-x-2 min-h-[28px] min-w-0", className)} style={{ gridTemplateColumns: code !== undefined ? "10px 30px minmax(0,1fr) auto" : "10px minmax(0,1fr) auto" }}>
      <span aria-hidden className="block w-[3px] rounded-[1px]" style={tick} />
      {code !== undefined && <span className={cn("font-mono text-[12px]", rank === 0 ? "text-halo" : "text-ash")}>{code}</span>}
      {/* The name wraps rather than clip: a ranked row's words are read whole at any width (Pulse ISA F67, wave 9 at 390). */}
      <span className={cn("min-w-0 leading-snug [overflow-wrap:anywhere]", rank === 0 ? "text-[15.5px] font-bold text-halo" : rank === 1 ? "text-[15px] font-semibold text-bone" : "text-[14px] font-medium text-ash")}>{name}</span>
      {readout !== undefined ? <span className={cn("font-mono text-[12.5px] whitespace-nowrap", alarm ? "text-flare" : "text-ash")}>{readout}</span> : <span />}
    </div>
  );
}

/* ── TabBar — text tabs; current is chartreuse with a 2 px underline ── */

export interface TabSpec<T extends string = string> {
  id: T;
  label: ReactNode;
  icon?: LucideIcon;
  dim?: Dim;
  /** Small hint rendered after the label (count, keyboard number). */
  hint?: ReactNode;
  /** A named group: the first tab of a group is preceded by a separator carrying the group name. */
  group?: string;
}

export function TabBar<T extends string>({
  tabs,
  active,
  onChange,
  right,
  className,
}: {
  tabs: TabSpec<T>[];
  active: T;
  onChange: (id: T) => void;
  /** Extra content pinned to the right of the row. */
  right?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-end gap-x-5 gap-y-1 flex-wrap border-b border-[color:var(--line-1)] min-w-0", className)} role="tablist">
      {tabs.map(({ id, label, icon: Icon, dim, hint, group }, i) => {
        const isActive = active === id;
        const opensGroup = group != null && tabs[i - 1]?.group !== group;
        return (
          <Fragment key={id}>
          {opensGroup && (
            <span role="presentation" data-tab-group={group} className="flex items-center gap-2 self-center pb-1 pl-1 font-mono text-[12px] font-semibold text-pewter whitespace-nowrap">
              {/* The pipe is a character, so the row reads "Activity | Dev" in text as well as to the eye. */}
              <span aria-hidden data-tab-pipe className="text-[18px] font-light leading-none">|</span>
              {group}
            </span>
          )}
          <button
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(id)}
            className={cn(
              "relative -mb-px flex items-center gap-1.5 pb-2 pt-1 font-sans whitespace-nowrap cursor-pointer border-b-2",
              isActive
                ? "text-hand text-[15px] font-bold border-[color:var(--hand)]"
                : "text-ash text-[14px] font-semibold border-transparent hover:text-halo hover:border-[color:var(--halo)]"
            )}
          >
            {dim && dim !== "blue" && dim !== "neutral" && (
              <span aria-hidden className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: DIM_COLOR[dim] }} />
            )}
            {Icon && <Icon className="w-4 h-4 shrink-0" strokeWidth={1.6} />}
            {label}
            {hint != null && <span className={cn("font-mono text-[12px] font-normal", isActive ? "text-hand opacity-80" : "text-pewter")}>{hint}</span>}
          </button>
          </Fragment>
        );
      })}
      {right && <div className="ml-auto flex items-center gap-2 pb-1.5">{right}</div>}
    </div>
  );
}

/* ── Pill — an inline tag: a bead and a word (no capsule) ── */

export function Pill({
  children,
  dim = "blue",
  className,
  title,
}: {
  children: ReactNode;
  dim?: Dim;
  className?: string;
  title?: string;
}) {
  const c = DIM_COLOR[dim];
  const quiet = dim === "blue" || dim === "neutral";
  return (
    <span
      title={title}
      className={cn("inline-flex items-center gap-1.5 text-[12.5px] font-semibold whitespace-nowrap leading-tight", className)}
      style={{ color: quiet ? "var(--ash)" : c }}
    >
      <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0" style={{ background: quiet ? "var(--pewter)" : c }} />
      {children}
    </span>
  );
}

/* ── EmptyState — consistent nothing-here placeholder ── */

export function EmptyState({
  icon: Icon,
  title,
  hint,
  className,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center justify-center text-center gap-2 py-12", className)}>
      {Icon && <Icon className="w-7 h-7 text-pewter" strokeWidth={1.4} />}
      <div className="text-ash font-semibold">{title}</div>
      {hint && <div className="text-[13px] text-pewter max-w-md">{hint}</div>}
    </div>
  );
}
