"use client";

// The Kanban tab's lanes and cards (Pulse ISA F41: ISC-786, ISC-787, ISC-788, ISC-790). Hook-free: WorkBoard polls
// /api/algorithm, /api/work/links and the actors of /api/events/recent and passes them in, so these render the same
// in the page, in a wall embed and in a test. Colour carries meaning only: each column its own series accent (header
// and card edge), agents their own series marks, state and alarms the role tokens. Nothing moves except the data.
import type { CSSProperties, KeyboardEvent, MouseEvent } from "react";
import { Mountain, Terminal } from "lucide-react";
import type { AlgorithmState } from "@/types/algorithm";
import { formatElapsed } from "@/lib/lifecycle";
import { modelName } from "@/lib/activity-attribution";
import { VendorMark } from "@/components/ui/VendorMark";
import {
  ACTIVITY_MINUTES,
  EMPTY_MODELS,
  activityBars,
  agentMarks,
  climbLine,
  deltaText,
  freshActivity,
  laneTemplate,
  progressOf,
  statePill,
  type AgentMark,
  type LaneData,
  type ModelIndex,
  type Progress,
} from "./kanban-model";

/** formatAgo against the board's clock, so a card drawn for a given moment reads the same every time. */
function agoAt(ts: number, now: number): string {
  const min = Math.floor((now - ts) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** A tint of a theme colour, for fills and hairlines; the colour itself stays a theme variable. */
const tint = (color: string, pct: number) => `color-mix(in srgb, ${color} ${pct}%, transparent)`;

/** An ascent emoji drawn as a one-colour silhouette: the glyph stays, its own colours go. */
const glyph = (tone: string): CSSProperties => ({ color: "transparent", textShadow: `0 0 0 ${tone}` });

// ─── Pills ───

/** The run's state as a capsule in its role tone; a bead when it is live. One line, always. */
export function StatePillView({ s, now }: { s: AlgorithmState; now: number }) {
  const p = statePill(s, now);
  return (
    <span
      data-state-pill
      className="inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px]"
      style={{ color: p.tone, backgroundColor: tint(p.tone, 13), boxShadow: `inset 0 0 0 1px ${tint(p.tone, 28)}` }}
    >
      {p.live && <span aria-hidden className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: p.tone }} />}
      {p.label}
    </span>
  );
}

/** What kind of run it is: a climb backed by an ISA, or a session with none. Never "no" anything. */
export function KindChip({ tracked }: { tracked: boolean }) {
  return tracked ? (
    <span data-kind="climb" className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 text-[12px] font-semibold text-ash" title="A climb: an ISA backs this run, its criteria close on evidence">
      <Mountain aria-hidden className="w-3 h-3" />
      ISA
    </span>
  ) : (
    <span data-kind="session" className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 text-[12px] font-semibold text-ash" title="A session: no ISA backs it yet, so it shows liveness and what it is doing">
      <Terminal aria-hidden className="w-3 h-3" />
      Session
    </span>
  );
}

// ─── Progress ring ───

const RING = 44;
const RING_R = 18;
const RING_C = 2 * Math.PI * RING_R;

export function ProgressRing({ p, accent, live }: { p: Progress; accent: string; live: boolean }) {
  const arc = p.frac * RING_C;
  return (
    <svg
      data-progress-ring
      width={RING}
      height={RING}
      viewBox={`0 0 ${RING} ${RING}`}
      className="shrink-0"
      role="img"
      aria-label={`${p.done} of ${p.total} criteria closed`}
    >
      <circle cx={RING / 2} cy={RING / 2} r={RING_R} fill={tint(accent, live ? 8 : 4)} stroke={tint(accent, 20)} strokeWidth={4} />
      <circle
        cx={RING / 2}
        cy={RING / 2}
        r={RING_R}
        fill="none"
        stroke={accent}
        strokeWidth={4}
        strokeLinecap={p.frac > 0 && p.frac < 1 ? "round" : "butt"}
        strokeDasharray={`${arc.toFixed(2)} ${RING_C.toFixed(2)}`}
        transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
        opacity={live ? 1 : 0.75}
      />
      <text x={RING / 2} y={RING / 2 + 4} textAnchor="middle" fontSize={12} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">
        {p.pct}
        <tspan fontSize={12} fill="var(--pewter)" fontWeight={500}>%</tspan>
      </text>
    </svg>
  );
}

// ─── Activity line ───

const BAR_W = 4;
const LINE_H = 20;

