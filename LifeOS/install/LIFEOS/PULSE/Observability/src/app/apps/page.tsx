"use client";
// /apps: every app we built for a Mac, an iPhone or Apple TV, and /apps?app=<slug>: one app's page (Pulse ISA F52,
// ISC-962, ISC-963). The views are in AppsViews.tsx and AppPage.tsx and the reading of the payload in appsData.ts; this
// page only reads GET /api/projects/apps, keeps the open app (?app=) and the platform filter (?on=) in the address, so a
// link, a reload or the back button lands on the same view, and mounts them. Static export: the app page is this same
// route, read on the client.
import { useEffect, useMemo, useState } from "react";
import { LayoutGrid } from "lucide-react";
import { useApi } from "@/lib/api";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import { sampleOf } from "@/lib/samples";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedContext, FeedFailed, plainError } from "@/app/today/sections";
import { PLATFORM_SLUG, matchesQuery, platformFromSlug, readShelf } from "./appsData";
import { APPS_CSS, AppsSampleContext, AppsEmpty, AppsHeaderStats, AppsLoading, AppsNoMatch, AppsSearch, PlatformBands, PlatformFilter, Shelf, type Filter } from "./AppsViews";
import { AppDetail, AppNotFound } from "./AppPage";

function addressOf(slug: string | null, filter: Filter): string {
  const q = new URLSearchParams();
  if (slug) q.set("app", slug);
  else if (filter !== "all") q.set("on", PLATFORM_SLUG[filter]);
  const s = q.toString();
  return window.location.pathname + (s ? "?" + s : "");
}

export default function AppsPage() {
  const res = useApi<unknown>("/api/projects/apps", { refetchInterval: 5 * 60_000 });
  const shelf = useMemo(() => (res.data ? readShelf(res.data) : null), [res.data]);
  const now = useMemo(() => Date.now(), [res.dataUpdatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const [slug, setSlug] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");

  useEffect(() => {
    const read = () => {
      const q = new URLSearchParams(window.location.search);
      setSlug(q.get("app"));
      setFilter(platformFromSlug(q.get("on")) ?? "all");
    };
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, []);

  const open = (s: string) => {
    window.history.pushState(null, "", addressOf(s, filter));
    setSlug(s);
    window.scrollTo({ top: 0 });
  };
  const back = () => {
    window.history.pushState(null, "", addressOf(null, filter));
    setSlug(null);
    window.scrollTo({ top: 0 });
  };
  const choose = (f: Filter) => {
    window.history.replaceState(null, "", addressOf(null, f));
    setFilter(f);
  };

  const app = slug && shelf ? shelf.apps.find((a) => a.slug === slug) ?? null : null;
  useEffect(() => {
    if (!app) return;
    const before = document.title;
    document.title = app.name + " · Apps";
    return () => {
      document.title = before;
    };
  }, [app]);

  // No projects file of the reader's own yet: the shelf is the shipped sample, under its mark (Pulse ISA F67).
  const sample = sampleOf(res.data);
  const failed = res.error || shelf?.error;
  // A filter for a platform with no apps (an old link) shows every app instead of an empty band.
  const active: Filter = shelf && filter !== "all" && shelf.apps.some((a) => a.platform === filter) ? filter : "all";
  // The typed filter narrows by name or stack on top of the platform (ISC-910).
  const shown = shelf ? (active === "all" ? shelf.apps : shelf.apps.filter((a) => a.platform === active)).filter((a) => matchesQuery(a, query)) : [];
  const failure = failed && (
    <FeedContext.Provider value={{ onRetry: () => void res.refetch(), retrying: res.isFetching, checkedAt: res.errorUpdatedAt ? new Date(res.errorUpdatedAt).toISOString() : null }}>
      <FeedFailed
        feed="The app list"
        still={shelf && shelf.apps.length > 0 ? "The apps below are the ones that did read." : "Nothing else on this page depends on it, so the shelf stays empty until it reads."}
        detail={plainError(res.error ? res.error.message : shelf?.error) || undefined}
      />
    </FeedContext.Provider>
  );

  return (
    <PageShell>
      <style>{APPS_CSS}</style>
      <AppsSampleContext.Provider value={sample}>
      {/* A sampled shelf draws in a calm scope (Pulse ISA F67): no orange or red status on invented apps. */}
      <div {...sampledScope(sample)} className="contents">
      {slug ? (
        <>
          {failure}
          {!shelf && !res.error && <AppsLoading />}
          {shelf && (app
            ? <AppDetail app={app} apps={shelf.apps} now={now} onOpen={open} onBack={back} sample={sample} />
            : <AppNotFound slug={slug} apps={shelf.apps} onOpen={open} onBack={back} />)}
        </>
      ) : (
        <>
          <PageHeader
            icon={LayoutGrid}
            title="Apps"
            subtitle="Everything we have built for a Mac, an iPhone or a TV. Open one to see what it is, what changed and how to get it."
            actions={shelf && shelf.apps.length > 0 ? (
              <span className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
                {sample && <SampleMark sample={sample} />}
                <AppsHeaderStats apps={shelf.apps} />
              </span>
            ) : undefined}
          />
          {failure}
          {!shelf && !res.error && <AppsLoading />}
          {shelf && shelf.apps.length === 0 && !failed && <AppsEmpty configured={shelf.configured} />}
          {shelf && shelf.apps.length > 0 && (
            <>
              <Shelf apps={shelf.apps} now={now} onOpen={open} />
              <div className="flex flex-col gap-6 min-w-0">
                <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                  <h2 className="font-sans text-[22px] font-light text-halo">By where it runs</h2>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-3 min-w-0">
                    <PlatformFilter apps={shelf.apps} active={active} onChange={choose} />
                    <AppsSearch value={query} onChange={setQuery} />
                  </div>
                </div>
                {shown.length > 0 ? <PlatformBands apps={shown} now={now} onOpen={open} /> : <AppsNoMatch query={query} onClear={() => setQuery("")} />}
              </div>
            </>
          )}
        </>
      )}
      </div>
      </AppsSampleContext.Provider>
    </PageShell>
  );
}
