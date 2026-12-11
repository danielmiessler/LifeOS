"use client";

import { countWord } from "@/lib/count-words";
import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useQueryClient } from "@tanstack/react-query";
import { apiQuery, apiSend, invalidateApi, useApi } from "@/lib/api";
import { Gauge, RefreshCw, Layers, FolderKanban, Cpu, Clock, FileCode2, Scale, Flag, GitCommitHorizontal, Trophy, BarChart3, TrendingUp, PauseCircle, LineChart, PieChart, Fingerprint, Route, CalendarDays, Grid3x3, Building2 } from "lucide-react";
import { PageShell, PageHeader, TabBar, type TabSpec } from "@/components/ui/chrome";
import { SERIES } from "@/lib/halo-series";
import { FeedFailed, plainError } from "@/app/today/sections";
import { Breakable, Capsule, DeltaCapsule, Donut, HeaderPips, MARK_SERIES, Meter, More, Pips, Quietly, Region, Ring, SegmentBar, Tile, TimeRings, VIEW_ACCENT, VelocitySampled, markColor, tint } from "./velocityMarks";
import { StackedBars, CumulativeLine, Heatmap, Sparkline, ModelStrip, PALETTE, n0, type Row, type Marker } from "./VelocityCharts";
import { fmt, fmtRange, RangePills, SampleRow, useRange, ViewSwitch } from "./shared";
import { own, sampleOf } from "@/lib/samples";

/**
 * Velocity, Commits view: the activity analytics surface (the pre-deeds page, now one of three views). One filter bar drives every chart on every tab.
 * Holds ZERO data: /api/velocity/meta, /api/velocity/query, /api/velocity/presets.
 */

type Group = "project" | "category" | "model" | "author" | "cls";
type Tab = "overview" | "projects" | "models" | "categories" | "rhythm" | "output" | "compare" | "events";
export interface Meta { available: boolean; configured?: boolean; reason?: string; error?: string | null; refreshing?: boolean; generated?: string; age_ms?: number; timezone: string; authorsLabel: string | null; authors: string[]; models: string[]; categories: string[]; repos: { id: string; name: string; category: string; commits: number; lastDay: string | null }[]; modelTimeline: { at: number; raw: string; label: string }[]; lanes: { lane: string; vendor: string; at: number; raw: string; label: string }[]; rows: number; collect?: Record<string, number> }
interface Agg { commits: number; ins: number; del: number; files: number; code: [number, number]; docs: [number, number]; data: [number, number]; other: [number, number]; activeDays: number }
export interface Q {
  today: string; range: { from: string; to: string; days: number }; prev: { from: string; to: string } | null; bucket: "day" | "week" | "month"; group: Group;
  groups: string[]; seriesGroups: string[]; series: { key: string; total: number; ins: number; del: number; parts: Record<string, number>; partial: boolean }[];
  table: (Agg & { group: string; share: number; prevCommits: number | null; delta: number | null; lastDay: string | null })[];
  totals: Agg & { perDay: number; days: number }; prevTotals: (Agg & { perDay: number }) | null;
  rhythm: { matrix: number[][]; hours: number[]; dows: number[] };
  records: { bestDay: { day: string; commits: number }; bestWeek: { week: string; commits: number }; streak: { current: number; longest: number; from: string; to: string } };
  movers: { up: { project: string; now: number; prev: number; delta: number; ratio: number | null }[]; down: { project: string; now: number; prev: number; delta: number; ratio: number | null }[] };
  stalls: { project: string; category: string; lastDay: string | null; daysSince: number | null }[];
  models: { label: string; days: number; commits: number; perDay: number; ins: number; del: number; linesPerDay: number; codeLinesPerDay: number; windows: { from: string; to: string }[] }[];
  lanes: { lane: string; vendor: string; now: string; since: string; windows: { label: string; vendor: string; from: string; to: string; days: number }[] }[];
  vendors: { vendor: string; dispatches: number; share: number; secs: number; lastDay: string | null; agents: { agent: string; model: string; n: number; secs: number; lastDay: string }[] }[];
  dispatchSeries: { key: string; total: number; parts: Record<string, number>; partial: boolean }[]; dispatchSince: string | null;
  attribution: { evidence: number; inferred: number; vendors: { vendor: string; commits: number }[] };
  events: { type: "tag" | "model" | "custom" | "lane"; day: string; label: string; project: string | null; kind: string }[]; releases: number;
}
interface Preset { id: string; label: string; a: { from: string; to: string }; b: { from: string; to: string } }
type Cmp = { a: { from: string; to: string }; b: { from: string; to: string }; label: string };

