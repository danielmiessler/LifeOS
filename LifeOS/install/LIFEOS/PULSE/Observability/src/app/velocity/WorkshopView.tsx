"use client";

import { countWord } from "@/lib/count-words";
import { keepPreviousData } from "@tanstack/react-query";
import { useApi } from "@/lib/api";
import { SERIES } from "@/lib/halo-series";
import { Bot, Clock, Gauge, MessageSquare, OctagonX, Undo2, Layers, HelpCircle, Percent, Hourglass, GitCommitHorizontal, Redo2, Sigma, Users, Compass, Rocket, Sprout, Eye, Cpu, type LucideIcon } from "lucide-react";
import { PageShell, PageHeader } from "@/components/ui/chrome";
import { FeedFailed } from "@/app/today/sections";
import { fmtDateTime } from "@/lib/time";
import { Breakable, Capsule, HeaderPips, Meter, More, Quietly, Region, Ring, RingKey, SegmentBar, Tile, TimeRings, VIEW_ACCENT, VelocitySampled, markColor, tint } from "./velocityMarks";
import { n0 } from "./VelocityCharts";
import { ModelBars, MonthBars, PairChart, ToolMixBars, n1, Quiet, type MixModel, type PairSeries } from "./WorkshopCharts";
import { fmt, fmtRange, MONTHS, RangeBar, SampleRow, useRange, ViewSwitch } from "./shared";
import { own, sampleOf } from "@/lib/samples";

/**
 * Velocity, Workshop view: how much agent work each unit of the principal's attention buys, and where it leaks.
 * Five sections: Steering, Reach, Yield, Attention, Models at work. Holds ZERO data: GET /api/velocity/workshop?range=. A figure the payload does not carry is null or absent and reads "–", never 0.
 */

interface ToolShare { tool: string; n: number; share: number }
interface ModelRow {
  model: string; sessions: number; prompts: number; aborts: number; abortsPer100: number; corrections: number; correctionsPer100: number;
  p90MinutesPerPrompt: number; toolCallsPerPrompt: number; toolMix: ToolShare[];
  midTurn: number; redirects: number; redirectsPer100: number; questions: number; questionsPer100: number;
  toolCalls: number; toolErrors: number; toolErrorsPer100: number; agentHours: number;
}
type SourceKind = "subagent" | "workflow" | "headless" | "codex-exec" | "worker";
interface DelegateRow {
  model: string; sources: { kind: SourceKind; runs: number }[]; runs: number; agentHours: number; p90MinutesPerRun: number | null;
  toolCallsPerRun: number | null; toolErrorsPer100: number | null; failedShare: number | null; toolMix: ToolShare[];
}
interface DailyRow { day: string; prompts: number; agentHours: number; agentHoursDirect: number; agentHoursDelegated: number }
interface Totals {
  prompts: number; sessions: number; aborts: number; corrections: number; agentHours: number;
  midTurn: number; redirects: number; questions: number; toolCalls: number; toolErrors: number; toolErrorsPer100: number | null;
  agentHoursDirect: number; agentHoursDelegated: number; delegatedShare: number | null;
  agentMinutesPerPrompt: number | null; agentMinutesPerPromptDirect: number | null; turnaroundP50Min: number | null; turnaroundP90Min: number | null;
}
export interface Workshop {
  generated?: string; range?: { from: string; to: string };
  totals?: Totals;
  models: ModelRow[]; delegates?: DelegateRow[];
  daily: DailyRow[];
  monthly: { month: string; promptsPerDay: number; agentHoursPerDay: number; commits?: number | null; commitsPer100Prompts?: number | null; agentMinutesPerPrompt?: number | null }[];
  projects: { month: string; startedCumulative: number; active5d: number }[];
  notes?: { droppedModels?: number; correctionsSource?: string; attribution?: string; coverageFrom?: string; workerRunsFrom?: string; turnaroundMaxMinutes?: number };
}

