"use client";
// /life: how life is going, the affirmation, each domain, the goals and the system context (ISC-816). The views are
// in LifeViews.tsx and take their data as props; this page only reads the routes and lays them out.
//
// Every source /life reads is its own: one the reader never set up arrives as the shipped sample (Pulse ISA F67) and is
// drawn under its own mark, one set up is drawn as theirs, and the header's rollup counts only the reader's own
// (ISC-1326). A source never set up that no sample stands over draws as empty, never as its template rows.
import { useApi } from "@/lib/api";
import { notSetUp, own, sampleOf } from "@/lib/samples";
import { Activity } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import {
  ActiveGoals,
  AffirmationCard,
  DomainGrid,
  LifeHeaderStats,
  NarrativeBanner,
  NextActions,
  SparkPanel,
  SystemContextDrawer,
  type AffirmationData,
  type AirData,
  type BusinessData,
  type FinancesData,
  type GoalsData,
  type HealthData,
  type HomeData,
  type TelosOverview,
  type UserIndex,
  type WorkData,
} from "./LifeViews";

/** A source's answer as the page draws it: the reader's own or the shipped sample; never set up with neither, nothing. */
const shown = <T,>(d: T | null): T | null => (notSetUp(d) ? null : d);

export default function LifePage() {
  const homeQuery = useApi<HomeData>("/api/life/home", { retry: false });
  const home = homeQuery.data ?? null;
  const health = shown(useApi<HealthData>("/api/life/health", { retry: false }).data ?? null);
  const finances = shown(useApi<FinancesData>("/api/life/finances", { retry: false }).data ?? null);
  const business = shown(useApi<BusinessData>("/api/life/business", { retry: false }).data ?? null);
  const work = shown(useApi<WorkData>("/api/life/work", { retry: false }).data ?? null);
  const goals = shown(useApi<GoalsData>("/api/life/goals", { retry: false }).data ?? null);
  const index = shown(useApi<UserIndex>("/api/user-index", { retry: false }).data ?? null);
  const air = shown(useApi<AirData>("/api/life/air", { retry: false }).data ?? null);
  const affirmation = shown(useApi<AffirmationData>("/api/life/affirmation", { retry: false }).data ?? null);
  // The header's rollup reads TELOS through own(): a sample is never counted as the reader's (ISC-1326).
  const overview = own(useApi<TelosOverview>("/api/telos/overview", { retry: false }).data);
  // The banner draws TELOS beside the Current State; while that is the sample, so is the TELOS it draws, under one mark.
  const telosAny = useApi<TelosOverview>("/api/telos/overview", { retry: false }).data ?? null;
  // The same flag the "template content" banner reads: while it is on, the template's own placeholder dimensions are not measured.
  const template = useApi<{ templateMode?: boolean } | null>("/api/onboarding/state", { retry: false }).data?.templateMode === true;
  const homeSample = sampleOf(home);
  const ownHome = shown(home);
  // The banner carries the page's one make-it-yours action ("Begin interview"); while it stands, every other sampled card
  // carries the compact mark in its own header, so the page asks once, not beside every card (Pulse ISA F67, ISC-1325).
  const lead = homeSample?.source ?? null;
  const follows = (s: { source: string } | null) => !!s && !!lead;
  const hasActions = (ownHome?.nextActions?.length ?? 0) > 0;
  const hasSpark = !!ownHome?.spark;

  return (
    <PageShell>
      <PageHeader
        icon={Activity}
        title="Life"
        subtitle="Your current state across every domain — mood, goals, work, and the numbers behind them."
        actions={<LifeHeaderStats overview={overview} goals={own(goals)} affirmation={own(affirmation)} air={own(air)} health={own(health)} template={template} />}
      />
      {/* The answer first: how life is going as one dial with its words beside it; the affirmation and the system context beside that */}
      <div className="grid grid-cols-1 gap-x-6 gap-y-6 items-stretch xl:grid-cols-[minmax(0,2.3fr)_minmax(0,1fr)]">
        <NarrativeBanner home={home} overview={homeSample ? telosAny : overview} streak={affirmation?.active ? affirmation.streak ?? 0 : null} failed={homeQuery.isError} template={template && !homeSample} sample={homeSample} />
        <div className="flex flex-col gap-6 min-w-0">
          <AffirmationCard data={affirmation} sample={sampleOf(affirmation)} compact={follows(sampleOf(affirmation))} />
          <SystemContextDrawer index={index} template={template} sample={sampleOf(index)} compact={follows(sampleOf(index))} />
        </div>
      </div>
      <DomainGrid business={business} health={health} finances={finances} work={work} goals={goals} air={air} home={ownHome}
        samples={{ business: sampleOf(business), health: sampleOf(health), work: sampleOf(work), finances: sampleOf(finances), goals: sampleOf(goals), air: sampleOf(air) }} lead={lead} />
      <ActiveGoals goals={goals} home={ownHome} sample={sampleOf(goals)} compact={follows(sampleOf(goals))} />
      {/* Next Actions and Spark draw only when they have something to show */}
      {(hasActions || hasSpark) && (
        <div className={`grid grid-cols-1 gap-x-6 gap-y-6 ${hasActions && hasSpark ? "lg:grid-cols-2" : ""}`}>
          <NextActions home={ownHome} sample={homeSample} compact={follows(homeSample)} />
          <SparkPanel home={ownHome} sample={homeSample} compact={follows(homeSample)} />
        </div>
      )}
    </PageShell>
  );
}
