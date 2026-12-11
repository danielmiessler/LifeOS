"use client";

/**
 * Reads for the Teams tab on /agents (Team ISA F2). Every request goes through the dashboard's one API client
 * (`useApi`), so polling pauses while the browser tab is hidden and a revisit paints from cache.
 *
 *   GET  /api/teams              the run list, newest first
 *   GET  /api/teams/<run>        one run's TeamView
 *   GET  /api/teams/races        scored and running races (a 404 means none exist yet)
 *   POST /api/teams/<run>/decide { id, answer } records the principal's answer to a decision card
 *
 * A list answered from the shipped sample (Pulse ISA F67: no Team run has ever started here) carries each sampled run's
 * whole view beside its rows, so a sampled run's view is read from the list, and a decision on a sampled run is refused
 * before any request.
 */

import { useQueryClient } from "@tanstack/react-query";
import { apiKey, apiSend, useApi, useApiMutation } from "@/lib/api";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { useListRead, type ListRead } from "@/hooks/useDev";
import { isTeamView, parseRaceList, parseRunList, type RaceWire, type RunSummary, type TeamViewWire } from "@/components/teams/model";

/** A live run moves every few seconds; this keeps the cards and links current without hammering the daemon. */
const LIVE_POLL_MS = 4_000;
const LIST_POLL_MS = 15_000;
const RACE_POLL_MS = 30_000;

/** Run ids are plain (`tr_<yyyymmdd-hhmm>-<slug>`); anything else never reaches a URL. */
const RUN_ID = /^tr_[0-9]{8}-[0-9]{4}-[a-z0-9-]+$/;

export function isRunId(id: string): boolean {
  return RUN_ID.test(id);
}

/** What a sampled run list carries besides its rows: its tag, and each sampled run's whole view by run id. */
export interface TeamSample {
  tag: SampleTag;
  views: Record<string, TeamViewWire>;
}

/** The sample a run list answer carries, or null when the list is the reader's own. Views that do not parse are left out. */
export function teamSampleOf(body: unknown): TeamSample | null {
  const tag = sampleOf(body);
  if (!tag) return null;
  const raw = (body as { views?: unknown }).views;
  const views: Record<string, TeamViewWire> = {};
  if (raw && typeof raw === "object") for (const [id, v] of Object.entries(raw)) if (isTeamView(v)) views[id] = v;
  return { tag, views };
}

/** One run's view as the tabs read it: a query's answer, or a sampled view that needed no request (with its Sample tag). */
export interface TeamViewRead {
  data: TeamViewWire | null | undefined;
  isLoading: boolean;
  error: Error | null;
  sample?: SampleTag | null;
}

/** A sampled run's view, read from the sampled list, carrying the list's tag so whoever draws it draws the mark. */
export function sampledTeamView(sample: TeamSample, runId: string | null): TeamViewRead {
  return { data: (runId && sample.views[runId]) || null, isLoading: false, error: null, sample: sample.tag };
}

/** The run list's sample, shared with the list readers through the one cache entry; null while the list is the reader's own. */
export function useTeamSample(): TeamSample | null {
  return useApi<unknown, TeamSample | null>("/api/teams", { refetchInterval: LIST_POLL_MS, retry: false, select: teamSampleOf }).data ?? null;
}

/** The races' sample tag, or null while the races are the reader's own (or none exist). */
export function useRaceSample(): SampleTag | null {
  return useApi<unknown, SampleTag | null>("/api/teams/races", { refetchInterval: RACE_POLL_MS, retry: false, select: sampleOf }).data ?? null;
}

export function useTeamRuns(): ListRead<RunSummary[]> {
  const q = useApi<unknown>("/api/teams", { refetchInterval: LIST_POLL_MS, retry: false });
  return useListRead(q, parseRunList);
}

export function useTeamView(runId: string | null, live: boolean): TeamViewRead {
  const sample = useTeamSample();
  const path = !sample && runId && isRunId(runId) ? `/api/teams/${runId}` : null;
  const q = useApi<unknown, TeamViewWire | null>(path, {
    refetchInterval: live ? LIVE_POLL_MS : false,
    retry: false,
    select: (body) => (isTeamView(body) ? body : null),
  });
  return sample ? sampledTeamView(sample, runId) : q;
}

export function useRaces(): ListRead<RaceWire[]> {
  const q = useApi<unknown>("/api/teams/races", { refetchInterval: RACE_POLL_MS, retry: false });
  return useListRead(q, parseRaceList);
}

/** What a decision on a sampled run says instead of being sent: the run is invented, so there is nothing to answer. */
export const SAMPLE_DECISION_REFUSED = "this run is invented to show what a Team run looks like, so its decisions cannot be answered. Start a Team run of your own and its decisions wait here for you.";

/**
 * Answers a decision. A sampled run is refused before any request: the run list in the cache is read at the moment of
 * the answer, so a list that has just turned into the reader's own is never refused.
 */
export function useDecide(runId: string) {
  const client = useQueryClient();
  return useApiMutation<unknown, { id: string; answer: string }>(
    (vars) => {
      const sample = teamSampleOf(client.getQueryData(apiKey("/api/teams")));
      if (sample && runId in sample.views) throw new Error(`Sample data: ${SAMPLE_DECISION_REFUSED}`);
      if (!isRunId(runId)) throw new Error(`Not a run id: ${runId}`);
      return apiSend(`/api/teams/${runId}/decide`, "POST", vars);
    },
    { invalidates: [`/api/teams/${runId}`, "/api/teams"] },
  );
}
