"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiSend, invalidateApi, useApi } from "@/lib/api";
import { Radar } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState, SampledCards } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { InsightRegion, RecentRegion, SourcesRegion, TodayRegion } from "./ConduitViews";
import { daysWithToday, type DailyRecord, type Insight, type Kind, type SourcesReport } from "./conduitData";

/** The week's rows from /api/conduit/recent, an object whose never-set-up answer carries the flag and, over it, a sample. */
const recordsOf = (d: { records?: unknown } | null): DailyRecord[] => (Array.isArray(d?.records) ? (d.records as DailyRecord[]) : []);

/**
 * Conduit tab — LifeOS's sensory layer. This component holds ZERO data; it fetches
 * everything live from /api/conduit/* (which reads USER/CONDUIT) and renders it.
 * Data/code separated by construction. The content-type read comes from a CACHED
 * hourly insight file — this component NEVER calls a model on load. The drawn parts
 * live in ConduitViews.tsx (Pulse ISA F44, ISC-1010).
 */
export default function ConduitPage() {
  // Locally-known "a run is in flight". The server is the authority (it reports
  // `building` on /insight), but the button has to respond to the click before the
  // first poll comes back. public PR #1647, @elhoim
  const [building, setBuilding] = useState(false);
  const buildStartedAt = useRef(0);
  const [buildError, setBuildError] = useState<string | null>(null);
  const [blockKind, setBlockKind] = useState<Kind | null>(null); // filters the "Where the time went" list by kind
  const queryClient = useQueryClient();

  const { data: today = null, error: todayError, dataUpdatedAt } = useApi<DailyRecord>("/api/conduit/today");
  const { data: recentAnswer = null } = useApi<{ records?: unknown }>("/api/conduit/recent?days=7");
  const recent = useMemo(() => recordsOf(recentAnswer), [recentAnswer]);
  const { data: sources = null, isError: sourcesFailed } = useApi<SourcesReport>("/api/conduit/sources");
  // Poll while a run is in flight; stop as soon as the server says it's done.
  // The insight job is an inference call — seconds, not milliseconds — so the
  // POST returns 202 immediately and the result arrives through this poll.
  const { data: insight = null, dataUpdatedAt: insightUpdatedAt, isError: insightFailed } = useApi<Insight>("/api/conduit/insight", { refetchInterval: building ? 3000 : false });
  const error = buildError ?? (todayError ? String(todayError) : null);
  const now = useMemo(() => new Date(), [dataUpdatedAt, insightUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (building && insight && insightUpdatedAt > buildStartedAt.current && !insight.building) setBuilding(false);
  }, [building, insight, insightUpdatedAt]);

  // Hard stop so a server-side crash can't leave the button spinning forever.
  useEffect(() => {
    if (!building) return;
    const timeout = setTimeout(() => setBuilding(false), 180_000);
    return () => clearTimeout(timeout);
  }, [building]);

  async function runInsight() {
    buildStartedAt.current = Date.now();
    setBuilding(true);
    try {
      await apiSend("/api/conduit/insight/build", "POST");
      void invalidateApi(queryClient, "/api/conduit/insight");
    } catch (e) {
      setBuilding(false);
      setBuildError(String(e));
    }
  }

  // Capture that never ran draws the shipped sample under its mark (Pulse ISA F67, ISC-1325). Today, the sources, the week
  // and the hourly read share one never-set-up test, so one mark in the header covers every region the sample fills; each
  // of the four answers raises it from its own tag, so no region draws a sample the mark does not name.
  const sample = sampleOf(today) ?? sampleOf(sources) ?? sampleOf(insight) ?? sampleOf(recentAnswer);
  const pollSec = sources?.pollIntervalSec;
  const days = daysWithToday(recent, today);

  return (
    <PageShell>
      <PageHeader
        icon={Radar}
        title="Conduit"
        subtitle={
          <>
            What LifeOS is seeing — local activity capture{pollSec ? `, polling every ${pollSec}s` : ""}, rolled up
            deterministically. All of it stays in Conduit&apos;s own data folder; nothing leaves the machine.
          </>
        }
        actions={sample ? <SampleMark sample={sample} /> : undefined}
      />

      {error && <QuietState tone="warn" title="Conduit could not be reached" body={buildError ? "The hourly read could not be started; try run now again in a moment." : "Today's capture returns when Pulse answers; capture itself keeps running on this machine."} />}
      {!today && !error && <QuietState title="Reading today's capture" body="Where the time went, the sources and the recent days draw here in a moment." />}

      {today && (
        <>
          {/* Each card its own answer samples says so in its own header and draws in the calm-sample scope, while a card holding
              the reader's own capture carries nothing; the page's one action stays in the header (Pulse ISA ISC-1340). The
              columns end level: Recent days grows into the room. */}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-5 items-stretch min-w-0">
            <div className="flex flex-col gap-5 min-w-0">
              <SampledCards sample={sampleOf(today)}><TodayRegion today={today} blockKind={blockKind} onKind={setBlockKind} /></SampledCards>
              <SampledCards sample={sampleOf(insight)}><InsightRegion insight={insight} failed={insightFailed} building={building} onRun={runInsight} now={now} sampled={!!sampleOf(insight)} /></SampledCards>
            </div>
            <div className="flex flex-col gap-5 min-w-0">
              <SampledCards sample={sampleOf(sources)}><SourcesRegion sources={sources} failed={sourcesFailed} now={now} /></SampledCards>
              <SampledCards sample={sampleOf(recentAnswer)}><RecentRegion days={days} className="flex-1" /></SampledCards>
            </div>
          </div>

          <div className="font-mono text-[12px] text-pewter">
            Conduit v{today.conduitVersion} · local capture · all data kept on this machine
          </div>
        </>
      )}
    </PageShell>
  );
}
