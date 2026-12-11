"use client";
// /corpus: everything the principal has published, as the Corpus Worker indexes it, and the search over it (Pulse ISA F44,
// ISC-871). The views are in CorpusViews.tsx and take their data as props; this page reads GET /api/corpus (modules/corpus.ts,
// whose endpoint and credentials live in the Corpus skill's config and the private env), reads the theme counts from
// GET /api/corpus/mentions (ISC-876), runs POST /api/corpus/search, and mounts the views. An install whose module is
// switched off sees the setup guide; one whose Corpus service was never set up sees the shipped sample under its mark
// (Pulse ISA F67), with the search waiting until the reader's own work is connected.
import { useEffect, useRef, useState } from "react";
import { BookMarked } from "lucide-react";
import { ApiError, apiSend, useApi } from "@/lib/api";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { cleanOverview, cleanSearch, cleanThemes, sampleRecord, type SearchView } from "./corpusData";
import { CorpusHeaderStats, CorpusShell, CorpusSubtitle, EverythingPublished, HowSourcesAreKept, IndexHealth, SearchPanel, Themes } from "./CorpusViews";

export default function CorpusPage() {
  // A 404 means the Corpus module is switched off on this install: the same quiet "not set up" state as configured: false.
  const overview = useApi<unknown>("/api/corpus", { retry: (n, e) => !(e instanceof ApiError && e.status === 404) && n < 1 });
  const notInstalled = overview.error instanceof ApiError && overview.error.status === 404;
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [result, setResult] = useState<SearchView | null>(null);
  const [searching, setSearching] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000); // not-data: the minute tick for the "N min ago" labels
    return () => clearInterval(t);
  }, []);

  const sample = sampleOf(overview.data);
  const view = notInstalled ? ({ kind: "unconfigured" } as const) : overview.data !== undefined ? cleanOverview(sampleRecord(overview.data, !!sample)) : null;
  const data = view?.kind === "ok" ? view.data : null;
  // The theme counts are kept 6 h on the server (modules/corpus.ts), so the page asks once per visit and never on focus.
  const themesQ = useApi<unknown>("/api/corpus/mentions", { enabled: !!data, staleTime: 30 * 60_000, refetchOnWindowFocus: false });
  const themesSample = sampleOf(themesQ.data);
  const themes = themesQ.isError ? { kind: "failed" as const, detail: themesQ.error?.message ?? "" } : themesQ.data !== undefined ? cleanThemes(sampleRecord(themesQ.data, !!themesSample)) : null;
  const themesRetry = { onRetry: () => void themesQ.refetch(), retrying: themesQ.isFetching, checkedAt: themesQ.errorUpdatedAt ? new Date(themesQ.errorUpdatedAt).toISOString() : null };

  async function runSearch() {
    const q = query.trim();
    // A sampled record has nothing real behind it to search.
    if (!q || sample) return;
    setSearching(true);
    setAsked(q);
    try {
      setResult(cleanSearch(await apiSend<unknown>("/api/corpus/search", "POST", { query: q, source: source ?? undefined, limit: 12 })));
    } catch (err) {
      // The endpoint answers 4xx with a JSON body ({ error } or { configured: false, results: [] }); read it as a search answer.
      let body: unknown = null;
      if (err instanceof ApiError) {
        try { body = JSON.parse(err.body); } catch { body = null; }
      }
      const parsed = body ? cleanSearch(body) : null;
      setResult(parsed && (parsed.error || parsed.hits.length) ? parsed : { hits: [], partial: false, partialWhy: null, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setSearching(false);
    }
  }

  // Picking a channel in the record above narrows the search and brings it into view.
  const pickFromRecord = (s: string | null) => {
    setSource(s);
    searchRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const retry = { onRetry: () => void overview.refetch(), retrying: overview.isFetching, checkedAt: overview.errorUpdatedAt ? new Date(overview.errorUpdatedAt).toISOString() : null };

  return (
    <PageShell>
      <PageHeader icon={BookMarked} title="Corpus" subtitle={<CorpusSubtitle data={data} />} actions={data ? <>{sample && <SampleMark sample={sample} />}<CorpusHeaderStats data={data} now={now} /></> : undefined} />

      {view?.kind === "unconfigured" && (
        <EmptyStateGuide
          section="Corpus"
          description="Corpus indexes everything you have published (blog posts, newsletters, videos, social posts) so you and your DA can search it and cite it. Once your Corpus service is connected, this page shows what is indexed, how fresh it is, and a search over all of it."
          hideInterview
          daPromptExample="help me set up Corpus for my published writing"
        />
      )}

      {!data && view?.kind !== "unconfigured" && (
        <CorpusShell>
          {view?.kind === "failed" || (overview.isError && !notInstalled) ? (
            <FeedContext.Provider value={retry}>
              <FeedFailed feed="The corpus record" still="Nothing else on this page reads without it; the channels, the index and the search draw once it answers."
                detail={(view?.kind === "failed" ? plainError(view.detail) : overview.error ? plainError(overview.error.message) : "") || undefined} />
            </FeedContext.Provider>
          ) : (
            <p className="text-[14px] text-ash">Reading the corpus…</p>
          )}
        </CorpusShell>
      )}

      {data && (
        <>
          <div className="grid gap-6 grid-cols-1 xl:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] items-stretch">
            <EverythingPublished data={data} now={now} source={source} onPick={pickFromRecord} />
            <IndexHealth data={data} now={now} />
          </div>
          <div ref={searchRef} className="scroll-mt-24 min-w-0">
            <SearchPanel data={data} now={now} source={source} onPick={setSource} result={result}
              controls={{ query, setQuery, onSubmit: () => void runSearch(), searching, asked }} sample={sample} />
          </div>
          <Themes view={themes} data={data} now={now} retry={themesRetry} sample={themesSample} />
          <HowSourcesAreKept data={data} now={now} />
        </>
      )}
    </PageShell>
  );
}
