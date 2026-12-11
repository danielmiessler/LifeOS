"use client";

import { useState } from "react";
import { useDecide } from "@/hooks/useTeams";
import { alpha, errorText, fmtAgo, fmtClock, nameLabel, type DecisionWire, type Track } from "./model";

interface DecisionProps {
  runId: string;
  decision: DecisionWire;
  color: string;
  roomTitle: string | null;
  now: number;
  compact?: boolean;
  /**
   * A record, never a control: the options are text and nothing can be sent (the Development tab, Pulse ISA
   * ISC-595). A read-only card holds no mutation hook at all.
   */
  readOnly?: boolean;
  /** Which tab's words apply to who asked: a regular session's main session is "Session", a team's is its lead. */
  track?: Track;
}

/**
 * A choice that belongs to the principal: the question, every option, the lead's pick and why, answered with one
 * click. Once answered the card shows the choice and when (Team ISA ISC-20). Read-only, it is the record of what a
 * regular session asked and what was answered in the terminal.
 */
export function DecisionCard(props: DecisionProps) {
  return props.readOnly ? <DecisionFace {...props} pending={props.decision.answer === null} answer={props.decision.answer} /> : <AnswerableDecision {...props} />;
}

function AnswerableDecision(props: DecisionProps) {
  const { runId, decision: d } = props;
  const decide = useDecide(runId);
  const [chosen, setChosen] = useState<string | null>(null);
  const pending = d.answer === null && !decide.isSuccess;
  return (
    <DecisionFace
      {...props}
      pending={pending}
      answer={d.answer ?? (decide.isSuccess ? chosen : null)}
      busyOption={decide.isPending ? chosen : null}
      error={decide.isError ? errorText(decide.error) : null}
      onAnswer={
        pending && !decide.isPending
          ? (opt) => {
              setChosen(opt);
              decide.mutate({ id: d.id, answer: opt });
            }
          : undefined
      }
    />
  );
}

function DecisionFace({
  decision: d,
  color,
  roomTitle,
  now,
  compact = false,
  readOnly = false,
  track = "team",
  pending,
  answer,
  busyOption = null,
  error = null,
  onAnswer,
}: DecisionProps & {
  pending: boolean;
  answer: string | null;
  busyOption?: string | null;
  error?: string | null;
  /** Present only while an answer can be sent; a read-only card never has one. */
  onAnswer?: (option: string) => void;
}) {
  const answered = d.answer !== null;
  // A read-only question still waiting is drawn as a record, never as the glowing card that asks for a click.
  const lit = pending && !readOnly;

  return (
    <article
      data-decision={d.id}
      data-pending={pending ? "true" : "false"}
      data-readonly={readOnly ? "true" : undefined}
      className={lit ? "glass relative rounded-lg overflow-hidden" : "relative border-t border-line-1"}
      style={{
        background: lit ? undefined : "transparent",
        border: lit ? `1px solid ${alpha(color, 0.6)}` : undefined,
        boxShadow: lit ? "inset 0 1px 0 var(--glass-edge), var(--glass-shadow)" : "none",
      }}
    >
      <div className={lit ? "px-4 pt-3.5 pb-3" : "pt-2.5 pb-2"}>
        <div className="flex items-center gap-2 flex-wrap text-[12px]">
          {/* The id chip never wraps: at 390 "D-1" broke onto two lines (ISC-605). */}
          <span data-decision-chip className="font-mono text-[12px] text-halo rounded-sm px-1.5 py-0.5 whitespace-nowrap shrink-0" style={{ border: `1px solid ${alpha(color, 0.45)}` }}>{d.id}</span>
          <span className="text-[12.5px] font-bold" style={{ color: pending ? "var(--hand)" : "var(--ash)" }}>
            {pending ? (readOnly ? "Waiting for your answer in the terminal" : "Waiting on you") : readOnly ? "Answered" : "Decided"}
          </span>
          <span className="font-semibold text-pewter">
            Asked by <span style={{ color }}>{nameLabel(d.from, track)}</span>
            {roomTitle && !readOnly ? ` in ${roomTitle}` : ""} · {fmtAgo(d.asked, now)}
          </span>
        </div>
        <p className={`mt-2 text-halo font-bold leading-snug ${compact ? "text-[15px]" : "text-[19px]"}`}>
          {d.question}
        </p>
      </div>

      <ul className={`${lit ? "px-4" : ""} pb-3 grid gap-2 ${compact ? "" : "sm:grid-cols-2"}`}>
        {d.options.map((opt, i) => {
          const isPick = d.pick === i;
          const isAnswer = answer === opt;
          const busy = busyOption === opt;
          const body = (
            <>
              <span className="flex items-start gap-2">
                <span className="font-mono text-[12px] text-pewter mt-0.5">{String.fromCharCode(65 + i)}</span>
                <span className="flex-1 text-[14.5px] font-semibold text-bone leading-snug">{opt}</span>
              </span>
              {(isPick || isAnswer || busy) && (
                <span className="mt-1.5 flex gap-1.5 flex-wrap pl-5">
                  {isPick && <span className="text-[12.5px] font-semibold" style={{ color }}>{readOnly ? "Recommended" : "Lead's pick"}</span>}
                  {isAnswer && <span className="text-[12.5px] font-bold text-halo">Your answer</span>}
                  {busy && <span className="font-mono text-[12px] text-pewter">Recording…</span>}
                </span>
              )}
            </>
          );
          const style = {
            background: isAnswer ? "color-mix(in srgb, var(--halo) 8%, transparent)" : "transparent",
            border: `1px solid ${isAnswer ? "color-mix(in srgb, var(--halo) 55%, transparent)" : isPick && pending ? alpha(color, 0.6) : "var(--line-2)"}`,
            opacity: !pending && !isAnswer ? 0.5 : 1,
          };
          return (
            <li key={opt}>
              {readOnly ? (
                <div data-option={i} className="w-full rounded-md px-3 py-2.5" style={style}>{body}</div>
              ) : (
                <button
                  type="button"
                  disabled={!onAnswer}
                  onClick={() => onAnswer?.(opt)}
                  className="w-full text-left rounded-md px-3 py-2.5 transition-[background,border-color] duration-200 enabled:hover:border-[color:var(--line-3)] disabled:cursor-default"
                  style={style}
                >
                  {body}
                </button>
              )}
            </li>
          );
        })}
      </ul>

      {(d.why || answered || error || lit) && (
        <div className={`${lit ? "px-4" : ""} pb-3.5 text-[13.5px] font-medium leading-snug space-y-1`}>
          {lit && !compact && (
            <p className="text-pewter font-semibold text-[12.5px]">Your answer settles a choice about the work. It never approves a deploy, push, send or purchase.</p>
          )}
          {d.why && <p className="text-ash"><span className="text-pewter">{readOnly ? "Why it was recommended: " : "Why the lead picks it: "}</span>{d.why}</p>}
          {answered && d.answered && (
            <p className="text-pewter font-mono text-[12px]">
              Answered {fmtClock(d.answered)} · {fmtAgo(d.answered, now)}
              {d.via === "pulse" ? " · in Pulse" : d.via === "cli" || d.via === "terminal" ? " · in the terminal" : ""}
            </p>
          )}
          {error && (
            <p role="alert" style={{ color: "var(--flare)" }}>The answer was not recorded: {error}</p>
          )}
        </div>
      )}
    </article>
  );
}
