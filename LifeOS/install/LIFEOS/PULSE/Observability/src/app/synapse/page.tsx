"use client";
// /synapse: the input router made visible (Pulse ISA F44, ISC-891). The views are in SynapseViews.tsx and take their data
// as props; this page reads GET /api/synapse (the Pulse synapse module, which puts together the ledger worker, the
// Knowledge Archive scan, the bookmark counts and the input catalogue on the server, kept 60 s), keeps the tab in the
// hash (#stats, #system) and mounts the views. Every 60 s it reads again; the read pauses while the tab is hidden.
import { useEffect, useMemo, useState } from "react";
import { BarChart3, BookOpen, Radio, Share2 } from "lucide-react";
import { useApi } from "@/lib/api";
import { PageShell, PageHeader, TabBar, type TabSpec } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleStrip from "@/components/SampleStrip";
import { sampleOf } from "@/lib/samples";
import { agoWords, cleanSynapse, streamOf } from "./synapseData";
import {
  AboutRegion, AlertsRegion, BookmarksRegion, DayRegion, Degraded, FlowRegion, HowRegion, InputsRegion, KnowledgeRegion, LedgerRegion, LoopRegion,
  NumbersExplained, SheetRegion, StreamRegion, SynapseHeaderStats, SynapseSampled, type StateFilter,
} from "./SynapseViews";

type TabId = "stream" | "stats" | "system";
const TABS: TabSpec<TabId>[] = [
  { id: "stream", label: "Stream", icon: Radio },
  { id: "stats", label: "Stats", icon: BarChart3 },
  { id: "system", label: "System", icon: BookOpen },
];
const REFRESH_MS = 60_000;

export default function SynapsePage() {
  const q = useApi<unknown>("/api/synapse", { refetchInterval: REFRESH_MS });
  const view = q.data !== undefined ? cleanSynapse(q.data) : null;
  const data = view?.kind === "ok" ? view.data : null;
  // Synapse never set up arrives as the shipped sample, drawn whole under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(q.data);
  const [now, setNow] = useState(() => Date.now());
  const [tab, setTab] = useState<TabId>("stream");
  const [origin, setOrigin] = useState("all");
  const [state, setState] = useState<StateFilter>("all");
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000); // not-data: the clock for the "N min ago" labels and the dial's hand
    return () => clearInterval(t);
  }, []);
  // Hash deep links: /synapse#stats, /synapse#system. Read once on mount.
  useEffect(() => {
    const h = window.location.hash.replace("#", "");
    if (h === "stats" || h === "system" || h === "stream") setTab(h);
  }, []);
  const switchTab = (t: TabId) => {
    setTab(t);
    window.history.replaceState(null, "", t === "stream" ? window.location.pathname : "#" + t);
  };

  const stream = useMemo(() => (data ? streamOf(data) : []), [data]);
  const at = q.dataUpdatedAt || now;
  const retry = { onRetry: () => void q.refetch(), retrying: q.isFetching, checkedAt: q.errorUpdatedAt ? new Date(q.errorUpdatedAt).toISOString() : null };
  const failed = q.isError || view?.kind === "failed";

  return (
    <PageShell>
      {/* A sampled page draws inside the calm-sample scope (data-sampled); each region says Sample in its own header. */}
      <SynapseSampled.Provider value={!!sample}>
      <div className="contents" data-sampled={sample ? "true" : undefined}>
      <PageHeader
        icon={Share2}
        title="Synapse"
        subtitle="The input router: one way in, the right home out. Capture, keep in the amber ledger, grade, route, resurface."
        actions={data ? <SynapseHeaderStats data={data} now={now} /> : undefined}
      />
      {/* The page's one make-it-yours action, on its own strip under the header's figures (Pulse ISA F67). */}
      {data && <SampleStrip sample={sample} note="Invented captures, notes and bookmarks, to show what Synapse catches and where it routes them once your own capture source is set up." />}

      {view?.kind === "unconfigured" && (
        <EmptyStateGuide
          section="Synapse"
          description="Synapse is the input router: it catches what is worth keeping (a page, a bookmark, a spoken thought, a feed item), grades it and routes it to a note, an issue or a sheet. It starts once a capture source is set up."
          hideInterview
          daPromptExample="help me set up Synapse to capture and route what I read"
        />
      )}

      {!data && view?.kind !== "unconfigured" && (
        failed ? (
          <FeedContext.Provider value={retry}>
            <FeedFailed feed="The Synapse report" still="Nothing on this page reads without it; the dial, the flow and the stream draw once it answers."
              detail={(view?.kind === "failed" ? plainError(view.detail) : q.error ? plainError(q.error.message) : "") || undefined} />
          </FeedContext.Provider>
        ) : (
          <p className="text-[14px] text-ash">Reading what Synapse caught…</p>
        )
      )}

      {data && (
        <>
          <Degraded data={data} />
          <div className="grid gap-6 grid-cols-1 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] items-stretch">
            <DayRegion data={data} now={at} />
            <FlowRegion data={data} />
          </div>

          <TabBar
            tabs={TABS}
            active={tab}
            onChange={switchTab}
            right={
              <span className="flex items-center gap-2 font-mono text-[12px] text-pewter whitespace-nowrap">
                <span aria-hidden className="inline-block w-1.5 h-1.5 rounded-full" style={{ background: q.isError ? "var(--flare)" : "var(--ok)" }} />
                {q.isError ? "last read failed" : "updated " + agoWords(new Date(at).toISOString(), now) + " · every 60 s"}
              </span>
            }
          />

          {tab === "stream" && (
            <>
              <AlertsRegion alerts={data.alerts} now={now} />
              <StreamRegion items={stream} now={now} origin={origin} setOrigin={setOrigin} state={state} setState={setState} showAll={showAll} setShowAll={setShowAll} />
            </>
          )}

          {tab === "stats" && (
            <>
              <div className="grid gap-6 grid-cols-1 xl:grid-cols-2 items-stretch">
                <LedgerRegion data={data} />
                <KnowledgeRegion data={data} />
                {data.sheet.length > 0 && <SheetRegion data={data} />}
                <BookmarksRegion data={data} />
              </div>
              <NumbersExplained />
            </>
          )}

          {tab === "system" && (
            <>
              <LoopRegion data={data} />
              <InputsRegion data={data} />
              <div className="grid gap-6 grid-cols-1 xl:grid-cols-2 items-stretch">
                <AboutRegion />
                <HowRegion data={data} now={now} />
              </div>
            </>
          )}
        </>
      )}
      </div>
      </SynapseSampled.Provider>
    </PageShell>
  );
}