/** Past this many days the daily bars are too thin to read, so the chart shows the monthly average per day instead. */
const MAX_DAILY = 120;
const monthLabel = (m: string) => `${MONTHS[+m.slice(5, 7) - 1]} '${m.slice(2, 4)}`;
const monthTip = (m: string) => `${MONTHS[+m.slice(5, 7) - 1]} ${m.slice(0, 4)}`;
const KIND_LABEL: Record<SourceKind, string> = { subagent: "Subagent", workflow: "Workflow", headless: "Headless", "codex-exec": "Codex exec", worker: "Worker" };

/** A figure that may be missing: a number, or null when the payload leaves it out. */
const num = (n: number | null | undefined): number | null => (typeof n === "number" && Number.isFinite(n) ? n : null);
const nz = (n: number | null | undefined) => num(n) ?? 0;
/** A table cell: the figure, or "–" when the record carries none. */
const cell = (n: number | null | undefined, f: (x: number) => string) => { const v = num(n); return v === null ? "–" : f(v); };
const pct0 = (x: number) => `${Math.round(x * 100)}%`;

/** Every day from `from` to `to` (inclusive), a day with no record counting as zero so the x-axis stays honest. */
function fillDays(daily: DailyRow[], from: string, to: string): DailyRow[] {
  const by = new Map(daily.map((d) => [d.day, d]));
  const out: DailyRow[] = [];
  const end = Date.parse(`${to}T00:00:00Z`);
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= end && out.length <= 20000; t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(by.get(day) ?? { day, prompts: 0, agentHours: 0, agentHoursDirect: 0, agentHoursDelegated: 0 });
  }
  return out;
}

/** The daily rows folded to months: per-day averages over the days of that month that fall inside the range. */
function monthlyPerDay(daily: DailyRow[], rangeFrom: string, to: string) {
  const first = daily.reduce((m, d) => (d.day < m ? d.day : m), to);
  const from = first > rangeFrom ? first : rangeFrom; // a range reaching back before the first record starts at the record
  const months = new Map<string, { prompts: number; direct: number; delegated: number }>();
  for (const d of fillDays(daily, from, to)) {
    const m = d.day.slice(0, 7), a = months.get(m) ?? { prompts: 0, direct: 0, delegated: 0 };
    a.prompts += d.prompts; a.direct += nz(d.agentHoursDirect); a.delegated += nz(d.agentHoursDelegated);
    months.set(m, a);
  }
  const daysIn = (m: string) => fillDays([], m === from.slice(0, 7) ? from : `${m}-01`, m === to.slice(0, 7) ? to : new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).toISOString().slice(0, 10)).length;
  return [...months.entries()].map(([month, a]) => { const k = daysIn(month) || 1; return { month, prompts: a.prompts / k, direct: a.direct / k, delegated: a.delegated / k }; });
}

const fmtDay = (d: string) => `${fmt(d)}, ${d.slice(0, 4)}`;
const Caption = ({ children }: { children: React.ReactNode }) => <p className="text-[12.5px] font-semibold text-pewter leading-relaxed mb-1">{children}</p>;

/** One titled section of the view: an accented region with a heading, one line on what it answers, then its panels. */
function Section({ id, title, blurb, accent, icon, children, className }: { id: string; title: string; blurb: string; accent: string; icon: LucideIcon; children: React.ReactNode; className?: string }) {
  return (
    <Region name={"workshop-" + id} testid="workshop-section" accent={accent} icon={icon} title={title} className={className}>
      <div data-section={id} className="-mt-2 text-[13px] font-semibold text-pewter leading-snug">{blurb}</div>
      {children}
    </Region>
  );
}

/** One chart inside a section: its title in the section's ink, a caption, then the chart. */
function Sub({ title, icon: Icon, accent, caption, children, className }: { title: string; icon: LucideIcon; accent: string; caption?: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={"min-w-0 rounded-lg p-3.5 flex flex-col gap-1 " + (className ?? "")} style={{ background: tint(accent, 5), boxShadow: "inset 0 0 0 1px " + tint(accent, 16) }}>
      <div className="flex items-center gap-2 min-w-0">
        <Icon className="w-4 h-4 shrink-0" strokeWidth={1.8} style={{ color: accent }} />
        <h3 className="text-[15px] font-bold text-halo leading-snug">{title}</h3>
      </div>
      {caption && <Caption>{caption}</Caption>}
      {children}
    </div>
  );
}

