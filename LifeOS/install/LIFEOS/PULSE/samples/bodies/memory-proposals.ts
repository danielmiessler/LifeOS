/**
 * The memory-proposals source's sample (Pulse ISA F67): the /api/memory/proposals answer for an install whose memory
 * reviewer never ran. Three invented proposals waiting for a decision, the same three the memory sample counts as open
 * (two about the reader, filed by one review, and one about the assistant), each with the line it would add, the
 * reviewer's confidence and its reason.
 *
 * Every line is invented and describes no one. Drawn against the memory sample's anchor, the start of the current hour,
 * so every poll that hour returns the same rows.
 */

const HOUR = 3_600_000;
const iso = (t: number) => new Date(t).toISOString();

/** [id, hours before the anchor, kind, the file it would change, the line, confidence, why] */
const ROWS: Array<[string, number, string, string, string, number, string]> = [
  ["smp-prop-1", 50, "principal", "LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md", "Prefers a one-page plan before any task longer than an hour starts.", 0.82, "Asked for a short plan first in three separate sessions this week."],
  ["smp-prop-2", 50 - 1 / 3, "principal", "LIFEOS/USER/PRINCIPAL/PRINCIPAL_MEMORY.md", "Keeps Friday afternoons free of meetings for writing.", 0.64, "Moved two calls off a Friday afternoon and said that time is for writing."],
  ["smp-prop-0", 74, "assistant", "LIFEOS/USER/DIGITAL_ASSISTANT/DA_MEMORY.md", "Show the command before running anything that deletes files.", 0.77, "Was asked twice to print a cleanup command before it ran."],
];

function proposals(now: Date): Record<string, unknown> {
  const anchor = Math.floor(now.getTime() / HOUR) * HOUR;
  const rows = ROWS.map(([id, hoursAgo, target_kind, target_file, edit, confidence, rationale]) => ({
    id, status: "pending", target_file, target_kind, edit, confidence, rationale, ts: iso(anchor - Math.round(hoursAgo * HOUR)),
  }));
  return { count: rows.length, proposals: rows };
}

export const routes = {
  "/api/memory/proposals": proposals,
};
