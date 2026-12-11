/**
 * The capabilities source's sample (Pulse ISA F67): an /api/capabilities answer for an install where no session has run
 * yet, drawn by the capability strip on the /agents tab line. An afternoon's invented use: skills, agent dispatches,
 * same-second bursts, a workflow, web reads and one MCP server, with the newest use minutes before the anchor it is
 * given, so repeated polls answer identical counts. The route's window is a query, so every window draws this one hour.
 */

const MIN = 60_000;

function capabilities(anchor: Date): Record<string, unknown> {
  const t = anchor.getTime();
  const buckets = [3, 5, 2, 0, 4, 8, 11, 6, 9, 14, 7, 5, 12, 18, 15, 9, 6, 10, 13, 21, 17, 12, 8, 11, 16, 19, 14, 9, 12, 7];
  const toolCalls = buckets.reduce((s, n) => s + n, 0);
  const skills = [
    { name: "Research", count: 4 },
    { name: "Writing", count: 3 },
    { name: "Visualize", count: 2 },
    { name: "Telos", count: 1 },
  ];
  return {
    generated_at: new Date(t).toISOString(),
    window_minutes: 60,
    oldest_event_parsed: new Date(t - 59 * MIN).toISOString(),
    totals: {
      tool_calls: toolCalls,
      sessions: 3,
      skills: skills.reduce((s, x) => s + x.count, 0),
      agent_dispatches: 6,
      workflow_runs: 1,
      send_messages: 7,
      tool_searches: 2,
      web_searches: 5,
      web_fetches: 4,
    },
    skills,
    agents: {
      dispatches: 6,
      models: { "claude-sonnet-5-5": 4, "claude-haiku-5": 2 },
      types: { Explore: 2, "general-purpose": 4 },
      fanouts: 1,
      max_fanout: 3,
    },
    parallel: { bursts: 9, max_width: 4 },
    mcp: [{ server: "calendar", count: 3 }],
    tools: [
      { name: "Read", count: 92 },
      { name: "Edit", count: 61 },
      { name: "Bash", count: 48 },
      { name: "Grep", count: 37 },
      { name: "Write", count: 22 },
      { name: "Glob", count: 18 },
      { name: "Skill", count: 10 },
      { name: "SendMessage", count: 7 },
      { name: "Agent", count: 6 },
      { name: "WebSearch", count: 5 },
      { name: "WebFetch", count: 4 },
      { name: "mcp__calendar__list_events", count: 3 },
    ],
    last_used: {
      tool_call: t - 1 * MIN,
      agents: t - 3 * MIN,
      skills: t - 6 * MIN,
      send_messages: t - 9 * MIN,
      web: t - 14 * MIN,
      mcp: t - 22 * MIN,
      workflow: t - 41 * MIN,
    },
    series: { buckets, bucket_minutes: 2 },
  };
}

export const routes = {
  "/api/capabilities": capabilities,
};
