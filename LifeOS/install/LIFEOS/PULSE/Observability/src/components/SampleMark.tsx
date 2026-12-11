"use client";

/**
 * The mark on every surface drawn from shipped sample data (Pulse ISA F67, ISC-1325): a visible "Sample" tag and the one
 * action that makes the source the reader's own. The action copies the source's shipped prompt to paste into the
 * reader's assistant; where the browser blocks the clipboard, the prompt shows as selectable text instead.
 *
 * The full mark is the page's one strip: a tinted band holding the tag, one line saying the data is invented, and the
 * action drawn as a button, so it stands out beside a busy stat row instead of reading as one more small pill.
 *
 * `compact` draws the tag alone, for a card header on a page whose setup action already stands once at the top: every
 * sampled card says it is a sample, and the page asks the reader to make it theirs once, not beside every card.
 *
 * Both carry `data-sampled`, the calm-sample scope (globals.css): error and warning tones inside it draw in calm accent
 * tones. A container that draws sample content takes the same attribute through `sampledScope()`.
 *
 * An observer stand-in (Pulse ISA F73) carries a tag marked `observer`: the mark reads "Example data" and offers no setup
 * action (ISC-1446, ISC-1447), since the source is the reader's own and only hidden. `ObserverPlaceholder` is what a page
 * draws for a value observer mode withheld with no example to stand in for it: an opaque block, never the value (ISC-1448).
 */
import { useState } from "react";
import { ClipboardCopy } from "lucide-react";
import type { SampleTag } from "@/lib/samples";
import { isObserverTag, OBSERVER_LABEL, rowsCollections, rowsWithheld } from "../../../samples/overlay";

type CopyState = "idle" | "copied" | "manual";

/**
 * The calm-sample scope's attribute for a container, present only while it draws sample content:
 * `<section {...sampledScope(sample)}>`. A set-up source spreads nothing, so its real alarms draw as before (ISC-1331).
 */
export function sampledScope(sample: unknown): { "data-sampled"?: "" } {
  return sample ? { "data-sampled": "" } : {};
}

/** The small "Sample" tag itself. */
function SampleTagChip({ compact }: { compact: boolean }) {
  return (
    <span
      title="Invented sample data. None of it is yours."
      className={`inline-flex items-center gap-1.5 rounded-full border uppercase tracking-[0.06em] whitespace-nowrap font-semibold ${compact ? "border-[color:var(--line-2)] text-ash px-1.5 py-0 text-[10.5px] leading-[16px]" : "border-[color:var(--line-3)] text-halo px-2 py-[1px] text-[11.5px]"}`}
    >
      <span aria-hidden className={`w-[5px] h-[5px] rounded-full shrink-0 ${compact ? "bg-[color:var(--pewter)]" : "bg-[color:var(--glow)]"}`} />
      Sample
    </span>
  );
}

/** The small "Example data" tag on an observer stand-in. */
function ExampleChip({ compact }: { compact: boolean }) {
  return (
    <span
      title="Example data: observer mode is on, so the real values stay hidden."
      className={`inline-flex items-center gap-1.5 shrink-0 align-middle rounded-full border uppercase tracking-[0.06em] whitespace-nowrap font-semibold ${compact ? "border-[color:var(--line-2)] text-ash px-1.5 py-0 text-[10.5px] leading-[16px]" : "border-[color:var(--line-3)] text-halo px-2 py-[1px] text-[11.5px] leading-[18px]"}`}
    >
      <span aria-hidden className="w-[5px] h-[5px] rounded-full shrink-0 bg-[color:var(--hand)]" />
      {OBSERVER_LABEL}
    </span>
  );
}

/**
 * The quiet line a list draws when observer mode's public-release filter took private rows out of it (a "rows:" entry in
 * the answer's envelope, Pulse ISA F73). The rows shown are real and public; the line only says some were left out, never
 * how many. Nothing when no listed collection (every collection, when none is listed) lost rows.
 */
export function ObserverRowsNote({ data, collections, className }: { data: unknown; collections?: readonly string[]; className?: string }) {
  const names = collections ?? rowsCollections(data);
  if (!names.some((c) => rowsWithheld(data, c) !== null)) return null;
  // Never a number: how many private items there are is itself private (policy drops the count).
  return <p data-observer-rows="" className={`text-[12.5px] text-pewter ${className ?? ""}`}>{OBSERVER_ROWS_NOTE}</p>;
}

