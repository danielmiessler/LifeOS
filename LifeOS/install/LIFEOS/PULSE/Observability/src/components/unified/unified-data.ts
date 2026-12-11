"use client";

/**
 * Unified's reads of the Team track (Pulse ISA F41). The same two GETs, keys and polling as the Team tab's own
 * data module (useTeams), read here through the one API client because that module also holds the Team tab's
 * decision write, and Unified's import graph holds no write at all (ISC-774). Native reads come from the Dev tab's
 * data module (useDev), which holds none. A run list answered from the shipped sample (Pulse ISA F67) carries each run's
 * view, read from it here with no request, the same way the Team tab reads it.
 */

import { createContext, useContext } from "react";
import { useApi } from "@/lib/api";
import { useListRead, type ListRead } from "@/hooks/useDev";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { isTeamView, parseRunList, type RunSummary, type TeamViewWire } from "@/components/teams/model";

/**
 * Each track's Sample tag while it is drawn from the shipped sample (Pulse ISA F67), handed down Unified's tree so every
 * run card, the roster and the stage mark their own header with a small Sample tag; the page's one action stays above.
 */
export const TrackSamplesContext = createContext<Partial<Record<"native" | "team", SampleTag>>>({});

/** The Sample tag of a track, or null while it is the reader's own. */
export function useTrackSample(track: "native" | "team"): SampleTag | null {
  return useContext(TrackSamplesContext)[track] ?? null;
}

const TEAMS_PATH = "/api/teams";
const LIST_POLL_MS = 15_000;
const LIVE_POLL_MS = 4_000;
/** Run ids are plain (`tr_<yyyymmdd-hhmm>-<slug>`); anything else never reaches a URL. */
const RUN_ID = /^tr_[0-9]{8}-[0-9]{4}-[a-z0-9-]+$/;

export function teamViewPath(runId: string): string | null {
  return RUN_ID.test(runId) ? `${TEAMS_PATH}/${runId}` : null;
}

/** The Team run list with its Sample tag beside the rows while it is the shipped sample. */
export function useTeamList(): ListRead<RunSummary[]> {
  const q = useApi<unknown>(TEAMS_PATH, { refetchInterval: LIST_POLL_MS, retry: false });
  return useListRead(q, parseRunList);
}

type Sampled = { tag: SampleTag; views: Record<string, unknown> };

/** The run list's sample tag and views, or null while the list is the reader's own. */
function listSample(body: unknown): Sampled | null {
  const tag = sampleOf(body);
  const views = (body as { views?: unknown } | null)?.views;
  return tag ? { tag, views: views && typeof views === "object" ? (views as Record<string, unknown>) : {} } : null;
}

/** The Team list's sample, through the one cache entry; null while the list is the reader's own. */
export function useTeamListSample(): Sampled | null {
  return useApi<unknown, Sampled | null>(TEAMS_PATH, { refetchInterval: LIST_POLL_MS, retry: false, select: listSample }).data ?? null;
}

/** One run's view, polled while it is live and read once when it has ended; a sampled run's view is read from the list. */
export function useLiveTeamView(runId: string, live = true): { data: TeamViewWire | null | undefined; isLoading: boolean; error: Error | null; sample?: SampleTag | null } {
  const sample = useTeamListSample();
  const q = useApi<unknown, TeamViewWire | null>(sample ? null : teamViewPath(runId), {
    refetchInterval: live ? LIVE_POLL_MS : false,
    retry: false,
    select: (body) => (isTeamView(body) ? body : null),
  });
  return sample ? sampledListView(sample, runId) : q;
}

/** A sampled run's view, read from the sampled list, with the list's tag. */
function sampledListView(sample: Sampled, runId: string): { data: TeamViewWire | null; isLoading: false; error: null; sample: SampleTag } {
  const v = sample.views[runId];
  return { data: isTeamView(v) ? v : null, isLoading: false, error: null, sample: sample.tag };
}