const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const fmtBucket = (key: string, bucket: string) => bucket === "month" ? `${MONTHS[+key.slice(5, 7) - 1]} ${key.slice(0, 4)}` : fmt(key);
const n1 = (n: number) => (Math.round(n * 10) / 10).toLocaleString("en-US", { maximumFractionDigits: 1 });
const pct = (n: number) => `${Math.round(n * 100)}%`;
/** Which buckets get an x-axis label: every point up to 20, then thinned; month buckets over 14 label quarters, over 48 label Januaries only. */
function tickAt(q: Q, i: number): boolean {
  const n = q.series.length; const key = q.series[i].key;
  if (q.bucket === "month" && n > 48) return key.endsWith("-01-01");
  if (q.bucket === "month" && n > 14) return /-(01|04|07|10)-01$/.test(key);
  const every = n > 40 ? 4 : n > 20 ? 2 : 1; return i % every === 0;
}
const GROUPS: [Group, string][] = [["category", "Category"], ["project", "Project"], ["model", "Model"], ["author", "Author"], ["cls", "Work type"]];
const groupLabel = (g: Group) => GROUPS.find(([k]) => k === g)?.[1] ?? g;
const plural = (w: string) => (/[^aeiou]y$/i.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
const CLS_LABEL: Record<string, string> = { feature: "Feature", fix: "Fix", claim: "Criterion closed", release: "Release", docs: "Docs", test: "Test" };
const DOWS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const qs = (o: Record<string, string | null | undefined>) => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join("&");

export default function CommitsView() {
  const queryClient = useQueryClient();
  const metaRes = useApi<Meta>("/api/velocity/meta");
  const meta: Meta | null = metaRes.data ?? (metaRes.isError ? ({ available: false, error: "Pulse unreachable" } as Meta) : null);
  const [tab, setTab] = useState<Tab>("overview");
  const [range, setRange, ready] = useRange();
  const [group, setGroup] = useState<Group>("category");
  const [filters, setFilters] = useState<{ project?: string; category?: string; author?: string; model?: string; cls?: string }>({});
  const [busy, setBusy] = useState(false);
  const { data: presetsAnswer = null } = useApi<{ presets?: Preset[] }>("/api/velocity/presets");
  const presets = presetsAnswer?.presets ?? [];
  const [cmp, setCmp] = useState<Cmp | null>(null);

  const metaOk = !!meta?.available;
  const { data: q = null, isError: queryFailed } = useApi<Q>(ready && metaOk ? `/api/velocity/query?${qs({ range, group, ...filters })}` : null, { placeholderData: keepPreviousData });
  // A new cache build (meta.generated changes) makes every query and the compare presets stale, so a first count never
  // leaves the sample's presets cached beside the reader's own meta.
  const lastGenerated = useRef(meta?.generated);
  useEffect(() => {
    if (lastGenerated.current !== undefined && meta?.generated !== lastGenerated.current) void invalidateApi(queryClient, "/api/velocity/query", "/api/velocity/presets");
    lastGenerated.current = meta?.generated;
  }, [meta?.generated, queryClient]);

  const cmpA = useApi<Q>(cmp && metaOk ? `/api/velocity/query?${qs({ range: `${cmp.a.from},${cmp.a.to}`, group, ...filters })}` : null, { placeholderData: keepPreviousData });
  const cmpB = useApi<Q>(cmp && metaOk ? `/api/velocity/query?${qs({ range: `${cmp.b.from},${cmp.b.to}`, group, ...filters })}` : null, { placeholderData: keepPreviousData });
  const cmpQ = cmpA.data && cmpB.data ? { a: cmpA.data, b: cmpB.data } : null;
  // Every answer this view draws carries its own tag (Pulse ISA F67, ISC-1325). The meta's mark leads; an answer still
  // cached as a sample after the reader's own meta arrives (the moment a first count lands) raises the same mark here.
  const drawnSample = sampleOf(q) ?? sampleOf(cmpA.data) ?? sampleOf(cmpB.data) ?? sampleOf(presetsAnswer);

  const refresh = async () => {
    setBusy(true);
    try {
      const before = meta?.generated;
      await apiSend("/api/velocity/refresh", "POST");
      for (let i = 0; i < 150; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        // A sample is never a finished count: only the reader's own meta ends the wait.
        const j = own(await queryClient.fetchQuery<Meta>({ ...apiQuery<Meta>("/api/velocity/meta"), staleTime: 0 }));
        if (j?.available && j.generated !== before && !j.refreshing) break;
      }
    } catch {
      // the refresh request failed; the view keeps its current data
    } finally { setBusy(false); }
  };

  const tabs: TabSpec<Tab>[] = [
    { id: "overview", label: "Overview", icon: Gauge }, { id: "projects", label: "Projects", icon: FolderKanban }, { id: "models", label: "Models", icon: Cpu },
    { id: "categories", label: "Categories", icon: Layers }, { id: "rhythm", label: "Rhythm", icon: Clock }, { id: "output", label: "Output", icon: FileCode2 },
    { id: "compare", label: "Compare", icon: Scale }, { id: "events", label: "Events", icon: Flag },
  ];

  const header = (
    <PageHeader icon={Gauge} title="Velocity"
      subtitle={meta?.available ? `Commits to main across ${countWord(meta.repos.filter((r) => r.commits > 0).length, "repo")}${meta.authorsLabel ? `, by ${meta.authorsLabel}` : ""}. Sync commits excluded. Local days, ${meta.timezone}.` : "Shipping analytics across every configured repo."}
      actions={<div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">{q && <HeaderPips pips={[{ k: "commits", v: n0(q.totals.commits), c: VIEW_ACCENT.commits }, { k: "per day", v: n1(q.totals.perDay), c: markColor(1) }, { k: "active days", v: q.totals.activeDays + "/" + q.totals.days, c: markColor(2) }, { k: "releases", v: n0(q.releases), c: markColor(5) }]} />}<button onClick={refresh} disabled={busy} className="inline-flex items-center gap-2 text-[14px] font-semibold px-3 py-1.5 rounded-md border border-line-2 text-ash hover:text-halo hover:border-line-3 disabled:opacity-50"><RefreshCw className={`w-4 h-4 ${busy ? "animate-spin" : ""}`} /> {busy ? "Recounting…" : "Recount now"}</button></div>} />
  );

  if (!meta) return <PageShell><div data-view="commits" data-range={range}>{header}<ViewSwitch view="commits" range={range} /><div className="mt-8 text-pewter text-[14px]">Loading…</div></div></PageShell>;
  if (!meta.available) return <PageShell><div data-view="commits" data-range={range}>{header}<ViewSwitch view="commits" range={range} /><div className="mt-8">{metaRes.isError || (meta.error && meta.error !== "Pulse unreachable") ? <FeedFailed feed="The commit counts" still="The other Velocity views read their own numbers and may still load." detail={metaRes.isError ? undefined : plainError(meta.error) || undefined} /> : <Quietly name="commits" title="No commits counted yet">Nothing has been counted so far; press Recount now to count them.</Quietly>}</div></div></PageShell>;

  const sel = "appearance-none bg-transparent border-0 border-b border-line-2 rounded-none px-0.5 py-1 text-[13.5px] font-semibold text-bone hover:border-line-3 focus:outline-none focus:border-halo [&>option]:bg-[var(--midnight)]";
  const filterBar = (
    <div className="mt-5 flex flex-wrap items-end gap-x-3 gap-y-3 text-[13px] min-w-0" data-testid="velocity-filters">
      <span className="mr-3"><RangePills range={range} onChange={setRange} /></span>
      <select className={sel} value={group} onChange={(e) => setGroup(e.target.value as Group)}>{GROUPS.map(([g, l]) => <option key={g} value={g}>Group: {l}</option>)}</select>
      <select className={sel} value={filters.project ?? ""} onChange={(e) => setFilters({ ...filters, project: e.target.value || undefined })}><option value="">All projects</option>{meta.repos.filter((r) => r.commits > 0).map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}</select>
      <select className={sel} value={filters.category ?? ""} onChange={(e) => setFilters({ ...filters, category: e.target.value || undefined })}><option value="">All categories</option>{meta.categories.map((c) => <option key={c} value={c}>{c}</option>)}</select>
      <select className={sel} value={filters.model ?? ""} onChange={(e) => setFilters({ ...filters, model: e.target.value || undefined })}><option value="">All models</option>{meta.models.map((m) => <option key={m} value={m}>{m}</option>)}</select>
      <select className={sel} value={filters.author ?? ""} onChange={(e) => setFilters({ ...filters, author: e.target.value || undefined })}><option value="">All authors</option>{meta.authors.map((a) => <option key={a} value={a}>{a}</option>)}</select>
      <select className={sel} value={filters.cls ?? ""} onChange={(e) => setFilters({ ...filters, cls: e.target.value || undefined })}><option value="">All work</option>{Object.entries(CLS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
      {Object.values(filters).some(Boolean) && <button className="text-ash font-semibold hover:text-halo underline underline-offset-4" onClick={() => setFilters({})}>clear</button>}
      {q && <span className="ml-auto font-mono text-[12.5px] text-ash" data-testid="velocity-range">{fmtRange(q.range.from, q.range.to)} · {q.range.days} days</span>}
    </div>
  );

  return (
    <PageShell><VelocitySampled.Provider value={!!sampleOf(meta)}><div data-view="commits" data-range={range} data-sampled={sampleOf(meta) ? "true" : undefined}>
      {header}
      <ViewSwitch view="commits" range={range} />
      <SampleRow sample={sampleOf(meta)} />
      <SampleRow sample={sampleOf(meta) ? null : drawnSample} />
      {filterBar}
      <TabBar className="mt-4" tabs={tabs} active={tab} onChange={setTab} />
      {!q ? (queryFailed
        ? <div className="mt-8"><FeedFailed feed="The commit counts" still="The other Velocity views read their own numbers and may still load." /></div>
        : <div className="mt-8 text-pewter text-[14px]">Querying…</div>) : (
        <div className="mt-6" data-testid="velocity-tab" data-tab={tab} data-total={q.totals.commits}>
          {tab === "overview" && <Overview q={q} />}
          {tab === "projects" && <Projects q={q} group={group} />}
          {tab === "models" && <Models q={q} meta={meta} />}
          {tab === "categories" && <Categories q={q} />}
          {tab === "rhythm" && <Rhythm q={q} />}
          {tab === "output" && <Output q={q} />}
          {tab === "compare" && <Compare presets={presets} cmp={cmp} setCmp={setCmp} cmpQ={cmpQ} today={q.today} />}
          {tab === "events" && <Events q={q} />}
        </div>
      )}
      <div className="mt-8 flex flex-wrap justify-between gap-4 text-[12.5px] font-semibold text-pewter leading-relaxed">
        <span>{n0(meta.rows)} commits in the cache. A commit whose Co-Authored-By trailer names a model is attributed to that model; the rest go to the carrier pinned in this system&apos;s config at commit time, which is inference, not proof. Other vendors also show as agent dispatches from the subagent log and as lane pins from config history.</span>
        {own(meta) && <span>Recounted {Math.round((meta.age_ms ?? 0) / 3_600_000) < 1 ? "under an hour" : `${Math.round((meta.age_ms ?? 0) / 3_600_000)} h`} ago. Press Recount now to refresh.</span>}
      </div>
    </div></VelocitySampled.Provider></PageShell>
  );
}

// ---------- shared pieces ----------

function seriesRows(q: Q): Row[] {
  return q.series.map((s, i) => ({ key: s.key, label: fmtBucket(s.key, q.bucket), total: s.total, parts: s.parts, partial: s.partial, tick: tickAt(q, i) }));
}
function bucketIndex(q: Q, day: string) { return q.series.findIndex((s, i) => s.key <= day && (i + 1 >= q.series.length || q.series[i + 1].key > day)); }
function eventMarkers(q: Q): Marker[] {
  return q.events.filter((e) => e.type === "model" || e.type === "custom").map((e) => ({ atIndex: bucketIndex(q, e.day), label: e.label })).filter((m) => m.atIndex >= 0).slice(0, 6);
}
function Legend({ groups, table, group }: { groups: string[]; table: Q["table"]; group: Group }) {
  const map = new Map(table.map((t) => [t.group, t.commits]));
  const other = table.slice(4).reduce((a, t) => a + t.commits, 0);
  return (
    <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-ink-2">
      {groups.map((g, i) => <span key={g} className="whitespace-nowrap"><i className="inline-block w-[3px] h-3 mr-1.5 align-[-1px]" style={{ background: PALETTE[Math.min(i, PALETTE.length - 1)] }} />{group === "cls" ? CLS_LABEL[g] ?? g : g} <b className="font-normal text-halo font-mono ml-0.5">{n0(g === "Other" ? other : map.get(g) ?? 0)}</b></span>)}
    </div>
  );
}

// ---------- tabs ----------

const AC = { ring: VIEW_ACCENT.commits, bars: markColor(0), movers: markColor(1), stalled: "var(--warn)", records: markColor(2), cumulative: markColor(3), projects: markColor(4), models: markColor(3), vendors: markColor(1), lanes: markColor(5), cats: markColor(2), rhythm: markColor(4), output: markColor(1), compare: markColor(3), events: markColor(5) };
const groupName = (q: Q, g: string) => (q.group === "cls" ? CLS_LABEL[g] ?? g : g);
const n0s = (n: number) => (n > 0 ? "+" : "") + n0(n);

export function Overview({ q }: { q: Q }) {
  const t = q.totals, p = q.prevTotals;
  const codeLines = t.code[0] + t.code[1];
  const cum = (() => { let acc = 0; return q.series.map((s, i) => ({ day: s.key, label: fmtBucket(s.key, q.bucket), tick: tickAt(q, i), total: (acc += s.total) })); })();
  const cf = p ? Math.round(p.perDay * q.range.days) : 0;
  const moverMax = Math.max(1, ...[...q.movers.up, ...q.movers.down].map((m) => Math.max(m.now, m.prev)));
  const stallMax = Math.max(14, ...q.stalls.map((s) => s.daysSince ?? 0));
  const last = q.series[q.series.length - 1];
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="commits-ring" accent={AC.ring} icon={GitCommitHorizontal} title="Commits in range" meta={fmtRange(q.range.from, q.range.to) + " · " + q.range.days + " days"} className="lg:col-span-5">
          <TimeRings name="commits" series={[{ key: "commits", label: "Commits", color: AC.ring, values: q.series.map((s) => s.total) }]} slotTitles={q.series.map((s) => fmtBucket(s.key, q.bucket))}
            ariaLabel={n0(t.commits) + " commits; one band per " + q.bucket} value={n0(t.commits)} unit="commits"
            caption={last ? n0(last.total) + " on " + fmtBucket(last.key, q.bucket) : undefined}
            nowLabel={last ? fmtBucket(last.key, q.bucket) : undefined} startLabel={q.series.length > 1 ? fmtBucket(q.series[0].key, q.bucket) : undefined} />
          <div className="mt-auto flex flex-col gap-1.5 pt-3 border-t border-[color:var(--line-1)]">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="text-[13.5px] font-semibold text-bone">Active days</span>
              <span className="font-mono text-[12.5px]" style={{ color: AC.ring }}>{t.activeDays} of {t.days}</span>
            </div>
            <Pips name="active-days" total={t.days} lit={t.activeDays} color={AC.ring} label={t.activeDays + " of " + t.days + " days had a commit"} max={120} />
            <span className="font-mono text-[12px] text-pewter">streak {q.records.streak.current}, longest {q.records.streak.longest}</span>
          </div>
        </Region>
        <div className="lg:col-span-7 flex flex-col gap-6 min-w-0">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 min-w-0" data-testid="commits-tiles">
            <Tile big name="commits" k="Commits" icon={GitCommitHorizontal} v={n0(t.commits)} color={AC.ring} sub={<DeltaCapsule now={t.commits} prev={p?.commits} />} />
            <Tile big name="per-day" k="Per day" icon={Gauge} v={n1(t.perDay)} color={AC.ring} sub={p ? <DeltaCapsule now={t.perDay} prev={p.perDay} /> : t.activeDays + " active days"} />
            <Tile big name="code-lines" k="Code lines" icon={FileCode2} v={n0(codeLines)} color={AC.output} sub={p ? <DeltaCapsule now={codeLines} prev={p.code[0] + p.code[1]} /> : "+" + n0(t.code[0]) + " −" + n0(t.code[1])} />
            <Tile big name="files" k="Files touched" icon={FolderKanban} v={n0(t.files)} color={AC.output} sub={p ? <DeltaCapsule now={t.files} prev={p.files} /> : undefined} />
            <Tile big name="active-days" k="Active days" icon={Clock} v={t.activeDays + "/" + t.days} color={AC.records} sub={"streak " + q.records.streak.current + ", longest " + q.records.streak.longest} />
            <Tile big name="releases" k="Releases" icon={Flag} v={n0(q.releases)} color={AC.events} sub="tags in range" />
          </div>
          <Region name="records" accent={AC.records} icon={Trophy} title="Records" meta="in range" className="flex-1">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 min-w-0">
              <Tile name="best-day" k="Best day" v={q.records.bestDay.commits ? n0(q.records.bestDay.commits) : "—"} sub={q.records.bestDay.commits ? "on " + fmt(q.records.bestDay.day) : undefined} color={AC.records} />
              <Tile name="best-week" k="Best week" v={q.records.bestWeek.commits ? n0(q.records.bestWeek.commits) : "—"} sub={q.records.bestWeek.commits ? "from " + fmt(q.records.bestWeek.week) : undefined} color={AC.records} />
              <Tile name="streak" k="Longest streak" v={q.records.streak.longest ? countWord(q.records.streak.longest, "day") : "—"} sub={q.records.streak.longest ? fmt(q.records.streak.from) + "–" + fmt(q.records.streak.to) : undefined} color={AC.records} />
              <Tile name="lines" k="Lines, all classes" v={"+" + n0(t.ins)} sub={"−" + n0(t.del) + " removed"} color={AC.output} />
            </div>
          </Region>
        </div>
      </div>
      <Region name="per-bucket" accent={AC.bars} icon={BarChart3} title={"Commits per " + q.bucket + ", by " + groupLabel(q.group).toLowerCase()}>
        <StackedBars rows={seriesRows(q)} categories={q.seriesGroups} markers={eventMarkers(q)} directLabels={q.series.length <= 16} height={300} yTicks={5} />
        <Legend groups={q.seriesGroups} table={q.table} group={q.group} />
      </Region>
      <div className="grid gap-6 lg:grid-cols-2 items-stretch min-w-0">
        <Region name="movers" accent={AC.movers} icon={TrendingUp} title="Movers" meta={q.prev ? "vs previous window" : "needs a bounded range"}>
          {q.movers.up.length + q.movers.down.length === 0 ? <Quietly name="movers" title="Nothing crossed the floor">No project rose or fell enough against the window before to count as a mover.</Quietly> : (
            <ul className="flex flex-col gap-2.5 min-w-0" data-movers>
              {[...q.movers.up, ...q.movers.down].map((m) => {
                const c = m.delta > 0 ? SERIES[2] : "var(--warn)";
                return (
                  <li key={m.project} className="flex flex-col gap-1 min-w-0">
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="text-[14px] font-semibold text-bone min-w-0 break-words"><Breakable s={m.project} /></span>
                      <span className="ml-auto font-mono text-[12.5px] text-ash whitespace-nowrap">{n0(m.prev)} → {n0(m.now)}</span>
                      <Capsule color={c}>{m.delta > 0 ? "▲" : "▼"} {n0s(m.delta)}</Capsule>
                    </div>
                    <div className="flex items-center gap-2"><span className="w-[44px] font-mono text-[12px] text-pewter">before</span><Meter value={m.prev} max={moverMax} color={tint(c, 45)} height={5} /></div>
                    <div className="flex items-center gap-2"><span className="w-[44px] font-mono text-[12px] text-pewter">now</span><Meter value={m.now} max={moverMax} color={c} height={5} /></div>
                  </li>
                );
              })}
            </ul>
          )}
        </Region>
        <Region name="stalled" accent={AC.stalled} icon={PauseCircle} title="Stalled" meta="no commits in 14+ days">
          {q.stalls.length === 0 ? <Quietly name="stalled" title="Nothing stalled">Every project with recent work has a commit in the last two weeks.</Quietly> : (
            <ul className="flex flex-col gap-2.5 min-w-0" data-stalls>
              {q.stalls.map((s) => (
                <li key={s.project} className="flex flex-col gap-1 min-w-0">
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[14px] font-semibold text-bone min-w-0 break-words"><Breakable s={s.project} /></span>
                    <Capsule color={markColor(s.category.length)}>{s.category}</Capsule>
                    <span className="ml-auto font-mono text-[12.5px] whitespace-nowrap" style={{ color: "var(--warn)" }}>{s.daysSince ?? "—"} d</span>
                  </div>
                  <Meter value={s.daysSince ?? 0} max={stallMax} color="var(--warn)" height={5} />
                </li>
              ))}
            </ul>
          )}
        </Region>
      </div>
      <Region name="cumulative" accent={AC.cumulative} icon={LineChart} title="Cumulative commits in range" meta={p ? "dashed: the previous window's pace" : undefined}>
        <CumulativeLine series={cum} events={q.events.filter((e) => e.type !== "tag").map((e) => ({ date: q.series[bucketIndex(q, e.day)]?.key ?? e.day, label: e.label }))} counterfactual={cf} counterfactualLabel={p ? "at the previous window's pace: " + n0(cf) : ""} height={240} />
      </Region>
    </div>
  );
}

export function Projects({ q, group }: { q: Q; group: Group }) {
  const max = Math.max(1, ...q.table.map((r) => r.commits));
  const codeMax = Math.max(1, ...q.table.map((r) => r.code[0] + r.code[1]));
  const top = q.table.slice(0, 5);
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="projects-share" accent={AC.projects} icon={PieChart} title="Share of commits" meta={q.table.length + " " + plural(groupLabel(group)).toLowerCase()} className="lg:col-span-4">
          <div className="flex flex-col items-center gap-3">
            <Donut name="projects" size={150} centre={n0(q.totals.commits)} sub="commits" label={q.table.map((r) => groupName(q, r.group) + " " + pct(r.share)).join(", ")}
              parts={[...top.map((r, i) => ({ key: r.group, value: r.commits, color: markColor(i), label: groupName(q, r.group) + " " + n0(r.commits) })), { key: "rest", value: q.table.slice(5).reduce((s, r) => s + r.commits, 0), color: "var(--slate)", label: "the rest" }]} />
            <ul className="flex flex-col gap-1 w-full min-w-0">
              {top.map((r, i) => (
                <li key={r.group} className="grid items-baseline gap-x-2 text-[13px] min-w-0" style={{ gridTemplateColumns: "10px minmax(0,1fr) auto" }}>
                  <span aria-hidden className="w-2.5 h-2.5 rounded-[2px] self-center" style={{ background: markColor(i) }} />
                  <span className="text-ash min-w-0 break-words"><Breakable s={groupName(q, r.group)} /></span>
                  <span className="font-mono text-bone">{pct(r.share)}</span>
                </li>
              ))}
              {q.table.length > 5 && <li className="text-[12.5px] text-pewter pl-[18px]">{q.table.length - 5} more in the list</li>}
            </ul>
          </div>
        </Region>
        <Region name="projects" accent={AC.projects} icon={FolderKanban} title={plural(groupLabel(group)) + " in range"} meta={countWord(q.table.length, "group")} className="lg:col-span-8">
          <ul className="flex flex-col min-w-0" data-projects-rows>
            {q.table.map((r, i) => {
              const c = i < 5 ? markColor(i) : AC.projects;
              const code = r.code[0] + r.code[1];
              return (
                <li key={r.group} data-project={r.group} className="flex flex-col gap-1.5 py-2 border-b border-[color:var(--line-1)] min-w-0">
                  <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 min-w-0">
                    <span className="text-[14px] font-semibold text-bone min-w-0 break-words"><Breakable s={groupName(q, r.group)} /></span>
                    <span className="font-mono text-[14px] font-semibold text-halo">{n0(r.commits)}</span>
                    <span className="font-mono text-[12.5px] text-pewter">{pct(r.share)}</span>
                    {r.delta !== null && r.delta !== 0 && <Capsule color={r.delta > 0 ? SERIES[2] : "var(--warn)"}>{r.delta > 0 ? "▲" : "▼"} {n0s(r.delta)}</Capsule>}
                    <span className="ml-auto font-mono text-[12px] text-pewter whitespace-nowrap">last {r.lastDay ? fmt(r.lastDay) : "—"}</span>
                  </div>
                  <Meter value={r.commits} max={max} color={c} height={6} />
                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[12px] text-pewter">
                    <span>code <span className="text-bone">+{n0(r.code[0])} −{n0(r.code[1])}</span></span>
                    <span>files <span className="text-bone">{n0(r.files)}</span></span>
                    <span>active days <span className="text-bone">{r.activeDays}</span></span>
                    <span className="inline-flex items-center gap-1.5 min-w-[80px] flex-1 max-w-[180px]"><Meter value={code} max={codeMax} color={AC.output} height={4} /></span>
                  </div>
                </li>
              );
            })}
          </ul>
        </Region>
      </div>
    </div>
  );
}

export function Models({ q, meta }: { q: Q; meta: Meta }) {
  const max = Math.max(1, ...q.models.map((m) => m.perDay));
  const att = q.attribution;
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="attribution" accent={AC.models} icon={Fingerprint} title="How commits are attributed" className="lg:col-span-4">
          <div className="flex flex-col items-center gap-3">
            <Donut name="attribution" size={140} centre={n0(att.evidence + att.inferred)} sub="commits" label={n0(att.evidence) + " name their model in a trailer, " + n0(att.inferred) + " fall back to the carrier"}
              parts={[{ key: "evidence", value: att.evidence, color: AC.models, label: "named in a trailer " + n0(att.evidence) }, { key: "inferred", value: att.inferred, color: tint(AC.models, 40), label: "carrier pinned that day " + n0(att.inferred) }]} />
            <div className="flex flex-col gap-1.5 w-full text-[13px]">
              <span className="inline-flex items-center gap-2 text-ash"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: AC.models }} /><span className="font-mono text-bone">{n0(att.evidence)}</span> name their model in a trailer</span>
              <span className="inline-flex items-center gap-2 text-ash"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: tint(AC.models, 40) }} /><span className="font-mono text-bone">{n0(att.inferred)}</span> fall back to the carrier pinned that day</span>
            </div>
            {att.vendors.length > 0 && <div className="flex flex-wrap justify-center gap-1.5">{att.vendors.map((v) => <Capsule key={v.vendor} color={vcolor(v.vendor)}>{v.vendor} <span className="font-mono">{n0(v.commits)}</span></Capsule>)}</div>}
          </div>
        </Region>
        <Region name="model-rate" accent={AC.models} icon={Cpu} title="Rate by attributed model, in range" meta="commits per pinned day" className="lg:col-span-8">
          <ul className="flex flex-col min-w-0" data-model-rows>
            {q.models.map((m, i) => {
              const c = markColor(i);
              return (
                <li key={m.label} data-model={m.label} className="flex flex-col gap-1.5 py-2 border-b border-[color:var(--line-1)] min-w-0">
                  <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 min-w-0">
                    <span aria-hidden className="w-2.5 h-2.5 rounded-[2px] self-center" style={{ background: c }} />
                    <span className="text-[14px] font-semibold text-bone min-w-0">{m.label}</span>
                    <span className="font-mono text-[13px] text-halo">{n0(m.commits)} commits</span>
                    <span className="ml-auto font-mono text-[12.5px] text-pewter">{m.days ? n1(m.days) + " pinned days" : "never the carrier"}</span>
                  </div>
                  {m.days ? (
                    <div className="flex items-center gap-2"><Meter value={m.perDay} max={max} color={c} height={7} /><span className="font-mono text-[12.5px] text-bone whitespace-nowrap">{n1(m.perDay)}/day</span></div>
                  ) : <span className="text-[12.5px] text-pewter">trailer evidence only</span>}
                  <div className="flex flex-wrap gap-x-4 gap-y-0.5 font-mono text-[12px] text-pewter">
                    <span>code lines/day <span className="text-bone">{n0(m.codeLinesPerDay)}</span></span>
                    <span>all lines/day <span className="text-bone">{n0(m.linesPerDay)}</span></span>
                  </div>
                </li>
              );
            })}
          </ul>
        </Region>
      </div>
      <Region name="carrier" accent={AC.lanes} icon={Route} title="Which carrier was pinned when" meta="from this system's config history">
        <ModelStrip timeline={meta.modelTimeline} from={q.range.from} to={q.range.to} labels={q.models.map((m) => m.label)} />
      </Region>
      <Vendors q={q} />
      <Lanes q={q} meta={meta} />
      {q.group === "model" ? (
        <Region name="model-bars" accent={AC.bars} icon={BarChart3} title={"Commits per " + q.bucket + ", by model"}>
          <StackedBars rows={seriesRows(q)} categories={q.seriesGroups} markers={eventMarkers(q)} directLabels={false} height={260} yTicks={4} />
          <Legend groups={q.seriesGroups} table={q.table} group={q.group} />
        </Region>
      ) : <div className="text-[12.5px] font-semibold text-pewter">Choose Group: Model in the filters above to see commits per {q.bucket} by model.</div>}
    </div>
  );
}

