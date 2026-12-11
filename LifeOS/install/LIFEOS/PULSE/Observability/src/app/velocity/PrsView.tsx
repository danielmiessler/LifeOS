"use client";

import { countWord } from "@/lib/count-words";
import { keepPreviousData } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { Gauge, GitPullRequest, BarChart3, FolderGit2, Scale } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedFailed } from "@/app/today/sections";
import { StackedBars, type Row } from "./VelocityCharts";
import { KIND_COLOR } from "./DeedsCharts";
import { fmt, fmtRange, RangeBar, SampleRow, useRange, ViewSwitch } from "./shared";
import { sampleOf } from "@/lib/samples";
import { Breakable, Capsule, Donut, HeaderPips, Meter, More, Pips, Quietly, Region, Tile, TimeRings, VIEW_ACCENT, VelocitySampled, markColor, tint, w0 } from "./velocityMarks";

/**
 * Velocity, PRs view (Pulse ISA F44, ISC-903): merged pull requests over the same repos and weeks as Deeds, so the gap
 * between process and progress is plain. Holds ZERO data: GET /api/velocity/prs?range= and, for the progress side,
 * GET /api/velocity/deeds?range=. PrsBody takes both payloads as props so tests render it without a server.
 */

export interface Prs {
  available: boolean; generated?: string; range?: { from: string; to: string; days: number };
  total: number; weeks: { week: string; merged: number }[]; repos: { repo: string; merged: number }[];
}
export interface DeedsWeeks { available: boolean; totals?: { cap: number; fix: number; tend: number }; weeks?: { week: string; cap: number }[] }

const A = VIEW_ACCENT.prs;
const REPO_ROWS = 12;

export function PrsHeaderStats({ data }: { data: Prs | null }) {
  if (!data?.available) return null;
  const merged = data.repos.filter((r) => r.merged > 0).length;
  return <HeaderPips pips={[{ k: "merged", v: w0(data.total), c: A }, { k: "repos", v: merged + " of " + data.repos.length, c: markColor(0) }]} />;
}

