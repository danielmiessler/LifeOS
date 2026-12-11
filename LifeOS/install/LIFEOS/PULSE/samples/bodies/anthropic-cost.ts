/**
 * The anthropic-cost source's sample (Pulse ISA F67): the Performance page's subscription and spend tab for an install
 * where the cost tracker has never run. A day of hourly snapshots and an invented call-site inventory, drawn against a
 * fixed anchor (the reader's clock floored to the hour, as the tracker samples hourly). Every path is an invented example project's.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const anchorOf = (now: Date) => Math.floor(now.getTime() / HOUR) * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

/** Five-hour window use for the last 24 hourly snapshots, oldest first. */
const FIVE_HOUR = [12, 18, 24, 31, 8, 0, 0, 0, 0, 0, 0, 0, 4, 11, 19, 27, 34, 41, 22, 29, 36, 44, 18, 26];

const SITES: Array<{ file: string; line: number; classification: "bypass" | "legit" | "unknown"; reason: string }> = [
  { file: "tools/summarize.ts", line: 42, classification: "legit", reason: "Goes through the subscription helper." },
  { file: "tools/inbox-triage.ts", line: 88, classification: "legit", reason: "Goes through the subscription helper." },
  { file: "tools/caption.ts", line: 17, classification: "legit", reason: "Goes through the subscription helper." },
  { file: "tools/weekly-review.ts", line: 130, classification: "legit", reason: "Goes through the subscription helper." },
  { file: "tools/notes-tagger.ts", line: 64, classification: "legit", reason: "Goes through the subscription helper." },
  { file: "tools/recipe-import.ts", line: 23, classification: "unknown", reason: "Calls a client the scan could not trace." },
  { file: "scratch/try-api.ts", line: 9, classification: "bypass", reason: "Builds its own API client with a key, so it is billed to the API." },
  { file: "tools/photo-labels.ts", line: 51, classification: "legit", reason: "Goes through the subscription helper." },
];

function snapshot(ts: number, five: number, i: number) {
  const bypass = SITES.filter((s) => s.classification === "bypass").length;
  const legit = SITES.filter((s) => s.classification === "legit").length;
  return {
    ts: iso(ts),
    subscription: { five_hour_pct: five, seven_day_pct: 38 + Math.floor(i / 6) },
    api_spend: { month_used_usd: 3.4 + i * 0.02, source: "admin_api" },
    call_sites: { total: SITES.length, bypass, legit, new_since_baseline: i > 20 ? ["scratch/try-api.ts:9 bypass"] : [] },
    alerts: i > 20 ? ["A new call site bypasses the subscription: scratch/try-api.ts:9"] : [],
  };
}

function ledger(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const history = FIVE_HOUR.map((five, i) => snapshot(at - (FIVE_HOUR.length - 1 - i) * HOUR, five, i));
  return {
    current: history[history.length - 1],
    history,
    total_entries: 412,
    sites: SITES,
    baseline_updated: iso(at - 9 * 24 * HOUR),
  };
}

export const routes = {
  "/api/performance/anthropic-cost": ledger,
};
