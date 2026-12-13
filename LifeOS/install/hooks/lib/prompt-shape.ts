/**
 * prompt-shape — the ⏱️ SHAPE line, the deadlines.jsonl row and the session-shape file for one prompt (Router ISA F5, F7).
 *
 * The shape is the principal's own words (`dw`, a trailing time, `uc`, the `p` levels), so it needs no router and no
 * model call. It moved out of the prompt router hook (maintainer-side; not in the public release) on 2026-10-17: unregistering that hook (native-unblock ISC-14, no model
 * call before a prompt) had taken the SHAPE line, the deadline rows and the statusline shape chips with it.
 * TimeContext now draws it on every prompt; the router hook imports it from here.
 *
 * herdr-tabs and rex-status load only when there is something to write, so a plain prompt pays for neither.
 * Any failure draws nothing.
 */
import { clearMinds, mindsDir } from "../../LIFEOS/ROUTER/Minds";
import {
  appendDeadline, deadlineRow, formatShapeLine, isBareShortcut, isShaped, nextSessionShape, parseShape, readSessionShape,
  sessionShapeDir, writeSessionShape,
} from "../../LIFEOS/ROUTER/Shape";

export type ShapeDeps = { env?: NodeJS.ProcessEnv; now?: Date; deadlinesPath?: string; transcriptPath?: string; sessionShapeDir?: string; sessionMindsDir?: string };

/** The principal's own words: paste wrappers and image placeholders dropped. */
const unwrap = (p: string): string => p.replace(/<\/?pasted_content\b[^>]*>/gi, " ").replace(/\[Image(?: #\d+|: [^\]]*)\]/g, " ").trim();

/** True when the unwrapped prompt is harness- or hook-authored text rather than the principal's words. Pure. One
 *  classifier for the whole system: the shared turn reader owns it (Upgrades c62f69). */
export { isInjected } from "./transcript-evidence";
import { isInjected } from "./transcript-evidence";

/**
 * The ⏱️ SHAPE line for a prompt that carries `dw` or a trailing time, and its row in deadlines.jsonl (ids and times only,
 * never the prompt), plus the session-shape file (Router ISA F7, R119: ultracode stays until `uc off`, the parallel level
 * clears on any non-shortcut prompt; written only when it changes). Injected and headless text does none of it.
 * While ultracode stands, every prompt also gets the ULTRACODE_STANDING line (F20, R209): `/uc` can only instruct, so this
 * keeps the instruction in view across a long session and a compaction, the way the built-in `/effort ultracode` reminds.
 */
export const ULTRACODE_STANDING = "⚡ Ultracode is standing for this session (/uc): run each substantive task as a Workflow, per the workflow-authoring reference's Ultracode section; work solo only on conversational turns and trivial edits. A `uc off` prompt ends it.";

export async function shapeLine(prompt: unknown, sessionId: string | undefined, turn: string, deps: ShapeDeps = {}): Promise<string | null> {
  try {
    const env = deps.env ?? process.env;
    if (typeof prompt !== "string" || env.LIFEOS_NOTIFICATION_CHANNEL === "headless") return null;
    const now = deps.now ?? new Date();
    const text = unwrap(prompt);
    // F46 (R434): the minds record is this turn's, so a prompt the principal typed that is not a bare shortcut ends the last
    // turn's. Read before any early return below, since most prompts draw nothing. Display only.
    if (sessionId && !isInjected(text) && !isBareShortcut(text)) try { clearMinds(sessionId, deps.sessionMindsDir ?? mindsDir(env)); } catch { /* the chips are display only */ }
    const shape = parseShape(text, now);
    const dir = deps.sessionShapeDir ?? sessionShapeDir();
    const prev = sessionId ? readSessionShape(sessionId, dir) : null;
    const next = prev ? nextSessionShape(prev, shape, isBareShortcut(text)) : null;
    const moved = !!(prev && next && (next.ultracode !== prev.ultracode || next.parallel !== prev.parallel || next.ultrathink !== prev.ultrathink || next.fleet !== prev.fleet));
    const standing = (next ?? prev)?.ultracode === true;
    const herdr = !deps.env && env.HERDR_ENV === "1"; // tests inject env, so a test run never writes the live sidebar
    const rex = !deps.env && !!env.REX_BLOCK; // same rule for the Rex status line
    if (!moved && !isShaped(shape) && !herdr && !rex && !standing) return null;
    if (isInjected(text)) return null;
    if (moved) try { writeSessionShape(next!, dir); } catch { /* the statusline chip is display only */ }
    // Herdr space row: the deadline this request carries, cleared by a request without one.
    if (herdr) try { (await import("./herdr-tabs")).reportHerdrDue(shape.due); } catch { /* display only */ }
    if (rex) try { (await import("./rex-status")).rexDue(shape.due); } catch { /* display only */ }
    if (!isShaped(shape)) return standing ? ULTRACODE_STANDING : null;
    try { appendDeadline(deadlineRow(shape, sessionId ?? "unknown", turn, now, deps.transcriptPath), deps.deadlinesPath); } catch { /* the log is a record; the line still goes */ }
    return standing ? `${ULTRACODE_STANDING}\n${formatShapeLine(shape, now)}` : formatShapeLine(shape, now);
  } catch { return null; }
}
