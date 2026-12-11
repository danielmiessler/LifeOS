"use client";

/**
 * Observer mode in the browser (Pulse ISA F73). The daemon does the hiding: while the shared switch is on it projects every
 * answer, and `apiFetch` fills what it withheld with example data. This provider follows the switch and decides one thing,
 * when the main pane is covered:
 *
 *   - observer on and no answer yet confirms projection (an older daemon, a failed projector): covered (ISC-1452)
 *   - the switch flips, heard from the live stream, the 2 s poll, the tab coming back or a projected answer: covered at
 *     once, the answer cache emptied and the page reloaded, once per flip (ISC-1442, ISC-1443)
 *
 * The cover is a class on <html> (lib/observer.ts, globals.css), set straight on the element so it paints before React
 * renders anything; the pre-paint script in layout.tsx sets it on the first frame of a page loaded with observer on.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { apiFetch, apiSend, ObserverUnconfirmedError, observerWire, onObserverSwitch, OBFUSCATE_PATH, setObserverExpected, subscribeObserverWire } from "@/lib/api";
import { OBSERVER_CLASS, OBSERVER_HOST, OBSERVER_STORAGE_KEY } from "@/lib/observer";

/** How often a tab re-reads the switch, so a switch made in a terminal reaches it within seconds. */
export const OBFUSCATE_POLL_MS = 2_000;
/** Where a tab notes the flip it reloaded for, so a page that comes back still disagreeing reloads once, not in a loop. */
export const FLIP_KEY = "pulse.observer-flip";
/** How long a noted flip holds: a second report of the same flip inside it settles instead of reloading again. */
export const FLIP_HOLD_MS = 15_000;

interface ObserverModeContextValue {
  observerMode: boolean;
  /** The daemon's answers carry the projection header: what paints is projected. */
  confirmed: boolean;
  toggleObserverMode: () => void;
}

/** Exported so a test can draw a component as it looks with observer mode on. */
export const ObserverModeContext = createContext<ObserverModeContextValue>({
  observerMode: false,
  confirmed: false,
  toggleObserverMode: () => {},
});

type ClassList = Pick<DOMTokenList, "add" | "remove" | "toggle">;
type FlipStore = Pick<Storage, "getItem" | "setItem">;

/** True when this page is the always-projected observer address, where the switch cannot turn observer mode off. */
export function onObserverHost(hostname: string): boolean {
  return hostname === OBSERVER_HOST;
}

/**
 * Whether a flip to `to` should reload the page: true the first time, false for the same flip reported again inside
 * FLIP_HOLD_MS, so a page that comes back still disagreeing does not loop. Storage that cannot be read or written reloads.
 */
export function claimFlipReload(to: boolean, store: FlipStore | null, now: number): boolean {
  try {
    const raw = store?.getItem(FLIP_KEY);
    const prev = raw ? (JSON.parse(raw) as { to?: unknown; at?: unknown }) : null;
    if (prev && prev.to === to && typeof prev.at === "number" && now - prev.at >= 0 && now - prev.at < FLIP_HOLD_MS) return false;
    store?.setItem(FLIP_KEY, JSON.stringify({ to, at: now }));
  } catch {
    // storage off: reload anyway
  }
  return true;
}

/** Empty the answer cache, telling every mounted reader first, so nothing fetched under the old mode paints under the new one. */
export function emptyAnswerCache(client: QueryClient): void {
  for (const q of client.getQueryCache().getAll()) q.reset();
  client.clear();
}

export interface FlipDeps {
  classes: ClassList;
  client: QueryClient;
  store: FlipStore | null;
  reload: () => void;
  now: () => number;
}

/**
 * One flip of the switch, in the order that keeps a real value off the screen: cover the main pane, check every later
 * answer against the new mode, empty the cache, then reload. "settled" when this flip already reloaded once.
 */
