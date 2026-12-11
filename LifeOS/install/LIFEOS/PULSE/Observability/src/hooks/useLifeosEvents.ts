"use client";

import { useState, useMemo, useCallback } from "react";
import { useApi } from "@/lib/api";
import { unpackActors, type ActivityEvent, type EventActor } from "@/lib/activity-attribution";
import { sampleOf } from "@/lib/samples";

// ─── Types ───

/** One event of /api/events/recent. Who made it is `actor` (read it with actorOf from @/lib/activity-attribution), never `source`. */
export type LifeosEvent = ActivityEvent;

// ─── Constants ───

/** The server serves up to 600 events (400 tool calls and what the other hooks logged); the buffer keeps all of them. */
const MAX_BUFFER = 600;
const POLL_INTERVAL = 3_000;

// ─── Hook ───

export function useLifeosEvents() {
  // Polls every POLL_INTERVAL; the query pauses while the browser tab is hidden. Errors are expected when data is unavailable.
  const recent = useApi<LifeosEvent[] | { events: LifeosEvent[]; actors?: Record<string, EventActor> }>("/api/events/recent", { refetchInterval: POLL_INTERVAL, retry: false });
  // "Clear" hides everything logged up to now; events logged after it appear on the next poll.
  const [clearedAt, setClearedAt] = useState(0);

  // Derived from the poll, not copied into state in an effect, so the first render already holds the events.
  const events = useMemo<LifeosEvent[]>(() => {
    const data = recent.data;
    // Handle both {events: [...]} and flat [...] response formats
    // The server sends each actor once, in `actors`; put the objects back on the events.
    const list = Array.isArray(data) ? data : unpackActors(data?.events ?? [], data?.actors);
    const kept = clearedAt ? list.filter((e) => Date.parse(e.timestamp) > clearedAt) : list;
    return kept.slice(-MAX_BUFFER);
  }, [recent.data, clearedAt]);

  // ─── Filtering ───

  const filteredEvents = useCallback(
    (prefix: string): LifeosEvent[] => {
      if (!prefix) return events;
      const cleanPrefix = prefix.endsWith(".*")
        ? prefix.slice(0, -2)
        : prefix.endsWith("*")
        ? prefix.slice(0, -1)
        : prefix;

      return events.filter((e) => {
        if (cleanPrefix !== prefix) {
          return e.type.startsWith(cleanPrefix);
        }
        return e.type === prefix;
      });
    },
    [events]
  );

  // ─── Clear ───

  const clearEvents = useCallback(() => setClearedAt(Date.now()), []);

  // While no session has ever run, the answer is the shipped sample (Pulse ISA F67); its tag rides along for the mark.
  const sample = sampleOf(recent.data);

  return { events, filteredEvents, clearEvents, isError: recent.isError, sample };
}
