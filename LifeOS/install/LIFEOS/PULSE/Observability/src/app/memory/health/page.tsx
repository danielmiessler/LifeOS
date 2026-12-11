"use client";

// Pulse ISA F59: the health of relationship memory. The page reads /api/memory/vitals once a minute and draws it;
// the drawing itself is MemoryHealthView, kept apart so a test can render it from a fixture.
import { useEffect, useState } from "react";
import { HeartPulse } from "lucide-react";
import { useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import { MemoryHealthView, type Vitals } from "./MemoryHealthView";

const POLL_MS = 60_000;

export default function MemoryHealthPage() {
  const { data, isError } = useApi<Vitals>("/api/memory/vitals", { refetchInterval: POLL_MS, staleTime: 30_000 });
  // Nothing remembered yet: the page draws the shipped sample under its mark (Pulse ISA F67).
  const sample = sampleOf(data);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), POLL_MS); return () => clearInterval(t); }, []);

  return (
    <PageShell>
      <PageHeader icon={HeartPulse} title="Memory health" subtitle="Whether my memory of you, of myself and of the people around us is being updated, is healthy, and is learning from what you tell me"
        actions={sample ? <SampleMark sample={sample} /> : undefined} />
      {isError || !data || data.available === false ? (
        <QuietState tone={isError ? "warn" : "quiet"} icon={<HeartPulse className="w-4 h-4" />} title={isError ? "The memory read is unavailable" : data?.reason ?? "Reading the health of memory"}
          body={isError ? "The memory system keeps running on its own; its health draws here when Pulse answers." : "How often each memory is updated, whether the parts that keep it are running, and whether it is learning."} />
      ) : (
        <div data-sampled={sample ? "" : undefined} className="min-w-0">
          <MemoryHealthView data={data} now={now} mark={sample ? <SampleMark sample={sample} compact /> : undefined} />
        </div>
      )}
    </PageShell>
  );
}
