"use client";
// /health: an Overview rollup, then one tab per area: Sleep, Recovery, Activity, Mind, Labs, Supplements and Records
// (Pulse ISA F61; ISC-833 for the drawn style). Overview is one card per area and a click opens its tab; each tab holds
// that area's detail. The views are in HealthViews.tsx, HealthTabs.tsx and TrendBoard.tsx and take their data as
// props; this page only reads /api/life/health, keeps the tab in the hash (keys 1 to 8) and lays the views out.
import { useEffect, useState } from "react";
import { Activity, Brain, FileText, FlaskConical, Footprints, HeartPulse, LayoutGrid, Moon, Pill as PillIcon } from "lucide-react";
import { FreshnessIndicator, type FreshnessData } from "@/components/FreshnessIndicator";
import { ApiError, useApi } from "@/lib/api";
import { own, sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import type { LabsData } from "@/lib/labs";
import { PageShell, PageHeader, TabBar, type TabSpec } from "@/components/ui/chrome";
import TrendBoard from "./TrendBoard";
import { HealthSampleContext } from "./healthSample";
import { HealthRollup, LabsView } from "./HealthTabs";
import {
  ACCENT,
  BloodworkRegion,
  HealthEmpty,
  HealthFailed,
  HealthHeaderStats,
  LastNight,
  RecordsRegion,
  Region,
  SourcesRegion,
  SupplementsView,
  TodayRegion,
  type HealthFile,
  type HealthLive,
  type Section,
} from "./HealthViews";

interface HealthData {
  files?: HealthFile[];
  supplements?: Section[];
  metrics?: Section[];
  live?: HealthLive;
  labs?: LabsData;
  freshness?: FreshnessData;
}

type TabKey = "overview" | "sleep" | "recovery" | "activity" | "mind" | "labs" | "supplements" | "records";
const TABS: TabSpec<TabKey>[] = [
  { id: "overview", label: "Overview", icon: LayoutGrid, hint: "1" },
  { id: "sleep", label: "Sleep", icon: Moon, hint: "2" },
  { id: "recovery", label: "Recovery", icon: HeartPulse, hint: "3" },
  { id: "activity", label: "Activity", icon: Footprints, hint: "4" },
  { id: "mind", label: "Mind", icon: Brain, hint: "5" },
  { id: "labs", label: "Labs", icon: FlaskConical, hint: "6" },
  { id: "supplements", label: "Supplements", icon: PillIcon, hint: "7" },
  { id: "records", label: "Records", icon: FileText, hint: "8" },
];
const isTab = (s: string): s is TabKey => TABS.some((t) => t.id === s);

/** A record's place on the page: labs first, then the core records in their usual order. */
const PRIORITY: Record<string, number> = { METRICS: 1, FITNESS: 2, NUTRITION: 3, CONDITIONS: 4, MEDICATIONS: 5, SUPPLEMENTS: 5, PROVIDERS: 6, HISTORY: 7 };
const priority = (name: string) => (name.startsWith("lab_results") ? 0 : PRIORITY[name.toUpperCase()] ?? 99);

function NoLive({ what }: { what: string }) {
  return (
    <Region name="today" accent={ACCENT.today} title="Live" icon={HeartPulse}>
      <HealthEmpty title={"No " + what + " readings yet"} body="These draw here once a wearable has synced a day." />
    </Region>
  );
}

export default function HealthPage() {
  // The trend boards offer Year and Lifetime, so this page reads every stored day; /life reads the 180-day default.
  const query = useApi<HealthData>("/api/life/health?days=all", { retry: false });
  const { data = null, error: queryError } = query;
  // Any failed read with no data to show is a failed feed, a non-2xx reply included, never a loader that does not end.
  const error = !data && queryError ? (queryError instanceof ApiError ? `The health feed answered with status ${queryError.status}.` : String(queryError)) : null;
  const [tab, setTab] = useState<TabKey>("overview");
  // Health never connected: every tab draws the shipped sample under its mark, and the freshness pill, which would
  // vouch for the data, reads only the reader's own (Pulse ISA F67, ISC-1325, ISC-1326).
  const sample = sampleOf(data);

  const changeTab = (k: TabKey) => {
    setTab(k);
    if (typeof window !== "undefined") window.location.hash = k;
  };

  // Hash-routed tab state (matches finances/agents pattern).
  useEffect(() => {
    const apply = () => {
      const h = window.location.hash.replace(/^#/, "");
      if (isTab(h)) setTab(h);
    };
    apply();
    window.addEventListener("hashchange", apply);
    return () => window.removeEventListener("hashchange", apply);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = TABS[parseInt(e.key, 10) - 1];
      if (t) changeTab(t.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const header = (
    <PageHeader
      title="Health"
      icon={Activity}
      subtitle="Sleep, recovery, activity, labs and supplements, fully private. Press 1 to 8 to switch tabs."
      actions={
        <>
          {sample && <SampleMark sample={sample} />}
          <HealthHeaderStats live={data?.live} metrics={data?.metrics} />
          {/* A sample has no date of its own to vouch for: the pill draws only over the reader's own data. */}
          {!sample && <FreshnessIndicator freshness={own(data)?.freshness} />}
        </>
      }
    />
  );

  if (error) {
    return (
      <PageShell>
        {header}
        <HealthFailed reason={error} checkedAt={query.errorUpdatedAt ? new Date(query.errorUpdatedAt).toISOString() : null} onRetry={() => void query.refetch()} />
      </PageShell>
    );
  }
  if (!data) return <div className="p-8 text-[14px] font-medium text-pewter">Loading Health...</div>;

  const files = (data.files || []).slice().sort((a, b) => priority(a.name) - priority(b.name));
  const live = data.live;
  const hasLive = !!live && (live.current != null || live.daily.length > 0);
  const hasDays = (live?.days?.length ?? 0) > 1;
  const board = (groups: Parameters<typeof TrendBoard>[0]["groups"]) =>
    hasDays ? <TrendBoard days={live?.days ?? []} journal={live?.journal ?? []} groups={groups} /> : null;
  const sources = live?.current?.sources ?? {};

  return (
    <HealthSampleContext.Provider value={sample}>
    <PageShell>
      {header}
      <TabBar tabs={TABS} active={tab} onChange={changeTab} />
      {tab === "overview" && <HealthRollup live={live} labs={data.labs} supplements={data.supplements || []} onOpen={changeTab} />}
      {tab === "sleep" && (
        <div className="flex flex-col gap-6">
          {hasLive ? <LastNight live={live!} /> : <NoLive what="sleep" />}
          {board(["sleep"])}
        </div>
      )}
      {tab === "recovery" && (
        <div className="flex flex-col gap-6">
          {hasLive ? <TodayRegion live={live!} /> : <NoLive what="recovery" />}
          {board(["recovery"])}
        </div>
      )}
      {tab === "activity" && (
        <div className="flex flex-col gap-6">
          {!hasDays && <NoLive what="activity" />}
          {board(["activity", "body"])}
        </div>
      )}
      {tab === "mind" && (
        <div className="flex flex-col gap-6">
          {!hasDays && <NoLive what="mood or energy" />}
          {board(["mind"])}
        </div>
      )}
      {tab === "labs" && (
        <LabsView labs={data.labs}>
          <BloodworkRegion metrics={data.metrics ?? []} />
        </LabsView>
      )}
      {tab === "supplements" && <SupplementsView sections={data.supplements || []} />}
      {tab === "records" && (
        <div className="flex flex-col gap-6">
          <RecordsRegion files={files} />
          {Object.keys(sources).length > 0 && <SourcesRegion sources={sources} />}
        </div>
      )}
    </PageShell>
    </HealthSampleContext.Provider>
  );
}