export function Categories({ q }: { q: Q }) {
  const rows = seriesRows(q).map((r) => { const t = Object.values(r.parts).reduce((a, b) => a + b, 0) || 1; return { ...r, total: 100, parts: Object.fromEntries(Object.entries(r.parts).map(([k, v]) => [k, (v / t) * 100])) }; });
  return (
    <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
      <Region name="share-bars" accent={AC.cats} icon={BarChart3} title={"Share per " + q.bucket + ", by " + groupLabel(q.group).toLowerCase()} meta="100% stacked" className="lg:col-span-8">
        <StackedBars rows={rows} categories={q.seriesGroups} markers={[]} directLabels={false} height={280} yTicks={4} format={(v) => Math.round(v) + "%"} />
        <Legend groups={q.seriesGroups} table={q.table} group={q.group} />
      </Region>
      <Region name="share" accent={AC.cats} icon={PieChart} title="Share in range" className="lg:col-span-4">
        <div className="flex justify-center">
          <Donut name="categories" size={150} centre={n0(q.totals.commits)} sub="commits" label={q.table.map((r) => groupName(q, r.group) + " " + pct(r.share)).join(", ")}
            parts={q.table.map((r, i) => ({ key: r.group, value: r.commits, color: i < PALETTE.length ? PALETTE[i]! : markColor(i), label: groupName(q, r.group) + " " + pct(r.share) }))} />
        </div>
        <ul className="flex flex-col gap-2 min-w-0">
          {q.table.map((r, i) => (
            <li key={r.group} className="flex flex-col gap-1 min-w-0">
              <div className="flex items-baseline gap-2 text-[13.5px] min-w-0">
                <span aria-hidden className="w-2.5 h-2.5 rounded-[2px] self-center" style={{ background: i < PALETTE.length ? PALETTE[i] : markColor(i) }} />
                <span className="text-bone font-semibold min-w-0 break-words"><Breakable s={groupName(q, r.group)} /></span>
                <span className="ml-auto font-mono text-ash">{pct(r.share)}</span>
              </div>
              <Meter value={r.share} max={1} color={i < PALETTE.length ? PALETTE[i]! : markColor(i)} height={5} />
            </li>
          ))}
        </ul>
      </Region>
    </div>
  );
}

