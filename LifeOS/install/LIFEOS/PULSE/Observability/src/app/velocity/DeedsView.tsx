"use client";

import { countWord } from "@/lib/count-words";
import { useContext } from "react";
import { keepPreviousData } from "@tanstack/react-query";
import SampleChip from "@/components/SampleChip";
import { useApi } from "@/lib/api";
import { Gauge, Sprout, Wrench, Hammer, BarChart3, FolderGit2, Sparkles, type LucideIcon } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedFailed } from "@/app/today/sections";
import { fmtDateTime } from "@/lib/time";
import { DeedsBars, KIND_COLOR } from "./DeedsCharts";
import { commitsCounted, commitsHref, fmt, fmtRange, RangeBar, SampleRow, useRange, ViewSwitch } from "./shared";
import { own, sampleOf } from "@/lib/samples";
import { Breakable, Capsule, Columns, HeaderPips, More, Pips, Quietly, Region, RingKey, SegmentBar, TimeRings, VIEW_ACCENT, VelocitySampled, markColor, tint, w0 } from "./velocityMarks";

/**
 * Velocity, Deeds view (Pulse ISA F44, ISC-903): what the products gained, measured by what changed in them.
 * Caps, fixes and tends are three separate numbers; nothing here adds them into one score. Each kind keeps one colour
 * on every mark. Holds ZERO data: GET /api/velocity/deeds?range=. DeedsBody takes the payload as props so
 * tests/glow-velocity.test.tsx renders it without a server.
 */

export interface Deeds {
  available: boolean; generated?: string; range?: { from: string; to: string; days: number };
  totals: { cap: number; fix: number; tend: number };
  coverage: { repos: number; commits: number; judged: number; notJudged: number; cached: number };
  weeks: { week: string; cap: number; fix: number; tend: number }[];
  repos: { repo: string; cap: number; fix: number; tend: number }[];
  caps: { name: string; change: string; repo: string; date: string; sha: string }[];
  configured?: boolean; reason?: string;
  errors?: { repo: string; code: string }[];
}

type Kind = "cap" | "fix" | "tend";
const KINDS: { kind: Kind; label: string; one: string; icon: LucideIcon; sub: string }[] = [
  { kind: "cap", label: "Caps", one: "cap", icon: Sprout, sub: "capabilities gained or deepened" },
  { kind: "fix", label: "Fixes", one: "fix", icon: Wrench, sub: "broken things made sound" },
  { kind: "tend", label: "Tends", one: "tend", icon: Hammer, sub: "upkeep nobody sees" },
];
/** A cap's change, as a pill: new grows in green, deepened in blue, a regressed or removed cap (it counts -1) in flare. */
export const CHANGE_COLOR: Record<string, string> = { new: KIND_COLOR.cap, deepened: KIND_COLOR.fix, regressed: "var(--flare)", removed: "var(--flare)" };
const changeColor = (c: string) => CHANGE_COLOR[c] ?? "var(--ash)";
const CHANGE_ORDER = ["new", "deepened", "regressed", "removed"];
const REPO_ROWS = 16, CAP_ROWS = 12;

/** When it was collected, in the viewer's zone, 24-hour: "30 Nov 06:43" (src/lib/time.ts, as every Pulse clock). */
function stamp(iso?: string): string {
  if (!iso) return "never";
  return fmtDateTime(iso, "unknown");
}

/** A repo's own colour for its capsule, stable by its name. */
function repoColor(name: string): string {
  let h = 0;
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return markColor(h);
}

/** Repos with any deed, most caps first, then fixes, then tends, then by name. */
export function rankRepos(repos: Deeds["repos"]): Deeds["repos"] {
  return repos.filter((r) => r.cap || r.fix || r.tend).sort((a, b) => b.cap - a.cap || b.fix - a.fix || b.tend - a.tend || a.repo.localeCompare(b.repo));
}

/** How many caps of each change kind, in the fixed order new, deepened, regressed, removed, then any other. */
export function changeMix(caps: Deeds["caps"]): { change: string; n: number }[] {
  const m = new Map<string, number>();
  for (const c of caps) m.set(c.change, (m.get(c.change) ?? 0) + 1);
  return [...m.entries()].sort((a, b) => (CHANGE_ORDER.indexOf(a[0]) + 1 || 99) - (CHANGE_ORDER.indexOf(b[0]) + 1 || 99) || b[1] - a[1]).map(([change, n]) => ({ change, n }));
}

