/**
 * The ledger source's sample (Pulse ISA F67): a whole /api/ledger answer for an install that has recorded no system update,
 * deploy or integrity run yet. Two weeks of invented system updates and deploys to invented projects on example domains,
 * and a clean integrity check, all of it calm: no critical or major update, no failed deploy, no drift. The versions are
 * sample figures, not the installed release's.
 */

/** A small seeded generator, so the sample is the same on every poll and on every machine. */
function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The fixed point every sample time is drawn back from: the start of the reader's current hour, so polls within the hour give identical rows. */
function anchorOf(now: Date): number {
  const d = new Date(now.getTime());
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

const HOUR = 3600_000;
const DAY = 24 * HOUR;

/** One title per sampled update (40), so the System updates list never repeats an entry. */
const TITLES: Array<[string, string]> = [
  ["Weekly review skill asks about next week's focus first", "skill_update"],
  ["Session-end hook records the files each change touched", "hook_update"],
  ["Setup guide explains the calendar connection step", "doc_update"],
  ["Backup tool skips caches and build output", "tool_update"],
  ["Fixed the date shown on notes saved after midnight", "bug_fix"],
  ["Feed digest workflow runs an hour earlier", "workflow_update"],
  ["Writing skill checks headings for sentence case", "skill_update"],
  ["Config adds a quiet-hours window for notifications", "config_update"],
  ["Fixed a crash when a gear list row had one column", "bug_fix"],
  ["Research skill cites every source it quotes", "skill_update"],
  ["Pre-commit hook blocks files over 5 MB", "hook_update"],
  ["Docs: how the dashboard decides a source is stale", "doc_update"],
  ["Link checker reports redirects separately from failures", "tool_update"],
  ["Moved project notes into one folder per project", "structure_change"],
  ["Morning brief lists the day's first meeting at the top", "skill_update"],
  ["Prompt hook adds the current project to each new session", "hook_update"],
  ["Readme for the notes folder explains the naming scheme", "doc_update"],
  ["Image resizer keeps the original next to each thumbnail", "tool_update"],
  ["Fixed a reading list that sorted titles by their first article", "bug_fix"],
  ["Weekly backup workflow checks free space before it starts", "workflow_update"],
  ["Recipe skill scales ingredient amounts to the servings asked", "skill_update"],
  ["Config sets the default calendar to the shared household one", "config_update"],
  ["Fixed a timer that kept running after a session closed", "bug_fix"],
  ["Travel skill drafts a packing list from the trip's weather", "skill_update"],
  ["Stop hook writes a one-line summary of each session", "hook_update"],
  ["Docs: what each dashboard colour means", "doc_update"],
  ["Spell checker learns words from the project glossary", "tool_update"],
  ["Split the long reference folder into topics", "structure_change"],
  ["Garden skill reminds about watering on hot days", "skill_update"],
  ["Tool hook asks before deleting more than ten files", "hook_update"],
  ["Getting-started page shows the three commands to try first", "doc_update"],
  ["Export tool writes notes as plain text as well as HTML", "tool_update"],
  ["Fixed week numbers shown one week late in January", "bug_fix"],
  ["Inbox tidy workflow archives newsletters older than a month", "workflow_update"],
  ["Budget skill groups small purchases into one line", "skill_update"],
  ["Config turns on dark mode after sunset", "config_update"],
  ["Fixed a link preview that showed the wrong image", "bug_fix"],
  ["Reading skill saves highlights with their page number", "skill_update"],
  ["Docs: how to add a new project to the dashboard", "doc_update"],
  ["Search tool ranks recent notes above older ones", "tool_update"],
];
const SIG = ["minor", "minor", "moderate", "trivial", "minor", "moderate", "minor", "minor", "trivial", "moderate", "moderate"];
const PROJECTS: Array<[string, string, string]> = [["harbor-notes", "worker", "harbor.example"], ["lantern-site", "pages", "lantern.example"], ["quarry-api", "worker", "api.quarry.example"], ["fieldbook", "pages", "fieldbook.example"]];

function ledger(now: Date): Record<string, unknown> {
  const anchor = anchorOf(now);
  const r = seeded(5150);
  const at = (ms: number) => new Date(anchor - ms).toISOString();
  const recent = Array.from({ length: 40 }, (_, i) => {
    const [title, change_type] = TITLES[i % TITLES.length]!;
    return {
      timestamp: at(Math.round((i * 8 + r() * 5 + 1) * HOUR)),
      title,
      significance: SIG[Math.floor(r() * SIG.length)]!,
      change_type,
      version: "1.4." + (60 - Math.floor(i / 3)) + ".0",
      files: 1 + Math.floor(r() * 6),
    };
  });
  const deploys = Array.from({ length: 14 }, (_, i) => {
    const [project, target, domain] = PROJECTS[i % PROJECTS.length]!;
    return { ts: at(Math.round((i * 22 + r() * 6 + 2) * HOUR)), project, target, domain, sha: (0x9a3c1f + i * 7919).toString(16).padStart(7, "0"), version: "0." + (12 - Math.floor(i / 4)) + "." + (i % 4), ok: true };
  });
  return {
    generated_at: at(0),
    versions: { lifeos: "1.4.60.0", algorithm: "v3.2", system_prompt: "1.4.60.0" },
    registry: {
      last_updated: recent[0]!.timestamp,
      total_updates: 186,
      by_significance: { moderate: 58, minor: 92, trivial: 36 },
      by_change_type: { skill_update: 52, hook_update: 23, doc_update: 31, tool_update: 27, bug_fix: 29, workflow_update: 11, config_update: 8, structure_change: 5 },
      recent,
    },
    deploys,
    integrity: { last_run: { ts: at(5 * HOUR), exitCode: 0, blocking: 0, info: 4 }, last_pass: { ts: at(5 * HOUR), critical: 0 }, clean: true },
    drift: { ts: at(5 * HOUR), count: 0, tag: "v1.4.60.0" },
  };
}

export const routes = { "/api/ledger": ledger };
