"use client";

import { useState } from "react";
import { useApi, apiSend, ApiError } from "@/lib/api";
import { fmtDateTime } from "@/lib/time";
import { RefreshCw, ListOrdered } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import { sampleOf, type SampleTag } from "@/lib/samples";
import { SampledCards } from "@/app/atlas/atlasMarks";
import { countWord } from "@/lib/count-words";
import { withLocalTimes, CategoryRegion, FocusRegion, InputsRegion, PriorityMatrix, RankChart, balanceColumns, categoryColor, orderCategories, plainSourceError, type Recommendation } from "./PrioritizeViews";

interface LatestJson {
  version: number;
  generated_at: string;
  model: string;
  vendor: string;
  lane: string;
  input_fingerprint: string;
  inputs: Record<string, number>;
  errors: Record<string, string>;
  summary: string;
  focus: string[];
  dropped: number;
  recommendations: Recommendation[];
}

interface StatusJson {
  last_check_at: string;
  last_generated_at: string | null;
  last_skip_reason: string | null;
  last_error: string | null;
  runs: number;
  skips: number;
}

interface PrioritizeResponse {
  latest: LatestJson | null;
  status: StatusJson | null;
  dismissed_count: number;
  configured?: false;
  reason?: string;
  /** The shipped sample's tag while Prioritize has never run (Pulse ISA F67). */
  sample?: SampleTag;
}

