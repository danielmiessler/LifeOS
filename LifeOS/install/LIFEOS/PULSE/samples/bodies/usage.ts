/**
 * The usage source's sample (Pulse ISA F67): whole /api/usage/summary, /trend, /models and /overage answers for an
 * install whose usage was never tracked. Thirty invented days of assistant use ending on the reader's today, priced at
 * list rates, a model mix, the subscription windows, and an emergency API lane with a few billed calls. The daily
 * series is fixed, so every poll draws the same page; the trend route's range is not passed to a sample, so its weekly
 * and monthly views draw these days too. No account, session or figure is anyone's.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Cost in dollars per day at list prices, oldest first; tokens and messages follow from it. */
const COST = [38, 52, 61, 44, 18, 12, 47, 66, 72, 58, 49, 21, 15, 54, 69, 81, 63, 57, 24, 17, 59, 74, 88, 70, 62, 26, 19, 65, 79, 46];

function days(now: Date) {
  return COST.map((costUsd, i) => {
    const d = new Date(now);
    d.setDate(d.getDate() - (COST.length - 1 - i));
    return { label: dayKey(d), costUsd, totalTokens: Math.round(costUsd * 186_000), messages: Math.round(costUsd * 9.4) };
  });
}

const sum = (rows: Array<{ costUsd: number; totalTokens: number; messages: number }>) => ({
  totalTokens: rows.reduce((n, r) => n + r.totalTokens, 0),
  costUsd: Math.round(rows.reduce((n, r) => n + r.costUsd, 0) * 100) / 100,
  messages: rows.reduce((n, r) => n + r.messages, 0),
});

function summary(now: Date): Record<string, unknown> {
  const d = days(now);
  return {
    ts: new Date(now.getTime() - 3 * 60_000).toISOString(),
    subscription: { fiveHourPct: 34, sevenDayPct: 52 },
    monthUsedUsd: 41.2,
    monthUsedSource: "admin cost report",
    today: sum(d.slice(-1)),
    week: sum(d.slice(-7)),
    month: sum(d),
    hasDaily: true,
    daysTracked: d.length,
  };
}

function trend(now: Date): Record<string, unknown> {
  return { range: "daily", points: days(now) };
}

/** [model, share of messages, share of cost]. */
const MIX: Array<[string, number, number]> = [
  ["claude-opus", 0.31, 0.58],
  ["claude-sonnet", 0.44, 0.31],
  ["claude-haiku", 0.17, 0.03],
  ["gpt-codex", 0.08, 0.08],
];

function models(now: Date): Record<string, unknown> {
  const t = sum(days(now));
  return {
    window: "all",
    models: MIX.map(([model, msgShare, costShare]) => ({
      model,
      messages: Math.round(t.messages * msgShare),
      totalTokens: Math.round(t.totalTokens * (msgShare * 0.6 + costShare * 0.4)),
      costUsd: Math.round(t.costUsd * costShare * 100) / 100,
      pct: Math.round(msgShare * 1000) / 10,
    })),
  };
}

function overage(now: Date): Record<string, unknown> {
  const at = (hours: number) => new Date(now.getTime() - hours * 3_600_000).toISOString();
  const recent = [
    { ts: at(5), vendor: "anthropic", lane: "research", model: "claude-sonnet", inputTokens: 48_200, outputTokens: 6_100, costUsd: 0.24 },
    { ts: at(29), vendor: "openai", lane: "review", model: "gpt-codex", inputTokens: 91_400, outputTokens: 12_800, costUsd: 0.61 },
    { ts: at(76), vendor: "anthropic", lane: "build", model: "claude-opus", inputTokens: 122_000, outputTokens: 18_400, costUsd: 3.21 },
  ];
  return {
    month: `${now.getFullYear()}-${pad(now.getMonth() + 1)}`,
    ceilingUsd: 50,
    spentUsd: 14.86,
    remainingUsd: 35.14,
    byVendor: [
      { vendor: "anthropic", lane: "build", model: "claude-opus", calls: 4, inputTokens: 402_000, outputTokens: 61_300, costUsd: 10.92 },
      { vendor: "anthropic", lane: "research", model: "claude-sonnet", calls: 7, inputTokens: 288_500, outputTokens: 33_900, costUsd: 1.81 },
      { vendor: "openai", lane: "review", model: "gpt-codex", calls: 3, inputTokens: 244_100, outputTokens: 30_200, costUsd: 2.13 },
    ],
    armed: { armed: false },
    recent,
    updated: at(1),
    ceilingDefault: false,
    ceilingClosed: false,
  };
}

export const routes = {
  "/api/usage/summary": summary,
  "/api/usage/trend": trend,
  "/api/usage/models": models,
  "/api/usage/overage": overage,
};
