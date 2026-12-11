"use client";

/**
 * The Activity tab on /agents (Pulse ISA F41): the live picture of who is working, doing what, and whether anything
 * is failing. This file holds the state (the events held across polls, the window, the pick, the clock); the
 * drawing is ActivityBoard and the counting is activity-model, both pure.
 *
 * Reads only GET /api/events/recent (every 3 s) and GET /api/dev (session titles, every 15 s).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useLifeosEvents } from "@/hooks/useLifeosEvents";
import SampleMark from "@/components/SampleMark";
import { own, type SampleTag } from "@/lib/samples";
import { useDevRuns } from "@/hooks/useDev";
import ActivityBoard from "./ActivityBoard";
import { autoWindow, buildActivity, holdPoll, NOTHING_HELD, type Held, type RawEvent, type Selection, type WindowId } from "./activity-model";

/** Held events older than the longest window leave. */
const KEEP_MS = 60 * 60_000;
/** The axis moves on this beat, so marks drift toward the left edge as they age. */
const CLOCK_MS = 2_000;
const LOG_ROWS = 60;

export default function ObservabilityDashboard() {
  const { events, isError, sample } = useLifeosEvents();
  const dev = useDevRuns();

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => window.clearInterval(id);
  }, []);

  // The window opens on the shortest that holds any call, and stays there until the viewer picks one.
  const [picked, setPicked] = useState<WindowId | null>(null);
  const openedRef = useRef<WindowId | null>(null);
  // Colours and order hold still between polls: each build starts from the last one's slots and first sightings.
  const slotsRef = useRef<Map<string, number>>(new Map());
  const firstSeenRef = useRef<Map<string, number>>(new Map());

  // The route answers with its latest rows only; holding them across polls lets the longer windows fill. Folded in
  // during render, so the first paint (and a static render) already draws what the poll holds. The shipped sample is
  // drawn as it comes and never held (holdPoll), and when the reader's own first event replaces it, the sample's window,
  // colours and sightings go with it.
  const sampled = !!sample;
  const heldRef = useRef<Held>(NOTHING_HELD);
  const held = useMemo(() => {
    if (heldRef.current.sampled && !sampled) {
      openedRef.current = null;
      slotsRef.current = new Map();
      firstSeenRef.current = new Map();
    }
    heldRef.current = holdPoll(heldRef.current, events as RawEvent[], sampled, Date.now(), KEEP_MS);
    return [...heldRef.current.rows.values()];
  }, [events, sampled]);
  if (openedRef.current === null && held.length > 0) openedRef.current = autoWindow(held, now);
  const win: WindowId = picked ?? openedRef.current ?? "5m";

  // Lanes are named from the reader's own sessions only: a sampled session list names no lane (Pulse ISA F67, ISC-1326).
  const ownRuns = own(dev)?.data;
  const titles = useMemo(() => new Map((ownRuns ?? []).map((r) => [r.id, r.title] as const)), [ownRuns]);

  const model = useMemo(
    () => buildActivity(held, { now, window: win, titles, slots: slotsRef.current, firstSeen: firstSeenRef.current }),
    [held, now, win, titles],
  );
  useEffect(() => {
    slotsRef.current = new Map(model.lanes.map((l) => [l.key, l.slot]));
    for (const l of model.lanes) if (!firstSeenRef.current.has(l.key)) firstSeenRef.current.set(l.key, l.first);
  }, [model]);

  const [selection, setSelection] = useState<Selection>(null);
  const select = useCallback((s: Selection) => {
    setSelection(s);
    if (!s) return;
    // Below the wide layout the detail sits under the lanes: bring it into view when it is off screen.
    window.requestAnimationFrame(() => {
      const el = document.getElementById("activity-detail");
      if (!el || window.innerWidth >= 1280) return;
      const r = el.getBoundingClientRect();
      if (r.top < 0 || r.top > window.innerHeight - 120) {
        const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        el.scrollIntoView({ behavior: calm ? "auto" : "smooth", block: "start" });
      }
    });
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelection(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const [logLimit, setLogLimit] = useState(LOG_ROWS);

  const board = (
    <ActivityBoard
      model={model}
      selection={selection}
      onSelect={select}
      onWindow={(w) => {
        setPicked(w);
        setLogLimit(LOG_ROWS);
      }}
      logLimit={logLimit}
      onShowAllLog={() => setLogLimit(Number.POSITIVE_INFINITY)}
      waiting={held.length === 0}
      failed={isError}
    />
  );
  return <ActivityFrame sample={sample}>{board}</ActivityFrame>;
}

/** The Activity tab's frame: the Sample mark above the lanes while no session has run yet (Pulse ISA F67, ISC-1325). */
export function ActivityFrame({ sample, children }: { sample: SampleTag | null; children: ReactNode }) {
  if (!sample) return <>{children}</>;
  return (
    <div data-sampled className="flex flex-col flex-1 min-h-0 min-w-0">
      <div className="px-4 pt-3 pb-1">
        <SampleMark sample={sample} compact />
      </div>
      {children}
    </div>
  );
}
