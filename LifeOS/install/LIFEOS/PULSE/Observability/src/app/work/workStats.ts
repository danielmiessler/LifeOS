// The State of work numbers and the Backlog filters they open share one
// definition each, so a clicked number always opens exactly the issues it
// counted (Pulse ISA ISC-553).

export interface StatIssue {
  state: string;
  labels: string[];
}

export type StatTone = "plain" | "warn" | "err";

export interface StatDef {
  key: string;
  label: string;
  group: "status" | "priority";
  tone: StatTone;
  test: (labels: string[]) => boolean;
}

const has = (labels: string[], l: string) => labels.some((x) => x.toLowerCase() === l.toLowerCase());
const status = (labels: string[]) => labels.find((x) => /^Status:/i.test(x))?.slice(7).toLowerCase() ?? null;

export function priorityRank(labels: string[]): number {
  for (const l of labels) {
    const m = l.match(/^Priority:P([0-3])$/i) || l.match(/^P([0-3])\b/i);
    if (m) return parseInt(m[1], 10);
  }
  return 4;
}

// Halo has two accents: flare marks the true alarms (Blocked, P0) and every
// other count reads plain halo, so amber never becomes a third accent.
export const STATS: StatDef[] = [
  { key: "triage", label: "Triage / no status", group: "status", tone: "plain", test: (l) => { const s = status(l); return s === null || s === "needs-triage"; } },
  { key: "queued", label: "Queued", group: "status", tone: "plain", test: (l) => status(l) === "queued" },
  { key: "ready", label: "Ready", group: "status", tone: "plain", test: (l) => status(l) === "ready" },
  { key: "blocked", label: "Blocked", group: "status", tone: "err", test: (l) => status(l) === "blocked" },
  { key: "in-progress", label: "In progress", group: "status", tone: "plain", test: (l) => status(l) === "in-progress" },
  { key: "review", label: "In review", group: "status", tone: "plain", test: (l) => status(l) === "in-review" },
  { key: "p0", label: "P0 · Urgent", group: "priority", tone: "err", test: (l) => priorityRank(l) === 0 },
  { key: "p1", label: "P1 · High", group: "priority", tone: "plain", test: (l) => priorityRank(l) === 1 },
  { key: "p2", label: "P2 · Medium", group: "priority", tone: "plain", test: (l) => priorityRank(l) === 2 },
  { key: "p3", label: "P3 · Low", group: "priority", tone: "plain", test: (l) => priorityRank(l) === 3 },
  { key: "unprioritized", label: "Unprioritized", group: "priority", tone: "plain", test: (l) => priorityRank(l) === 4 },
  { key: "stale", label: "Stale", group: "priority", tone: "plain", test: (l) => has(l, "stale") },
];

/** A priority code's word, so a card or a count never shows a bare "P0" to a reader who has not met the scale. */
export const PRIORITY_WORD: Record<string, string> = { P0: "Urgent", P1: "High", P2: "Medium", P3: "Low" };

export const isOpen = (i: StatIssue) => !/closed/i.test(i.state);

export function statByKey(key: string | null): StatDef | null {
  return key ? STATS.find((s) => s.key === key) ?? null : null;
}

export function countStat(items: StatIssue[], s: StatDef): number {
  return items.filter((i) => isOpen(i) && s.test(i.labels || [])).length;
}
