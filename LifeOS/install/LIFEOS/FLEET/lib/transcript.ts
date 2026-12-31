import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isInjected } from "../../../hooks/lib/transcript-evidence";
import { readTranscriptTail } from "../../../hooks/lib/transcript-tail";
import type { RulingSource } from "./ruling";

const WINDOW_MS = 48 * 60 * 60_000;
const MAX_FILES = 20;
// A busy session writes thousands of rows an hour, so the window must reach well past a short tail.
const MAX_LINES = 25_000;

function recentSessions(): string[] {
  const cwd = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  const since = Date.now() - WINDOW_MS;
  const files: { path: string; mtimeMs: number }[] = [];
  try {
    for (const path of new Bun.Glob("*/*.jsonl").scanSync({ cwd, absolute: true })) {
      try {
        const stat = lstatSync(path);
        if (stat.isFile() && stat.mtimeMs >= since) files.push({ path, mtimeMs: stat.mtimeMs });
      } catch { /* a session disappeared during the scan */ }
    }
  } catch { /* missing or unreadable projects directory */ }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, MAX_FILES).map(f => f.path);
}

const LEFTOVER = /<\/?(?:system-reminder|pasted[_-]content|task-notification|[\w-]*hook|tool[_-]result)\b/i;
/** Stands where a block was cut out, so words on either side of it never read as one statement. */
export const CUT = "\uFFFC";
/** What was typed: pasted blocks, reminders and a relayed agent note are not the principal's words. */
const typed = (text: string) => text
  .replace(/<(system-reminder|pasted[_-]content)\b[^>]*>[\s\S]*?<\/\1\b[^>]*>/gi, CUT)
  .replace(/^[\s\uFFFC]+|[\s\uFFFC]+$/g, "")
  .replace(/^\s*Here is a note offered by a side agent:\s*\n(?:[ \t]*(?:>.*)?(?:\n|$))*/, "")
  .trim();

/** Older prompts lack origin fields. When present, the origin must agree with a typed user message. */
function promptTexts(line: string): string[] {
  let row;
  try { row = JSON.parse(line); } catch { return []; }
  // A message typed while a turn runs lands as a queued_command attachment, not a user row.
  const q = row?.type === "attachment" ? row.attachment : undefined;
  if (q?.type === "queued_command") {
    // The prompt is one string, or a list of one text piece. Words split over more pieces could hide a "do not" from each other.
    const [piece, ...more] = typeof q.prompt === "string" ? [{ type: "text", text: q.prompt }] : Array.isArray(q.prompt) ? q.prompt : [];
    if (q.origin?.kind !== "human" || q.commandMode !== "prompt" || q.isMeta || more.length > 0
      || piece?.type !== "text" || typeof piece.text !== "string"
      || [piece.isMeta, piece.isPasted].some(flag => flag !== undefined && flag !== false)) return [];
    const t = typed(piece.text);
    return t && !isInjected(t) && !LEFTOVER.test(t) ? [t] : [];
  }
  if (row?.type !== "user" || row.isMeta || row.isCompactSummary || row.isSidechain || row.isVisibleInTranscriptOnly) return [];
  if ((row.message?.role ?? "user") !== "user" || (row.role ?? "user") !== "user") return [];
  if (row.turnOrigin && row.turnOrigin !== "human") return [];
  if (row.origin?.kind && !["human", "composer", "bridge"].includes(row.origin.kind)) return [];
  if (row.promptSource && !["typed", "queued"].includes(row.promptSource)) return [];
  if (typeof row.entrypoint === "string" && row.entrypoint.startsWith("sdk")) return [];

  const content = row.message?.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
  if (row.toolUseResult !== undefined || !Array.isArray(blocks) || blocks.some(b => b?.type === "tool_result")) return [];
  const texts: string[] = blocks
    .filter(b => b?.type === "text" && typeof b.text === "string" && !b.isMeta && !b.isPasted)
    .map(b => typed(b.text));
  // A leftover tag can enclose other text blocks. Discard the whole row in that case.
  if (texts.some(t => LEFTOVER.test(t))) return [];
  return texts.filter(t => t && !isInjected(t) && !/^(?:This session is being continued|Caveat: The messages below)/i.test(t));
}

/** Keep prompts separate so a verbatim quote cannot span turns or sessions. */
export function transcriptSources(): RulingSource[] {
  const sources: RulingSource[] = [];
  for (const path of recentSessions()) {
    for (const line of readTranscriptTail(path, { lines: MAX_LINES })) {
      for (const text of promptTexts(line)) {
        sources.push({ kind: "transcript", role: "user", text });
      }
    }
  }
  return sources;
}
