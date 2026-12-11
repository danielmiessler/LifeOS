/**
 * The projects source's sample (Pulse ISA F67): a whole /api/life/work answer for an install whose projects file holds
 * only the shipped template row. The three invented projects the telos sample's person is working on, each marked as
 * moving, so /life's Work card counts what /telos counts. No project, path or address is anyone's.
 */

function work(): Record<string, unknown> {
  return {
    projects: [
      { name: "🟢 Small tool, first release", path: "~/code/small-tool", url: "small-tool.example.com" },
      { name: "🟢 Sleep and training reset", path: "~/notes/sleep-and-training", url: "" },
      { name: "🟢 Cash buffer", path: "~/notes/cash-buffer", url: "" },
    ],
    currentFocus: "Writing the onboarding flow for the small tool",
    currentProject: "Small tool, first release",
    activeWorkstreams: "Small tool, first release, Sleep and training reset",
    algorithmSessions: [],
  };
}

export const routes = {
  "/api/life/work": work,
};
