"use client";

// One theme in the gallery (ThemeISA HALO-19), drawn entirely in that theme's own colours: its room with the
// Holotable horizon and floor, a lit glass panel holding its name in primary text and its blurb in secondary
// text, its accent as a live bar ending in the alarm colour, and its eight chart series along the foot. The
// colours are the palette's own values from themes.ts, so the card looks the same whatever theme the page wears.
import { Check } from "lucide-react";
import { withAlpha, type Mode, type Theme } from "@/lib/themes";
import { cn } from "@/lib/utils";

type Props = {
  theme: Theme;
  mode: Mode;
  blurb?: string;
  selected: boolean;
  /** This card's theme is the one on the page right now as a preview. */
  previewed?: boolean;
  focusable: boolean;
  compact?: boolean;
  /** Grid columns this card spans (a card on a short last row widens to fill it). */
  span?: number;
  onPick: () => void;
  onPreview: () => void;
};

export function ThemeCard({ theme, mode, blurb, selected, previewed = false, focusable, compact = false, span = 1, onPick, onPreview }: Props) {
  const p = theme[mode];
  const h = compact ? 92 : 126;
  const horizon = compact ? 66 : 94;
  return (
    <div
      role="option"
      aria-selected={selected}
      tabIndex={focusable ? 0 : -1}
      data-theme-card={theme.id}
      style={span > 1 ? { gridColumn: `span ${span} / span ${span}` } : undefined}
      title={blurb ? `${theme.name} · ${blurb}` : theme.name}
      onClick={onPick}
      onPointerEnter={(e) => { if (e.pointerType === "mouse") onPreview(); }}
      onFocus={onPreview}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(); } }}
      className={cn(
        "group relative block w-full cursor-pointer select-none rounded-[10px] outline-none transition-transform duration-150",
        "hover:-translate-y-0.5 focus-visible:-translate-y-0.5",
        "ring-offset-2 ring-offset-[color:var(--abyss)] focus-visible:ring-2 focus-visible:ring-[color:var(--halo)]",
        selected ? "ring-2 ring-[color:var(--hand)]" : previewed && "ring-2 ring-[color:var(--halo)] -translate-y-0.5",
      )}
    >
      <div
        className="relative overflow-hidden rounded-[10px]"
        style={{
          height: h,
          background: `linear-gradient(180deg, ${p.midnight} 0%, ${p.abyss} 100%)`,
          border: `1px solid ${withAlpha(p.slate, 0.9)}`,
          boxShadow: `inset 0 1px 0 ${withAlpha(p.glow, 0.35)}`,
        }}
      >
        {/* The room: a sharp horizon line (no glow) and a still perspective floor, as Pulse draws it. */}
        <div aria-hidden className="absolute inset-x-0" style={{ top: horizon, height: 1, background: `linear-gradient(90deg, transparent 0%, ${p.glow} 16%, ${p.glow} 84%, transparent 100%)` }} />
        <div aria-hidden className="absolute inset-x-0 overflow-hidden" style={{ top: horizon + 1, bottom: 5 }}>
          <div
            className="absolute left-[-50%] right-[-50%] top-0 bottom-[-40%] origin-top"
            style={{
              transform: "perspective(70px) rotateX(52deg)",
              backgroundImage: `linear-gradient(90deg, ${withAlpha(p.glow, 0.2)} 1px, transparent 1px), linear-gradient(0deg, ${withAlpha(p.glow, 0.16)} 1px, transparent 1px)`,
              backgroundSize: "14px 100%, 100% 9px",
            }}
          />
        </div>

        {/* A glass panel: name in primary text, blurb in secondary, the accent as a live bar ending in an alarm. */}
        <div
          className={cn("absolute left-2 right-2 top-2 rounded-[6px]", compact ? "px-2" : "px-2.5")}
          style={{
            paddingTop: compact ? 6 : 8,
            paddingBottom: compact ? 6 : 8,
            background: withAlpha(p.navy, 0.92),
            border: `1px solid ${withAlpha(p.slate, 0.75)}`,
            boxShadow: `inset 0 1px 0 ${withAlpha(p.glow, 0.45)}`,
          }}
        >
          <div className="flex items-baseline gap-2 min-w-0">
            <span className={cn("font-semibold truncate", compact ? "text-[12px] leading-4 tracking-[0.01em]" : "text-[14px] leading-[18px]")} style={{ color: p.halo }}>
              {theme.name}
            </span>
          </div>
          {!compact && (
            <div className="text-[11px] leading-[14px] line-clamp-2 h-[28px] mt-0.5" style={{ color: p.ash }}>
              {blurb ?? (mode === "dark" ? "Dark" : "Light")}
            </div>
          )}
          <div className="flex items-center gap-1.5" style={{ marginTop: compact ? 5 : 7 }}>
            <span className="relative block h-[3px] flex-1 rounded-full overflow-hidden" style={{ background: p.lead }}>
              <span className="absolute inset-y-0 left-0 w-[62%] rounded-full" style={{ background: p.hand }} />
            </span>
            <span className="block w-[5px] h-[5px] rounded-full" style={{ background: p.flare }} />
          </div>
        </div>

        {/* The eight chart series, edge to edge along the foot. */}
        <div aria-hidden className="absolute inset-x-0 bottom-0 flex h-[5px]">
          {p.series.map((c, i) => <span key={i} className="flex-1" style={{ background: c }} />)}
        </div>

        {selected && (
          <span
            aria-hidden
            className="absolute right-1.5 flex items-center justify-center w-[18px] h-[18px] rounded-full"
            style={{ bottom: compact ? 10 : 12, background: p.hand, color: p.abyss }}
          >
            <Check className="w-3 h-3" strokeWidth={3} />
          </span>
        )}
      </div>
    </div>
  );
}
