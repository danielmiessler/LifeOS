"use client";

/**
 * Ledger — the change-tracking read surface.
 * What changed, when, at what version, verified how — system edits and estate deploys.
 * Data: GET /api/ledger (modules/ledger.ts). This page holds zero data logic; the drawn parts live in
 * LedgerViews.tsx (Pulse ISA F44, ISC-1034).
 */

import { useMemo } from "react";
import { useApi } from "@/lib/api";
import { ScrollText } from "lucide-react";
import { PageHeader, PageShell } from "@/components/ui/chrome";
import { QuietState } from "@/app/atlas/atlasMarks";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { ChangesRegion, DaysRegion, DeploysRegion, UpdatesRegion } from "./LedgerViews";
import type { LedgerPayload } from "./ledgerData";

export default function LedgerPage() {
  const { data: ledgerData, error: ledgerError, dataUpdatedAt } = useApi<LedgerPayload>("/api/ledger", { refetchInterval: 60_000 });
  const data = ledgerData ?? null;
  const now = useMemo(() => new Date(), [dataUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  // A ledger that has recorded nothing yet arrives as the shipped sample, drawn whole under its mark (Pulse ISA F67, ISC-1325).
  const sample = sampleOf(data);

  if (ledgerError && !data) {
    return (
      <PageShell>
        <PageHeader title="Ledger" icon={ScrollText} subtitle="Change tracking" />
        <QuietState tone="warn" icon={<ScrollText className="w-4 h-4" />} title="The ledger could not be reached" body={<>Changes and deploys draw here again when Pulse answers. <span data-literal className="font-mono text-[12px]">{String(ledgerError)}</span></>} />
      </PageShell>
    );
  }

  return (
    <PageShell>
      <PageHeader title="Ledger" icon={ScrollText} subtitle="What changed, when, at what version — system edits, and deploys of your own sites and apps"
        actions={sample ? <SampleMark sample={sample} /> : undefined} />
      {!data ? (
        <QuietState icon={<ScrollText className="w-4 h-4" />} title="Reading the ledger" body="Versions, changes and deploys draw here in a moment." />
      ) : (
        <>
          <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-5 min-w-0">
            <ChangesRegion data={data} now={now} sample={sample} />
            <DaysRegion updates={data.registry?.recent ?? []} deploys={data.deploys ?? []} now={now} sample={sample} />
          </div>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 min-w-0">
            <UpdatesRegion recent={data.registry?.recent ?? []} now={now} limit={16} sample={sample} />
            <DeploysRegion deploys={data.deploys ?? []} loaded now={now} sample={sample} />
          </div>
        </>
      )}
    </PageShell>
  );
}