/** Everything under the view switch, from the pull request payload and (when it loads) the deeds payload. */
export function PrsBody({ data, deeds }: { data: Prs; deeds: DeedsWeeks | null }) {
  const label = data.range ? fmtRange(data.range.from, data.range.to) + " · " + data.range.days + " days" : undefined;
  const weeks = data.weeks;
  const last = weeks[weeks.length - 1], first = weeks[0];
  const best = weeks.reduce<Prs["weeks"][number] | null>((b, w) => (!b || w.merged > b.merged ? w : b), null);
  const perWeek = weeks.length ? data.total / weeks.length : null;
  const repos = data.repos.filter((r) => r.merged > 0).sort((a, b) => b.merged - a.merged || a.repo.localeCompare(b.repo));
  const quiet = data.repos.filter((r) => r.merged <= 0).map((r) => r.repo).sort((a, b) => a.localeCompare(b));
  const max = Math.max(1, ...repos.map((r) => r.merged));
  const rows: Row[] = weeks.map((w, i) => ({ key: w.week, label: fmt(w.week), total: w.merged, parts: { Merged: w.merged }, partial: false, tick: i % (weeks.length > 40 ? 4 : weeks.length > 20 ? 2 : 1) === 0 }));
  const caps = deeds?.available ? deeds.totals?.cap ?? null : null;
  const capWeeks = new Map((deeds?.weeks ?? []).map((w) => [w.week, w.cap]));
  const row = (r: Prs["repos"][number], i: number) => (
    <li key={r.repo} data-pr-repo={r.repo} className="flex flex-col gap-1 min-w-0">
      <div className="flex items-baseline gap-2 min-w-0">
        <span aria-hidden className="w-2.5 h-2.5 rounded-[2px] shrink-0 self-center" style={{ background: markColor(i) }} />
        <span className={"min-w-0 text-[14px] leading-snug break-words " + (i < 3 ? "font-bold text-halo" : "font-semibold text-bone")}><Breakable s={r.repo} /></span>
        <span className="ml-auto font-mono text-[13px] text-halo whitespace-nowrap">{w0(r.merged)}</span>
        <span className="font-mono text-[12.5px] text-pewter whitespace-nowrap w-[40px] text-right">{Math.round((r.merged / Math.max(1, data.total)) * 100)}%</span>
      </div>
      <Meter value={r.merged} max={max} color={markColor(i)} height={6} />
    </li>
  );
  return (
    <div className="mt-6 flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="prs-ring" accent={A} icon={GitPullRequest} title="Merged pull requests" meta={label} className="lg:col-span-5">
          <TimeRings name="prs" series={[{ key: "merged", label: "Merged", color: A, values: weeks.map((w) => w.merged) }]} slotTitles={weeks.map((w) => "Week of " + fmt(w.week))}
            ariaLabel={w0(data.total) + " merged pull requests" + (label ? ", " + label : "") + "; one band per week"}
            value={w0(data.total)} unit="merged" caption={last ? w0(last.merged) + " in the week of " + fmt(last.week) : undefined}
            nowLabel={last ? fmt(last.week) : undefined} startLabel={first && first !== last ? fmt(first.week) : undefined} />
          <div className="grid grid-cols-3 gap-2 min-w-0" data-testid="prs-total" data-total={data.total}>
            <Tile name="per-week" k="Per week" v={perWeek === null ? "–" : (Math.round(perWeek * 10) / 10).toString()} color={A} />
            <Tile name="best-week" k="Best week" v={best ? w0(best.merged) : "–"} sub={best ? fmt(best.week) : undefined} color={A} />
            <Tile name="repos" k="Repos" v={String(repos.length)} sub={"of " + data.repos.length} color={markColor(0)} />
          </div>
        </Region>
        <Region name="prs-weekly" accent={markColor(0)} icon={BarChart3} title="Merged per week" meta={weeks.length + (weeks.length === 1 ? " week" : " weeks")} className="lg:col-span-7">
          {weeks.length === 0 ? <Quietly name="prs-weeks" title="No weeks in this window">Pick a longer range to see the weeks side by side.</Quietly> : (
            <>
              <div data-testid="prs-weekly-chart">
                <StackedBars rows={rows} categories={["Merged"]} palette={[A]} markers={[]} directLabels={rows.length <= 16} height={200} yTicks={4} />
              </div>
              <div className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))" }}>
                {weeks.slice(-8).map((w) => (
                  <div key={w.week} className="min-w-0 rounded-md px-2.5 py-1.5 flex flex-col gap-1" style={{ background: tint(A, 8), boxShadow: "inset 0 0 0 1px " + tint(A, 20) }}>
                    <span className="font-mono text-[12px] text-pewter">week of {fmt(w.week)}</span>
                    <span className="flex items-baseline gap-1.5"><span className="font-mono text-[17px] font-semibold text-halo">{w0(w.merged)}</span><span className="text-[12px] text-pewter">merged</span></span>
                    <Meter value={w.merged} max={Math.max(1, best?.merged ?? 1)} color={A} height={5} />
                  </div>
                ))}
              </div>
            </>
          )}
        </Region>
      </div>

      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="prs-repos" accent={markColor(0)} icon={FolderGit2} title="Merged by repo" meta={repos.length + " of " + countWord(data.repos.length, "repo")} className="lg:col-span-7">
          {repos.length === 0 ? <Quietly name="prs-repos" title="No pull request merged in this window">Work on these dates landed straight on main, or nothing landed at all.</Quietly> : (
            <>
              <div className="flex flex-wrap items-center gap-5 min-w-0">
                <Donut name="prs-repos" centre={w0(data.total)} sub="merged" label={repos.map((r) => r.repo + " " + r.merged).join(", ")}
                  parts={repos.map((r, i) => ({ key: r.repo, value: r.merged, color: markColor(i), label: r.repo + " " + r.merged }))} />
                <div className="flex flex-col gap-2 min-w-0 flex-1 basis-[200px]">
                  <span className="text-[13.5px] text-ash leading-snug"><span className="font-semibold text-bone">{repos[0]!.repo}</span> merged <span className="font-mono text-bone">{Math.round((repos[0]!.merged / Math.max(1, data.total)) * 100)}%</span> of the pull requests in range.</span>
                  <Pips name="repos-with-pr" total={data.repos.length} lit={repos.length} color={A} label={repos.length + " of " + data.repos.length + " repos merged a pull request"} />
                  <span className="font-mono text-[12px] text-pewter">{repos.length} of {data.repos.length} repos merged one</span>
                </div>
              </div>
              <ul className="flex flex-col gap-2.5 min-w-0" data-testid="prs-repos">{repos.slice(0, REPO_ROWS).map(row)}</ul>
              {repos.length > REPO_ROWS && <More name="prs-repos" label={(repos.length - REPO_ROWS) + " more repos"}><ul className="flex flex-col gap-2.5 min-w-0">{repos.slice(REPO_ROWS).map((r, i) => row(r, i + REPO_ROWS))}</ul></More>}
              {quiet.length > 0 && (
                <More name="prs-quiet" label={countWord(quiet.length, "repo") + " merged none"}>
                  <div className="flex flex-wrap gap-1.5">{quiet.map((r) => <Capsule key={r} color="var(--ash)">{r}</Capsule>)}</div>
                </More>
              )}
            </>
          )}
        </Region>
        <Region name="prs-progress" accent={KIND_COLOR.cap} icon={Scale} title="Process against progress" meta="same weeks as Deeds" className="lg:col-span-5">
          {caps === null ? <Quietly name="prs-progress" title="The deeds counts are not in yet">The merged pull requests still show; the comparison with caps appears when the deeds counts load.</Quietly> : (
            <>
              <div className="grid grid-cols-2 gap-2 min-w-0">
                <Tile name="merged" k="Pull requests merged" v={w0(data.total)} color={A} />
                <Tile name="caps" k="Caps shipped" v={w0(caps)} color={KIND_COLOR.cap} />
              </div>
              <div className="text-[13.5px] text-ash leading-snug">
                {data.total > 0 ? <><span className="font-mono text-bone">{(Math.round((caps / data.total) * 10) / 10).toLocaleString("en-US")}</span> caps for every merged pull request: most progress lands without one.</> : "No pull request merged, while caps still shipped."}
              </div>
              <div className="flex flex-col gap-2 min-w-0" data-process-weeks>
                {weeks.slice(-6).map((w) => {
                  const cap = capWeeks.get(w.week) ?? 0;
                  const m = Math.max(1, ...weeks.slice(-6).map((x) => Math.max(x.merged, capWeeks.get(x.week) ?? 0)));
                  return (
                    <div key={w.week} className="grid items-center gap-x-3 gap-y-1 min-w-0" style={{ gridTemplateColumns: "minmax(0,64px) minmax(0,1fr)" }}>
                      <span className="font-mono text-[12px] text-pewter">{fmt(w.week)}</span>
                      <div className="flex flex-col gap-1 min-w-0">
                        <div className="flex items-center gap-2"><Meter value={w.merged} max={m} color={A} height={6} /><span className="font-mono text-[12px] text-bone w-[36px] text-right">{w0(w.merged)}</span></div>
                        <div className="flex items-center gap-2"><Meter value={cap} max={m} color={KIND_COLOR.cap} height={6} /><span className="font-mono text-[12px] text-bone w-[36px] text-right">{w0(cap)}</span></div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ash">
                <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: A }} />merged</span>
                <span className="inline-flex items-center gap-1.5"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: KIND_COLOR.cap }} />caps</span>
              </div>
            </>
          )}
        </Region>
      </div>
    </div>
  );
}

