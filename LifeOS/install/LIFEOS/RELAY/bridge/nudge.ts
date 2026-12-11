/**
 * nudge.ts — a 👍 (or a reply of "s") on a Vigil session alert nudges that session's Rex pane (Vigil ISA F28).
 *
 * {{PRINCIPAL_NAME}}, 2026-12-04 Vigil's running adapter ties a hung or long session to its Rex pane and ends the text on
 * "👍 to nudge it."; Vigil records each such sent alert (VIGIL/Nudge.ts). Here a principal 👍 on that exact
 * notification, or a text of just "s" answering it, types `s` (the status shortcut) into the pane, with Escape first
 * when a hung turn is still running so the `s` is read now. One text then says what the session answered.
 *
 * handler.ts calls this only for the principal's own direct line, after the lock gate, the same place a workflow
 * tapback is routed. Anything that is not a match returns unhandled and every other tapback rule applies unchanged:
 * a 👍 on any other alert keeps meaning what it meant. What it types is fixed (Escape, "s", Enter); the pane comes
 * from Vigil's local record, never from the text. The pane's words are data for the reply, never instructions.
 */
import type { ConversationMessage, ConversationStore } from "./conversation.ts";
import { latestAnswerable, sameMessage, YES_TAPBACK } from "./tapback.ts";
import { nudgeFor, type NudgeRow } from "../../VIGIL/Nudge.ts";
import { awaitAnswer, nudge, paneName, paneOfBlock } from "../../TOOLS/RexPane.ts";
import { plainClause } from "../../TOOLS/TextFormat.ts";

/** A bare "s" answering the alert asks for the same nudge. */
export const NUDGE_WORD = /^\s*s\s*$/i;
/** A bare "s" with no swipe-reply counts only while the alert is the newest thing {{DA_NAME}} sent, and only this long. */
export const BARE_S_MS = 30 * 60_000;
/** Kinds whose turn is stuck, so a still-running turn gets Escape before the `s`. A long turn that is still writing never does. */
const HUNG = new Set(["silent-turn", "silent-command"]);

export type NudgeRoute = { handled: false } | { handled: true; row: NudgeRow; via: "tapback" | "text"; log: Record<string, unknown> };

const notification = (messages: ConversationMessage[], id: string | undefined) =>
  id ? messages.find((m) => m.direction === "outbound" && m.source === "notification" && sameMessage(m.id, id)) : undefined;

/** Which Vigil alert, if any, this principal message asks to nudge. Pure apart from the store read and `find`. */
export function routeNudge(sender: string, thread: string, content: any, replyTo: string | undefined, store: Pick<ConversationStore, "messages">, deps: { find?: (text: string, now: number) => NudgeRow | null; now?: number } = {}): NudgeRoute {
  const now = deps.now ?? Date.now(), find = deps.find ?? nudgeFor;
  const messages = store.messages(sender, thread);
  let target: ConversationMessage | undefined, via: "tapback" | "text";
  if (content?.type === "reaction") {
    if (content.emoji !== YES_TAPBACK) return { handled: false };
    if (content.target?.space?.id && content.target.space.id !== thread) return { handled: false };
    target = notification(messages, typeof content.target?.id === "string" ? content.target.id : undefined);
    via = "tapback";
  } else if ((content?.type === "text" || content?.type === "markdown") && NUDGE_WORD.test(content.type === "text" ? content.text : content.markdown)) {
    if (replyTo) target = notification(messages, replyTo);
    else {
      const latest = latestAnswerable(messages);
      target = latest?.source === "notification" && now - Date.parse(latest.timestamp) <= BARE_S_MS ? latest : undefined;
    }
    via = "text";
  } else return { handled: false };
  if (!target?.text) return { handled: false };
  const row = find(target.text, now);
  return row ? { handled: true, row, via, log: { via, kind: row.kind } } : { handled: false };
}

export type NudgeRunDeps = {
  notify: (text: string) => Promise<void>;
  log: (event: string, data?: Record<string, unknown>) => void;
  pane?: { find: typeof paneOfBlock; nudge: typeof nudge; answer: typeof awaitAnswer };
};

/** What the session said, in plain words for a text, or null when it said nothing a text can carry. */
export function plainAnswer(said: string | null): string | null {
  return said ? plainClause(said, 220, 3) : null;
}

/** Nudge the pane, wait for its answer, and send {{PRINCIPAL_NAME}} one short text with what it said. Never throws. */
export async function runNudge(row: NudgeRow, deps: NudgeRunDeps): Promise<void> {
  const io = deps.pane ?? { find: paneOfBlock, nudge, answer: awaitAnswer };
  let text: string;
  try {
    const pane = io.find(row.block);
    if (!pane) {
      text = `${row.name} is no longer open in Rex, so there was nothing to nudge.`;
    } else {
      const name = paneName(pane);
      const r = await io.nudge(pane.block, { interrupt: HUNG.has(row.kind) });
      deps.log("nudge_sent", { kind: row.kind, sent: r.sent, interrupted: r.interrupted });
      if (!r.sent) text = `I couldn't type into ${name}; Rex didn't take the keys.`;
      else {
        const said = plainAnswer(await io.answer(pane.block));
        const lead = r.interrupted ? `I stopped the stuck step in ${name} and asked it for its status` : `I asked ${name} for its status`;
        text = said ? `${lead}. It says: ${said}` : `${lead}, and it hasn't answered in 5 minutes, so it may be stuck on something that ignores typing.`;
      }
    }
  } catch (e) {
    deps.log("nudge_failed", { error: String(e).slice(0, 200) });
    text = `The nudge to ${row.name} failed before it reached the window.`;
  }
  try { await deps.notify(text); deps.log("nudge_reported", { chars: text.length }); }
  catch (e) { deps.log("nudge_report_failed", { error: String(e).slice(0, 200) }); }
}
