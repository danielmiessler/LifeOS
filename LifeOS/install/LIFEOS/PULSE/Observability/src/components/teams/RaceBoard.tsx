"use client";

import { useState } from "react";
import { VendorMark } from "@/components/ui/VendorMark";
import { alpha, fmtDuration, fmtTokens, memberLabel, modelLabel, trackLabel, type RaceArmWire, type RaceWire } from "./model";
import { seriesColor } from "@/lib/halo-series";

// Halo: each arm is named in its own column, so its bead, rim and bar are the instrument ladder, not a series.
const TRACK_COLOR: Record<RaceArmWire["track"], string> = { native: "var(--halo)", team: "var(--ash)" };

type Metric = "checks" | "wall" | "tokens";

/** Which arm leads on a metric, and the plain word for it; null on a tie or a missing number. */
function lead(arms: [RaceArmWire, RaceArmWire], metric: Metric): { track: RaceArmWire["track"]; word: string } | null {
  const val = (x: RaceArmWire): number | null =>
    metric === "checks" ? (x.checks ? x.checks.passed : null) : metric === "wall" ? x.wallMs : x.tokens;
  const [a, b] = arms;
  const va = val(a);
  const vb = val(b);
  if (va === null || vb === null || va === vb) return null;
  const higherWins = metric === "checks";
  const track = (higherWins ? va > vb : va < vb) ? a.track : b.track;
  return { track, word: metric === "checks" ? "More passed" : metric === "wall" ? "Faster" : "Fewer tokens" };
}

/**
 * The same ask on both tracks, side by side: checks passed, wall time and tokens per track, and beside them the
 * context a reader needs before trusting the numbers — each arm's model mix, whether the arms ran at once, whose
 * tokens were not counted, and how many races of this ask exist (Team ISA ISC-32, ISC-41). One race is a
 * result, never a verdict, and the board says so.
 */
