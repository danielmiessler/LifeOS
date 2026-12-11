/**
 * The tool-failures source's sample (Pulse ISA F67): an /api/observability/tool-failures answer for an install where no
 * session has run yet, drawn as the Hooks mark on the /agents title line. Nine invented failed tool calls over the day
 * before the anchor it is given, and the summary the mark reads (nine in 24 hours, 0.4 an hour), so repeated polls answer
 * identical rows. Every command and path is invented.
 */

const FAILS: Array<[number, string, string, string]> = [
  [18, "Bash", '{"command":"bun test ./tests/onboarding.test.ts"}', "1 test failed: the welcome step expects a title"],
  [64, "Edit", '{"file_path":"src/sync/cache.ts"}', "The text to replace was not found in the file"],
  [150, "Read", '{"file_path":"notes/old-plan.md"}', "File does not exist"],
  [230, "Bash", '{"command":"bun run lint"}', "2 lint errors in src/export/client.ts"],
  [390, "WebFetch", '{"url":"https://example.com/notes-guide"}', "The page answered 404"],
  [610, "Bash", '{"command":"bun test"}', "1 test failed: dates sort in the wrong order"],
  [840, "Grep", '{"pattern":"syncQueue(","path":"src"}', "Invalid regular expression"],
  [1050, "Edit", '{"file_path":"reading/summary.md"}', "The file changed since it was read"],
  [1290, "Bash", '{"command":"bun run build"}', "Type error in src/onboarding/steps.ts"],
];

function toolFailures(anchor: Date): Record<string, unknown> {
  const events = FAILS.map(([min, tool, input, error]) => ({
    timestamp: new Date(anchor.getTime() - min * 60_000).toISOString(),
    event: "tool_failure",
    tool_name: tool,
    tool_input_preview: input,
    error,
  }));
  return { events, summary: { total: events.length, recent24h: events.length } };
}

export const routes = {
  "/api/observability/tool-failures": toolFailures,
};
