"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Sprout, GitCommitHorizontal, GitPullRequest, Bot, type LucideIcon } from "lucide-react";
import { VIEW_ACCENT, tint } from "./velocityMarks";
import SampleStrip from "@/components/SampleStrip";
import { sampleOf, type SampleTag } from "@/lib/samples";

/**
 * Pieces every Velocity view shares: the range list, the month-day formatters, the range kept in
 * `?range=` (clean path URLs, never a hash), and the four-entry view switch.
 */

export const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
export const fmt = (day: string) => `${MONTHS[+day.slice(5, 7) - 1]} ${+day.slice(8, 10)}`;
/** Range label: month-day when both ends fall in the current year, else month-day-year on both ends. */
export const fmtRange = (from: string, to: string) => { const y = String(new Date().getFullYear()); const sameYear = from.slice(0, 4) === y && to.slice(0, 4) === y; const f = (d: string) => sameYear ? fmt(d) : `${fmt(d)}, ${d.slice(0, 4)}`; return `${f(from)} – ${f(to)}`; };
export const RANGES = [["7d", "7 days"], ["14d", "14 days"], ["30d", "30 days"], ["90d", "90 days"], ["ytd", "Year to date"], ["2y", "2 years"], ["3y", "3 years"], ["4y", "4 years"], ["5y", "5 years"], ["10y", "10 years"], ["all", "All"]] as const;
export const DEFAULT_RANGE = "30d";

export type View = "deeds" | "commits" | "prs" | "workshop";
/** Deeds first: it is the view the bare `/velocity` path opens. */
export const VIEWS: { id: View; label: string; href: string; icon: LucideIcon; blurb: string }[] = [
  { id: "deeds", label: "Deeds", href: "/velocity", icon: Sprout, blurb: "what the products gained" },
  { id: "commits", label: "Commits", href: "/velocity/commits", icon: GitCommitHorizontal, blurb: "activity on main" },
  { id: "prs", label: "PRs", href: "/velocity/prs", icon: GitPullRequest, blurb: "pull requests merged" },
  { id: "workshop", label: "Workshop", href: "/velocity/workshop", icon: Bot, blurb: "what a prompt buys" },
];

/** The range named in the URL, or the default. Safe on the server (returns the default). */
export function readRange(): string {
  if (typeof window === "undefined") return DEFAULT_RANGE;
  try {
    const r = new URLSearchParams(window.location.search).get("range");
    return r && RANGES.some(([id]) => id === r) ? r : DEFAULT_RANGE;
  } catch { return DEFAULT_RANGE; }
}

/**
 * Range state read from `?range=` on mount and written back on every change, so a reload and the view switch keep it.
 * The first render always uses the default (it is what the static export was built with); `ready` flips once the URL has been read,
 * and every fetch waits for it so no view queries a range it is about to replace.
 */
export function useRange(): [string, (r: string) => void, boolean] {
  const [range, setRange] = useState<string>(DEFAULT_RANGE);
  const [ready, setReady] = useState(false);
  useEffect(() => { setRange(readRange()); setReady(true); }, []);
  useEffect(() => {
    if (!ready) return;
    try {
      const u = new URL(window.location.href);
      if (range === DEFAULT_RANGE) u.searchParams.delete("range"); else u.searchParams.set("range", range);
      const next = u.pathname + u.search;
      if (next !== window.location.pathname + window.location.search) window.history.replaceState(window.history.state, "", next);
    } catch { /* the URL is a convenience, the state still holds */ }
  }, [range, ready]);
  return [range, setRange, ready];
}

