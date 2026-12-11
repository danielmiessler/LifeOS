"use client";
import { useState } from "react";
import { Clock, AlertTriangle, CheckCircle2, HelpCircle } from "lucide-react";

export interface FreshnessFile {
  name: string;
  date: string | null;
  source: "state" | "content" | "filename" | "mtime" | "unknown";
}
export interface FreshnessData {
  dataDate: string | null;
  label: string;
  daysOld: number | null;
  tier: "fresh" | "aging" | "stale" | "unknown";
  perFile: FreshnessFile[];
}

/** Before this year no dashboard source can have a date, so an earlier one is a missing timestamp read as the epoch. */
const EARLIEST_REAL_YEAR = 2000;

/** True when the source has no usable timestamp: no date, or a date that is the zero of the clock. */
export function isNever(f: Pick<FreshnessData, "dataDate" | "daysOld">): boolean {
  if (!f.dataDate) return true;
  const t = Date.parse(f.dataDate);
  return Number.isNaN(t) || new Date(t).getUTCFullYear() < EARLIEST_REAL_YEAR;
}

export function formatAge(daysOld: number | null): string {
  if (daysOld == null) return "—";
  if (daysOld < 1) return "today";
  if (daysOld < 2) return "1 day old";
  if (daysOld < 60) return `${daysOld} days old`;
  const months = Math.round(daysOld / 30);
  if (months < 12) return `${months} mo old`;
  const years = (daysOld / 365).toFixed(1);
  return `${years} yr old`;
}

// Halo: a bead and a word, no capsule. Fresh is the quiet normal state (no green accent);
// aging is a warning and stale the one alarm (flare).
const TIER_STYLE: Record<FreshnessData["tier"], { dot: string; text: string; Icon: any; label: string }> = {
  fresh:   { dot: "bg-halo",   text: "text-ash",   Icon: CheckCircle2,  label: "Fresh" },
  aging:   { dot: "bg-warn",   text: "text-warn",  Icon: Clock,         label: "Aging" },
  stale:   { dot: "bg-flare",  text: "text-flare", Icon: AlertTriangle, label: "Stale" },
  unknown: { dot: "bg-pewter", text: "text-ash",   Icon: HelpCircle,    label: "Unknown" },
};

export function FreshnessIndicator({
  freshness,
  className = "",
  compact = false,
}: {
  freshness: FreshnessData | null | undefined;
  className?: string;
  /** Drop the `· N of M sources dated` inline label so the pill stays narrow
   *  when mounted in chrome. Hover tooltip still shows full per-source list. */
  compact?: boolean;
}) {
  const [hover, setHover] = useState(false);
  // No answer about the data's age (still loading, a sample, or a source with no reader of its own) says nothing, so the
  // pill draws nothing rather than a "No date info" label (Pulse ISA F67: no machine words on a first boot).
  if (!freshness) return null;
  // A source with no timestamp is not old, it has not reported: say so quietly, never as an age or an alarm.
  const never = isNever(freshness);
  const style = never ? { ...TIER_STYLE.unknown, label: "Updated" } : TIER_STYLE[freshness.tier];
  const age = never ? "never" : formatAge(freshness.daysOld);
  const Icon = style.Icon;
  const dated = freshness.perFile.filter(f => f.date);
  const undated = freshness.perFile.filter(f => !f.date);
  const sorted = [...dated].sort((a, b) => (a.date! < b.date! ? -1 : 1));
  const top = sorted.slice(0, 6);

  return (
    <div
      className={`relative inline-block ${className}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <div
        className="inline-flex items-center gap-1.5 py-1 cursor-default whitespace-nowrap"
        aria-label={`Data freshness: ${style.label} — ${age}`}
      >
        <span className={`w-[5px] h-[5px] rounded-full ${style.dot}`} />
        <Icon className={`w-3.5 h-3.5 ${style.text}`} strokeWidth={1.6} />
        <span className={`text-[12.5px] font-bold ${style.text}`}>
          {style.label}
        </span>
        <span className="font-mono text-[12px] text-ash">· {age}</span>
        {!compact && freshness.label && freshness.label !== "No date info" && (
          <span className="text-[12.5px] font-semibold text-pewter">· {freshness.label}</span>
        )}
      </div>

      {hover && dated.length > 0 && (
        <div className="absolute right-0 top-full mt-2 z-50 w-72 rounded-lg glass-raised p-3">
          <div className="text-[14px] font-bold text-halo mb-2 pb-1.5 border-b border-line-1">
            Data sources
          </div>
          <div className="flex flex-col gap-1">
            {top.map((f) => (
              <div key={f.name} className="flex items-center justify-between gap-2 text-[13px]">
                <span className="font-semibold text-ash truncate">{f.name}</span>
                <span className="font-mono text-[12px] text-halo tabular-nums shrink-0">{f.date}</span>
              </div>
            ))}
          </div>
          {undated.length > 0 && (
            <div className="mt-2 pt-2 border-t border-line-1 font-mono text-[12px] text-pewter">
              {undated.length} file{undated.length === 1 ? "" : "s"} without a date
            </div>
          )}
        </div>
      )}
    </div>
  );
}
