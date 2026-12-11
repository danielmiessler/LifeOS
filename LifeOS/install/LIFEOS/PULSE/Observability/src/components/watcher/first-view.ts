/**
 * The watcher page's first view before Vigil's first tick (Pulse ISA F67, Decisions 2026-12-06 14:20): which checks draw a
 * sample reading, how many of each kind there are, and the line the page leads with. Pure; /watcher draws them.
 */
import { countWord } from "@/lib/count-words";

export type CheckState = "ok" | "watch" | "bad" | "unknown";
/** `sampled`: a first view's reading from the vigil sample, standing in for one no watcher has made yet. */
export interface Check { name: string; state: CheckState; readout: string; detail: string; sampled?: boolean }
export interface Area { key: string; title: string; state: CheckState; summary: string; checks: Check[] }
export type SampleReading = { readout: string; detail: string; judged?: boolean };

/**
 * A first view's areas: each check with no reading yet, or one that judges the sampled findings, takes the sample's
 * healthy reading and is marked `sampled`; every other check keeps the machine's own reading. Pure.
 */
export function firstViewAreas(areas: readonly Area[], sample: Readonly<Record<string, SampleReading>>): Area[] {
  return areas.map((a) => ({
    ...a,
    checks: a.checks.map((c) => {
      const s = sample[c.name];
      return s && (c.state === "unknown" || s.judged) ? { ...c, state: "ok" as const, readout: s.readout, detail: s.detail, sampled: true } : c;
    }),
  }));
}

/** A first view's three kinds of check: read live from this machine, a sample reading, and still waiting for a first run. Pure. */
export function firstViewCounts(areas: readonly Area[]): { live: number; sampled: number; waiting: number } {
  const all = areas.flatMap((a) => a.checks);
  const sampled = all.filter((c) => c.sampled).length, waiting = all.filter((c) => !c.sampled && c.state === "unknown").length;
  return { live: all.length - sampled - waiting, sampled, waiting };
}

/**
 * The line a first view leads with: how many checks read this machine live, and how many draw sample readings until the
 * watchers run. Nothing in it judges a reading. Pure.
 */
export function firstRunLine(n: { live: number; sampled: number; waiting: number }): { lead: string; then: string } {
  const rest = n.sampled ? `${countWord(n.sampled, "check")} ${n.sampled === 1 ? "shows a sample reading" : "show sample readings"} until the watchers run` : "";
  const wait = n.waiting ? `${countWord(n.waiting, "check")} ${n.waiting === 1 ? "is" : "are"} read on their first run` : "";
  return {
    lead: `Getting to know this machine: ${countWord(n.live, "check")} read live just now`,
    then: [rest, wait].filter(Boolean).join("; ") + (rest || wait ? ". " : "") + "Nothing is judged before the watchers' first run.",
  };
}

