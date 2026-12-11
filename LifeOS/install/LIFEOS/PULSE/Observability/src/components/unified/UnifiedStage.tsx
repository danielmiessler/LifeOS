"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { alpha, fmtClock, fmtDuration, fmtTokens, linksOf, nameLabel, stateLabel, type Link, type MemberWire, type MessageWire } from "@/components/teams/model";
import { CHIP_GAP, CHIP_MIN_W, FeaturedBar, LeadShape, RunChip, RunPicture } from "./UnifiedOverview";
import { StageCard, type CardTraffic } from "./StageCard";
import { UnifiedRoster } from "./UnifiedRoster";
import SampleChip from "@/components/SampleChip";
import { useTrackSample } from "./unified-data";
import {
  callsOf,
  endedAt,
  isEnded,
  memberSpan,
  latestKey,
  LATEST_MIN_MS,
  planStage,
  readStageMode,
  rotationControl,
  rotationHeld,
  rotationLabel,
  rotationPick,
  rotationPointer,
  rotationTick,
  runHref,
  runKey,
  runNumbers,
  STAGE_GY,
  STAGE_RAIL,
  stageOrder,
  startRotation,
  STRIP_MAX_PX,
  stripMode,
  TOOL_WINDOW_MS,
  writeStageMode,
  TRACKS,
  type Box,
  type Rotation,
  type StageMode,
  type StagePlan,
  type UnifiedRun,
} from "./unified-model";

/**
 * Unified's overview (Pulse ISA F41, ISC-780 to ISC-785): a strip of small cards for every live run across the top, and
 * under it a stage that draws one featured run in full and fills the window. The stage rotates through the live runs
 * by itself, one every twelve seconds; a pick, the pointer on the stage or its pause control holds it.
 *
 * The stage is the run at full scale, in the Team stage's language: a hero band with the run's title, ask, clock,
 * spend, traffic and two ring gauges (criteria ticked, agents working); a time ribbon of every agent's span since the run
 * began with its calls marked; the lead's card, and every agent's card sized to the room it has (StageCard). Lines run
 * from the lead to each agent and between agents that talked, in the two agents' colours, thicker with traffic, with
 * sparks travelling along the ones that are live and a pill counting the messages each way.
 */

/** The stage fills the window: all of it but a 28 px margin, never under 560 px, and no taller than 1120 px (ISC-784). */
export const STAGE_MARGIN = 28;
export const STAGE_MIN_H = 560;
export const STAGE_MAX_H = 1120;

/** The stage's height in a window `vh` pixels tall, as its style computes it. */
export function stageHeightAt(vh: number): number {
  return Math.min(STAGE_MAX_H, Math.max(STAGE_MIN_H, vh - STAGE_MARGIN));
}

/** The size the stage lays out for before it has measured itself (the static render and tests): a 1440 × 859 window. */
const DEFAULT_SIZE = { w: 1348, h: stageHeightAt(859) };

const useIsoLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** The canvas's own size in pixels, kept current as the window resizes. */
function useSize(ref: React.RefObject<HTMLDivElement | null>): { w: number; h: number } {
  const [size, setSize] = useState(DEFAULT_SIZE);
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setSize({ w: Math.round(el.clientWidth), h: Math.round(el.clientHeight) });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}

