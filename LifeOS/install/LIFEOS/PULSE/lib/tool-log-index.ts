/**
 * The Performance tab's window over a Claude Code tool log (tool-activity.jsonl, tool-failures.jsonl).
 *
 * Born 2026-11-30: GET /api/performance/failures took 39-42 s and held the whole Pulse server. The
 * cause was dayKey() building an Intl formatter per row (fixed in TOOLS/lib/Timezone.ts); the read
 * was the next wall, so the logs are scanned through ./jsonl-compact-window.ts, which keeps per row
 * only its time, its tool, and how its day is cut. Performance/failures-parity.test.ts checks the
 * numbers against the old reader.
 */
import { rowTimeMs } from "./jsonl-window.ts"
import { scanJsonlWindow, _resetJsonlWindows, type WindowSpec } from "./jsonl-compact-window.ts"

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/
/** Day tags: the row's day is cut from its time, or it has no day; any other tag is a literal "YYYY-MM-DD". */
const DAY_FROM_TIME = "time"
const DAY_NONE = "none"

/** What a scan hands its visitor for a row's day: an instant in ms, a literal "YYYY-MM-DD", or null. */
export type DayInput = number | string | null

const isRow = (r: unknown): r is Record<string, unknown> => r !== null && typeof r === "object"

const TOOL_LOG: WindowSpec = {
  name: "tool-log",
  stopTime: (r) => (isRow(r) ? rowTimeMs(r) : NaN),
  project(r) {
    if (!isRow(r)) return null
    const ts = r.timestamp
    return {
      t: rowTimeMs(r),
      key: String(r.tool_name || "unknown"),
      tag: typeof ts === "string" ? (BARE_DATE.test(ts) ? ts : DAY_FROM_TIME) : DAY_NONE,
    }
  },
}

/**
 * Visit every row of the log at path whose time is at or after cutoffMs, in file order, with its
 * tool name (tool_name, or "unknown") and its day input (what dayKey() would have been given: the
 * row's timestamp as an instant, a bare "YYYY-MM-DD" kept as is, or null when the row has no
 * timestamp field). Returns the number of rows visited; a missing file visits none.
 */
export function scanToolLog(path: string, cutoffMs: number, visit: (tool: string, day: DayInput) => void): Promise<number> {
  return scanJsonlWindow(TOOL_LOG, path, cutoffMs, (tool, tag, t) => visit(tool, tag === DAY_FROM_TIME ? t : tag === DAY_NONE ? null : tag))
}

/** Test seam. */
export function _resetToolLogIndexes(): void { _resetJsonlWindows() }