export function Rhythm({ q }: { q: Q }) {
  const dmax = Math.max(1, ...q.rhythm.dows);
  const hmax = Math.max(1, ...q.rhythm.hours);
  const peakHour = q.rhythm.hours.indexOf(Math.max(...q.rhythm.hours));
  const peakDow = q.rhythm.dows.indexOf(dmax);
  const total = Math.max(1, q.totals.commits);
  const night = q.rhythm.hours.slice(0, 6).concat(q.rhythm.hours.slice(22)).reduce((a, b) => a + b, 0) / total;
  const weekend = (q.rhythm.dows[5] + q.rhythm.dows[6]) / total;
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 min-w-0">
        <Tile big name="peak-hour" k="Peak hour" icon={Clock} v={String(peakHour).padStart(2, "0") + ":00"} sub={countWord(q.rhythm.hours[peakHour] ?? 0, "commit")} color={AC.rhythm} />
        <Tile big name="peak-day" k="Peak weekday" icon={CalendarDays} v={DOWS[peakDow]} sub={countWord(dmax, "commit")} color={AC.rhythm} />
        <div className="min-w-0 rounded-md px-3 py-2.5 flex items-center gap-3" style={{ background: tint(AC.cumulative, 9), boxShadow: "inset 0 0 0 1px " + tint(AC.cumulative, 24) }}>
          <Ring value={night * 100} color={AC.cumulative} size={60} label={"Night share " + pct(night)} display={pct(night)} />
          <div className="min-w-0"><div className="text-[13px] font-semibold text-bone">Night share</div><div className="font-mono text-[12px] text-pewter">22:00–06:00</div></div>
        </div>
        <div className="min-w-0 rounded-md px-3 py-2.5 flex items-center gap-3" style={{ background: tint(AC.cats, 9), boxShadow: "inset 0 0 0 1px " + tint(AC.cats, 24) }}>
          <Ring value={weekend * 100} color={AC.cats} size={60} label={"Weekend share " + pct(weekend)} display={pct(weekend)} />
          <div className="min-w-0"><div className="text-[13px] font-semibold text-bone">Weekend share</div><div className="font-mono text-[12px] text-pewter">Sat + Sun</div></div>
        </div>
      </div>
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="heatmap" accent={AC.rhythm} icon={Grid3x3} title="Commits by hour and weekday" className="lg:col-span-8">
          <Heatmap matrix={q.rhythm.matrix} rowLabels={DOWS} />
          <div className="flex items-end gap-[3px] h-[56px] min-w-0" role="img" aria-label={"Commits by hour; peak at " + String(peakHour).padStart(2, "0") + ":00"} data-hours>
            {q.rhythm.hours.map((h, i) => <span key={i} title={String(i).padStart(2, "0") + ":00 · " + n0(h)} className="flex-1 rounded-t-[2px]" style={{ height: Math.max(2, (h / hmax) * 100) + "%", background: i === peakHour ? "var(--hand)" : tint(AC.rhythm, 60) }} />)}
          </div>
          <div className="flex justify-between font-mono text-[12px] text-pewter"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
        </Region>
        <Region name="weekday" accent={AC.rhythm} icon={CalendarDays} title="By weekday" className="lg:col-span-4">
          <ul className="flex flex-col gap-2.5 min-w-0">
            {DOWS.map((d, i) => (
              <li key={d} className="grid items-center gap-x-3 min-w-0" style={{ gridTemplateColumns: "36px minmax(0,1fr) auto" }}>
                <span className={"text-[13px] " + (i === peakDow ? "font-bold text-halo" : "font-semibold text-ash")}>{d}</span>
                <Meter value={q.rhythm.dows[i]} max={dmax} color={i === peakDow ? "var(--hand)" : i >= 5 ? AC.cats : AC.rhythm} height={9} />
                <span className="font-mono text-[12.5px] text-bone text-right">{n0(q.rhythm.dows[i])}</span>
              </li>
            ))}
          </ul>
        </Region>
      </div>
    </div>
  );
}

