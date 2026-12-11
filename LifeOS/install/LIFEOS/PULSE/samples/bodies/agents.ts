/**
 * The agents source's sample (Pulse ISA F67): an /api/events/recent answer for an install where no session has run yet.
 * Two invented sessions and their subagents, working over the quarter hour before the anchor it is given. The dashboard
 * fixes that anchor once per page load, so every poll answers the same 26 rows with the same timestamps and the Activity
 * lanes draw as a live afternoon would without piling up. Every id, title, path and command is invented.
 */

const MAIN = "5a3f1e00-0000-4000-8000-000000000001";
const SIDE = "5a3f1e00-0000-4000-8000-000000000002";

const actor = (key: string, kind: "session" | "subagent", sessionId: string, agentId: string | null, name: string, title: string | null, agentType: string | null) =>
  ({ key, kind, sessionId, sessionKey: `s:${sessionId}`, agentId, name, title, agentType, model: null });

type Actor = ReturnType<typeof actor>;

const ACTORS: Record<string, Actor> = {
  [`s:${MAIN}`]: actor(`s:${MAIN}`, "session", MAIN, null, "Plan the first release", "Plan the first release", null),
  [`a:${MAIN}:sample-explore-01`]: actor(`a:${MAIN}:sample-explore-01`, "subagent", MAIN, "sample-explore-01", "Map the project files", "Map the project files", "Explore"),
  [`a:${MAIN}:sample-build-02`]: actor(`a:${MAIN}:sample-build-02`, "subagent", MAIN, "sample-build-02", "Write the onboarding page", "Write the onboarding page", "general-purpose"),
  [`s:${SIDE}`]: actor(`s:${SIDE}`, "session", SIDE, null, "Tidy the reading notes", "Tidy the reading notes", null),
};

/** [seconds ago, actor key, tool, input preview, failed]: newest last. */
const CALLS: Array<[number, string, string, string, boolean]> = [
  [840, `s:${MAIN}`, "Read", '{"file_path":"notes/release-plan.md"}', false],
  [810, `s:${MAIN}`, "Grep", '{"pattern":"TODO","path":"src"}', false],
  [780, `s:${MAIN}`, "Task", '{"description":"Map the project files"}', false],
  [760, `a:${MAIN}:sample-explore-01`, "Glob", '{"pattern":"src/**/*.ts"}', false],
  [740, `a:${MAIN}:sample-explore-01`, "Read", '{"file_path":"src/app.ts"}', false],
  [720, `a:${MAIN}:sample-explore-01`, "Read", '{"file_path":"src/routes.ts"}', false],
  [690, `a:${MAIN}:sample-explore-01`, "Grep", '{"pattern":"export function","path":"src"}', false],
  [660, `s:${SIDE}`, "Read", '{"file_path":"notes/reading.md"}', false],
  [640, `s:${SIDE}`, "Edit", '{"file_path":"notes/reading.md"}', false],
  [600, `s:${MAIN}`, "Task", '{"description":"Write the onboarding page"}', false],
  [585, `a:${MAIN}:sample-build-02`, "Read", '{"file_path":"src/onboarding.tsx"}', false],
  [560, `a:${MAIN}:sample-build-02`, "Edit", '{"file_path":"src/onboarding.tsx"}', false],
  [530, `a:${MAIN}:sample-build-02`, "Bash", '{"command":"bun test ./tests/onboarding.test.ts"}', false],
  [500, `a:${MAIN}:sample-build-02`, "Edit", '{"file_path":"src/onboarding.tsx"}', false],
  [470, `a:${MAIN}:sample-build-02`, "Bash", '{"command":"bun test ./tests/onboarding.test.ts"}', false],
  [430, `s:${SIDE}`, "WebSearch", '{"query":"note-taking methods for long books"}', false],
  [400, `s:${SIDE}`, "Write", '{"file_path":"notes/reading-summary.md"}', false],
  [360, `s:${MAIN}`, "Read", '{"file_path":"src/onboarding.tsx"}', false],
  [320, `s:${MAIN}`, "Bash", '{"command":"bun run build"}', false],
  [280, `a:${MAIN}:sample-explore-01`, "Read", '{"file_path":"README.md"}', false],
  [240, `s:${MAIN}`, "Edit", '{"file_path":"notes/release-plan.md"}', false],
  [200, `s:${SIDE}`, "Read", '{"file_path":"notes/reading-summary.md"}', false],
  [150, `a:${MAIN}:sample-build-02`, "Edit", '{"file_path":"src/styles.css"}', false],
  [110, `a:${MAIN}:sample-build-02`, "Bash", '{"command":"bun run lint"}', false],
  [70, `s:${MAIN}`, "Read", '{"file_path":"src/onboarding.tsx"}', false],
  [30, `s:${MAIN}`, "Bash", '{"command":"git status"}', false],
];

function recent(anchor: Date): Record<string, unknown> {
  const events = CALLS.map(([ago, key, tool, preview, failed]) => {
    const a = ACTORS[key]!;
    return {
      timestamp: new Date(anchor.getTime() - ago * 1000).toISOString(),
      session_id: a.sessionId,
      source: failed ? "tool-failure" : "tool-activity",
      type: failed ? "tool_failure" : "tool_use",
      tool_name: tool,
      tool_input_preview: preview,
      ...(a.agentId ? { agent_id: a.agentId, agent_type: a.agentType } : {}),
      ...(failed ? { error: "1 test failed: the welcome step expects a title" } : {}),
      actor: key,
      kind: failed ? "failure" : "tool",
      outcome: failed ? "failed" : "ok",
    };
  });
  return { events: events.reverse(), actors: ACTORS };
}

export const routes = {
  "/api/events/recent": recent,
};
