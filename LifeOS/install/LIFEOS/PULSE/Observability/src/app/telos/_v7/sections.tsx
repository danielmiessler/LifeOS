"use client";

// Problems · Mission · Metrics · Challenges×Strategies · Team · Budget · Recommendations · Preferences
// v6 theming lock — <div role="button"> + .telos-card + inline bg backups.

import { useState } from "react";
import type { CSSProperties, ReactNode, MouseEvent as ReactMouseEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Goal, Telos } from "./data";
import { Icons } from "./icons";
import { BandSampleMark, useTelosIds, useTelosSample } from "./sample-context";
import { Gauge, GoalOrbit, Legend, PairDial, ProblemWheel, TickRing } from "./charts";
import { SERIES, seriesColor } from "@/lib/halo-series";
import {
  ACCENT, CardButton, FoldPreview, Capsule, Capped, DimCapsules, GlowBand, GOAL_STATE_TONE, IdDisc, Pips, RefCapsules, Ring, SegmentBar, SEVERITY_TONE,
  PartLine, STATUS_TONE, STATUS_WORD, StatCell, goalState, parseMetric, ratioTone, tint, useBandFold, type Part,
} from "./glow";

// Halo: entries sit on the room as hairline rows (styles.css), so no inline slab fill.
const CARD_BG: CSSProperties = {};

interface RBtnProps {
  className?: string;
  style?: CSSProperties;
  onClick?: (e: ReactMouseEvent | ReactKeyboardEvent) => void;
  children?: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}

function RBtn({ className = "", style, onClick, children, onMouseEnter, onMouseLeave }: RBtnProps) {
  const kd = (e: ReactKeyboardEvent) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (onClick) onClick(e);
    }
  };
  return (
    <div
      role="button"
      tabIndex={0}
      className={className}
      style={{ ...CARD_BG, ...(style || {}) }}
      onClick={onClick}
      onKeyDown={kd}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
    </div>
  );
}

interface CommonSectionProps {
  telos: Telos;
  onTrace: (id: string | null) => void;
  showIds: boolean;
  openFile?: (name: string) => void;
}

// Inline reference-pill row. Renders a label + clickable ID pills.
// Click a pill → onTrace(id) opens the trace modal so the user can navigate
// the relationship graph by following the chain. Empty array renders "none".
function RefRow({ label, ids, onTrace }: { label: string; ids: readonly string[]; onTrace: (id: string | null) => void }) {
  return (
    <div className="ref-row muted" style={{display:'flex',flexWrap:'wrap',gap:'4px 10px',alignItems:'baseline',marginTop:4}}>
      <span>{label}:</span>
      {ids.length > 0 ? ids.map(refId => (
        <span key={refId} role="button" tabIndex={0} className="ref-pill mono"
          onClick={(e)=>{e.stopPropagation();onTrace(refId);}}
          onKeyDown={(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();e.stopPropagation();onTrace(refId);}}}
>
          {refId}
        </span>
      )) : <span>none</span>}
    </div>
  );
}

// ---------- PROBLEMS ----------
/** Split a strategy title at its first em dash outside brackets: "Play — rule" → [play, rule]. A dash
 *  inside a parenthetical belongs to the title, so "X (renamed: … — …)" stays whole. */
function splitRule(title: string): [string, string | undefined] {
  let depth = 0;
  for (let i = 0; i < title.length; i++) {
    const ch = title[i];
    if (ch === "(" || ch === "[") depth++;
    else if ((ch === ")" || ch === "]") && depth > 0) depth--;
    else if (ch === "—" && depth === 0) {
      const head = title.slice(0, i).trim();
      const rest = title.slice(i + 1).split("—")[0].trim();
      return [head || title, rest || undefined];
    }
  }
  return [title, undefined];
}

const SEV_LEVEL: Record<string, number> = { high: 3, med: 2, low: 1 };
const SEV_WORD: Record<string, string> = { high: "high", med: "medium", low: "low" };
const grid = (min: number): CSSProperties => ({ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(min(${min}px, 100%), 1fr))`, gap: 12, minWidth: 0 });
const TITLE: CSSProperties = { fontSize: 14.5, fontWeight: 600, lineHeight: 1.4, color: "var(--bone)", overflowWrap: "break-word", margin: 0 };
const NOTE: CSSProperties = { fontSize: 13, lineHeight: 1.5, color: "var(--ash)", margin: 0, overflowWrap: "break-word" };
const FOOT: CSSProperties = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 10px", marginTop: 10, minWidth: 0 };

export function Problems({ telos, onTrace, openFile }: CommonSectionProps) {
  const ids = useTelosIds();
  const sampled = !!useTelosSample();
  if (telos.problems.length === 0) return null;
  const A = ACCENT.problems;
  const addressedBy = (pid: string) => telos.missions.filter((m) => (m.addresses ?? []).includes(pid)).map((m) => m.id);
  const sevParts: Part[] = (["high", "med", "low"] as const).map((s) => ({ key: s, label: SEV_WORD[s]!, value: telos.problems.filter((p) => p.severity === s).length, color: SEVERITY_TONE[s]! }));
  const addressed = telos.problems.filter((p) => addressedBy(p.id).length > 0).length;
  const affecting = telos.problems.filter((p) => p.affects.length > 0).length;
  return (
    <GlowBand
      id="sec-problems"
      name="problems"
            accent={A}
      title="Problems"
      meta={`${telos.problems.length} named`}
      sub="The systemic issues above Mission. These are why the Mission exists."
      stats={telos.problems.length > 0 && (
        <>
          <StatCell name="severity" label="by severity" value={telos.problems.length} accent={A} note={<><SegmentBar parts={sevParts} name="problem-severity" /><PartLine items={sevParts.filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`)} /></>} />
          <StatCell name="addressed" label="addressed by a mission" value={`${addressed}/${telos.problems.length}`} accent={A} mark={<Ring value={addressed} max={telos.problems.length} accent={A} size={40} />} note={addressed === 0 ? "no mission names one yet" : `${telos.problems.length - addressed} still unclaimed`} />
          <StatCell name="affects" label="linked to what they affect" value={`${affecting}/${telos.problems.length}`} accent={A} mark={<Ring value={affecting} max={telos.problems.length} accent={A} size={40} />} note={<PartLine joiner=" " style={{ marginTop: 0, columnGap: "1ch" }} items={[`${affecting} of ${telos.problems.length} problems`, "name what they affect"]} />} />
        </>
      )}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: 18, alignItems: "center" }}>
      <div style={{ flex: "0 1 300px", minWidth: 0, margin: "0 auto" }}>
        <ProblemWheel problems={telos.problems} missions={telos.missions} onPick={(id) => (openFile ? openFile("TELOS.md") : onTrace(id))} />
        <Legend style={{ justifyContent: "center", marginTop: 8 }} items={[
          { color: SEVERITY_TONE.med!, label: "severity" },
          { color: ACCENT.mission, label: "mission addresses it", dashed: true },
          { color: ACCENT.problems, label: "affects linked", dashed: true },
        ]} />
      </div>
      <div style={{ flex: "1 1 560px", minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="tg-prob-grid" style={grid(250)}>
        {telos.problems.map((p, i) => {
          const tone = SEVERITY_TONE[p.severity] ?? "var(--pewter)";
          const by = addressedBy(p.id);
          return (
            <CardButton key={p.id} accent={A} lit={i === 0} data={{ "data-problem": p.id }} onClick={() => (openFile ? openFile("TELOS.md") : onTrace(p.id))}>
              <div style={{ display: "flex", gap: 10, alignItems: "flex-start", minWidth: 0 }}>
                <IdDisc id={p.id} accent={A} lit={i === 0} />
                <p style={TITLE}>{p.title}</p>
              </div>
              {p.note && <p style={{ ...NOTE, marginTop: 8 }}>{p.note}</p>}
              <div style={FOOT}>
                <Capsule color={tone} title={`severity ${SEV_WORD[p.severity] ?? p.severity}`} name="severity">
                  <Pips n={SEV_LEVEL[p.severity] ?? 0} of={3} accent={tone} label={`severity ${SEV_WORD[p.severity] ?? p.severity}`} />
                  {SEV_WORD[p.severity] ?? p.severity}
                </Capsule>
                {by.length > 0 && by.map((m) => <Capsule key={m} color={ACCENT.mission} mono={ids.long(m) === m} onClick={() => onTrace(m)} title={`addressed by ${ids.long(m)}`}>{ids.long(m)}</Capsule>)}
                {p.affects.length > 0 && <RefCapsules label="affects" ids={p.affects} accent={A} onTrace={onTrace} />}
              </div>
            </CardButton>
          );
        })}
      </div>
      {sampled && <MissionAnswers telos={telos} onTrace={onTrace} openFile={openFile} />}
      </div>
      </div>
    </GlowBand>
  );
}