/** The one line a list draws when observer mode left private items out of it. */
export const OBSERVER_ROWS_NOTE = "Private items hidden while observer mode is on.";

/**
 * The opaque block a page draws where observer mode withheld a value with no example to stand in for it (ISC-1448). It
 * holds no text of the value, so nothing of it reaches the DOM; `lines` sets its height in text lines.
 */
export function ObserverPlaceholder({ lines = 1, className }: { lines?: number; className?: string }) {
  return (
    <span
      data-observer-placeholder=""
      role="img"
      aria-label="Hidden while observer mode is on"
      title="Hidden while observer mode is on"
      className={`block w-full max-w-[18rem] rounded-md bg-[color:var(--surface-3)] border border-[color:var(--line-2)] ${className ?? ""}`}
      style={{ height: `${Math.max(1, lines) * 1.25}rem` }}
    />
  );
}

export default function SampleMark({ sample, className, compact = false }: { sample: SampleTag; className?: string; compact?: boolean }) {
  const [state, setState] = useState<CopyState>("idle");
  if (isObserverTag(sample)) {
    return (
      <span
        data-sample-mark={sample.part ?? sample.source}
        data-observer-standin=""
        data-sampled=""
        {...(compact ? { "data-sample-compact": "" } : { "data-sample-strip": "" })}
        // The strip is inline text, not a wrapping flex row: its box always grows with the sentence, so the sentence can
        // never spill below the border whatever width the strip is given (a shrink-to-fit flex row did, at 1440). The mark is
        // never cut: it keeps its whole width, and the row it sits in wraps it to the next line when there is no room.
        className={compact
          ? `inline-flex items-center shrink-0 ${className ?? ""}`
          : `inline-block min-w-0 max-w-full rounded-lg border border-[color:var(--line-3)] bg-[color:var(--surface-3)] px-3 py-1.5 text-[12.5px] leading-[22px] ${className ?? ""}`}
      >
        <ExampleChip compact={compact} />
        {!compact && <span className="ml-3 align-middle text-ash">Observer mode is on: example data stands in for the real values</span>}
      </span>
    );
  }
  if (compact) {
    return (
      <span data-sample-mark={sample.part ?? sample.source} data-step={sample.step} data-sample-compact="" data-sampled="" className={`inline-flex items-center shrink-0 ${className ?? ""}`}>
        <SampleTagChip compact />
      </span>
    );
  }
  const copy = async () => {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(sample.prompt);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  return (
    <span
      data-sample-mark={sample.part ?? sample.source}
      data-step={sample.step}
      data-sample-strip=""
      data-sampled=""
      className={`inline-flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0 max-w-full rounded-lg border border-[color:color-mix(in_srgb,var(--glow)_38%,transparent)] bg-[color:color-mix(in_srgb,var(--glow)_9%,transparent)] px-3 py-1.5 ${className ?? ""}`}
    >
      <SampleTagChip compact={false} />
      <span className="min-w-0 text-[12.5px] leading-snug text-ash">Invented example data, none of it yours</span>
      {/* The label may wrap on a narrow screen rather than run past the edge (Pulse ISA F67, a clipped "Turn on voice" at 390). */}
      <button
        type="button"
        onClick={copy}
        title={sample.prompt}
        className="inline-flex items-center gap-1.5 min-h-[30px] min-w-0 max-w-full rounded-md border border-[color:var(--line-3)] bg-[color:var(--surface-3)] px-2.5 py-1 text-left text-[13px] font-semibold leading-snug text-halo cursor-pointer hover:border-[color:var(--halo)] transition-colors"
      >
        <ClipboardCopy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{sample.label}</span>
      </button>
      {state === "copied" && (
        <span role="status" className="text-[12px] text-pewter">Prompt copied. Paste it into your assistant.</span>
      )}
      {state === "manual" && (
        <span role="status" className="flex flex-col gap-1 basis-full min-w-0 text-[12px] text-pewter">
          Copy this into your assistant:
          <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{sample.prompt}</code>
        </span>
      )}
    </span>
  );
}
