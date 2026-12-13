"use client";

import type { ReactNode } from "react";
import { DimensionLedger, Gauge, LifeInstrument, Legend, SegmentArc, dimTone } from "./charts";
import type { Telos } from "./data";
import type { TweakVals } from "./tweaks";
import { summarizeTelos } from "./summary";
import { StillnessKit } from "./stillness-kit";
import { Glance } from "./overview";
import { ACCENT, Capsule, Edge, SegmentBar, STATUS_TONE, cardStyle, tint } from "./glow";
import { SERIES } from "@/lib/halo-series";
import { BandSampleMark, useTelosSample } from "./sample-context";

// Hero — narrative + 6 Current-Ideal gap rings.

interface TraceTextProps {
  id: string | null | undefined;
  children: ReactNode;
  cls?: string;
  showIds: boolean;
  onTrace: (id: string | null) => void;
}

interface NarrativeProps {
  telos: Telos;
  tone?: TweakVals["narrativeTone"];
  showIds: boolean;
  onTrace: (id: string | null) => void;
}

interface HeroProps {
  telos: Telos;
  tone: TweakVals["narrativeTone"];
  showIds: boolean;
  onTrace: (id: string | null) => void;
  openFile?: (name: string) => void;
  isPersonalized?: boolean;
}

type TelosDimension = Telos["dimensions"][number];
/** A dimension whose velocity is known; one with no history yet takes no part in the mood line. */
type MoodDimension = TelosDimension & { velo: number };

interface MoodDimensions {
  positive: MoodDimension;
  flat: MoodDimension;
  negative: MoodDimension;
}

function TraceText({ id, children, cls, showIds, onTrace }: TraceTextProps) {
  return (
    <span className={'n-trace '+(cls||'')} role="button" tabIndex={0} onClick={()=>onTrace(id ?? null)}>
      {children}{showIds && id && <span className="n-id mono">{id}</span>}
    </span>
  );
}

function pickMoodDimensions(all: readonly TelosDimension[]): MoodDimensions | null {
  const dimensions = all.filter((d): d is MoodDimension => d.velo !== null);
  if (dimensions.length < 3) {
    // Fewer than three dimensions cannot support a climbing/steady/drifting trio.
    return null;
  }
  let positive: MoodDimension | null = null;
  let flat: MoodDimension | null = null;
  let negative: MoodDimension | null = null;
  for (const dimension of dimensions) {
    if (dimension.velo > 0 && (!positive || dimension.velo > positive.velo)) {
      positive = dimension;
    }
    if (!flat || Math.abs(dimension.velo) < Math.abs(flat.velo)) {
      flat = dimension;
    }
    if (dimension.velo < 0 && (!negative || dimension.velo < negative.velo)) {
      negative = dimension;
    }
  }
  if (!positive || !negative || !flat) {
    // If all velocities share one sign, omit the mood line instead of inventing contrast.
    return null;
  }
  return { positive, flat, negative };
}

function buildMoodLine(dimensions: readonly TelosDimension[]): string | null {
  const moodDimensions = pickMoodDimensions(dimensions);
  return moodDimensions
    ? `${moodDimensions.positive.label.toLowerCase()} climbing. ${moodDimensions.flat.label.toLowerCase()} steady. ${moodDimensions.negative.label.toLowerCase()} drifting.`
    : null;
}

