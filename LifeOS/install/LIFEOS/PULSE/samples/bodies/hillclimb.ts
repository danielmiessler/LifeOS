/**
 * The hillclimb source's sample (Pulse ISA F67): a whole /api/hillclimb answer for an install where no climb has started.
 * Two open climbs, both moving, a closed win and a plateau that was re-checked, ten hills and a dozen untested ideas: a
 * healthy example with nothing idle or owed. All on invented targets and drawn against a fixed anchor (the reader's clock
 * floored to the minute).
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const anchorOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

interface Plan {
  id: string; status: "open" | "closed" | "verified"; type: string; target: string; why: string; metric: string; direction: "higher" | "lower";
  startDaysAgo: number; spanDays: number; baseline: number; values: number[]; ceiling: number | null; budget: number | null;
  stop: { reason: string; note: string | null } | null; win: boolean;
  /** A closed climb whose result was re-checked after it stopped. */
  rechecked?: boolean;
}

const PLANS: Plan[] = [
  { id: "hc-sample-01", status: "open", type: "skill", target: "Summaries skill: shorter, sharper weekly summaries", why: "Weekly summaries run long and bury the one thing that changed.", metric: "Judge score for a sharp summary", direction: "higher",
    startDaysAgo: 6, spanDays: 5.5, baseline: 0.58, values: [0.6, 0.57, 0.64, 0.66, 0.63, 0.69, 0.71, 0.7], ceiling: 0.85, budget: 16, stop: null, win: false },
  { id: "hc-sample-02", status: "open", type: "workflow", target: "Inbox triage workflow: fewer misfiled messages", why: "One message in ten lands in the wrong queue.", metric: "Misfiled messages per hundred", direction: "lower",
    startDaysAgo: 9, spanDays: 7.5, baseline: 11.2, values: [10.8, 11.5, 9.9, 10.1, 9.4], ceiling: 4, budget: 12, stop: null, win: false },
  { id: "hc-sample-03", status: "verified", type: "prompt", target: "Recipe import prompt: keep every ingredient", why: "Imported recipes drop ingredients from long lists.", metric: "Ingredients kept", direction: "higher",
    startDaysAgo: 24, spanDays: 6, baseline: 0.81, values: [0.84, 0.83, 0.9, 0.93, 0.92, 0.96], ceiling: 0.98, budget: 10, stop: { reason: "target", note: "Reached 0.96 against a goal of 0.95; the before-and-after check held." }, win: true },
  { id: "hc-sample-04", status: "closed", type: "code", target: "Photo sorter: faster first sort", why: "The first sort of a new folder takes minutes.", metric: "Seconds to sort 1,000 photos", direction: "lower",
    startDaysAgo: 45, spanDays: 9, baseline: 212, values: [205, 198, 201, 199, 200, 198, 202], ceiling: 90, budget: 12, stop: { reason: "plateau", note: "Three rounds without a kept change; the disk read dominates." }, win: false, rechecked: true },
];

const KINDS = ["prompt", "structure", "examples", "tooling", "rule"];
const ORIGINS = ["errata", "outside idea", "past climb", "judge note"];

function climbs(at: number) {
  return PLANS.map((p) => {
    const created = at - p.startDaysAgo * DAY;
    const better = (a: number, b: number) => (p.direction === "higher" ? a > b : a < b);
    let best = p.baseline;
    const series = p.values.map((value, i) => {
      const kept = better(value, best);
      if (kept) best = value;
      return {
        n: i + 1, at: iso(created + ((i + 1) / p.values.length) * p.spanDays * DAY), value, train: Math.round((value + (p.direction === "higher" ? 0.01 : -0.3)) * 100) / 100,
        kept, kind: KINDS[i % KINDS.length]!, origin: ORIGINS[i % ORIGINS.length]!, hypothesis: `Change ${i + 1}: try a different ${KINDS[i % KINDS.length]} on the target`,
      };
    });
    const lastAt = series.length ? series[series.length - 1]!.at : iso(created);
    const idleDays = Math.floor((at - Date.parse(lastAt)) / DAY);
    const closedAt = p.status === "open" ? null : lastAt;
    return {
      id: p.id, status: p.status, lastAt, idleDays, type: p.type, target: p.target, why: p.why, metric: p.metric, direction: p.direction,
      created: iso(created), closedAt,
      baseline: p.baseline, best, noise: p.direction === "higher" ? 0.02 : 1.5, ceiling: p.ceiling,
      experiments: series.length, kept: series.filter((s) => s.kept).length, series,
      budget: p.budget ? { limit: p.budget, used: series.length, left: Math.max(0, p.budget - series.length) } : null,
      stop: p.stop, win: p.win,
      check: p.status === "verified" || p.rechecked ? "verified" : p.status === "open" ? "open" : "unchecked",
      needs: p.status !== "open" ? null : idleDays >= 14 ? `Idle ${idleDays} days: resume or close` : null,
    };
  });
}

