"use client";
// Pulse ISA ISC-1483: on /errata, whether a complaint became a check and whether that check caught it again. The data is
// Assay's (modules/assay.ts → /api/assay, its `misses` read: Errata's own false-pass join, the standing check each complaint
// became, matched on the check's case.erratum_id, and Errata's landBlocker reason when none can be). This file only draws it.
// The one action runs errata-misses-daily through /api/workflows/run, and is off with its reason when nothing can land.
import { MessageSquareWarning, Play, ShieldCheck } from "lucide-react";
import { Capsule, QuietState, Region, GOOD, WARN, BAD, tint, fmt } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { fmtDateTime } from "@/lib/time";

export type Tone = "good" | "thin" | "broken" | "unset";
export type MissRow = { erratum_id: string; ts: string; skill: string; complaint: string; defect: string | null; artifact: string | null; receipt_id: string; check: null | { id: string; skill: string; retired: boolean; fired: number }; blocker?: string | null };
export type Funnel = { complaints: number; aboutAnOutput: number; falsePasses: number; canLand: number; becameCheck: number; caughtAgain: number };
export type ReplyCheck = { check: string; replies: number; complained: number; auc: number | null; read: string };
export type Misses =
  | { state: "ok"; funnel?: Funnel; items: MissRow[]; withCheck: number; fired: number; landRun: string; blockers?: Array<{ reason: string; rows: number }>; replyChecks?: ReplyCheck[] }
  | { state: "not-set-up"; reason: string };
/** The slice of /api/assay this panel reads. */
export interface AssayRead { misses?: Misses; missesAt?: string }
export const ASSAY_PATH = "/api/assay";

const TONE_COLOR: Record<Tone, string> = { good: GOOD, thin: WARN, broken: BAD, unset: "var(--pewter)" };

/** Where a complaint stands: no check yet, one that cannot be made, a check that has not fired, or one that caught it again. */
export function missState(m: MissRow): { tone: Tone; word: string } {
  if (!m.check && m.blocker) return { tone: "unset", word: "Can't become a check" };
  if (!m.check) return { tone: "broken", word: "No check yet" };
  if (m.check.retired) return { tone: "thin", word: "Check retired" };
  return m.check.fired > 0 ? { tone: "good", word: "Check caught it " + m.check.fired + (m.check.fired === 1 ? " time" : " times") } : { tone: "thin", word: "Check landed, not fired yet" };
}

/** Errata's blocker reason in plain words; the reason itself is Errata's (OutputJoin.landBlocker). */
export function blockerWords(reason: string): string {
  if (/bytes are gone/.test(reason)) return "the output's file was deleted before a check could be proven on it";
  if (/no skill/.test(reason)) return "no skill was named, so there is nowhere to attach a check";
  return reason;
}

/** Each stage a complaint passes on the way to a check that catches it next time. */
export function funnelStages(f: Funnel): Array<{ key: string; label: string; value: number }> {
  return [
    { key: "complaints", label: "Complaints, corrections and bugs", value: f.complaints },
    { key: "output", label: "About an output on record", value: f.aboutAnOutput },
    { key: "passed", label: "Its checks passed it, then you called it wrong", value: f.falsePasses },
    { key: "land", label: "Can become a check", value: f.canLand },
    { key: "check", label: "Became a check", value: f.becameCheck },
    { key: "caught", label: "Caught it again", value: f.caughtAgain },
  ];
}

