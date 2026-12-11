/**
 * The velocity-workshop source's sample (Pulse ISA F67): a whole /api/velocity/workshop answer for an install whose agents
 * collector never read a transcript. A month of invented sessions with three models you prompt and four that work from a
 * brief. Every model name and figure is invented.
 *
 * Days are drawn back from the reader's own day (local midnight of `now`), so every poll on one day draws the same rows.
 * The shape is LIFEOS/TOOLS/VelocityAgents.ts agentsView over the default 30 days, and its sums hold as they do there:
 * the models' prompts plus the dropped prompts are the total, which is the daily sum, and direct plus delegated
 * agent-hours are every day's agent-hours.
 */

const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: Date) => d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
const shift = (day: string, n: number) => { const d = new Date(day + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const per = (k: number, n: number, scale = 1) => (n > 0 ? (k / n) * scale : null);

/** [model, share of the kept prompts, p90 minutes a prompt, tool calls a prompt, tool mix]. */
const MODELS: readonly [string, number, number, number, readonly [string, number][]][] = [
  ["Wren 4", 0.6, 14.5, 11.2, [["read", 38], ["edit", 22], ["bash:git", 14], ["grep", 13], ["bash:bun", 9]]],
  ["Heron 2.5", 0.28, 9.8, 7.4, [["read", 41], ["grep", 20], ["edit", 17], ["bash:bun", 12], ["web", 6]]],
  ["Finch mini", 0.12, 4.2, 3.1, [["read", 52], ["grep", 24], ["edit", 12], ["bash:git", 7], ["glob", 5]]],
];
/** [model, share of the delegated hours, runs by where they ran, p90 minutes a run, failed share]. */
const DELEGATES: readonly [string, number, readonly [string, number][], number, number][] = [
  ["Wren 4", 0.46, [["subagent", 58], ["workflow", 21]], 11.6, 0.03],
  ["Kestrel 2", 0.27, [["worker", 24], ["headless", 9]], 18.2, 0.09],
  ["Heron 2.5", 0.18, [["subagent", 31]], 7.3, 0.0],
  ["Plover", 0.09, [["codex-exec", 12]], 22.4, 0.17],
];
const DROPPED_PROMPTS = 9;

const mix = (pairs: readonly [string, number][], scale: number) => {
  const total = pairs.reduce((s, [, n]) => s + n, 0);
  return pairs.map(([tool, n]) => ({ tool, n: Math.round(n * scale), share: n / total }));
};

function workshop(now: Date): Record<string, unknown> {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const today = keyOf(midnight);
  const from = shift(today, -29);
  const generated = new Date(midnight.getTime() - 17 * 60_000).toISOString();

  // Weekdays are busy, weekends light; today is still young.
  const daily = Array.from({ length: 30 }, (_, i) => {
    const day = shift(from, i);
    const dow = new Date(day + "T12:00:00Z").getUTCDay();
    const prompts = i === 29 ? 6 : dow === 0 || dow === 6 ? 3 + (i % 4) : 14 + ((i * 7) % 11);
    const direct = r2(prompts * 0.13 + (i % 3) * 0.2);
    const delegated = r2(prompts * 0.08 + ((i * 5) % 4) * 0.25);
    return { day, prompts, agentHours: r2(direct + delegated), agentHoursDirect: direct, agentHoursDelegated: delegated };
  });
  const prompts = daily.reduce((s, d) => s + d.prompts, 0);
  const hoursDirect = daily.reduce((s, d) => s + d.agentHoursDirect, 0);
  const hoursDelegated = daily.reduce((s, d) => s + d.agentHoursDelegated, 0);
  const hours = daily.reduce((s, d) => s + d.agentHours, 0);

  const kept = prompts - DROPPED_PROMPTS;
  const shares = MODELS.map(([, share]) => Math.round(kept * share));
  shares[shares.length - 1] = kept - shares.slice(0, -1).reduce((s, n) => s + n, 0);
  const models = MODELS.map(([model, share, p90, callsPer, tools], i) => {
    const p = shares[i]!;
    const sessions = Math.max(2, Math.round(p / 7));
    const aborts = Math.round(p * 0.04), midTurn = Math.round(p * (0.09 - i * 0.02)), questions = Math.round(p * (0.05 + i * 0.01)), corrections = Math.round(p * (0.035 - i * 0.008));
    const toolCalls = Math.round(p * callsPer), toolErrors = Math.round(toolCalls * (0.021 + i * 0.006));
    const redirects = midTurn + aborts;
    return {
      model, sessions, prompts: p, aborts, abortsPer100: (100 * aborts) / p, midTurn, redirects, redirectsPer100: (100 * redirects) / p,
      questions, questionsPer100: (100 * questions) / p, corrections, correctionsPer100: (100 * corrections) / p,
      p90MinutesPerPrompt: p90, toolCallsPerPrompt: callsPer, toolCalls, toolErrors, toolErrorsPer100: per(toolErrors, toolCalls, 100),
      scriptOps: 0, scriptErrors: 0, scriptErrorsPer100: null, agentHours: hoursDirect * share, toolMix: mix(tools, toolCalls / 100),
    };
  });
  const delegates = DELEGATES.map(([model, share, sources, p90, failed]) => {
    const runs = sources.reduce((s, [, n]) => s + n, 0);
    const toolCalls = runs * 14;
    return {
      model, sources: sources.map(([kind, n]) => ({ kind, runs: n })), runs, agentHours: hoursDelegated * share, p90MinutesPerRun: p90,
      toolCallsPerRun: 14, toolErrorsPer100: per(Math.round(toolCalls * 0.03), toolCalls, 100), failedShare: failed,
      toolMix: mix([["read", 44], ["edit", 21], ["grep", 17], ["bash:bun", 11], ["write", 7]], toolCalls / 100),
    };
  });

  const sum = (k: "aborts" | "midTurn" | "questions" | "corrections" | "toolCalls" | "toolErrors") => models.reduce((s, m) => s + m[k], 0);
  const all = { sessions: models.reduce((s, m) => s + m.sessions, 0) + 1, aborts: sum("aborts"), midTurn: sum("midTurn"), questions: sum("questions"), corrections: sum("corrections"), toolCalls: sum("toolCalls"), toolErrors: sum("toolErrors") };
  const totals = {
    prompts, ...all, scriptOps: 0, scriptErrors: 0, scriptErrorsPer100: null, agentHours: hours, redirects: all.midTurn + all.aborts,
    toolErrorsPer100: per(all.toolErrors, all.toolCalls, 100), agentHoursDirect: hoursDirect, agentHoursDelegated: hoursDelegated,
    delegatedShare: per(hoursDelegated, hours), agentMinutesPerPrompt: per(hours * 60, prompts), agentMinutesPerPromptDirect: per(hoursDirect * 60, prompts),
    turnaroundP50Min: 3.4, turnaroundP90Min: 21.6,
  };

  // The months the range touches, from the same days, with commits landed on them.
  const byMonth = new Map<string, { days: number; prompts: number; hours: number; commits: number }>();
  daily.forEach((d, i) => {
    const m = d.day.slice(0, 7);
    const b = byMonth.get(m) ?? { days: 0, prompts: 0, hours: 0, commits: 0 };
    b.days++; b.prompts += d.prompts; b.hours += d.agentHours; b.commits += d.prompts > 6 ? 5 + (i % 5) : i % 2;
    byMonth.set(m, b);
  });
  const monthly = [...byMonth.entries()].map(([month, b]) => ({
    month, promptsPerDay: b.prompts / b.days, agentHoursPerDay: b.hours / b.days, commits: b.commits,
    commitsPer100Prompts: per(b.commits, b.prompts, 100), agentMinutesPerPrompt: per(b.hours * 60, b.prompts),
  }));
  // Six months of projects: started keeps climbing, kept stays near four.
  const projects = Array.from({ length: 6 }, (_, i) => {
    const d = new Date(midnight.getFullYear(), midnight.getMonth() - (5 - i), 1);
    return { month: keyOf(d).slice(0, 7), startedCumulative: 4 + i * 2 + (i > 3 ? 1 : 0), active5d: [3, 4, 3, 5, 4, 4][i]! };
  });

  return {
    available: true, generated, range: { from, to: today }, totals, models, delegates, daily, monthly, projects,
    notes: {
      coverageFrom: shift(today, -118), droppedModels: 1, droppedPrompts: DROPPED_PROMPTS, correctionsSource: "FAILURES captures",
      attribution: "session -> model that made most calls", minPrompts: 20, idleGapMinutes: 5, turnaroundMaxMinutes: 120, workerRunsFrom: shift(today, -16),
    },
  };
}

export const routes = {
  "/api/velocity/workshop": workshop,
};
