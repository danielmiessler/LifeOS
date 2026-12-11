"use client";
/**
 * The date filter above every Finances tab but Plan (Pulse ISA F66): presets from this month to all of it, or a custom
 * pair of months, with the span it resolves to written beside it. The page owns the choice and remembers it.
 */
import { CalendarRange } from "lucide-react";
import { TabBar } from "@/components/ui/chrome";
import { RANGE_PRESETS, monthsBetween, rangeMonthName, rangeSpan, type MonthRange, type RangeChoice, type RangePreset } from "./financeRange";

const SELECT = "bg-transparent border border-line-2 rounded-md px-2 py-1 font-mono text-[12.5px] text-bone cursor-pointer hover:border-[color:var(--halo)]";

export function RangeBar({ choice, range, earliest, current, onChange }: { choice: RangeChoice; range: MonthRange; earliest: string; current: string; onChange: (c: RangeChoice) => void }) {
  const months = monthsBetween(earliest, current).reverse();
  const pick = (p: RangePreset) => onChange(p === "custom" ? { preset: p, from: choice.from ?? range.from, to: choice.to ?? range.to } : { ...choice, preset: p });
  return (
    <div data-finance-range={choice.preset} className="flex flex-wrap items-center gap-x-4 gap-y-2 mb-4 min-w-0">
      <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-pewter">
        <CalendarRange className="w-3.5 h-3.5" aria-hidden /> Dates
      </span>
      <TabBar tabs={RANGE_PRESETS} active={choice.preset} onChange={pick} className="!mb-0 !border-b-0 !gap-x-4" />
      {choice.preset === "custom" && (
        <span className="inline-flex items-center gap-2 text-[12.5px] text-pewter">
          <label className="inline-flex items-center gap-1.5">From
            <select aria-label="From month" className={SELECT} value={range.from} onChange={(e) => onChange({ preset: "custom", from: e.target.value, to: range.to })}>
              {months.map((m) => <option key={m} value={m}>{rangeMonthName(m)}</option>)}
            </select>
          </label>
          <label className="inline-flex items-center gap-1.5">to
            <select aria-label="To month" className={SELECT} value={range.to} onChange={(e) => onChange({ preset: "custom", from: range.from, to: e.target.value })}>
              {months.map((m) => <option key={m} value={m}>{rangeMonthName(m)}</option>)}
            </select>
          </label>
        </span>
      )}
      <span className="font-mono text-[12.5px] text-ash" data-range-label>{range.label} · {rangeSpan(range)}</span>
    </div>
  );
}