export function DeedsHeaderStats({ data }: { data: Deeds | null }) {
  if (!data?.available) return null;
  return <HeaderPips pips={[
    { k: "caps", v: w0(data.totals.cap), c: KIND_COLOR.cap },
    { k: "fixes", v: w0(data.totals.fix), c: KIND_COLOR.fix },
    { k: "tends", v: w0(data.totals.tend), c: KIND_COLOR.tend },
    { k: "commits read", v: w0(data.coverage.commits), c: "var(--ash)" },
  ]} />;
}

function RepoRow({ r, max, top }: { r: Deeds["repos"][number]; max: number; top: boolean }) {
  const sum = Math.abs(r.cap) + r.fix + r.tend;
  return (
    <li data-testid="deeds-repo-row" data-repo={r.repo} className="flex flex-col gap-1 min-w-0">
      <div className="flex items-baseline gap-2 min-w-0">
        <span className={"flex-1 min-w-0 text-[14px] leading-snug break-words " + (top ? "font-bold text-halo" : "font-semibold text-bone")}>{r.repo}</span>
        <span className="shrink-0 flex items-baseline gap-2.5 font-mono text-[12.5px] whitespace-nowrap">
          <span style={{ color: r.cap < 0 ? "var(--flare)" : KIND_COLOR.cap }} title="caps">{w0(r.cap)}</span>
          <span style={{ color: KIND_COLOR.fix }} title="fixes">{w0(r.fix)}</span>
          <span style={{ color: KIND_COLOR.tend }} title="tends">{w0(r.tend)}</span>
        </span>
      </div>
      <div className="flex h-[7px] rounded-full overflow-hidden gap-px" style={{ width: Math.max(2, (sum / max) * 100) + "%", background: "var(--lead)" }} aria-hidden>
        {([["cap", Math.abs(r.cap)], ["fix", r.fix], ["tend", r.tend]] as const).filter(([, v]) => v > 0).map(([k, v]) => (
          <span key={k} style={{ width: (v / Math.max(1, sum)) * 100 + "%", background: k === "cap" && r.cap < 0 ? "var(--flare)" : KIND_COLOR[k] }} />
        ))}
      </div>
    </li>
  );
}

function CapRow({ c }: { c: Deeds["caps"][number] }) {
  const rc = repoColor(c.repo);
  return (
    <li data-testid="deeds-cap-row" className="grid items-start gap-x-3 gap-y-1 min-w-0 py-1.5 border-b border-[color:var(--line-1)]" style={{ gridTemplateColumns: "minmax(0,1fr) auto" }}>
      <div className="flex flex-col gap-1 min-w-0">
        <span className="text-[14px] font-semibold text-halo leading-snug break-words"><Breakable s={c.name} /></span>
        <span className="flex flex-wrap items-center gap-1.5">
          <Capsule color={rc} name="repo">{c.repo}</Capsule>
          <span data-field="change"><Capsule color={changeColor(c.change)} name="change">{c.change}</Capsule></span>
        </span>
      </div>
      <span className="font-mono text-[12.5px] text-pewter whitespace-nowrap pt-0.5">{fmt(c.date)}</span>
    </li>
  );
}

