"use client";
// /business (Pulse ISA ISC-839): the latest month's revenue, accounts, deal speed, weeks, industry mix, prices, the
// month-over-month baseline and the company profile. The views are in BusinessViews.tsx and take their data as props;
// businessReport.ts reads the report's markdown into facts. This page only reads the route and lays them out.
import { useMemo } from "react";
import { useApi } from "@/lib/api";
import { notSetUp, sampleOf } from "@/lib/samples";
import SampleStrip from "@/components/SampleStrip";
import { Building2 } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedFailed, plainError } from "@/app/today/sections";
import { readProfile, readReport, type BusinessData } from "./businessReport";
import { BusinessBody, BusinessHeaderStats, BusinessNotSetUp } from "./BusinessViews";

const SUBTITLE = "Revenue streams, customers, deals, pipeline.";

export default function BusinessPage() {
  const business = useApi<BusinessData>("/api/life/business", { retry: false });
  const data = business.data ?? null;
  const report = useMemo(() => readReport(data), [data]);
  const profile = useMemo(() => readProfile(data?.companyOverview, data?.businessOverview), [data]);
  const sample = sampleOf(data);

  if (business.error && !data) {
    return (
      <PageShell>
        <PageHeader title="Business" subtitle={SUBTITLE} icon={Building2} />
        <FeedFailed feed="The business report" still="This page reads only the business report, so nothing else is drawn until it loads."
          detail={plainError(business.error instanceof Error ? business.error.message : String(business.error)) || undefined} />
      </PageShell>
    );
  }
  if (!data) {
    return (
      <PageShell>
        <PageHeader title="Business" subtitle={SUBTITLE} icon={Building2} />
        <p className="text-[14px] font-medium text-pewter">Reading the business report…</p>
      </PageShell>
    );
  }
  // Never set up and no shipped sample over it: the setup state. With the sample, the page draws it under its mark (Pulse ISA F67).
  if (notSetUp(data)) {
    return (
      <PageShell>
        <PageHeader title="Business" subtitle={SUBTITLE} icon={Building2} />
        <BusinessNotSetUp reason={data.reason} />
      </PageShell>
    );
  }
  return (
    <PageShell>
      <PageHeader title="Business" subtitle={SUBTITLE} icon={Building2} actions={<BusinessHeaderStats report={report} />} />
      {/* The page's one make-it-yours action stands on its own strip under the figures (Pulse ISA F67); each card says Sample in its header. */}
      <SampleStrip sample={sample} note="An invented studio's month, to show what this page draws from your own revenue reports. None of these companies or figures are real." />
      <BusinessBody data={data} report={report} profile={profile} />
    </PageShell>
  );
}