/** Section accents: steering in the warn family's softer sibling series, reach blue, yield green, attention violet, models teal. */
const SEC = { steering: markColor(2), reach: markColor(0), yield: markColor(1), attention: markColor(3), models: markColor(4) };

/** Where corrections come from, in plain words: a shouted file stem ("FAILURES captures") reads as ordinary words. */
export function plainSource(s: string | undefined): string {
  if (!s) return "captured failures";
  return s.replace(/[A-Z]{4,}/g, (w) => w.toLowerCase()).replace(/[`*]/g, "").trim() || "captured failures";
}

/** One model that worked from a brief: where it ran, how much and how often it failed. */
function DelegateCard({ d, i, max }: { d: DelegateRow; i: number; max: number }) {
  const c = markColor(i);
  return (
    <div data-testid="delegate-row" data-model={d.model} className="relative min-w-0 rounded-lg pl-4 pr-3 py-3 flex flex-col gap-2"
      style={{ background: "linear-gradient(140deg, " + tint(c, 13) + ", " + tint(c, 3) + " 75%)", boxShadow: "inset 0 0 0 1px " + tint(c, 26) }}>
      <span aria-hidden className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-lg" style={{ background: c }} />
      <div className="flex items-baseline justify-between gap-2 min-w-0">
        <span className="text-[15px] font-bold text-halo break-words"><Breakable s={d.model} /></span>
        <span className="font-mono text-[13px] whitespace-nowrap" style={{ color: c }}>{n0(d.runs)} runs</span>
      </div>
      <Meter value={d.runs} max={max} color={c} height={6} />
      <div className="flex flex-wrap gap-1.5">{(d.sources ?? []).length === 0 ? <span className="text-[12.5px] text-pewter">–</span> : (d.sources ?? []).map((s) => <Capsule key={s.kind} color={c}>{(KIND_LABEL[s.kind] ?? s.kind) + " " + n0(s.runs)}</Capsule>)}</div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 font-mono text-[12.5px]">
        <span className="text-pewter">agent-hours <span className="text-bone">{n1(nz(d.agentHours))}</span></span>
        <span className="text-pewter">p90 min/run <span className="text-bone">{cell(d.p90MinutesPerRun, n1)}</span></span>
        <span className="text-pewter">tools/run <span className="text-bone">{cell(d.toolCallsPerRun, n1)}</span></span>
        <span className="text-pewter">errors/100 <span className="text-bone">{cell(d.toolErrorsPer100, n1)}</span></span>
        <span className="text-pewter col-span-2">failed share <span style={{ color: nz(d.failedShare) > 0.1 ? "var(--warn)" : "var(--bone)" }}>{cell(d.failedShare, pct0)}</span></span>
      </div>
    </div>
  );
}

const DELEG_SHOWN = 8;

export function WorkshopHeaderStats({ data }: { data: Workshop | null }) {
  const t = data?.totals;
  if (!t) return null;
  return <HeaderPips pips={[
    { k: "prompts", v: n0(t.prompts), c: SEC.reach },
    { k: "agent-hours", v: n1(t.agentHours), c: SEC.yield },
    { k: "corrections", v: n0(t.corrections), c: SEC.steering },
    { k: "delegated", v: cell(t.delegatedShare, pct0), c: SEC.attention },
  ]} />;
}

/** Everything under the range bar, from the workshop payload. */
export function WorkshopBody({ data }: { data: Workshop }) {
  const models = data.models ?? [], daily = data.daily ?? [], monthly = data.monthly ?? [], projects = data.projects ?? [], delegates = data.delegates ?? [];
  const label = data.range ? fmtRange(data.range.from, data.range.to) : undefined;
  const per = (pick: (m: ModelRow) => number | null | undefined, sub: (m: ModelRow) => string) => models.map((m) => ({ model: m.model, value: nz(pick(m)), sub: sub(m) }));
  const promptsSub = (m: ModelRow) => countWord(m.prompts, "prompt");

  // The hours chart: one column per day while the range is short enough to read, else the monthly average per day.
  const useDays = !!data.range && daily.length > 0 && fillDays(daily, data.range.from, data.range.to).length <= MAX_DAILY;
  const days = useDays && data.range ? fillDays(daily, data.range.from, data.range.to) : [];
  const months = !useDays && data.range && daily.length > 0 ? monthlyPerDay(daily, data.range.from, data.range.to) : [];
  const hoursPair = useDays
    ? { labels: days.map((d) => fmt(d.day)), tips: days.map((d) => fmt(d.day)), prompts: days.map((d) => d.prompts), direct: days.map((d) => nz(d.agentHoursDirect)), delegated: days.map((d) => nz(d.agentHoursDelegated)), pName: "Your prompts per day", hName: "Agent-hours per day" }
    : { labels: months.map((m) => monthLabel(m.month)), tips: months.map((m) => monthTip(m.month)), prompts: months.map((m) => m.prompts), direct: months.map((m) => m.direct), delegated: months.map((m) => m.delegated), pName: "Your prompts per day (monthly average)", hName: "Agent-hours per day (monthly average)" };
  const top: PairSeries = { name: hoursPair.pName, values: hoursPair.prompts, kind: "line", color: SERIES[0], format: n0 };
  const bottom: PairSeries = {
    name: hoursPair.hName, values: hoursPair.direct.map((v, i) => v + hoursPair.delegated[i]), kind: "bars", color: SERIES[1], format: n1,
    parts: [{ name: "Direct", values: hoursPair.direct, color: SERIES[1] }, { name: "Delegated", values: hoursPair.delegated, color: SERIES[2] }],
  };

  const pTop: PairSeries = { name: "Projects started (cumulative)", values: projects.map((p) => p.startedCumulative), kind: "line", color: SERIES[0], format: n0 };
  const pBottom: PairSeries = { name: "Projects active 5+ days a month", values: projects.map((p) => p.active5d), kind: "bars", color: SERIES[1], format: n0 };

  const withCommits = monthly.filter((m) => num(m.commitsPer100Prompts) !== null);

  // Tool errors per 100 tool calls: the models I prompt, then the models that worked from a brief.
  const errDirect = models.filter((m) => nz(m.toolCalls) > 0 && num(m.toolErrorsPer100) !== null).map((m) => ({ model: m.model, value: nz(m.toolErrorsPer100), sub: `${n0(m.toolCalls)} tool calls` }));
  const errDelegated = delegates.filter((d) => num(d.toolErrorsPer100) !== null).map((d) => ({ model: d.model, value: nz(d.toolErrorsPer100), sub: countWord(d.runs, "run") }));
  const mixRows: MixModel[] = [
    ...models.map((m) => ({ model: m.model, band: "Models you prompt", toolMix: m.toolMix ?? [] })),
    ...delegates.map((d) => ({ model: d.model, band: "Models working from a brief", toolMix: d.toolMix ?? [] })),
  ];

  const maxGap = num(data.notes?.turnaroundMaxMinutes);
  const gapHours = maxGap === null ? "the cutoff" : maxGap % 60 === 0 ? `${maxGap / 60} ${maxGap === 60 ? "hour" : "hours"}` : `${n0(maxGap)} minutes`;
  const coverageFrom = data.notes?.coverageFrom?.slice(0, 10);
  const workerFrom = data.notes?.workerRunsFrom?.slice(0, 10);
  const t = data.totals;
  const notes = data.notes;
  const ringDays = data.range && daily.length > 0 ? fillDays(daily, data.range.from, data.range.to) : [];
  const ringSlots = ringDays.length > 0 && ringDays.length <= MAX_DAILY ? ringDays : [];
  const A = VIEW_ACCENT.workshop;
  const delegMax = Math.max(1, ...delegates.map((d) => d.runs));
  return (
    <div className="mt-6 flex flex-col gap-6 min-w-0">
      {coverageFrom && data.range && data.range.from < coverageFrom && (
        <div className="text-[12.5px] font-semibold text-pewter" data-testid="agents-coverage">Transcript history starts {fmtDay(coverageFrom)}.</div>
      )}
      {t && (
        <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
          <Region name="workshop-ring" accent={A} icon={Clock} title="Agent work in range" meta={label} className="lg:col-span-5">
            {ringSlots.length > 0 ? (
              <TimeRings name="workshop" slotTitles={ringSlots.map((d) => fmt(d.day))}
                series={[{ key: "direct", label: "Direct agent-hours", color: SEC.reach, values: ringSlots.map((d) => nz(d.agentHoursDirect)) }, { key: "delegated", label: "Delegated agent-hours", color: SEC.attention, values: ringSlots.map((d) => nz(d.agentHoursDelegated)) }]}
                ariaLabel={n1(t.agentHours) + " agent-hours over " + ringSlots.length + " days; direct outside, delegated inside"}
                value={n1(t.agentHours)} unit="hours" caption={countWord(t.prompts, "prompt") + " typed"} sub={cell(t.agentMinutesPerPrompt, n1) + " agent-minutes a prompt"}
                nowLabel={fmt(ringSlots[ringSlots.length - 1]!.day)} startLabel={fmt(ringSlots[0]!.day)} />
            ) : (
              <div className="flex flex-col items-center gap-1 py-8"><div className="font-light text-[48px] leading-none text-halo">{n1(t.agentHours)}</div><div className="text-[14px] font-semibold text-ash">agent-hours in range</div></div>
            )}
            <RingKey items={[{ key: "direct", label: "Direct", color: SEC.reach, value: n1(nz(t.agentHoursDirect)) + " h" }, { key: "delegated", label: "Delegated", color: SEC.attention, value: n1(nz(t.agentHoursDelegated)) + " h" }]} />
            <div className="mt-auto flex items-center gap-4 pt-3 border-t border-[color:var(--line-1)] min-w-0">
              {num(t.delegatedShare) !== null && <Ring value={nz(t.delegatedShare) * 100} color={SEC.attention} size={68} label={"Delegated share " + pct0(nz(t.delegatedShare))} display={pct0(nz(t.delegatedShare))} />}
              <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                <span className="text-[13.5px] font-semibold text-bone">Delegated share</span>
                <SegmentBar name="direct-delegated" label={n1(nz(t.agentHoursDirect)) + " direct, " + n1(nz(t.agentHoursDelegated)) + " delegated agent-hours"}
                  parts={[{ key: "direct", value: nz(t.agentHoursDirect), color: SEC.reach }, { key: "delegated", value: nz(t.agentHoursDelegated), color: SEC.attention }]} />
                <span className="text-[12.5px] text-ash">{n1(nz(t.agentHoursDelegated))} of {n1(t.agentHours)} agent-hours ran from a brief</span>
              </div>
            </div>
          </Region>
          <div className="lg:col-span-7 flex flex-col gap-6 min-w-0">
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 min-w-0" data-testid="workshop-tiles">
              <div data-testid="workshop-tile" data-kind="prompts" data-value={t.prompts}><Tile big k="Prompts" icon={MessageSquare} v={n0(t.prompts)} sub={"typed in range · " + countWord(t.sessions, "session")} color={SEC.reach} /></div>
              <div data-testid="workshop-tile" data-kind="agentHours" data-value={t.agentHours}><Tile big k="Agent-hours" icon={Clock} v={n1(t.agentHours)} sub="parallel agents counted apart" color={SEC.yield} /></div>
              <div data-testid="workshop-tile" data-kind="agentMinutesPerPrompt" data-value={num(t.agentMinutesPerPrompt) ?? ""}><Tile big k="Minutes per prompt" icon={Hourglass} v={cell(t.agentMinutesPerPrompt, n1)} sub="agent work, whole fleet" color={SEC.yield} /></div>
              <div data-testid="workshop-tile" data-kind="corrections" data-value={t.corrections}><Tile big k="Corrections" icon={Undo2} v={n0(t.corrections)} sub="captured failures" color={SEC.steering} /></div>
              <div data-testid="workshop-tile" data-kind="redirects" data-value={nz(t.redirects)}><Tile big k="Redirects" icon={Redo2} v={n0(nz(t.redirects))} sub={"typed mid-turn " + n0(nz(t.midTurn)) + " · ESC " + n0(t.aborts)} color={SEC.steering} /></div>
              <div data-testid="workshop-tile" data-kind="questions" data-value={nz(t.questions)}><Tile big k="Questions" icon={HelpCircle} v={n0(nz(t.questions))} sub="agent stopped to ask" color={SEC.attention} /></div>
            </div>
            <Sub title="Agent-hours per day" icon={Clock} accent={SEC.yield} className="flex-1"
              caption="Hours agents worked each day, split between the models you prompt and the models that worked from a brief, under the prompts you typed on the same days.">
              {hoursPair.labels.length === 0 ? <Quiet /> : <PairChart testid="hours-chart" labels={hoursPair.labels} tips={hoursPair.tips} top={top} bottom={bottom} />}
            </Sub>
          </div>
        </div>
      )}

      <Section id="steering" title="Steering" accent={SEC.steering} icon={Compass} blurb="How often you correct or redirect an agent, and how often it stops to ask you.">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 min-w-0">
          <Sub title="Corrections per 100 prompts" icon={Bot} accent={SEC.steering} caption="Prompts that had to be corrected, per 100 prompts, by the model that made most of the calls.">
            <ModelBars testid="corrections-chart" rows={per((m) => m.correctionsPer100, promptsSub)} />
          </Sub>
          <Sub title="Redirects per 100 prompts" icon={OctagonX} accent={SEC.steering} caption="Prompts typed while the agent was still working, plus ESC stops, per 100 prompts, by model.">
            <ModelBars testid="redirects-chart" subBelow rows={per((m) => m.redirectsPer100, (m) => "typed mid-turn " + n0(nz(m.midTurn)) + " · ESC " + n0(m.aborts))} />
          </Sub>
          <Sub title="Questions per 100 prompts" icon={HelpCircle} accent={SEC.steering} caption="Times the agent stopped to ask you a question, per 100 prompts, by model.">
            <ModelBars testid="questions-chart" rows={per((m) => m.questionsPer100, (m) => n0(nz(m.questions)) + " questions")} />
          </Sub>
        </div>
      </Section>

      <div className="grid gap-6 lg:grid-cols-12 items-stretch min-w-0">
        <Section id="reach" className="lg:col-span-6" title="Reach" accent={SEC.reach} icon={Rocket} blurb="How far an agent goes on one prompt.">
          <div className="grid grid-cols-1 gap-4 min-w-0">
            <Sub title="Minutes of agent work per prompt" icon={Clock} accent={SEC.reach} caption="Minutes from a prompt to the agent's last action before the next prompt, 90th percentile (9 in 10 finish sooner), by model.">
              <ModelBars testid="p90-chart" rows={per((m) => m.p90MinutesPerPrompt, promptsSub)} />
            </Sub>
            <Sub title="Tool calls per prompt" icon={Layers} accent={SEC.reach} caption="Tool calls the agent made for each prompt, on average, by model.">
              <ModelBars testid="toolcalls-chart" rows={per((m) => m.toolCallsPerPrompt, promptsSub)} />
            </Sub>
          </div>
        </Section>
        <Section id="yield" className="lg:col-span-6" title="Yield" accent={SEC.yield} icon={Sprout} blurb="What one prompt buys, and how much of it is delegated.">
          {t && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 min-w-0" data-testid="workshop-headline">
              <div data-testid="workshop-tile" data-kind="fleetMinutes" data-value={num(t.agentMinutesPerPrompt) ?? ""}><Tile k="Agent-minutes per prompt" icon={Hourglass} v={cell(t.agentMinutesPerPrompt, n1)} sub="whole fleet, direct and delegated" color={SEC.yield} /></div>
              <div data-testid="workshop-tile" data-kind="directMinutes" data-value={num(t.agentMinutesPerPromptDirect) ?? ""}><Tile k="Direct agent-minutes per prompt" icon={Sigma} v={cell(t.agentMinutesPerPromptDirect, n1)} sub="models you type to" color={SEC.reach} /></div>
              <div data-testid="workshop-tile" data-kind="delegatedShare" data-value={num(t.delegatedShare) ?? ""}><Tile k="Delegated share" icon={Percent} v={cell(t.delegatedShare, pct0)} sub={n1(nz(t.agentHoursDelegated)) + " of " + n1(t.agentHours) + " agent-hours"} color={SEC.attention} /></div>
            </div>
          )}
          <Sub title="Commits per 100 prompts" icon={GitCommitHorizontal} accent={SEC.yield} caption="Commits landed for every 100 prompts typed, by month." className="flex-1">
            {withCommits.length === 0 ? <Quiet /> : <MonthBars testid="commits-chart" labels={withCommits.map((m) => monthLabel(m.month))} tips={withCommits.map((m) => monthTip(m.month))} values={withCommits.map((m) => num(m.commitsPer100Prompts))} color={SEC.yield} />}
          </Sub>
        </Section>
      </div>

      <Section id="attention" title="Attention" accent={SEC.attention} icon={Eye} blurb="How long finished work waits for you, and how many projects you start against how many you keep.">
        <div className="grid gap-4 lg:grid-cols-12 min-w-0">
          {t && (
            <div className="lg:col-span-4 flex flex-col gap-3 min-w-0" data-testid="attention-tiles">
              <div className="grid grid-cols-2 gap-3">
                <div data-testid="workshop-tile" data-kind="turnaroundP50" data-value={num(t.turnaroundP50Min) ?? ""}><Tile k="Turnaround, median" icon={Hourglass} v={cell(t.turnaroundP50Min, n1)} unit="min" sub="half of the waits are shorter" color={SEC.attention} /></div>
                <div data-testid="workshop-tile" data-kind="turnaroundP90" data-value={num(t.turnaroundP90Min) ?? ""}><Tile k="Turnaround, p90" icon={Hourglass} v={cell(t.turnaroundP90Min, n1)} unit="min" sub="9 in 10 waits are shorter" color={SEC.attention} /></div>
              </div>
              {num(t.turnaroundP50Min) !== null && num(t.turnaroundP90Min) !== null && (
                <div className="flex flex-col gap-1.5" data-turnaround-meter>
                  <div className="flex items-center gap-2"><span className="w-[56px] font-mono text-[12px] text-pewter">median</span><Meter value={nz(t.turnaroundP50Min)} max={Math.max(1, nz(t.turnaroundP90Min))} color={SEC.attention} height={8} /></div>
                  <div className="flex items-center gap-2"><span className="w-[56px] font-mono text-[12px] text-pewter">p90</span><Meter value={nz(t.turnaroundP90Min)} max={Math.max(1, nz(t.turnaroundP90Min))} color={tint(SEC.attention, 60)} height={8} /></div>
                </div>
              )}
              <Caption>How long finished agent work waits for your next prompt: median and p90, gaps over {gapHours} left out.</Caption>
            </div>
          )}
          <Sub title="Projects started against kept" icon={Layers} accent={SEC.attention} className={t ? "lg:col-span-8" : "lg:col-span-12"} caption="Projects whose first commit landed by each month, over the projects with commits on five or more different days that month.">
            {projects.length === 0 ? <Quiet /> : <PairChart testid="projects-chart" labels={projects.map((p) => monthLabel(p.month))} tips={projects.map((p) => monthTip(p.month))} top={pTop} bottom={pBottom} />}
          </Sub>
        </div>
      </Section>

      <Section id="models" title="Models at work" accent={SEC.models} icon={Cpu} blurb="Who does the work, what they reach for, and how often a tool call fails.">
        <Sub title="Models working from a brief" icon={Users} accent={SEC.models}
          caption={<>Models that ran from a brief instead of your prompts: where each runs, how much it does and how often it fails; – means that run record carries no figure.{workerFrom && data.range && data.range.from < workerFrom ? " Worker runs are recorded from " + fmtDay(workerFrom) + "." : ""}</>}>
          {delegates.length === 0 ? <Quiet>No delegated runs in this range.</Quiet> : (
            <div className="flex flex-col gap-3 min-w-0" data-testid="delegates-table">
            <div className="grid gap-3 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))" }}>
              {delegates.slice(0, DELEG_SHOWN).map((d, i) => <DelegateCard key={d.model + "-" + i} d={d} i={i} max={delegMax} />)}
            </div>
            {delegates.length > DELEG_SHOWN && (
              <More name="delegates" label={(delegates.length - DELEG_SHOWN) + " more models"}>
                <div className="grid gap-3 min-w-0" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(280px, 1fr))" }}>
                  {delegates.slice(DELEG_SHOWN).map((d, i) => <DelegateCard key={d.model + "-" + (i + DELEG_SHOWN)} d={d} i={i + DELEG_SHOWN} max={delegMax} />)}
                </div>
              </More>
            )}
            </div>
          )}
        </Sub>
        <div className="grid gap-4 lg:grid-cols-2 min-w-0">
          <Sub title="Tool use by model" icon={Layers} accent={SEC.models} caption="Each model's tool calls as a share of its own total, for the models you prompt and the models that work from a brief; bash is split by the command it ran.">
            <ToolMixBars models={mixRows} />
          </Sub>
          <Sub title="Tool errors per 100 tool calls" icon={OctagonX} accent={SEC.models} caption="Tool calls that failed, per 100 tool calls, by model; a delegate appears when its run record counts failures.">
            {errDirect.length === 0 && errDelegated.length === 0 ? <Quiet /> : (
              <>
                <div className="mt-1 text-[12.5px] font-semibold text-pewter">Models you prompt</div>
                <ModelBars testid="tool-errors-chart" rows={errDirect} />
                <div className="mt-5 text-[12.5px] font-semibold text-pewter">Models working from a brief</div>
                <ModelBars testid="tool-errors-delegates-chart" rows={errDelegated} />
              </>
            )}
          </Sub>
        </div>
      </Section>

      <div className="text-[12.5px] font-semibold text-pewter leading-relaxed max-w-[110ch]" data-testid="agents-notes">
        Each session counts toward the model that made most of its calls. Corrections come from {plainSource(notes?.correctionsSource)}.
        {notes?.droppedModels ? " " + n0(notes.droppedModels) + " " + (notes.droppedModels === 1 ? "model" : "models") + " with fewer than 20 prompts in range left out." : ""}
        {data.generated && own(data) ? " Collected " + fmtDateTime(data.generated) + ", hourly." : ""}
      </div>
    </div>
  );
}

export default function WorkshopView() {
  const [range, setRange, ready] = useRange();
  const { data, isError: failed } = useApi<Workshop>(ready ? "/api/velocity/workshop?range=" + encodeURIComponent(range) : null, { placeholderData: keepPreviousData });

  const header = (
    <PageHeader icon={Gauge} title="Velocity" actions={<WorkshopHeaderStats data={data ?? null} />}
      subtitle="How much agent work each prompt buys, and where your attention goes." />
  );
  const shell = (body: React.ReactNode) => (
    <PageShell><VelocitySampled.Provider value={!!sampleOf(data)}><div data-view="workshop" data-range={range} data-sampled={sampleOf(data) ? "true" : undefined}>{header}<ViewSwitch view="workshop" range={range} /><SampleRow sample={sampleOf(data)} />{body}</div></VelocitySampled.Provider></PageShell>
  );

  if (failed && !data) return shell(<div className="mt-8"><FeedFailed feed="The workshop numbers" still="The other Velocity views read their own numbers and may still load." /></div>);
  if (!data) return shell(<div className="mt-8 text-pewter text-[14px]">Reading the workshop numbers…</div>);
  const label = data.range ? fmtRange(data.range.from, data.range.to) : undefined;
  const empty = !(data.models ?? []).length && !(data.daily ?? []).length && !(data.monthly ?? []).length && !(data.projects ?? []).length && !(data.delegates ?? []).length;
  return shell(
    <>
      <RangeBar range={range} onChange={setRange} label={label} />
      {empty ? <div className="mt-8"><Quietly name="workshop" title="No agent work recorded in this range">Nothing was collected for these dates; pick a wider range to see earlier work.</Quietly></div> : <WorkshopBody data={data} />}
    </>
  );
}