export function UnifiedOverview({
  runs,
  now,
  selected,
  onPick,
  firstFeatured = null,
}: {
  runs: UnifiedRun[];
  now: number;
  selected: (r: UnifiedRun) => boolean;
  onPick: (r: UnifiedRun) => void;
  /** The run the stage opens on: the page's selection when it names a live run. */
  firstFeatured?: string | null;
}) {
  // Busiest first: the strip reads left to right from the runs doing the most, and the rotation follows that order.
  // The order is fixed when the set of live runs changes (or their views first arrive), not on every poll, so the strip
  // never reshuffles under the pointer; the runs drawn are always the current ones.
  const orderKey = runs.map((r) => `${runKey(r)}${r.view ? "" : "?"}`).join("|");
  const order = useMemo(
    () => [...runs].sort((a, b) => Number(isEnded(a)) - Number(isEnded(b)) || runNumbers(b, now).working - runNumbers(a, now).working || runNumbers(b, now).tools10m - runNumbers(a, now).tools10m || runKey(a).localeCompare(runKey(b))).map(runKey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [orderKey],
  );
  const byKey = new Map(runs.map((r) => [runKey(r), r]));
  const ordered = order.flatMap((k) => byKey.get(k) ?? []);
  const keys = ordered.map(runKey);
  // A run is ready for the stage once its view has arrived. Every live run's view is read from the start (the Gather
  // chain), so the rotation only turns to runs already read, and the stage never shows one loading (ISC-795).
  const ready = ordered.filter((r) => r.view).map(runKey);
  // Carousel or Latest (ISC-798): the address's choice, else this browser's, read after mount (the static export
  // pre-renders the page with no address); the carousel until then.
  const [stageMode, setStageMode] = useState<StageMode>("carousel");
  useEffect(() => setStageMode(readStageMode()), []);
  const chooseStageMode = (m: StageMode) => {
    setStageMode(m);
    writeStageMode(m);
    // Choosing Latest goes to the latest run now, not after the current run's ten seconds.
    if (m === "latest") setRot((r) => ({ ...r, since: Date.now() - LATEST_MIN_MS }));
  };
  const latest = stageMode === "latest" ? latestKey(ordered) : null;
  const [rot, setRot] = useState<Rotation>(() => startRotation(keys, now, firstFeatured, ready));
  const next = rotationTick(rot, keys, now, ready, stageMode, latest);
  useEffect(() => {
    if (next !== rot) setRot(next);
  }, [next, rot]);
  const held = rotationHeld(next, now);
  const featured = ordered.find((r) => runKey(r) === next.featured) ?? ordered[0] ?? null;
  const pick = (r: UnifiedRun) => {
    setRot((s) => rotationPick(s, runKey(r), Date.now()));
    onPick(r);
  };
  const mode = stripMode(ordered.length);

  return (
    <section aria-label="Every live run" data-overview data-strip-mode={mode} className="min-w-0 space-y-3">
      <UnifiedRoster runs={ordered} now={now} onPick={pick} />
      {mode !== "none" && (
        <ul
          data-strip={mode}
          aria-label="Live runs"
          className={
            mode === "cards"
              ? // On a phone the cards wrap into rows instead of running off the screen's edge in a sideways scroller, so every
                // card, its title and its Example data chip sit whole on screen (Pulse ISA F73, /agents at 390).
                "grid gap-3 min-w-0 overflow-x-auto overflow-y-hidden [scrollbar-width:thin] max-sm:![grid-template-columns:repeat(auto-fill,minmax(150px,1fr))] max-sm:overflow-x-hidden max-sm:overflow-y-auto"
              : "grid min-w-0 overflow-y-auto [scrollbar-width:thin]"
          }
          style={
            mode === "cards"
              ? { gridTemplateColumns: `repeat(${ordered.length}, minmax(150px, 1fr))`, maxHeight: STRIP_MAX_PX }
              : { gridTemplateColumns: `repeat(auto-fill, minmax(${CHIP_MIN_W}px, 1fr))`, gap: CHIP_GAP, maxHeight: STRIP_MAX_PX }
          }
        >
          {ordered.map((r) =>
            mode === "cards" ? (
              <RunPicture key={runKey(r)} run={r} now={now} selected={selected(r)} featured={featured === r} held={held || stageMode === "latest"} onPick={pick} />
            ) : (
              <RunChip key={runKey(r)} run={r} now={now} featured={featured === r} held={held || stageMode === "latest"} onPick={pick} />
            ),
          )}
        </ul>
      )}
      {featured && (
        <Stage
          key={runKey(featured)}
          run={featured}
          now={now}
          held={held}
          rotation={next}
          count={ordered.length}
          stageMode={stageMode}
          onStageMode={chooseStageMode}
          onPointer={(on) => setRot((s) => rotationPointer(s, on))}
          onPause={() => setRot((s) => rotationControl(s, Date.now(), stageMode))}
          onPick={() => pick(featured)}
        />
      )}
    </section>
  );
}


/** A link whose newest message is younger than this keeps sparks moving along it. */
const HOT_MS = 6 * 60_000;

/** A drawn line between two agents (or the lead and an agent), with where its count pill sits. */
export interface Drawn {
  key: string;
  d: string;
  from: string;
  to: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  pill: { x: number; y: number } | null;
  link: Link | null;
}

/**
 * A line's pill counts, oriented from where the line starts (`from`: the lead, or the upper or left agent): "sent" is
 * what that side sent, "back" what the other side sent. The link itself orders its two names by sort order. Pure.
 */
export function pillCounts(p: Pick<Drawn, "from" | "link">): { sent: number; back: number } {
  if (!p.link) return { sent: 0, back: 0 };
  return p.link.a === p.from ? { sent: p.link.ab, back: p.link.ba } : { sent: p.link.ba, back: p.link.ab };
}

function cubicAt(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const u = 1 - t;
  return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
}

/**
 * Every line on the stage. From the lead: a curve to each card of the first row; to a card of a later row, out of the
 * lead's side, down the rail on that side, along the gap above the card's row and into its top. Between two agents that
 * talked: an arc over the gap above them when they share a row, else a curve from the upper card's foot to the lower's head.
 */
export function stageLines(plan: StagePlan, leadName: string | null, crew: string[], links: Link[]): Drawn[] {
  const out: Drawn[] = [];
  const L = plan.lead;
  const boxOf = new Map(crew.slice(0, plan.cards.length).map((n, i) => [n, plan.cards[i]]));
  const firstY = plan.cards.length ? Math.min(...plan.cards.map((b) => b.y)) : 0;
  const first = crew.slice(0, plan.cards.length).filter((n) => boxOf.get(n)!.y === firstY);
  const linkOf = (a: string, b: string) => links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a)) ?? null;
  if (plan.layout === "duet" && L && leadName) {
    // Across the gap between the lead's right edge and each agent's left edge; agents that talked arc through the gap.
    const names = crew.slice(0, plan.cards.length);
    names.forEach((name, i) => {
      const B = boxOf.get(name)!;
      const x1 = L.x + L.w;
      const y1 = L.y + (L.h * (i + 1)) / (names.length + 1);
      const x2 = B.x;
      const y2 = B.y + B.h / 2;
      const mx = (x1 + x2) / 2;
      out.push({ key: `lead|${name}`, d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`, from: leadName, to: name, x1, y1, x2, y2, pill: { x: mx, y: (y1 + y2) / 2 }, link: linkOf(leadName, name) });
    });
    for (const l of links) {
      if (l.a === leadName || l.b === leadName) continue;
      const A = boxOf.get(l.a);
      const B = boxOf.get(l.b);
      if (!A || !B) continue;
      const [u, w, un, wn] = A.y < B.y ? [A, B, l.a, l.b] : [B, A, l.b, l.a];
      const y1 = u.y + u.h * 0.75;
      const y2 = w.y + w.h * 0.25;
      const bx = u.x - 36;
      out.push({ key: l.key, d: `M ${u.x} ${y1} C ${bx} ${y1}, ${bx} ${y2}, ${w.x} ${y2}`, from: un, to: wn, x1: u.x, y1, x2: w.x, y2, pill: { x: bx + 9, y: (y1 + y2) / 2 }, link: l });
    }
    return out;
  }
  if (L && leadName) {
    crew.slice(0, plan.cards.length).forEach((name) => {
      const B = boxOf.get(name)!;
      const cx = B.x + B.w / 2;
      const link = linkOf(leadName, name);
      if (B.y === firstY) {
        const i = first.indexOf(name);
        const x1 = L.x + (L.w * (i + 1)) / (first.length + 1);
        const y1 = L.y + L.h;
        const dy = Math.max(26, (B.y - y1) * 0.55);
        const c1 = { x: x1, y: y1 + dy };
        const c2 = { x: cx, y: B.y - dy };
        out.push({ key: `lead|${name}`, d: `M ${x1} ${y1} C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${cx} ${B.y}`, from: leadName, to: name, x1, y1, x2: cx, y2: B.y, pill: { x: cubicAt(x1, c1.x, c2.x, cx, 0.5), y: cubicAt(y1, c1.y, c2.y, B.y, 0.5) }, link });
      } else {
        const left = cx < plan.crew.x + plan.crew.w / 2;
        const rail = left ? plan.crew.x - STAGE_RAIL / 2 : plan.crew.x + plan.crew.w + STAGE_RAIL / 2;
        const x1 = left ? L.x : L.x + L.w;
        const y1 = L.y + L.h * 0.62;
        const gy = B.y - STAGE_GY / 2;
        const dir = left ? 1 : -1;
        const r = 10;
        const d = `M ${x1} ${y1} C ${rail} ${y1}, ${rail} ${y1}, ${rail} ${y1 + 26} L ${rail} ${gy - r} Q ${rail} ${gy}, ${rail + dir * r} ${gy} L ${cx - dir * r} ${gy} Q ${cx} ${gy}, ${cx} ${gy + r} L ${cx} ${B.y}`;
        out.push({ key: `lead|${name}`, d, from: leadName, to: name, x1, y1, x2: cx, y2: B.y, pill: { x: cx, y: gy }, link });
      }
    });
  }
  for (const l of links) {
    if (l.a === leadName || l.b === leadName) continue;
    const A = boxOf.get(l.a);
    const B = boxOf.get(l.b);
    if (!A || !B) continue;
    if (A.y === B.y) {
      const [p, q, pn, qn] = A.x < B.x ? [A, B, l.a, l.b] : [B, A, l.b, l.a];
      const x1 = p.x + p.w * 0.7;
      const x2 = q.x + q.w * 0.3;
      const lift = STAGE_GY * 0.85;
      out.push({ key: l.key, d: `M ${x1} ${p.y} C ${x1} ${p.y - lift}, ${x2} ${q.y - lift}, ${x2} ${q.y}`, from: pn, to: qn, x1, y1: p.y, x2, y2: q.y, pill: { x: (x1 + x2) / 2, y: p.y - lift * 0.75 }, link: l });
    } else {
      const [u, w, un, wn] = A.y < B.y ? [A, B, l.a, l.b] : [B, A, l.b, l.a];
      const x1 = u.x + u.w * 0.72;
      const y1 = u.y + u.h;
      const x2 = w.x + w.w * 0.28;
      const dy = Math.max(STAGE_GY, (w.y - y1) * 0.5);
      out.push({ key: l.key, d: `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${w.y - dy}, ${x2} ${w.y}`, from: un, to: wn, x1, y1, x2, y2: w.y, pill: null, link: l });
    }
  }
  return out;
}

/** A ring gauge: a share drawn as an arc, the number inside, a label under it. */
function Ring({ value, total, color, label, size = 76, testid }: { value: number; total: number; color: string; label: string; size?: number; testid: string }) {
  const f = total > 0 ? Math.min(1, value / total) : 0;
  const r = size / 2 - 6;
  const circ = 2 * Math.PI * r;
  return (
    <div data-ring={testid} data-figure className="flex flex-col items-center shrink-0" title={`${label}: ${value} of ${total}`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={alpha(color, 0.16)} strokeWidth={6} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={6} strokeLinecap="round" strokeDasharray={`${circ * f} ${circ}`} transform={`rotate(-90 ${size / 2} ${size / 2})`} style={{ filter: `drop-shadow(0 0 6px ${alpha(color, 0.6)})` }} />
        <text x="50%" y="50%" dominantBaseline="central" textAnchor="middle" fill="var(--halo)" style={{ fontFamily: "var(--jura)", fontSize: size * 0.27 }}>
          {total > 0 ? `${Math.round(f * 100)}%` : "–"}
        </text>
      </svg>
      <span className="mt-0.5 text-[12px] font-semibold text-pewter whitespace-nowrap">{label}</span>
    </div>
  );
}

function BigStat({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="min-w-0" title={sub ? `${label}: ${value}, ${sub}` : `${label}: ${value}`}>
      <div className="text-[12px] font-semibold text-pewter whitespace-nowrap">{label}</div>
      <div data-figure className="tabular-nums leading-none whitespace-nowrap" style={{ fontFamily: "var(--jura)", fontSize: 28, fontWeight: 300, color: color ?? "var(--halo)" }}>{value}</div>
      {sub && <div className="mt-0.5 font-mono text-[11.5px] text-pewter whitespace-nowrap">{sub}</div>}
    </div>
  );
}

/** The run's hero band: what it is, how long, what it has spent and said, and two gauges, with the rotation and the link. */
function Hero({ run, box, now, held, rotation, count, stageMode, onStageMode, onPause, onPick }: { run: UnifiedRun; box: Box | null; now: number; held: boolean; rotation: Rotation; count: number; stageMode: StageMode; onStageMode: (m: StageMode) => void; onPause: () => void; onPick: () => void }) {
  const track = TRACKS[run.track];
  const c = track.color;
  const v = run.view;
  const n = runNumbers(run, now);
  const ended = isEnded(run);
  // A run from the shipped sample wears its Sample tag where a live run says Live (Pulse ISA F67).
  const sample = useTrackSample(run.track);
  const endMs = ended ? Date.parse(run.ended as string) : NaN;
  const elapsed = Math.max(v?.totals.elapsedMs ?? 0, (Number.isFinite(endMs) ? endMs : now) - Date.parse(run.started));
  const endText = ended ? `Ended ${endedAt(run.ended as string, now)}` : "";
  const crit = v?.criteria ?? null;
  const ticked = crit ? (crit as { ticked?: number }).ticked ?? crit.checked : 0;
  const ceiling = v?.run.tokenCeiling && v.run.tokenCeiling > 0 ? v.run.tokenCeiling : null;
  // On the wide stage the band has a fixed box (one row from 1240 px, two below); on a phone it flows and wraps.
  const oneRow = !!box && box.h < 140;
  return (
    <div
      data-stage-hero
      data-ended={ended ? "true" : undefined}
      className={`${box ? "absolute" : "relative py-3"} flex ${oneRow ? "flex-nowrap items-center" : "flex-wrap content-center"} gap-x-7 gap-y-3 px-5 min-w-0`}
      style={{ ...(box ? { left: box.x, top: box.y, width: box.w, height: box.h } : {}), borderBottom: `1px solid ${alpha(c, 0.2)}` }}
    >
      <div className={`min-w-0 ${oneRow ? "flex-1" : "basis-full"} flex items-start gap-3`}>
        <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden className="shrink-0 mt-0.5">
          <LeadShape track={run.track} x={17} y={17} r={12} fill={alpha(c, 0.35)} stroke={c} strokeWidth={2} />
        </svg>
        <div className="min-w-0 flex-1">
          {/* On a phone the title takes a line of its own under the track and status chips, so it is never squeezed beside them. */}
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1 min-w-0">
            <span className="shrink-0 rounded-sm px-1.5 py-px font-mono text-[11px] font-bold uppercase tracking-wide" style={{ color: c, background: alpha(c, 0.16), border: `1px solid ${alpha(c, 0.45)}` }}>{track.label}</span>
            {sample && !ended ? (
              <span data-stage-status="sample" className="shrink-0">
                <SampleChip />
              </span>
            ) : ended ? (
              <span data-stage-status="ended" title={endText} className="shrink-0 inline-flex items-center gap-1.5 font-mono text-[12px] font-bold whitespace-nowrap" style={{ color: "var(--ash)" }}>
                <span aria-hidden style={{ width: 7, height: 7, borderRadius: 99, background: "var(--pewter)" }} />
                {endText}
              </span>
            ) : (
              <span data-stage-status="live" className="shrink-0 inline-flex items-center gap-1.5 font-mono text-[12px] font-bold" style={{ color: "var(--hand)" }}>
                <span aria-hidden className="uv-breathe" style={{ width: 7, height: 7, borderRadius: 99, background: "var(--hand)" }} />
                Live
              </span>
            )}
            <button type="button" data-stage-pick onClick={onPick} title={`${run.title}: select it, so the band above shows it`} className="basis-full sm:basis-auto min-w-0 line-clamp-2 [overflow-wrap:normal] text-left font-bold leading-tight text-halo hover:text-hand" style={{ fontSize: 22 }}>
              {run.title}
            </button>
          </div>
          {v?.run.ask ? (
            <p className="mt-0.5 line-clamp-2 text-[13px] italic font-medium text-bone" title={`“${v.run.ask}”`}>{`“${v.run.ask}”`}</p>
          ) : (
            <p className="mt-0.5 text-[13px] font-medium text-pewter">{`Started ${fmtClock(run.started)}`}</p>
          )}
        </div>
      </div>
      {/* On the wide stage the figures keep one row; on a phone they wrap inside the screen, two to a row. */}
      <div className={box ? "flex flex-wrap items-end gap-x-6 gap-y-2 shrink-0" : "basis-full min-w-0 grid grid-cols-2 gap-x-5 gap-y-3"}>
        <BigStat label="Elapsed" value={fmtDuration(elapsed)} sub={`since ${fmtClock(run.started)}`} />
        <BigStat label="Tokens" value={fmtTokens(v?.totals.tokens ?? 0)} sub={ceiling ? `of ${fmtTokens(ceiling)}` : "billed fresh"} />
        <BigStat label="Tools" value={(v?.totals.tools ?? 0).toLocaleString()} sub={`${n.tools10m}${n.toolsFloor ? "+" : ""} in 10 min`} />
        <BigStat label="Messages" value={(v?.totals.messages ?? 0).toLocaleString()} />
      </div>
      <div className={`flex items-center gap-4 ${box ? "shrink-0" : "min-w-0 flex-wrap"}`}>
        <Ring testid="working" value={n.working} total={n.agents} color={c} label={`${n.working} of ${n.agents} working`} />
        <Ring testid="criteria" value={ticked} total={crit?.total ?? 0} color="var(--ok)" label={crit ? `${ticked}/${crit.total} criteria` : "No ISA"} />
      </div>
      <div className={`flex ${oneRow ? "flex-col items-stretch shrink-0" : "flex-wrap items-center justify-end max-w-full sm:shrink-0"} gap-1.5 ${oneRow ? "" : "ml-auto"}`}>
        {count > 1 && (
          <>
            {/* Carousel through every run, or follow the run with the newest call (ISC-798). */}
            <div role="group" aria-label="Stage mode" className="flex rounded-md p-0.5" style={{ border: "1px solid var(--line-2)" }}>
              {(["carousel", "latest"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  data-stage-mode={m}
                  aria-pressed={stageMode === m}
                  onClick={() => onStageMode(m)}
                  title={m === "carousel" ? "Turn through every live run" : "Follow the run with the newest tool call"}
                  className="flex-1 rounded-[5px] px-2.5 py-0.5 text-[12px] font-semibold whitespace-nowrap"
                  style={stageMode === m ? { background: alpha("var(--hand)", 0.16), color: "var(--hand)" } : { color: "var(--ash)" }}
                >
                  {m === "carousel" ? "Carousel" : "Latest"}
                </button>
              ))}
            </div>
            {/* One click resumes whatever holds the stage (a pause, a pick, the pointer); while it runs, one click pauses (ISC-797). */}
            <button
              type="button"
              data-rotation={rotation.paused ? "paused" : held ? "held" : stageMode === "latest" ? "latest" : "running"}
              onClick={onPause}
              aria-pressed={rotation.paused}
              title={rotation.paused || held ? "Resume" : stageMode === "latest" ? "Stay on this run" : "Pause the rotation on this run"}
              className="rounded-md px-2.5 py-1 font-mono text-[12px] font-semibold whitespace-nowrap border text-center"
              style={rotation.paused || held ? { borderColor: "var(--hand)", color: "var(--hand)" } : { borderColor: "var(--line-2)", color: "var(--ash)" }}
            >
              {rotationLabel(rotation, now, stageMode)}
            </button>
          </>
        )}
        <a href={runHref(run)} data-open-tab={track.tab} className="rounded-md px-2.5 py-1 text-[12.5px] font-semibold whitespace-nowrap border text-center" style={{ color: c, borderColor: alpha(c, 0.45) }}>
          {`Open on the ${track.label} tab →`}
        </a>
      </div>
    </div>
  );
}

/** The run's time ribbon: every agent's span from the run's start to now, its calls marked, the lead on top. */
function TimeRibbon({ run, box, now, members }: { run: UnifiedRun; box: Box | { h: number }; now: number; members: MemberWire[] }) {
  const t0 = Date.parse(run.started);
  const span = Math.max(60_000, now - t0);
  const x = (t: number) => Math.min(100, Math.max(0, ((t - t0) / span) * 100));
  const inner = box.h - 26;
  // A tall ribbon (the stage had height to spare) names each lane and draws it thicker; a short one is a band of hairlines.
  const named = inner / Math.max(1, Math.min(16, members.length)) >= 16;
  const lanes = members.slice(0, named ? Math.min(16, Math.floor(inner / 16)) : 16);
  const laneH = named ? Math.min(40, inner / Math.max(1, lanes.length)) : Math.max(3, Math.min(9, inner / Math.max(1, lanes.length)));
  const labelW = named ? 170 : 0;
  const ticks = [0.25, 0.5, 0.75].map((f) => ({ f, at: new Date(t0 + f * span).toISOString() }));
  return (
    <div data-time-ribbon className={`${"x" in box ? "absolute" : "relative"} px-5 pt-2.5`} style={"x" in box ? { left: box.x, top: box.y, width: box.w, height: box.h } : { height: box.h }}>
      <div className="relative" style={{ height: inner, marginLeft: labelW }}>
        {ticks.map((t) => <span key={t.f} aria-hidden className="absolute top-0 bottom-0" style={{ left: `${t.f * 100}%`, width: 1, background: "var(--line-1)" }} />)}
        <span aria-hidden className="absolute top-0 bottom-0 right-0" style={{ width: 2, background: "var(--hand)", boxShadow: "0 0 8px var(--hand)" }} />
        {lanes.map((m, i) => {
          const s = memberSpan(m, run.started, now);
          const color = m.color || "var(--ash)";
          const top = (inner - lanes.length * laneH) / 2 + i * laneH;
          const working = m.state === "working";
          return (
            <div key={m.name} data-ribbon-lane={m.name} className="absolute left-0 right-0" style={{ top, height: laneH }} title={`${nameLabel(m.name, run.track)} · ${stateLabel(m.state)}`}>
              {named && (
                <span data-lane-name className="absolute truncate text-[12px] font-semibold text-right" style={{ right: "100%", marginRight: 12, width: labelW - 12, top: 0, lineHeight: `${laneH}px`, color }}>
                  {nameLabel(m.name, run.track)}
                </span>
              )}
              <span
                className={working ? "uv-live" : undefined}
                style={{ position: "absolute", left: `${x(s.a)}%`, width: `max(3px, ${x(s.b) - x(s.a)}%)`, top: laneH * 0.2, height: laneH * 0.6, borderRadius: 99, background: working ? `linear-gradient(90deg, ${alpha(color, 0.5)}, ${color}, ${alpha(color, 0.5)})` : alpha(color, 0.4), boxShadow: working ? `0 0 8px ${alpha(color, 0.6)}` : "none" }}
              />
              {callsOf(m).map((k, j) => (
                <span key={`${k.at}-${j}`} aria-hidden style={{ position: "absolute", left: `${x(Date.parse(k.at))}%`, top: 0, width: 2, height: laneH, background: color, opacity: now - Date.parse(k.at) < TOOL_WINDOW_MS ? 1 : 0.45 }} />
              ))}
            </div>
          );
        })}
      </div>
      <div className="relative mt-1 h-[14px] font-mono text-[11.5px] text-pewter" style={{ marginLeft: labelW }}>
        <span className="absolute left-0">{fmtClock(run.started)}</span>
        {/* The quarter times show from sm up; a phone keeps the start and now. */}
        {ticks.map((t) => <span key={t.f} className="absolute -translate-x-1/2 hidden sm:block" style={{ left: `${t.f * 100}%` }}>{fmtClock(t.at)}</span>)}
        <span className="absolute right-0 font-bold" style={{ color: "var(--hand)" }}>now</span>
      </div>
    </div>
  );
}

function Stage({
  run,
  now,
  held,
  rotation,
  count,
  stageMode,
  onStageMode,
  onPointer,
  onPause,
  onPick,
}: {
  run: UnifiedRun;
  now: number;
  held: boolean;
  rotation: Rotation;
  count: number;
  stageMode: StageMode;
  onStageMode: (m: StageMode) => void;
  onPointer: (on: boolean) => void;
  onPause: () => void;
  onPick: () => void;
}) {
  const track = TRACKS[run.track];
  const c = track.color;
  const ref = useRef<HTMLDivElement>(null);
  const { w, h } = useSize(ref);
  const v = run.view;
  const members = v?.members ?? [];
  const lead = members.find((m) => m.role === "lead") ?? null;
  const crew = stageOrder(members);
  const plan = planStage(crew, !!lead, w, h);
  const links = useMemo(() => linksOf(v?.messages ?? []), [v?.messages]);
  const traffic = useMemo(() => {
    const t = new Map<string, CardTraffic>();
    for (const m of members) t.set(m.name, { sent: 0, received: 0 });
    for (const msg of v?.messages ?? []) {
      const s = t.get(msg.from);
      if (s) s.sent += 1;
      const r = t.get(msg.to);
      if (r) r.received += 1;
    }
    return t;
  }, [members, v?.messages]);
  const totalTokens = Math.max(1, members.reduce((s, m) => s + (m.tokens?.total ?? 0), 0));
  const ticked = useMemo(() => {
    const items = v?.criteria?.items;
    return items?.length ? new Set(items.filter((i) => i.ticked ?? i.checked).map((i) => i.id)) : undefined;
  }, [v?.criteria]);
  const talkOf = useMemo(() => {
    const t = new Map<string, MessageWire[]>();
    for (const msg of [...(v?.messages ?? [])].reverse()) {
      for (const who of [msg.from, msg.to]) {
        const list = t.get(who) ?? [];
        list.push(msg);
        t.set(who, list);
      }
    }
    return t;
  }, [v?.messages]);
  const colorOf = (name: string) => members.find((m) => m.name === name)?.color ?? c;
  const stateOf = (name: string) => members.find((m) => m.name === name)?.state ?? "idle";
  const label = (name: string) => nameLabel(name, run.track);
  const newest = useMemo(() => {
    const dir = new Map<string, string>();
    const at = new Map<string, number>();
    for (const msg of v?.messages ?? []) {
      const key = [msg.from, msg.to].sort().join("|");
      const t = Date.parse(msg.at);
      if (!at.has(key) || t >= at.get(key)!) {
        at.set(key, t);
        dir.set(key, msg.from);
      }
    }
    return dir;
  }, [v?.messages]);
  const drawn = plan.mode === "wide" ? stageLines(plan, lead?.name ?? null, crew.map((m) => m.name), links) : [];
  const gid = (k: string) => `uvg-${run.id.replace(/[^a-z0-9]/gi, "")}-${k.replace(/[^a-z0-9]/gi, "_")}`;

  return (
    <section
      data-stage
      data-stage-run={run.id}
      data-stage-track={run.track}
      aria-label={`Featured: ${track.label} · ${run.title}`}
      className="relative min-w-0 rounded-xl"
      style={{
        border: `1px solid ${alpha(c, 0.35)}`,
        borderTop: `3px solid ${c}`,
        background: `radial-gradient(ellipse 70% 60% at 50% 45%, ${alpha(c, 0.14)}, transparent 72%), radial-gradient(ellipse 90% 40% at 50% 0%, ${alpha(c, 0.1)}, transparent 70%), var(--surface-1)`,
        boxShadow: `0 0 60px ${alpha(c, 0.14)}`,
      }}
      onPointerEnter={() => onPointer(true)}
      onPointerLeave={() => onPointer(false)}
    >
      <div
        ref={ref}
        data-stage-canvas={plan.mode}
        className="relative min-w-0"
        style={plan.mode === "wide" ? { height: `clamp(${STAGE_MIN_H}px, calc(100vh - ${STAGE_MARGIN}px), ${STAGE_MAX_H}px)` } : { minHeight: `calc(100vh - ${STAGE_MARGIN}px)` }}
      >
        {plan.mode === "wide" ? (
          <>
            <Hero run={run} box={plan.hero} now={now} held={held} rotation={rotation} count={count} stageMode={stageMode} onStageMode={onStageMode} onPause={onPause} onPick={onPick} />
            <TimeRibbon run={run} box={plan.ribbon} now={now} members={lead ? [lead, ...crew] : crew} />
            <svg className="absolute inset-0 pointer-events-none" width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ overflow: "visible" }} aria-hidden>
              <defs>
                {drawn.map((p) => (
                  <linearGradient key={p.key} id={gid(p.key)} gradientUnits="userSpaceOnUse" x1={p.x1} y1={p.y1} x2={p.x2 + (p.x1 === p.x2 ? 0.01 : 0)} y2={p.y2}>
                    <stop offset="0%" stopColor={colorOf(p.from)} />
                    <stop offset="100%" stopColor={colorOf(p.to)} />
                  </linearGradient>
                ))}
              </defs>
              {drawn.map((p) => {
                const total = p.link ? p.link.ab + p.link.ba : 0;
                const lastAt = p.link?.last ? Date.parse(p.link.last) : 0;
                const busy = stateOf(p.to) === "working" || (p.from !== lead?.name && stateOf(p.from) === "working");
                const hot = now - lastAt < HOT_MS || busy;
                // A quiet line is a thin trace, so a crowd's lines read as a faint harness and the live ones stand out.
                const wd = hot ? 2.4 + Math.log2(1 + total) * 1.4 : 1.2 + Math.log2(1 + total) * 0.4;
                return (
                  <g key={p.key} data-chord={p.from === lead?.name ? undefined : p.key} data-line={p.key} data-hot={hot ? "true" : undefined}>
                    {hot && <path d={p.d} fill="none" stroke={`url(#${gid(p.key)})`} strokeWidth={wd + 9} strokeOpacity={0.18} strokeLinecap="round" />}
                    <path d={p.d} fill="none" stroke={`url(#${gid(p.key)})`} strokeWidth={wd} strokeOpacity={hot ? 0.95 : 0.22} strokeLinecap="round" strokeDasharray={!hot && stateOf(p.to) === "done" && total === 0 ? "4 6" : undefined} />
                    {busy && <path d={p.d} fill="none" className="uv-flow" stroke={colorOf(p.to)} strokeWidth={Math.max(1.5, wd * 0.5)} opacity={0.9} />}
                  </g>
                );
              })}
            </svg>
            <div className="absolute inset-0 pointer-events-none" aria-hidden>
              {drawn.map((p) => {
                const lastAt = p.link?.last ? Date.parse(p.link.last) : 0;
                const busy = stateOf(p.to) === "working" || (p.from !== lead?.name && stateOf(p.from) === "working");
                if (now - lastAt >= HOT_MS && !busy) return null;
                const sender = p.link && now - lastAt < HOT_MS ? newest.get([p.from, p.to].sort().join("|")) ?? p.from : p.from;
                const color = colorOf(sender);
                return [0, 1, 2].map((k) => (
                  <span
                    key={`${p.key}-${k}`}
                    data-spark
                    className="uv-spark"
                    style={{ offsetPath: `path("${p.d}")`, animationDelay: `${-k * 0.9}s`, animationDirection: sender === p.from ? "normal" : "reverse", background: color, boxShadow: `0 0 12px 3px ${alpha(color, 0.75)}` }}
                  />
                ));
              })}
            </div>
            {drawn.map(
              (p) =>
                p.pill && p.link && (
                  <span
                    key={`pill-${p.key}`}
                    data-pill={p.key}
                    className="absolute font-mono text-[12px] rounded-full px-2 py-0.5 whitespace-nowrap -translate-x-1/2 -translate-y-1/2"
                    title={`${label(p.link.a)} sent ${p.link.ab}, ${label(p.link.b)} sent ${p.link.ba}`}
                    style={{ left: p.pill.x, top: p.pill.y, background: "var(--surface-2)", border: `1px solid ${alpha(colorOf(p.to), 0.5)}`, boxShadow: `0 0 10px ${alpha(colorOf(p.to), 0.25)}`, opacity: stateOf(p.to) === "working" || (p.link.last && now - Date.parse(p.link.last) < HOT_MS) ? 1 : 0.7 }}
                  >
                    {/* In words, not initials and bare counts (Pulse ISA F67, wave 9); the title names both sides. Read from the line's
                        own start (the lead, or the upper or left card), never from the link's name order, so two links
                        carrying the same traffic read the same (wave 9 round 2). */}
                    <span style={{ color: colorOf(p.from) }}>{`${pillCounts(p).sent} sent`}</span>
                    <span className="text-pewter"> · </span>
                    <span style={{ color: colorOf(p.to) }}>{`${pillCounts(p).back} back`}</span>
                  </span>
                ),
            )}
            {lead && plan.lead && <StageCard m={lead} lead track={run.track} now={now} box={plan.lead} traffic={traffic.get(lead.name) ?? { sent: 0, received: 0 }} share={(lead.tokens?.total ?? 0) / totalTokens} ticked={ticked} talk={talkOf.get(lead.name)} />}
            {crew.slice(0, plan.cards.length).map((m, i) => (
              <StageCard key={m.name} m={m} track={run.track} now={now} box={plan.cards[i]} traffic={traffic.get(m.name) ?? { sent: 0, received: 0 }} share={(m.tokens?.total ?? 0) / totalTokens} ticked={ticked} talk={talkOf.get(m.name)} />
            ))}
            {plan.moreBox && <MoreBox box={plan.moreBox} members={crew.slice(plan.cards.length)} track={run.track} />}
            {!v && (
              <div data-stage-loading={run.loading ? "loading" : "unreadable"} className="absolute inset-x-0 flex items-center justify-center text-ash text-[15px] font-medium" style={{ top: plan.crew.y, bottom: 0 }}>
                {run.loading ? "Reading its agents…" : `Its view could not be read${run.error ? `: ${run.error}` : "."}`}
              </div>
            )}
          </>
        ) : (
          <NarrowStage run={run} now={now} held={held} rotation={rotation} count={count} stageMode={stageMode} onStageMode={onStageMode} onPause={onPause} onPick={onPick} lead={lead} crew={crew} traffic={traffic} totalTokens={totalTokens} ticked={ticked} talkOf={talkOf} two={w >= 640} />
        )}
      </div>
      {count > 1 && <FeaturedBar held={held || stageMode === "latest"} />}
    </section>
  );
}

