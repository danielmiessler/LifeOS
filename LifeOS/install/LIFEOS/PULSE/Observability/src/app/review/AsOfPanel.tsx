// The "As of" panel: when each reading Review draws on was last taken. On a first install none has been taken yet, and a
// column of "never" says nothing eight times over, so that state is one quiet sentence.

import type { ReactNode } from "react";
import { Panel, PanelHeader } from "@/components/ui/chrome";
import { GOOD, QUIET, WARN } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { AccentLine, accentStyle } from "./ReviewViews";

/** How often each reading is expected, in days; a reading older than one and a half of these reads as late. */
const CADENCE: Record<string, number> = { "Weekly review": 7, "Monthly review": 31 };

/** The tone of a reading's dot: on time, late, or never taken. Pure. */
export function readingTone(label: string, iso: string | null | undefined, now: number): string {
  if (!iso) return QUIET;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return QUIET;
  return (now - t) / 86_400_000 <= (CADENCE[label] ?? 1) * 1.5 ? GOOD : WARN;
}

export type AsOfRow = [label: string, iso: string | null | undefined];

/** True when no reading has ever been taken: every row has no time. */
export function nothingRead(rows: readonly AsOfRow[]): boolean {
  return rows.every(([, iso]) => !iso);
}

/** `chip`: the compact SampleMark a sampled page puts in each card header (Pulse ISA F67), or nothing. */
export default function AsOfPanel({ rows, when, chip }: { rows: readonly AsOfRow[]; when: (iso: string | null | undefined) => ReactNode; chip?: ReactNode }) {
  return (
    <Panel as="section" variant="crystal" className="min-w-0 relative overflow-hidden max-sm:px-3.5" style={accentStyle(SERIES[6]!)}>
      <AccentLine color={SERIES[6]!} />
      <PanelHeader title="As of" actions={chip} />
      {nothingRead(rows) ? (
        <p data-part="as-of-empty" className="text-[14px] font-medium text-ash leading-snug">
          Nothing has been read yet. Each reading is dated here once Review has run.
        </p>
      ) : (
        <div className="grid gap-y-1.5">
          {rows.map(([label, iso]) => (
            <div key={label} className="grid grid-cols-[auto_7.5rem_minmax(0,1fr)] items-baseline gap-x-2.5 min-w-0">
              <span aria-hidden className="inline-block w-2 h-2 rounded-full" style={{ background: readingTone(label, iso, Date.now()) }} />
              <span className="text-[12.5px] font-semibold text-pewter">{label}</span>
              <span className="font-mono text-[12.5px] text-bone break-words min-w-0">{when(iso)}</span>
            </div>
          ))}
        </div>
      )}
    </Panel>
  );
}
