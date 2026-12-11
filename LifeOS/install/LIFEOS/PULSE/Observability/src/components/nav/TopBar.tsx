"use client";

// The most-used bar (Pulse ISA F50): the pages a person opens most, one click away on every page, on top of the six
// groups. The ranking lives on the Pulse server (modules/nav-use.ts) so the laptop and the phone draw the same bar;
// slots hold their place there, pins lead. This file draws it and keeps it current.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Pencil, Pin, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { defaultTopHrefs, navLabel, pinnedNav, type NavGroup, type NavItem } from "@/lib/palette/nav-manifest";

/** Agents has its own place on the right of the header on every page, so it never takes a slot here (ISC-932). */
export const OFF_BAR: ReadonlySet<string> = new Set([pinnedNav.href]);

export const TOP_SLOTS = 8;
/** At 390 a row of six 44 px targets fits with room to breathe; seven and eight show from sm up. */
export const PHONE_SLOTS = 6;

/** order and hidden are the person's own edits to the bar (ISC-1201, ISC-1202); an older server leaves them out. */
export interface NavBar { pins: string[]; slots: string[]; order?: string[]; hidden?: string[] }
export interface TopEntry { item: NavItem; accent: string; pinned: boolean }

/**
 * Pins, then ranked slots, then defaults, keeping only pages the (module-filtered) groups still list. Every pin shows
 * and n more pages follow it: a pin adds to the bar and never pushes a ranked page off (ISC-1187), so on a laptop a
 * long bar wraps onto a second row.
 */
export function topBarEntries(bar: NavBar, groups: NavGroup[], n = TOP_SLOTS): TopEntry[] {
  const byHref = new Map<string, { item: NavItem; accent: string }>();
  for (const g of groups) for (const item of g.items) if (!byHref.has(item.href)) byHref.set(item.href, { item, accent: g.accent });
  const pins = new Set(bar.pins);
  const hidden = new Set(bar.hidden ?? []);
  const out: TopEntry[] = [];
  const seen = new Set<string>();
  for (const href of [...bar.pins, ...bar.slots, ...defaultTopHrefs]) {
    const hit = byHref.get(href);
    if (!hit || seen.has(href) || OFF_BAR.has(href) || hidden.has(href)) continue;
    seen.add(href);
    const pinned = pins.has(href);
    if (!pinned && out.filter((e) => !e.pinned).length >= n) break;
    out.push({ ...hit, pinned });
  }
  // The person's arrangement wins (ISC-1201): pages they placed keep that order, and any page they have not placed
  // yet (a newly ranked one) follows them in its usual place. Array.sort is stable, so unplaced pages keep their order.
  const at = new Map((bar.order ?? []).map((h, i) => [h, i] as const));
  return out.sort((a, b) => (at.get(a.item.href) ?? Infinity) - (at.get(b.item.href) ?? Infinity));
}

/** The pages the person took off the bar that are still in the nav, so edit mode can offer them back (ISC-1202). */
export function hiddenEntries(bar: NavBar, groups: NavGroup[]): TopEntry[] {
  const out: TopEntry[] = [];
  for (const href of bar.hidden ?? []) {
    for (const g of groups) {
      const item = g.items.find((i) => i.href === href);
      if (item) {
        out.push({ item, accent: g.accent, pinned: false });
        break;
      }
    }
  }
  return out;
}

