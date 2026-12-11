"use client";

/**
 * The header mark /skills and /hooks show on a first install (Pulse ISA F67): what these pages list is not a sample but the
 * skills and hooks that ship with LifeOS, so the page says so ("Ships with LifeOS") instead of a Sample tag, and offers the
 * one step that adds the reader's own. The step copies its prompt to paste into the reader's assistant; where the browser
 * blocks the clipboard, the prompt shows as selectable text instead. Drawn only while Pulse shows the template
 * (useTemplateMode), so a set-up install's pages are unchanged. With no label and prompt it draws the chip alone, for a card
 * on a page whose one setup action already stands at the top (/algorithm's shipped doctrine and versions).
 */
import { useState } from "react";
import { ClipboardCopy, PackageCheck } from "lucide-react";
import { useObserverMode } from "@/contexts/ObserverModeContext";

type CopyState = "idle" | "copied" | "manual";

export default function ShippedMark({ what, label, prompt }: {
  /** What ships, for the chip's tooltip: "skills" or "hooks". */
  what: string;
  /** The action's button text; with no label and prompt the chip draws alone. */
  label?: string;
  /** Shipped product text only: the exact prompt the action copies. */
  prompt?: string;
}) {
  const [state, setState] = useState<CopyState>("idle");
  // No setup step draws while observer mode is on (Pulse ISA ISC-1447).
  const { observerMode } = useObserverMode();
  const copy = async () => {
    if (!prompt) return;
    try {
      if (!navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(prompt);
      setState("copied");
    } catch {
      setState("manual");
    }
  };
  return (
    <span data-shipped-mark={what} className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0 max-w-full">
      <span
        title={"These " + what + " come with LifeOS. Every install starts with them."}
        className="inline-flex items-center gap-1.5 rounded-full border border-[color:var(--line-2)] px-2 py-[1px] text-[11.5px] uppercase tracking-[0.06em] font-semibold text-ash whitespace-nowrap"
      >
        <PackageCheck className="w-3 h-3 shrink-0" strokeWidth={1.8} aria-hidden />
        Ships with LifeOS
      </span>
      {label && prompt && !observerMode && <button
        type="button"
        onClick={copy}
        title={prompt}
        className="inline-flex items-center gap-1.5 pb-0.5 min-w-0 max-w-full text-left text-[12.5px] font-semibold text-bone border-b border-[color:var(--line-2)] cursor-pointer hover:text-halo hover:border-[color:var(--line-3)]"
      >
        <ClipboardCopy className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} aria-hidden />
        <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
      </button>}
      {state === "copied" && <span role="status" className="text-[12px] text-pewter">Prompt copied. Paste it into your assistant.</span>}
      {state === "manual" && (
        <span role="status" className="flex flex-col gap-1 basis-full min-w-0 text-[12px] text-pewter">
          Copy this into your assistant:
          <code className="select-all whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[color:var(--line-1)] px-2 py-1 font-mono text-[12px] text-bone">{prompt}</code>
        </span>
      )}
    </span>
  );
}