function Narrative({ telos, tone='operator', showIds, onTrace }: NarrativeProps) {
  const n = telos.narrativeSeed;
  // Personalized installs return narrativeSeed: null until a current-work
  // pointer is wired to live work-system state. The EMPTY skeleton substitutes
  // a blank narrativeSeed (push_name === ''); skip the paragraph in either
  // case rather than render a fixture-flavored sentence.
  if (!n || !n.push_name) return null;
  const work = telos.projects.flatMap(p=>p.work).find(w=>w.id===n.current_work);
  const strat = telos.strategies.find(s=>s.id===n.via_strategy);
  const chal  = telos.challenges.find(c=>c.id===n.addresses);
  const goal  = telos.goals.find(g=>g.id===n.moves_goal);
  const miss  = telos.missions.find(m=>m.id===n.serves_mission);
  const prob  = telos.problems.find(p=>(miss?.addresses||[]).includes(p.id));

  if (!work || !strat || !chal || !goal || !miss) return null;

  const strategyTitle = strat.title.toLowerCase();
  const challengeTitle = chal.title.toLowerCase();
  const goalTitle = goal.title.toLowerCase();
  const missionTitle = miss.title.toLowerCase();
  const problemTitle = prob?.title.toLowerCase();
  const moodLine = buildMoodLine(telos.dimensions);

  const Trace = ({ id, children, cls }: Omit<TraceTextProps, "showIds" | "onTrace">) => (
    <TraceText id={id} cls={cls} showIds={showIds} onTrace={onTrace}>{children}</TraceText>
  );

  if (tone === 'terse') {
    return (
      <p className="narrative">
        <Trace id={null} cls="n-accent">{n.days_into}</Trace> {n.push_name}.{' '}
        <Trace id={work.id} cls="n-accent">{work.title.toLowerCase()}</Trace> —{' '}
        <Trace id={strat.id} cls="n-soft">{strategyTitle}</Trace>,{' '}
        <Trace id={chal.id} cls="n-warm">{challengeTitle}</Trace>.
      </p>
    );
  }

  return (
    <p className="narrative">
      You&rsquo;re <span className="n-accent">{n.days_into} days</span> into the <span className="n-accent">{n.push_name}</span>.
      {' '}Right now you&rsquo;re on <Trace id={work.id} cls="n-accent">{work.title.toLowerCase()}</Trace> —
      a <Trace id={strat.id} cls="n-soft">{strategyTitle}</Trace> move,
      pressing on <Trace id={chal.id} cls="n-warm">{challengeTitle}</Trace>.
      {' '}It pushes <Trace id={goal.id} cls="n-soft">{goalTitle}</Trace> forward,
      serves <Trace id={miss.id} cls="n-warm">{missionTitle}</Trace>
      {problemTitle && (
        <>
          , and pulls at <Trace id={prob?.id} cls="n-warm">{problemTitle}</Trace>
        </>
      )}.
      {moodLine && <> {' '}<span className="n-quiet">{moodLine}</span></>}
    </p>
  );
}