/**
 * The deeds counts the process comparison may read: only from the same kind of answer as the pull requests, so a sample's
 * caps are never set against the reader's own merges, nor the reader's caps against a sample (Pulse ISA F67, ISC-1326).
 */
export function pairedDeeds(prs: unknown, deeds: DeedsWeeks | null | undefined): DeedsWeeks | null {
  if (!deeds) return null;
  return !!sampleOf(prs) === !!sampleOf(deeds) ? deeds : null;
}

export default function PrsView() {
  const [range, setRange, ready] = useRange();
  const { data, isError: failed } = useApi<Prs>(ready ? "/api/velocity/prs?range=" + encodeURIComponent(range) : null, { placeholderData: keepPreviousData });
  const deeds = useApi<DeedsWeeks>(ready ? "/api/velocity/deeds?range=" + encodeURIComponent(range) : null, { placeholderData: keepPreviousData });
  const label = data?.range ? fmtRange(data.range.from, data.range.to) + " · " + data.range.days + " days" : undefined;

  const header = (
    <PageHeader icon={Gauge} title="Velocity" actions={<PrsHeaderStats data={data ?? null} />}
      subtitle="Pull requests merged across the same repos and weeks as Deeds. Process on its own, so the gap to progress shows." />
  );
  const shell = (body: React.ReactNode) => (
    <PageShell><VelocitySampled.Provider value={!!sampleOf(data)}><div data-view="prs" data-range={range} data-sampled={sampleOf(data) ? "true" : undefined}>{header}<ViewSwitch view="prs" range={range} /><SampleRow sample={sampleOf(data)} />{body}</div></VelocitySampled.Provider></PageShell>
  );

  if (failed && !data) return shell(<div className="mt-8"><FeedFailed feed="The pull request counts" still="The other Velocity views read their own numbers and may still load." /></div>);
  if (!data) return shell(<div className="mt-8 text-pewter text-[14px]">Reading the pull request counts…</div>);
  if (!data.available) return shell(<div className="mt-8"><Quietly name="prs" title="No pull requests counted yet">Nothing has been collected so far; the counts appear after the first collection.</Quietly></div>);
  return shell(<><RangeBar range={range} onChange={setRange} label={label} /><PrsBody data={data} deeds={pairedDeeds(data, deeds.data)} /></>);
}
