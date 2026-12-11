/**
 * work-card.ts — "put this on the board: ..." from the principal's own thread (Work ISA F6, ISC-44, ISC-81)
 * and replies to board notices (Work ISA F4, ISC-57, ISC-86).
 *
 * A text that asks for a task on the board becomes a Triage card through the Work tool library (the one writer), the
 * card remembers the thread it came from (hash key only), and the reply carries the card's number and link. A reply
 * to a needs-human notice is routed by Notify.routeReply. Everything else returns null, so the ordinary turn handles
 * the text. A group thread is never handled: no card is made and no origin is recorded (ISC-58).
 *
 * The handler calls `workCard` only for the principal's own direct thread. The text of a card is the principal's own
 * words and stays data: it becomes agent instructions only if the principal later labels the card.
 * @version 1.0.0.0
 */
import { createCard, WorkRefusal, type WorkCtx } from "../../WORK/lib/work.ts";
import { isGroupThread, routeReply, type OriginStore } from "../../WORK/Notify.ts";

export interface WorkCardDeps { ctx: WorkCtx; origins: OriginStore }
export interface WorkCardInput { thread: string; text: string; swipeReply?: boolean; group?: boolean }

const SEP = String.raw`\s*[:\-–—,]\s*`;
const ASKS: RegExp[] = [
  // "put this on the board: <task>", "add that to my board - <task>", "throw it on the work board, <task>"
  new RegExp(String.raw`^(?:please\s+|can you\s+|could you\s+)?(?:put|add|drop|throw|get|pin)\s+(?:this|that|it)?\s*(?:on|to|onto|in)\s+(?:the|my)\s+(?:work\s+)?board${SEP}([\s\S]+)$`, "i"),
  // "board this: <task>", "add to the board: <task>", "on the board: <task>"
  new RegExp(String.raw`^(?:board this|add to (?:the|my) (?:work )?board|on the board)${SEP}([\s\S]+)$`, "i"),
  // "put the sample data import on the board"
  /^(?:please\s+)?(?:put|add|drop|throw|get|pin)\s+(?!this\b|that\b|it\b)([\s\S]{3,200}?)\s+(?:on|to|onto)\s+(?:the|my)\s+(?:work\s+)?board[.!]?$/i,
];

/** The task a board ask carries, or null when the text is not one. */
export function parseBoardAsk(text: string): string | null {
  const t = (text ?? "").trim();
  if (!t) return null;
  for (const re of ASKS) {
    const m = re.exec(t);
    const task = m?.[1]?.trim();
    if (task) return task;
  }
  return null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One text from the principal's own thread: the reply to send, or null when the text is not about the board. */
export async function workCardTurn(d: WorkCardDeps, input: WorkCardInput): Promise<{ reply: string } | null> {
  if (input.group || isGroupThread(input.thread)) return null;
  const task = parseBoardAsk(input.text);
  if (task) {
    const title = clip(task.split("\n")[0]!.replace(/\s+/g, " ").trim(), 100);
    try {
      const made = await createCard(d.ctx, { title, body: `${task}\n\n_Created from a text to the DA._` });
      d.origins.record(made.number, input.thread);
      return { reply: `On the board as #${made.number}: ${title}\n${made.url}` };
    } catch (e) {
      if (e instanceof WorkRefusal) return { reply: `I couldn't put that on the board: ${clip(e.message, 200)}` };
      throw e;
    }
  }
  const r = await routeReply(d.ctx, d.origins, { thread: input.thread, text: input.text, swipeReply: input.swipeReply });
  return r.kind === "none" ? null : { reply: r.reply };
}
