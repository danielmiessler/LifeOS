"use client";
// /gear: everything the principal owns, by area (Pulse ISA F44, ISC-877). The views are in GearViews.tsx and the reading
// of the inventory in gearData.ts; this page only reads GET /api/assets, keeps the open tab and the search, and mounts them.
import { useEffect, useMemo, useState } from "react";
import { Boxes } from "lucide-react";
import { useApi } from "@/lib/api";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { readShelf, type AreaId } from "./gearData";
import { AreaTabs, AreaView, GearEmpty, GearHeaderStats, GearLoading, GearOverview, GearSampled, SearchBox, SearchResults, type GearTab } from "./GearViews";

const TAB_IDS: readonly GearTab[] = ["overview", "computers", "studio", "network", "home", "body", "carry", "software", "other"];

export default function GearPage() {
  const assets = useApi<unknown>("/api/assets");
  const now = Date.now();
  const shelf = useMemo(() => (assets.data ? readShelf(assets.data, now) : null), [assets.data]); // eslint-disable-line react-hooks/exhaustive-deps
  // A gear list never started, or still the template, arrives as the shipped sample, drawn whole under its mark (Pulse ISA F67).
  const sample = sampleOf(assets.data);
  const [tab, setTab] = useState<GearTab>("overview");
  const [q, setQ] = useState("");

  // The open tab lives in the address (?tab=studio), so a link or a reload lands on it.
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab") as GearTab | null;
    if (t && TAB_IDS.includes(t)) setTab(t);
  }, []);
  const choose = (t: GearTab) => {
    setTab(t);
    const url = new URL(window.location.href);
    if (t === "overview") url.searchParams.delete("tab");
    else url.searchParams.set("tab", t);
    window.history.replaceState(window.history.state, "", url.toString());
  };
  const pick = (a: AreaId) => {
    choose(a);
    window.scrollTo({ top: 0 });
  };

  const area = shelf?.areas.find((a) => a.def.id === tab) ?? null;
  const active: GearTab = area ? tab : "overview";
  const scope = area ? area.def.label.toLowerCase() : "everything";
  const failed = assets.error || shelf?.error;

  return (
    <PageShell>
      <PageHeader
        icon={Boxes}
        title="Gear"
        subtitle="Everything you own, by area: what it is, what state it is in, and when it came on record."
        actions={shelf && shelf.total > 0 ? (
          <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
            {sample && <SampleMark sample={sample} />}
            <GearHeaderStats shelf={shelf} now={now} />
          </span>
        ) : undefined}
      />
      {failed && (
        <FeedContext.Provider value={{
          onRetry: () => void assets.refetch(),
          retrying: assets.isFetching,
          checkedAt: assets.errorUpdatedAt ? new Date(assets.errorUpdatedAt).toISOString() : null,
        }}>
          <FeedFailed
            feed="Your gear list"
            still={shelf && shelf.total > 0 ? "The inventory below is the one last read." : "Nothing else on this page depends on it, so the inventory stays empty until it reads."}
            detail={plainError(assets.error ? assets.error.message : shelf?.error) || undefined}
          />
        </FeedContext.Provider>
      )}
      {!shelf && !assets.error && <GearLoading />}
      {shelf && shelf.total === 0 && !failed && <GearEmpty reason={typeof (assets.data as { reason?: unknown } | undefined)?.reason === "string" ? (assets.data as { reason: string }).reason : undefined} />}
      {shelf && shelf.total > 0 && (
        // The sample's cards each carry a small mark and draw calm (Pulse ISA F67); a set-up list provides false.
        <GearSampled.Provider value={!!sample}>
        <div {...sampledScope(sample)} className="contents">
          <div className="flex flex-col gap-3 min-w-0">
            <AreaTabs shelf={shelf} active={active} onChange={choose} />
            <SearchBox q={q} onChange={setQ} scope={scope} />
          </div>
          {area ? (
            <AreaView area={area} shelf={shelf} now={now} filter={q} />
          ) : q.trim() ? (
            <SearchResults shelf={shelf} filter={q} />
          ) : (
            <GearOverview shelf={shelf} now={now} onPick={pick} />
          )}
        </div>
        </GearSampled.Provider>
      )}
    </PageShell>
  );
}
