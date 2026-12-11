/**
 * The lanes source's sample (Pulse ISA F67): a whole /api/ideal-state/lanes answer for an install with no lanes file. The
 * four lanes the Loop reports, each with its job, its one number and the invented workflows in it, run times drawn against
 * the anchor the dashboard passes in. Every name and number is invented.
 */

const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();

type Tone = "ok" | "warn" | "err" | "neutral";

/** [id, title, job, measure as [value, detail, tone], workflows as [name, hours ago or null, status or null]]. */
const LANES: Array<[string, string, string, [string, string, Tone], Array<[string, number | null, string | null]>]> = [
  ["current", "Current state", "Keeps what is true now fresh: health, money, work, home.",
    ["Refreshed 3 h ago", "The snapshot every page and the statusline read.", "ok"],
    [["state-snapshot-hourly", 3, "succeeded"], ["health-sync-daily", 9, "succeeded"], ["money-sync-daily", 15, "succeeded"], ["home-sync-daily", null, null]]],
  ["ideal", "Ideal state", "Keeps what you want written down, and proposes changes for your yes.",
    ["4 waiting for your yes", "Proposed changes to your ideal state.", "neutral"],
    [["goals-review-weekly", 70, "succeeded"], ["proposals-daily", 11, "succeeded"]]],
  ["closing", "Closing gaps", "Picks the next move for each gap and checks later whether it worked.",
    ["5 moved, 2 unchanged", "Moves re-measured after their window, last 14 days. Nudges are in shadow (recorded, not sent).", "ok"],
    [["next-move-daily", 7, "succeeded"], ["move-recheck-daily", 13, "failed"]]],
  ["phone", "Your phone", "Decides what reaches you and when, inside one daily budget.",
    ["3 texts in the last 24 h", "Routine texts share a daily budget of 5; sources on their own lane sit outside it. Nothing held waiting.", "neutral"],
    [["morning-digest", 5, "succeeded"], ["alert-tick", 1, "succeeded"]]],
];

function lanes(now: Date): Record<string, unknown> {
  const at = now.getTime();
  return {
    configured: true,
    generated: iso(at),
    lanes: LANES.map(([id, title, job, [value, detail, tone], workflows]) => ({
      id, title, job, measure: { value, detail, tone },
      workflows: workflows.map(([name, hours, status]) => ({ name, last: hours === null ? null : iso(at - hours * H), status })),
    })),
    unavailable: [],
  };
}

export const routes = {
  "/api/ideal-state/lanes": lanes,
};