export function FunnelView({ f }: { f: Funnel }) {
  const stages = funnelStages(f);
  const max = Math.max(1, stages[0]!.value);
  return (
    <ol data-funnel className="flex flex-col gap-1.5 min-w-0">
      {stages.map((s, i) => {
        const c = s.value === 0 ? BAD : i >= 3 ? GOOD : SERIES[3];
        // Log scale, so 7,000 and 10 both show; the number beside each bar is the real count.
        const w = s.value <= 0 ? 0 : Math.max(2, (Math.log10(s.value + 1) / Math.log10(max + 1)) * 100);
        return (
          <li key={s.key} data-stage={s.key} className="grid grid-cols-[minmax(0,15ch)_minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,24ch)_minmax(0,1fr)_auto] items-center gap-x-3 min-w-0">
            <span className="text-[13px] text-bone leading-snug break-words min-w-0">{s.label}</span>
            <span aria-hidden className="h-[10px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
              <span className="block h-full rounded-full" style={{ width: w + "%", background: c }} />
            </span>
            <span className="font-sans font-light text-[20px] leading-none tabular-nums text-right min-w-[3ch]" style={{ color: s.value === 0 ? BAD : "var(--halo)" }}>{fmt(s.value)}</span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The payoff question on /errata: does a complaint become a check that catches it next time? The funnel, what the reply checks
 * cannot see, then each complaint a passing check let through, in the principal's words, with the check it became or why not.
 */
export function ChecksPanel({ read, busy = false, note = null, onLand }: {
  read: AssayRead | undefined; busy?: boolean; note?: { ok: boolean; text: string } | null; onLand?: () => void;
}) {
  const title = "Do your complaints become checks?";
  const icon = <ShieldCheck size={15} />;
  const m = read?.misses;
  if (!m) return <Region name="checks" accent={GOOD} icon={icon} title={title}><QuietState icon={<MessageSquareWarning className="w-4 h-4" />} title="Reading the checks your complaints became" body="This takes under a minute after Pulse starts." /></Region>;
  if (m.state !== "ok") return <Region name="checks" accent={GOOD} icon={icon} title={title}><QuietState tone="warn" title="The complaint-to-check join is not set up" body={<span data-literal>{m.reason}</span>} /></Region>;
  const canLand = m.funnel?.canLand ?? m.items.filter((x) => !x.check && !x.blocker).length;
  const blocked = canLand === 0;
  const why = (m.blockers ?? []).map((b) => b.rows + " because " + blockerWords(b.reason)).join("; ");
  const replies = m.replyChecks ?? [];
  return (
    <Region name="checks" accent={GOOD} icon={icon} title={title} meta={"all time" + (read?.missesAt ? ", read " + fmtDateTime(read.missesAt) : "")}
      actions={onLand ? (
        <button type="button" data-land disabled={busy || blocked} onClick={onLand} title={blocked ? "Nothing can land: " + why : undefined}
          className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2"
          style={{ color: GOOD, background: tint(GOOD, 12), boxShadow: "inset 0 0 0 1px " + tint(GOOD, 34) }}>
          <Play className="w-3.5 h-3.5" />{busy ? "Starting" : blocked ? "Nothing can become a check" : "Turn " + canLand + " into checks now"}
        </button>
      ) : undefined}>
      <p className="text-[13.5px] text-ash leading-snug max-w-[78ch]">A complaint is done when it becomes a check that would have caught it, so you never say it twice. This is how far your complaints get on that path.</p>
      {m.funnel && <FunnelView f={m.funnel} />}
      {replies.length > 0 && (
        <div data-reply-checks className="rounded-md px-3 py-2.5 flex flex-col gap-1.5 min-w-0" style={{ background: tint(WARN, 8), boxShadow: "inset 0 0 0 1px " + tint(WARN, 22) }}>
          <p className="text-[13.5px] text-bone leading-snug">The checks that already read every reply cannot tell the replies you complained about from the ones you did not.</p>
          <ul className="flex flex-col gap-0.5 min-w-0">
            {replies.map((r) => (
              <li key={r.check} className="text-[12.5px] text-ash leading-snug break-words"><span data-literal className="text-bone">{r.check}</span>: {r.complained} complaints in {fmt(r.replies)} replies, separation {r.auc === null ? "not measured" : r.auc.toFixed(2)} where 0.50 is a coin flip</li>
            ))}
          </ul>
        </div>
      )}
      {note && <p role={note.ok ? "status" : "alert"} className="text-[13px] leading-snug break-words" style={{ color: note.ok ? GOOD : BAD }}>{note.text}</p>}
      {m.items.length === 0 ? <QuietState tone="good" title="No complaint got past a passing check" body="Every output you called wrong had already been flagged or failed." /> : (
        <>
          <h3 className="text-[14px] font-semibold text-halo">The {m.items.length} that passed their checks, then you called wrong</h3>
          <ol className="flex flex-col gap-2.5 min-w-0" data-misses>
            {m.items.map((x) => {
              const st = missState(x);
              const c = TONE_COLOR[st.tone];
              return (
                <li key={x.erratum_id} data-miss={x.erratum_id} className="min-w-0 rounded-md pl-3.5 pr-3 py-2.5 flex flex-col gap-1.5" style={{ background: tint(c, 5), boxShadow: "inset 3px 0 0 " + c + ", inset 0 0 0 1px " + tint(c, 16) }}>
                  <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5 min-w-0">
                    <blockquote data-complaint className="text-[15px] text-halo leading-snug break-words min-w-0 flex-1 basis-[28ch]">{x.complaint}</blockquote>
                    <Capsule color={c}>{st.word}</Capsule>
                  </div>
                  {x.defect && <p className="text-[13px] text-ash leading-snug break-words max-w-[90ch]"><span className="text-pewter font-semibold">What was wrong: </span>{x.defect}</p>}
                  {!x.check && x.blocker && <p data-blocker className="text-[13px] leading-snug break-words max-w-[90ch]" style={{ color: WARN }}>Why not: {blockerWords(x.blocker)}.</p>}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-pewter min-w-0">
                    <span data-literal>{x.skill === "(no skill)" ? "No skill named" : x.skill}</span>
                    <span className="whitespace-nowrap">{fmtDateTime(x.ts)}</span>
                    {x.check && <span data-literal className="min-w-0 max-w-full truncate">check {x.check.id}</span>}
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
      <p className="text-[12.5px] text-pewter break-words">Checks are drafted and landed every morning by the <span data-literal>{m.landRun}</span> workflow; a landed check flags and never blocks until your labels earn it.</p>
    </Region>
  );
}

