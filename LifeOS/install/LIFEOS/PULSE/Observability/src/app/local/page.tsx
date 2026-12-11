"use client";
// /local: what is happening in the principal's town (Pulse ISA F44, ISC-887..889; ISC-811 for the facts it keeps).
// The views are in LocalViews.tsx and the rules in localData.ts; this page reads GET /api/local-intelligence and its
// /history route, runs the refresh, and lays the views out: today and its sources, the last 30 days and the year,
// then every section by range.
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MapPin } from "lucide-react";
import { ApiError, apiQuery, apiSend, invalidateApi, useApi } from "@/lib/api";
import { PageShell, PageHeader, TabBar, type TabSpec } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { fmtDateParts } from "@/lib/time";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { notSetUp, own, sampleOf, type SampleTag } from "@/lib/samples";
import { RANGES, SECTION_KEYS, cardRows, cleanDigest, sampleWindow, dayBins, digestSummary, feedNotes, refreshFailureWords, type History, type HistoryItem, type Item, type Range, type SectionKey } from "./localData";
import {
  LocalHeaderStats,
  LocalLoading,
  NotYetMade,
  RecentLanes,
  RefreshButton,
  SectionCard,
  SectionDetail,
  SectionPicker,
  LocalSampleContext,
  SourcesPanel,
  StaleNote,
  TodayHero,
  YearGrid,
  type SectionTab,
} from "./LocalViews";

// The refresh includes an AI research pass for sections the fetchers can't cover: allow minutes, not seconds, before giving up on the poll.
const REFRESH_POLL_MS = 6 * 60_000;
const DIGEST_PATH = "/api/local-intelligence";
const HISTORY_PATH = "/api/local-intelligence/history?range=";
const CARD_ROWS = 2;
const RANGE_TABS: TabSpec<Range>[] = RANGES.map((r) => ({ id: r.id, label: r.label }));

/**
 * The region a shipped sample draws in (Pulse ISA F67): `data-sampled` calms the alarm tones inside it, so an invented
 * digest never reads as a fault. It adds no box of its own, and the reader's own digest is drawn with no wrapper at all.
 */
function SampledScope({ sample, children }: { sample: SampleTag | null; children: React.ReactNode }) {
  if (!sample) return <>{children}</>;
  return (
    <LocalSampleContext.Provider value={sample}>
      <div {...sampledScope(sample)} className="contents">{children}</div>
    </LocalSampleContext.Provider>
  );
}

function fmtRangeDate(s: string | null, windowDays: number): string {
  if (!s) return "—";
  // Windows that can span a year boundary need the year or the strip reads backwards ("Jul 18 – Jul 17"). A day key has no zone: noon UTC keeps the day fixed.
  return fmtDateParts(s + "T12:00:00Z", { month: "short", day: "numeric", ...(windowDays > 31 ? { year: "numeric" } : {}) }, s);
}

