"use client";

import { useContext, useLayoutEffect, useRef, useState } from "react";
import { alpha, fmtAgo, nameLabel, stateLabel, toolLabel, type MemberWire } from "@/components/teams/model";
import SampleChip from "@/components/SampleChip";
import { LeadShape } from "./UnifiedOverview";
import { TrackSamplesContext } from "./unified-data";
import { callsOf, isEnded, memberCalls10m, runKey, TRACKS, type UnifiedRun } from "./unified-model";

/**
 * Who is on what, across every live run (Pulse ISA F41, ISC-779): one line per agent at work, its name in its own
 * colour, the run it works in by that run's track, and the tool it is on now. Working agents come first, newest call
 * first, then stalled ones; the rest of the row fills with the agents most recently active. It sits above the strip, so
 * the first screen answers who is doing what before any run is picked. A line picks its run onto the stage.
 */

export const ROSTER_MIN_W = 300;
export const ROSTER_GAP = 8;
/** Three short lines: the agent's name, the run it works in, and the tool it is on, so no line cuts another's words. */
export const ROSTER_ROW_H = 60;

export interface RosterEntry {
  m: MemberWire;
  run: UnifiedRun;
  /** Milliseconds since the agent's newest call or activity; Infinity when it has none. */
  quiet: number;
}

const RANK: Record<MemberWire["state"], number> = { working: 0, stalled: 1, idle: 2, done: 3, "not-started": 4 };

/** Every agent of every live run that has started, busiest first: working, then stalled, then by how recently it acted. */
export function rosterEntries(runs: UnifiedRun[], now: number): RosterEntry[] {
  const out: RosterEntry[] = [];
  // An ended run has nobody at work, so it adds no line here (ISC-809).
  for (const run of runs) {
    if (isEnded(run)) continue;
    for (const m of run.view?.members ?? []) {
      if (m.state === "not-started") continue;
      const last = Math.max(Date.parse(callsOf(m)[0]?.at ?? "") || 0, Date.parse(m.lastActive ?? "") || 0);
      out.push({ m, run, quiet: last ? Math.max(0, now - last) : Infinity });
    }
  }
  return out.sort((a, b) => RANK[a.m.state] - RANK[b.m.state] || a.quiet - b.quiet || a.m.name.localeCompare(b.m.name) || a.run.id.localeCompare(b.run.id));
}

/** How many lines the roster shows at a width: whole rows of columns, two rows while more agents are at work than one row holds (three on a phone). */
export function rosterLayout(width: number, entries: RosterEntry[]): { cols: number; rows: number; shown: number; more: number } {
  const cols = Math.max(1, Math.floor((width + ROSTER_GAP) / (ROSTER_MIN_W + ROSTER_GAP)));
  const active = entries.filter((e) => e.m.state === "working" || e.m.state === "stalled").length;
  const maxRows = cols === 1 ? 3 : 2;
  const rows = Math.min(maxRows, Math.max(1, Math.ceil(active / cols)));
  const slots = cols * rows;
  const shown = entries.length > slots ? slots - 1 : entries.length;
  return { cols, rows, shown, more: entries.length - shown };
}

function doing(m: MemberWire, now: number): string {
  const t = callsOf(m)[0] ?? null;
  const call = t ? `${toolLabel(t.name)}${t.summary ? ` · ${t.summary}` : ""}` : "No tool calls yet";
  if (m.state === "working") return call;
  return `${stateLabel(m.state)} ${t ? fmtAgo(t.at, now) : ""} · ${call}`.replace(/\s+·/, " ·");
}

