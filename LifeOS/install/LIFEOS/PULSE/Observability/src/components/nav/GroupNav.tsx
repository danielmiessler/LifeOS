"use client";

// The grouped nav (Pulse ISA F47, superseding ThemeISA HALO-3's every-destination-as-text rows).
//
// Six groups named for what they are for, each with an icon. A group is a disclosure button: a click or tap opens
// its panel over the page (nothing below moves), listing every page in the group with its icon and a plain line.
// Nothing opens on hover. Above the groups sits the most-used bar (Pulse ISA F50, ./TopBar): the pages a person opens
// most are one click away; every page anywhere is two. Each panel row carries a pin that puts its page on that bar.
//
// Keyboard: Tab reaches every group button; ArrowDown (or Enter, Space) opens one and ArrowDown moves into it;
// arrows move inside an open panel, Home and End jump to its ends; ArrowLeft and ArrowRight move between groups on
// the bar; Escape closes the panel and returns focus to its button. Focus leaving a group closes its panel.
//
// The lit page and group carry their final colour the moment the route changes: no colour transition anywhere in
// the nav (ISC-829), and panel links are the nav's tabs (2 px underline, aria-current).
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import Link from "next/link";
import { ChevronDown, Pin } from "lucide-react";
import { cn } from "@/lib/utils";
import { currentNavItem, navLabel, type NavGroup, type NavGroupId, type NavItem } from "@/lib/palette/nav-manifest";
import { OFF_BAR, TopBar, hiddenEntries, moved, topBarEntries, useNavBar } from "./TopBar";

/** The group holding this path's page, and the page; both undefined off the map. */
export function locate(pathname: string, groups: NavGroup[]): { group?: NavGroup; item?: NavItem } {
  const item = currentNavItem(pathname, groups.flatMap((g) => g.items));
  return { item, group: item ? groups.find((g) => g.items.includes(item)) : undefined };
}

const panelId = (id: NavGroupId) => "pulse-nav-panel-" + id;

/** Sets a group's series colour as --accent for everything drawn inside it. */
const accentVar = (accent: string): CSSProperties => ({ "--accent": accent }) as CSSProperties;

/** Focusable links inside a panel, in DOM order. */
const linksIn = (el: HTMLElement | null): HTMLAnchorElement[] => (el ? [...el.querySelectorAll<HTMLAnchorElement>("a[href]")] : []);

function PanelLink({ item, current, pinned, onPin }: { item: NavItem; current: boolean; pinned: boolean; onPin: (href: string, pinned: boolean) => void }) {
  const Icon = item.icon;
  const name = navLabel(item.label);
  return (
    <li className="relative group/row">
      <Link
        href={item.href}
        aria-current={current ? "page" : undefined}
        className={cn(
          // Rows are even, grown only by their own text: 48 px on a phone (a 44 px tap and then some), so a ten-page
          // group fits under the grid on a 390 x 844 screen; 60 px from sm up.
          "group/link flex items-center gap-2.5 min-h-[48px] pl-2.5 pr-12 py-1 sm:gap-3 sm:min-h-[60px] sm:pl-3 sm:py-2 rounded-md border-b-2 outline-none",
          "focus-visible:ring-2 focus-visible:ring-[color:var(--halo)] focus-visible:ring-offset-0",
          current
            ? "text-hand border-[color:var(--hand)] bg-[color:color-mix(in_srgb,var(--hand)_7%,transparent)]"
            : "text-bone border-transparent hover:bg-surface-3 focus-visible:bg-surface-3",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "grid place-items-center w-7 h-7 sm:w-8 sm:h-8 shrink-0 rounded-md border",
            current ? "border-[color:var(--hand)] text-hand" : "text-[color:var(--accent)] border-[color:color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--accent)_9%,transparent)]",
          )}
        >
          <Icon className="w-4 h-4" strokeWidth={1.7} />
        </span>
        <span className="min-w-0 flex flex-col">
          <span className={cn("text-[15px] leading-5", current ? "font-bold" : "font-semibold group-hover/link:text-halo")}>{navLabel(item.label)}</span>
          <span className="text-[13px] leading-[17px] sm:leading-[18px] font-medium text-ash">{item.description}</span>
        </span>
      </Link>
      {/* Pin: puts this page on the most-used bar ahead of the ranked ones (ISC-928). Shown on a phone always, on a laptop
          when pinned or when the row is hovered or focused; a button, so it is never a hover-opened menu. */}
      {!OFF_BAR.has(item.href) && <button
        type="button"
        aria-pressed={pinned}
        aria-label={(pinned ? "Unpin " : "Pin ") + name + (pinned ? " from" : " to") + " the most-used bar"}
        title={pinned ? "Unpin from the top bar" : "Pin to the top bar"}
        onClick={() => onPin(item.href, !pinned)}
        className={cn(
          "absolute right-1 top-1/2 -translate-y-1/2 grid place-items-center w-11 h-11 rounded-md outline-none",
          "focus-visible:ring-2 focus-visible:ring-[color:var(--halo)] hover:bg-surface-3",
          pinned ? "text-[color:var(--accent)]" : "text-pewter sm:opacity-0 sm:group-hover/row:opacity-100 sm:focus-visible:opacity-100",
        )}
      >
        <Pin aria-hidden className="w-4 h-4" strokeWidth={1.8} fill={pinned ? "currentColor" : "none"} />
      </button>}
    </li>
  );
}