export function Output({ q }: { q: Q }) {
  const t = q.totals;
  const classes: [string, [number, number]][] = [["Code", t.code], ["Docs", t.docs], ["Data", t.data], ["Other", t.other]];
  const cmax = Math.max(1, ...classes.map(([, v]) => v[0] + v[1]));
  const lineRows: Row[] = q.series.map((s, i) => ({ key: s.key, label: fmtBucket(s.key, q.bucket), total: s.ins + s.del, parts: { Added: s.ins, Removed: s.del }, partial: s.partial, tick: tickAt(q, i) }));
  const byGroup = [...q.table].sort((a, b) => (b.code[0] + b.code[1]) - (a.code[0] + a.code[1])).slice(0, 12);
  const gmax = Math.max(1, ...byGroup.map((r) => r.code[0] + r.code[1]));
  const addC = SERIES[2], delC = "var(--warn)";
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 min-w-0">
        {classes.map(([k, v], i) => <Tile big key={k} name={"class-" + k} k={k + " lines"} v={n0(v[0] + v[1])} sub={"+" + n0(v[0]) + " −" + n0(v[1])} color={PALETTE[i]!} />)}
      </div>
      <Region name="lines" accent={AC.output} icon={BarChart3} title={"Lines added and removed per " + q.bucket} meta="lockfiles and minified files excluded">
        <StackedBars rows={lineRows} categories={["Added", "Removed"]} palette={[addC, delC]} markers={[]} directLabels={false} height={260} yTicks={4} />
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-[13px] text-ash">
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: addC }} />Added <span className="font-mono text-bone">{n0(t.ins)}</span></span>
          <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: delC }} />Removed <span className="font-mono text-bone">{n0(t.del)}</span></span>
        </div>
      </Region>
      <div className="grid gap-6 lg:grid-cols-2 items-stretch min-w-0">
        <Region name="classes" accent={AC.output} icon={PieChart} title="Lines by class">
          <div className="flex flex-wrap items-center gap-5 min-w-0">
            <Donut name="classes" size={140} centre={n0(classes.reduce((s, [, v]) => s + v[0] + v[1], 0))} sub="lines" label={classes.map(([k, v]) => k + " " + n0(v[0] + v[1])).join(", ")}
              parts={classes.map(([k, v], i) => ({ key: k, value: v[0] + v[1], color: PALETTE[i]!, label: k + " " + n0(v[0] + v[1]) }))} />
            <ul className="flex flex-col gap-2.5 flex-1 min-w-[180px]">
              {classes.map(([k, v], i) => (
                <li key={k} className="flex flex-col gap-1 min-w-0">
                  <div className="flex items-baseline gap-2 text-[13.5px]"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px] self-center" style={{ background: PALETTE[i] }} /><span className="font-semibold text-bone">{k}</span><span className="ml-auto font-mono text-bone">{n0(v[0] + v[1])}</span></div>
                  <Meter value={v[0] + v[1]} max={cmax} color={PALETTE[i]!} height={6} />
                </li>
              ))}
            </ul>
          </div>
        </Region>
        <Region name="code-by-group" accent={AC.output} icon={FileCode2} title={"Code lines by " + groupLabel(q.group).toLowerCase()} meta="top 12">
          <ul className="flex flex-col gap-2.5 min-w-0">
            {byGroup.map((r, i) => (
              <li key={r.group} className="flex flex-col gap-1 min-w-0">
                <div className="flex items-baseline gap-2 min-w-0"><span className="text-[13.5px] font-semibold text-bone min-w-0 break-words"><Breakable s={groupName(q, r.group)} /></span><span className="ml-auto font-mono text-[12.5px] text-bone whitespace-nowrap">{n0(r.code[0] + r.code[1])}</span></div>
                <Meter value={r.code[0] + r.code[1]} max={gmax} color={markColor(i)} height={6} />
              </li>
            ))}
          </ul>
        </Region>
      </div>
    </div>
  );
}