// ---------- MISSION + GOALS ----------
interface MissionGoalsProps extends CommonSectionProps {
  /** A line drawn above the goals (the page passes the campaigns-behind pointer, ISC-882). */
  goalsNote?: ReactNode;
  missionId: string;
  onMission: (id: string) => void;
  onOpenGoal: (g: Goal) => void;
}

/** "… by end of 2026", "… by 2028": the year a goal names as its horizon, or null. */
/**
 * Under the shipped sample's problem cards: each mission with the problems it answers, in words (Pulse ISA F67). It reads
 * the same missions the next band draws, so the space beside the wheel holds the answer to "why the mission exists"
 * instead of an empty band.
 */
function MissionAnswers({ telos, onTrace, openFile }: Pick<CommonSectionProps, "telos" | "onTrace" | "openFile">) {
  const ids = useTelosIds();
  const rows = telos.missions.filter((m) => (m.addresses ?? []).length > 0);
  if (rows.length === 0) return null;
  return (
    <div data-mission-answers={rows.length} style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
      <span style={{ fontSize: 12.5, fontWeight: 700, color: ACCENT.mission }}>The missions that answer them</span>
      {rows.map((m) => (
        <CardButton key={m.id} accent={ACCENT.mission} pad="8px 12px 8px 14px" data={{ "data-mission-answer": m.id }} onClick={() => (openFile ? openFile("TELOS.md") : onTrace(m.id))}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 10px", minWidth: 0 }}>
            <IdDisc id={m.id} accent={ACCENT.mission} size={24} />
            <span style={{ ...TITLE, flex: "1 1 220px" }}>{m.title}</span>
            <RefCapsules label="answers" ids={m.addresses ?? []} accent={ACCENT.problems} onTrace={onTrace} />
          </div>
        </CardButton>
      ))}
    </div>
  );
}

export function goalYear(title: string): number | null {
  const m = title.match(/\bby (?:the )?(?:end of |EOY )?(20\d\d)\b/i);
  return m ? parseInt(m[1]!, 10) : null;
}

