/**
 * PoolBoardRows — the account-pool rows drawn in the function-hook plugin's row style: the pool's capacity left,
 * then one row per pooled account (Claude, then Codex), so every login is visible and none hides in an average.
 * It ships with SubRouter since 2026-11-01 (release ISA F7); its one live consumer is a maintainer probe that
 * reads live pool state.
 *
 * Input is the status snapshot's `pool` field (StatusSnapshot.ts, filled by StatusLinePrivate.ts accountsSnapshot)
 * after a JSON round trip through the bridge. Read-only: draws rows, writes nothing.
 */
import { fmtDate } from "../../skills/LifeOSHooks/hooks/LifeOSHooks.ts";
import { C, heading, levelColor, meter, pad, type Row } from "../../skills/LifeOSHooks/hooks/lib/board-view.ts";

/** One pooled account's row (StatusLinePrivate.ts PoolRow): used percent per window, null when unread. */
export interface SnapPoolRow { slug: string; vendor: "claude" | "codex"; status: string; active: boolean; fiveHour: number | null; weekly: number | null; weeklyResetsAt: string | null; resets?: number | null }
/** The multi-login snapshot (StatusLinePrivate.ts PoolSnap): capacity is the share of readable accounts' allowance still unused. */
export interface SnapPool {
  claude: { fiveHourLeft: number | null; weeklyLeft: number | null; open: number; readable: number; total: number; nextReset: string | null };
  codexWeekly: number | null;
  accounts: SnapPoolRow[];
  ageMin: number;
  stale: boolean;
}

/** The bridge reply's pool field when it has the pool's shape (an accounts array and a claude block), else null. */
export function poolFromBridge(r: Record<string, unknown> | null | undefined): SnapPool | null {
  const p = r?.pool as Partial<SnapPool> | null | undefined;
  if (!p || typeof p !== "object" || !Array.isArray(p.accounts) || !p.claude || typeof p.claude !== "object") return null;
  return p as SnapPool;
}

/** The soonest weekly reset still ahead among the readable Claude rows, recomputed at draw time so a passed reset drops out. */
export function poolNextReset(pool: SnapPool, nowMs: number): string | null {
  let best: string | null = null;
  for (const a of pool.accounts) {
    if (a.vendor !== "claude" || a.weekly === null || !a.weeklyResetsAt) continue;
    const at = Date.parse(a.weeklyResetsAt);
    if (!Number.isNaN(at) && at > nowMs && (best === null || at < Date.parse(best))) best = a.weeklyResetsAt;
  }
  return best;
}

const staleText = (pool: SnapPool): string => (pool.stale ? ` (stale ${pool.ageMin >= 120 ? `${Math.floor(pool.ageMin / 60)}h` : `${pool.ageMin}m`})` : "");

/** A pooled account's window as `5H  20%`; `--` when unread. */
const poolCell = (label: string, pct: number | null): string => `${label} ${pct === null ? "  --" : `${String(Math.round(pct)).padStart(3)}%`}`;

export interface PoolRowsOptions {
  /** The snapshot's transport label, drawn as the heading note. */
  transport?: string | null;
  /** The principal's timezone for reset dates; null or absent means the machine's. */
  tz?: string | null;
}

/** The pool section: a heading with the transport, the capacity rows, the next reset, then one row per account. */
export function poolRows(pool: SnapPool | null, opts: PoolRowsOptions, nowMs: number, columns: number, barWide: number): Row[] {
  if (!pool) return [];
  // Two cells more label and a longer note than a plan row: keep the whole row inside the body.
  const bar = Math.max(8, Math.min(barWide, columns - 34));
  const rows: Row[] = [heading("Pool", C.label, columns, `${opts.transport ?? ""}${staleText(pool)}`.trim() || undefined)];
  const c = pool.claude;
  const capacity = (label: string, left: number | null, note: string): void => {
    if (left === null) return;
    rows.push([{ text: "  " }, { text: pad(label, 8), color: C.text, bold: true }, ...meter(left, bar, levelColor(100 - left)), { text: `${String(left).padStart(5)}%`, color: levelColor(100 - left), bold: true }, { text: `  left${note}`, color: C.faint }]);
  };
  capacity("POOL 5H", c.fiveHourLeft, "");
  capacity("POOL WK", c.weeklyLeft, c.readable > 0 ? ` · ${c.open}/${c.readable} open` : "");
  const next = fmtDate(poolNextReset(pool, nowMs), opts.tz ?? null);
  if (next) rows.push([{ text: "  " }, { text: pad("RESET", 8), color: C.text, bold: true }, { text: `next weekly reset ${next}`, color: C.muted }]);
  if (pool.codexWeekly !== null) rows.push([{ text: "  " }, { text: pad("CO WK", 8), color: C.text, bold: true }, ...meter(pool.codexWeekly, bar, levelColor(pool.codexWeekly)), { text: `${String(pool.codexWeekly).padStart(5)}%`, color: levelColor(pool.codexWeekly), bold: true }, { text: "  used", color: C.faint }]);
  for (const a of [...pool.accounts.filter((x) => x.vendor === "claude"), ...pool.accounts.filter((x) => x.vendor === "codex")]) {
    const tag = a.vendor === "claude" ? "CC" : "CO";
    const row: Row = [{ text: "  " }, { text: `${tag} `, color: a.vendor === "claude" ? C.anthropic : C.openai, bold: true }, { text: pad(a.slug.slice(0, 10), 11), color: C.text }];
    if (a.fiveHour === null && a.weekly === null) row.push({ text: a.status === "ok" ? "no reading" : `no reading (${a.status})`, color: C.faint, italic: true });
    else {
      // Codex has no 5H window: pad its place so the WK and RST cells line up in columns.
      if (a.vendor === "claude") row.push({ text: `${poolCell("5H", a.fiveHour)}  `, color: a.fiveHour === null ? C.faint : levelColor(a.fiveHour) });
      else row.push({ text: " ".repeat(poolCell("5H", null).length + 2) });
      row.push({ text: poolCell("WK", a.weekly), color: a.weekly === null ? C.faint : levelColor(a.weekly) });
      const held = a.resets ?? null;
      row.push({ text: `  RST ${held === null ? "--" : String(held).padStart(2)}`, color: held !== null && held > 0 ? C.ok : C.faint });
      const r = fmtDate(a.weeklyResetsAt, opts.tz ?? null);
      if (r && columns >= 64) row.push({ text: `  ↻ ${r}`, color: C.faint });
    }
    if (a.active) row.push({ text: "  ● active", color: C.ok, bold: true });
    rows.push(row);
  }
  return rows;
}