export function Compare({ presets, cmp, setCmp, cmpQ, today }: { presets: Preset[]; cmp: Cmp | null; setCmp: (c: Cmp | null) => void; cmpQ: { a: Q; b: Q } | null; today: string }) {
  const [a, setA] = useState({ from: "", to: "" }); const [b, setB] = useState({ from: "", to: "" });
  const inp = "appearance-none bg-transparent border-0 border-b border-line-2 rounded-none px-0.5 py-1 text-[13px] text-bone font-mono hover:border-line-3 focus:outline-none focus:border-halo [&>option]:bg-[var(--midnight)]";
  const cA = markColor(0), cB = markColor(3);
  const metric = (label: string, fa: number, fb: number, f: (n: number) => string = n0) => {
    const r = fa ? fb / fa : null;
    const m = Math.max(1e-9, fa, fb);
    return (
      <li key={label} data-compare-metric={label} className="flex flex-col gap-1.5 py-2 border-b border-[color:var(--line-1)] min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <span className="text-[13.5px] font-semibold text-bone">{label}</span>
          <span className="ml-auto">{r === null ? <span className="text-pewter font-mono text-[12.5px]">—</span> : <Capsule color={r >= 1 ? SERIES[2] : "var(--warn)"}>B / A {n1(r)}×</Capsule>}</span>
        </div>
        <div className="flex items-center gap-2"><span className="w-4 font-mono text-[12.5px] font-bold" style={{ color: cA }}>A</span><Meter value={fa} max={m} color={cA} height={6} /><span className="font-mono text-[12.5px] text-halo w-[72px] text-right whitespace-nowrap">{f(fa)}</span></div>
        <div className="flex items-center gap-2"><span className="w-4 font-mono text-[12.5px] font-bold" style={{ color: cB }}>B</span><Meter value={fb} max={m} color={cB} height={6} /><span className="font-mono text-[12.5px] text-halo w-[72px] text-right whitespace-nowrap">{f(fb)}</span></div>
      </li>
    );
  };
  return (
    <div className="flex flex-col gap-6 min-w-0">
      <Region name="compare-pick" accent={AC.compare} icon={Scale} title="Pick two windows" meta="presets: every model switch and feature release in the cache">
        <div className="flex flex-wrap items-center gap-2 text-[13px]">
          <select className={inp} data-testid="velocity-preset" value={cmp?.label ?? ""} onChange={(e) => { const p = presets.find((x) => x.label === e.target.value); if (p) setCmp({ a: p.a, b: p.b, label: p.label }); }}>
            <option value="">Preset…</option>{presets.map((p) => <option key={p.id} value={p.label}>{p.label}</option>)}
          </select>
          <span className="text-pewter">or</span>
          <span className="inline-flex flex-wrap items-center gap-1.5"><Capsule color={cA}>A</Capsule><input className={inp} type="date" aria-label="Window A from" value={a.from} max={today} onChange={(e) => setA({ ...a, from: e.target.value })} /><span className="text-pewter">–</span><input className={inp} type="date" aria-label="Window A to" value={a.to} max={today} onChange={(e) => setA({ ...a, to: e.target.value })} /></span>
          <span className="text-pewter">vs</span>
          <span className="inline-flex flex-wrap items-center gap-1.5"><Capsule color={cB}>B</Capsule><input className={inp} type="date" aria-label="Window B from" value={b.from} max={today} onChange={(e) => setB({ ...b, from: e.target.value })} /><span className="text-pewter">–</span><input className={inp} type="date" aria-label="Window B to" value={b.to} max={today} onChange={(e) => setB({ ...b, to: e.target.value })} /></span>
          <button className="px-2.5 py-1 rounded-md border border-line-2 text-ash font-semibold hover:text-halo hover:border-line-3 disabled:opacity-50" disabled={!(a.from && a.to && b.from && b.to)} onClick={() => setCmp({ a, b, label: "custom" })}>Compare</button>
        </div>
        {!cmp && <div className="text-[13.5px] text-ash">{presets.length} preset pairs are ready: each puts the week before a model switch or release against the week after.</div>}
      </Region>
      {cmp && cmpQ && (
        <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0" data-testid="velocity-compare">
          <Region name="compare" accent={AC.compare} icon={Scale} title={cmp.label === "custom" ? "Custom windows" : cmp.label}
            meta={"A " + fmt(cmpQ.a.range.from) + "–" + fmt(cmpQ.a.range.to) + " (" + cmpQ.a.range.days + " d) · B " + fmt(cmpQ.b.range.from) + "–" + fmt(cmpQ.b.range.to) + " (" + cmpQ.b.range.days + " d)"} className="lg:col-span-7">
            <ul className="flex flex-col min-w-0">
              {metric("Commits per day", cmpQ.a.totals.perDay, cmpQ.b.totals.perDay, n1)}
              {metric("Commits", cmpQ.a.totals.commits, cmpQ.b.totals.commits)}
              {metric("Code lines per day", (cmpQ.a.totals.code[0] + cmpQ.a.totals.code[1]) / cmpQ.a.range.days, (cmpQ.b.totals.code[0] + cmpQ.b.totals.code[1]) / cmpQ.b.range.days)}
              {metric("Files per day", cmpQ.a.totals.files / cmpQ.a.range.days, cmpQ.b.totals.files / cmpQ.b.range.days, n1)}
              {metric("Active days share", cmpQ.a.totals.activeDays / cmpQ.a.range.days, cmpQ.b.totals.activeDays / cmpQ.b.range.days, pct)}
              {metric("Best day", cmpQ.a.records.bestDay.commits, cmpQ.b.records.bestDay.commits)}
              {metric("Releases", cmpQ.a.releases, cmpQ.b.releases)}
            </ul>
          </Region>
          <Region name="compare-sparks" accent={AC.compare} icon={LineChart} title="Shape of each window" className="lg:col-span-5">
            {[cmpQ.a, cmpQ.b].map((w, i) => (
              <div key={i} className="flex flex-col gap-1">
                <div className="flex items-center gap-2"><Capsule color={i === 0 ? cA : cB}>{i === 0 ? "A" : "B"}</Capsule><span className="text-[12.5px] font-semibold text-pewter">commits per {w.bucket}</span></div>
                <Sparkline values={w.series.map((s) => s.total)} labels={w.series.map((s) => fmtBucket(s.key, w.bucket))} height={72} color={i === 0 ? cA : cB} />
              </div>
            ))}
          </Region>
        </div>
      )}
    </div>
  );
}