export function MissionGoals({ telos, missionId, onMission, onTrace, onOpenGoal, openFile, goalsNote }: MissionGoalsProps) {
  const ids = useTelosIds();
  const A = ACCENT.mission;
  const sampled = !!useTelosSample();
  const active = telos.missions.find((m) => m.id === missionId) ?? telos.missions[0];
  const metricMap: Record<string, Telos["metrics"][number]> = Object.fromEntries(
    telos.metrics.map((m) => [m.id, m]),
  );
  // A fresh install has no missions and no goals; the page's empty-state guide covers it, so this
  // band draws nothing. Goals with no mission still draw, with an add-a-mission hint in the mission
  // card's place. (public PR #2404, @folkerth)
  if (!active && telos.goals.length === 0) return null;
  const strategiesFor = (gid: string) => (telos.strategies ?? []).filter((s) => s.implements.includes(gid)).map((s) => s.id);
  const states = telos.goals.map((g) => goalState(g.title));
  const stateParts: Part[] = (["active", "achieved", "dropped"] as const).map((s) => ({ key: s, label: s, value: states.filter((x) => x === s).length, color: GOAL_STATE_TONE[s] }));
  const withStrategy = telos.goals.filter((g) => strategiesFor(g.id).length > 0).length;
  const withKpi = telos.goals.filter((g) => !!(g.kpi && g.target) || g.pct > 0).length;
  const year = new Date().getFullYear();
  const years = telos.goals.map((g) => goalYear(g.title)).filter((y): y is number => y !== null);
  const yearParts: Part[] = Array.from(new Set(years)).sort().map((y, i) => ({ key: String(y), label: `by ${y}`, value: years.filter((x) => x === y).length, color: y <= year ? "var(--warn)" : seriesColor(i + 1) }));
  return (
    <GlowBand
      id="sec-mission"
      name="mission"
            accent={A}
      title="Mission & Goals"
      meta={`${telos.missions.length} mission${telos.missions.length === 1 ? "" : "s"} · ${telos.goals.length} goals`}
      sub="The chosen purpose and the outcomes in its service."
      actions={telos.missions.length > 0 && (
        <div className="seg">
          {telos.missions.map((m) => (
            <button key={m.id} className={m.id === missionId ? "on" : ""} onClick={() => onMission(m.id)} type="button" title={m.title}>
              {m.horizon?.trim() || m.id}
            </button>
          ))}
        </div>
      )}
      stats={telos.goals.length > 0 && (
        <>
          <StatCell name="goal-states" label="goals by state" value={telos.goals.length} accent={A} note={<><SegmentBar parts={stateParts} name="goal-states" /><PartLine items={stateParts.filter((p) => p.value > 0).map((p) => `${p.value} ${p.label}`)} /></>} />
          <StatCell name="goal-strategy" label="with a strategy" value={`${withStrategy}/${telos.goals.length}`} accent={A} mark={<Ring value={withStrategy} max={telos.goals.length} accent={withStrategy < telos.goals.length ? "var(--warn)" : A} size={40} />} note={withStrategy < telos.goals.length ? `${telos.goals.length - withStrategy} drift without one` : "every goal has a play"} />
          <StatCell name="goal-measured" label="measured" value={`${withKpi}/${telos.goals.length}`} accent={A} mark={<Ring value={withKpi} max={telos.goals.length} accent={A} size={40} />} note="KPI or progress recorded" />
          {yearParts.length > 0 && <StatCell name="goal-horizons" label="horizons" value={years.length} accent={A} note={<><SegmentBar parts={yearParts} name="goal-horizons" /><PartLine items={yearParts.map((p) => `${p.value} ${p.label}`)} /></>} />}
        </>
      )}
    >
      {!active && <p className="muted" style={{ margin: "0 0 12px", fontSize: 14 }}>No mission yet. Add one under ## Mission in TELOS.md.</p>}
      {active && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 18, alignItems: "center", marginBottom: 14 }}>
        <div style={{ flex: "0 1 290px", minWidth: 0, margin: "0 auto" }}>
          <GoalOrbit goals={telos.goals} missions={telos.missions} yearOf={goalYear} onPick={(g) => (openFile ? openFile("TELOS.md") : onOpenGoal(g))} />
          <Legend style={{ justifyContent: "center", marginTop: 6 }} items={[
            { color: GOAL_STATE_TONE.active, label: "active" },
            { color: GOAL_STATE_TONE.achieved, label: "achieved" },
            { color: GOAL_STATE_TONE.dropped, label: "dropped", dashed: true },
          ]} />
        </div>
        <div style={{ flex: "1 1 480px", minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }}>
          {telos.missions.map((m) => {
            const lit = m.id === active.id;
            return (
              <CardButton key={m.id} accent={A} lit={lit} faded={false} className={lit ? "tg-mission-card" : "tg-mission-alt"} data={{ "data-mission": m.id }} onClick={() => (openFile ? openFile("TELOS.md") : onTrace(m.id))}>
                <div style={{ display: "flex", gap: 12, alignItems: "center", minWidth: 0 }}>
                  <IdDisc id={m.id} accent={A} lit={lit} size={36} />
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: A, letterSpacing: ".04em" }}>Mission{m.horizon?.trim() ? ` · ${m.horizon.trim()}` : ""}</div>
                    <h3 style={{ margin: 0, fontSize: lit ? 22 : 18, lineHeight: 1.3, fontWeight: lit ? 500 : 400, color: "var(--halo)", overflowWrap: "break-word" }}>{m.title}</h3>
                  </div>
                </div>
                {m.summary && <p style={{ ...NOTE, marginTop: 8, fontSize: 14 }}>{m.summary}</p>}
                <div style={FOOT}>
                  <RefCapsules label="addresses" ids={m.addresses ?? []} accent={ACCENT.problems} onTrace={onTrace} />
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, color: "var(--ash)" }}>
                    <span aria-hidden style={{ display: "inline-flex", gap: 2 }}>
                      {telos.goals.map((g, gi) => <span key={g.id} style={{ width: 6, height: 12, borderRadius: 2, background: GOAL_STATE_TONE[states[gi]!] }} />)}
                    </span>
                    {servesCount(states.filter((s) => s === "active").length)}
                  </span>
                </div>
              </CardButton>
            );
          })}
        </div>
        </div>
      )}

      {telos.goals.length > 0 && goalsNote}
      {/* The sample's six goals sit as two even rows of three at 1440 rather than five and one (Pulse ISA F67). */}
      <div className="tg-goals" id="sec-goals" style={grid(sampled ? 380 : 250)}>
        {telos.goals.map((g, gi) => {
          const primaryMetric = metricMap[g.metrics[0]];
          const addresses = (g as Goal & { addresses?: readonly string[] }).addresses ?? [];
          const hasKpi = !!(g.kpi && g.target);
          const hasDelta = typeof g.delta === "number" && Number.isFinite(g.delta);
          const state = states[gi]!;
          const tone = GOAL_STATE_TONE[state];
          const plays = strategiesFor(g.id);
          const y = goalYear(g.title);
          return (
            <CardButton key={g.id} accent={tone} faded={false} data={{ "data-goal": g.id, "data-goal-state": state }} onClick={() => (openFile ? openFile("TELOS.md") : onOpenGoal(g))}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center", marginBottom: 6 }}>
                <Ring value={g.pct} max={g.pct > 0 ? 100 : 0} accent={tone} size={30} stroke={3} title={g.pct > 0 ? `${ids.long(g.id)} ${g.pct}% of the way` : `${ids.long(g.id)} progress not measured`} center={g.pct > 0 ? undefined : <tspan fill={tone} fontSize={8.5}>{ids.short(g.id)}</tspan>} />
                {g.pct > 0 && <span className={ids.long(g.id) === g.id ? "mono" : undefined} style={{ fontSize: 12, color: tone, fontWeight: 700, whiteSpace: "nowrap" }}>{ids.long(g.id)}</span>}
                <Capsule color={tone} dot name="goal-state">{state}</Capsule>
                {y !== null && <Capsule color={y <= year ? "var(--warn)" : "var(--ash)"} mono title={`horizon ${y}`} name="goal-year">{`by ${y}`}</Capsule>}
              </div>
              <h3 style={{ ...TITLE, fontSize: 14, opacity: state === "dropped" ? 0.7 : 1 }}>{g.title}</h3>
              {g.summary && <p style={{ ...NOTE, marginTop: 8 }}>{g.summary}</p>}
              {hasKpi && (
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", columnGap: 8, rowGap: 2, marginTop: 8, fontFamily: "var(--mono)", fontSize: 13.5 }}>
                  {/* A label never breaks inside itself: a long one moves the whole row on to a second line, so no word lands
                      on the progress bar under it (F73 round 4: "Paying / users" over the bar). */}
                  <span style={{ color: "var(--halo)", whiteSpace: "nowrap" }}>{g.kpi}</span>
                  <span style={{ color: "var(--pewter)" }}>→</span>
                  <span style={{ color: tone }}>{g.target}</span>
                  {hasDelta && (
                    <span style={{ color: g.delta > 0 ? SERIES[2] : g.delta < 0 ? "var(--flare)" : "var(--pewter)" }}>
                      {g.delta > 0 ? "+" : ""}
                      {g.delta}
                    </span>
                  )}
                </div>
              )}
              {g.pct > 0 && <SegmentBar parts={[{ key: "done", label: `${g.pct}%`, value: g.pct, color: tone }, { key: "left", label: "to go", value: 100 - g.pct, color: "transparent" }]} name={`goal-${g.id}`} height={5} className="tg-goal-progress" />}
              <div style={FOOT}>
                {plays.length > 0
                  ? plays.map((s) => <Capsule key={s} color={ACCENT.strategies} mono={ids.long(s) === s} onClick={() => onTrace(s)} title={`implemented by ${ids.long(s)}`}>{ids.long(s)}</Capsule>)
                  : state === "active" && <Capsule color="var(--warn)" dashed name="no-strategy" title="No strategy implements this goal">no strategy</Capsule>}
                <DimCapsules ids={g.dims} dimensions={telos.dimensions} />
                {primaryMetric && <Capsule color={ACCENT.metrics} onClick={() => onTrace(primaryMetric.id)} title={`metric ${primaryMetric.id}`}>{primaryMetric.label}</Capsule>}
                {addresses.map((refId) => <Capsule key={refId} color={ACCENT.problems} mono={ids.long(refId) === refId} onClick={() => onTrace(refId)}>{ids.long(refId)}</Capsule>)}
              </div>
            </CardButton>
          );
        })}
      </div>
    </GlowBand>
  );
}

// ---------- METRICS ----------
interface MetricSparkProps {
  pts: readonly number[];
  color: string;
}

