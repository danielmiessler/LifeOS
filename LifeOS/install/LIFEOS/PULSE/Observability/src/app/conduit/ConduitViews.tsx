"use client";
// The drawn parts of /conduit (Pulse ISA F44, ISC-1010): today's time by app and kind, each source Conduit reads with
// what it caught and how recently, the hourly read of what is flowing in, and the recent days, in the marks /work,
// /life and /atlas draw with. Each view takes its data as props so tests/glow-conduit.test.tsx renders them without a
// server; page.tsx reads /api/conduit/* and mounts them. Colours are theme variables only (HALO-13).
import { useState, type ReactNode } from "react";
import { CalendarDays, Cpu, GitCommit, Github, MonitorSmartphone, Radio, Sparkles, Timer } from "lucide-react";
import { BarRow, Capsule, Donut, Expander, HaloDial, Legend, MiniTiles, QuietState, Region, SegmentBar, Swatch, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { countWord, noun } from "@/lib/count-words";
import {
  FRESH_COLOR, FRESH_WORD, KINDS, KIND_COLOR, KIND_WORD, ago, blockParts, dayShort, monthShort, freshness, hm, kindParts, ratioPct,
  type DailyRecord, type Insight, type Kind, type SourcesReport,
} from "./conduitData";

export const ACCENT = { today: SERIES[2], sources: SERIES[4], insight: SERIES[3], recent: SERIES[5] } as const;

const SOURCE_ICON: Record<string, ReactNode> = {
  appFocus: <MonitorSmartphone className="w-4 h-4" />,
  git: <GitCommit className="w-4 h-4" />,
  claudeSession: <Cpu className="w-4 h-4" />,
  github: <Github className="w-4 h-4" />,
};
const SOURCE_COLOR = [SERIES[2], SERIES[3], SERIES[4], SERIES[5], SERIES[7], SERIES[1]];
const Caption = ({ children }: { children: ReactNode }) => <span className="text-[12.5px] font-semibold text-pewter">{children}</span>;

/** Today: every app block on the dial in its kind's colour, the kinds on the inner ring, the creation ratio in the middle,
 *  the day's counts beside it, and the blocks as bars that the kind tiles filter. */
export function TodayRegion({ today, blockKind, onKind }: { today: DailyRecord; blockKind: Kind | null; onKind: (k: Kind | null) => void }) {
  const parts = blockParts(today.blocks);
  const kinds = kindParts(today);
  const ratio = ratioPct(today);
  const counts: Record<Kind, number> = { creation: 0, consumption: 0, neutral: 0 };
  for (const b of today.blocks) counts[b.kind] = (counts[b.kind] ?? 0) + 1;
  const shown = (blockKind ? parts.filter((p) => today.blocks.find((b) => b.label === p.key)?.kind === blockKind) : parts);
  const max = Math.max(1, ...parts.map((p) => p.value));
  return (
    <Region name="conduit-today" accent={ACCENT.today} title={"Where the time went (today)" + (blockKind ? " · " + blockKind : "")} icon={<Timer className="w-4 h-4" />} meta={countWord(today.blocks.length, "block")}>
      <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-5 items-center min-w-0">
        {parts.length > 0 ? (
          <HaloDial name="conduit-apps" parts={parts} inner={kinds} valueText={(p) => hm(p.value)} centre={ratio + "%"} sub="Creation ratio" note={hm(today.totalMinutes) + " tracked"}
            label={"Today by app: " + parts.map((p) => p.label + " " + hm(p.value)).join(", ") + "; creation ratio " + ratio + "%"} />
        ) : (
          <QuietState title="No app-focus events yet" body="The first poll of the day fills this dial with the apps in front." />
        )}
        <div className="flex flex-col gap-4 min-w-0">
          <MiniTiles name="conduit-day" tiles={[
            { k: "Tracked today", v: hm(today.totalMinutes), c: ACCENT.today },
            { k: "LifeOS sessions", v: fmt(today.sessions), c: SERIES[4] },
            { k: "Commits", v: fmt(today.commits), c: SERIES[3] },
          ]} />
          <div className="flex flex-col gap-2 min-w-0">
            <div className="flex justify-between gap-2 text-[13px] font-semibold">
              <span className="whitespace-nowrap" style={{ color: KIND_COLOR.creation }}>Creation <span className="font-mono font-normal">{hm(today.creationMinutes)}</span></span>
              <span className="whitespace-nowrap" style={{ color: KIND_COLOR.consumption }}>Consumption <span className="font-mono font-normal">{hm(today.consumptionMinutes)}</span></span>
            </div>
            <SegmentBar name="conduit-kinds" parts={kinds} height={12} label={"Today: " + kinds.map((k) => k.label.toLowerCase() + " " + hm(k.value)).join(", ")} />
          </div>
          <div className="grid grid-cols-3 gap-2 min-w-0" data-kind-tiles>
            {KINDS.map((k) => {
              const on = blockKind === k;
              return (
                <button key={k} type="button" aria-pressed={on} onClick={() => onKind(on ? null : k)} title={on ? "Show every block" : "Show only " + k + " blocks"}
                  aria-label={KIND_WORD[k] + ": " + countWord(counts[k], "block") + (on ? ", showing only these" : ", show only these")}
                  className="text-left rounded-md px-2.5 py-1.5 min-w-0 cursor-pointer"
                  style={{ background: tint(KIND_COLOR[k], on ? 22 : 10), boxShadow: "inset 0 0 0 " + (on ? 2 : 1) + "px " + tint(KIND_COLOR[k], on ? 70 : 26) }}>
                  <div className="text-[12px] font-semibold text-pewter leading-tight">{k}</div>
                  <div className="font-mono text-[16px] font-semibold leading-snug" style={{ color: KIND_COLOR[k] }}>{counts[k]}</div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      <div className="flex flex-col gap-0.5 min-w-0" data-blocks>
        <Caption>{blockKind ? KIND_WORD[blockKind] + " blocks" : "Every block, longest first"}</Caption>
        {shown.length === 0 ? (
          <div className="text-[13px] text-ash py-1">{blockKind ? "No " + blockKind + " blocks today" : "No app-focus events yet"}</div>
        ) : (
          shown.map((p) => {
            const kind = today.blocks.find((b) => b.label === p.key)?.kind ?? "neutral";
            return (
              <div key={p.key} className="grid items-center gap-x-3 py-1 min-w-0 grid-cols-[minmax(0,1.3fr)_minmax(48px,1fr)_auto]" title={p.label + ": " + hm(p.value) + ", " + kind}>
                <span className="min-w-0 text-[13px] text-bone break-words">{p.label} <span className="text-[12px]" style={{ color: KIND_COLOR[kind] }}>{kind}</span></span>
                <span aria-hidden className="h-[7px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}>
                  <span className="block h-full rounded-full" style={{ width: Math.max(3, (p.value / max) * 100) + "%", background: p.color }} />
                </span>
                <span className="font-mono text-[12.5px] text-halo text-right tabular-nums">{hm(p.value)}</span>
              </div>
            );
          })
        )}
      </div>
    </Region>
  );
}

/** Each source Conduit reads: on or off, what it captures, what it caught today as a bar, its cadence and how fresh its
 *  last catch is; a donut of today's catch by source beside them. */
export function SourcesRegion({ sources, failed, now }: { sources: SourcesReport | null; failed: boolean; now: Date }) {
  const on = sources ? sources.sources.filter((s) => s.enabled).length : 0;
  return (
    <Region name="conduit-sources" accent={ACCENT.sources} title="Sources & cadence" icon={<Radio className="w-4 h-4" />} meta={sources ? on + " of " + sources.sources.length + " on" : undefined}>
      {!sources ? (
        failed
          ? <QuietState tone="warn" title="The sources could not be read" body="Capture keeps running on this machine; the list returns when Pulse answers." />
          : <QuietState title="Reading the sources" body="Each source and what it caught today draws here in a moment." />
      ) : sources.sources.length === 0 ? (
        <QuietState title="No sources are set up" body="Once a capture source is configured, its catch and cadence draw here." />
      ) : (
        <>
          <div className="flex flex-col sm:flex-row sm:items-center gap-5 min-w-0">
            <Donut name="conduit-catch" size={136} thickness={16} centre={fmt(sources.sources.reduce((n, s) => n + s.eventsToday, 0))} sub="events today"
              parts={sources.sources.map((s, i) => ({ key: s.id, label: s.label, value: s.eventsToday, color: SOURCE_COLOR[i % SOURCE_COLOR.length]! }))}
              label={"Events caught today: " + sources.sources.map((s) => s.label + " " + s.eventsToday).join(", ")} />
            <div className="flex flex-col gap-0.5 min-w-0 flex-1">
              <Caption>Caught today</Caption>
              {sources.sources.map((s, i) => (
                <BarRow key={s.id} label={s.label} value={s.eventsToday} max={Math.max(1, ...sources.sources.map((x) => x.eventsToday))} color={s.enabled ? SOURCE_COLOR[i % SOURCE_COLOR.length]! : "var(--slate)"} />
              ))}
            </div>
          </div>
          <div className="flex flex-col divide-y divide-[color:var(--line-1)] min-w-0" data-sources>
            {sources.sources.map((s, i) => {
              const f = freshness(s, now);
              return (
                <div key={s.id} className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-2.5 min-w-0">
                  <span className="flex items-center gap-2.5 min-w-0">
                    <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0"
                      style={{ background: tint(s.enabled ? SOURCE_COLOR[i % SOURCE_COLOR.length]! : "var(--slate)", 16), color: s.enabled ? SOURCE_COLOR[i % SOURCE_COLOR.length] : "var(--pewter)" }}>
                      {SOURCE_ICON[s.id] ?? <Radio className="w-4 h-4" />}
                    </span>
                    <span className="min-w-0">
                      <span className="text-[14.5px] font-semibold text-bone flex flex-wrap items-center gap-2">
                        {s.label}
                        <Capsule color={s.enabled ? "var(--ok)" : "var(--pewter)"}>{s.enabled ? "on" : "off"}</Capsule>
                      </span>
                      <span className="block text-[12.5px] text-ash leading-snug">{s.captures}</span>
                    </span>
                  </span>
                  <span className="flex items-center gap-3 shrink-0 font-mono text-[12.5px] sm:justify-self-end pl-[38px] sm:pl-0">
                    <span className="text-pewter">every {s.pollIntervalSec}s</span>
                    <span className="inline-flex items-center gap-1.5" title={"Last catch: " + FRESH_WORD[f]}>
                      <Swatch color={FRESH_COLOR[f]} round />
                      <span style={{ color: FRESH_COLOR[f] }}>{s.enabled ? ago(s.lastEventTs, now) : "off"}</span>
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </Region>
  );
}

/** The insight card's header line: "hourly read", its level when that says something more, and how fresh it is. Pure. */
export function insightMeta(insight: Pick<Insight, "available" | "level" | "generatedAt"> | null, now: Date): string {
  if (!insight?.available) return "hourly read";
  const level = insight.level ?? "low";
  return "hourly read" + (level === "hourly" ? "" : " · " + level) + " · updated " + ago(insight.generatedAt, now);
}

/** The hourly read: what is flowing in, as a narrative and its content types as one bar and a bar each with evidence. */
export function InsightRegion({ insight, failed, building, onRun, now, sampled = false }: {
  insight: Insight | null; failed: boolean; building: boolean; onRun: () => void; now: Date;
  /** The read is the shipped sample (Pulse ISA F67): run now draws quiet and waits for capture to be turned on. */
  sampled?: boolean;
}) {
  const parts: Part[] = (insight?.contentTypes ?? []).map((t, i) => ({ key: t.label, label: t.label, value: Math.round(t.share * 100), color: SOURCE_COLOR[i % SOURCE_COLOR.length]! }));
  return (
    <Region name="conduit-insight" accent={ACCENT.insight} title="What's flowing in" icon={<Sparkles className="w-4 h-4" />}
      meta={insightMeta(insight, now)}
      actions={
        <button type="button" onClick={onRun} disabled={building || sampled} title={sampled ? "Runs once capture is turned on" : undefined}
          className={"inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[13px] font-semibold " + (sampled ? "cursor-default" : "cursor-pointer disabled:opacity-60")}
          style={sampled
            ? { color: "var(--pewter)", background: "transparent", boxShadow: "inset 0 0 0 1px var(--line-2)" }
            : { color: ACCENT.insight, background: tint(ACCENT.insight, 12), boxShadow: "inset 0 0 0 1px " + tint(ACCENT.insight, 34) }}>
          {building ? "reading…" : "run now"}
        </button>
      }>
      {!insight ? (
        failed
          ? <QuietState tone="warn" title="The hourly read could not be reached" body="It will show once Pulse answers." />
          : <QuietState title="Reading the hourly read" body="What is flowing in draws here in a moment." />
      ) : (
        <>
          {insight.narrative && <p className="text-bone text-[15px] leading-relaxed">{insight.narrative}</p>}
          {parts.length > 0 ? (
            <div className="flex flex-col gap-3 min-w-0">
              <SegmentBar name="conduit-content" parts={parts} height={12} label={"Content types: " + parts.map((p) => p.label + " " + p.value + "%").join(", ")} />
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-x-6 gap-y-3 min-w-0" data-content-types>
                {(insight.contentTypes).map((t, i) => (
                  <div key={t.label} className="flex flex-col gap-1 min-w-0 rounded-md px-3 py-2"
                    style={{ background: tint(parts[i]!.color, 8), boxShadow: "inset 0 0 0 1px " + tint(parts[i]!.color, 22) }}>
                    <div className="flex items-baseline justify-between gap-3 min-w-0">
                      <span className="flex items-center gap-1.5 text-[14px] font-semibold text-bone min-w-0"><Swatch color={parts[i]!.color} /> <span className="break-words min-w-0">{t.label}</span></span>
                      <span className="font-mono text-[14px] tabular-nums shrink-0" style={{ color: parts[i]!.color }}>{Math.round(t.share * 100)}%</span>
                    </div>
                    {t.evidence && <div className="text-[12.5px] text-ash leading-snug">{t.evidence}</div>}
                  </div>
                ))}
              </div>
            </div>
          ) : (
            !insight.available && <QuietState title="No read yet" body="Use run now above; the read is written from today's capture in a few seconds." />
          )}
        </>
      )}
    </Region>
  );
}

/** The recent days: one stacked column per day of creation, consumption and neutral minutes, today last, with each
 *  day's creation share over it; each day's totals open beneath it. */
export function RecentRegion({ days, className }: { days: readonly DailyRecord[]; /** Lets the card grow to its column's height; the day columns take the room. */ className?: string }) {
  const [open, setOpen] = useState(false);
  if (days.length === 0) return null;
  const max = Math.max(1, ...days.map((d) => d.totalMinutes));
  const avg = Math.round(days.reduce((n, d) => n + ratioPct(d), 0) / days.length);
  return (
    <Region name="conduit-recent" accent={ACCENT.recent} title="Recent days" icon={<CalendarDays className="w-4 h-4" />} meta={countWord(days.length, "day")} className={className}>
      <MiniTiles name="conduit-recent-tiles" tiles={[
        { k: "Average creation", v: avg + "%", c: KIND_COLOR.creation },
        { k: "Commits", v: fmt(days.reduce((n, d) => n + d.commits, 0)), c: SERIES[3] },
        { k: "Sessions", v: fmt(days.reduce((n, d) => n + d.sessions, 0)), c: SERIES[4] },
      ]} />
      <div className="flex flex-col flex-1 gap-1.5 min-w-0">
        <div data-day-columns role="img" aria-label={"Recent days: " + days.map((d) => d.date + " " + hm(d.totalMinutes) + ", " + ratioPct(d) + "% creation").join("; ")}
          className="flex flex-1 items-stretch gap-2 min-h-[150px] min-w-0">
          {/* Heights are flex shares, not percentages, so the columns fill whatever height the card has: at least 150 px,
              and the rest of its column's height when the card stretches beside a taller one (Pulse ISA ISC-1340). */}
          {days.map((d) => (
            <div key={d.date} className="flex-1 min-w-0 flex flex-col items-stretch gap-1" title={d.date + ": " + hm(d.totalMinutes) + ", " + ratioPct(d) + "% creation, " + countWord(d.sessions, "session")}>
              <span aria-hidden style={{ flex: (max - d.totalMinutes) + " 1 0px" }} />
              <span className="font-mono text-[12px] text-center" style={{ color: KIND_COLOR.creation }}>{ratioPct(d)}%</span>
              <span className="flex flex-col rounded-[4px] overflow-hidden" style={{ flex: Math.max(1, d.totalMinutes) + " 1 0px", minHeight: 3, background: "var(--lead)" }}>
                {(["neutral", "consumption", "creation"] as const).map((k) => {
                  const v = k === "creation" ? d.creationMinutes : k === "consumption" ? d.consumptionMinutes : d.neutralMinutes;
                  return v > 0 ? <span key={k} className="block w-full" style={{ flex: v + " 1 0px", background: KIND_COLOR[k] }} /> : null;
                })}
              </span>
            </div>
          ))}
        </div>
        <div className="flex gap-2 min-w-0">
          {/* The month shows under the first day and under each 1st, so "29 30 1 2" reads as the end of one month and the start
              of the next at every width (Pulse ISA ISC-1340). */}
          {days.map((d, i) => {
            const month = i === 0 || d.date.endsWith("-01") ? monthShort(d.date) : null;
            return (
              <span key={d.date} className="flex-1 min-w-0 flex flex-col items-center text-[12px] font-mono text-pewter whitespace-nowrap overflow-hidden" title={d.date}>
                <span><span className="hidden sm:inline">{dayShort(d.date).split(" ")[0]} </span>{dayShort(d.date).split(" ").slice(1).join(" ")}</span>
                {month && <span data-month className="text-[11px] text-ash">{month}</span>}
              </span>
            );
          })}
        </div>
      </div>
      <Legend parts={KINDS.map((k) => ({ key: k, label: KIND_WORD[k], value: days.reduce((n, d) => n + (k === "creation" ? d.creationMinutes : k === "consumption" ? d.consumptionMinutes : d.neutralMinutes), 0), color: KIND_COLOR[k] }))} />
      <Expander name="conduit-day-rows" open={open} onToggle={() => setOpen((o) => !o)} more={"Each day's totals"} less="Hide the totals" />
      {open && <div className="flex flex-col divide-y divide-[color:var(--line-1)] min-w-0" data-day-rows>
        {[...days].reverse().map((d) => (
          <div key={d.date} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 py-1.5 min-w-0">
            <span className="font-mono text-[13px] text-ash whitespace-nowrap">{d.date}</span>
            <span className="font-mono text-[13px] text-halo tabular-nums whitespace-nowrap">{hm(d.totalMinutes)} · {ratioPct(d)}% creation · {d.sessions} sessions</span>
          </div>
        ))}
      </div>}
    </Region>
  );
}
