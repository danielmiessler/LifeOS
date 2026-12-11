"use client";
// The glance band on /vigil (Pulse ISA F44, ISC-1078): the day by severity, the emitters by state, what the tick did with
// what it saw, and the busiest sources, each drawn as a mark in its own coloured section. It takes counts the page already
// derives from /api/vigil, so it adds no route, and tests/glow-vigil.test.tsx renders it without a server. Theme colours only.
import { Activity, BellRing, Radio, Siren } from "lucide-react";
import { BarRow, Donut, Legend, MiniTiles, QuietState, Region, Ring, SegmentBar, BAD, GOOD, QUIET, WARN, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { countWord, noun } from "@/lib/count-words";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** Severity in colour: alarm for critical, warning for high, amber for medium, blue for low, quiet for info. */
export const SEV_TONE: Record<Severity, string> = { critical: BAD, high: WARN, medium: SERIES[3]!, low: SERIES[1]!, info: tint(QUIET, 80) };
export type EmitterState = "never" | "error" | "quiet" | "watching" | "live" | "not_installed";
/** Emitter state in colour: live green, watching blue, past cadence warning, never or failing alarm, not installed quiet. */
export const STATE_TONE: Record<EmitterState, string> = { live: GOOD, watching: SERIES[1]!, quiet: WARN, error: BAD, never: BAD, not_installed: QUIET };
export const STATE_WORD: Record<EmitterState, string> = { live: "live", watching: "watching", quiet: "past cadence", error: "failed its read", never: "never posted", not_installed: "not installed" };

/** Severity counts as parts, in severity order, empties dropped. Pure. */
export function severityParts(by: Partial<Record<string, number>>): Part[] {
  return SEVERITIES.map((s) => ({ key: s, label: s, value: by[s] ?? 0, color: SEV_TONE[s] })).filter((p) => p.value > 0);
}
/** Emitter states as parts, the ones that need a look first. Pure. */
export function stateParts(states: readonly EmitterState[]): Part[] {
  const order: EmitterState[] = ["never", "error", "quiet", "live", "watching", "not_installed"];
  return order.map((s) => ({ key: s, label: STATE_WORD[s], value: states.filter((x) => x === s).length, color: STATE_TONE[s] })).filter((p) => p.value > 0);
}

export interface GlanceProps {
  severity: Partial<Record<string, number>>;
  states: EmitterState[];
  decisions: { sent: number | null; ceiling: number | null; held: number | null; failed: number | null; digest: number | null; runs: number | null; expectedRuns: number | null };
  sources: Array<{ source: string; n: number; state: EmitterState }>;
  active?: string | null;
  onPickSource?: (s: string | null) => void;
}

export function VigilGlance({ severity, states, decisions, sources, active, onPickSource }: GlanceProps) {
  const sev = severityParts(severity);
  const sevTotal = sev.reduce((n, p) => n + p.value, 0);
  // Info is routine and outnumbers the rest by hundreds, so the ring draws what can need the user (low and up) and names info beside it.
  const alertParts = sev.filter((p) => p.key !== "info");
  const alertTotal = alertParts.reduce((n, p) => n + p.value, 0);
  const info = severity.info ?? 0;
  const st = stateParts(states);
  const needLook = states.filter((s) => s === "never" || s === "error" || s === "quiet").length;
  const alarms = (severity.critical ?? 0) + (severity.high ?? 0);
  const d = decisions;
  // The digest backlog runs to the hundred thousand, so it is a figure, not a share of this bar.
  const dParts: Part[] = [
    { key: "sent", label: "sent", value: d.sent ?? 0, color: GOOD },
    { key: "held", label: "held back", value: d.held ?? 0, color: SERIES[4]! },
    { key: "failed", label: "failed to send", value: d.failed ?? 0, color: BAD },
  ].filter((p) => p.value > 0);
  const top = sources.slice(0, 7);
  const max = Math.max(1, ...top.map((s) => s.n));
  return (
    <section data-part="vigil-glance" aria-label="Vigil at a glance" className="grid gap-5 md:grid-cols-2 xl:grid-cols-4 min-w-0">
      <Region name="vigil-severity" accent={alarms ? BAD : GOOD} icon={<Siren size={16} />} title="Last 24 hours" meta={countWord(sevTotal, "event")}>
        {sevTotal === 0 ? <QuietState tone="good" title="Nothing logged in 24 hours" body="Events appear here by severity as subsystems post them." /> : (
          <div className="flex flex-col items-center gap-3">
            {alertTotal === 0 ? <QuietState tone="good" title="Only routine events today" body={fmt(info) + " info events, nothing low or above."} /> : (
              <Donut parts={alertParts} size={156} centre={fmt(alertTotal)} sub="low and up" name="vigil-severity" label={"events in 24 hours by severity: " + sev.map((p) => p.label + " " + p.value).join(", ")} />
            )}
            <Legend parts={alertParts} className="justify-center" />
            <span className="text-[12.5px] text-pewter">plus <span className="font-mono text-ash">{fmt(info)}</span> routine info events</span>
          </div>
        )}
      </Region>
      <Region name="vigil-emitters" accent={needLook ? WARN : GOOD} icon={<Radio size={16} />} title="Emitters" meta={states.length + " registered · " + needLook + " need a look"}>
        {states.length === 0 ? <QuietState title="No emitters registered" body="Each subsystem that logs to Vigil appears here with its state." /> : (
          <div className="flex flex-col items-center gap-3">
            <Donut parts={st} size={156} centre={fmt(states.length - needLook)} sub="healthy" name="vigil-emitters" label={"emitters by state: " + st.map((p) => p.label + " " + p.value).join(", ")} />
            <Legend parts={st} className="justify-center" />
          </div>
        )}
      </Region>
      <Region name="vigil-decisions" accent={(d.failed ?? 0) > 0 ? BAD : SERIES[1]!} icon={<BellRing size={16} />} title="What reached you" meta="last 24 hours">
        {d.sent != null && d.ceiling ? <div className="flex items-center gap-4"><Ring pct={Math.min(100, (d.sent / d.ceiling) * 100)} color={d.sent > d.ceiling ? WARN : GOOD} size={84} display={String(d.sent)} label={d.sent + " of " + d.ceiling + " notifications today"} /><span className="text-[13px] text-ash min-w-0">{d.sent} of the {d.ceiling} notifications a day may send{d.sent > d.ceiling ? <span style={{ color: WARN }}>, over the ceiling</span> : null}</span></div> : null}
        {dParts.length === 0 ? <QuietState title="Nothing was sent or held" body="Notifications the tick sends, holds or saves for the digest appear here." /> : <><SegmentBar parts={dParts} label={"notification decisions: " + dParts.map((p) => p.label + " " + p.value).join(", ")} name="vigil-decisions" height={12} /><Legend parts={dParts} /></>}
        <MiniTiles name="vigil-decision-tiles" tiles={[
          { k: "Sent of ceiling", v: (d.sent ?? "—") + " / " + (d.ceiling ?? "—"), c: d.sent != null && d.ceiling != null && d.sent > d.ceiling ? WARN : GOOD },
          { k: "Digest waiting", v: d.digest == null ? "—" : fmt(d.digest), c: SERIES[1]! },
          { k: "Tick runs", v: (d.runs ?? "—") + " / " + (d.expectedRuns ?? "—"), c: d.runs != null && d.expectedRuns != null && d.runs < d.expectedRuns * 0.9 ? WARN : SERIES[1]! },
        ]} />
      </Region>
      <Region name="vigil-sources" accent={SERIES[5]!} icon={<Activity size={16} />} title="Busiest sources" meta="events in 24 hours · click one to filter">
        {top.length === 0 ? <QuietState title="No source has posted today" /> : (
          <div className="flex flex-col gap-1.5 min-w-0">
            {top.map((s) => (
              <BarRow key={s.source} label={s.source} value={s.n} max={max} color={active === s.source ? "var(--halo)" : STATE_TONE[s.state]}
                title={s.source + ": " + s.n + " events in 24 hours, " + STATE_WORD[s.state]} onClick={onPickSource ? () => onPickSource(active === s.source ? null : s.source) : undefined} />
            ))}
          </div>
        )}
      </Region>
    </section>
  );
}
