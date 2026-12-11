/**
 * Writer for the Replay `work-board` stream (Work ISA ISC-4). One row per Work tool write, carrying card number, move,
 * actor, session id and origin. Rows never carry card text, so a card's title or body cannot leak into the record.
 *
 * @version 1.0.0.0
 */
import { invariant } from "../../TOOLS/Invariant";
import { append } from "../../REPLAY/index";
import type { AppendResult, ReplayInput } from "../../REPLAY/index";

export const WORK_BOARD_STREAM = "work-board";
export const WORK_BOARD_WRITER = "tool:Work";
export const MOVES = ["create", "move", "block", "comment", "link", "complete", "label", "edit-body", "close-test"] as const;
export type Move = (typeof MOVES)[number];
export type Origin = "worker" | "human";

export type ReplayWriter = (row: ReplayInput) => AppendResult;
export const realReplayWriter: ReplayWriter = (row) => append(row);

export interface BoardRowInput {
  card: number;
  move: Move;
  actor: string;
  origin: Origin;
  session?: string;
  /** Extra non-text facts: from, to, kind, labels added or removed, child number. */
  detail?: Record<string, unknown>;
}

export function boardRow(i: BoardRowInput): ReplayInput {
  invariant(Number.isInteger(i.card) && i.card > 0, `work-board row needs a positive card number, got ${i.card}`);
  invariant((MOVES as readonly string[]).includes(i.move), `work-board row has unknown move ${i.move}`);
  invariant(i.origin === "worker" || i.origin === "human", `work-board row origin must be worker|human, got ${i.origin}`);
  invariant(typeof i.actor === "string" && i.actor.length > 0, "work-board row needs an actor");
  return {
    writer: WORK_BOARD_WRITER,
    stream: WORK_BOARD_STREAM,
    kind: i.move,
    ref: `card:${i.card}`,
    session: i.session || undefined,
    data: { card: i.card, move: i.move, actor: i.actor, origin: i.origin, session: i.session ?? "", ...(i.detail ?? {}) },
  };
}

export function emitBoardRow(writer: ReplayWriter, i: BoardRowInput): AppendResult {
  const row = boardRow(i);
  invariant(row.stream === WORK_BOARD_STREAM, "work-board writer must only write the work-board stream");
  return writer(row);
}
