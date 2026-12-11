"use client";

// The theme gallery (ThemeISA HALO-19): every theme as a card in its own colours, in named groups, with dark
// and light one tap apart. Pointer or arrow keys over a card preview it on the whole page (the host decides
// how); Enter, Space or a click picks it. Arrow keys move through the grid as laid out, across groups.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Moon, Sun } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Mode, Theme } from "@/lib/themes";
import { balancedColumns, lastRowSpan, stepInGrid, type Step } from "@/lib/theme-preview";
import { ThemeCard } from "./ThemeCard";
import { BackdropSlider } from "./BackdropSlider";

export type GallerySection = { id: string; name: string; items: { theme: Theme; blurb?: string }[] };

type Props = {
  sections: readonly GallerySection[];
  current: string;
  /** The theme being previewed on the page, when it is not the current one. */
  previewing?: string | null;
  mode: Mode;
  variant: "popover" | "inline";
  onPick: (id: string) => void;
  onPreview: (id: string) => void;
  onMode: (m: Mode) => void;
};

/** The narrowest a card may be in the popover, and the gap between cards (gap-2.5). */
const CARD_MIN = 168;
const GAP = 10;

const KEYS: Record<string, Step> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down", Home: "home", End: "end" };

export function ThemeGallery({ sections, current, previewing, mode, variant, onPick, onPreview, onMode }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const flat = sections.flatMap((s) => s.items.map((i) => i.theme.id));
  const [focusId, setFocusId] = useState(current);
  const inline = variant === "inline";
  const total = flat.length;
  const nameOf = (id: string) => sections.flatMap((s) => s.items).find((i) => i.theme.id === id)?.theme.name ?? id;
  const currentName = nameOf(current);
  const previewName = previewing && previewing !== current ? nameOf(previewing) : null;
  // How many cards fit across: two on a phone, else as many as the popover's width holds at CARD_MIN.
  const [room, setRoom] = useState(inline ? 2 : 4);
  useEffect(() => {
    if (inline || !list.current) return;
    const el = list.current;
    const fit = () => {
      const w = el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft) - parseFloat(getComputedStyle(el).paddingRight);
      if (w > 0) setRoom(Math.max(1, Math.floor((w + GAP) / (CARD_MIN + GAP))));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [inline]);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = KEYS[e.key];
    if (!step || !list.current) return;
    const cards = [...list.current.querySelectorAll<HTMLElement>("[data-theme-card]")];
    const from = cards.findIndex((c) => c === document.activeElement);
    const boxes = cards.map((c) => { const r = c.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    const to = stepInGrid(boxes, from < 0 ? Math.max(0, flat.indexOf(focusId)) : from, step);
    if (to < 0) return;
    e.preventDefault();
    const el = cards[to]!;
    const id = el.dataset.themeCard ?? focusId;
    setFocusId(id);
    // Preview here, not only from the card's focus event: a window without system focus fires none.
    onPreview(id);
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "nearest" });
  };

  return (
    <div className="flex flex-col min-h-0" data-theme-gallery={variant}>
      <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0", inline ? "pb-2.5" : "px-4 pt-3.5 pb-3 border-b border-[color:var(--line-1)]")}>
        <div className="min-w-0">
          <div className="font-mono text-[11px] uppercase tracking-[0.16em] text-pewter">{previewName ? "Previewing" : `Theme · ${total}`}</div>
          <div className="text-[16px] leading-5 font-semibold text-halo truncate" aria-live="polite">{previewName ?? currentName}</div>
        </div>
        <div className="ml-auto flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
        <BackdropSlider />
        <div className="flex gap-0.5 p-0.5 rounded-md border border-[color:var(--line-2)]" role="group" aria-label="Brightness">
          {(["dark", "light"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onMode(m)}
              aria-pressed={mode === m}
              className={cn(
                "flex items-center justify-center gap-1.5 px-2.5 py-1 rounded text-[13px] font-semibold transition-colors",
                mode === m ? "bg-[color:var(--surface-3)] text-halo" : "text-ash hover:text-halo",
              )}
            >
              {m === "dark" ? <Moon className="w-3.5 h-3.5" strokeWidth={1.6} /> : <Sun className="w-3.5 h-3.5" strokeWidth={1.6} />}
              {m === "dark" ? "Dark" : "Light"}
            </button>
          ))}
        </div>
        </div>
      </div>

      <div
        ref={list}
        role="listbox"
        aria-label="Themes"
        onKeyDown={onKey}
        className={cn("overflow-y-auto overscroll-contain min-h-0", inline ? "max-h-[56vh] -mx-1 px-1 pb-1" : "px-4 pt-1 pb-4")}
      >
        {sections.map((s) => {
          const cols = balancedColumns(s.items.length, room);
          const span = lastRowSpan(s.items.length, cols);
          const lastRowFrom = s.items.length - (s.items.length % cols || cols);
          return (
          <section key={s.id} role="group" aria-labelledby={`theme-group-${variant}-${s.id}`} className="pt-3">
            <h3 id={`theme-group-${variant}-${s.id}`} className="flex items-baseline gap-2 mb-2 font-mono text-[11px] uppercase tracking-[0.16em] text-ash">
              {s.name}
              <span className="text-pewter">{s.items.length}</span>
              <span aria-hidden className="flex-1 h-px self-center bg-[color:var(--line-1)]" />
            </h3>
            <div className="grid gap-2.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
              {s.items.map(({ theme, blurb }, i) => (
                <ThemeCard
                  key={theme.id}
                  theme={theme}
                  mode={mode}
                  blurb={blurb}
                  compact={inline}
                  span={i >= lastRowFrom ? span : 1}
                  selected={theme.id === current}
                  previewed={theme.id === previewing}
                  focusable={theme.id === focusId}
                  onPick={() => onPick(theme.id)}
                  onPreview={() => { setFocusId(theme.id); onPreview(theme.id); }}
                />
              ))}
            </div>
          </section>
          );
        })}
      </div>

      {!inline && (
        <div className="shrink-0 px-4 py-2.5 border-t border-[color:var(--line-1)] font-mono text-[11px] text-pewter flex flex-wrap gap-x-4 gap-y-1">
          <span>hover or arrows preview</span>
          <span>enter picks</span>
          <span>esc keeps {currentName}</span>
        </div>
      )}
    </div>
  );
}