/** [score, type, target, source, evidence]. */
const HILLS: Array<[number, string, string, string, string]> = [
  [88, "skill", "Summaries skill", "errata:skills", "Six complaints in two weeks about long summaries."],
  [81, "suite", "Writing quality suite", "assay:suites", "Pass rate fell from 0.9 to 0.7 this week."],
  [74, "rule", "Ask before sending email", "errata:v4-broken-rules", "Broken three times in the last report."],
  [69, "workflow", "Inbox triage workflow", "errata:false-pass", "Passed its check twice, then you rejected the result."],
  [63, "suite", "Recipe import suite", "assay:suites", "One case has never passed."],
  [57, "upgrade", "Shorter morning brief", "upgrades:applied-unverified", "Applied nine days ago and never measured."],
  [52, "prompt", "Photo caption prompt", "assay:residue", "Four judged misses left after the last run."],
  [46, "skill", "Weekly note tone", "errata:skills", "Two notes asked for a warmer tone."],
  [38, "skill", "Reading list skill", "errata:skills", "Two complaints about duplicate entries."],
  [31, "suite", "Calendar parsing suite", "assay:suites", "Suite has never run."],
];

function hills(at: number) {
  return HILLS.map(([score, type, target, source, evidence]) => ({ score, type, target, workflow: "climb", source, evidence, at: iso(at) })).map(({ at: _at, ...h }) => h);
}

const IDEAS: Array<[string, string, string, number]> = [
  ["hc-sample-01", "Lead every summary with the one change that matters", "structure", 0.72],
  ["hc-sample-01", "Cap each summary at five bullets", "rule", 0.64],
  ["hc-sample-01", "Show the judge two good summaries as examples", "examples", 0.58],
  ["hc-sample-01", "Drop the greeting line", "prompt", 0.41],
  ["hc-sample-02", "Read the sender's last three messages before filing", "tooling", 0.66],
  ["hc-sample-02", "Add a queue for receipts", "structure", 0.55],
  ["hc-sample-02", "Explain each queue in one sentence in the prompt", "prompt", 0.49],
  ["hc-sample-02", "File newsletters by sender, not subject", "rule", 0.37],
  ["hc-sample-04", "Read file headers only on the first pass", "tooling", 0.61],
  ["hc-sample-04", "Sort by folder date before reading photos", "structure", 0.33],
  ["hc-sample-03", "Keep quantities on the same line as the ingredient", "rule", 0.28],
  ["hc-sample-03", "Ask for the list back as a table", "structure", 0.22],
];

function status(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const cs = climbs(at);
  const byId = new Map(cs.map((c) => [c.id, c]));
  const proposals = IDEAS.map(([climb, hypothesis, kind, p], i) => {
    const c = byId.get(climb)!;
    return { climb, target: c.target, climbStatus: c.status, generation: 1 + (i % 2), id: `p${i + 1}`, hypothesis, kind, origin: ORIGINS[i % ORIGINS.length]!, p };
  }).sort((a, b) => (a.climbStatus === "open" ? 0 : 1) - (b.climbStatus === "open" ? 0 : 1) || b.p - a.p);
  const review = [
    { id: "upg-sample-01", claim: "Keep the shorter summary structure from the summaries climb as the default.", status: "recommended", created: iso(at - 2 * DAY), target: "Summaries skill" },
    { id: "upg-sample-02", claim: "Make the recipe import prompt change permanent.", status: "accepted", created: iso(at - 9 * DAY), target: "Recipe import prompt" },
    { id: "upg-sample-03", claim: "Add the receipts queue to inbox triage.", status: "recommended", created: iso(at - 4 * DAY), target: "Inbox triage workflow" },
  ];
  const list = hills(at);
  return {
    generatedAt: iso(at),
    climbs: cs,
    hills: { at: iso(at - 7 * MIN), since: iso(at - 14 * DAY), loading: false, error: null, unavailable: [], list, unverifiedUpgrades: 2 },
    ideas: { review, proposals, proposalsTotal: proposals.length },
    counts: {
      running: cs.filter((c) => c.status === "open").length, idle: cs.filter((c) => c.status === "open" && c.idleDays >= 14).length, closed: cs.filter((c) => c.status !== "open").length,
      experiments: cs.reduce((n, c) => n + c.experiments, 0), kept: cs.reduce((n, c) => n + c.kept, 0),
      wins: cs.filter((c) => c.win).length, unchecked: cs.filter((c) => c.check === "unchecked").length,
      hills: list.length, ideas: proposals.length + review.length,
    },
  };
}

export const routes = {
  "/api/hillclimb": status,
};