function RosterLine({ e, now, onPick }: { e: RosterEntry; now: number; onPick: (r: UnifiedRun) => void }) {
  const { m, run } = e;
  const c = m.color || "var(--ash)";
  const track = TRACKS[run.track];
  const live = m.state === "working";
  const name = nameLabel(m.name, run.track);
  const what = doing(m, now);
  const calls = memberCalls10m(m, now).count;
  const label = `${name} · ${what} · ${run.title}`;
  return (
    <li data-roster={m.name} data-state={m.state} data-roster-run={run.id} title={label} className="min-w-0">
      <button
        type="button"
        onClick={() => onPick(run)}
        aria-label={`${name}, ${stateLabel(m.state)}, in ${run.title}: ${what}. Show this run.`}
        className="flex items-center gap-2.5 w-full min-w-0 h-full rounded-lg px-2.5 text-left transition-colors hover:bg-[color:var(--surface-2)]"
        style={{
          height: ROSTER_ROW_H,
          background: live ? `linear-gradient(90deg, ${alpha(c, 0.2)}, ${alpha(c, 0.04)} 70%)` : alpha(c, 0.04),
          border: `1px solid ${alpha(c, live ? 0.5 : 0.18)}`,
          boxShadow: live ? `0 0 18px ${alpha(c, 0.18)}` : "none",
          opacity: m.state === "done" ? 0.72 : 1,
        }}
      >
        <span className="min-w-0 flex-1 flex flex-col justify-center">
          <span data-roster-name title={name} className="min-w-0 truncate pr-0.5 text-[13.5px] font-bold leading-tight" style={{ color: live ? c : alpha(c, 0.85) }}>{name}</span>
          <span className="flex items-center gap-1.5 min-w-0 leading-tight mt-0.5">
            <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden className="shrink-0">
              <LeadShape track={run.track} x={6} y={6} r={4.4} fill={alpha(track.color, 0.35)} stroke={track.color} strokeWidth={1.2} />
            </svg>
            <span title={run.title} className="min-w-0 truncate text-[12px] font-semibold" style={{ color: alpha(track.color, 0.9) }}>{run.title}</span>
          </span>
          <span data-roster-doing title={what} className={`min-w-0 truncate font-mono text-[12px] leading-tight mt-0.5 ${live ? "text-bone" : "text-pewter"}`}>{what}</span>
        </span>
        {/* The avatar comes after the words in the page and is moved ahead of them by `order`, so a line's text opens on the agent's name. */}
        <span aria-hidden className="relative shrink-0 grid place-items-center rounded-full order-first" style={{ width: 30, height: 30, border: `1.5px solid ${alpha(c, live ? 1 : 0.55)}`, color: c, fontSize: 14, background: alpha(c, live ? 0.22 : 0.08), boxShadow: live ? `0 0 12px ${alpha(c, 0.5)}` : "none" }}>
          {name.charAt(0)}
          {live && <span className="uv-ring absolute inset-[-4px] rounded-full" style={{ border: `1.5px solid ${alpha(c, 0.6)}` }} />}
        </span>
        {calls > 0 && (
          <span aria-hidden className="shrink-0 flex items-end gap-[2px] h-[18px]" title={`${calls} calls in 10 min`}>
            {Array.from({ length: Math.min(5, calls) }, (_, k) => (
              <span key={k} style={{ width: 3, height: 6 + k * 3, borderRadius: 1, background: c, opacity: 0.45 + k * 0.12 }} />
            ))}
          </span>
        )}
      </button>
    </li>
  );
}

const useIsoLayoutEffect = typeof window === "undefined" ? () => {} : useLayoutEffect;

export function UnifiedRoster({ runs, now, onPick }: { runs: UnifiedRun[]; now: number; onPick: (r: UnifiedRun) => void }) {
  const ref = useRef<HTMLUListElement | null>(null);
  const [width, setWidth] = useState(1348);
  const samples = useContext(TrackSamplesContext);
  const entries = rosterEntries(runs, now);
  // The list mounts only once an agent has started, so the measurement waits for it: measured at mount alone, a list
  // that appeared later kept the 1348 px default and laid four 84 px tiles across a phone (ISC-822).
  const drawn = entries.length > 0;
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(Math.round(el.clientWidth));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [drawn]);
  if (!drawn) return null;
  const lay = rosterLayout(width, entries);
  const working = entries.filter((e) => e.m.state === "working").length;
  const rest = entries.slice(lay.shown);
  // The roster's own Sample tag while every run it lists is drawn from the shipped sample (Pulse ISA F67).
  const sample = entries.every((e) => samples[e.run.track]) ? samples[entries[0]!.run.track] ?? null : null;
  return (
    <section aria-label="Who is on what" data-roster-band className="min-w-0">
      <h3 className="flex items-baseline gap-2 mb-1.5 whitespace-nowrap text-[12px] font-bold uppercase tracking-[0.08em] text-ash">
        <span>Who is on what</span>
        <span className="normal-case tracking-normal font-semibold text-pewter">{sample ? `${working} at work in this sample` : working ? `${working} working now` : "nobody working this minute"}</span>
        {sample && <SampleChip className="self-center" />}
      </h3>
      <ul ref={ref} className="grid min-w-0" style={{ gridTemplateColumns: `repeat(${lay.cols}, minmax(0, 1fr))`, gap: ROSTER_GAP }}>
        {entries.slice(0, lay.shown).map((e) => (
          <RosterLine key={`${runKey(e.run)}|${e.m.name}`} e={e} now={now} onPick={onPick} />
        ))}
        {lay.more > 0 && (
          <li data-roster-more={lay.more} title={`${lay.more} more agents: ${rest.map((e) => nameLabel(e.m.name, e.run.track)).join(", ")}`} className="min-w-0 flex items-center gap-2 rounded-lg px-3 text-[12.5px] font-semibold text-ash" style={{ height: ROSTER_ROW_H, border: "1px dashed var(--line-2)" }}>
            <span className="flex -space-x-1.5 shrink-0" aria-hidden>
              {rest.slice(0, 6).map((e) => (
                <span key={`${runKey(e.run)}|${e.m.name}`} style={{ width: 12, height: 12, borderRadius: 99, background: alpha(e.m.color || "var(--ash)", e.m.state === "working" ? 1 : 0.4), border: "1.5px solid var(--surface-1)" }} />
              ))}
            </span>
            <span className="truncate">{`${lay.more} more agents`}</span>
          </li>
        )}
      </ul>
    </section>
  );
}
