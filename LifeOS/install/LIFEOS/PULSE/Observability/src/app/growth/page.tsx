"use client";
// /growth (Pulse ISA F44, ISC-883): the newsletter audience and its pace, daily signups, channels, list health, today,
// YouTube, web traffic and the goals the audience feeds. The views are in GrowthViews.tsx and take their data as props;
// growthData.ts holds the arithmetic. This page only reads the routes and lays them out.
import { useApi } from "@/lib/api";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { own, sampleOf } from "@/lib/samples";
import SampleStrip from "@/components/SampleStrip";
import { TrendingUp } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import type { GoalsData, GrowthData } from "./growthData";
import { GrowthBody, GrowthHeaderStats } from "./GrowthViews";

const SUBTITLE = "Audience and reach across the channels you connect.";

export default function GrowthPage() {
  const growth = useApi<GrowthData>("/api/life/growth", { retry: false });
  const goals = useApi<GoalsData>("/api/life/goals", { retry: false });
  // The goals card links to Campaigns for each goal's pace only where this install has that page.
  const campaignsOn = useEnabledModules()({ module: "campaigns" });
  const data = growth.data ?? null;
  // No audience source ever connected: the page draws the shipped sample under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(data);

  if (growth.error && !data) {
    const raw = growth.error instanceof Error ? growth.error.message : String(growth.error);
    return (
      <PageShell>
        <PageHeader title="Growth" subtitle={SUBTITLE} icon={TrendingUp} />
        <FeedContext.Provider value={{ onRetry: () => void growth.refetch(), retrying: growth.isFetching }}>
          <FeedFailed feed="The audience numbers" still="This page reads only the audience numbers, so nothing else is drawn until they load."
            detail={plainError(raw) || undefined} />
        </FeedContext.Provider>
      </PageShell>
    );
  }
  if (!data) {
    return (
      <PageShell>
        <PageHeader title="Growth" subtitle={SUBTITLE} icon={TrendingUp} />
        <p className="text-[14px] font-medium text-pewter">Reading the audience numbers…</p>
      </PageShell>
    );
  }
  return (
    <PageShell>
      <PageHeader title="Growth" subtitle={SUBTITLE} icon={TrendingUp} actions={<GrowthHeaderStats data={data} />} />
      {/* The page's one make-it-yours action stands on its own strip under the figures (Pulse ISA F67); each card says Sample in its header. */}
      <SampleStrip sample={sample} note="An invented newsletter, channel and website, to show what this page draws once your own audience is connected. None of these numbers are yours." />
      {/* A sampled TELOS's goals sit under this page's mark only while the page itself is the sample; beside the reader's own
          audience, only their own goals are drawn (ISC-1326). */}
      <GrowthBody data={data} goals={(sample ? goals.data : own(goals.data)) ?? null} campaignsOn={campaignsOn} />
    </PageShell>
  );
}
