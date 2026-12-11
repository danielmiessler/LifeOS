"use client";

// /air (Pulse ISA F44, ISC-994): the air now on one AQI dial, every reading against its healthy band, each monitor as
// its own card, and when each one last reported. The drawn parts live in AirViews.tsx.
import { ApiError, useApi } from "@/lib/api";
import { sampleOf } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { Wind } from "lucide-react";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import { AirKey, AirNow, HealthyBands, MonitorCard, Reporting, agoWords, type AirMonitor, type OfflineMonitor } from "./AirViews";

interface AirData {
  fetched_at: string | null;
  count: number;
  worst_aqi: number | null;
  worst_label: string | null;
  monitors: AirMonitor[];
  // A monitor not heard from in the last hour: not counted, not graded, listed with its last reading.
  offline?: OfflineMonitor[];
  /** False when no monitor was ever connected; `reason` then says so in plain words. */
  configured?: boolean;
  reason?: string;
  error?: string;
}

export default function AirPage() {
  const { data: air = null, error: airError } = useApi<AirData>("/api/life/air", { refetchInterval: 60_000 });
  // Shown only while there is no good data (a failed background refetch keeps the last reading).
  const error = !air && airError ? (airError instanceof ApiError ? "the reading service answered with an error (HTTP " + airError.status + ")" : "the reading service did not answer") : null;

  if (error) {
    return (
      <PageShell>
        <PageHeader icon={Wind} title="Air" subtitle="Indoor and outdoor air quality across your monitors." />
        <QuietState tone="warn" icon={<Wind size={18} />} title="Air quality is unavailable right now" body={"The page could not read the monitors: " + error + ". It tries again every minute."} />
      </PageShell>
    );
  }

  const now = Date.now();
  const monitors = air?.monitors ?? [];
  const offline = air?.offline ?? [];
  const sorted = [...monitors].sort((a, b) => {
    const aOut = a.type === "outdoor" ? 1 : 0;
    const bOut = b.type === "outdoor" ? 1 : 0;
    return aOut - bOut || a.name.localeCompare(b.name);
  });
  const cachedAgo = air?.fetched_at ? agoWords(now - Date.parse(air.fetched_at)) : "unknown";
  // No monitor ever connected: the page draws the shipped sample's monitors under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(air);

  return (
    <PageShell>
      <PageHeader icon={Wind} title="Air" subtitle="Indoor and outdoor air quality across your monitors." actions={sample ? <SampleMark sample={sample} /> : undefined} />
      {sorted.length === 0 && offline.length === 0 ? (
        <EmptyStateGuide
          section="Air Quality"
          description={air?.reason ?? "Indoor and outdoor air readings from AirGradient monitors appear here once a monitor is connected."}
          hideInterview
          daPromptExample="walk me through connecting my AirGradient monitors"
        />
      ) : (
        <div className="flex flex-col gap-6 min-w-0">
          {sorted.length > 0 && <AirNow monitors={sorted} offline={offline} worstAqi={air?.worst_aqi ?? null} worstLabel={air?.worst_label ?? null} cachedAgo={cachedAgo} />}
          <div className={"grid gap-6 min-w-0 " + (sorted.length > 0 ? "xl:grid-cols-[minmax(0,1.75fr)_minmax(0,1fr)]" : "")}>
            {sorted.length > 0 && <HealthyBands monitors={sorted} />}
            <div className="flex flex-col gap-6 min-w-0">
              <Reporting monitors={sorted} offline={offline} now={now} />
              {sorted.length > 0 && <AirKey />}
            </div>
          </div>
          {sorted.length > 0 && (
            <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3 min-w-0">
              {sorted.map((m, i) => <MonitorCard key={m.id} m={m} i={i} now={now} />)}
            </div>
          )}
        </div>
      )}
    </PageShell>
  );
}