/** The work queue as the work feed counts it: one bar of its states and the feed's own summary under it. */
function WorkFlowCard({ telos }: { telos: Telos }) {
  const sample = useTelosSample();
  const wn = telos.workNarrative as (Telos["workNarrative"] & { blocked?: number; inReview?: number }) | null;
  if (!wn) return null;
  const all = [
    { key: "progress", label: "in progress", value: wn.inProgress, color: SERIES[2] },
    { key: "review", label: "in review", value: wn.inReview ?? 0, color: SERIES[4] },
    { key: "blocked", label: "blocked", value: wn.blocked ?? 0, color: "var(--flare)" },
    { key: "ready", label: "queued", value: wn.ready, color: SERIES[1] },
    { key: "inbox", label: "inbox", value: wn.inbox, color: SERIES[3] },
  ];
  // The shipped sample lists only the states it holds, so a calm example shows no "0 blocked" (Pulse ISA F67).
  const parts = sample ? all.filter((p) => p.value > 0) : all;
  const A = ACCENT.projects;
  return (
    <section data-work-flow data-accent={A} style={{ borderTop: "1px solid var(--line-1)", paddingTop: 12 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, marginBottom: 10 }}>
        <span style={{ fontSize: 14, fontWeight: 700, color: "var(--halo)" }}>Work in motion</span>
        <span className="mono" style={{ fontSize: 12, color: SERIES[2], whiteSpace: "nowrap" }}>{`${wn.done} done`}</span>
      </div>
      <SegmentBar parts={parts} name="work-flow" height={10} />
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(84px, 1fr))", gap: "8px 10px", marginTop: 10 }}>
        {parts.map((p) => (
          <div key={p.key} data-flow={p.key} style={{ minWidth: 0 }}>
            <div className="mono" style={{ fontSize: 18, lineHeight: "20px", color: p.value > 0 ? "var(--halo)" : "var(--pewter)" }}>{p.value}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--ash)", whiteSpace: "nowrap" }}>
              <span aria-hidden style={{ width: 7, height: 7, borderRadius: 2, background: p.color, flexShrink: 0 }} />
              <span>{p.label}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** The lead card beside the synthesis: the one next move, the projects as a status bar, and the day's snapshot as rings. */
function NowCard({ telos }: { telos: Telos }) {
  const { projects, snapshot } = telos;
  const green = projects.filter((p) => p.status === "green").length;
  const amber = projects.filter((p) => p.status === "amber").length;
  const red = projects.filter((p) => p.status === "red").length;
  const wip = projects.reduce((a, p) => a + p.work.length, 0);
  const A = ACCENT.overview;
  if (!telos.recommendedNextAction && projects.length === 0 && snapshot.length === 0 && !telos.workNarrative) return null;
  return (
    <aside data-now-card data-accent={A} style={{ ...cardStyle(A, { lit: true }), cursor: "default", flex: "1 1 300px", padding: "16px 18px 16px 20px", display: "flex", flexDirection: "column", gap: 14 }}>
      <Edge accent={A} />
      {telos.recommendedNextAction && (
        <div className="hero-next">
          <Capsule color={A} dot name="next">Next</Capsule>
          <BandSampleMark />
          <p style={{ margin: "8px 0 0", fontSize: 16, lineHeight: 1.45, fontWeight: 600, color: "var(--halo)" }}>{telos.recommendedNextAction}</p>
        </div>
      )}
      {projects.length > 0 && (
        <div>
          <SegmentBar
            name="hero-projects"
            parts={[
              { key: "green", label: "moving well", value: green, color: STATUS_TONE.green },
              { key: "amber", label: "need attention", value: amber, color: STATUS_TONE.amber },
              { key: "red", label: "stuck", value: red, color: STATUS_TONE.red },
            ]}
          />
          <p className="hero-sub" style={{ margin: "8px 0 0", fontSize: 14 }}>
            {`${green} moving well. ${amber} need${amber === 1 ? "s" : ""} attention.${red > 0 ? (red === 1 ? " One is stuck." : ` ${red} are stuck.`) : ""} `}
            <span className="hero-sub-soft">{`${wip} thread${wip === 1 ? "" : "s"} in flight.`}</span>
          </p>
        </div>
      )}
      <WorkFlowCard telos={telos} />
      {snapshot.length > 0 && (
        <div className="hero-snapshot" style={{ display: "flex", flexWrap: "wrap", gap: "10px 18px" }}>
          {snapshot.map((s) => {
            const label =
              s.id === "mood" ? (s.v >= 7 ? "steady" : s.v >= 5 ? "mixed" : "low") :
              s.id === "energy" ? `${s.v.toFixed(0)} / 10` :
              (s.v >= 8 ? "sharp" : s.v >= 6 ? "clear" : "scattered");
            const tone = s.v / s.of >= 0.7 ? STATUS_TONE.green : s.v / s.of >= 0.5 ? STATUS_TONE.amber : "var(--warn)";
            return (
              <div key={s.id} className="snap" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <SegmentArc v={s.v} of={s.of} accent={tone} label={s.label} value={String(s.v)} size={84} />
                <span style={{ display: "flex", flexDirection: "column" }}>
                  <span className="snap-label" style={{ fontSize: 12.5 }}>{s.label}</span>
                  <span className="snap-value" style={{ fontSize: 13.5, color: tone }}>{label}</span>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}

/** Each kind of traced word in the synthesis takes its band's accent, so the sentence reads as a map of the page. */
const SYNTH_TONE: Record<string, string> = {
  mission: ACCENT.mission,
  goal: ACCENT.mission,
  problem: ACCENT.problems,
  challenge: ACCENT.challenges,
  strategy: ACCENT.strategies,
  work: ACCENT.projects,
};

/** The summary's lines as drawn signals: each tag its colour, a mark of the number it speaks to, the line itself. */
function Signals({ telos, summary }: { telos: Telos; summary: NonNullable<ReturnType<typeof summarizeTelos>> }) {
  const { projects, goals, strategies, dimensions } = telos;
  // The gap to ideal is the warning tone on the reader's own TELOS; the shipped sample draws it in the overview accent,
  // so an invented example never reads as a warning (Pulse ISA F67).
  const posTone = useTelosSample() ? ACCENT.overview : "var(--warn)";
  const green = projects.filter((p) => p.status === "green").length;
  const red = projects.filter((p) => p.status === "red").length;
  const drifting = goals.filter((g) => !strategies.some((s) => s.implements.includes(g.id))).length;
  const gaps = dimensions
    .map((d, i) => ({ d, i, gap: d.cur === null ? null : Math.max(0, d.ideal - d.cur) }))
    .filter((x): x is { d: (typeof dimensions)[number]; i: number; gap: number } => x.gap !== null)
    .sort((a, b) => b.gap - a.gap);
  const steps = summary.recommendations ? summary.recommendations.split(/\s+(?=\d+\.\s)/).map((s) => s.trim()).filter(Boolean) : [];
  const card = (key: string, tag: string, tone: string, mark: ReactNode, text: ReactNode, wide?: boolean) => (
    <div key={key} data-signal={key} data-accent={tone} style={{ ...cardStyle(tone), cursor: "default", gridColumn: wide ? "1 / -1" : undefined, display: "flex", gap: 14, alignItems: "center", padding: "12px 14px 12px 16px" }}>
      <Edge accent={tone} />
      {mark}
      <div style={{ minWidth: 0, flex: 1 }}>
        <Capsule color={tone} dot name={`signal-${key}`}>{tag}</Capsule>
        <div className="hero-summary-line" style={{ margin: "6px 0 0", fontSize: 13.5, lineHeight: 1.5, color: "var(--bone)" }}>{text}</div>
      </div>
    </div>
  );
  return (
    <div data-signals className="hero-summary" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(300px, 100%), 1fr))", gap: 10, minWidth: 0 }}>
      <p className="hero-summary-headline" style={{ gridColumn: "1 / -1", margin: "0 0 2px", fontSize: 17, lineHeight: 1.45, color: "var(--halo)" }}>{summary.headline}<BandSampleMark /></p>
      {summary.position && card("position", "Position", posTone, (
        <div aria-hidden style={{ display: "flex", flexDirection: "column", gap: 5, width: 96, flexShrink: 0 }}>
          {gaps.slice(0, 3).map(({ d, i, gap }) => (
            <span key={d.id} title={`${d.label} ${Math.round(gap)} below ideal`} style={{ position: "relative", height: 8, borderRadius: 999, background: tint(dimTone(i), 18), overflow: "hidden" }}>
              <span style={{ position: "absolute", inset: 0, right: `${100 - Math.min(100, gap)}%`, background: `repeating-linear-gradient(135deg, ${posTone} 0 3px, ${tint(posTone, 35)} 3px 6px)` }} />
            </span>
          ))}
        </div>
      ), summary.position)}
      {summary.traction && card("traction", "Traction", SERIES[2], <Gauge value={green} max={projects.length} accent={SERIES[2]} size={78} center={green} name="traction" title={`${green} of ${projects.length} projects on track`} />, summary.traction)}
      {summary.pinch && card("pinch", "Pinch", "var(--flare)", <Gauge value={red} max={projects.length} accent="var(--flare)" size={78} center={red} name="pinch" title={`${red} of ${projects.length} projects red`} />, summary.pinch)}
      {summary.drift && card("drift", "Drift", "var(--warn)", <Gauge value={drifting} max={goals.length} accent="var(--warn)" size={78} center={drifting} name="drift" title={`${drifting} of ${goals.length} goals with no implementing strategy`} />, summary.drift)}
      {summary.recommendations && card("next", "Next", "var(--hand)", null, (
        <span className="hero-summary-line-recs" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {(steps.length > 1 ? steps : [summary.recommendations]).map((s, k) => (
            <span key={k} style={{ display: "flex", gap: 8, alignItems: "baseline" }}>
              <span>{s}</span>
            </span>
          ))}
        </span>
      ), true)}
    </div>
  );
}

export function Hero({ telos, tone, showIds, onTrace, openFile, isPersonalized }: HeroProps) {
  const { dimensions, owner, idealState } = telos;
  const hasOwner = !!owner.day;            // EMPTY skeleton has owner.day === ''
  const hasIdealState = !!idealState.note; // EMPTY skeleton has idealState.note === ''
  const onDim = (id: string) => (openFile ? openFile("TELOS.md") : onTrace(id));

  // Universal summary — operates only on telos schema, no hardcoded names.
  // Returns null on fixture installs and structurally-empty TELOS.
  const summary = summarizeTelos(telos, isPersonalized === true);
  const hasNarratives = !!(telos.currentStateNarrative && telos.idealStateNarrative);
  const ledgerKeys = Array.from(new Set([...(telos.currentStateBullets ?? []), ...(telos.idealStateBullets ?? [])].map((b) => b.label)));
  const keyTone = (label: string) => dimTone(Math.max(0, ledgerKeys.indexOf(label)));

  const stateCard = (kind: "current" | "ideal", bullets: Telos["currentStateBullets"], narrative: string | null) => (
    <div className={`hero-state-card hero-state-card-${kind}`} id={kind === "ideal" ? "sec-ideal" : undefined}
      style={{ ...cardStyle(kind === "ideal" ? "var(--hand)" : SERIES[3]), cursor: "default", padding: "16px 18px 16px 20px" }}>
      <Edge accent={kind === "ideal" ? "var(--hand)" : SERIES[3]} />
      <div className="hero-state-card-label" style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <Capsule color={kind === "ideal" ? "var(--hand)" : SERIES[3]} dot>{kind === "ideal" ? "Ideal State" : "Current State"}</Capsule>
        <span className="mono" style={{ fontSize: 12, color: "var(--pewter)", whiteSpace: "nowrap" }}>{bullets ? `${bullets.length} areas` : ""}</span>
        <BandSampleMark />
      </div>
      {bullets && bullets.length > 0 ? (
        <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 10 }}>
          {bullets.map((b) => (
            <li key={b.label} className="tg-state-row">
              <span className="hero-state-card-key" style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5, fontWeight: 700, color: keyTone(b.label) }}>
                <span aria-hidden style={{ width: 7, height: 7, borderRadius: 2, background: keyTone(b.label), flexShrink: 0 }} />
                <span>{b.label}</span>
              </span>
              <span className="hero-state-card-val" style={{ fontSize: 13.5, lineHeight: 1.5, color: "var(--bone)" }}>{b.value}</span>
            </li>
          ))}
        </ul>
      ) : narrative ? (
        <p className="hero-state-card-body" style={{ margin: 0, fontSize: 13.5, lineHeight: 1.55, color: "var(--bone)" }}>{narrative}</p>
      ) : null}
    </div>
  );

  return (
    <section className="hero" id="sec-current">
      {hasOwner && (
        <div className="hero-date">
          <span className="hero-date-day">{owner.day}</span>
          <span className="hero-streak">
            <span className="hero-streak-flame">◆</span>
            <span>{owner.streak} days in a row</span>
          </span>
        </div>
      )}

      {/* The stage: the life instrument beside the ledger of real bars and the synthesis. */}
      <div className="glass tg-hero-stage" data-hero-stage style={{ borderRadius: 14, padding: "22px 26px", display: "flex", flexWrap: "wrap", gap: "18px 36px", alignItems: "center", minWidth: 0 }}>
        <div style={{ flex: "1 1 420px", maxWidth: 560, minWidth: 0, margin: "0 auto" }}>
          <LifeInstrument dimensions={dimensions} onDimClick={onDim} />
          <Legend style={{ justifyContent: "center", marginTop: 4 }} items={[
            { color: dimTone(0), label: "where it stands" },
            { color: "var(--warn)", label: "gap to ideal (hatched)", dashed: false },
            { color: "var(--halo)", label: "ideal" },
            { color: "var(--pewter)", label: "not measured", dashed: true },
          ]} />
        </div>
        <div style={{ flex: "1 1 420px", minWidth: 0, display: "flex", flexDirection: "column", gap: 18 }}>
          {hasIdealState && (
            <div className="ideal-head">
              <div className="ideal-head-l">
                <span className="ideal-label">Current vs Ideal</span>
                <span className="ideal-horizon">{idealState.horizon}</span>
                <BandSampleMark />
              </div>
              <span className="ideal-note">{idealState.note}</span>
            </div>
          )}
          <DimensionLedger dimensions={dimensions} onDimClick={onDim} />
          {telos.synthesisSegments && telos.synthesisSegments.length > 0 ? (
            <p className="hero-synthesis" style={{ fontSize: 17, lineHeight: 1.6, maxWidth: "none" }}>
              {telos.synthesisSegments.map((seg, i) => {
                if (seg.kind === "text") return <span key={i}>{seg.text}</span>;
                const cls = `synth-tok synth-tok-${seg.kind}`;
                const c = SYNTH_TONE[seg.kind] ?? "var(--halo)";
                const st = { color: c, textDecorationColor: tint(c, 50) };
                if (seg.id) {
                  // A span with button semantics, not a <button>: a button is an atomic box,
                  // so a long title wrapped as a block instead of flowing with the sentence.
                  return (
                    <span
                      key={i}
                      role="button"
                      tabIndex={0}
                      className={`${cls} synth-tok-link`}
                      style={st}
                      onClick={() => onTrace(seg.id!)}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onTrace(seg.id!); } }}
                      title={`${seg.kind.toUpperCase()} — ${seg.id}`}
                    >
                      {seg.text}
                    </span>
                  );
                }
                return <span key={i} className={cls} style={st}>{seg.text}</span>;
              })}
            </p>
          ) : telos.synthesisParagraph ? (
            <p className="hero-synthesis" style={{ fontSize: 17, lineHeight: 1.6, maxWidth: "none" }}>{telos.synthesisParagraph}</p>
          ) : null}
        </div>
      </div>

      <Glance telos={telos} />

      <div className="tg-hero-signals" style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start", minWidth: 0 }}>
        <div style={{ flex: "2 1 600px", minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
          {summary && <Signals telos={telos} summary={summary} />}
          {/* The kit's mood and energy are drawn as gauges in the Now card, so it keeps only what the card lacks
              (the streak and the centering line) and draws nothing when neither exists. */}
          <StillnessKit telos={{ ...telos, snapshot: [] }} />
        </div>
        <div style={{ flex: "1 1 320px", minWidth: 0 }}>
          <NowCard telos={telos} />
        </div>
      </div>

      {(telos.currentStateBullets || telos.idealStateBullets || hasNarratives) && (
        <div className="hero-state-cards">
          {stateCard("current", telos.currentStateBullets, telos.currentStateNarrative)}
          {stateCard("ideal", telos.idealStateBullets, telos.idealStateNarrative)}
        </div>
      )}

      <Narrative telos={telos} tone={tone} showIds={showIds} onTrace={onTrace}/>
    </section>
  );
}
