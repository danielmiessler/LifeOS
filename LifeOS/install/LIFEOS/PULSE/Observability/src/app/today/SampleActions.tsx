"use client";

/**
 * Today's one sample notice (Pulse ISA F67, ISC-1325). Today draws seven sources at once, and each card drawn from the
 * shipped sample carries only the small Sample tag in its header; the steps that make those parts the reader's own stand
 * here once, one button per step, instead of a full notice and button repeated inside every card. Each button copies its
 * source's shipped prompt to paste into the reader's assistant; where the browser blocks the clipboard, the prompt shows
 * as selectable text instead, as SampleMark does.
 */
import { useState } from "react";
import { ClipboardCopy } from "lucide-react";
import SampleChip from "@/components/SampleChip";
import type { SampleTag } from "@/lib/samples";

type Copied = { label: string; state: "copied" | "manual"; prompt: string } | null;

/** The sampled parts' steps in page order, each label once (two parts that share a step offer it once). An observer stand-in offers no step (Pulse ISA ISC-1447). */
export function sampleSteps(samples: Array<SampleTag | null | undefined>): SampleTag[] {
  const seen = new Set<string>();
  const out: SampleTag[] = [];
  for (const s of samples) {
    if (!s || (s as { observer?: unknown }).observer === true || seen.has(s.label)) continue;
    seen.add(s.label);
    out.push(s);
  }
  return out;
}

export default function TodaySampleActions({ samples }: { samples: Array<SampleTag | null | undefined> }) {
  const [copied, setCopied] = useState<Copied>(null);
  const steps = sampleSteps(samples);
  if (steps.length === 0) return null;
  const copy = async (s: SampleTag) => {
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(s.prompt);
      setCopied({ label: s.label, state: "copied", prompt: s.prompt });
    } catch {
      setCopied({ label: s.label, state: "manual", prompt: s.prompt });
    }
  };
  return (
    <div
      data-today-samples=""
      data-sampled=""
      className="flex flex-col gap-2.5 min-w-0 rounded-lg px-4 py-3"
      style={{ background: "color-mix(in srgb, var(--glow) 7%, color-mix(in srgb, var(--abyss) 78%, transparent))", boxShadow: "inset 0 0 0 1px color-mix(in srgb, var(--glow) 30%, transparent)" }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">
        <SampleChip />
        <span className="flex-1 basis-[260px] min-w-0 text-[13.5px] leading-snug text-ash">
          This day is invented, none of it yours. Each card tagged Sample becomes your own once its source is set up.
        </span>
      </div>
      {/* Two columns of compact steps on a phone, so seven steps take four short rows and the day's ring stays near the fold. */}
      <div className="grid grid-cols-2 gap-1.5 sm:flex sm:flex-wrap sm:gap-2 min-w-0">
        {steps.map((s) => (
          <button
            key={s.label}
            type="button"
            onClick={() => copy(s)}
            title={s.prompt}
            data-sample-step={s.part ?? s.source}
            data-step={s.step}
            className="inline-flex items-center gap-1.5 min-h-[32px] min-w-0 max-w-full rounded-md border border-[color:var(--line-3)] bg-[color:var(--surface-3)] px-2 sm:px-2.5 py-1 text-left text-[12.5px] sm:text-[13px] font-semibold leading-tight sm:leading-snug text-halo cursor-pointer hover:border-[color:var(--halo)] transition-colors"
          >
            <ClipboardCopy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} aria-hidden />
            <span className="min-w-0 [overflow-wrap:anywhere]">{s.label}</span>
          </button>
        ))}
      </div>
      {copied?.state === "copied" && (
        <span role="status" className="text-[12px] text-pewter">{copied.label}: prompt copied. Paste it into your assistant.</span>
      )}
      {copied?.state === "manual" && (
        <span role="status" className="flex flex-col gap-1 min-w-0 text-[12px] text-pewter">
          {copied.label}: copy this into your assistant:
          <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{copied.prompt}</code>
        </span>
      )}
    </div>
  );
}
