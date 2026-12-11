"use client";

/**
 * Your call (Pulse ISA F71, ISC-1405): one pane for everything the assistant would do once he says so. First the top move
 * Prioritize ranks for the assistant to make (`call`), with its why one click away and Start where a start route exists;
 * then Review's decisions, each answered on its own (Yes and No, or Open the plan for a plan, never Start); then the Work
 * cards waiting on him. Five rows, then how many more. It replaces The Move and Needs you: his own next move is marked in
 * Line of sight instead (ISC-1402), so nothing here is his to do by hand.
 */
import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, ChevronDown, ExternalLink, Hand } from "lucide-react";
import { AskButton } from "@/components/Ask";
import { StartSession, type LiveLaunch } from "@/components/StartSession";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { ACCENT, Capsule, Dot, Prose, Section, SectionHead, tint } from "./marks";
import { ErrorLine, NEEDS_YOU_MAX, ago, displayTitle, moveStart, type Decision, type Recommendation, type WaitingCard } from "./sections";

/** The rows Your call draws, in order, capped at five with the count of the rest (ISC-1405). Pure. */
export function callRows(call: Recommendation | null, decisions: Decision[], waiting: WaitingCard[], max = NEEDS_YOU_MAX) {
  const lead = call ? 1 : 0;
  const calls = decisions.slice(0, Math.max(0, max - lead));
  const cards = waiting.slice(0, Math.max(0, max - lead - calls.length));
  const more = decisions.length + waiting.length - calls.length - cards.length;
  return { call, calls, cards, total: lead + calls.length + cards.length, more };
}

export interface YourCallProps {
  call: Recommendation | null; decisions: Decision[]; waiting: WaitingCard[];
  /** The payload's `errors.prioritize` and `errors.review`. */
  callError?: string; reviewError?: string;
  busy: string | null; onDecide: (d: Decision, yes: boolean) => void; onPlan: (d: Decision) => void;
  starts?: LiveLaunch[]; sample?: SampleTag | null; now?: number; className?: string;
  /** Opens with this row's why showing (tests and the sample). */
  why?: string | null;
}