export function GroupNav({ groups, pathname }: { groups: NavGroup[]; pathname: string }) {
  const [open, setOpen] = useState<NavGroupId | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<NavGroupId, HTMLButtonElement>());
  const panels = useRef(new Map<NavGroupId, HTMLDivElement>());
  /** Which end of a panel to focus once it has rendered open (ArrowDown or ArrowUp on its button). */
  const pendingFocus = useRef<"first" | "last" | null>(null);
  const { group: here, item: page } = locate(pathname, groups);
  const { bar, setPin, setOrder, setHidden } = useNavBar(page?.href);
  const top = topBarEntries(bar, groups);
  const removed = hiddenEntries(bar, groups);
  const moveTop = (i: number, delta: number) => setOrder(moved(top.map((e) => e.item.href), i, delta));
  const pins = new Set(bar.pins);

  // A route change closes whatever was open.
  useEffect(() => setOpen(null), [pathname]);

  // The open panel stops at the bottom of the screen (less a margin), measured when it opens.
  const [maxHeight, setMaxHeight] = useState<number | null>(null);
  useEffect(() => {
    if (!open) return setMaxHeight(null);
    const top = panels.current.get(open)?.getBoundingClientRect().top ?? 0;
    setMaxHeight(Math.max(160, Math.floor(window.innerHeight - top - 8)));
  }, [open]);

  // Whether the open panel has pages below its fold: a fade with a chevron says so until it is scrolled to the end.
  const [moreBelow, setMoreBelow] = useState(false);
  const measureCue = useCallback((box: HTMLElement) => setMoreBelow(box.scrollHeight - box.scrollTop - box.clientHeight > 4), []);
  useEffect(() => {
    const box = open ? panels.current.get(open)?.firstElementChild : null;
    if (box instanceof HTMLElement) measureCue(box);
    else setMoreBelow(false);
  }, [open, maxHeight, measureCue]);

  useEffect(() => {
    if (!open || !pendingFocus.current) return;
    const links = linksIn(panels.current.get(open) ?? null);
    (pendingFocus.current === "first" ? links[0] : links[links.length - 1])?.focus();
    pendingFocus.current = null;
  }, [open]);

  const close = useCallback((refocus: boolean) => {
    setOpen((was) => {
      if (was && refocus) buttons.current.get(was)?.focus();
      return null;
    });
  }, []);

  // While a panel is open: Escape closes it from anywhere, a press outside the nav closes it, and so does scrolling the page.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    };
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close(false);
    };
    // Scrolling the page away from an open panel closes it, so it never hangs half off screen (the header only sticks
    // from lg up). A small nudge (under 48 px) leaves it open.
    const y0 = window.scrollY;
    const onScroll = () => {
      if (Math.abs(window.scrollY - y0) > 48) close(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", onScroll);
    };
  }, [open, close]);

  const onButtonKey = (e: ReactKeyboardEvent<HTMLButtonElement>, id: NavGroupId) => {
    const ids = groups.map((g) => g.id);
    const at = ids.indexOf(id);
    const move = (to: number) => {
      e.preventDefault();
      buttons.current.get(ids[(to + ids.length) % ids.length]!)?.focus();
    };
    if (e.key === "ArrowRight") move(at + 1);
    else if (e.key === "ArrowLeft") move(at - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(ids.length - 1);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const end = e.key === "ArrowDown" ? "first" : "last";
      if (open === id) {
        const links = linksIn(panels.current.get(id) ?? null);
        (end === "first" ? links[0] : links[links.length - 1])?.focus();
      } else {
        pendingFocus.current = end;
        setOpen(id);
      }
    }
  };

  const onPanelKey = (e: ReactKeyboardEvent<HTMLDivElement>, id: NavGroupId) => {
    const links = linksIn(panels.current.get(id) ?? null);
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (at < 0 || links.length === 0) return;
    const to =
      e.key === "ArrowDown" || e.key === "ArrowRight" ? (at + 1) % links.length
      : e.key === "ArrowUp" || e.key === "ArrowLeft" ? (at - 1 + links.length) % links.length
      : e.key === "Home" ? 0
      : e.key === "End" ? links.length - 1
      : -1;
    if (to < 0) return;
    e.preventDefault();
    links[to]!.focus();
  };

  return (
    <div ref={rootRef} className="relative pb-2.5">
      <TopBar entries={top} currentHref={page?.href} removed={removed} onMove={moveTop} onHide={setHidden} onReorder={setOrder} />
      <nav aria-label="Pulse" className="relative">
        <ul className="grid grid-cols-3 gap-1.5 sm:flex sm:flex-wrap sm:gap-1">
          {groups.map((g) => {
            const Icon = g.icon;
            const lit = here?.id === g.id;
            const isOpen = open === g.id;
            return (
              <li
                key={g.id}
                className="min-w-0"
                style={accentVar(g.accent)}
                onBlur={(e) => {
                  // Focus leaving this group (Tab past its last page, or onto another group) closes its panel.
                  if (isOpen && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) setOpen(null);
                }}
              >
                <button
                  type="button"
                  ref={(el) => {
                    if (el) buttons.current.set(g.id, el);
                    else buttons.current.delete(g.id);
                  }}
                  aria-expanded={isOpen}
                  aria-controls={panelId(g.id)}
                  aria-current={lit ? "true" : undefined}
                  aria-label={g.label + ", " + g.items.length + " pages" + (lit && page ? ", you are on " + navLabel(page.label) : "")}
                  onClick={() => setOpen(isOpen ? null : g.id)}
                  onKeyDown={(e) => onButtonKey(e, g.id)}
                  className={cn(
                    // On a phone three groups share a row, so the padding and gap are a little tighter there: the longest
                    // name ("Knowledge") keeps clear of its pill's edge at 390 (Pulse ISA F67, wave 9).
                    "w-full flex items-center gap-1 sm:gap-2 rounded-md border outline-none",
                    "min-h-[52px] px-1.5 sm:min-h-[44px] sm:px-3",
                    "focus-visible:ring-2 focus-visible:ring-[color:var(--halo)]",
                    lit ? "border-[color:color-mix(in_srgb,var(--hand)_45%,transparent)]" : isOpen ? "border-[color:color-mix(in_srgb,var(--accent)_75%,transparent)]" : "border-[color:color-mix(in_srgb,var(--accent)_28%,transparent)]",
                    isOpen ? "bg-surface-3" : lit ? "bg-[color:color-mix(in_srgb,var(--hand)_6%,transparent)]" : "hover:bg-surface-2",
                    lit ? "text-hand" : "text-bone hover:text-halo",
                  )}
                >
                  <Icon aria-hidden className={cn("w-[18px] h-[18px] shrink-0", lit ? "text-hand" : "text-[color:var(--accent)]")} strokeWidth={1.7} />
                  <span className="min-w-0 flex flex-col items-start text-left sm:flex-row sm:items-baseline sm:gap-2">
                    <span className={cn("text-[13.5px] sm:text-[15px] leading-5 whitespace-nowrap", lit ? "font-bold" : "font-semibold")}>{g.label}</span>
                    {/* Under the name on a phone and beside it below a laptop: where you are, or how many pages wait inside. The page name
                        keeps one line, never broken inside a word: a phone sets it a touch tighter so the longest
                        ("Performance") fits its third of the row, and an ellipsis is only the last resort (Pulse ISA F67,
                        wave 9 round 2). */}
                    {lit && page ? (
                      <span className="text-[12px] sm:text-[12.5px] max-sm:tracking-[-0.025em] leading-4 font-semibold text-hand max-w-full whitespace-nowrap truncate lg:hidden">{navLabel(page.label)}</span>
                    ) : (
                      <span className="font-mono text-[12px] leading-4 text-pewter sm:hidden">{g.items.length} pages</span>
                    )}
                    <span className="hidden sm:inline font-mono text-[12px] leading-4 text-pewter max-lg:hidden">{g.items.length}</span>
                  </span>
                  <ChevronDown aria-hidden className={cn("ml-auto w-4 h-4 shrink-0 text-pewter max-sm:hidden", isOpen && "rotate-180 text-halo")} strokeWidth={1.7} />
                </button>

                {/* The panel lies over the page: absolute, so opening it moves nothing (ISC-824). */}
                <div
                  id={panelId(g.id)}
                  ref={(el) => {
                    if (el) panels.current.set(g.id, el);
                    else panels.current.delete(g.id);
                  }}
                  hidden={!isOpen}
                  onKeyDown={(e) => onPanelKey(e, g.id)}
                  className="absolute left-0 right-0 top-full z-50 mt-1.5"
                >
                  {/* Never taller than the screen below it: on a short screen the panel scrolls inside itself, and its
                      scroll never hands over to the page (overscroll-contain). */}
                  <div
                    className="rounded-lg border border-[color:color-mix(in_srgb,var(--accent)_50%,transparent)] bg-midnight shadow-[0_24px_60px_-12px_rgba(0,0,0,0.7)] px-1.5 py-2 sm:px-4 sm:py-4 overflow-y-auto overscroll-contain"
                    style={isOpen && maxHeight ? { maxHeight } : undefined}
                    onScroll={(e) => isOpen && measureCue(e.currentTarget)}
                  >
                    <div className="flex items-baseline gap-3 px-2.5 pb-2 mb-1 sm:px-3 sm:pb-3 sm:mb-2 border-b border-line-1">
                      <Icon aria-hidden className="self-center w-5 h-5 shrink-0 text-[color:var(--accent)]" strokeWidth={1.6} />
                      <span className="text-[17px] leading-6 font-bold text-halo">{g.label}</span>
                      <span className="text-[13px] leading-5 text-ash min-w-0 truncate" title={g.blurb}>{g.blurb}</span>
                      <span className="ml-auto hidden sm:inline font-mono text-[12px] text-pewter whitespace-nowrap">esc to close</span>
                    </div>
                    <ul className="flex flex-col gap-0.5 sm:gap-1 sm:grid sm:grid-cols-2 lg:grid-cols-3">
                      {g.items.map((item) => (
                        <PanelLink key={item.href} item={item} current={page?.href === item.href} pinned={pins.has(item.href)} onPin={setPin} />
                      ))}
                    </ul>
                    {/* The scroll cue: pinned to the panel's bottom edge over the last rows, taking no room of its own
                        (its negative top margin cancels its height), and gone once the panel is scrolled to the end. */}
                    {isOpen && moreBelow && (
                      <div
                        aria-hidden
                        data-scroll-cue
                        className="sticky -bottom-2 -mt-14 h-14 pointer-events-none flex items-end justify-center pb-0.5 bg-gradient-to-t from-midnight via-[color:color-mix(in_srgb,var(--midnight)_80%,transparent)] to-transparent"
                      >
                        <ChevronDown className="w-5 h-5 text-[color:var(--accent)]" strokeWidth={2} />
                      </div>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </nav>

    </div>
  );
}
