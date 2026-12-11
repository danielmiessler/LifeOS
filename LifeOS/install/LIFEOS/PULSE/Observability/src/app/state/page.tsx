"use client";
/**
 * /state — the state system you can see (Loop ISA F-lanes). Four lanes move you from current state to ideal state: what is
 * true now is kept fresh, what you want is kept written down, each gap gets its next move, and Vigil decides what reaches
 * your phone. Each lane shows its job, one number that says whether it is working, and every workflow in it with when it
 * last ran. The page reads /api/ideal-state/lanes (LIFEOS/LOOP/Lanes.ts) and holds no data.
 */
import { useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { notSetUp, sampleOf, type SampleTag } from "@/lib/samples";
import { fmtWeekdayClock } from "@/lib/time";
import { Workflow } from "lucide-react";
import { EmptyState, PageHeader, PageShell, Panel, Pill, type Dim } from "@/components/ui/chrome";

type Tone = "ok" | "warn" | "err" | "neutral";
type Run = { name: string; last: string | null; status: string | null };
type Lane = { id: string; title: string; job: string; measure: { value: string; detail: string; tone: Tone } | null; workflows: Run[] };
type Report = { configured: boolean; generated: string; lanes: Lane[]; unavailable: string[]; reason?: string; sample?: SampleTag };

const TONE: Record<Tone, Dim> = { ok: "ok", warn: "warn", err: "err", neutral: "neutral" };
/** A run's state in words and colour: ran fine, failed, or never ran on this install. */
function runState(r: Run): { label: string; dim: Dim } {
  if (!r.status) return { label: "Never ran", dim: "neutral" };
  if (r.status === "succeeded") return { label: "Ran", dim: "ok" };
  if (r.status === "running") return { label: "Running", dim: "blue" };
  return { label: r.status === "failed" ? "Failed" : r.status.replace(/^./, (c) => c.toUpperCase()), dim: r.status === "failed" ? "err" : "warn" };
}

function LaneCard({ lane, n }: { lane: Lane; n: number }) {
  const m = lane.measure;
  return (
    <Panel as="section" className="flex flex-col gap-4 min-w-0">
      <div className="min-w-0">
        <div className="text-[12px] font-semibold tracking-[0.14em] text-pewter">LANE {n}</div>
        <h2 className="mt-1 text-[22px] font-light text-halo leading-tight">{lane.title}</h2>
        <p className="mt-1.5 text-[14px] leading-snug text-ash">{lane.job}</p>
      </div>
      <div className="min-w-0">
        {m ? (
          <>
            <Pill dim={TONE[m.tone]} className="text-[15px]">{m.value}</Pill>
            <p className="mt-1.5 text-[13px] leading-snug text-pewter">{m.detail}</p>
          </>
        ) : (
          <p className="text-[13px] text-pewter">This lane's number could not be read just now.</p>
        )}
      </div>
      <ul className="flex flex-col divide-y divide-line-1 min-w-0">
        {lane.workflows.map((r) => {
          const s = runState(r);
          return (
            <li key={r.name} className="flex items-center justify-between gap-3 py-2 min-w-0">
              <span className="text-[13.5px] text-ash truncate min-w-0" title={r.name}>{r.name}</span>
              <span className="flex items-center gap-2 shrink-0">
                <Pill dim={s.dim}>{s.label}</Pill>
                {r.last && <span className="font-mono text-[12px] text-pewter">{fmtWeekdayClock(r.last)}</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}

export default function StatePage() {
  const q = useApi<Report>("/api/ideal-state/lanes", { retry: false, refetchInterval: 60_000 });
  const report = q.data ?? null;
  // An install with no lanes file draws the shipped sample lanes under a mark (Pulse ISA F67); the answer keeps configured:false.
  const sample = sampleOf(report);
  return (
    <PageShell>
      <PageHeader
        icon={Workflow}
        title="State"
        subtitle="What keeps moving you from current state to ideal state: four lanes, what runs in each, and whether it is working."
        actions={sample ? <SampleMark sample={sample} /> : undefined}
      />
      {q.isError && <EmptyState icon={Workflow} title="The lanes could not be read" hint="Pulse could not reach the Loop's report. It retries every minute." />}
      {report && notSetUp(report) && <EmptyState icon={Workflow} title="No lanes set up yet" hint={report.reason} />}
      {report && (report.configured || sample) && (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 2xl:grid-cols-4">
          {report.lanes.map((lane, i) => <LaneCard key={lane.id} lane={lane} n={i + 1} />)}
        </div>
      )}
      {report?.configured && report.unavailable.length > 0 && (
        <p className="text-[13px] text-pewter">Could not read: {report.unavailable.join("; ")}</p>
      )}
    </PageShell>
  );
}