/** Four entries, one per view, each in its own accent with its icon and a few words; each carries the selected range to the next view. */
export function ViewSwitch({ view, range }: { view: View; range: string }) {
  const router = useRouter();
  const go = (href: string) => router.push(range === DEFAULT_RANGE ? href : `${href}?range=${encodeURIComponent(range)}`);
  return (
    <div className="mt-5 grid grid-cols-2 lg:grid-cols-4 gap-2 min-w-0" role="tablist" aria-label="Velocity view" data-testid="velocity-view-switch">
      {VIEWS.map((v) => {
        const on = view === v.id, c = VIEW_ACCENT[v.id], Icon = v.icon;
        return (
          <button key={v.id} type="button" role="tab" aria-selected={on} data-view-id={v.id} onClick={() => !on && go(v.href)}
            className={"flex items-center gap-2.5 rounded-lg px-3 py-2 text-left min-w-0 transition-[filter] hover:brightness-110 " + (on ? "" : "opacity-80 hover:opacity-100")}
            style={{ backgroundColor: "color-mix(in srgb, var(--abyss) 86%, transparent)", backgroundImage: on ? "linear-gradient(140deg, " + tint(c, 20) + ", " + tint(c, 5) + ")" : "linear-gradient(" + tint("var(--ash)", 5) + ", " + tint("var(--ash)", 5) + ")", boxShadow: "inset 0 0 0 1px " + (on ? tint(c, 48) : "var(--line-1)") }}>
            <span className="inline-flex items-center justify-center w-8 h-8 rounded-md shrink-0" style={{ background: tint(c, on ? 24 : 12), color: c }}>
              <Icon className="w-4 h-4" strokeWidth={1.8} />
            </span>
            <span className="flex flex-col min-w-0">
              <span className={"text-[15px] leading-tight " + (on ? "font-bold text-halo" : "font-semibold text-bone")}>{v.label}</span>
              <span className="text-[12px] text-pewter leading-snug">{v.blurb}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** What each view's sample stands in for, in one plain sentence beside its mark. */
const SAMPLE_NOTE: Record<string, string> = {
  "velocity-deeds": "Eight invented repos and a month of their caps, fixes and tends, to show what this view counts from your own commits.",
  "velocity-workshop": "An invented month of assistant sessions, to show what this view reads from your own.",
  velocity: "An invented month of commits across invented repos, to show what this view counts from your own.",
};

/**
 * The Sample notice under the view switch (Pulse ISA F67): drawn only while the view's answer is a shipped sample, so the
 * reader sees at once that none of it is theirs and has the one action that makes it theirs, on its own strip rather than
 * lost beside the header's figures. Nothing with their own data.
 */
export function SampleRow({ sample, commitsHref }: { sample: SampleTag | null; commitsHref?: string }) {
  if (!sample) return null;
  return (
    <div className="mt-4 min-w-0" data-velocity-sample={sample.source}>
      <SampleStrip sample={sample} note={SAMPLE_NOTE[sample.source] ?? "Invented sample figures, to show what this view will hold. None of it is yours."} />
      {/* Deeds is the default view even before it is set up; when the reader's own commits are already counted, the
          setup note sends them to the view that has their data (public issue #3306). */}
      {commitsHref && sample.source === "velocity-deeds" && (
        <p data-velocity-commits-ready="" className="mt-2 text-[13.5px] leading-snug text-ash">
          Your own commits are already counted: <Link href={commitsHref} className="font-semibold text-halo underline underline-offset-4">the Commits tab</Link> shows them now.
        </p>
      )}
    </div>
  );
}

/** True when the Commits view's answer is the reader's own counted commits, not a shipped sample or a not-yet-counted state. */
export function commitsCounted(meta: { available?: boolean } | null | undefined): boolean {
  return meta?.available === true && !sampleOf(meta);
}

/** The Commits view's address, carrying the chosen range as the view switch does. */
export function commitsHref(range: string): string {
  return range === DEFAULT_RANGE ? "/velocity/commits" : `/velocity/commits?range=${encodeURIComponent(range)}`;
}

/** The one range bar the Deeds and PRs views share; Commits keeps its own filter bar and uses the same RANGES. */
export function RangeBar({ range, onChange, label }: { range: string; onChange: (r: string) => void; label?: string }) {
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0" data-testid="velocity-filters">
      <RangePills range={range} onChange={onChange} />
      {label && <span className="ml-auto font-mono text-[12.5px] text-ash" data-testid="velocity-range">{label}</span>}
    </div>
  );
}

/** The ranges as a row of pills, the chosen one lit on the hand. */
export function RangePills({ range, onChange }: { range: string; onChange: (r: string) => void }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Range">
      {RANGES.map(([id, l]) => {
        const on = range === id;
        return (
          <button key={id} type="button" onClick={() => onChange(id)} data-range-id={id} aria-pressed={on}
            className={"rounded-full px-2.5 py-1 text-[12.5px] whitespace-nowrap transition-colors " + (on ? "font-bold text-hand" : "font-semibold text-ash hover:text-halo")}
            style={{ background: on ? tint("var(--hand)", 14) : tint("var(--ash)", 6), boxShadow: "inset 0 0 0 1px " + (on ? tint("var(--hand)", 45) : "var(--line-1)") }}>
            {l}
          </button>
        );
      })}
    </div>
  );
}
