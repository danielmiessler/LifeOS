"use client";

/**
 * /hillclimb — climbs, hills and ideas (Pulse ISA F35). Reads /api/hillclimb (modules/hillclimb.ts), which reads
 * HillClimb's own ledger, its survey and its idea generations, plus the Upgrades records HillClimb filed.
 * Holds no data of its own and sends nothing but GET: decisions on filed records happen on /review, climbs start
 * from the HillClimb skill. A climb reads as a win only when HillClimb's rule recorded one (ISC-694). The drawn
 * parts live in HillClimbViews.tsx (F44, ISC-1022).
 */
import { useMemo, useState } from "react";
import { Activity, History, Lightbulb, Mountain, Ruler } from "lucide-react";
import { PageShell, PageHeader, TabBar } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import { useApi } from "@/lib/api";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { ClimbCard, ClimbGlance, ExperimentsPanel, HillsTab, HistoryGlance, IdeasTab } from "./HillClimbViews";
import type { Status } from "./hillclimbData";
import { MEASUREMENT_PATH, MeasurementTab, type MeasurementRead } from "./MeasurementTab";

type Tab = "running" | "hills" | "ideas" | "history" | "measurement";

export default function HillClimbPage() {
  const q = useApi<Status>("/api/hillclimb", { refetchInterval: 60_000 });
  const s = q.data;
  // An install that never started a climb draws the shipped sample: the header carries its mark and one action, every card
  // a compact mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(s);
  const [tab, setTab] = useState<Tab>("running");
  // How much is measured at all (ISC-1484): Assay's own read, fetched only once the tab is open.
  const m = useApi<MeasurementRead>(tab === "measurement" ? MEASUREMENT_PATH : null, { refetchInterval: 60_000, staleTime: 30_000 });
  const running = useMemo(() => (s?.climbs ?? []).filter((c) => c.status === "open").sort((a, b) => a.idleDays - b.idleDays), [s]);
  const closed = useMemo(() => (s?.climbs ?? []).filter((c) => c.status !== "open"), [s]);
  return (
    <PageShell>
      <PageHeader icon={Mountain} title="Hill Climb" subtitle="Experiments that improve the system on measurement: what is climbing now, what is worth climbing, and the ideas waiting to be tested." actions={sample ? <SampleMark sample={sample} /> : undefined} />
      {q.isError && !s && <QuietState tone="warn" icon={<Mountain className="w-4 h-4" />} title="The climbs could not be reached" body="The ledger draws here again when Pulse answers; climbs keep running either way." />}
      {!s && !q.isError && <QuietState icon={<Mountain className="w-4 h-4" />} title="Reading the climbs" body="Every climb, its experiments and the hills draw here in a moment." />}
      {s?.errors?.ledger && <QuietState tone="warn" title="The climb ledger could not be read" body={<span data-literal>{s.errors.ledger}</span>} />}
      {s && (
        <>
          {/* The climbs and their experiments head every tab; each tab then draws its own summary and its list. */}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-5 items-stretch min-w-0">
            <ClimbGlance s={s} sample={sample} />
            <ExperimentsPanel climbs={s.climbs} sample={sample} />
          </div>
          <TabBar<Tab> active={tab} onChange={setTab} tabs={[
            { id: "running", label: "Running", icon: Activity, hint: running.length },
            { id: "hills", label: "Hills", icon: Mountain, hint: s.hills.loading && !s.hills.at ? "…" : s.counts.hills },
            { id: "ideas", label: "Ideas", icon: Lightbulb, hint: s.counts.ideas },
            { id: "history", label: "History", icon: History, hint: closed.length },
            { id: "measurement", label: "Measurement", icon: Ruler },
          ]} />
          <div className="flex flex-col gap-5 min-w-0">
            {tab === "running" && (running.length === 0
              ? <QuietState icon={<Activity className="w-4 h-4" />} title="No climbs running" body="Start one with the HillClimb skill on any target worth improving." />
              : <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">{running.map((c) => <ClimbCard key={c.id} c={c} sample={sample} />)}</div>)}
            {tab === "hills" && <HillsTab s={s} sample={sample} />}
            {tab === "ideas" && <IdeasTab s={s} sample={sample} />}
            {tab === "measurement" && <MeasurementTab read={sample ? undefined : m.data} failed={m.isError} />}
            {tab === "history" && (closed.length === 0
              ? <QuietState icon={<History className="w-4 h-4" />} title="No closed climbs" body="A climb lands here once it stops, with how it ended." />
              : <>
                  <HistoryGlance closed={closed} sample={sample} />
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">{closed.map((c) => <ClimbCard key={c.id} c={c} sample={sample} />)}</div>
                </>)}
          </div>
          <p className="font-mono text-[12px] text-pewter break-words">The survey runs from the HillClimb skill · climbs start there too · decisions on <a className="underline underline-offset-4" href="/review">Review</a></p>
        </>
      )}
    </PageShell>
  );
}
