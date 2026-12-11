"use client";

import { useRef, useEffect, useMemo } from "react";
import type { RatingPulse } from "@/types/algorithm";

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatRelative(ts: number): string {
  const diff = Math.floor((Date.now() - ts) / 1000);
  if (diff < 60) return "just now";
  const m = Math.floor(diff / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

function formatTimeRange(first: number, last: number): string {
  const d1 = new Date(first);
  const d2 = new Date(last);
  return `${d1.getHours()}:${String(d1.getMinutes()).padStart(2, "0")} – ${d2.getHours()}:${String(d2.getMinutes()).padStart(2, "0")}`;
}

type MoodTier = { label: string; textColor: string; bgColor: string; borderColor: string; icon: string };

function getMood(avg: number): MoodTier {
  if (avg >= 9) return { label: "Euphoric", textColor: "text-halo", bgColor: "", borderColor: "border-line-1", icon: "◆" };
  if (avg >= 7) return { label: "Pleased", textColor: "text-halo", bgColor: "", borderColor: "border-line-1", icon: "▲" };
  if (avg >= 5) return { label: "Neutral", textColor: "text-ash", bgColor: "", borderColor: "border-line-1", icon: "●" };
  if (avg >= 3) return { label: "Frustrated", textColor: "text-warn", bgColor: "", borderColor: "border-line-1", icon: "▼" };
  return { label: "Stormy", textColor: "text-flare", bgColor: "", borderColor: "border-line-1", icon: "▼▼" };
}

function getTrend(pulses: RatingPulse[]): { arrow: string; label: string; color: string } {
  if (pulses.length < 4) return { arrow: "–", label: "Too few", color: "text-pewter" };
  const half = Math.floor(pulses.length / 2);
  const firstHalf = pulses.slice(0, half);
  const secondHalf = pulses.slice(half);
  const avg1 = firstHalf.reduce((s, p) => s + p.value, 0) / firstHalf.length;
  const avg2 = secondHalf.reduce((s, p) => s + p.value, 0) / secondHalf.length;
  const delta = avg2 - avg1;
  if (delta > 1.5) return { arrow: "↑", label: "Improving", color: "text-halo" };
  if (delta > 0.5) return { arrow: "↗", label: "Rising", color: "text-bone" };
  if (delta < -1.5) return { arrow: "↓", label: "Declining", color: "text-warn" };
  if (delta < -0.5) return { arrow: "↘", label: "Dipping", color: "text-warn" };
  return { arrow: "→", label: "Steady", color: "text-ash" };
}

function barColor(value: number): string {
  // Halo: the readout is white; low ratings warn, the lowest are an alarm.
  if (value >= 8) return "bg-halo";
  if (value >= 6) return "bg-bone";
  if (value >= 4) return "bg-ash";
  if (value >= 2) return "bg-warn";
  return "bg-flare";
}

function barTextColor(value: number): string {
  if (value >= 8) return "text-halo";
  if (value >= 6) return "text-bone";
  if (value >= 4) return "text-ash";
  if (value >= 2) return "text-warn";
  return "text-flare";
}

interface QuickPulseStripProps {
  pulses: RatingPulse[];
}

export default function QuickPulseStrip({ pulses }: QuickPulseStripProps) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollLeft = scrollRef.current.scrollWidth;
    }
  }, [pulses.length]);

  const avg = useMemo(() => {
    if (!pulses || pulses.length === 0) return 0;
    return pulses.reduce((sum, p) => sum + p.value, 0) / pulses.length;
  }, [pulses]);

  const trend = useMemo(() => getTrend(pulses || []), [pulses]);

  if (!pulses || pulses.length === 0) return null;

  // With fewer than three ratings, show a brief note because the sample is too small to summarize mood.
  if (pulses.length < 3) {
    const last = pulses[pulses.length - 1];
    return (
      <div className="px-4 py-1.5 border-b border-line-1 flex items-center gap-2">
        <span className={`text-[13px] font-mono font-bold ${barTextColor(last.value)}`}>{last.value}/10</span>
        <span className="text-[13px] text-pewter">
          {pulses.length} rating{pulses.length > 1 ? "s" : ""} in the last 24h
          {last.message ? ` — “${last.message.slice(0, 80)}”` : ""}
        </span>
        <span className="text-[13px] text-pewter ml-auto font-mono">{formatRelative(last.timestamp)}</span>
      </div>
    );
  }

  const mood = getMood(avg);
  const timeRange = formatTimeRange(pulses[0].timestamp, pulses[pulses.length - 1].timestamp);
  const lo = Math.min(...pulses.map((p) => p.value));
  const hi = Math.max(...pulses.map((p) => p.value));

  return (
    <div className={`px-4 py-2 border-b ${mood.borderColor} ${mood.bgColor}`}>
      <div className="flex items-center gap-4">

        {/* Mood + Score */}
        <div className="flex items-center gap-2.5 shrink-0">
          <div className="flex flex-col items-center">
            <span className={`text-[26px] font-sans font-light leading-none ${mood.textColor}`}>
              {avg.toFixed(1)}
            </span>
            <span className="text-[13px] text-pewter font-mono">/10</span>
          </div>
          <div className="flex flex-col gap-0.5">
            <span className={`text-[13px] font-bold leading-none ${mood.textColor}`}>
              {mood.icon} {mood.label}
            </span>
            <span className={`text-[13px] leading-none ${trend.color}`}>
              {trend.arrow} {trend.label}
            </span>
          </div>
        </div>

        {/* Separator */}
        <div className="w-px h-8 bg-[color:var(--slate)] shrink-0" />

        {/* Sparkline bar chart */}
        <div
          ref={scrollRef}
          className="flex items-end gap-px overflow-x-auto scrollbar-none flex-1 h-7"
        >
          {pulses.map((pulse, i) => {
            const heightPct = Math.max(10, (pulse.value / 10) * 100);
            return (
              <div
                key={`${pulse.timestamp}-${i}`}
                className="group relative shrink-0 flex items-end"
                style={{ height: "100%" }}
              >
                <div
                  className={`w-[3px] mx-[2px] ${barColor(pulse.value)} opacity-90 hover:opacity-100 transition-opacity cursor-default`}
                  style={{
                    height: `${heightPct}%`,
                    animation: i === pulses.length - 1 ? "bar-grow 300ms ease-out" : undefined,
                  }}
                />
                {/* Hover tooltip */}
                <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 px-2.5 py-1.5 rounded-md glass-raised text-[13px] text-halo opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none z-20 min-w-[180px] max-w-[280px]">
                  <div className="flex items-center gap-2 mb-0.5">
                    <span className={`font-mono text-[14px] ${barTextColor(pulse.value)}`}>
                      {pulse.value}/10
                    </span>
                    <span className="text-pewter text-[13px]">{formatTime(pulse.timestamp)}</span>
                  </div>
                  {pulse.message && (
                    <div className="text-ash text-[14px] leading-snug line-clamp-2">
                      {pulse.message}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Separator */}
        <div className="w-px h-8 bg-[color:var(--slate)] shrink-0" />

        {/* Stats */}
        <div className="flex flex-col gap-0.5 shrink-0 text-right">
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] font-semibold text-pewter">Range</span>
            <span className="text-[13px] font-mono text-halo">{lo}–{hi}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] font-semibold text-pewter">Count</span>
            <span className="text-[13px] font-mono text-halo">{pulses.length}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-[12.5px] font-semibold text-pewter">Span</span>
            <span className="text-[13px] font-mono text-halo">{timeRange}</span>
          </div>
        </div>
      </div>

      <style jsx>{`
        @keyframes bar-grow {
          0% { opacity: 0.6; }
          100% { opacity: 1; }
        }
      `}</style>
    </div>
  );
}