function MetricSpark({ pts, color }: MetricSparkProps) {
  if (!pts || pts.length < 2) return null;
  const W = 100;
  const H = 24;
  const max = Math.max(...pts);
  const min = Math.min(...pts);
  const d = pts
    .map((v, i) => `${(i / (pts.length - 1)) * W},${H - ((v - min) / Math.max(0.001, max - min)) * H}`)
    .join(" ");
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="mspark" preserveAspectRatio="none" data-spark style={{ width: "100%", height: 26 }}>
      <polyline fill="none" stroke={color} strokeWidth="1.6" points={d} />
    </svg>
  );
}

/** Draw one tick per unit up to the cap. */
function UnitTicks({ n, accent, cap = 120 }: { n: number; accent: string; cap?: number }) {
  const shown = Math.min(cap, Math.round(n));
  return (
    <span role="img" aria-label={`${n}`} data-ticks={shown} style={{ display: "flex", flexWrap: "wrap", gap: 2, minWidth: 0 }}>
      {Array.from({ length: shown }, (_, i) => <span key={i} style={{ width: 3, height: 10, borderRadius: 1, background: accent, opacity: 0.45 + 0.55 * ((i % 10) / 9) }} />)}
      {n > cap && <span style={{ fontSize: 11, color: "var(--pewter)", marginLeft: 4 }}>+{Math.round(n) - cap}</span>}
    </span>
  );
}

/** "N goals serve this": only active goals serve a mission, never a dropped or achieved one (public issue #3191). */
export const servesCount = (n: number): string => `${n} ${n === 1 ? "goal serves" : "goals serve"} this`;

export function Metrics({ telos, onTrace, openFile }: CommonSectionProps) {
  const ids = useTelosIds();
  const A = ACCENT.metrics;
  return (
    <GlowBand id="sec-metrics" name="metrics" accent={A} title="Metrics" meta={`${telos.metrics.length} live`} sub={telos.metrics.some((m) => m.feeds.length > 0) ? "First-class measurements. Each links up to a Goal, down to the Work producing it." : "System health: services and work load. Goal progress lives on the goal cards."}>
      {telos.metrics.length === 0 && (
        <p className="muted">No live metrics yet — the app monitor, services, and work registry feed this section.</p>
      )}
      <div className="tg-metric-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))", gap: 12 }}>
        {telos.metrics.map((m) => {
          const p = parseMetric(m.value, m.label);
          const tone = p.kind === "ratio" ? ratioTone(p.a / Math.max(1, p.b)) : A;
          const trendTone = m.trend > 0 ? SERIES[2] : m.trend < 0 ? "var(--flare)" : "var(--pewter)";
          return (
            <CardButton key={m.id} accent={tone} data={{ "data-metric": m.id, "data-metric-kind": p.kind }} onClick={() => (openFile ? openFile("TELOS.md") : onTrace(m.id))}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                <span className={ids.long(m.id) === m.id ? "mono" : undefined} style={{ fontSize: 12, fontWeight: 700, color: tone, whiteSpace: "nowrap" }}>{ids.long(m.id)}</span>
                <span style={{ fontSize: 13, fontWeight: 600, color: "var(--bone)", minWidth: 0, overflowWrap: "break-word" }} title={m.label}>{m.label}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 10, minWidth: 0 }}>
                {p.kind === "ratio" && <Gauge value={p.a} max={p.b} accent={tone} size={104} sub={`${p.a}/${p.b}`} name={`metric-${m.id}`} />}
                {p.kind === "count" && <TickRing n={p.n} accent={A} size={104} sub={m.unit || undefined} />}
                {p.kind === "pair" && <PairDial a={p.a} b={p.b} la={p.la || "first"} lb={p.lb || "second"} ca={A} cb={SERIES[3]} size={104} />}
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
                    <span className="mono" style={{ fontSize: 30, lineHeight: "32px", fontWeight: 300, color: "var(--halo)", whiteSpace: "nowrap" }}>
                      {m.value}<span style={{ fontSize: 14, color: "var(--ash)" }}>{unitGap(m.unit)}{m.unit}</span>
                    </span>
                    {/* A metric with no history has no trend to draw: a flat "· 0" would claim one (public issue #3192). */}
                    {(m.trend !== 0 || m.spark.length > 1) && (
                      <Capsule color={trendTone} mono name="metric-trend" title={m.trend > 0 ? "trending up" : m.trend < 0 ? "trending down" : "flat"}>
                        {`${m.trend > 0 ? "↗" : m.trend < 0 ? "↘" : "·"} ${Math.abs(m.trend)}`}
                      </Capsule>
                    )}
                  </div>
                  {p.kind === "pair" && (
                    <div style={{ marginTop: 8 }}>
                      <SegmentBar parts={[{ key: "a", label: p.la || "first", value: p.a, color: A }, { key: "b", label: p.lb || "second", value: p.b, color: SERIES[3] }]} name={`metric-${m.id}`} />
                      <div className="mono" style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 11.5, color: "var(--ash)", marginTop: 4 }}>
                        <span><span style={{ color: A }}>■</span> {p.la} {p.a}</span>
                        <span><span style={{ color: SERIES[3] }}>■</span> {p.lb} {p.b}</span>
                      </div>
                    </div>
                  )}
                  {p.kind === "count" && <div style={{ marginTop: 8 }}><UnitTicks n={p.n} accent={A} cap={60} /></div>}
                  {p.kind === "ratio" && <div className="mono" style={{ fontSize: 11.5, color: "var(--ash)", marginTop: 4 }}>{p.a} of {p.b} · {p.b - p.a} short</div>}
                </div>
              </div>
              <MetricSpark pts={m.spark} color={tone} />
              {m.feeds.length > 0 && (
                <div style={{ ...NOTE, fontSize: 12, marginTop: 8 }}>
                  feeds {m.feeds.map(ids.long).join(", ")}
                </div>
              )}
            </CardButton>
          );
        })}
      </div>
    </GlowBand>
  );
}

// ---------- CHALLENGES × STRATEGIES (2-col) ----------
type CSMode = "columns" | "graph";

interface ChallengeStrategyProps extends CommonSectionProps {
  onOpenGoal: (g: Goal) => void;
}