export function YourCall({ call, decisions, waiting, callError, reviewError, busy, onDecide, onPlan, starts, sample, now = Date.now(), className, why: initialWhy = null }: YourCallProps) {
  const [why, setWhy] = useState<string | null>(initialWhy);
  const accent = ACCENT.decide;
  const { calls, cards, total, more } = callRows(call, decisions, waiting);
  const start = call && !sample ? moveStart(call) : null;
  const btn = "px-2.5 py-0.5 rounded-md text-[12.5px] font-semibold cursor-pointer shrink-0 disabled:opacity-50 disabled:cursor-default";
  const block = { background: "linear-gradient(90deg, " + tint(accent, 10) + ", " + tint(accent, 2) + " 80%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 18) };
  return (
    <Section name="call" accent={accent} id="today-call" sampled={!!sample} className={className}>
      <SectionHead title="Your call" icon={Hand} accent={accent} meta={total ? String(total + more) : undefined}
        actions={sample ? <SampleMark sample={sample} compact /> : undefined} />
      <ErrorLine msg={callError} feed="Prioritize" still="Its pick shows again on its next good run." />
      <ErrorLine msg={reviewError} feed="Review" still="Your open calls show again on its next good read." />
      {total === 0 ? ((callError || reviewError) ? null :
        <div data-empty className="flex items-center gap-2 text-ash text-[14px]">
          <CheckCircle2 className="w-4 h-4 shrink-0" strokeWidth={1.6} style={{ color: SERIES[2] }} /> Nothing is waiting on your say-so.
        </div>
      ) : (
        <ul className="flex flex-col gap-1 min-w-0" data-list="call">
          {call && (
            // The assistant's top move: his act is to start it. Its reasons and evidence are one click away.
            <li data-call={call.id} className="flex flex-col gap-1 rounded-md py-1.5 pl-2.5 pr-1.5 min-w-0" style={block}>
              <div className="flex items-center gap-1.5 min-w-0">
                <Capsule color={SERIES[5]} mark="call" title="Prioritize ranks this first among what I would do">Top pick</Capsule>
                <span className="text-[12px] text-pewter whitespace-nowrap">I'd do this</span>
              </div>
              <span data-call-title className="min-w-0 break-words text-halo text-[13.5px] leading-snug font-semibold"><Prose text={call.title} /></span>
              <div className="flex flex-wrap items-center justify-end gap-1.5 min-w-0">
                {start ? <StartSession kind={start.kind} id={start.id} starts={starts} /> : null}
                <button type="button" data-why={call.id} aria-expanded={why === call.id} onClick={() => setWhy(why === call.id ? null : call.id)}
                  className="inline-flex items-center gap-0.5 shrink-0 px-1 text-[12px] font-semibold text-pewter hover:text-halo cursor-pointer">
                  Why <ChevronDown className={"w-3 h-3 transition-transform " + (why === call.id ? "rotate-180" : "")} strokeWidth={1.8} />
                </button>
                <AskButton target={{ kind: "section", label: "Your call · " + call.title }} className="w-6 h-6" />
              </div>
              {why === call.id && (
                <div data-why-text className="flex flex-col gap-1 pr-1 text-[12.5px] leading-snug min-w-0">
                  <span className="text-bone break-words"><Prose text={call.next_action} /></span>
                  <span className="text-ash break-words"><Prose text={call.why} /></span>
                  {call.evidence.map((e) => e.url
                    ? <a key={e.label} href={e.url} target="_blank" rel="noreferrer" title={e.label} className="inline-flex items-center gap-1 min-w-0 text-pewter hover:text-halo"><span className="truncate min-w-0"><Prose text={e.label} /></span><ExternalLink className="w-3 h-3 shrink-0" /></a>
                    : <span key={e.label} title={e.label} className="truncate min-w-0 text-pewter"><Prose text={e.label} /></span>)}
                  <Link href="/prioritize" className="self-start text-pewter hover:text-halo">Prioritize · {ago(call.generated_at, now)}</Link>
                </div>
              )}
            </li>
          )}
          {calls.map((d) => {
            const plan = d.settle === "plan";
            const open = why === d.id;
            return (
              <li key={d.id} data-decision={d.id} data-settle={plan ? "plan" : "click"} data-decision-row className="flex flex-col gap-1 rounded-md py-1.5 pl-2.5 pr-1.5 min-w-0" style={block}>
                <span data-decision-title className="min-w-0 break-words text-halo text-[13.5px] leading-snug font-semibold"><Prose text={d.title} /></span>
                {/* Each call is answered on its own: there is no answer-all, and a plan is opened, never started (ISC-1405). */}
                <div data-decision-controls className="flex flex-wrap items-center justify-end gap-1.5 min-w-0">
                  {plan ? (
                    <button type="button" data-plan disabled={busy !== null || !d.upgrade_id} onClick={() => onPlan(d)} className={btn}
                      title="Opens a session that shows the plan step by step and waits for your go-ahead"
                      style={{ background: tint(accent, 22), color: "var(--halo)", boxShadow: "inset 0 0 0 1px " + tint(accent, 45) }}>
                      {busy === d.id + ":plan" ? "Opening…" : "Open the plan"}
                    </button>
                  ) : (
                    <>
                      <Capsule color={d.pick === "no" ? "var(--warn)" : SERIES[2]} title="What I would do" mark="pick">My pick: {d.pick === "no" ? "No" : "Yes"}</Capsule>
                      <button type="button" data-decide="y" disabled={busy !== null} onClick={() => onDecide(d, true)} className={btn}
                        style={{ background: tint(SERIES[2], 22), color: "var(--halo)", boxShadow: "inset 0 0 0 1px " + tint(SERIES[2], 45) }}>
                        {busy === d.id + ":y" ? "Starting…" : "Yes"}
                      </button>
                      <button type="button" data-decide="n" disabled={busy !== null} onClick={() => onDecide(d, false)} className={btn + " text-ash hover:text-halo"}
                        style={{ boxShadow: "inset 0 0 0 1px var(--line-2)" }}>No</button>
                    </>
                  )}
                  <button type="button" data-why={d.id} aria-expanded={open} onClick={() => setWhy(open ? null : d.id)}
                    className="shrink-0 px-1 text-[12px] font-semibold text-pewter hover:text-halo cursor-pointer">Why</button>
                  <AskButton target={{ kind: "decision", id: d.id, label: d.title, ...(d.upgrade_id ? { start: { kind: "upgrade" as const, id: d.upgrade_id } } : {}) }} className="w-6 h-6" />
                </div>
                {open && (
                  <div data-why-text className="flex flex-col gap-1 pr-1 text-[12.5px] leading-snug min-w-0">
                    {d.change ? <span className="text-ash break-words"><Prose text={d.change} /></span> : <span className="text-pewter">No change text was given.</span>}
                    <Link href="/review" className="self-start text-pewter hover:text-halo">Open in Review</Link>
                  </div>
                )}
              </li>
            );
          })}
          {cards.map((c) => (
            <li key={c.number} data-waiting={c.number} className="min-w-0">
              <a href={c.url ?? "/work"} target={c.url ? "_blank" : undefined} rel="noreferrer" title={c.title + " · a card waiting on you"}
                className="flex items-center gap-2 rounded-md py-1.5 pl-2.5 pr-2 min-w-0 hover:brightness-125" style={{ boxShadow: "inset 0 0 0 1px " + tint(accent, 18) }}>
                <Dot color="var(--warn)" size={6} />
                <span className="min-w-0 flex-1 truncate text-bone text-[13.5px] font-semibold"><Prose text={displayTitle(c.title)} /></span>
                <span className="shrink-0 font-mono text-[12px] text-pewter">#{c.number}{c.updatedAt ? " · " + ago(c.updatedAt, now) : ""}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {more > 0 && (
        <Link href={decisions.length > calls.length ? "/review" : "/work"} data-more="call" className="self-start text-[12.5px] font-semibold text-ash hover:text-halo">{more} more waiting</Link>
      )}
    </Section>
  );
}