function formatRelativeTime(iso: string): string {
  const now = new Date();
  const then = new Date(iso);
  const diffMs = now.getTime() - then.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);

  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${diffDays}d ago`;
}

function formatAbsoluteTime(iso: string): string {
  return fmtDateTime(iso);
}

export default function PrioritizePage() {
  const [refreshing, setRefreshing] = useState(false);
  // Plain words when a refresh could not start (for example, the Prioritize skill is not installed here).
  const [runNote, setRunNote] = useState<string | null>(null);
  // After a manual refresh, poll every 10s for up to 3 minutes.
  const [pollUntil, setPollUntil] = useState(0);
  const { data: apiData, error: apiError, refetch } = useApi<PrioritizeResponse>("/api/prioritize", {
    refetchInterval: () => (Date.now() < pollUntil ? 10000 : false),
  });
  const data = apiData ?? null;
  const error = apiError ? String(apiError) : null;

  const handleRefresh = async () => {
    setRefreshing(true);
    setRunNote(null);
    try {
      await apiSend("/api/prioritize/run", "POST");
      setPollUntil(Date.now() + 180000);
    } catch (e) {
      // The run did not start, so there is nothing to poll for; say why.
      let why = "The refresh could not start.";
      if (e instanceof ApiError) { try { const b = JSON.parse(e.body); if (typeof b.unavailable === "string") why = `${b.unavailable}.`; } catch { /* keep the generic line */ } }
      setRunNote(why);
    } finally {
      setRefreshing(false);
    }
  };

  const handleDismiss = async (id: string) => {
    await apiSend("/api/prioritize/dismiss", "POST", { id });
    // Refetch to update the UI
    await refetch();
  };

  if (error) {
    return (
      <PageShell>
        <PageHeader icon={ListOrdered} title="Prioritize" />
        <QuietState tone="warn" icon={<ListOrdered size={18} />} title="Prioritize could not be read just now" body="Pulse did not answer for the ranking. The last run is still saved; reload in a moment." />
      </PageShell>
    );
  }

  if (!data) {
    return (
      <PageShell>
        <div className="text-pewter text-[14px]">Loading…</div>
      </PageShell>
    );
  }

  const { latest, status } = data;
  const now = Date.now();
  // Never run: the page draws the shipped sample under its mark, and nothing on it writes (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(data);

  const inputTotal = latest ? Object.values(latest.inputs).reduce((a, b) => a + b, 0) : 0;
  // A sample is an example run, not a live one: no clock, no model id, no check line and no Refresh (Pulse ISA F67).
  const subtitle = latest && sample
    ? `Sample · an example run that read ${countWord(inputTotal, "input")} from ${countWord(Object.keys(latest.inputs).length, "source")}`
    : latest && status
      ? `${formatRelativeTime(latest.generated_at)} · ${formatAbsoluteTime(latest.generated_at)} · ${latest.model} · ${inputTotal} inputs`
      : "No data yet";

  const recs = latest?.recommendations ?? [];
  const order = orderCategories(recs);
  const focus = latest ? recs.filter((r) => latest.focus.includes(r.id)) : [];

  return (
    <PageShell>
      <PageHeader
        icon={ListOrdered}
        title="Prioritize"
        subtitle={<span className="flex flex-col gap-0.5">
          <span className="font-mono text-[13px] text-ash">{subtitle}</span>
          {/* when it last looked, and why it wrote nothing new, in local times (it used to float alone below the focus cards) */}
          {!sample && status?.last_check_at && (status.last_skip_reason || status.last_generated_at) && (
            <span data-check-line className="text-[12.5px] text-pewter">
              Checked {withLocalTimes(status.last_check_at)} · {status.last_skip_reason ? withLocalTimes(status.last_skip_reason) : "generated " + withLocalTimes(status.last_generated_at!)}
            </span>
          )}
        </span>}
        actions={
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
          {sample && <SampleMark sample={sample} />}
          {!sample && <button
            onClick={handleRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 bg-transparent border-0 border-b border-[color:var(--hand)] rounded-none px-0 pb-0.5 font-sans text-[13.5px] font-bold text-hand cursor-pointer disabled:opacity-60 disabled:cursor-default whitespace-nowrap"
          >
            <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} />
            {refreshing ? "Refreshing…" : "Refresh now"}
          </button>}
          </span>
        }
      />

      <SampledCards sample={sample}>
      {/* The summary and the three in focus are the page's answer and read first (F44 ISC-1042). */}
      {latest?.summary && <FocusRegion summary={latest.summary} focus={focus} now={now} />}

      {status?.last_error && <QuietState tone="warn" title="The last run stopped with an error" body={plainSourceError(status.last_error)} />}


      {runNote && <div className="text-pewter text-[14px] -mt-3">{runNote}</div>}

      {!latest && (
        <QuietState icon={<ListOrdered size={18} />} title="No recommendations yet" body={data.reason ?? "Recommendations appear here after a Prioritize run."} />
      )}

      {latest && (
        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] min-w-0">
          {recs.length > 0 ? <RankChart recs={recs} order={order} now={now} /> : <QuietState title="Nothing ranked this run" body="Every source was read and nothing rose above the line." />}
          <div className="flex flex-col gap-5 min-w-0">
            <InputsRegion inputs={latest.inputs} errors={latest.errors ?? {}} model={sample ? null : latest.model} runs={status?.runs} skips={status?.skips} dismissed={data.dismissed_count} />
            {recs.length > 0 && <PriorityMatrix recs={recs} />}
          </div>
        </div>
      )}

      {/* One section per category, each in its own colour, in two columns of near-equal height; on a narrow screen the
          columns dissolve and the cards stand in the page's order */}
      {latest && order.length > 0 && (
        <div data-category-columns className="flex flex-col gap-5 lg:grid lg:grid-cols-2 lg:items-start min-w-0">
          {balanceColumns(order, recs).map((col, ci) => (
            <div key={ci} className="contents lg:flex lg:flex-col lg:gap-5 min-w-0">
              {col.map((category) => (
                <div key={category} className="min-w-0" style={{ order: order.indexOf(category) }}>
                  <CategoryRegion category={category} recs={recs.filter((r) => r.category === category)} color={categoryColor(order, category)} now={now} onDismiss={sample ? undefined : handleDismiss} />
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      </SampledCards>
    </PageShell>
  );
}
