"use client";

/**
 * /assay — the eval system (Pulse ISA F74). Reads /api/assay (modules/assay.ts), which serves Assay's own overview read
 * (`Assay.ts overview --json`, Assay ISA ISC-1128); holds no data of its own. Starts and stops Assay's runs only
 * through /api/workflows/run and /api/workflows/stop (ISC-1475), sends climbs to /hillclimb (ISC-1476), and shows
 * unearned flags read-only until the label grant path (Assay ISA ISC-472) exists (ISC-1477).
 */
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { TestTubes } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import { apiKey, useApi } from "@/lib/api";
import { fmtDateTime } from "@/lib/time";
import { postAction } from "@/app/workflows/v2/controls-model";
import { CallersPanel, FlagsPanel, Footer, IntentSuitesPanel, MissesPanel, ReceiptsPanel, RunsPanel, SuitesPanel } from "./AssayViews";
import { runStates, type Overview } from "./assayData";

const ACTIVITY = "/api/workflows/activity?limit=300";

export default function AssayPage() {
  const q = useApi<Overview>("/api/assay", { refetchInterval: 60_000 });
  const inv = useApi<{ records?: Array<{ id: string; trigger?: { display?: string }; evidence?: { lastRunAt?: string | null; lastStatus?: string } }> }>("/api/workflows", { refetchInterval: 60_000 });
  const act = useApi<{ rows?: Array<{ recordId: string; status: string; runId: string | null; startedAt?: string | null; at: string }> }>(ACTIVITY, { refetchInterval: 15_000 });
  const client = useQueryClient();
  const o = q.data;
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ workflow: string; ok: boolean; text: string } | null>(null);
  const landRun = o?.misses?.state === "ok" ? o.misses.landRun : "errata-misses-daily";
  const states = useMemo(() => runStates([...(o?.runs ?? []), { workflow: landRun, what: "", kind: "eval" as const }], inv.data, act.data), [o, inv.data, act.data, landRun]);
  const [landNote, setLandNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [landBusy, setLandBusy] = useState(false);
  const onLand = async () => {
    setLandBusy(true);
    const r = await postAction("/api/workflows/run", { workflow: landRun, input: {} });
    setLandBusy(false);
    setLandNote(r.ok ? { ok: true, text: "Started. Each complaint whose drafted check fires on its output lands as a shadow check, which flags and never blocks; this list rereads within 15 minutes." } : { ok: false, text: r.reason ?? "The run was refused." });
    void client.invalidateQueries({ queryKey: apiKey(ACTIVITY) });
  };

  const settle = async (workflow: string, p: Promise<{ ok: boolean; reason?: string }>, okText: string) => {
    setBusy(workflow);
    const r = await p;
    setBusy(null);
    setNote({ workflow, ok: r.ok, text: r.ok ? okText : r.reason ?? "The request was refused." });
    void client.invalidateQueries({ queryKey: apiKey(ACTIVITY) });
    void client.invalidateQueries({ queryKey: apiKey("/api/workflows") });
  };
  const onStart = (workflow: string) => void settle(workflow, postAction("/api/workflows/run", { workflow, input: {} }), "Started. It shows as running once the run writes its first line.");
  const onStop = (workflow: string, runId: string) => void settle(workflow, postAction("/api/workflows/stop", { runId }), "Stop requested.");

  return (
    <PageShell>
      <PageHeader icon={TestTubes} title="Assay" subtitle="Whether the things you complain about turn into checks that catch them next time." />
      {q.isError && !o && <QuietState tone="warn" icon={<TestTubes className="w-4 h-4" />} title="Assay's overview could not be reached" body="It draws here again when Pulse answers; scheduled evals keep running either way." />}
      {!o && !q.isError && <QuietState icon={<TestTubes className="w-4 h-4" />} title="Reading Assay's stores" body="Suites, receipts, callers, intent suites and Bunker's judged rows draw here in a moment." />}
      {o?.configured === false && <QuietState tone="warn" title="Assay is not set up on this install" body={o.reason} />}
      {o?.errors?.read && <QuietState tone="warn" title="The last read failed; this is the one before it" body={<span data-literal>{o.errors.read}</span>} />}
      {o && (
        <>
          <MissesPanel m={o.misses} run={states[landRun] ?? null} busy={landBusy} note={landNote} onLand={() => void onLand()} schedule={inv.data?.records?.find((r) => r.id === "workflow:" + landRun)?.trigger?.display ?? null} />
          {o.errors?.misses && <QuietState tone="warn" title="The last misses read failed" body={<span data-literal>{o.errors.misses}</span>} />}
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-5 items-start min-w-0">
            <SuitesPanel s={o.suites} />
            <RunsPanel runs={o.runs} states={states} busy={busy} note={note} onStart={onStart} onStop={onStop} />
          </div>
          <FlagsPanel f={o.flags} />
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start min-w-0">
            <ReceiptsPanel r={o.receipts} />
            <CallersPanel c={o.callers} />
          </div>
          <IntentSuitesPanel s={o.intentSuites} />
          <Footer>
            Read from Assay&apos;s own stores{o.servedAt ? " at " + fmtDateTime(o.servedAt) : ""}. Climbs, their experiments and ideas are on <a className="underline underline-offset-4" href="/hillclimb">Hill Climb</a>; every workflow and its history is on <a className="underline underline-offset-4" href="/workflows">Workflows</a>; Bunker's judged rows are on <a className="underline underline-offset-4" href="/bunker">Bunker</a>.
          </Footer>
        </>
      )}
    </PageShell>
  );
}