/** The agents past what the stage holds: a tile each, lit while working, and how many. */
function MoreBox({ box, members, track }: { box: Box; members: MemberWire[]; track: UnifiedRun["track"] }) {
  const working = members.filter((m) => m.state === "working").length;
  return (
    <div data-more={members.length} className="glass absolute rounded-lg p-3 overflow-hidden" style={{ left: box.x, top: box.y, width: box.w, height: box.h }} title={members.map((m) => nameLabel(m.name, track)).join(", ")}>
      <div className="text-[14px] font-bold text-halo">{`+${members.length} more agents`}</div>
      <div className="font-mono text-[12px] text-pewter">{`${working} working`}</div>
      <div className="mt-2 flex flex-wrap gap-1">
        {members.slice(0, 120).map((m) => (
          <span key={m.name} aria-hidden data-agent-tile={m.name} className="rounded-sm" style={{ width: 12, height: 9, background: m.state === "working" ? m.color : alpha(m.color || "var(--ash)", 0.22), boxShadow: m.state === "working" ? `0 0 6px ${alpha(m.color, 0.7)}` : "none", border: m.state === "stalled" ? "1px dashed var(--flare)" : "none" }} />
        ))}
      </div>
    </div>
  );
}

/** A phone's stage: the hero stacked, the ribbon, then the lead and every agent as a card in one column (two from 640 px). */
function NarrowStage({ run, now, held, rotation, count, stageMode, onStageMode, onPause, onPick, lead, crew, traffic, totalTokens, ticked, talkOf, two }: {
  run: UnifiedRun; now: number; held: boolean; rotation: Rotation; count: number; stageMode: StageMode; onStageMode: (m: StageMode) => void; onPause: () => void; onPick: () => void;
  lead: MemberWire | null; crew: MemberWire[]; traffic: Map<string, CardTraffic>; totalTokens: number; ticked?: ReadonlySet<string>; talkOf: Map<string, MessageWire[]>; two: boolean;
}) {
  const c = TRACKS[run.track].color;
  return (
    <div className="p-3 space-y-3">
      <Hero run={run} box={null} now={now} held={held} rotation={rotation} count={count} stageMode={stageMode} onStageMode={onStageMode} onPause={onPause} onPick={onPick} />
      <TimeRibbon run={run} box={{ h: 74 }} now={now} members={lead ? [lead, ...crew] : crew} />
      {lead && <StageCard m={lead} lead track={run.track} now={now} traffic={traffic.get(lead.name) ?? { sent: 0, received: 0 }} share={(lead.tokens?.total ?? 0) / totalTokens} ticked={ticked} talk={talkOf.get(lead.name)} />}
      <div className={`grid gap-3 pl-3 ${two ? "grid-cols-2" : "grid-cols-1"}`} style={{ borderLeft: `2px solid ${alpha(c, 0.45)}` }}>
        {crew.map((m) => (
          <StageCard key={m.name} m={m} track={run.track} now={now} traffic={traffic.get(m.name) ?? { sent: 0, received: 0 }} share={(m.tokens?.total ?? 0) / totalTokens} ticked={ticked} talk={talkOf.get(m.name)} />
        ))}
      </div>
      {!run.view && <div data-stage-loading={run.loading ? "loading" : "unreadable"} className="text-ash text-[14px] font-medium">{run.loading ? "Reading its agents…" : "Its view could not be read."}</div>}
    </div>
  );
}
