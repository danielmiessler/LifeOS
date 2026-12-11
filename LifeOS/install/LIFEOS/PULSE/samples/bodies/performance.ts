/**
 * The performance source's sample (Pulse ISA F67): the Cost and Failures tabs for an install where no session cost and
 * no tool call has been recorded yet. A month of invented sessions over three generic model tiers and a week of tool
 * calls, drawn against a fixed anchor (the reader's clock floored to the minute). Projects and session ids are invented.
 */

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const anchorOf = (now: Date) => Math.floor(now.getTime() / MIN) * MIN;
const iso = (ms: number) => new Date(ms).toISOString();
const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const cents = (n: number) => Math.round(n * 100) / 100;

/** Daily spend for the last 30 days, oldest first: weekday work, quieter weekends, one heavy build day. */
const DAILY = [4.1, 6.8, 5.2, 7.9, 3.1, 1.2, 0.8, 5.6, 8.4, 6.1, 12.7, 5.9, 1.6, 0.9, 6.3, 7.2, 5.5, 8.8, 4.4, 1.4, 1.1, 6.9, 9.6, 7.3, 6.4, 5.1, 2.0, 1.3, 7.7, 4.6];
/** [model, share of spend, cost per session]. */
const MODELS: Array<[string, number, number]> = [["model-large", 0.62, 2.9], ["model-medium", 0.3, 0.95], ["model-small", 0.08, 0.18]];
const PROJECTS = ["notes-app", "garden-planner", "recipe-box", "photo-sorter", "budget-sheet", "reading-list", "home-wiki"];

function cost(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const totalCost = cents(DAILY.reduce((n, d) => n + d, 0));
  const byModel = MODELS.map(([model, share, per]) => {
    const c = cents(totalCost * share);
    const sessions = Math.max(1, Math.round(c / per));
    return { model, cost: c, sessions, tokens: Math.round(c * 410_000) };
  });
  const totalSessions = byModel.reduce((n, m) => n + m.sessions, 0);
  const totalTokens = byModel.reduce((n, m) => n + m.tokens, 0);
  const topSessions = Array.from({ length: 15 }, (_, i) => {
    const model = i % 4 === 3 ? "model-medium" : "model-large";
    const costTotal = cents(9.4 - i * 0.52);
    const last = at - (i * 1.7 + 0.3) * DAY;
    return {
      sessionId: `sample-session-${String(i + 1).padStart(2, "0")}`,
      project: PROJECTS[i % PROJECTS.length],
      primaryModel: model,
      messageCount: 180 - i * 9,
      costTotal,
      totalTokens: Math.round(costTotal * 430_000),
      firstTimestamp: iso(last - (2 + (i % 3)) * 60 * MIN),
      lastTimestamp: iso(last),
    };
  });
  return {
    days: 30,
    totalSessions,
    totalCost,
    totalTokens,
    avgCostPerSession: cents(totalCost / totalSessions),
    costBreakdown: { input: cents(totalCost * 0.14), output: cents(totalCost * 0.31), cacheWrite: cents(totalCost * 0.22), cacheRead: cents(totalCost * 0.33) },
    byModel,
    dailyCosts: DAILY.map((c, i) => ({ day: dayKey(at - (DAILY.length - 1 - i) * DAY), cost: c })),
    topSessions,
  };
}

/** [tool, calls, failures] over the last seven days. */
const TOOLS: Array<[string, number, number]> = [
  ["Bash", 2140, 96], ["Edit", 1610, 41], ["Read", 3920, 22], ["Grep", 1180, 9], ["Write", 420, 6],
  ["WebFetch", 160, 14], ["Glob", 610, 2], ["Task", 140, 3], ["WebSearch", 95, 1], ["TodoWrite", 230, 0],
];
/** [calls, failures] per day, oldest first. */
const WEEK: Array<[number, number]> = [[1490, 31], [1720, 28], [1380, 22], [610, 9], [420, 6], [2010, 54], [1215, 44]];

function failures(now: Date): Record<string, unknown> {
  const at = anchorOf(now);
  const totalCalls = TOOLS.reduce((n, t) => n + t[1], 0);
  const totalFailures = TOOLS.reduce((n, t) => n + t[2], 0);
  const rate = (f: number, c: number) => (c > 0 ? Math.round((f / c) * 10000) / 100 : 0);
  return {
    days: 7,
    totalFailures,
    totalCalls,
    overallRate: rate(totalFailures, totalCalls),
    byTool: TOOLS.map(([tool, calls, f]) => ({ tool, failures: f, calls, failureRate: rate(f, calls) })).sort((a, b) => b.failures - a.failures),
    trend: WEEK.map(([total, f], i) => ({ day: dayKey(at - (WEEK.length - 1 - i) * DAY), failures: f, total, rate: rate(f, total) })),
  };
}

export const routes = {
  "/api/performance/cost": cost,
  "/api/performance/failures": failures,
};
