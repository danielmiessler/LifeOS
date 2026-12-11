"use client";

// The ISAs filling in (Pulse ISA ISC-583): the Criteria panel, which on the /agents Dossier band is the
// numbered index of the pages on the table. How much of the ideal state the live climbs have reached:
// closed of total with the percentage, how many ISAs climb, open, in progress, failed, added and closed in the
// last hour, one aggregate bar, then one numbered row per live ISA where every criterion is its own cell.
// Closed cells are the instrument (halo), cells being worked now are the hand, open cells are the track,
// failed cells flare; an ISA over CELL_LIMIT criteria draws one run per state, combed so it still reads as
// cells. Each row is a button: it selects that ISA for the whole page (src/lib/agents-selection.ts). When the
// selection is not a live climb (a team run, a finished or untracked session), it leads the index as its own
// row, so the page on the table always has its line here. Styles live with the band (IsaDossier.tsx, `ds-`).
import type { CSSProperties } from "react";
import type { AlgorithmState } from "@/types/algorithm";
import { claimCounts } from "@/lib/claim-counts";
import { CELL_LIMIT, INDEX_ROWS, cellsOf, indexTotals, nameOf, runsOf, statusColor, type CritStatus } from "./isa-band-model";

/** CSS custom properties that stagger the one-time fill-in. */
const stagger = (vars: Record<string, number>, rest: CSSProperties = {}): CSSProperties =>
  ({ ...rest, ...Object.fromEntries(Object.entries(vars).map(([k, v]) => [`--${k}`, v])) }) as CSSProperties;

function Cells({ cells, row }: { cells: CritStatus[]; row: number }) {
  if (cells.length > CELL_LIMIT) {
    return (
      <span className="ds-cells ds-dense" aria-hidden>
        {runsOf(cells).map((u, i) => (
          <i key={i} style={stagger({ r: row }, { flex: `${u.n} 1 0`, backgroundColor: statusColor(u.st) })} />
        ))}
      </span>
    );
  }
  return (
    <span className="ds-cells" aria-hidden>
      {cells.map((st, i) => (
        <i key={i} style={stagger({ c: i, r: row }, { background: statusColor(st) })} />
      ))}
    </span>
  );
}

export const indexNo = (i: number): string => String(i + 1).padStart(2, "0");

/** The selection, when it is not one of the live climbs the index lists. */
export type ExtraRow = { key: string; label: string; title: string; cells: CritStatus[]; done: number; total: number };

export default function IsaFill({
  climbs,
  selectedRowId,
  extra,
  onPick,
}: {
  climbs: readonly AlgorithmState[];
  /** The /api/algorithm session the band shows, when it is a live climb. */
  selectedRowId: string | null;
  extra: ExtraRow | null;
  onPick: (sessionId: string) => void;
}) {
  const v = indexTotals(climbs);
  const shown = climbs.slice(0, extra ? INDEX_ROWS - 1 : INDEX_ROWS);
  const more = climbs.length - shown.length;

  return (
    <section className="ds-idx" aria-label="ISAs filling in" data-isa-fill>
      <div className="ds-count">
        <span className="ds-big">{v.done.toLocaleString()}</span>
        <span className="ds-of">
          / <span className="ds-mono">{v.total.toLocaleString()}</span> criteria closed
        </span>
        {/* the percentage at the row's far end, in the same display face, so the index's head is balanced left and right */}
        <span className="ds-pct">{v.pct}<small>%</small></span>
      </div>

      {/* everything together */}
      <div className="ds-agg" aria-hidden>
        <i style={{ background: "var(--halo)", width: `${v.total ? (v.done / v.total) * 100 : 0}%` }} />
        <i style={{ background: "var(--hand)", width: `${v.total ? (v.working / v.total) * 100 : 0}%` }} />
      </div>

      <div className="ds-chips">
        <span>
          <span><span className="ds-mono">{climbs.length}</span> ISAs climbing</span>
          <span><span className="ds-mono">{v.open.toLocaleString()}</span> open</span>
          <span><span className="ds-mono ds-h">{v.working}</span> in progress</span>
          {v.failed > 0 && <span><span className="ds-mono ds-f">{v.failed}</span> failed</span>}
          <span title="Across live climbs, the last hour">
            <span className="ds-mono">+{v.added1h}</span> added · <span className="ds-mono ds-k">✓{v.closed1h}</span> closed in 1 h
          </span>
        </span>
        <span className="ds-lbl">Index</span>
      </div>

      {/* one numbered row per live ISA; every criterion a cell */}
      <ul className="ds-rows">
        {extra && (
          <li key={extra.key}>
            <button
              type="button"
              className="ds-row"
              aria-pressed
              data-extra
              title={`${extra.title} — ${extra.done} of ${extra.total} criteria closed. Selected on this page.`}
            >
              <span className="ds-n ds-tag">{extra.label}</span>
              <span className="ds-nm">{extra.title}</span>
              <Cells cells={extra.cells} row={0} />
              <span className="ds-ct ds-mono">{extra.done}/{extra.total}</span>
            </button>
          </li>
        )}
        {shown.map((s, r) => {
          const k = claimCounts(s);
          const on = s.sessionId === selectedRowId;
          return (
            <li key={s.sessionId}>
              <button
                type="button"
                className="ds-row"
                aria-pressed={on}
                title={`${nameOf(s)} — ${k.done} of ${k.total} criteria closed. Put it on the table.`}
                onClick={() => onPick(s.sessionId)}
              >
                <span className="ds-n ds-mono">{indexNo(r)}</span>
                <span className="ds-nm">{nameOf(s)}</span>
                <Cells cells={cellsOf(s)} row={r + (extra ? 1 : 0)} />
                <span className="ds-ct ds-mono">{k.done}/{k.total}</span>
              </button>
            </li>
          );
        })}
        {more > 0 && (
          <li className="ds-more">
            <span className="ds-mono">+{more}</span> more on the board below
          </li>
        )}
        {climbs.length === 0 && !extra && <li className="ds-more">No ISA is climbing right now.</li>}
      </ul>
    </section>
  );
}
