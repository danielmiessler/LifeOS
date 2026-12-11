"use client";

/**
 * A row's actions on Today (Pulse ISA ISC-1395): right-click the row, or press its ⋯ button, and a small menu opens where
 * he pointed. It closes on a choice, a click elsewhere, Escape or a scroll. The row itself decides what it offers.
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";

export interface RowAction { id: string; label: string; tone?: "plain" | "danger"; run: () => void }

export function RowMenu({ actions, label, children, className }: { actions: RowAction[]; label: string; children: ReactNode; className?: string }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const menu = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const down = (e: PointerEvent) => { if (!menu.current?.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("pointerdown", down);
    document.addEventListener("keydown", key);
    window.addEventListener("scroll", close, true);
    return () => { document.removeEventListener("pointerdown", down); document.removeEventListener("keydown", key); window.removeEventListener("scroll", close, true); };
  }, [at]);
  if (actions.length === 0) return <>{children}</>;
  const open = (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    // kept on screen: the menu is about 200 px wide and 40 px a row
    setAt({ x: Math.min(e.clientX, window.innerWidth - 216), y: Math.min(e.clientY, window.innerHeight - 16 - actions.length * 40) });
  };
  return (
    <div data-row-menu onContextMenu={open} className={"group/row relative min-w-0 [@media(hover:none)]:pr-7 " + (className ?? "")}>
      {children}
      {/* Shown on hover or focus and hidden by opacity, never by display, so a keyboard can reach it. Where nothing can
          hover (a phone) it is always shown, with room made for it: there is no right-click there. */}
      <button type="button" data-row-menu-open aria-label={"Actions for " + label} aria-haspopup="menu" onClick={open}
        className="absolute right-0 top-1/2 -translate-y-1/2 inline-flex opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 items-center justify-center w-6 h-6 rounded cursor-pointer text-ash hover:text-halo"
        style={{ background: "var(--midnight)", boxShadow: "inset 0 0 0 1px var(--line-2)" }}>
        <MoreHorizontal className="w-4 h-4" strokeWidth={1.8} />
      </button>
      {at && typeof document !== "undefined" && createPortal(
        <div ref={menu} role="menu" aria-label={"Actions for " + label} data-row-menu-list
          className="fixed z-[80] min-w-[200px] rounded-md p-1 flex flex-col"
          style={{ left: at.x, top: at.y, background: "var(--midnight)", boxShadow: "inset 0 0 0 1px var(--line-3), 0 18px 40px -12px color-mix(in srgb, black 80%, transparent)" }}>
          {actions.map((a) => (
            <button key={a.id} type="button" role="menuitem" data-action={a.id} onClick={() => { setAt(null); a.run(); }}
              className={"text-left rounded px-2.5 py-2 text-[13.5px] font-semibold cursor-pointer hover:bg-[color:var(--navy)] " + (a.tone === "danger" ? "text-[color:var(--flare)]" : "text-bone")}>
              {a.label}
            </button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}
