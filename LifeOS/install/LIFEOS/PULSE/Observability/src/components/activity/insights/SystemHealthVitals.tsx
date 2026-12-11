"use client";

import { useMemo } from "react";
import { useApi } from "@/lib/api";
import { sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { Volume2, Terminal } from "lucide-react";

// ─── System Health Vitals (Widget 18) ───
// Two quiet marks on the /agents title line (Pulse ISA F49): voice delivery and hook failures, polled every 30s.
// The Documentation mark (hard-coded "Fresh") and the Active count (the verdict's own number) were dropped there.
// A log no session has ever written is drawn from its shipped sample (Pulse ISA F67), under a Sample mark per source.

type Status = "healthy" | "degraded" | "failing" | "unknown";
export interface HealthData {
  /** Null when no voice event has been recorded or the read failed: the mark then reads "—", never a made-up 100%. */
  voiceHealth: { rate: number | null; status: Status };
  hookReliability: {
    failsPerHour: number | null;
    status: Status;
  };
}

const STATUS_COLORS: Record<string, string> = {
  healthy: "text-halo",
  degraded: "text-warn",
  failing: "text-flare",
  unknown: "text-pewter",
};

const STATUS_DOTS: Record<string, string> = {
  healthy: "bg-ok",
  degraded: "bg-warn",
  failing: "bg-flare",
  unknown: "bg-slate",
};

export default function SystemHealthVitals() {
  // Each read is shared through the query cache. A failed read, or one with no events yet, reads "—" below.
  const voiceQ = useApi<{ summary?: { successRate?: number }; sample?: SampleTag }>("/api/observability/voice-events", { refetchInterval: 30000, retry: false });
  const failuresQ = useApi<{ summary?: { recent24h?: number }; sample?: SampleTag }>("/api/observability/tool-failures", { refetchInterval: 30000, retry: false });

  const pending = voiceQ.isPending || failuresQ.isPending;
  const voice = voiceQ.isError ? null : voiceQ.data;
  const failures = failuresQ.isError ? null : failuresQ.data;

  const health = useMemo<HealthData | null>(() => {
    // The bar stays hidden until the first round of reads has settled.
    if (pending) return null;
    return vitalsOf(voice, failures);
  }, [pending, voice, failures]);

  if (!health) return null;
  return <VitalsLine health={health} samples={[sampleOf(voice), sampleOf(failures)]} />;
}

/** The two marks, and one small Sample tag while either is drawn from its shipped sample; the page's action sits in the band. */
export function VitalsLine({ health, samples }: { health: HealthData; samples: Array<SampleTag | null> }) {
  const mark = samples.find((t): t is SampleTag => !!t) ?? null;
  return (
    <div data-vitals className="flex flex-wrap items-center gap-x-4 gap-y-1 shrink-0 whitespace-nowrap">
      <VitalMetric
        icon={Volume2}
        label="Voice"
        value={health.voiceHealth.rate === null ? "—" : `${Math.round(health.voiceHealth.rate)}%`}
        status={health.voiceHealth.status}
      />
      <VitalMetric
        icon={Terminal}
        label="Hooks"
        value={health.hookReliability.failsPerHour === null ? "—" : `${health.hookReliability.failsPerHour}/hr`}
        status={health.hookReliability.status}
      />
      {mark && <SampleMark sample={mark} compact />}
    </div>
  );
}

/** The marks' values from the two answers: null for a read with no summary, which the mark draws as "—". */
export function vitalsOf(voice: { summary?: { successRate?: number } } | null | undefined, failures: { summary?: { recent24h?: number } } | null | undefined): HealthData {
  const voiceRate = typeof voice?.summary?.successRate === "number" ? voice.summary.successRate : null;
  const recentFailures = typeof failures?.summary?.recent24h === "number" ? failures.summary.recent24h : null;
  const failsPerHour = recentFailures === null ? null : recentFailures / 24;
  return {
    voiceHealth: {
      rate: voiceRate,
      status: voiceRate === null ? "unknown" : voiceRate >= 90 ? "healthy" : voiceRate >= 70 ? "degraded" : "failing",
    },
    hookReliability: {
      failsPerHour: failsPerHour === null ? null : Math.round(failsPerHour * 10) / 10,
      status: failsPerHour === null ? "unknown" : failsPerHour <= 1 ? "healthy" : failsPerHour <= 5 ? "degraded" : "failing",
    },
  };
}

function VitalMetric({
  icon: Icon,
  label,
  value,
  status,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  value: string;
  status: Status;
}) {
  return (
    <div className="flex items-center gap-1.5" title={`${label}: ${value}`}>
      <div
        className={`w-[5px] h-[5px] rounded-full ${STATUS_DOTS[status]}`}
      />
      <Icon className="w-3.5 h-3.5 text-pewter" />
      <span className="text-[12.5px] font-semibold text-ash">{label}</span>
      <span
        className={`text-[13px] font-mono font-medium ${STATUS_COLORS[status]}`}
      >
        {value}
      </span>
    </div>
  );
}
