"use client";

/**
 * /memory/health — whether the memory of the principal, the assistant and the people around them is alive
 * (Pulse ISA F59, ISC-1158).
 *
 * Reading order is the design: one sentence for the whole, the three questions (how often it is updated, whether it
 * is healthy, whether it is learning), the five memories each with thirty days of change, the five steps between
 * something said and an answer that changes because of it, then every check with what it measures.
 * Draws what /api/memory/vitals sends (LIFEOS/TOOLS/MemoryVitals.ts) and holds no data. That read carries counts,
 * dates and states only, so nothing a memory says and no one it is about can be drawn here. Colour carries state;
 * a step with no record behind it says so and is never drawn as healthy. Read-only.
 */

import { Fragment, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { BookOpen, Bot, CalendarClock, ChevronRight, ClipboardCheck, Fingerprint, HeartPulse, Layers, MessageSquare, Route, Users } from "lucide-react";
import { fmtClock } from "@/lib/time";
import { Capsule, HaloDial, Region, SegmentBar, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { agoWords } from "../MemoryMarks";

export type State = "ok" | "watch" | "bad" | "unknown";
export interface Check { key: string; name: string; state: State; readout: string; detail: string }
export interface Answer { key: string; question: string; state: State; line: string; checks: Check[] }
export interface MemoryRow { key: string; title: string; holds: string; state: State; last: string | null; week: number; month: number; days: number[]; unit: string; note: string }
export interface Stage { key: string; title: string; asks: string; state: State; measured: boolean; readout: string; detail: string; share: number | null; facts: Array<{ k: string; v: string }> }
export interface Vitals {
  available: boolean; reason?: string; generated_at: string; state: State; line: string; counts: Record<State, number>;
  answers: Answer[]; memories: MemoryRow[]; loop: Stage[];
}

const LABEL: Record<State, string> = { ok: "Healthy", watch: "Watch", bad: "Wrong", unknown: "No reading" };
const ORDER: Record<State, number> = { bad: 0, watch: 1, unknown: 2, ok: 3 };
/** A state's colour: healthy in the series green, the rest in the role tokens. */
const STATE_COLOR: Record<State, string> = { ok: SERIES[2], watch: "var(--warn)", bad: "var(--flare)", unknown: "var(--pewter)" };
const STATES: State[] = ["bad", "watch", "unknown", "ok"];
const ANSWER_ICON: Record<string, LucideIcon> = { cadence: CalendarClock, health: HeartPulse, learning: Route };
const MEMORY_ICON: Record<string, LucideIcon> = { principal: Fingerprint, assistant: Bot, identity: BookOpen, people: Users, conversations: MessageSquare };
const MEMORY_COLOR: Record<string, string> = { principal: SERIES[3], assistant: SERIES[4], identity: SERIES[5], people: SERIES[6], conversations: SERIES[7] };

/** A state bead: filled where the state is known, a hollow ring where there is no reading. */
function Bead({ state, size = 7 }: { state: State; size?: number }) {
  const c = STATE_COLOR[state];
  return <span aria-hidden className="block rounded-full shrink-0" style={state === "unknown" ? { width: size, height: size, border: "1.5px solid " + c } : { width: size, height: size, background: c, boxShadow: state === "ok" ? undefined : "0 0 6px " + tint(c, 55) }} />;
}

/** Every check on the dial by state, the three answers on the inner ring, the sentence and the three answers beside it. */
function Glance({ data, mark }: { data: Vitals; mark?: ReactNode }) {
  const parts: Part[] = STATES.filter((s) => data.counts[s]).map((s) => ({ key: s, label: LABEL[s], value: data.counts[s], color: STATE_COLOR[s] }));
  const inner: Part[] = STATES.map((s) => ({ key: s, label: LABEL[s] + " answers", value: data.answers.filter((a) => a.state === s).length, color: STATE_COLOR[s] })).filter((p) => p.value > 0);
  const total = STATES.reduce((n, s) => n + data.counts[s], 0);
  return (
    <Region name="memory-health-glance" accent={STATE_COLOR[data.state]} title="Right now" icon={<HeartPulse className="w-4 h-4" />} meta={total + " checks behind " + data.answers.length + " questions"}
      actions={<>{mark}<Capsule color={STATE_COLOR[data.state]}>{LABEL[data.state]}</Capsule></>}>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,0.8fr)_minmax(0,1.5fr)] gap-6 items-center min-w-0">
        {/* a phone draws the ring without its sector labels, so it fills the column instead of shrinking under them */}
        {(["wide", "narrow"] as const).map((w) => (
          <div key={w} className={w === "wide" ? "hidden sm:block min-w-0" : "sm:hidden min-w-0 px-6"}>
            <HaloDial name={w === "wide" ? "memory-health-checks" : "memory-health-checks-narrow"} sectorLabels={w === "wide"} parts={parts} inner={inner} centre={total} sub="checks" note={data.counts.bad + " wrong · " + data.counts.watch + " to watch"}
              label={"Checks by state: " + parts.map((p) => p.value + " " + p.label.toLowerCase()).join(", ") + "; answers: " + inner.map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
          </div>
        ))}
        <div className="flex flex-col gap-4 min-w-0">
          <p className="flex items-start gap-3.5 font-sans font-light text-[21px] sm:text-[26px] leading-[1.2] text-halo min-w-0 break-words">
            <span className="mt-[0.4em]"><Bead state={data.state} size={11} /></span>
            <span data-testid="memory-health-line" className="min-w-0">{data.line}</span>
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0" data-answers>
            {data.answers.map((a) => {
              const c = STATE_COLOR[a.state];
              const Icon = ANSWER_ICON[a.key] ?? ClipboardCheck;
              return (
                <div key={a.key} data-answer={a.key} data-state={a.state} className="min-w-0 rounded-md px-3 py-2.5 flex flex-col gap-1" style={{ background: tint(c, 10), boxShadow: "inset 0 0 0 1px " + tint(c, 24) }}>
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-pewter leading-tight min-w-0"><Icon className="w-3.5 h-3.5 shrink-0" /><span className="min-w-0 break-words">{a.question}</span></div>
                  <div className="font-sans font-light text-[26px] leading-tight" style={{ color: c }}>{LABEL[a.state]}</div>
                  <div className="text-[13px] font-medium text-ash leading-snug break-words">{a.line}</div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Region>
  );
}

/** Thirty days of one memory's changes, oldest on the left: a bar per day, as tall as that day's share of the busiest. */
function Strip({ row, color }: { row: MemoryRow; color: string }) {
  const max = Math.max(1, ...row.days);
  const label = row.title + ": " + fmt(row.month) + " " + row.unit + " in the last " + row.days.length + " days, " + fmt(row.week) + " in the last 7";
  return (
    <div data-strip={row.key} role="img" aria-label={label} title={label} className="flex items-end gap-[2px] h-10 w-full min-w-0">
      {row.days.map((v, i) => (
        <span key={i} data-day={v} className="flex-1 min-w-0 rounded-[1px]" style={v ? { height: Math.max(12, (v / max) * 100) + "%", background: color } : { height: 2, background: "var(--lead)" }} />
      ))}
    </div>
  );
}

function Memories({ rows, now, mark }: { rows: MemoryRow[]; now: number; mark?: ReactNode }) {
  return (
    <Region name="memory-health-memories" accent={SERIES[4]} title="The five memories" icon={<Layers className="w-4 h-4" />} meta="How often each one changes" actions={mark}>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 min-w-0">
        {rows.map((m) => {
          const c = MEMORY_COLOR[m.key] ?? SERIES[0];
          const Icon = MEMORY_ICON[m.key] ?? Layers;
          return (
            <div key={m.key} data-memory={m.key} data-state={m.state} className="min-w-0 rounded-md px-3.5 py-3 flex flex-col gap-2" style={{ background: tint(c, 8), boxShadow: "inset 0 0 0 1px " + tint(c, 22) }}>
              <div className="flex items-start gap-2.5 min-w-0">
                <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(c, 18), color: c }}><Icon className="w-4 h-4" /></span>
                <div className="min-w-0">
                  <div className="text-[14.5px] font-bold text-halo leading-snug break-words">{m.title}</div>
                  <div className="text-[12.5px] font-medium text-pewter leading-snug break-words">{m.holds}</div>
                </div>
              </div>
              <div className="flex items-baseline flex-wrap gap-x-2 gap-y-1 min-w-0">
                <span className="font-sans font-light text-[26px] leading-none" style={{ color: m.state === "ok" ? "var(--halo)" : STATE_COLOR[m.state] }}>{m.last ? agoWords(now - Date.parse(m.last)) : "No record"}</span>
                {m.state !== "ok" && <Capsule color={STATE_COLOR[m.state]}>{LABEL[m.state]}</Capsule>}
              </div>
              <Strip row={m} color={c} />
              <div className="flex justify-between gap-2 font-mono text-[12px] text-pewter"><span>{m.days.length} days ago</span><span>Today</span></div>
              <div className="text-[13px] font-semibold text-ash leading-snug break-words">{fmt(m.week)} {m.unit} this week · {fmt(m.month)} in {m.days.length} days</div>
              <div className="text-[12.5px] font-medium text-pewter leading-snug break-words">{m.note}</div>
            </div>
          );
        })}
      </div>
    </Region>
  );
}

function Loop({ stages, state, mark }: { stages: Stage[]; state: State; mark?: ReactNode }) {
  return (
    <Region name="memory-health-loop" accent={STATE_COLOR[state]} title="The learning loop" icon={<Route className="w-4 h-4" />} meta="From something you tell me to an answer that changes"
      actions={<>{mark}<Capsule color={STATE_COLOR[state]}>{LABEL[state]}</Capsule></>}>
      <p className="text-[13.5px] font-medium text-ash leading-snug break-words">Five steps, in order. Memory is learning only when all five hold, and a step with no record behind it says so.</p>
      <ol className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3 min-w-0" data-loop>
        {stages.map((s, i) => {
          const c = STATE_COLOR[s.state];
          const share = s.share === null ? null : Math.round(s.share * 100);
          return (
            <li key={s.key} data-stage={s.key} data-measured={s.measured ? "yes" : "no"} data-state={s.state} className="min-w-0 rounded-md px-3.5 py-3 flex flex-col gap-2"
              style={s.measured ? { background: tint(c, 9), boxShadow: "inset 0 0 0 1px " + tint(c, 26) } : { border: "1px dashed var(--pewter)" }}>
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                <span className="font-mono text-[12px] text-pewter">{i + 1}</span>
                <span className="text-[15px] font-bold text-halo">{s.title}</span>
                <span className="ml-auto"><Capsule color={c}>{s.measured ? LABEL[s.state] : "Not measured"}</Capsule></span>
              </div>
              <div className="text-[12.5px] font-medium text-pewter leading-snug break-words">{s.asks}</div>
              <div className="font-sans font-light text-[28px] leading-none break-words" style={{ color: s.measured ? c : "var(--pewter)" }}>{s.measured ? s.readout : "No record"}</div>
              {share !== null && (
                <SegmentBar name={"stage-" + s.key} height={8} label={s.title + ": " + share + "%"}
                  parts={[{ key: "yes", label: s.title.toLowerCase(), value: share, color: c }, { key: "no", label: "not " + s.title.toLowerCase(), value: 100 - share, color: "var(--slate)" }]} />
              )}
              {s.facts.length > 0 && (
                <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-0.5 text-[12.5px] min-w-0">
                  {s.facts.map((f) => (
                    <Fragment key={f.k}>
                      <dt className="min-w-0 font-medium text-pewter break-words">{f.k}</dt>
                      <dd className="font-mono text-bone text-right whitespace-nowrap">{f.v}</dd>
                    </Fragment>
                  ))}
                </dl>
              )}
              {/* a disclosure that reads as one: a rule over it and a chevron that turns, so it never looks like a lost link */}
              <details className="group min-w-0 mt-auto pt-2 border-t border-[color:var(--line-1)]">
                <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo">
                  <ChevronRight aria-hidden className="w-3.5 h-3.5 shrink-0 transition-transform group-open:rotate-90" />What this measures
                </summary>
                <p data-literal className="pt-1 text-[13px] font-medium leading-snug text-bone [overflow-wrap:anywhere]">{s.detail}</p>
              </details>
            </li>
          );
        })}
      </ol>
    </Region>
  );
}

function AnswerCard({ answer, mark }: { answer: Answer; mark?: ReactNode }) {
  const checks = answer.checks.map((c, i) => ({ c, i })).sort((a, b) => ORDER[a.c.state] - ORDER[b.c.state] || a.i - b.i);
  const Icon = ANSWER_ICON[answer.key] ?? ClipboardCheck;
  const count = (s: State) => answer.checks.filter((c) => c.state === s).length;
  return (
    <Region name={"answer-" + answer.key} accent={STATE_COLOR[answer.state]} title={answer.question} icon={<Icon className="w-4 h-4" />} meta={answer.checks.length + " checks"}
      actions={<>{mark}<Capsule color={STATE_COLOR[answer.state]}>{LABEL[answer.state]}</Capsule></>}>
      <p className="text-[14px] font-medium leading-snug text-ash break-words">{answer.line}</p>
      <SegmentBar name={"answer-" + answer.key} height={8} parts={STATES.map((s) => ({ key: s, label: LABEL[s].toLowerCase(), value: count(s), color: STATE_COLOR[s] }))}
        label={answer.question + " " + STATES.map((s) => count(s) + " " + LABEL[s].toLowerCase()).join(", ")} />
      <ul className="flex flex-col min-w-0">
        {checks.map(({ c }) => (
          <li key={c.key} className="min-w-0">
            <details className="group min-w-0">
              <summary className="list-none [&::-webkit-details-marker]:hidden cursor-pointer rounded-[2px] hover:bg-surface-1 grid items-center gap-x-2.5 gap-y-0.5 min-h-[30px] py-1 min-w-0 grid-cols-[10px_minmax(0,1fr)] sm:grid-cols-[10px_minmax(0,1fr)_auto]">
                <Bead state={c.state} />
                <span className={"min-w-0 break-words text-[14.5px] " + (c.state === "ok" ? "font-medium text-ash" : "font-bold text-halo")}>{c.name}</span>
                <span className="col-start-2 sm:col-start-3 font-mono text-[12.5px] break-words" style={{ color: c.state === "ok" ? "var(--bone)" : STATE_COLOR[c.state] }}>{c.readout}</span>
              </summary>
              <p data-literal className="pl-[20px] pb-2 pt-0.5 text-[13.5px] font-medium leading-snug text-bone [overflow-wrap:anywhere]">{c.detail}</p>
            </details>
          </li>
        ))}
      </ul>
    </Region>
  );
}

export function MemoryHealthView({ data, now, mark }: { data: Vitals; now: number; /** The small Sample mark each card carries in its header when the answer is the shipped sample. */ mark?: ReactNode }) {
  const learning = data.answers.find((a) => a.key === "learning");
  return (
    <div data-testid="memory-health-page" className="flex flex-col gap-y-8 min-w-0">
      <Glance data={data} mark={mark} />
      <Memories rows={data.memories} now={now} mark={mark} />
      <Loop stages={data.loop} state={learning?.state ?? "unknown"} mark={mark} />
      <p className="-mb-6 text-[13px] font-semibold text-pewter">Open any check for what it measures and where its limit is.</p>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 min-w-0" data-answer-cards>
        {data.answers.map((a) => <AnswerCard key={a.key} answer={a} mark={mark} />)}
      </div>
      <p data-testid="memory-health-foot" className="text-[12.5px] font-medium text-pewter leading-snug break-words">
        Read at {fmtClock(data.generated_at, "an unknown time")}. This page shows counts, dates and states only: nothing a memory says, and no one it is about.
      </p>
    </div>
  );
}