/** The bar's hrefs after moving the page at index i by delta (-1 left, +1 right); unchanged at either end. */
export function moved(hrefs: string[], i: number, delta: number): string[] {
  const j = i + delta;
  if (i < 0 || i >= hrefs.length || j < 0 || j >= hrefs.length) return hrefs;
  const next = [...hrefs];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** The list after taking the item at from and dropping it at to (a drag, ISC-1203); unchanged when either is out of range. */
export function dropped<T>(list: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return list;
  const next = [...list];
  const [it] = next.splice(from, 1);
  next.splice(to, 0, it!);
  return next;
}

/**
 * Drag to reorder (ISC-1203), on pointer events so mouse, pen and touch share one path. The slot positions are measured
 * once when a drag starts and the drop slot is the nearest of those, so the live preview never makes the target jump.
 * A press that moves under 6 px stays a plain click; a real drag swallows the click that follows it, so it never opens
 * the page it started on. touch lets touch and pen drag too (Arrange mode); otherwise only a mouse drags, so a phone
 * still scrolls and taps the bar as before.
 */
function useDragReorder(count: number, onDrop: ((from: number, to: number) => void) | undefined, touch: boolean) {
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const swallowClick = useRef(false);
  const onPointerDown = useCallback(
    (e: ReactPointerEvent, from: number) => {
      if (!onDrop || e.button !== 0 || (!touch && e.pointerType !== "mouse")) return;
      if ((e.target as HTMLElement).closest("button")) return;
      const ul = listRef.current;
      if (!ul) return;
      const rects = [...ul.querySelectorAll<HTMLElement>("[data-drag-slot]")].map((el) => el.getBoundingClientRect());
      if (rects.length !== count) return;
      const x0 = e.clientX;
      const y0 = e.clientY;
      const id = e.pointerId;
      let live = false;
      let to = from;
      const nearest = (x: number, y: number) => {
        let best = from;
        let bestD = Infinity;
        rects.forEach((r, k) => {
          const dx = x - (r.left + r.width / 2);
          const dy = (y - (r.top + r.height / 2)) * 3; // rows sit far apart in distance terms, so a wrapped bar drops on the right row
          if (dx * dx + dy * dy < bestD) {
            bestD = dx * dx + dy * dy;
            best = k;
          }
        });
        return best;
      };
      const move = (ev: PointerEvent) => {
        if (ev.pointerId !== id) return;
        if (!live) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
          live = true;
        }
        ev.preventDefault();
        to = nearest(ev.clientX, ev.clientY);
        setDrag({ from, to });
      };
      const end = (ev: PointerEvent) => {
        if (ev.pointerId !== id) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        setDrag(null);
        if (!live) return;
        swallowClick.current = true;
        window.setTimeout(() => { swallowClick.current = false; }, 400);
        if (ev.type === "pointerup" && to !== from) onDrop(from, to);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", end);
      window.addEventListener("pointercancel", end);
    },
    [count, onDrop, touch],
  );
  const onClickCapture = useCallback((e: ReactMouseEvent) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);
  return { drag, listRef, onPointerDown, onClickCapture };
}

const EMPTY: NavBar = { pins: [], slots: [] };

/**
 * Only a person's visits count (ISC-931). Probes, captures and other sessions' checks load Pulse pages all the time
 * without touching them, and a script's element.click() is untrusted, so a visit counts only when the page was
 * reached by a real click, tap or key press (one in the last few seconds), or once a real one lands on it. A browser
 * with localStorage "pulse.nav.automation" set (an automated test browser) never counts.
 */
const GESTURES = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
const RECENT_MS = 3000;
let lastGestureAt = 0;
let watching = false;
function watchGestures() {
  if (watching || typeof window === "undefined") return;
  watching = true;
  for (const t of GESTURES) window.addEventListener(t, (e) => { if (e.isTrusted) lastGestureAt = Date.now(); }, { capture: true, passive: true });
}
export function countsVisits(): boolean {
  try {
    return window.localStorage.getItem("pulse.nav.automation") !== "1";
  } catch {
    return true;
  }
}

/** The bar from the server; a visit is counted when a person arrives at, or touches, a nav page. */
export function useNavBar(currentHref: string | undefined) {
  const [bar, setBar] = useState<NavBar>(EMPTY);
  const take = useCallback(async (r: Response) => {
    if (!r.ok) return;
    const b = (await r.json()) as Partial<NavBar>;
    const list = (a: unknown) => (Array.isArray(a) ? (a as string[]) : []);
    setBar({ pins: list(b.pins), slots: list(b.slots), order: list(b.order), hidden: list(b.hidden) });
  }, []);
  useEffect(() => {
    watchGestures();
    // An older Pulse server without the route keeps the defaults: the bar is a nicety, never an error.
    fetch("/api/nav/top", { cache: "no-store" }).then(take).catch(() => {});
    if (!currentHref || OFF_BAR.has(currentHref) || !countsVisits()) return;
    const count = () => {
      if (!countsVisits()) return;
      fetch("/api/nav/visit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ href: currentHref }) })
        .then(take)
        .catch(() => {});
    };
    if (Date.now() - lastGestureAt < RECENT_MS) {
      count();
      return;
    }
    const once = (e: Event) => {
      if (!e.isTrusted) return;
      stop();
      count();
    };
    const stop = () => GESTURES.forEach((t) => window.removeEventListener(t, once, { capture: true }));
    GESTURES.forEach((t) => window.addEventListener(t, once, { capture: true, passive: true }));
    return stop;
  }, [currentHref, take]);
  const setPin = useCallback(
    (href: string, pinned: boolean) => {
      fetch("/api/nav/pin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ href, pinned }) })
        .then(take)
        .catch(() => {});
    },
    [take],
  );
  const post = useCallback(
    (path: string, body: unknown) => {
      fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
        .then(take)
        .catch(() => {});
    },
    [take],
  );
  /** Draws the new order at once, then saves it; the server's answer replaces it. */
  const setOrder = useCallback(
    (hrefs: string[]) => {
      setBar((b) => ({ ...b, order: hrefs }));
      post("/api/nav/order", { hrefs });
    },
    [post],
  );
  const setHidden = useCallback(
    (href: string, hidden: boolean) => {
      setBar((b) => ({
        ...b,
        slots: hidden ? b.slots.filter((h) => h !== href) : b.slots,
        hidden: hidden ? [...(b.hidden ?? []), href] : (b.hidden ?? []).filter((h) => h !== href),
      }));
      post("/api/nav/hide", { href, hidden });
    },
    [post],
  );
  return { bar, setPin, setOrder, setHidden };
}

const accentVar = (accent: string): CSSProperties => ({ "--accent": accent }) as CSSProperties;

const ctl = cn(
  "inline-flex items-center justify-center rounded outline-none text-pewter hover:text-halo hover:bg-surface-2",
  "w-9 h-11 sm:w-7 sm:h-7 focus-visible:ring-2 focus-visible:ring-[color:var(--halo)] disabled:opacity-30 disabled:pointer-events-none",
);

/**
 * Edit mode (ISC-1201, ISC-1202): every page on the bar shows move-left, move-right and remove buttons, pages taken
 * off are listed with a button to put each back, and Done returns the bar to links. Buttons only, so it works the
 * same by click, tap or keyboard, and nothing opens on hover.
 */
function EditBar({ entries, removed, onMove, onHide, onDrop, onDone }: {
  entries: TopEntry[];
  removed: TopEntry[];
  onMove: (i: number, delta: number) => void;
  onHide: (href: string, hidden: boolean) => void;
  onDrop?: (from: number, to: number) => void;
  onDone: () => void;
}) {
  const { drag, listRef, onPointerDown, onClickCapture } = useDragReorder(entries.length, onDrop, true);
  const shown = drag ? dropped(entries, drag.from, drag.to) : entries;
  const held = drag ? entries[drag.from]?.item.href : undefined;
  return (
    <nav aria-label="Most used pages" className="mb-2">
      <ul ref={listRef} onClickCapture={onClickCapture} className={cn("flex flex-wrap items-center gap-1.5 sm:gap-1", drag && "select-none")}>
        <li className="hidden lg:flex items-center pr-2 font-mono text-[12px] leading-4 text-pewter whitespace-nowrap">{onDrop ? "Drag to arrange" : "Arrange"}</li>
        {shown.map(({ item, accent, pinned }) => {
          const i = entries.findIndex((e) => e.item.href === item.href);
          const Icon = item.icon;
          const name = navLabel(item.label);
          return (
            <li key={item.href} style={accentVar(accent)} data-edit-entry={item.href} data-drag-slot=""
              onPointerDown={(e) => onPointerDown(e, i)}
              className={cn(
                "flex items-center gap-0.5 rounded-md border border-dashed border-[color:color-mix(in_srgb,var(--accent)_45%,transparent)] pl-2 pr-0.5 h-11 sm:h-9 text-[14px] leading-5 text-bone font-semibold",
                onDrop && "cursor-grab touch-none",
                held === item.href && "cursor-grabbing opacity-60 ring-2 ring-[color:var(--halo)]",
              )}>
              <Icon aria-hidden className="w-4 h-4 shrink-0 text-[color:var(--accent)]" strokeWidth={1.7} />
              <span className="whitespace-nowrap px-1">{name}</span>
              {pinned && <Pin aria-hidden className="w-3 h-3 shrink-0 text-pewter" strokeWidth={1.8} />}
              <button type="button" className={ctl} disabled={i === 0} onClick={() => onMove(i, -1)} aria-label={"Move " + name + " left"} title="Move left">
                <ChevronLeft aria-hidden className="w-4 h-4" strokeWidth={2} />
              </button>
              <button type="button" className={ctl} disabled={i === entries.length - 1} onClick={() => onMove(i, 1)} aria-label={"Move " + name + " right"} title="Move right">
                <ChevronRight aria-hidden className="w-4 h-4" strokeWidth={2} />
              </button>
              <button type="button" className={cn(ctl, "hover:text-[color:var(--hand)]")} onClick={() => onHide(item.href, true)} aria-label={"Remove " + name + " from the most-used bar"} title="Remove from the bar">
                <X aria-hidden className="w-4 h-4" strokeWidth={2} />
              </button>
            </li>
          );
        })}
        <li>
          <button type="button" onClick={onDone}
            className="h-11 sm:h-9 px-3 rounded-md border border-[color:color-mix(in_srgb,var(--hand)_55%,transparent)] text-hand font-bold text-[14px] outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--halo)]">
            Done
          </button>
        </li>
      </ul>
      {removed.length > 0 && (
        <ul aria-label="Removed from the most-used bar" className="mt-1.5 flex flex-wrap items-center gap-1.5 sm:gap-1">
          <li className="flex items-center pr-2 font-mono text-[12px] leading-4 text-pewter whitespace-nowrap">Removed</li>
          {removed.map(({ item }) => {
            const name = navLabel(item.label);
            return (
              <li key={item.href}>
                <button type="button" onClick={() => onHide(item.href, false)} aria-label={"Put " + name + " back on the most-used bar"} title="Put back on the bar"
                  className="flex items-center gap-1 h-11 sm:h-8 px-2 rounded-md border border-dashed border-[color:var(--border,currentColor)] text-pewter hover:text-halo text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--halo)]">
                  <Plus aria-hidden className="w-3.5 h-3.5" strokeWidth={2} />
                  <span className="whitespace-nowrap">{name}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </nav>
  );
}

export function TopBar({ entries, currentHref, removed = [], onMove, onHide, onReorder }: {
  entries: TopEntry[];
  currentHref?: string;
  removed?: TopEntry[];
  onMove?: (i: number, delta: number) => void;
  onHide?: (href: string, hidden: boolean) => void;
  /** The bar's hrefs in their new order after a drag (ISC-1203). */
  onReorder?: (hrefs: string[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const editable = Boolean(onMove && onHide);
  const onDrop = useCallback(
    (from: number, to: number) => onReorder?.(dropped(entries.map((e) => e.item.href), from, to)),
    [entries, onReorder],
  );
  const dropTo = onReorder ? onDrop : undefined;
  const { drag, listRef, onPointerDown, onClickCapture } = useDragReorder(entries.length, dropTo, false);
  if (entries.length === 0 && removed.length === 0) return null;
  if (editing && onMove && onHide)
    return <EditBar entries={entries} removed={removed} onMove={onMove} onHide={onHide} onDrop={dropTo} onDone={() => setEditing(false)} />;
  const shown = drag ? dropped(entries, drag.from, drag.to) : entries;
  const held = drag ? entries[drag.from]?.item.href : undefined;
  return (
    <nav aria-label="Most used pages" className="mb-2">
      {/* On a phone the pencil takes a seventh column beside the six pages, so it never wraps onto a row of its own. */}
      <ul ref={listRef} onClickCapture={onClickCapture} className={cn("grid gap-1.5 sm:flex sm:flex-wrap sm:items-center sm:gap-1", editable ? "grid-cols-7" : "grid-cols-6", drag && "select-none")}>
        <li aria-hidden className="hidden lg:flex items-center pr-2 font-mono text-[12px] leading-4 text-pewter whitespace-nowrap">Most used</li>
        {shown.map(({ item, accent, pinned }, i) => {
          const current = currentHref === item.href;
          const Icon = item.icon;
          const name = navLabel(item.label);
          const from = entries.findIndex((e) => e.item.href === item.href);
          return (
            <li key={item.href} style={accentVar(accent)} data-drag-slot="" onPointerDown={(e) => onPointerDown(e, from)}
              className={cn("min-w-0", i >= PHONE_SLOTS && "max-sm:hidden", held === item.href && "opacity-60")}>
              <Link
                href={item.href}
                draggable={false}
                aria-current={current ? "page" : undefined}
                aria-label={name + (pinned ? ", pinned" : "")}
                title={item.description}
                className={cn(
                  "flex items-center justify-center gap-1.5 rounded-md border outline-none",
                  "h-11 sm:h-9 sm:justify-start sm:px-2.5 text-[14px] leading-5",
                  "focus-visible:ring-2 focus-visible:ring-[color:var(--halo)]",
                  current
                    ? "text-hand font-bold border-[color:color-mix(in_srgb,var(--hand)_55%,transparent)] bg-[color:color-mix(in_srgb,var(--hand)_8%,transparent)]"
                    : "text-bone font-semibold border-[color:color-mix(in_srgb,var(--accent)_22%,transparent)] hover:text-halo hover:bg-surface-2",
                )}
              >
                <Icon aria-hidden className={cn("w-[18px] h-[18px] sm:w-4 sm:h-4 shrink-0", !current && "text-[color:var(--accent)]")} strokeWidth={1.7} />
                <span className="max-sm:sr-only whitespace-nowrap">{name}</span>
                {pinned && <Pin aria-hidden className="max-sm:hidden w-3 h-3 shrink-0 text-pewter" strokeWidth={1.8} />}
              </Link>
            </li>
          );
        })}
        {/* One pencil at the end of the row at every width, so a phone has no Arrange label on a row of its own. */}
        {editable && (
          <li className="flex justify-center">
            <button type="button" onClick={() => setEditing(true)} aria-label="Arrange the most-used bar" title="Reorder or remove pages"
              className={cn(ctl, "sm:w-9 sm:h-9")}>
              <Pencil aria-hidden className="w-4 h-4" strokeWidth={1.8} />
            </button>
          </li>
        )}
      </ul>
    </nav>
  );
}
