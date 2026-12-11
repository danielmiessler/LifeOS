"use client";

/**
 * Reads for the Development tab on /agents (Pulse ISA F26). Read-only: there is no write route and no mutation here.
 * Every request goes through the dashboard's one API client (`useApi`), so polling pauses while the browser tab is
 * hidden and a revisit paints from cache.
 *
 *   GET /api/dev            the session list, live first then newest first, every 15 s
 *   GET /api/dev/<session>?row=<key>  the one session on screen, for the selected Work board row (ISC-599):
 *                           every 4 s while live, never again once finished (ISC-597)
 *
 * A list answered from the shipped sample (Pulse ISA F67: no work session has ever run here) carries each sampled
 * session's whole view beside its rows, so a sampled session's view is read from the list and the daemon is never asked
 * for a session it does not have.
 */

import { useMemo } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { parseFocus } from "@/lib/agents-selection";
import { isTeamView, type TeamViewWire } from "@/components/teams/model";
import { isSessionId, parseDevList, type DevRunSummary } from "@/components/dev/dev-model";

export const DEV_LIST_PATH = "/api/dev";
export const DEV_LIST_POLL_MS = 15_000;
export const DEV_LIVE_POLL_MS = 4_000;

/**
 * The path of a session's view, or null for anything that is not a session UUID (it never reaches a URL). `row`
 * names the Work board row whose ISA the view is read for (`?row=<key>`, ISC-599); a value that is not a row key is
 * left off, so the server falls back to the session's default row.
 */
export function devViewPath(sessionId: string | null, row: string | null = null): string | null {
  if (!sessionId || !isSessionId(sessionId)) return null;
  const base = `${DEV_LIST_PATH}/${sessionId}`;
  return row && parseFocus(`run:${row}`) ? `${base}?row=${encodeURIComponent(row)}` : base;
}

/**
 * How the view on screen is kept current. A live session polls; a finished one is read once and then left alone:
 * no interval, no refetch on focus or reconnect, and never stale, because a finished session's record does not move.
 * If the list later reports it live again, these options flip and polling starts.
 */
export function devViewPolling(live: boolean): {
  refetchInterval: number | false;
  refetchOnWindowFocus: boolean;
  refetchOnReconnect: boolean;
  staleTime?: number;
} {
  return live
    ? { refetchInterval: DEV_LIVE_POLL_MS, refetchOnWindowFocus: true, refetchOnReconnect: true }
    : { refetchInterval: false, refetchOnWindowFocus: false, refetchOnReconnect: false, staleTime: Infinity };
}

/** What a sampled list carries besides its rows: its tag, and each sampled session's whole view by session id. */
export interface DevSample {
  tag: SampleTag;
  views: Record<string, TeamViewWire>;
}

/** The sample a list answer carries, or null when the list is the reader's own. Views that do not parse are left out. */
export function devSampleOf(body: unknown): DevSample | null {
  const tag = sampleOf(body);
  if (!tag) return null;
  const raw = (body as { views?: unknown }).views;
  const views: Record<string, TeamViewWire> = {};
  if (raw && typeof raw === "object") for (const [id, v] of Object.entries(raw)) if (isTeamView(v)) views[id] = v;
  return { tag, views };
}

/** One session's view as the tabs read it: a query's answer, or a sampled view that needed no request. */
export interface DevViewRead {
  data: TeamViewWire | null | undefined;
  isLoading: boolean;
  error: Error | null;
}

/** A sampled session's view, read from the sampled list. */
export function sampledView(sample: DevSample, sessionId: string | null): DevViewRead {
  return { data: (sessionId && sample.views[sessionId]) || null, isLoading: false, error: null };
}

/** The list's sample, shared with useDevRuns through the one cache entry; null while the list is the reader's own. */
export function useDevSample(): DevSample | null {
  return useApi<unknown, DevSample | null>(DEV_LIST_PATH, { refetchInterval: DEV_LIST_POLL_MS, retry: false, select: devSampleOf }).data ?? null;
}

/**
 * A list read as the tabs draw it: the parsed rows, how the read went, and the Sample tag while the answer is the shipped
 * sample (Pulse ISA F67). The tag rides with the rows, so every tab that draws them draws its mark and a count that spans
 * tracks can leave a sampled list out (ISC-1325, ISC-1326).
 */
export interface ListRead<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  sample: SampleTag | null;
}

/** One list answer as a ListRead: parsed once per answer, with its tag beside the rows. */
export function useListRead<T>(q: UseQueryResult<unknown, Error>, parse: (body: unknown) => T): ListRead<T> {
  const body = q.data;
  const data = useMemo(() => (body === undefined ? undefined : parse(body)), [body, parse]);
  return { data, isLoading: q.isLoading, isError: q.isError, error: q.error, sample: sampleOf(q.data) };
}

export function useDevRuns(): ListRead<DevRunSummary[]> {
  const q = useApi<unknown>(DEV_LIST_PATH, { refetchInterval: DEV_LIST_POLL_MS, retry: false });
  return useListRead(q, parseDevList);
}

/**
 * Only the session on screen is read, for the selected row; pass a null session to read nothing. While the list is the
 * shipped sample the view comes from it and nothing is fetched.
 */
export function useDevView(sessionId: string | null, row: string | null, live: boolean): DevViewRead {
  const sample = useDevSample();
  const q = useApi<unknown, TeamViewWire | null>(sample ? null : devViewPath(sessionId, row), {
    ...devViewPolling(live),
    retry: false,
    select: (body) => (isTeamView(body) ? body : null),
  });
  return sample ? sampledView(sample, sessionId) : q;
}