export function RaceBoard({ races, unavailable }: { races: RaceWire[]; unavailable: boolean }) {
  const [sel, setSel] = useState(0);
  const race = races[sel] ?? null;
  const pair: [RaceArmWire, RaceArmWire] | null = race
    ? [race.arms.find((a) => a.track === "native") ?? race.arms[0], race.arms.find((a) => a.track === "team") ?? race.arms[1]]
    : null;
  const sameAsk = race ? race.askRaces ?? races.filter((r) => r.ask === race.ask).length : 0;
  const waiting = race ? race.scored === null : false;

  return (
    <section aria-labelledby="team-race-title" className="halo-section">
      <div className="flex items-baseline justify-between gap-2 flex-wrap">
        <h3 id="team-race-title" className="team-section-title">Track Race</h3>
        <span className="font-mono text-[12px] text-pewter">{races.length ? `${races.length} ${races.length === 1 ? "race" : "races"} in all` : "No races yet"}</span>
      </div>
      {race ? (
        <>
          {races.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {races.map((r, i) => (
                <button key={r.id} type="button" onClick={() => setSel(i)} className="rounded px-2 py-0.5 text-[12px] border" style={{ borderColor: i === sel ? "var(--hand)" : "var(--line-2)", color: i === sel ? "var(--hand)" : "var(--ash)" }}>
                  Race {races.length - i}
                </button>
              ))}
            </div>
          )}
          <p className="mt-2 text-[13.5px] text-ash leading-snug line-clamp-3" title={race.ask}>&ldquo;{race.ask}&rdquo;</p>
          <ul className="mt-2 flex flex-wrap gap-1.5 text-[12px]" aria-label="Race context">
            <li data-race-fact="same-ask" className="rounded px-1.5 py-0.5 border border-line-2 text-ash">
              {sameAsk === 1 ? "1 race of this ask: one result, not a verdict" : `${sameAsk} races of this ask`}
            </li>
            <li data-race-fact="simultaneous" className="rounded px-1.5 py-0.5 border border-line-2 text-ash">
              {race.simultaneous === true ? "Arms ran at the same time" : race.simultaneous === false ? "Arms ran one after the other" : "Overlap known once scored"}
            </li>
            {waiting && (
              <li data-race-fact="waiting" className="rounded px-1.5 py-0.5 border text-[12px]" style={{ borderColor: "var(--warn)", color: "var(--warn)" }}>
                Waiting for score
              </li>
            )}
          </ul>
        </>
      ) : (
        <p className="mt-2 text-[13.5px] text-ash leading-snug">
          A race runs one ask on both tracks, each in its own worktree, and scores both with the same hidden checks. Start one with{" "}
          <code className="font-mono text-halo bg-surface-1 rounded-sm px-1">tt race</code> and your ask.
          {unavailable && <span className="block mt-1 text-pewter text-[12px]">The race record is not being served yet.</span>}
        </p>
      )}

      <div className="mt-3 grid grid-cols-2 gap-2.5">
        {(pair ?? [null, null]).map((arm, i) => {
          const track: RaceArmWire["track"] = arm?.track ?? (i === 0 ? "native" : "team");
          const c = TRACK_COLOR[track];
          const ahead = (m: Metric) => {
            const l = pair ? lead(pair, m) : null;
            return l && l.track === track ? l.word : null;
          };
          return (
            <div key={track} data-track={track} className="glass rounded-md p-3 min-w-0" style={{ border: `1px solid ${arm ? alpha(c, 0.4) : "var(--line-1)"}` }}>
              <div className="flex items-center gap-1.5">
                <span aria-hidden style={{ width: 8, height: 8, borderRadius: 99, background: c }} />
                <span className="text-[14px] text-halo">{trackLabel(track)}</span>
              </div>
              <RaceNumber label="Checks passed" value={arm?.checks ? `${arm.checks.passed}/${arm.checks.total}` : "—"} note={ahead("checks")} bar={arm?.checks ? arm.checks.passed / Math.max(1, arm.checks.total) : null} color={c} />
              <RaceNumber label="Wall time" value={arm?.wallMs != null ? fmtDuration(arm.wallMs) : "—"} note={ahead("wall")} />
              <RaceNumber label="Tokens" value={arm?.tokens != null ? fmtTokens(arm.tokens) : "—"} note={ahead("tokens")} />
              {arm && (
                <div className="mt-2.5 space-y-1.5 text-[12px] leading-snug">
                  <ModelMix mix={arm.modelMix ?? {}} />
                  <div data-race-fact="uncounted">
                    <span className="text-pewter">Tokens leave out: </span>
                    <span className="text-ash">{arm.uncounted === undefined ? "Not recorded" : arm.uncounted.length ? arm.uncounted.map(memberLabel).join(", ") : "No one"}</span>
                  </div>
                  {arm.track === "team" && arm.leadTokens != null && (
                    <div className="text-pewter">Lead&apos;s share: <span className="font-mono text-ash">{fmtTokens(arm.leadTokens)}</span></div>
                  )}
                  {arm.contaminated === true && (
                    <div data-race-fact="contaminated" className="rounded px-1.5 py-1" style={{ color: "var(--flare)", borderLeft: "2px solid var(--flare)" }} title={(arm.outsideWrites ?? []).join("\n")}>
                      Contaminated: wrote {arm.outsideWrites?.length ?? 0} {arm.outsideWrites?.length === 1 ? "file" : "files"} outside its worktree
                    </div>
                  )}
                  {!arm.finished && <div className="font-mono text-pewter">{arm.started ? "Still running" : "Not started"}</div>}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

// The model mix is a stacked bar with a key: its segments must be told apart, so they take Halo series colours.
const MIX_COLORS = [seriesColor(4), seriesColor(5), seriesColor(3), seriesColor(2), seriesColor(6)];

/** The arm's fresh tokens split by model, as a bar with a labelled key. */
function ModelMix({ mix }: { mix: Record<string, number> }) {
  const rows = Object.entries(mix).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((s, [, n]) => s + n, 0);
  if (rows.length === 0 || total === 0) {
    return <div data-race-fact="models"><span className="text-pewter">Model mix: </span><span className="text-ash">Known once scored</span></div>;
  }
  return (
    <div data-race-fact="models">
      <div className="text-pewter">Model mix</div>
      <div className="mt-1 flex h-1.5 rounded-full overflow-hidden bg-surface-1" aria-hidden>
        {rows.map(([id, n], i) => <div key={id} style={{ width: `${(n / total) * 100}%`, background: MIX_COLORS[i % MIX_COLORS.length] }} />)}
      </div>
      <ul className="mt-1 space-y-0.5">
        {rows.map(([id, n], i) => (
          <li key={id} className="flex items-center gap-1.5 text-ash">
            <span aria-hidden style={{ width: 6, height: 6, borderRadius: 99, background: MIX_COLORS[i % MIX_COLORS.length] }} />
            <VendorMark model={id} size={14} />
            {modelLabel(id)} <span className="font-mono text-pewter ml-auto">{Math.round((n / total) * 100)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RaceNumber({ label, value, note, bar, color }: { label: string; value: string; note: string | null; bar?: number | null; color?: string }) {
  return (
    <div className="mt-2.5">
      <div className="flex items-center justify-between gap-1">
        <span className="text-[12.5px] font-semibold text-pewter">{label}</span>
        {note && <span className="text-[12px] rounded px-1 text-ash whitespace-nowrap">{note}</span>}
      </div>
      <div className="font-mono text-[20px] text-halo leading-tight">{value}</div>
      {bar != null && color && (
        <div className="mt-1 h-1 rounded-full bg-surface-1 overflow-hidden"><div style={{ width: `${Math.round(bar * 100)}%`, height: "100%", background: color }} /></div>
      )}
    </div>
  );
}