/** Which strategy answers which challenge, one cell per pair; a lit cell is a link TELOS.md records. */
function CoverageMatrix({ telos, hover, setHover }: { telos: Telos; hover: string | null; setHover: (id: string | null) => void }) {
  const { challenges, strategies } = telos;
  const ids = useTelosIds();
  // On the shipped sample the box lies flat: its heading, the grid and each linked pair in words side by side, so it is no
  // taller than the gap the challenge cards leave and no wide empty band sits beside a small grid (Pulse ISA F67, 1440).
  const flat = !!useTelosSample();
  if (challenges.length === 0 || strategies.length === 0) return null;
  const links = strategies.reduce((a, s) => a + s.overcomes.filter((c) => challenges.some((x) => x.id === c)).length, 0);
  if (links === 0) {
    return <p data-coverage="empty" style={{ margin: "12px 0 0", fontSize: 13, color: "var(--ash)" }}>{`Coverage: 0 of ${challenges.length * strategies.length} challenge–strategy pairs are linked yet.`}</p>;
  }
  return (
    <div data-coverage data-coverage-flat={flat ? "" : undefined} style={{ marginTop: 14, borderRadius: 10, padding: "12px 14px", background: tint(ACCENT.strategies, 6), boxShadow: `inset 0 0 0 1px ${tint(ACCENT.strategies, 20)}`, ...(flat ? { display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: "10px 22px" } : {}) }}>
      <div style={flat ? { display: "flex", flexDirection: "column", gap: 4, flex: "0 1 150px", minWidth: 0 } : { display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700, color: "var(--bone)" }}>Coverage</span>
        <span className="mono" style={{ fontSize: 12, color: links ? ACCENT.strategies : "var(--warn)", whiteSpace: "nowrap" }}>{links} of {challenges.length * strategies.length} pairs linked</span>
        {flat && <span style={{ fontSize: 12, color: "var(--ash)" }}>strategies down, challenges across</span>}
      </div>
      <div style={{ overflowX: "auto", flexShrink: 0 }}>
        <table style={{ borderCollapse: "separate", borderSpacing: 3 }}>
          <thead>
            <tr>
              <th />
              {challenges.map((c) => <th key={c.id} className="mono" title={flat ? `${ids.long(c.id)}: ${c.title}` : c.title} style={{ fontSize: 10.5, fontWeight: 600, color: hover === c.id ? "var(--halo)" : ACCENT.challenges, padding: 0 }}>{ids.short(c.id)}</th>)}
            </tr>
          </thead>
          <tbody>
            {strategies.map((s) => (
              <tr key={s.id}>
                <th className="mono" title={flat ? `${ids.long(s.id)}: ${s.title}` : s.title} style={{ fontSize: 10.5, fontWeight: 600, color: hover === s.id ? "var(--halo)" : ACCENT.strategies, paddingRight: 4, textAlign: "right" }}>{ids.short(s.id)}</th>
                {challenges.map((c) => {
                  const on = s.overcomes.includes(c.id);
                  const hot = hover === s.id || hover === c.id;
                  return (
                    <td
                      key={c.id}
                      title={`${ids.long(s.id)} ${on ? "overcomes" : "does not name"} ${ids.long(c.id)}`}
                      onMouseEnter={() => setHover(on ? s.id : c.id)}
                      onMouseLeave={() => setHover(null)}
                      style={{ width: 16, height: 14, borderRadius: 3, padding: 0, background: on ? ACCENT.strategies : hot ? tint(ACCENT.challenges, 28) : "var(--lead)", opacity: on ? 1 : 0.7 }}
                    />
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {flat && (
        <ul data-coverage-pairs style={{ flex: "1 1 220px", minWidth: 0, margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 4 }}>
          {strategies.flatMap((s) => s.overcomes.filter((cid) => challenges.some((c) => c.id === cid)).map((cid) => (
            <li key={s.id + cid} style={{ fontSize: 12.5, lineHeight: "17px", color: "var(--ash)", minWidth: 0, overflowWrap: "break-word" }}
              onMouseEnter={() => setHover(s.id)} onMouseLeave={() => setHover(null)}>
              <span style={{ color: ACCENT.strategies, fontWeight: 600 }}>{ids.long(s.id)}</span> answers <span style={{ color: ACCENT.challenges, fontWeight: 600 }}>{ids.long(cid).toLowerCase()}</span>
            </li>
          )))}
        </ul>
      )}
    </div>
  );
}

/** What the challenges and strategies link to, said once in plain words instead of a "none" on every card. */
export function linksLine(telos: Telos): string {
  const { challenges, strategies } = telos;
  const blocking = challenges.filter((c) => c.blocks.length > 0).length;
  const answered = challenges.filter((c) => strategies.some((s) => s.overcomes.includes(c.id))).length;
  const over = strategies.filter((s) => s.overcomes.length > 0).length;
  const impl = strategies.filter((s) => s.implements.length > 0).length;
  const c = `${blocking} of ${challenges.length} challenges name a goal they block and ${answered} have a strategy against them`;
  const s = `${over} of ${strategies.length} strategies name a challenge they overcome and ${impl} a goal they implement`;
  return `Links: ${c}; ${s}. Unlinked cards show no link pills.`;
}

export function ChallengeStrategy({ telos, onTrace, openFile }: ChallengeStrategyProps) {
  const ids = useTelosIds();
  const [mode, setMode] = useState<CSMode>("columns");
  if (telos.challenges.length === 0 && telos.strategies.length === 0) return null;
  const [hover, setHover] = useState<string | null>(null);
  const rel: Set<string> = hover
    ? (() => {
        const out = new Set<string>([hover]);
        const c = telos.challenges.find((x) => x.id === hover);
        const s = telos.strategies.find((x) => x.id === hover);
        if (c) telos.strategies.forEach((ss) => ss.overcomes.includes(c.id) && out.add(ss.id));
        if (s) s.overcomes.forEach((id) => out.add(id));
        return out;
      })()
    : new Set<string>();
  const AC = ACCENT.challenges;
  const AS = ACCENT.strategies;
  const answeredBy = (cid: string) => telos.strategies.filter((s) => s.overcomes.includes(cid)).map((s) => s.id);
  const answered = telos.challenges.filter((c) => answeredBy(c.id).length > 0).length;
  const linkedS = telos.strategies.filter((s) => s.implements.length > 0).length;
  const doing = telos.strategies.filter((s) => s.active).length;
  const blocking = telos.challenges.filter((c) => c.blocks.length > 0).length;

  return (
    <GlowBand
      id="sec-challenges"
      name="challenges"
            accent={AC}
      title="Challenges & Strategies"
      meta={`${telos.challenges.length} challenges · ${telos.strategies.length} strategies`}
      sub="Personal blockers on the left; the plays answering them on the right. Hover to trace."
      actions={
        <div className="seg">
          <button className={mode === "columns" ? "on" : ""} onClick={() => setMode("columns")} type="button">Columns</button>
          <button className={mode === "graph" ? "on" : ""} onClick={() => setMode("graph")} type="button">Graph</button>
        </div>
      }
      stats={
        <>
          <StatCell name="answered" label="challenges answered" value={`${answered}/${telos.challenges.length}`} accent={AC} mark={<Ring value={answered} max={telos.challenges.length} accent={answered < telos.challenges.length ? "var(--warn)" : AC} size={40} />} note={answered < telos.challenges.length ? <PartLine joiner=" " style={{ marginTop: 0, columnGap: "1ch" }} items={[`${telos.challenges.length - answered} with no strategy`, "against them"]} /> : "every challenge has a play"} />
          <StatCell name="blocking" label="blocking a goal" value={`${blocking}/${telos.challenges.length}`} accent={AC} mark={<Ring value={blocking} max={telos.challenges.length} accent={AC} size={40} />} note={<PartLine joiner=" " style={{ marginTop: 0, columnGap: "1ch" }} items={[`${blocking} of ${telos.challenges.length} challenges`, "name a goal they block"]} />} />
          <StatCell name="implements" label="strategies on a goal" value={`${linkedS}/${telos.strategies.length}`} accent={AS} mark={<Ring value={linkedS} max={telos.strategies.length} accent={AS} size={40} />} note={`${doing} marked doing now`} />
        </>
      }
    >
      <p data-links-line style={{ margin: "0 0 14px", fontSize: 13.5, color: "var(--ash)" }}>{linksLine(telos)}</p>
      {mode === "columns" ? (
        <div className="tg-cs-cols" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(420px, 100%), 1fr))", gap: 18, alignItems: "start" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 10 }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: AC }}>Challenges</span>
              <span style={{ fontSize: 12.5, color: "var(--ash)" }}>what&rsquo;s in the way</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {telos.challenges.map((c, i) => {
                const faded = hover !== null && !rel.has(c.id);
                const by = answeredBy(c.id);
                return (
                  <CardButton
                    key={c.id}
                    accent={AC}
                    lit={rel.has(c.id) || (hover === null && i === 0)}
                    faded={faded}
                    data={{ "data-challenge": c.id }}
                    pad="8px 12px 8px 14px"
                    onMouseEnter={() => setHover(c.id)}
                    onMouseLeave={() => setHover(null)}
                    onClick={() => (openFile ? openFile("TELOS.md") : onTrace(c.id))}
                  >
                    <div style={{ display: "flex", gap: 10, alignItems: "flex-start", minWidth: 0 }}>
                      <IdDisc id={c.id} accent={AC} lit={hover === null && i === 0} size={28} />
                      <div style={TITLE}>{c.title}</div>
                    </div>
                    {c.note && <div style={{ ...NOTE, marginTop: 6 }}>{c.note}</div>}
                    {(c.blocks.length > 0 || by.length > 0) && (
                      <div style={FOOT}>
                        {c.blocks.length > 0 && <RefCapsules label="blocks" ids={c.blocks} accent={ACCENT.mission} onTrace={onTrace} />}
                        {by.map((s) => <Capsule key={s} color={AS} mono={ids.long(s) === s} onClick={() => onTrace(s)} title={`answered by ${ids.long(s)}`}>{ids.long(s)}</Capsule>)}
                      </div>
                    )}
                  </CardButton>
                );
              })}
            </div>
          </div>
          <div id="sec-strategies" style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 10, marginBottom: 10 }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: AS }}>Strategies</span>
              <span style={{ fontSize: 12.5, color: "var(--ash)" }}>how we&rsquo;re answering</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {telos.strategies.map((s, i) => {
                const faded = hover !== null && !rel.has(s.id);
                const [head, rule] = splitRule(s.title);
                const tone = s.active ? "var(--hand)" : AS;
                return (
                  <CardButton
                    key={s.id}
                    accent={tone}
                    lit={rel.has(s.id) || !!s.active || (hover === null && i === 0)}
                    faded={faded}
                    data={{ "data-strategy": s.id }}
                    pad="8px 12px 8px 14px"
                    onMouseEnter={() => setHover(s.id)}
                    onMouseLeave={() => setHover(null)}
                    onClick={() => (openFile ? openFile("TELOS.md") : onTrace(s.id))}
                  >
                    <div style={{ display: "flex", gap: 10, alignItems: "flex-start", minWidth: 0 }}>
                      <IdDisc id={s.id} accent={tone} lit={!!s.active || (hover === null && i === 0)} size={28} />
                      <div style={{ ...TITLE, flex: 1 }}>{head}</div>
                      {s.active && <Capsule color="var(--hand)" dot name="doing">doing this</Capsule>}
                    </div>
                    {(s.summary || rule) && <div style={{ ...NOTE, marginTop: 6 }}>{s.summary || rule}</div>}
                    {(s.overcomes.length > 0 || s.implements.length > 0) && (
                      <div style={FOOT}>
                        {s.overcomes.length > 0 && <RefCapsules label="overcomes" ids={s.overcomes} accent={AC} onTrace={onTrace} />}
                        {s.implements.length > 0 && <RefCapsules label="implements" ids={s.implements} accent={ACCENT.mission} onTrace={onTrace} />}
                      </div>
                    )}
                  </CardButton>
                );
              })}
            </div>
            <CoverageMatrix telos={telos} hover={hover} setHover={setHover} />
          </div>
        </div>
      ) : (
        <div className="cs-graph">
          <svg viewBox="0 0 1000 520" className="force-svg" preserveAspectRatio="xMidYMid meet">
            {telos.challenges.map((c, i) => {
              const y = 60 + i * (420 / Math.max(1, telos.challenges.length - 1));
              const active = hover === null || rel.has(c.id);
              return (
                <g
                  key={c.id}
                  opacity={active ? 1 : 0.25}
                  onMouseEnter={() => setHover(c.id)}
                  onMouseLeave={() => setHover(null)}
                  style={{ cursor: "pointer" }}
                >
                  <title>{`${c.id} ${c.title}`}</title>
                  <rect x="40" y={y - 16} width="300" height="32" rx="2" fill="var(--surface-1)" stroke="var(--money)" strokeOpacity="0.5" />
                  <text x="55" y={y + 4} fill="var(--bone)" fontSize="13" fontFamily="var(--jura)" fontWeight={600}>{c.title}</text>
                </g>
              );
            })}
            {telos.strategies.map((s, i) => {
              const y = 40 + i * (450 / Math.max(1, telos.strategies.length - 1));
              const active = hover === null || rel.has(s.id);
              return (
                <g
                  key={s.id}
                  opacity={active ? 1 : 0.25}
                  onMouseEnter={() => setHover(s.id)}
                  onMouseLeave={() => setHover(null)}
                  style={{ cursor: "pointer" }}
                >
                  <title>{`${s.id} ${s.title}`}</title>
                  <rect x="660" y={y - 16} width="300" height="32" rx="2" fill="var(--surface-1)" stroke="var(--halo)" strokeOpacity="0.45" />
                  <text x="675" y={y + 4} fill="var(--bone)" fontSize="13" fontFamily="var(--jura)" fontWeight={600}>{s.title.split("—")[0].trim()}</text>
                </g>
              );
            })}
            {telos.strategies.flatMap((s, i) => {
              const sy = 40 + i * (450 / Math.max(1, telos.strategies.length - 1));
              return s.overcomes.map((cid) => {
                const ci = telos.challenges.findIndex((c) => c.id === cid);
                const cy = 60 + ci * (420 / Math.max(1, telos.challenges.length - 1));
                const active = hover === null || (rel.has(s.id) && rel.has(cid));
                return (
                  <path
                    key={s.id + cid}
                    d={`M 340 ${cy} C 500 ${cy}, 500 ${sy}, 660 ${sy}`}
                    fill="none"
                    stroke="var(--halo)"
                    strokeOpacity={active ? 0.5 : 0.1}
                    strokeWidth={active ? 1.4 : 0.7}
                  />
                );
              });
            })}
          </svg>
        </div>
      )}
    </GlowBand>
  );
}

// ---------- TEAM ----------
/** An internal config name (CROSS_VENDOR.codexResearcher) and the parenthetical that carries it are wiring, not a
 *  description, so they are dropped. */
const CONFIG_NAME = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+(?:\.[A-Za-z_]\w*)+\b/;
export function plainNote(text: string): string {
  return text
    .replace(/\s*\([^()]*\)/g, (m) => (CONFIG_NAME.test(m) ? "" : m))
    .replace(new RegExp(CONFIG_NAME.source, "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/** A team note as prose: backticked spans become inline code and internal config names are left out. */
function PlainNote({ text }: { text: string }) {
  const parts = plainNote(text).split(/`([^`]+)`/);
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1
          ? <code key={i} style={{ fontFamily: "var(--mono)", fontSize: "0.92em", padding: "0 4px", borderRadius: 4, color: "var(--bone)", background: "var(--surface-1)", boxShadow: "inset 0 0 0 1px var(--line-1)" }}>{p}</code>
          : <span key={i}>{p}</span>,
      )}
    </>
  );
}

/** How many team members show before "Show all". */
export const TEAM_TOP = 4;

export function Team({ telos, onTrace, openFile }: CommonSectionProps) {
  const A = ACCENT.team;
  const sampled = !!useTelosSample();
  const [allTeam, setAllTeam] = useState(false);
  const shownTeam = allTeam ? telos.team : telos.team.slice(0, TEAM_TOP);
  const humans = telos.team.filter((t) => t.kind === "human").length;
  const roles = Array.from(new Set(telos.team.map((t) => t.role)));
  const roleParts: Part[] = roles.map((r, i) => ({ key: r, label: r, value: telos.team.filter((t) => t.role === r).length, color: seriesColor(i + 1) }));
  const ownedTotal = telos.projects.length;
  const owners = telos.team.filter((t) => t.owns.length > 0);
  return (
    <GlowBand
      id="sec-team"
      name="team"
            accent={A}
      title="Team"
      meta={`${telos.team.length} on the team`}
      sub="Humans and agents doing the Work."
      stats={telos.team.length > 0 && (
        <>
          <StatCell name="kinds" label="humans · agents" value={`${humans} · ${telos.team.length - humans}`} accent={A} note={<SegmentBar parts={[{ key: "human", label: "human", value: humans, color: "var(--hand)" }, { key: "agent", label: "agent", value: telos.team.length - humans, color: A }]} name="team-kinds" />} />
          <StatCell name="roles" label="by role" value={roles.length} accent={A} note={<><SegmentBar parts={roleParts} name="team-roles" /><PartLine items={roleParts.map((p) => `${p.value} ${p.label}`)} /></>} />
          <StatCell name="owners" label="own a project" value={`${owners.length}/${telos.team.length}`} accent={A} mark={<Ring value={owners.length} max={telos.team.length} accent={A} size={40} />} note={owners.map((o) => `${o.name} ${o.owns.length}`).join(" · ") || "no owners recorded"} />
        </>
      )}
    >
      {telos.team.length === 0 && (
        <p className="muted">No team yet. It lists you, your assistant and its agents once they are set up.</p>
      )}
      {/* The sample's three members share one row at 1440 instead of leaving a half-empty second row (Pulse ISA F67). */}
      <div className="tg-team-grid" style={{ ...grid(sampled ? 360 : 520), gap: 8, alignItems: "start" }}>
        {shownTeam.map((t, i) => {
          const tone = t.kind === "human" ? "var(--hand)" : seriesColor(i);
          const owned = t.owns.map((pid) => telos.projects.find((x) => x.id === pid)).filter((p): p is Telos["projects"][number] => !!p);
          return (
            <CardButton key={t.id} accent={tone} lit={t.kind === "human" || t.owns.length > 0} data={{ "data-team": t.id, "data-kind": t.kind }} onClick={() => (openFile ? openFile("TELOS.md") : onTrace(t.id))}>
              <div style={{ display: "flex", gap: "8px 16px", alignItems: "flex-start", minWidth: 0, flexWrap: "wrap" }}>
              <div style={{ display: "flex", gap: 10, alignItems: "center", minWidth: 0, flex: "0 1 210px" }}>
                <span aria-hidden style={{ width: 32, height: 32, borderRadius: 999, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: 15, color: "var(--abyss)", background: tone, boxShadow: `0 0 0 3px ${tint(tone, 22)}, 0 0 16px ${tint(tone, 30)}` }}>{t.avatar}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    {/* A sample member is read by name; the machine id ("T0") is the reader's own TELOS's to show (Pulse ISA F67). */}
                    {!sampled && <span className="mono" style={{ fontSize: 11.5, color: "var(--pewter)" }}>{t.id}</span>}
                    <span style={{ fontSize: 15, fontWeight: 700, color: "var(--halo)", overflowWrap: "break-word" }}>{t.name}</span>
                    <Capsule color={tone} name="team-kind">{t.kind}</Capsule>
                  </div>
                  <div style={{ fontSize: 12.5, color: tone, fontWeight: 600 }}>{t.role}</div>
                </div>
              </div>
              <div style={{ flex: "1 1 240px", minWidth: 0 }}>
              <p style={{ ...NOTE, fontSize: 12.5 }}><PlainNote text={t.note} /></p>
              {owned.length > 0 ? (
                <div style={{ marginTop: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                    <span style={{ fontSize: 12, color: "var(--pewter)" }}>owns</span>
                    <SegmentBar parts={[{ key: "owns", label: `owns ${owned.length}`, value: owned.length, color: tone }, { key: "rest", label: "others", value: Math.max(0, ownedTotal - owned.length), color: "transparent" }]} name={`owns-${t.id}`} height={5} className="tg-owns-bar" />
                    <span className="mono" style={{ fontSize: 12, color: tone, whiteSpace: "nowrap" }}>{`${owned.length}/${ownedTotal}`}</span>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                    <Capped items={owned} cap={0} more="projects" render={(p) => <Capsule key={p.id} color={STATUS_TONE[p.status]} dot onClick={() => onTrace(p.id)} title={`${p.title} · ${STATUS_WORD[p.status]}`}>{p.title}</Capsule>} />
                  </div>
                </div>
              ) : (
                <div className="mono" data-owns="0" style={{ marginTop: 4, fontSize: 11.5, color: "var(--pewter)" }}>{`owns 0/${ownedTotal}`}</div>
              )}
              </div>
              </div>
            </CardButton>
          );
        })}
      </div>
      {telos.team.length > TEAM_TOP && (
        <button type="button" data-team-toggle aria-expanded={allTeam} onClick={() => setAllTeam((v) => !v)}
          style={{ display: "block", marginTop: 10, fontSize: 13, fontWeight: 600, color: "var(--ash)", borderBottom: "1px solid var(--line-2)", cursor: "pointer", textAlign: "left" }}>
          {allTeam ? `Show the first ${TEAM_TOP}` : `Show all ${telos.team.length} on the team (${telos.team.length - TEAM_TOP} more)`}
        </button>
      )}
    </GlowBand>
  );
}

// ---------- BUDGET ----------
export function Budget({ telos, onTrace, showIds, openFile }: CommonSectionProps) {
  const fold = useBandFold();
  const sampled = !!useTelosSample();
  // No backing parser yet (public issue #1532, @waveman2020-sudo): until the API
  // populates budget, render nothing — SectionNav's DOM filter then drops the tab
  // too, so users never see a permanently-empty section.
  if (telos.budget.length === 0) return null;
  const groups = {
    money:     telos.budget.filter((b) => b.kind === "money"),
    time:      telos.budget.filter((b) => b.kind === "time"),
    attention: telos.budget.filter((b) => b.kind === "attention"),
  };
  // Folded on a phone, the band shows the top of what it holds above its "Show" control (Pulse ISA F67, 390).
  const body = (
    <div className="budget-cols">
      {Object.entries(groups).map(([kind, rows]) => (
        <div key={kind} className="budget-col">
          <div className="budget-kind">{kind}</div>
          {rows.map((b) => (
            <RBtn
              key={b.id}
              className={"telos-card budget-row" + (b.warn ? " warn" : "")}
              onClick={() => openFile ? openFile("TELOS.md") : onTrace(b.id)}
              style={{}}
            >
              <div className="budget-head-row">
                {!sampled && <span className="mono card-id telos-id-label">{b.id}</span>}
                <span className="budget-label">{b.label}</span>
                <span className="budget-val mono" style={{ marginLeft: "auto" }}>
                  {b.value}<span className="budget-of muted">/{b.of}</span>
                </span>
              </div>
              <div className="progress-bar">
                <div
                  className="progress-fill"
                  style={{
                    width: Math.min(100, b.pct) + "%",
                    background: b.warn ? "var(--warn)" : undefined,
                  }}
                />
              </div>
              <div className="budget-note muted">
                <span>{b.note}</span>
                {b.funds.length > 0 && (
                  <span className="budget-funds">funds {b.funds.length} item{b.funds.length === 1 ? "" : "s"}</span>
                )}
              </div>
            </RBtn>
          ))}
        </div>
      ))}
    </div>
  );
  return (
    <section className="budget" id="sec-budget">
      <header className="band-head">
        <div>
          <h2 className="band-title">Budget<BandSampleMark /></h2>
          <p className="band-sub">What&rsquo;s being spent, and on what. Money, time, attention.</p>
        </div>
      </header>
      {fold.folded ? <FoldPreview label="Budget" onOpen={fold.open}>{body}</FoldPreview> : body}
    </section>
  );
}

// ---------- RECOMMENDATIONS ----------
export function Recommendations({ telos, onTrace, openFile }: CommonSectionProps) {
  const fold = useBandFold();
  const ids = useTelosIds();
  // No backing parser yet (public issue #1532) — hide until the API populates it.
  if (telos.recommendations.length === 0) return null;
  // Folded on a phone, the band shows the top of what it holds above its "Show" control (Pulse ISA F67, 390).
  const body = (
    <div className="recs-list">
      {telos.recommendations.map((r, i) => (
        <div
          key={r.id}
          role={openFile ? "button" : undefined}
          tabIndex={openFile ? 0 : undefined}
          className={"telos-card rec rec-" + r.impact}
          style={{ ...CARD_BG, cursor: openFile ? "pointer" : "default" }}
          onClick={openFile ? () => openFile("TELOS.md") : undefined}
          onKeyDown={openFile ? (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              openFile("TELOS.md");
            }
          } : undefined}
        >
          <div className="rec-n mono muted">{String(i + 1).padStart(2, "0")}</div>
          <div className="rec-body">
            <div className="rec-action">{r.action}</div>
            <div className="rec-because muted"><span className="rec-label">because</span> {r.because}</div>
            <div className="rec-trace">
              <span className="rec-label muted">traces</span>
              {r.upstream.map((id) => (
                <span
                  key={id}
                  role="button"
                  tabIndex={0}
                  className={"pill rec-chip" + (ids.long(id) === id ? " mono" : "")}
                  onClick={() => onTrace(id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onTrace(id);
                    }
                  }}
                >
                  {ids.long(id)}
                </span>
              ))}
            </div>
          </div>
          <div className="rec-meta muted">
            <div><span className="rec-label">effort</span> {r.effort}</div>
            <div><span className="rec-label">impact</span> <span className={"rec-impact " + r.impact}>{r.impact}</span></div>
          </div>
        </div>
      ))}
    </div>
  );
  return (
    <section className="recs">
      <header className="band-head">
        <div>
          <h2 className="band-title">Recommendations<BandSampleMark /></h2>
          <p className="band-sub">The next two or three moves, with the trace that makes the case.</p>
        </div>
      </header>
      {fold.folded ? <FoldPreview label="Recommendations" onOpen={fold.open}>{body}</FoldPreview> : body}
    </section>
  );
}

// ---------- PREFERENCES ----------
interface PreferencesProps {
  telos: Telos;
  openFile?: (name: string) => void;
}

interface PrefListArgs {
  label: string;
  items: readonly string[];
  tone?: string;
  file?: string;
}

export function Preferences({ telos, openFile }: PreferencesProps) {
  const [open, setOpen] = useState<boolean>(false);
  const p = telos.preferences;
  const list = ({ label, items, tone, file }: PrefListArgs) => {
    const clickable = openFile && file;
    return (
      <div
        className="pref-col"
        key={label}
        role={clickable ? "button" : undefined}
        tabIndex={clickable ? 0 : undefined}
        onClick={clickable ? (e) => { e.stopPropagation(); openFile(file); } : undefined}
        onKeyDown={clickable ? (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            e.stopPropagation();
            openFile(file);
          }
        } : undefined}
        style={clickable ? { cursor: "pointer" } : undefined}
      >
        <div className="pref-label muted">{label}</div>
        <div className="pref-items">
          {items.map((x, i) => (
            <span key={i} className={"pref-item " + (tone || "")}>{x}</span>
          ))}
        </div>
      </div>
    );
  };
  return (
    <section className={"glass telos-card prefs" + (open ? " open" : "")} style={{ ...CARD_BG, padding: "0 6px", cursor: "default", borderRadius: 12, borderTop: "1px solid var(--line-1)" }}>
      <div
        role="button"
        tabIndex={0}
        className="prefs-toggle"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setOpen((o) => !o);
          }
        }}
      >
        <span className="prefs-head">
          <span className="prefs-title">Preference context<BandSampleMark /></span>
          <span className="prefs-sub muted">The signals that aren&rsquo;t primitives but color every decision.</span>
        </span>
        <Icons.Chev
          size={14}
          style={{ transform: open ? "rotate(180deg)" : "none", transition: "transform 200ms", color: "var(--pewter)", flexShrink: 0 }}
        />
      </div>
      {open && (
        <div className="prefs-body">
          {list({ label: "Books", items: p.books, file: "BOOKS.md" })}
          {list({ label: "Films", items: p.films, file: "MOVIES.md" })}
          {list({ label: "Anime", items: p.anime, file: "MOVIES.md" })}
          {list({ label: "Characters", items: p.characters, file: "AUTHORS.md" })}
          {list({ label: "Aphorisms", items: p.aphorisms, tone: "aph", file: "WISDOM.md" })}
          {list({ label: "Hobbies", items: p.hobbies, file: "IDEAS.md" })}
          {list({ label: "Literature", items: p.literature, file: "AUTHORS.md" })}
        </div>
      )}
    </section>
  );
}

/** The space between a metric's number and its unit: "9 users", "2 a week", but "7.2h", "11h/wk" and "40%" stay tight. */
export function unitGap(unit: string): string {
  return /^[a-z]{2,}|^[a-z] /i.test(unit) ? " " : "";
}
