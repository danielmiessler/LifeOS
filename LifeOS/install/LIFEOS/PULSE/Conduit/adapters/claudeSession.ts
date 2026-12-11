/**
 * claude-session adapter — LifeOS work activity since the last poll, read from the
 * existing event-sourced work registry (MEMORY/STATE/work-events.jsonl). This is the
 * highest-signal "creation" source and it already exists — Conduit consumes it, it
 * does not reimplement it. Read-only; never throws.
 *
 * The cursor is a byte offset into the file, not a timestamp: the log's own header says file order is
 * authoritative, and a writer that stamps `ts` and then waits on the append lock can land after an event
 * with a later `ts` (public issue #2522, @drpaulobernardy). The offset resets to 0 when the file is
 * smaller than it (compaction rotated the log); the few boundary events compaction copies into the fresh
 * log may be counted twice once per compaction, which is bounded and rare. Only complete lines count: a
 * partial last line waits for the next poll.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLAUDE_ROOT } from "../paths.ts";
import { readState, writeState } from "../store.ts";
import type { ConduitEvent } from "../types.ts";

const WORK_EVENTS = join(CLAUDE_ROOT, "LIFEOS", "MEMORY", "STATE", "work-events.jsonl");

export interface NewWork { count: number; lastSlug?: string; nextOffset: number }

/**
 * Count the complete events in `buf` after `offset`. `legacyCursor` is the old timestamp cursor, used once
 * (when no offset was stored yet) so an upgrade does not recount history.
 */
export function newWorkSince(buf: Buffer, offset: number | undefined, legacyCursor = ""): NewWork {
  let start = offset === undefined || offset < 0 || offset > buf.length ? 0 : offset;
  const useLegacy = offset === undefined && !!legacyCursor;
  const end = buf.lastIndexOf(0x0a) + 1; // complete lines only
  if (end <= start) return { count: 0, nextOffset: Math.max(start, end) };
  let count = 0;
  let lastSlug: string | undefined;
  for (const line of buf.subarray(start, end).toString("utf8").split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let ev: { ts?: string; slug?: string };
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    if (!ev.ts || (useLegacy && ev.ts <= legacyCursor)) continue;
    count++;
    if (ev.slug) lastSlug = ev.slug;
  }
  return { count, lastSlug, nextOffset: end };
}

export function capture(): ConduitEvent[] {
  try {
    if (!existsSync(WORK_EVENTS)) return [];
    const state = readState();
    const stored = state.lastClaudeOffset;
    const offset = typeof stored === "number" ? stored : undefined;
    const size = statSync(WORK_EVENTS).size;
    const buf = readFileSync(WORK_EVENTS).subarray(0, size);
    const { count, lastSlug, nextOffset } = newWorkSince(buf, offset, (state.lastClaudeCursor as string) || "");
    if (nextOffset !== offset) writeState({ lastClaudeOffset: nextOffset });
    if (count === 0) return [];
    return [
      {
        ts: new Date().toISOString(),
        type: "claude-session",
        source: "claudeSession",
        detail: { events: count, lastSlug },
      },
    ];
  } catch {
    return [];
  }
}