/** Tool calls a minute over the last half hour, toned by class; a climb with no recent calls draws its ascent instead. */
export function ActivityLine({ s, accent, now }: { s: AlgorithmState; accent: string; now: number }) {
  const bars = activityBars(s, now);
  const W = ACTIVITY_MINUTES * BAR_W;
  const climb = bars ? null : climbLine(s, W, LINE_H);
  if (!bars && !climb) return null;
  const max = Math.max(1, ...(bars ?? []).map((b) => b.total));
  const calls = (bars ?? []).reduce((n, b) => n + b.total, 0);
  return (
    <svg
      data-activity-line={bars ? "calls" : "climb"}
      viewBox={`0 0 ${W} ${LINE_H}`}
      preserveAspectRatio="none"
      className="w-full h-5 block"
      role="img"
      aria-label={bars ? `${calls} tool calls in the last ${ACTIVITY_MINUTES} minutes` : "the climb: criteria closed over time"}
    >
      <line x1={0} x2={W} y1={LINE_H - 0.5} y2={LINE_H - 0.5} stroke={tint(accent, 30)} strokeWidth={1} />
      {bars?.map((b) => {
        const h = Math.max(2, (b.total / max) * (LINE_H - 2));
        return <rect key={b.ago} x={W - (b.ago + 1) * BAR_W + 0.5} y={LINE_H - 1 - h} width={BAR_W - 1} height={h} rx={0.75} fill={b.tone} />;
      })}
      {climb && <path d={climb} fill="none" stroke={accent} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}

// ─── Agents ───

const SHOWN_MARKS = 2;
const SHOWN_DOTS = 14;

/** The model as people say it; "unknown" when no record names it, never the agent's type in its place. */
export const markModel = (m: Pick<AgentMark, "model">) => (m.model ? modelName(m.model) : "unknown");

function Dot({ m, size = 8, strip = false }: { m: AgentMark; size?: number; strip?: boolean }) {
  return (
    <span
      aria-hidden
      data-agent-dot={strip ? (m.live ? "working" : "done") : undefined}
      className="rounded-full shrink-0"
      style={{
        width: size,
        height: size,
        backgroundColor: m.live ? m.color : "transparent",
        boxShadow: m.live ? `0 0 0 2px ${tint(m.color, 22)}` : `inset 0 0 0 1.5px ${tint(m.color, 70)}`,
      }}
    />
  );
}

/** The crew: past two agents, a dot for each (filled while it works, up to fourteen); then the first two by name and model. */
export function AgentMarks({ marks }: { marks: AgentMark[] }) {
  if (marks.length === 0) return null;
  const working = marks.filter((m) => m.live).length;
  const named = marks.slice(0, SHOWN_MARKS);
  const all = marks.map((m) => `${m.name} · ${markModel(m)}${m.live ? " (working)" : ""}`).join("\n");
  return (
    <div className="space-y-1 min-w-0" title={all}>
      {marks.length > SHOWN_MARKS && (
        <div className="flex items-center gap-1 min-w-0">
          <span className="flex items-center gap-[3px] min-w-0 overflow-hidden">
            {marks.slice(0, SHOWN_DOTS).map((m) => (
              <Dot key={m.key} m={m} size={7} strip />
            ))}
          </span>
          <span className="ml-1 text-[12px] text-pewter whitespace-nowrap shrink-0">
            {marks.length} on it{working > 0 && <span className="text-hand"> · {working} working</span>}
          </span>
        </div>
      )}
      {named.map((m) => (
        <div key={m.key} data-agent-mark={m.role} className="flex items-center gap-1.5 min-w-0 text-[12px]" style={{ ["--mark" as string]: m.color } as CSSProperties}>
          <Dot m={m} />
          <span className={`truncate min-w-0 ${m.live ? "text-bone" : "text-pewter"}`} data-sensitive>
            {m.name}
          </span>
          {/* the maker's mark beside the model (ISC-792); an agent whose model is not on record gets the neutral mark */}
          <VendorMark model={m.model} size={14} />
          <span className={`font-mono whitespace-nowrap shrink-0 ${m.model ? "text-pewter" : "text-pewter italic"}`}>{markModel(m)}</span>
        </div>
      ))}
    </div>
  );
}

// ─── Card ───

export interface KanbanCardProps {
  s: AlgorithmState;
  accent: string;
  /** The run on the spotlight (picked, or auto-picked while live). */
  highlighted: boolean;
  onPick: (sessionId: string) => void;
  /** The Work card a dispatcher started this session from (/api/work/links). */
  workCard?: number;
  models?: ModelIndex;
  now: number;
}

function openWorkCard(n: number) {
  return (e: MouseEvent | KeyboardEvent) => {
    if ("key" in e && e.key !== "Enter") return;
    e.stopPropagation();
    window.location.href = `/work?card=${n}`;
  };
}

export function KanbanCard({ s, accent, highlighted, onPick, workCard, models = EMPTY_MODELS, now }: KanbanCardProps) {
  const p = progressOf(s);
  const fresh = freshActivity(s, now);
  const delta = s.tracked ? deltaText(s) : null;
  const marks = agentMarks(s, models);
  const rework = (s.iteration ?? 1) > 1;
  const when = s.active
    ? formatElapsed(now - (s.algorithmStartedAt || now))
    : agoAt(s.completedAt || s.phaseStartedAt || s.algorithmStartedAt, now);
  const ask =
    !s.tracked && s.rawTask && !s.taskDescription.toLowerCase().startsWith(s.rawTask.toLowerCase().slice(0, 24)) ? s.rawTask : null;
  const quiet = !s.active;
  return (
    <button
      type="button"
      onClick={() => onPick(s.sessionId)}
      data-kanban-card={s.tracked ? "climb" : "session"}
      data-selected={highlighted ? "" : undefined}
      className="relative w-full text-left rounded-md pl-3.5 pr-2.5 py-2.5 transition-[background-color,box-shadow] duration-150 hover:brightness-110 focus-visible:outline-none"
      style={{
        background: `linear-gradient(135deg, ${tint(accent, quiet ? 5 : 10)}, ${tint(accent, quiet ? 1 : 3)} 70%)`,
        boxShadow: highlighted ? `inset 0 0 0 1.5px ${accent}, 0 0 18px ${tint(accent, 18)}` : `inset 0 0 0 1px ${tint(accent, quiet ? 14 : 24)}`,
      }}
    >
      <span
        aria-hidden
        data-card-edge
        className="absolute left-0 top-0 bottom-0 w-[3px] rounded-l-md"
        style={{ backgroundColor: accent, opacity: quiet ? 0.55 : 1 }}
      />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1.5 min-w-0">
        <StatePillView s={s} now={now} />
        <KindChip tracked={s.tracked} />
        {workCard !== undefined && (
          <span
            role="link"
            tabIndex={0}
            title="Open this session's card on the Work board"
            onClick={openWorkCard(workCard)}
            onKeyDown={openWorkCard(workCard)}
            className="inline-flex items-center whitespace-nowrap rounded-sm px-1.5 py-px text-[12px] font-mono text-halo shrink-0 cursor-pointer hover:bg-surface-3"
            style={{ boxShadow: `inset 0 0 0 1px ${tint(accent, 40)}` }}
          >
            card #{workCard}
          </span>
        )}
        {rework && (
          <span className="text-[12px] font-mono text-warn whitespace-nowrap shrink-0" title={`Iteration ${s.iteration}`}>
            ×{s.iteration}
          </span>
        )}
        {p && p.failed > 0 && (
          <span className="text-[12px] font-semibold text-flare whitespace-nowrap shrink-0" title="Criteria that failed verification">
            {p.failed} failed
          </span>
        )}
        <span className="text-[12px] font-mono text-pewter ml-auto whitespace-nowrap shrink-0">{when}</span>
      </div>

      <p className={`text-[13.5px] font-medium leading-snug line-clamp-2 mb-2 ${quiet ? "text-bone" : "text-halo"}`} data-sensitive>
        {s.taskDescription}
      </p>

      {p ? (
        <div className="flex items-center gap-2.5 mb-2 min-w-0">
          <ProgressRing p={p} accent={accent} live={s.active} />
          <div className="flex-1 min-w-0 space-y-1">
            <div className="flex items-baseline gap-1.5 min-w-0 whitespace-nowrap">
              <span className="font-mono text-[13px] text-halo">
                {p.done}/{p.total}
              </span>
              <span className="text-[12px] text-pewter">criteria</span>
              {delta && (
                <span className="ml-auto font-mono text-[12px] text-warn truncate" title="ISC movement, last hour">
                  {delta}
                </span>
              )}
            </div>
            <ActivityLine s={s} accent={accent} now={now} />
          </div>
        </div>
      ) : (
        <>
          {s.tracked && s.intent && (
            <p className="text-[12px] leading-snug text-ash line-clamp-2 mb-1.5" data-sensitive>
              <span className="text-pewter">Goal </span>
              {s.intent}
            </p>
          )}
          {ask && (
            <p className="text-[12px] leading-snug text-pewter line-clamp-2 mb-1.5" data-sensitive>
              “{ask}”
            </p>
          )}
          <div className="mb-1.5">
            <ActivityLine s={s} accent={accent} now={now} />
          </div>
        </>
      )}

      <AgentMarks marks={marks} />

      {fresh?.lastTool && (
        <div className="mt-1.5 flex items-center gap-1.5 text-[12px] font-mono text-pewter min-w-0" title={`Last tool call ${agoAt(fresh.lastTs, now)}`}>
          <span className="text-hand" aria-hidden>
            ⌘
          </span>
          <span className="truncate">{fresh.lastTool}</span>
          <span className="opacity-70 whitespace-nowrap shrink-0">{agoAt(fresh.lastTs, now)}</span>
        </div>
      )}
    </button>
  );
}

// ─── Lanes ───

export interface KanbanLanesProps {
  lanes: LaneData[];
  highlightId: string | null;
  onPick: (sessionId: string) => void;
  /** The ?wall=lanes embed: the lanes fill the viewport and scroll inside themselves. */
  lanesWall?: boolean;
  links?: Record<string, number>;
  models?: ModelIndex;
  now: number;
}

function LaneHead({ lane }: { lane: LaneData }) {
  const live = lane.items.filter((s) => s.active).length;
  return (
    <div
      data-lane-head
      className="px-2 py-2 flex items-center gap-2 border-t-2 rounded-t-sm"
      style={{ borderTopColor: lane.accent, background: `linear-gradient(180deg, ${tint(lane.accent, 14)}, transparent)` }}
    >
      <span className="text-[14px] leading-none shrink-0" style={glyph(lane.accent)} aria-hidden>
        {lane.icon}
      </span>
      <span className="text-[14px] font-bold text-halo whitespace-nowrap truncate">{lane.label}</span>
      {live > 0 && <span className="text-[12px] font-semibold text-hand whitespace-nowrap shrink-0">{live} live</span>}
      <span
        data-lane-count={lane.items.length}
        className="ml-auto text-[12px] font-mono font-semibold rounded-full px-1.5 min-w-[22px] text-center shrink-0"
        style={{ color: lane.accent, backgroundColor: tint(lane.accent, 16) }}
      >
        {lane.items.length}
      </span>
    </div>
  );
}

/** An empty column folded to a rail: its accent, its glyph, a 0 and its name, standing on end from md up. */
function LaneRail({ lane }: { lane: LaneData }) {
  return (
    <div
      data-rail
      title={`${lane.label}: no runs`}
      className="flex md:flex-col items-center gap-2 px-2 py-1.5 md:px-0 md:py-2 border-t-2 rounded-t-sm md:h-full"
      style={{ borderTopColor: tint(lane.accent, 70), background: `linear-gradient(180deg, ${tint(lane.accent, 9)}, transparent 60%)` }}
    >
      <span className="text-[14px] leading-none shrink-0" style={glyph(tint(lane.accent, 80))} aria-hidden>
        {lane.icon}
      </span>
      <span data-lane-count={0} className="text-[12px] font-mono font-semibold shrink-0" style={{ color: lane.accent }}>
        0
      </span>
      <span className="text-[13px] font-semibold text-ash whitespace-nowrap md:[writing-mode:vertical-rl]">{lane.label}</span>
    </div>
  );
}

export function KanbanLanes({ lanes, highlightId, onPick, lanesWall = false, links = {}, models = EMPTY_MODELS, now }: KanbanLanesProps) {
  const template = laneTemplate(lanes);
  return (
    <div
      data-kanban
      className={`grid grid-cols-1 gap-x-2 gap-y-4 md:gap-y-2 p-3 md:[grid-template-columns:var(--lane-cols)] ${lanesWall ? "md:flex-1 md:min-h-0" : ""}`}
      style={{ ["--lane-cols" as string]: template } as CSSProperties}
    >
      {lanes.map((lane) => {
        const empty = lane.items.length === 0 && template.includes("px");
        return (
          <div
            key={lane.lc}
            data-lane={lane.lc}
            className={lanesWall ? "min-w-0 min-h-0 flex flex-col" : "min-w-0"}
            style={{ ["--accent" as string]: lane.accent } as CSSProperties}
          >
            {empty ? (
              <LaneRail lane={lane} />
            ) : (
              <>
                <LaneHead lane={lane} />
                <div
                  data-lane-cards
                  className={
                    lanesWall
                      ? "pt-2 px-0.5 space-y-2 flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
                      : "pt-2 px-0.5 pb-1 space-y-2 md:min-h-[max(384px,58vh)] max-h-[max(780px,58vh)] overflow-y-auto overflow-x-hidden"
                  }
                >
                  {lane.items.map((s) => (
                    <KanbanCard
                      key={s.sessionId}
                      s={s}
                      accent={lane.accent}
                      highlighted={highlightId === s.sessionId}
                      onPick={onPick}
                      workCard={links[s.sessionId]}
                      models={models}
                      now={now}
                    />
                  ))}
                  {lane.items.length === 0 && <div className="text-[12px] text-pewter italic px-1 py-2">—</div>}
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}