const VENDOR_COLOR: Record<string, string> = { Anthropic: MARK_SERIES[2], OpenAI: MARK_SERIES[1], Google: MARK_SERIES[0], xAI: MARK_SERIES[3], Perplexity: MARK_SERIES[4], "Z.ai": MARK_SERIES[5], Other: "var(--ash)" };
const vcolor = (v: string) => VENDOR_COLOR[v] ?? "var(--ash)";
const hrs = (secs: number) => secs >= 3600 ? n1(secs / 3600) + " h" : secs >= 60 ? n0(secs / 60) + " min" : "under a minute";

/** Every vendor that actually ran: agent dispatches with the resolved model, from the subagent event log. */
function Vendors({ q }: { q: Q }) {
  const rows: Row[] = q.dispatchSeries.map((s, i) => ({ key: s.key, label: fmtBucket(s.key, q.bucket), total: s.total, parts: s.parts, partial: s.partial, tick: tickAt(q, i) }));
  const vendors = q.vendors.map((v) => v.vendor);
  return (
    <Region name="vendors" accent={AC.vendors} icon={Building2} title="Vendors in the loop, in range" meta={q.dispatchSince ? "agent dispatches · log since " + fmt(q.dispatchSince) + ", " + q.dispatchSince.slice(0, 4) : "no dispatch log yet"}>
      {q.vendors.length === 0 ? <Quietly name="vendors" title="No agent dispatches in this window">No agent was handed work on these dates.</Quietly> : (
        <>
          <SegmentBar name="vendor-share" height={12} label={q.vendors.map((v) => v.vendor + " " + pct(v.share)).join(", ")} parts={q.vendors.map((v) => ({ key: v.vendor, value: v.dispatches, color: vcolor(v.vendor), label: v.vendor }))} />
          <div className="grid gap-3 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(min(300px, 100%), 1fr))" }} data-vendors>
            {q.vendors.map((v) => {
              const c = vcolor(v.vendor);
              return (
                <div key={v.vendor} data-vendor={v.vendor} className="relative min-w-0 rounded-lg pl-4 pr-3 py-3 flex flex-col gap-2" style={{ background: "linear-gradient(140deg, " + tint(c, 13) + ", " + tint(c, 3) + " 75%)", boxShadow: "inset 0 0 0 1px " + tint(c, 26) }}>
                  <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: c }} />
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                    <span className="text-[15px] font-bold text-halo">{v.vendor}</span>
                    <span className="font-mono text-[13px]" style={{ color: c }}>{n0(v.dispatches)}</span>
                    <span className="font-mono text-[12.5px] text-pewter">{pct(v.share)}</span>
                    <span className="ml-auto font-mono text-[12px] text-pewter whitespace-nowrap">{v.secs ? hrs(v.secs) : "—"} · last {v.lastDay ? fmt(v.lastDay) : "—"}</span>
                  </div>
                  <Meter value={v.share} max={1} color={c} height={6} />
                  <div className="flex flex-wrap gap-1.5">
                    {v.agents.slice(0, 6).map((ag) => <Capsule key={ag.agent + ag.model} color={c} title={ag.agent + " · " + ag.model}>{ag.agent} · {ag.model} <span className="font-mono">{n0(ag.n)}</span></Capsule>)}
                  </div>
                  {v.agents.length > 6 && (
                    <More name={"vendor-" + v.vendor} label={(v.agents.length - 6) + " more agents"}>
                      <div className="flex flex-wrap gap-1.5">{v.agents.slice(6).map((ag) => <Capsule key={ag.agent + ag.model} color={c}>{ag.agent} · {ag.model} <span className="font-mono">{n0(ag.n)}</span></Capsule>)}</div>
                    </More>
                  )}
                </div>
              );
            })}
          </div>
          <div className="text-[14px] font-bold text-halo">Dispatches per {q.bucket}, by vendor</div>
          <StackedBars rows={rows} categories={vendors} palette={vendors.map(vcolor)} markers={[]} directLabels={false} height={220} yTicks={4} />
        </>
      )}
    </Region>
  );
}

