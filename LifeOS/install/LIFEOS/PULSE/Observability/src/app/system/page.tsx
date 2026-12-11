"use client";

import { Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ApiError, apiFetch, useApi } from "@/lib/api";
import { useSearchParams } from "next/navigation";
import MarkdownRenderer from "@/components/wiki/MarkdownRenderer";
import WikiMeta from "@/components/wiki/WikiMeta";
import { BookOpen, Clock, FileText, Users, Building2, Lightbulb } from "lucide-react";
import Link from "next/link";
import { wikiPageUrl } from "@/lib/wiki-links";
import { fmtDateParts } from "@/lib/time";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { GOOD, Region, WARN, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import type { DoctorData } from "@/app/hooks/HooksViews";
import { SystemHealthBand, emptyRecentLine, type PulseHealth } from "./SystemViews";
import SampleMark, { ObserverRowsNote } from "@/components/SampleMark";
import { partSample } from "@/lib/samples";
import { OBSERVER_MASK } from "../../../../samples/overlay";
import { docTitle, isStubDoc } from "@/app/docs/doc-titles";

interface WikiPage {
  slug: string;
  title: string;
  category: string;
  tags?: string[];
  quality?: number | null;
  lastModified: string;
  wordCount: number;
}

/** The knowledge part of the index, laid over by the shipped sample when the reader has no notes yet (Pulse ISA F67). */
interface MemoryPart {
  recentChanges: WikiPage[];
  stats: { totalPeople?: number; totalCompanies?: number; totalIdeas?: number; totalBooks?: number };
}

interface WikiIndex {
  tree: unknown[];
  memory?: MemoryPart;
  recentChanges: WikiPage[];
  stats: {
    totalPages: number;
    totalSystem: number;
    totalPeople: number;
    totalCompanies: number;
    totalIdeas: number;
    totalBooks: number;
  };
}

interface PageDetail {
  slug: string;
  title: string;
  category: string;
  content: string;
  wordCount: number;
  lastModified: string;
  backlinks: Array<{ slug: string; title: string; category: string }>;
  wikilinks: string[];
  tags?: string[];
  quality?: number | null;
  filePath?: string;
}

const CATEGORY_ICONS: Record<string, typeof FileText> = {
  "system-doc": BookOpen,
  person: Users,
  company: Building2,
  idea: Lightbulb,
  book: BookOpen,
};

// Doc-category color scale: each kind keeps one token, so the landing's icons and the
// readouts above them read as one coded set. System docs are the instrument (halo).
const CATEGORY_COLOR_VAR: Record<string, string> = {
  "system-doc": "var(--halo)",
  person: "var(--freedom)",
  company: "var(--money)",
  idea: "var(--ash)", // Halo has no purple: ideas take ash, not the lavender relationships tone
  book: "var(--creative)",
};

const pageLink = wikiPageUrl;

// Landing page — shown when no doc/knowledge is selected
function WikiLanding({ data }: { data: WikiIndex }) {
  const [filter, setFilter] = useState<string | null>(null);
  const health = useApi<PulseHealth>("/api/pulse/health", { staleTime: 30_000 });
  const doctor = useApi<DoctorData>("/api/doctor", { staleTime: 30_000 });
  // A reader with no notes yet sees the shipped sample's knowledge kinds, each marked, in place of four empty zeros; the
  // documentation is the install's own and stays real. Total counts only the reader's own pages (ISC-1326).
  const knowledgeSample = partSample(data, "memory");
  const sampleKinds = knowledgeSample ? data.memory?.stats ?? null : null;
  const sampleRows = knowledgeSample ? data.memory?.recentChanges ?? [] : [];
  // Halo: every readout is the instrument (halo); the kinds are told apart by their labels and icons.
  // A count observer mode withheld with no example arrives absent and draws the mask (Pulse ISA F73, ISC-1448).
  const tiles: Array<{ icon: typeof FileText; label: string; count: number | undefined; filterKey: string | null; sampled?: boolean }> = [
    { icon: FileText, label: "Total", count: data.stats.totalPages, filterKey: null },
    { icon: BookOpen, label: "System", count: data.stats.totalSystem, filterKey: "system-doc" },
    { icon: Users, label: "People", count: sampleKinds?.totalPeople ?? data.stats.totalPeople, filterKey: "person", sampled: !!sampleKinds },
    { icon: Building2, label: "Companies", count: sampleKinds?.totalCompanies ?? data.stats.totalCompanies, filterKey: "company", sampled: !!sampleKinds },
    { icon: Lightbulb, label: "Ideas", count: sampleKinds?.totalIdeas ?? data.stats.totalIdeas, filterKey: "idea", sampled: !!sampleKinds },
    { icon: BookOpen, label: "Books", count: sampleKinds?.totalBooks ?? data.stats.totalBooks, filterKey: "book", sampled: !!sampleKinds },
  ];
  const sampleShown = filter !== null && filter !== "system-doc" ? sampleRows.filter((p) => p.category === filter) : [];
  // Count shipped documentation separately from sample notes (F67 wave 9). Reserve Total for an install's own archive.
  const shownTiles = knowledgeSample ? tiles.filter((t) => t.label !== "Total") : tiles;
  // Recent changes carries the sample's notes beside the real documents, each marked, newest first; a moved stub holds no
  // documentation and stays out, and a document named by its file reads in words.
  const sampleListed = filter === null ? sampleRows.slice(0, 5) : sampleShown;
  const realListed = data.recentChanges
    .filter((page) => filter === null || page.category === filter)
    .filter((page) => !(page.category === "system-doc" && isStubDoc(page.title)))
    .slice(0, 20 - sampleListed.length);
  const listed = [...sampleListed.map((page) => ({ page, sampled: true })), ...realListed.map((page) => ({ page, sampled: false }))]
    .sort((a, b) => (Date.parse(b.page.lastModified) || 0) - (Date.parse(a.page.lastModified) || 0));
  const renderTile = (t: (typeof tiles)[number]) => {
    const c = t.filterKey ? CATEGORY_COLOR_VAR[t.filterKey] ?? "var(--pewter)" : SERIES[0]!;
    const on = filter === t.filterKey;
    const n = t.count ?? 0;
    const share = t.sampled ? n / Math.max(1, ...tiles.filter((x) => x.sampled).map((x) => x.count ?? 0)) : data.stats.totalPages ? n / data.stats.totalPages : 0;
    return (
      <button key={t.label} type="button" aria-pressed={on} onClick={() => setFilter(on ? null : t.filterKey)} data-sampled={t.sampled ? "" : undefined}
        className="text-left rounded-lg px-3.5 py-2.5 min-w-0 flex flex-col gap-1.5 cursor-pointer"
        style={{ background: "linear-gradient(140deg, " + tint(c, on ? 22 : 12) + ", " + tint(c, 2) + " 80%)", boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(c, on ? 70 : 26) }}>
        {/* the label keeps its whole width; a sampled tile's mark sits beside its number, so the name is never cut to fit the mark (F67 wave 7: "Compa…", "Pe…") */}
        <span className="flex items-center gap-1.5 text-[12.5px] font-semibold text-pewter min-w-0"><t.icon size={14} style={{ color: c }} className="shrink-0" /><span className="min-w-0 break-words">{t.label}</span>{on && <span className="ml-auto text-[12px] text-halo">filtering</span>}</span>
        <span className="flex flex-wrap items-end justify-between gap-x-2 gap-y-1 min-w-0"><span className="font-sans font-light text-[28px] leading-none tabular-nums" style={{ color: c }}>{typeof t.count === "number" ? t.count.toLocaleString("en-US") : OBSERVER_MASK}</span>{t.sampled && knowledgeSample && <SampleMark sample={knowledgeSample} compact className="mb-[2px]" />}</span>
        <span aria-hidden className="block h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: Math.max(2, share * 100) + "%", background: c }} /></span>
      </button>
    );
  };

  return (
    // the landing flows with the page; the window scrolls (no nested scroll, nothing clipped at the fold)
    <div>
      <PageShell>
        <PageHeader
          icon={BookOpen}
          title="Archive"
          subtitle="System documentation & knowledge archive"
        />
        <ObserverRowsNote data={data} className="-mt-4" />

        {/* System health first: the service, its parts, its jobs and the doctor's checks (F44 ISC-1066) */}
        <SystemHealthBand health={health.data ?? null} healthError={health.isError} doctor={doctor.data ?? null} doctorError={doctor.isError} />

        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 pt-2"><h2 className="text-[20px] leading-[26px] font-bold text-halo">Documentation and knowledge</h2><span className="text-[13px] text-ash">every page in the archive, by kind; a tile filters the changes below</span></div>
        {/* Each kind in its colour with its share of the archive; the applied filter carries the tick */}
        {knowledgeSample ? (
          <div data-archive-split className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,4fr)] gap-x-3 gap-y-4">
            <div className="flex flex-col gap-2 min-w-0">
              <div className="min-h-[30px] flex items-center text-[13px] font-semibold text-ash">Shipped with LifeOS</div>
              <div className="grid grid-cols-2 lg:grid-cols-1 gap-3">{shownTiles.filter((t) => !t.sampled).map(renderTile)}</div>
            </div>
            <div className="flex flex-col gap-2 min-w-0">
              <div className="min-h-[30px] flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] font-semibold text-ash">Your notes<SampleMark sample={knowledgeSample} /></div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">{shownTiles.filter((t) => t.sampled).map(renderTile)}</div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">{shownTiles.map(renderTile)}</div>
        )}

        {/* Empty only when the index holds nothing at all: a count read as 0 beside listed pages is a slow index, not a fresh install */}
        {data.stats.totalPages === 0 && data.recentChanges.length === 0 && (
          <EmptyStateGuide
            section="System documentation"
            description="This is your wiki: system docs, people, companies, ideas and books in one searchable place. Pages appear here as your documentation and knowledge notes are written."
            hideInterview
            daPromptExample="help me start my knowledge archive"
          />
        )}

        {/* Recent changes */}
        {(data.stats.totalPages > 0 || data.recentChanges.length > 0) && (
        <Region name="system-recent" accent={SERIES[6]!} icon={<Clock size={16} />} title="Recent changes" meta={filter ? "filtered to " + (tiles.find((t) => t.filterKey === filter)?.label ?? "one kind").toLowerCase() : undefined}
          actions={knowledgeSample && sampleListed.length ? <SampleMark sample={knowledgeSample} compact /> : undefined}>
          <div>
            {filter !== null && sampleShown.length === 0 && !data.recentChanges.some((page) => page.category === filter) && (
              <p data-recent-empty className="m-0 py-2 text-[14px] text-ash">{emptyRecentLine(tiles.find((t) => t.filterKey === filter)?.label ?? null)}</p>
            )}
            {listed.map(({ page, sampled }) => {
              const Icon = CATEGORY_ICONS[page.category] || FileText;
              const color = CATEGORY_COLOR_VAR[page.category] || "var(--pewter)";
              const title = page.category === "system-doc" ? docTitle(page.title) : page.title;
              if (sampled) return (
                <div key={"sample-" + page.slug + page.category} data-sampled="" className="flex flex-wrap items-center gap-x-3 gap-y-1 min-h-[34px] py-1.5 border-b border-line-1 min-w-0">
                  <Icon className="w-3.5 h-3.5 shrink-0" style={{ color }} strokeWidth={1.7} />
                  {/* The title keeps room for whole words; with less, the whole mark wraps under it, never cut (F73 round 3). */}
                  <span title={title} className="min-w-0 flex-1 basis-[9rem] text-[14.5px] font-semibold text-bone break-words sm:truncate">{title}</span>
                  {knowledgeSample && <SampleMark sample={knowledgeSample} compact />}
                  <span className="ml-auto shrink-0 font-mono text-[12.5px] text-pewter tabular-nums whitespace-nowrap">{fmtDateParts(page.lastModified, { month: "short", day: "numeric" })}</span>
                </div>
              );
              return (
                <Link
                  key={page.slug + page.category}
                  href={pageLink(page.category, page.slug)}
                  className="flex items-center gap-3 min-h-[34px] py-1.5 border-b border-line-1 hover:bg-surface-1 transition-colors group min-w-0"
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" style={{ color }} strokeWidth={1.7} />
                  {/* Knowledge-archive entries (people, companies, ideas…) are personal;
                      system docs stay readable in observer mode. */}
                  <span title={title}
                    className="min-w-0 text-[14.5px] leading-snug font-semibold text-bone group-hover:text-halo transition-colors break-words sm:truncate"
                    data-sensitive={page.category !== "system-doc" ? "" : undefined}
                  >
                    {title}
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[12.5px] text-pewter tabular-nums whitespace-nowrap">
                    {fmtDateParts(page.lastModified, { month: "short", day: "numeric" })}
                  </span>
                  {page.quality != null && (
                    <span className="shrink-0 inline-flex items-center gap-1.5" title={"quality " + page.quality + " of 10"}>
                      <span aria-hidden className="block w-10 h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: page.quality * 10 + "%", background: page.quality >= 7 ? GOOD : page.quality >= 4 ? SERIES[3] : WARN }} /></span>
                      <span className="font-mono text-[12.5px] tabular-nums" style={{ color: page.quality >= 7 ? GOOD : page.quality >= 4 ? "var(--ash)" : WARN }}>Q{page.quality}</span>
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        </Region>
        )}
      </PageShell>
    </div>
  );
}

// Document viewer — shown when a doc or knowledge note is selected
function DocViewer({ detail }: { detail: PageDetail }) {
  return (
    <div className="flex h-full">
      {/* inline flex: `flex-1` here loses its grow to an unlayered CSS rule and collapses the body to width 0 — inline restores it */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-8 py-6 max-w-4xl" style={{ flex: "1 1 auto", minWidth: 0 }}>
        <MarkdownRenderer content={detail.content} />
      </div>
      <WikiMeta
        title={detail.title}
        category={detail.category}
        tags={detail.tags}
        quality={detail.quality}
        lastModified={detail.lastModified}
        wordCount={detail.wordCount}
        backlinks={detail.backlinks}
        filePath={detail.filePath}
      />
    </div>
  );
}

/** Keep the error text these pages showed before: "Failed to fetch <what>: <status>". */
const failedFetch = (what: string) => (e: unknown): never => {
  throw e instanceof ApiError ? new Error(`Failed to fetch ${what}: ${e.status}`) : e;
};

function LifeosPageInner() {
  const searchParams = useSearchParams();
  const docSlug = searchParams.get("doc");
  const knowledgeCategory = searchParams.get("knowledge");
  const knowledgeSlug = searchParams.get("slug");

  const isViewingDoc = !!docSlug;
  const isViewingKnowledge = !!knowledgeCategory && !!knowledgeSlug;
  const isViewing = isViewingDoc || isViewingKnowledge;

  // Fetch wiki index (for landing page)
  const { data: indexData, isError: indexError, error: indexErr } = useApi<WikiIndex>(isViewing ? null : "/api/wiki", { staleTime: 30_000 });

  // Fetch individual doc
  const { data: docDetail, isError: docError, error: docErr } = useQuery<PageDetail>({
    queryKey: ["wiki-doc", docSlug],
    queryFn: async () => {
      return apiFetch<PageDetail>(`/api/wiki/doc/${encodeURIComponent(docSlug ?? "")}`).catch(failedFetch("doc"));
    },
    enabled: isViewingDoc,
    retry: false,
  });

  // Fetch individual knowledge note
  const { data: knowledgeDetail, isError: knowledgeError, error: knowledgeErr } = useQuery<PageDetail>({
    queryKey: ["wiki-knowledge", knowledgeCategory, knowledgeSlug],
    queryFn: async () => {
      return apiFetch<PageDetail>(`/api/wiki/knowledge/${encodeURIComponent(knowledgeCategory ?? "")}/${encodeURIComponent(knowledgeSlug ?? "")}`).catch(failedFetch("knowledge note"));
    },
    enabled: isViewingKnowledge,
    retry: false,
  });

  const detail = docDetail || knowledgeDetail;
  const fetchError = docError || knowledgeError;
  const errorMessage = (docErr as Error | null)?.message || (knowledgeErr as Error | null)?.message || "Unknown error";

  if (isViewing && detail) {
    return <DocViewer detail={detail} />;
  }

  if (!isViewing && indexData) {
    return <WikiLanding data={indexData} />;
  }

  // Error state — fetch failed (e.g. 404 for an unknown slug)
  if (isViewing && fetchError) {
    const requestedSlug = docSlug || knowledgeSlug || "";
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 max-w-md mx-auto text-center">
        <div className="text-[17px] font-bold text-flare mb-2">
          Page not found
        </div>
        <div className="font-mono text-[13px] text-bone mb-4 break-all">
          {requestedSlug}
        </div>
        <div className="font-mono text-[12.5px] text-ash mb-4 break-all">
          {errorMessage}
        </div>
        <Link
          href="/system"
          className="text-[14px] font-semibold text-halo underline underline-offset-4 decoration-line-3 hover:decoration-halo"
        >
          Back to wiki index
        </Link>
      </div>
    );
  }

  // The index could not be read: say so instead of loading for ever.
  if (!isViewing && indexError) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-6 max-w-md mx-auto text-center">
        <div className="text-[15px] font-semibold text-ash">The wiki could not be read right now.</div>
        <div className="font-mono text-[12.5px] text-pewter mt-2 break-all">{(indexErr as Error | null)?.message ?? ""}</div>
      </div>
    );
  }

  // Loading state
  return (
    <div className="flex items-center justify-center h-full">
      <div className="text-[14px] font-semibold text-ash">
        Loading...
      </div>
    </div>
  );
}

export default function LifeosPage() {
  return (
    <Suspense
      fallback={
        <div className="flex items-center justify-center h-full">
          <div className="text-[14px] font-semibold text-ash">
            Loading...
          </div>
        </div>
      }
    >
      <LifeosPageInner />
    </Suspense>
  );
}