/** Everything under the view switch, from the deeds payload. */
export function DeedsBody({ data }: { data: Deeds }) {
  const sampled = useContext(VelocitySampled);
  const repos = rankRepos(data.repos);
  const caps = [...data.caps].sort((a, b) => b.date.localeCompare(a.date));
  // The caps list shows about as many rows as the repo list beside it holds (a cap row is taller), so neither card in the
  // pair stands half empty; the rest are one click away under "All N caps".
  const capRows = Math.min(CAP_ROWS, Math.max(6, repos.length - 2));
  const label = data.range ? fmtRange(data.range.from, data.range.to) + " · " + data.range.days + " days" : undefined;
  const first = data.weeks[0], last = data.weeks[data.weeks.length - 1];
  const repoMax = Math.max(1, ...repos.map((r) => Math.abs(r.cap) + r.fix + r.tend));
  const withCap = repos.filter((r) => r.cap > 0).length;
  const mix = changeMix(caps);
  const judgedShare = data.coverage.commits > 0 ? Math.round((data.coverage.judged / data.coverage.commits) * 100) : null;
  const slotTitles = data.weeks.map((w) => "Week of " + fmt(w.week));
  const ringKinds = KINDS.map((k) => ({ key: k.kind, label: k.label, color: KIND_COLOR[k.kind], values: data.weeks.map((w) => w[k.kind]) }));
  const a = VIEW_ACCENT.deeds;
  return (
    <div className="mt-6 flex flex-col gap-6 min-w-0">
      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="deeds-ring" accent={a} icon={Sparkles} title="Deeds in range" meta={label} className="lg:col-span-5">
          <TimeRings name="deeds" series={ringKinds} slotTitles={slotTitles}
            ariaLabel={w0(data.totals.cap) + " caps, " + w0(data.totals.fix) + " fixes, " + w0(data.totals.tend) + " tends" + (label ? ", " + label : "") + "; one band per week, caps outside, tends inside"}
            value={w0(data.totals.cap)} unit="caps"
            caption={last ? w0(last.cap) + " in the week of " + fmt(last.week) : undefined}
            nowLabel={last ? fmt(last.week) : undefined} startLabel={first && first !== last ? fmt(first.week) : undefined} />
          <RingKey items={KINDS.map((k) => ({ key: k.kind, label: k.label, color: KIND_COLOR[k.kind], value: w0(data.totals[k.kind]) }))} />
          <div className="mt-auto flex flex-col gap-2 pt-3 border-t border-[color:var(--line-1)]" data-testid="deeds-coverage">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="text-[13.5px] font-semibold text-bone">Commits read</span>
              {judgedShare !== null && <span className="font-mono text-[12.5px] text-pewter">{judgedShare}% judged</span>}
            </div>
            <SegmentBar name="coverage" label={w0(data.coverage.judged) + " judged, " + w0(data.coverage.notJudged) + " not judged"}
              parts={[{ key: "judged", value: data.coverage.judged, color: a, label: "judged" }, { key: "not-judged", value: data.coverage.notJudged, color: "var(--warn)", label: "not judged" }]} />
            <div className="text-[12.5px] text-ash leading-snug">
              <span className="font-mono text-bone">{w0(data.coverage.commits)}</span> commits read across <span className="font-mono text-bone">{w0(data.coverage.repos)}</span> repos, <span className="font-mono text-bone">{w0(data.coverage.judged)}</span> judged, <span className="font-mono text-bone" data-testid="deeds-not-judged" data-value={data.coverage.notJudged}>{w0(data.coverage.notJudged)}</span> not judged.
            </div>
            {data.errors && data.errors.length > 0 && (
              <div data-deeds-errors={data.errors.length} className="flex flex-wrap items-center gap-1.5">
                <span className="text-[12.5px] font-semibold" style={{ color: "var(--warn)" }}>{w0(data.errors.length)} {data.errors.length === 1 ? "repo" : "repos"} could not be read:</span>
                {data.errors.map((e) => <Capsule key={e.repo} color="var(--warn)" title={e.code}>{e.repo}</Capsule>)}
              </div>
            )}
          </div>
        </Region>

        <div className="lg:col-span-7 flex flex-col gap-6 min-w-0">
          <div className="grid gap-3 sm:grid-cols-3 min-w-0" data-testid="deeds-tiles">
            {KINDS.map((k) => {
              const c = KIND_COLOR[k.kind], Icon = k.icon;
              const lastV = last ? last[k.kind] : null;
              const reposWith = repos.filter((r) => r[k.kind] > 0).length;
              return (
                <div key={k.kind} data-testid="deeds-tile" data-kind={k.kind} data-value={data.totals[k.kind]}
                  className="relative min-w-0 rounded-lg pl-4 pr-3.5 py-3 flex flex-col gap-2"
                  style={{ background: "linear-gradient(140deg, " + tint(c, 16) + ", " + tint(c, 3) + " 75%)", boxShadow: "inset 0 0 0 1px " + tint(c, 28) }}>
                  <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: c }} />
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center justify-center w-6 h-6 rounded-md shrink-0" style={{ background: tint(c, 20), color: c }}><Icon className="w-3.5 h-3.5" strokeWidth={1.8} /></span>
                    <span className="text-[14px] font-bold text-halo">{k.label}</span>
                    {/* Each tile says Sample in its own header, as every region does, so a phone's stacked tiles each carry it. */}
                    {sampled && <span className="ml-auto"><SampleChip /></span>}
                  </div>
                  <div className="font-light text-[32px] leading-none tabular-nums whitespace-nowrap" style={{ color: c }}>{w0(data.totals[k.kind])}</div>
                  <div className="text-[12.5px] text-ash leading-snug">{k.sub}</div>
                  <Columns name={k.kind} color={c} height={38} values={data.weeks.map((w) => w[k.kind])} last={false}
                    label={k.label + " per week: " + data.weeks.map((w) => fmt(w.week) + " " + w0(w[k.kind])).join(", ")} />
                  <div className="flex flex-wrap justify-between gap-x-2 gap-y-0.5 font-mono text-[12px] text-pewter">
                    {lastV !== null && <span>this week <span className="text-bone">{w0(lastV)}</span></span>}
                    <span>{reposWith} repos</span>
                  </div>
                </div>
              );
            })}
          </div>
          <Region name="per-week" accent={KIND_COLOR.fix} icon={BarChart3} title="Per week" meta={data.weeks.length + (data.weeks.length === 1 ? " week" : " weeks")} className="flex-1"
            action={<span className="inline-flex flex-wrap gap-x-3 gap-y-1">{KINDS.map((k) => <span key={k.kind} className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px] font-semibold text-ash"><span aria-hidden className="w-2.5 h-2.5 rounded-[2px]" style={{ background: KIND_COLOR[k.kind] }} />{k.label}</span>)}</span>}>
            {data.weeks.length === 0 ? <Quietly name="weeks" title="No weeks in this window">Pick a longer range to see the weeks side by side.</Quietly> : <DeedsBars weeks={data.weeks} height={250} />}
            {data.weeks.length > 0 && (
              <div className="grid gap-2 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))" }} data-week-strip>
                {data.weeks.slice(-8).map((w) => (
                  <div key={w.week} className="min-w-0 rounded-md px-2.5 py-1.5" style={{ background: tint("var(--ash)", 6), boxShadow: "inset 0 0 0 1px var(--line-1)" }}>
                    <div className="font-mono text-[12px] text-pewter">week of {fmt(w.week)}</div>
                    <div className="flex items-baseline gap-2.5 font-mono text-[13px] font-semibold">
                      <span style={{ color: w.cap < 0 ? "var(--flare)" : KIND_COLOR.cap }}>{w0(w.cap)}</span>
                      <span style={{ color: KIND_COLOR.fix }}>{w0(w.fix)}</span>
                      <span style={{ color: KIND_COLOR.tend }}>{w0(w.tend)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Region>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Region name="repos" accent={KIND_COLOR.tend} icon={FolderGit2} title="What each repo gained" meta={countWord(repos.length, "repo")} className="lg:col-span-5">
          {repos.length === 0 ? <Quietly name="repos" title="No repo had a deed in this window">Every repo was quiet across these dates.</Quietly> : (
            <>
              <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <span className="text-[13.5px] font-semibold text-bone">Repos that gained a cap</span>
                  <span className="font-mono text-[12.5px]" style={{ color: KIND_COLOR.cap }}>{withCap} of {repos.length}</span>
                </div>
                <Pips name="repos-with-cap" total={repos.length} lit={withCap} color={KIND_COLOR.cap} label={withCap + " of " + repos.length + " repos gained a cap"} />
              </div>
              <ul className="flex flex-col gap-2.5 min-w-0" data-testid="deeds-repos">
                {repos.slice(0, REPO_ROWS).map((r, i) => <RepoRow key={r.repo} r={r} max={repoMax} top={i < 3} />)}
              </ul>
              {repos.length > REPO_ROWS && (
                <More name="repos" label={(repos.length - REPO_ROWS) + " more repos"}>
                  <ul className="flex flex-col gap-2.5 min-w-0">{repos.slice(REPO_ROWS).map((r) => <RepoRow key={r.repo} r={r} max={repoMax} top={false} />)}</ul>
                </More>
              )}
              <div className="mt-auto pt-2 font-mono text-[12px] text-pewter">bar length is all three kinds; the numbers are caps · fixes · tends</div>
            </>
          )}
        </Region>

        <Region name="caps" accent={KIND_COLOR.cap} icon={Sprout} title="Caps by name" meta={w0(caps.length) + " in range"} className="lg:col-span-7">
          {caps.length === 0 ? <Quietly name="caps" title="No cap shipped in this window">Fixes and tends may still have landed; they are counted above.</Quietly> : (
            <>
              <div className="flex flex-col gap-2" data-change-mix>
                <SegmentBar name="change-mix" label={mix.map((m) => m.n + " " + m.change).join(", ")} parts={mix.map((m) => ({ key: m.change, value: m.n, color: changeColor(m.change), label: m.change }))} />
                <div className="flex flex-wrap gap-1.5">{mix.map((m) => <Capsule key={m.change} color={changeColor(m.change)} name={"mix-" + m.change}>{m.change} <span className="font-mono">{w0(m.n)}</span></Capsule>)}</div>
              </div>
              <ul className="flex flex-col min-w-0" data-testid="deeds-caps">
                {caps.slice(0, capRows).map((c) => <CapRow key={c.repo + "-" + c.sha + "-" + c.name} c={c} />)}
              </ul>
              {caps.length > capRows && (
                <More name="caps" label={"All " + w0(caps.length) + " caps"}>
                  <ul className="flex flex-col min-w-0">{caps.slice(capRows).map((c) => <CapRow key={c.repo + "-" + c.sha + "-" + c.name} c={c} />)}</ul>
                </More>
              )}
            </>
          )}
        </Region>
      </div>

      <div className="text-[12.5px] font-semibold text-pewter leading-relaxed max-w-[110ch]">
        A cap is a capability gained or deepened, a fix moves something from broken to sound, a tend is upkeep. A cap that regressed or was removed counts -1. Judged from each commit&apos;s diff by the deeds counter, never from its message.{own(data) ? " Collected " + stamp(data.generated) + ", nightly." : ""}
      </div>
    </div>
  );
}

export default function DeedsView() {
  const [range, setRange, ready] = useRange();
  const { data, isError: failed } = useApi<Deeds>(ready ? "/api/velocity/deeds?range=" + encodeURIComponent(range) : null, { placeholderData: keepPreviousData });
  const label = data?.range ? fmtRange(data.range.from, data.range.to) + " · " + data.range.days + " days" : undefined;

  const header = (
    <PageHeader icon={Gauge} title="Velocity" actions={<DeedsHeaderStats data={data ?? null} />}
      subtitle={data?.available ? "What the products gained across " + countWord(data.coverage.repos, "repo") + ": capabilities shipped, things fixed, upkeep done. Each kind is counted on its own." : "What the products gained, measured by what changed in them."} />
  );
  // A sampled view draws inside the calm-sample scope (data-sampled), and each region says Sample in its header.
  const sampled = !!sampleOf(data);
  // Only while Deeds is a sample: are the reader's own commits counted, so the setup note can point to Commits (#3306)?
  const { data: meta } = useApi<{ available?: boolean }>(sampled ? "/api/velocity/meta" : null);
  const commitsReady = sampled && commitsCounted(meta);
  const shell = (body: React.ReactNode) => (
    <PageShell><VelocitySampled.Provider value={sampled}><div data-view="deeds" data-range={range} data-sampled={sampled ? "true" : undefined}>{header}<ViewSwitch view="deeds" range={range} /><SampleRow sample={sampleOf(data)} commitsHref={commitsReady ? commitsHref(range) : undefined} />{body}</div></VelocitySampled.Provider></PageShell>
  );

  if (failed && !data) return shell(<div className="mt-8"><FeedFailed feed="The deeds counts" still="The other Velocity views read their own numbers and may still load." /></div>);
  if (!data) return shell(<div className="mt-8 text-pewter text-[14px]">Reading the deeds counts…</div>);
  if (!data.available) return shell(<div className="mt-8"><Quietly name="deeds" title="No deeds counted yet">Nothing has been collected so far; the counts appear after the first collection.</Quietly></div>);
  return shell(<><RangeBar range={range} onChange={setRange} label={label} /><DeedsBody data={data} /></>);
}
