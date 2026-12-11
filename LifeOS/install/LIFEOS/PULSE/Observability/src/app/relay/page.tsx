"use client";

import { MessageSquare } from "lucide-react";
import { useApi } from "@/lib/api";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import RelayStatusCard from "@/components/RelayStatusCard";
import SampleMark from "@/components/SampleMark";
import { notSetUp, sampleOf } from "@/lib/samples";

export default function RelayPage() {
  // Same path and options as the card, so the two share one cached read.
  const status = useApi<{ available?: boolean; configured?: false; reason?: string }>("/api/relay/status", { refetchInterval: 15_000, staleTime: 5_000 });
  // A bridge never set up draws the shipped sample under its mark (Pulse ISA F67, ISC-1325); the card reads the same answer.
  const sample = sampleOf(status.data);
  return (
    <PageShell>
      <PageHeader
        icon={MessageSquare}
        title="Relay"
        subtitle="Messaging your assistant from your phone: the bridge, the guard, and the lock"
        actions={sample ? <SampleMark sample={sample} /> : undefined}
      />
      {notSetUp(status.data) ? (
        <EmptyStateGuide
          section="Relay"
          description={status.data?.reason ?? "Relay is the messaging bridge that lets you reach your assistant from your phone, once a channel is set up."}
          hideInterview
          daPromptExample="help me set up Relay so I can text my assistant"
        />
      ) : (
        <RelayStatusCard />
      )}
    </PageShell>
  );
}