/** Every lane's pinned model over the range: carrier, advisor, and each cross-vendor lane from config history. */
function Lanes({ q, meta }: { q: Q; meta: Meta }) {
  const order = (l: string) => l === "carrier" ? 0 : l === "advisor" ? 1 : 2;
  const lanes = [...q.lanes].sort((a, b) => order(a.lane) - order(b.lane) || a.vendor.localeCompare(b.vendor) || a.lane.localeCompare(b.lane));
  return (
    <Region name="lanes" accent={AC.lanes} icon={Route} title="Which model each lane was pinned to, in range" meta="from the system's own settings history">
      {lanes.length === 0 ? <Quietly name="lanes" title="No lane pins in this window">No lane changed its model on these dates.</Quietly> : (
        <ul className="flex flex-col min-w-0" data-lanes>
          {lanes.map((l) => (
            <li key={l.lane} className="grid grid-cols-[minmax(0,1fr)_auto] md:grid-cols-[minmax(0,11rem)_6.5rem_minmax(0,1fr)_minmax(0,17rem)] gap-x-3 gap-y-1.5 items-center border-t border-[color:var(--line-1)] py-2 text-[13px]">
              <span className="text-halo font-mono break-words"><Breakable s={l.lane} /></span>
              <span><Capsule color={vcolor(l.vendor)}>{l.vendor}</Capsule></span>
              <div className="col-span-2 md:col-span-1 min-w-0"><ModelStrip timeline={meta.lanes.filter((p) => p.lane === l.lane)} from={q.range.from} to={q.range.to} labels={[...new Set(l.windows.map((w) => w.label))]} compact /></div>
              <span className="col-span-2 md:col-span-1 text-ash font-semibold md:text-right">{l.now} <span className="text-pewter font-mono font-normal whitespace-nowrap">since {fmt(l.since)}</span></span>
            </li>
          ))}
        </ul>
      )}
    </Region>
  );
}

const EVENT_COLOR: Record<string, string> = { model: MARK_SERIES[0], lane: MARK_SERIES[4], tag: MARK_SERIES[1], custom: MARK_SERIES[3] };
const EVENT_WORD: Record<string, string> = { model: "carrier switch", lane: "lane pin", tag: "release", custom: "marker" };

export function Events({ q }: { q: Q }) {
  const byDay = new Map<string, Q["events"]>(); for (const e of q.events) { const arr = byDay.get(e.day) ?? []; arr.push(e); byDay.set(e.day, arr); }
  const days = [...byDay.keys()].sort().reverse();
  const kinds = Object.keys(EVENT_WORD).map((k) => ({ k, n: q.events.filter((e) => e.type === k).length })).filter((x) => x.n > 0);
  const SHOW = 12;
  const dayRow = (d: string) => (
    <li key={d} data-event-day={d} className="grid gap-3 border-t border-[color:var(--line-1)] py-2 min-w-0" style={{ gridTemplateColumns: "64px minmax(0,1fr)" }}>
      <span className="font-mono text-[12.5px] text-pewter pt-0.5">{fmt(d)}</span>
      <span className="flex flex-wrap gap-1.5 min-w-0">
        {byDay.get(d)!.map((e, i) => (
          <span key={i} className="inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[13px] leading-snug min-w-0 [overflow-wrap:anywhere]" style={{ background: tint(EVENT_COLOR[e.type] ?? "var(--ash)", 12), boxShadow: "inset 0 0 0 1px " + tint(EVENT_COLOR[e.type] ?? "var(--ash)", 28), color: "var(--bone)" }}>
            <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ background: EVENT_COLOR[e.type] ?? "var(--ash)" }} />
            <span className="min-w-0"><Breakable s={e.type === "model" ? "→ " + e.label : e.type === "lane" ? e.label + " (" + e.kind + ")" : (e.project ? e.project + " " : "") + e.label} /></span>
          </span>
        ))}
      </span>
    </li>
  );
  return (
    <Region name="events" accent={AC.events} icon={Flag} title="Releases, carrier switches, and lane pins in range" meta={countWord(q.events.length, "event") + " shown, " + countWord(q.releases, "tag") + " including patches"}>
      {days.length === 0 ? <Quietly name="events" title="Nothing in this window">No release, carrier switch or lane pin landed on these dates.</Quietly> : (
        <>
          <div className="flex flex-col gap-2">
            <SegmentBar name="event-kinds" label={kinds.map((x) => x.n + " " + EVENT_WORD[x.k]).join(", ")} parts={kinds.map((x) => ({ key: x.k, value: x.n, color: EVENT_COLOR[x.k]!, label: EVENT_WORD[x.k] }))} />
            <div className="flex flex-wrap gap-1.5">{kinds.map((x) => <Capsule key={x.k} color={EVENT_COLOR[x.k]!}>{EVENT_WORD[x.k]} <span className="font-mono">{x.n}</span></Capsule>)}</div>
          </div>
          <ul className="flex flex-col min-w-0">{days.slice(0, SHOW).map(dayRow)}</ul>
          {days.length > SHOW && <More name="events" label={(days.length - SHOW) + " more days"}><ul className="flex flex-col min-w-0">{days.slice(SHOW).map(dayRow)}</ul></More>}
        </>
      )}
    </Region>
  );
}