export function observerFlip(to: boolean, deps: FlipDeps): "reload" | "settled" {
  deps.classes.add(OBSERVER_CLASS.cover);
  setObserverExpected(to);
  emptyAnswerCache(deps.client);
  if (claimFlipReload(to, deps.store, deps.now())) {
    deps.reload();
    return "reload";
  }
  return "settled";
}

/** The classes on <html> for a settled state: active with the switch, confirmed with projection, covered until then. */
export function observerClasses(classes: ClassList, on: boolean, confirmed: boolean, flipping: boolean): void {
  classes.toggle(OBSERVER_CLASS.active, on);
  classes.toggle(OBSERVER_CLASS.confirmed, on && confirmed);
  classes.toggle(OBSERVER_CLASS.cover, flipping || (on && !confirmed));
}

const sessionStore = (): FlipStore | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

export function ObserverModeProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const [observerMode, setObserverMode] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [flipping, setFlipping] = useState(false);
  const flippingRef = useRef(false);
  const confirmed = useSyncExternalStore(subscribeObserverWire, () => observerWire().confirmed, () => false);

  // The page loaded under the mode the pre-paint script read (observerWire().expected); React takes it over here.
  useEffect(() => {
    setObserverMode(observerWire().expected);
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    observerClasses(document.documentElement.classList, observerMode, confirmed, flipping);
    try { localStorage.setItem(OBSERVER_STORAGE_KEY, observerMode ? "1" : "0"); } catch { /* storage off */ }
  }, [observerMode, confirmed, flipping, hydrated]);

  // Projection confirmed: ask again for every answer refused while it was not, so the page does not keep their errors.
  useEffect(() => {
    if (!hydrated || !observerMode || !confirmed) return;
    void client.refetchQueries({ predicate: (q) => q.state.error instanceof ObserverUnconfirmedError });
  }, [client, hydrated, observerMode, confirmed]);

  /** A report of the switch's state from any door; a change from what this page runs under is a flip. */
  const heard = useCallback((on: boolean) => {
    if (flippingRef.current || on === observerWire().expected) return;
    if (!on && onObserverHost(window.location.hostname)) return;
    flippingRef.current = true;
    setFlipping(true);
    const r = observerFlip(on, { classes: document.documentElement.classList, client, store: sessionStore(), reload: () => window.location.reload(), now: Date.now });
    setObserverMode(on);
    if (r === "settled") {
      flippingRef.current = false;
      setFlipping(false);
    }
  }, [client]);

  // Follow the shared switch: the live stream's observer event and projected answers report through onObserverSwitch, the
  // poll and the tab coming back read it. Hidden tabs keep reading, so a tab brought forward mid-stream is already covered.
  useEffect(() => {
    let live = true;
    const off = onObserverSwitch((on) => { if (live) heard(on); });
    const read = () => {
      apiFetch<{ on?: unknown }>(OBFUSCATE_PATH)
        .then((s) => { if (live && typeof s.on === "boolean") heard(s.on); })
        .catch(() => {});
    };
    read();
    const timer = setInterval(read, OBFUSCATE_POLL_MS);
    document.addEventListener("visibilitychange", read);
    return () => { live = false; off(); clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [heard]);

  // The button is the same switch as the terminal command; what the daemon answers is the flip. Without the daemon nothing
  // changes, since only the daemon can hide anything.
  const toggleObserverMode = useCallback(() => {
    apiSend<{ on?: unknown }>(OBFUSCATE_PATH, "POST", { action: "toggle" })
      .then((s) => { if (typeof s.on === "boolean") heard(s.on); })
      .catch((err: unknown) => console.warn("[observer] the switch did not answer", err));
  }, [heard]);

  return (
    <ObserverModeContext.Provider value={{ observerMode, confirmed, toggleObserverMode }}>
      {children}
    </ObserverModeContext.Provider>
  );
}

export function useObserverMode() {
  return useContext(ObserverModeContext);
}