export default function LocalPage() {
  const queryClient = useQueryClient();
  const [range, setRange] = useState<Range>("day");
  const [section, setSection] = useState<SectionTab>("all");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState<string | null>(null);
  const now = Date.now();

  // The digest loads once and on tab focus; a failed refetch keeps the last good digest on screen.
  const digestQuery = useApi<unknown>(DIGEST_PATH, { retry: false });
  // A machine with no digest answers { configured: false, reason }; that is the "not made yet" state, never a digest to clean.
  // With the shipped sample over it (Pulse ISA F67) it is drawn as a digest under the sample's mark.
  const unconfigured = notSetUp(digestQuery.data) ? (digestQuery.data as { reason?: unknown }) : null;
  const sample = sampleOf(digestQuery.data);
  const digest = useMemo(() => (unconfigured ? null : cleanDigest(digestQuery.data)), [digestQuery.data, unconfigured]);
  // History is additive: today's view works without it, and a failed read draws a plain failed-feed card where it would show.
  const monthQuery = useApi<History>(HISTORY_PATH + "month", { retry: false });
  const yearQuery = useApi<History>(HISTORY_PATH + "year", { retry: false });
  const rangeQuery = useApi<History>(range === "day" ? null : HISTORY_PATH + range, { retry: false });
  // The sample's history is one year for every range; each view keeps only its own window.
  const month = sampleWindow(monthQuery.data ?? null, "month", now, !!sampleOf(monthQuery.data));
  const year = sampleWindow(yearQuery.data ?? null, "year", now, !!sampleOf(yearQuery.data));
  const hist = range === "day" ? null : sampleWindow(rangeQuery.data ?? null, range, now, !!sampleOf(rangeQuery.data));

  const refreshNow = async () => {
    setRefreshing(true);
    setRefreshNote(null);
    try {
      try {
        await apiSend(DIGEST_PATH + "/refresh", "POST");
      } catch (e) {
        setRefreshNote(refreshFailureWords(e instanceof ApiError ? e.body : ""));
        return;
      }
      const start = Date.now();
      while (Date.now() - start < REFRESH_POLL_MS) {
        await new Promise((r) => setTimeout(r, 5000));
        try {
          // A sample is never a new digest: only the reader's own answer ends the wait, and any one does while a sample shows.
          const j = own<{ meta?: { generated_at?: string } }>(await queryClient.fetchQuery({ ...apiQuery<{ meta?: { generated_at?: string } }>(DIGEST_PATH), staleTime: 0 }));
          if (j?.meta?.generated_at && (!digest || sample || j.meta.generated_at !== digest.meta.generated_at)) {
            // fetchQuery already wrote the new digest into the cache; today's digest changed, so drop the range caches.
            void invalidateApi(queryClient, "/api/local-intelligence/history");
            break;
          }
        } catch {
          /* not generated yet or a transient failure: keep polling */
        }
      }
    } finally {
      setRefreshing(false);
    }
  };

  const refreshButton = <RefreshButton refreshing={refreshing} onClick={refreshNow} />;
  const qErr = digestQuery.error;
  const notMade = !digest && !qErr && unconfigured !== null;
  const notMadeReason = typeof unconfigured?.reason === "string" ? unconfigured.reason : undefined;
  const header = (subtitle: string, actions?: React.ReactNode) => <PageHeader icon={MapPin} title="Local" subtitle={subtitle} actions={actions} />;

  if (notMade) {
    return (
      <PageShell>
        {header("Civic intelligence digest for your hometown.")}
        <NotYetMade action={refreshButton} reason={notMadeReason} note={refreshNote} />
      </PageShell>
    );
  }
  if (!digest && qErr) {
    return (
      <PageShell>
        {header("Civic intelligence digest for your hometown.", refreshButton)}
        <FeedContext.Provider value={{ onRetry: () => void digestQuery.refetch(), retrying: digestQuery.isFetching, checkedAt: digestQuery.errorUpdatedAt ? new Date(digestQuery.errorUpdatedAt).toISOString() : null }}>
          <FeedFailed feed="Today's local digest" still="Nothing on this page can be drawn until it reads; Refresh now asks for a new one." detail={plainError(qErr instanceof ApiError ? "The digest answered " + qErr.status : qErr.message) || undefined} />
        </FeedContext.Provider>
      </PageShell>
    );
  }
  if (!digest) {
    return (
      <PageShell>
        {header("Civic intelligence digest for your hometown.")}
        <LocalLoading />
      </PageShell>
    );
  }

  const summary = digestSummary(digest, now);
  const notes = feedNotes(digest.meta.errors);
  const todayKey = digest.meta.generated_at.slice(0, 10);
  const itemsFor = (k: SectionKey): (Item | HistoryItem)[] => (range === "day" ? digest[k].items : hist?.sections?.[k]?.items ?? []);
  const counts = Object.fromEntries(SECTION_KEYS.map((k) => [k, itemsFor(k).length])) as Record<SectionKey, number>;
  const totalItems = SECTION_KEYS.reduce((a, k) => a + counts[k], 0);
  const rangeLoading = range !== "day" && !hist && rangeQuery.isLoading;
  const coverage =
    range === "day"
      ? totalItems + " items today"
      : hist
        ? fmtRangeDate(hist.first_date, hist.window_days) + " – " + fmtRangeDate(hist.last_date, hist.window_days) + " · " + totalItems + " items · " + hist.days_covered + "/" + hist.window_days + " days covered"
        : rangeQuery.error ? "this window could not be read" : "loading…";
  const historyFailed = (q: { error: unknown; refetch: () => unknown; isFetching: boolean; errorUpdatedAt: number }, what: string) =>
    q.error ? (
      <FeedContext.Provider value={{ onRetry: () => void q.refetch(), retrying: q.isFetching, checkedAt: q.errorUpdatedAt ? new Date(q.errorUpdatedAt).toISOString() : null }}>
        <FeedFailed feed={what} still="Today's digest above is unaffected." detail={plainError(q.error instanceof Error ? q.error.message : String(q.error)) || undefined} />
      </FeedContext.Provider>
    ) : undefined;
  const open = (k: SectionKey) => setSection(k);
  const openKey: SectionKey | null = section === "all" ? null : section;

  return (
    <PageShell>
      {header(digest.meta.city + (digest.meta.state ? ", " + digest.meta.state : "") + " — civic intelligence digest.", <>{sample && <SampleMark sample={sample} />}<LocalHeaderStats digest={digest} now={now} />{refreshButton}</>)}
      {refreshNote && <p role="status" className="text-[13.5px] text-ash">{refreshNote}</p>}
      {summary.stale && <StaleNote digest={digest} now={now} />}

      <SampledScope sample={sample}>
      {/* The answer first: what today's digest holds, and whether its sources answered */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)] gap-6 items-stretch">
        <TodayHero digest={digest} now={now} onOpen={open} />
        <SourcesPanel digest={digest} now={now} />
      </div>

      {/* When it happened: the month as lanes, the year as a grid */}
      <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-6 items-stretch">
        <RecentLanes month={month} now={now} onOpen={open} failed={historyFailed(monthQuery, "The last month of digests")} />
        <YearGrid year={year} now={now} failed={historyFailed(yearQuery, "The year of digests")} />
      </div>

      {/* Every section, by range */}
      <section data-region="browse" className="flex flex-col gap-4 min-w-0">
        <TabBar
          tabs={RANGE_TABS}
          active={range}
          onChange={setRange}
          // The browse band carries its own small Sample mark, so the sample stays named after scrolling past the top (Pulse ISA F67).
          right={<span className="flex items-center gap-3 min-w-0">{sample && <SampleMark sample={sample} compact />}<span className="hidden sm:inline font-mono text-[12.5px] text-pewter tabular-nums">{coverage}</span></span>}
        />
        <p className="sm:hidden font-mono text-[12.5px] text-pewter">{coverage}</p>
        <SectionPicker active={section} counts={counts} total={totalItems} onChange={setSection} />
        {openKey === null ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-6 items-stretch">
            {SECTION_KEYS.map((k) => {
              const earlier = (month?.sections?.[k]?.items ?? []).filter((it) => it.digest_date !== todayKey);
              const items = itemsFor(k);
              return (
                <SectionCard
                  key={k}
                  k={k}
                  rows={range === "day" ? cardRows(digest[k].items, earlier, CARD_ROWS) : cardRows(items, [], CARD_ROWS)}
                  count={items.length}
                  range={range}
                  status={range === "day" ? digest[k].source_status : undefined}
                  daysWithData={range === "day" ? undefined : hist?.sections?.[k]?.days_with_data}
                  spark={dayBins(month?.sections?.[k]?.items ?? digest[k].items, 30, now)}
                  loading={rangeLoading}
                  now={now}
                  onOpen={() => open(k)}
                />
              );
            })}
          </div>
        ) : (
          <SectionDetail
            key={openKey + range}
            k={openKey}
            items={itemsFor(openKey)}
            range={range}
            status={range === "day" ? digest[openKey].source_status : undefined}
            daysWithData={range === "day" ? undefined : hist?.sections?.[openKey]?.days_with_data}
            month={month}
            notes={notes.filter((n) => n.section === openKey)}
            now={now}
          />
        )}
      </section>
      </SampledScope>
    </PageShell>
  );
}
