"use client";

import { useMemo, useState, type CSSProperties } from "react";
import { useApi } from "@/lib/api";
import { own } from "@/lib/samples";
import { selectAgents, useAgentsSelection } from "@/lib/agents-selection";
import { AnimatePresence, motion } from "framer-motion";
import { useAlgorithmState } from "@/hooks/useAlgorithmState";
import type { AlgorithmState, AlgorithmCriterion } from "@/types/algorithm";
import type { EventActor } from "@/lib/activity-attribution";
import { deriveLifecycle, LIFECYCLE_META, formatElapsed, formatAgo, type Lifecycle } from "@/lib/lifecycle";
import { ACTIVITY_FRESH_MS, ACTIVITY_LABEL, deltaText, laneColumns, modelIndex } from "./kanban-model";
import { KanbanLanes, KindChip, markModel } from "./kanban-board";
import { VendorMark } from "@/components/ui/VendorMark";
import ClimbChart from "./ClimbChart";
import { fmtClock } from "@/lib/time";
import QuickPulseStrip from "./QuickPulseStrip";
import EmptyStateGuide from "@/components/EmptyStateGuide";
import SampleMark from "@/components/SampleMark";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  CheckCircle2,
  ChevronRight,
  Circle,
  Clock,
  Columns3,
  List,
  Loader2,
  Mountain,
  RotateCcw,
  Shield,
  Terminal,
  Target,
  XCircle,
} from "lucide-react";

// ─── WorkBoard — tracked climbs + untracked sessions ───
//
// Replaces UnifiedWorkDashboard (2026-07-14 redesign). No modes, no effort
// tiers, no phase stations. Two kinds of rows:
//   TRACKED  — an ISA backs the session: criteria, evidence, the climb.
//   UNTRACKED — a live session with no ISA: liveness + what it's doing.
// Lifecycle is derived from data (lib/lifecycle.ts), never declared.

type BoardFilter = "all" | "tracked" | "untracked";

const FILTERS: { value: BoardFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "tracked", label: "Climbs" },
  { value: "untracked", label: "Sessions" },
];

// ─── ISA badge — marks a tracked run, carries the ISC count ───

export { claimCounts } from "@/lib/claim-counts";
import { claimCounts } from "@/lib/claim-counts";

// ─── Activity chip — what the tool stream says the run is doing RIGHT NOW ───
//
// Second axis on top of the lifecycle lane (2026-07-22): the lane is the macro
// state from ISA data; this chip is the live state derived server-side from
// tool-activity.jsonl. Shown only while fresh (< 5 min since last tool call).

// Halo: the chip is a status word, so it takes no series colour (ACTIVITY_LABEL, kanban-model.ts). Its bead is
// chartreuse because the chip shows only while the run is working this minute (now); the word is bone.

// Halo tone per run state. The ascent table's own colours are terminal-tab colours (a blue-to-green ramp),
// not Halo ones, so the board maps each state to its Halo role: in-flight states are the instrument
// (halo), Traverse is body text (bone), a finished Cairn is quiet ash (never green), Camped is pewter.
function laneTone(lc: Lifecycle): string {
  switch (lc) {
    case "marking":
    case "ascending":
    case "anchoring":
      return "var(--halo)";
    case "traverse":
      return "var(--bone)";
    case "cairn":
      return "var(--ash)";
    default:
      return "var(--pewter)";
  }
}

/** An ascent emoji drawn as a one-colour silhouette (ash by default): the glyph stays, its own colours go. */
function glyphStyle(tone = "var(--ash)"): CSSProperties {
  return { color: "transparent", textShadow: `0 0 0 ${tone}` };
}

function ActivityChip({ s, size = "sm" }: { s: AlgorithmState; size?: "sm" | "xs" }) {
  const a = s.activity;
  if (!s.active || !a?.state || !a.lastTs || Date.now() - a.lastTs > ACTIVITY_FRESH_MS) return null;
  // A completed run is closed — residual tool calls in the same terminal are
  // post-run chatter, not run work. Done cards never advertise live activity.
  // A run in the learn wrap-up (phase not yet COMPLETE) keeps the chip: wrap-up
  // is real work. (Was "Summit keeps the chip" — summit folded into cairn 2026-07-30.)
  if (s.currentPhase === "COMPLETE") return null;
  const meta = { label: ACTIVITY_LABEL[a.state] };
  return (
    <span
      // Halo Pill: a bead and a word, no capsule.
      className={`inline-flex items-center gap-1.5 shrink-0 font-semibold text-bone ${size === "sm" ? "text-[12.5px]" : "text-[12px]"}`}
      title={a.lastTool ? `${meta.label} — last tool ${a.lastTool} ${formatAgo(a.lastTs)}` : meta.label}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-hand" />
      {meta.label}
      {size === "sm" && a.lastTool && <span className="opacity-60 font-mono">{a.lastTool}</span>}
    </span>
  );
}

function ISABadge({ s, size = "sm" }: { s: AlgorithmState; size?: "sm" | "xs" }) {
  if (!s.tracked) return <KindChip tracked={false} />;
  const { done, total } = claimCounts(s);
  return (
    <span
      // Halo Pill: icon, word and a mono count, no capsule.
      className={`inline-flex items-center gap-1 text-halo shrink-0 whitespace-nowrap ${size === "sm" ? "text-[12.5px]" : "text-[12px]"} font-semibold`}
      title={`ISA-tracked — ${done}/${total} criteria verified`}
    >
      <Mountain className={size === "sm" ? "w-3 h-3" : "w-2.5 h-2.5"} />
      ISA{total > 0 ? <span className="font-mono"> {done}/{total}</span> : ""}
    </span>
  );
}

// ─── Criteria Kanban — columns are criterion STATES, the thing that actually moves ───
//
// The old kanban's columns were phases (retired — nothing walked them). These
// columns are real: every card sits where its verification status puts it,
// and cards migrate left→right as evidence lands.

const CLAIM_COLUMNS: {
  key: string;
  label: string;
  color: string;
  match: (c: AlgorithmCriterion) => boolean;
}[] = [
  // "In progress" column removed 2026-07-22: no writer has ever emitted
  // in_progress (parser is pending|completed) — the column was permanently empty.
  // Halo: open claims are the instrument (halo), verified ones are quiet (ash), failed ones flare.
  { key: "open", label: "Open", color: "var(--halo)", match: (c) => c.status !== "completed" && c.status !== "failed" },
  { key: "verified", label: "Verified", color: "var(--ash)", match: (c) => c.status === "completed" },
];

function splitEvidence(c: AlgorithmCriterion): [string, string] {
  const m = c.description.match(/^([\s\S]*?)(?:\s*\*{0,2}Evidence:?\*{0,2}\s*)([\s\S]+)$/i);
  if (m) return [m[1].trim(), m[2].trim()];
  return [c.description, c.evidence || ""];
}

function ClaimsKanban({ s }: { s: AlgorithmState }) {
  const claims = s.criteria.filter((c) => c.type !== "anti-criterion");
  if (claims.length === 0) return null;
  const failed = claims.filter((c) => c.status === "failed");
  const cols = [
    ...CLAIM_COLUMNS,
    ...(failed.length > 0
      ? [{ key: "failed", label: "Failed", color: "var(--flare)", match: (c: AlgorithmCriterion) => c.status === "failed" }]
      : []),
  ];

  return (
    <div
      className="grid grid-cols-1 gap-2 sm:[grid-template-columns:repeat(var(--cols),minmax(0,1fr))]"
      style={{ ["--cols" as string]: cols.length } as CSSProperties}
    >
      {cols.map((col) => {
        const cards = claims.filter(col.match);
        return (
          <div key={col.key} className="border-t border-line-2 min-h-[80px]">
            <div
              className="px-2.5 py-1.5 flex items-center gap-1.5 border-b border-line-1"
              style={{ color: col.color }}
            >
              <span className="w-1.5 h-1.5 rounded-full" style={{ backgroundColor: col.color }} />
              <span className="text-[12px] font-semibold">{col.label}</span>
              <span className="text-[12px] font-mono ml-auto opacity-60">{cards.length}</span>
            </div>
            <div className="p-1.5 space-y-1.5">
              {cards.map((c) => {
                const [claimText, evidenceText] = splitEvidence(c);
                return (
                  <div
                    key={c.id}
                    className="px-2 py-1.5 border-b border-line-1"
                    title={evidenceText ? `${claimText}\n\nEvidence: ${evidenceText}` : claimText}
                    data-sensitive
                  >
                    <div className="text-[12px] font-mono mb-0.5" style={{ color: `${col.color}99` }}>
                      {c.id}
                    </div>
                    <p className="text-[13px] font-medium leading-snug text-bone line-clamp-3">{claimText}</p>
                    {col.key === "verified" && evidenceText && (
                      <p className="text-[12px] leading-snug text-pewter line-clamp-2 mt-1">
                        <span className="text-ok">✓ </span>
                        {evidenceText}
                      </p>
                    )}
                  </div>
                );
              })}
              {cards.length === 0 && <div className="text-[12px] text-pewter italic px-1 py-2">—</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── Criterion row (expanded view) ───

function ClaimRow({ c }: { c: AlgorithmCriterion }) {
  const isAnti = c.type === "anti-criterion";
  const icon =
    c.status === "completed" ? (
      <CheckCircle2 className="w-3.5 h-3.5 text-ok shrink-0 mt-0.5" />
    ) : c.status === "failed" ? (
      <XCircle className="w-3.5 h-3.5 text-flare shrink-0 mt-0.5" />
    ) : (
      <Circle className="w-3.5 h-3.5 text-pewter shrink-0 mt-0.5" />
    );

  // Evidence is embedded in descriptions as "Evidence: …" — split it out so
  // the criterion reads clean and the proof reads quiet.
  const [claimText, evidenceText] = useMemo(() => {
    const m = c.description.match(/^([\s\S]*?)(?:\s*\*{0,2}Evidence:?\*{0,2}\s*)([\s\S]+)$/i);
    if (m) return [m[1].trim(), m[2].trim()];
    return [c.description, c.evidence || ""];
  }, [c.description, c.evidence]);

  return (
    <div className={`flex items-start gap-2 px-3 py-1.5 rounded ${isAnti ? "" : ""}`} data-sensitive>
      {isAnti ? <Shield className="w-3.5 h-3.5 text-ash shrink-0 mt-0.5" /> : icon}
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2">
          <span className="text-[13px] font-mono text-pewter shrink-0">{c.id}</span>
          {isAnti && <span className="text-[12px] text-ash shrink-0">guardrail</span>}
        </div>
        <p className={`text-[14px] leading-snug ${c.status === "completed" ? "text-ash" : "text-halo"}`}>{claimText}</p>
        {evidenceText && c.status === "completed" && (
          <p className="text-[13px] text-pewter leading-snug mt-0.5 line-clamp-2">
            <span className="text-ok">evidence</span> {evidenceText}
          </p>
        )}
      </div>
    </div>
  );
}

// ─── Expanded view for an untracked session ───
//
// Everything work.json knows about a session with no ISA: the opening ask,
// timing, liveness. Every card must open into whatever we do know.

export function SessionExpanded({ s, bare = false }: { s: AlgorithmState; bare?: boolean }) {
  // bare: plain always-open panel for the spotlight — see ClimbExpanded.
  const Wrapper = bare ? "div" : motion.div;
  const motionProps = bare
    ? {}
    : {
        initial: { height: 0, opacity: 0 },
        animate: { height: "auto", opacity: 1 },
        exit: { height: 0, opacity: 0 },
        transition: { duration: 0.18, ease: "easeInOut" },
      };
  return (
    <Wrapper
      {...(motionProps as object)}
      className="overflow-hidden border-b border-line-1"
    >
      <div className="px-5 py-4 space-y-3">
        {s.rawTask && (
          <div>
            <div className="text-[12px] font-semibold text-pewter mb-1">Opening ask</div>
            <p className="text-[14px] text-halo leading-relaxed" data-sensitive>“{s.rawTask}”</p>
          </div>
        )}
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-ash">
          <span>
            <span className="text-pewter">started </span>
            {fmtClock(s.algorithmStartedAt)}
            {/* public issue #2663 / PR #2664, @rfdiazpr: a closed session stops saying "running" and its time stops growing */}
            {s.active ? (
              <>
                <span className="text-pewter"> · running </span>
                {formatElapsed(Date.now() - (s.algorithmStartedAt || Date.now()))}
              </>
            ) : s.currentPhase === "COMPLETE" && s.completedAt ? (
              <>
                <span className="text-pewter"> · ended after </span>
                {formatElapsed(s.completedAt - s.algorithmStartedAt)}
              </>
            ) : (
              <span className="text-pewter"> · not active, end not recorded</span>
            )}
          </span>
          <span>
            <span className="text-pewter">last activity </span>
            {formatAgo(s.phaseStartedAt || s.algorithmStartedAt)}
          </span>
          {s.sessionUUID && (
            <span className="font-mono text-[12px] text-pewter self-center">{s.sessionUUID.slice(0, 8)}</span>
          )}
        </div>
        <p className="text-[12px] text-pewter leading-snug">
          Untracked session — no ISA, so no criteria, no climb. If this becomes real work, the run writes an ISA and
          this card graduates to a tracked climb automatically.
        </p>
      </div>
    </Wrapper>
  );
}

// ─── Expanded view for a tracked run ───

export function ClimbExpanded({ s, bare = false }: { s: AlgorithmState; bare?: boolean }) {
  const claims = s.criteria.filter((c) => c.type !== "anti-criterion");
  const guards = s.criteria.filter((c) => c.type === "anti-criterion");
  // bare: render as a plain always-open panel (the spotlight). The 0→auto
  // height animation is for the list-view expander; as a persistent pane it
  // can wedge at collapsed height (observed 2026-07-22: 40px spotlight).
  const Wrapper = bare ? "div" : motion.div;
  const motionProps = bare
    ? {}
    : {
        initial: { height: 0, opacity: 0 },
        animate: { height: "auto", opacity: 1 },
        exit: { height: 0, opacity: 0 },
        transition: { duration: 0.18, ease: "easeInOut" },
      };
  return (
    <Wrapper
      {...(motionProps as object)}
      className="overflow-hidden border-b border-line-1"
    >
      <div className="px-5 py-4 space-y-4">
        {((s.climb?.length ?? 0) > 0 || (s.activity?.ribbon?.length ?? 0) > 0) && (
          <div className="border-t border-line-1 pt-3">
            <ClimbChart state={s} variant="full" />
          </div>
        )}

        {s.intent && !s.criteria.length && (
          <p className="text-[14px] text-ash leading-relaxed" data-sensitive>{s.intent}</p>
        )}

        {claims.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mb-1.5">
              <Target className="w-3.5 h-3.5 text-pewter" />
              <span className="text-[12.5px] font-semibold text-ash whitespace-nowrap">
                Criteria {claimCounts(s).done}/{claimCounts(s).total}
              </span>
              {s.iscDeltas && (s.iscDeltas.addedTotal > 0 || s.iscDeltas.closedTotal > 0) && (
                <span className="text-[12px] font-mono text-pewter whitespace-nowrap">
                  {s.iscDeltas.addedTotal} added · {s.iscDeltas.closedTotal} closed
                  {deltaText(s) && <span className="text-warn"> · {deltaText(s)}</span>}
                </span>
              )}
            </div>
            <ClaimsKanban s={s} />
          </div>
        )}

        {guards.length > 0 && (
          <div className="space-y-1">
            <div className="flex items-center gap-2 mb-1.5">
              <Shield className="w-3.5 h-3.5 text-ash" />
              <span className="text-[12.5px] font-semibold text-ash">Guardrails</span>
            </div>
            {guards.map((c) => (
              <ClaimRow key={c.id} c={c} />
            ))}
          </div>
        )}

        {s.criteriaParseWarning && (
          <p className="text-[13px] text-warn">
            ISA criteria could not be parsed ({s.criteriaParseWarning}) — showing frontmatter progress only.
          </p>
        )}

        {((s.agents?.length ?? 0) > 0 || !!s.model) && (
          // The crew with each one's model and its maker's mark (F41 ISC-786, ISC-792); "unknown" when no record names it.
          <div className="flex flex-wrap gap-1.5">
            {s.model && (
              <span
                className={`inline-flex items-center gap-1.5 text-[12px] px-2 py-0.5 rounded-sm border ${s.active ? "text-hand border-[color:var(--hand)]" : "text-pewter border-line-1"}`}
                title="The session itself"
              >
                lead
                <VendorMark model={s.model} size={14} />
                <span className="font-mono">{markModel({ model: s.model })}</span>
              </span>
            )}
            {(s.agents ?? []).map((a, i) => (
              <span
                key={i}
                className={`inline-flex items-center gap-1.5 text-[12px] px-2 py-0.5 rounded-sm border ${
                  a.status === "active"
                    ? "text-hand border-[color:var(--hand)]"
                    : "text-pewter border-line-1"
                }`}
                title={`${a.task || a.name}\n${a.agentType}`}
                data-sensitive
              >
                ⬡ {a.name.split("::").pop()}
                <VendorMark model={a.model ?? null} size={14} />
                <span className="font-mono">{markModel({ model: a.model ?? null })}</span>
              </span>
            ))}
          </div>
        )}
      </div>
    </Wrapper>
  );
}

// ─── One board row ───

function BoardRow({
  s,
  expanded,
  onToggle,
}: {
  s: AlgorithmState;
  expanded: boolean;
  onToggle: () => void;
}) {
  const lc = deriveLifecycle(s);
  const meta = LIFECYCLE_META[lc];
  const tone = laneTone(lc);
  const rework = (s.iteration ?? 1) > 1;
  const elapsed = s.active
    ? formatElapsed(Date.now() - (s.algorithmStartedAt || Date.now()))
    : formatAgo(s.completedAt || s.phaseStartedAt || s.algorithmStartedAt);
  const expandable = s.tracked
    ? s.criteria.length > 0 || (s.climb?.length ?? 0) > 0 || !!s.intent
    : !!s.rawTask;

  return (
    <>
      <button
        type="button"
        onClick={expandable ? onToggle : undefined}
        className={`w-full flex items-center gap-3 px-4 py-2.5 border-b border-line-1 text-left transition-colors ${
          expandable ? "hover:bg-surface-3 cursor-pointer" : "cursor-default"
        }`}
      >
        {/* liveness dot */}
        <span
          className={`w-2 h-2 rounded-full shrink-0 ${s.active ? "ring-1 ring-[color:var(--hand)] ring-offset-1 ring-offset-[color:var(--midnight)]" : ""}`}
          style={{ backgroundColor: tone, opacity: meta.dim ? 0.5 : 1 }}
        />

        {/* lifecycle pill */}
        <span
          className="text-[12.5px] font-semibold px-2 py-0.5 rounded-sm shrink-0 border"
          style={{
            color: tone,
            borderColor: `${tone}30`,

            opacity: meta.dim ? 0.7 : 1,
          }}
        >
          {meta.label}
        </span>

        {/* title */}
        <span className={`text-[14px] truncate flex-1 ${s.active ? "text-halo" : "text-ash"}`} data-sensitive>
          {s.taskDescription}
        </span>

        {/* live activity — what the tool stream says is happening */}
        <ActivityChip s={s} />

        {/* ISA badge — tracked rows announce themselves */}
        <ISABadge s={s} />

        {/* rework badge */}
        {rework && (
          <span className="flex items-center gap-1 text-warn shrink-0" title={`Iteration ${s.iteration}`}>
            <RotateCcw className="w-3.5 h-3.5" />
            <span className="text-[12px] font-mono">×{s.iteration}</span>
          </span>
        )}

        {/* climb sparkline for tracked rows */}
        {s.tracked && s.progress.total > 0 && <ClimbChart state={s} variant="mini" />}

        {/* untracked: what it's doing — only when it adds information beyond the title */}
        {!s.tracked &&
          s.rawTask &&
          !s.taskDescription.toLowerCase().startsWith(s.rawTask.toLowerCase().slice(0, 24)) &&
          !s.rawTask.toLowerCase().startsWith(s.taskDescription.toLowerCase().slice(0, 24)) && (
            <span className="text-[13px] text-pewter truncate max-w-[280px] shrink-0" data-sensitive>{s.rawTask}</span>
          )}

        <span className="text-[13px] font-mono text-pewter shrink-0 w-16 text-right">{elapsed}</span>

        {expandable && (
          <ChevronRight
            className={`w-4 h-4 text-pewter shrink-0 transition-transform ${expanded ? "rotate-90" : ""}`}
          />
        )}
      </button>
      <AnimatePresence initial={false}>
        {expanded && expandable && (s.tracked ? <ClimbExpanded s={s} /> : <SessionExpanded s={s} />)}
      </AnimatePresence>
    </>
  );
}

// ─── Board Kanban — lifecycle lanes, sessions as cards ───
//
// Lanes are DERIVED states (lib/lifecycle.ts), so a card's lane is always
// true: it sits where its data puts it. Click a card to expand its detail
// below the lanes.

// Live sessions lead the board (2026-07-15): most real-time activity is
// untracked quick work, and burying it in the last lane made an active
// morning read as a dead board.
//
// 2026-07-22 hill-climb lanes (6-state fold 2026-07-30): the in-flight middle (Ascending/
// Verifying) derives from the live tool stream, so cards migrate as the work's
// character changes — the old Scoping/Climbing/Learning trio was static by
// construction (see lib/lifecycle.ts). Left→right is the arc of a run.
// Lane glyphs are the ascent-table emoji (LIFECYCLE_META.icon) — the EXACT
// glyph the terminal tab, status line, and ISA mirror show. The old
// local lucide "twin" map drifted from the table by construction and was
// removed — an icon change in
// ascent.ts now propagates here with no board edit.

// Lane membership is TABLE POLICY (ascent.ts `board` field), resolved in kanban-model.ts (LANE_STATES), never a
// list spelled here. Columns are STATIC: every run state is a column; an empty one folds to
// a rail (F41 ISC-788) but still shows its name and its 0. The lanes and cards themselves are kanban-board.tsx
// (F41 ISC-786, ISC-787): hook-free, so this component owns the polling and passes the data in.

// A dispatcher-started session links back to its card on /work (Work ISA ISC-78); the map comes from the work-board
// Replay stream. Models come from the actors /api/events/recent already serves (the Activity tab's own read).
type EventsBody = { actors?: Record<string, EventActor> } | unknown[];

// Wall mode (2026-09-10, Pulse Dashboard): "lanes" fills its viewport with the six
// lanes and no spotlight; "spotlight" renders only the spotlight panel, full height.
// Both are the same board, sliced for an embedder that owns the surrounding layout.
export type BoardWall = "lanes" | "spotlight";

function BoardKanban({
  sessions,
  selectedId,
  onSelect,
  wall,
}: {
  sessions: AlgorithmState[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  wall?: BoardWall;
}) {
  // Camped is tracked-only by construction (deriveLifecycle); untracked
  // quiet rows land in "idle", which the table marks 'hidden'.
  const lanes = useMemo(() => laneColumns(sessions), [sessions]);
  const { data: linkData } = useApi<{ sessionToCard?: Record<string, number> }>("/api/work/links", { refetchInterval: 60_000, retry: false });
  // The Kanban cards are the reader's own runs: a sampled Activity answer lends them no models (Pulse ISA F67, ISC-1326).
  const events = own(useApi<EventsBody>("/api/events/recent", { refetchInterval: 30_000, retry: false }).data);
  const models = useMemo(() => modelIndex(Array.isArray(events) ? null : events?.actors), [events]);

  const selected = sessions.find((s) => s.sessionId === selectedId) || null;

  // The detail panel sits ABOVE the lanes and is always populated, spotlighting one active task
  // Manual selection wins; otherwise auto-spotlight the most recently active
  // tracked run so the climb visualization is live by default.
  const autoSpotlight =
    sessions
      .filter((s) => s.tracked && s.active && deriveLifecycle(s) !== "cairn")
      .sort((a, b) => (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0))[0] || null;
  const displayed = selected || autoSpotlight;

  if (wall === "spotlight") {
    return (
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden" data-board="spotlight">
        {displayed ? (
          <div className="flex-1 min-h-0 overflow-y-auto">
            <div className="px-4 py-2 flex items-center gap-2 bg-[color:color-mix(in_srgb,var(--midnight)_94%,transparent)] border-b border-line-1 sticky top-0 backdrop-blur-sm z-10">
              <span className={`w-2 h-2 rounded-full shrink-0 ${displayed.active ? "bg-hand" : "bg-pewter"}`} />
              <ISABadge s={displayed} />
              <span className="text-[14px] text-halo truncate">{displayed.taskDescription}</span>
              {!selected && (
                <span className="text-[12px] text-hand ml-auto shrink-0">live spotlight</span>
              )}
            </div>
            {displayed.tracked ? <ClimbExpanded s={displayed} bare /> : <SessionExpanded s={displayed} bare />}
          </div>
        ) : (
          <div className="flex-1 flex items-center justify-center text-pewter text-[14px]">No active climb to spotlight.</div>
        )}
      </div>
    );
  }

  const lanesWall = wall === "lanes";

  return (
    // ONE scroll container (2026-07-28): the lanes are the highlight and own
    // the viewport. The spotlight rides the viewport bottom via sticky (still
    // never below the fold — the 2026-07-22 rule holds). The Done list is the
    // LOWEST block on the page, past the spotlight — scroll to reach it, and
    // it never steals height from the columns.
    <div className={lanesWall ? "flex-1 min-h-0 flex flex-col overflow-y-auto md:overflow-hidden" : "flex-1 min-h-0 overflow-y-auto"} data-board={lanesWall ? "lanes" : "board"}>
      {/* All lanes fit the viewport width with no horizontal scroll: a column with cards takes minmax(0,1fr), an empty
          one a 44 px rail. Phone (< md): the lanes stack as one column, so six lanes never crush into slivers at 390. */}
      <KanbanLanes
        lanes={lanes}
        highlightId={displayed?.sessionId ?? null}
        onPick={(id) => onSelect(selectedId === id ? null : id)}
        lanesWall={lanesWall}
        links={linkData?.sessionToCard ?? {}}
        models={models}
        now={Date.now()}
      />

      {/* Spotlight — the selected (or auto-selected active) run's expanded
          detail. Sticky bottom: rides the viewport while the lanes scroll,
          never below the fold. Auto-populates with the most recent active
          tracked run. */}
      {displayed && !lanesWall && (
        // sticky bottom: the live area rides the viewport — never below the
        // fold no matter the screen height or scroll position. Opaque ground
        // so lanes don't bleed through while scrolling behind it.
        // Half height (21vh): the lanes take the space.
        // Halo: a hairline section, not a box: a rule on top with one lit tick at its start, no rim, no
        // rounding, no glass. The room's deepest tone sits under it only so lanes scrolling behind stay hidden.
        <div className="relative mx-3 shrink-0 sticky bottom-0 z-20 border-t border-line-2 bg-[color:color-mix(in_srgb,var(--midnight)_94%,transparent)] backdrop-blur-sm max-h-[21vh] overflow-y-auto">
          <span aria-hidden className="absolute left-0 top-0 w-[2px] h-[9px] bg-halo opacity-80" />
          <div className="px-4 py-2 flex items-center gap-2 bg-[color:color-mix(in_srgb,var(--midnight)_94%,transparent)] sticky top-0">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${displayed.active ? "bg-hand" : "bg-pewter"}`}
            />
            <ISABadge s={displayed} />
            <span className="text-[14px] text-halo truncate">{displayed.taskDescription}</span>
            {!selected && (
              <span className="text-[12px] text-hand ml-auto shrink-0">
                live spotlight
              </span>
            )}
          </div>
          {displayed.tracked ? <ClimbExpanded s={displayed} bare /> : <SessionExpanded s={displayed} bare />}
        </div>
      )}

      {/* The separate Done/cairn ledger is GONE: columns
          are static and cairn is a real column like every other state. */}
    </div>
  );
}

// ─── Section header ───

function SectionHeader({
  icon,
  label,
  count,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  count: number;
  tone: string;
}) {
  return (
    <div className="px-4 py-1.5 flex items-center gap-2 border-b border-line-1">
      {icon}
      <span className="text-[15.5px] font-bold" style={{ color: tone }}>
        {label}
      </span>
      <span className="text-[12.5px] text-pewter ml-auto font-mono">{count}</span>
    </div>
  );
}

// ─── Toolbar: filters, the criteria count, the List/Kanban switch ───
//
// One row from sm up (filters left, count and switch right). On a phone it wraps into two clean rows (F41 ISC-796):
// the filters and the switch share the first, the count takes the whole second; every piece is one unbroken line,
// so the counts stay together and the switch keeps its spacing.

export interface ToolbarTotals {
  done: number;
  total: number;
  added1h: number;
  closed1h: number;
}

export function BoardToolbar({
  filter,
  onFilter,
  totals,
  view,
  onView,
  showSwitch,
}: {
  filter: BoardFilter;
  onFilter: (f: BoardFilter) => void;
  totals: ToolbarTotals;
  view: "list" | "kanban";
  onView: (v: "list" | "kanban") => void;
  showSwitch: boolean;
}) {
  const { done, total, added1h, closed1h } = totals;
  return (
    <div data-board-toolbar className="px-4 py-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-line-1 min-w-0">
      <div className="flex items-end gap-4 shrink-0">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            onClick={() => onFilter(f.value)}
            className={`-mb-px pb-1 pt-0.5 text-[13.5px] font-semibold whitespace-nowrap transition-colors border-b-2 ${
              filter === f.value
                ? "text-hand font-bold border-[color:var(--hand)]"
                : "text-ash hover:text-halo border-transparent"
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {total > 0 && (
        <div
          data-toolbar-criteria
          className="order-last basis-full sm:order-none sm:basis-auto sm:ml-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12.5px] min-w-0"
        >
          <span className="inline-flex items-center gap-2 whitespace-nowrap">
            <Target className="w-3.5 h-3.5 text-pewter shrink-0" />
            <span className="text-pewter">Criteria</span>
            <span className="font-mono text-halo">
              {done}/{total}
            </span>
          </span>
          {(added1h > 0 || closed1h > 0) && (
            <span className="font-mono text-warn whitespace-nowrap" title="ISC movement across active climbs, last hour">
              {added1h > 0 && `+${added1h}`}
              {added1h > 0 && closed1h > 0 && " · "}
              {closed1h > 0 && `✓${closed1h}`}
            </span>
          )}
        </div>
      )}

      {showSwitch && (
        <div data-view-switch className={`flex items-center gap-4 shrink-0 ml-auto ${total > 0 ? "sm:ml-0" : ""}`}>
          <button
            onClick={() => onView("list")}
            className={`pb-1 flex items-center gap-1 whitespace-nowrap text-[12.5px] border-b-2 transition-colors ${
              view === "list" ? "text-hand font-bold border-[color:var(--hand)]" : "border-transparent text-ash hover:text-halo"
            }`}
            title="List view"
          >
            <List className="w-3.5 h-3.5" /> List
          </button>
          <button
            onClick={() => onView("kanban")}
            className={`pb-1 flex items-center gap-1 whitespace-nowrap text-[12.5px] border-b-2 transition-colors ${
              view === "kanban" ? "text-hand font-bold border-[color:var(--hand)]" : "border-transparent text-ash hover:text-halo"
            }`}
            title="Kanban view — lifecycle lanes"
          >
            <Columns3 className="w-3.5 h-3.5" /> Kanban
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Main board ───

export default function WorkBoard({ wall }: { wall?: BoardWall } = {}) {
  const { algorithmStates, pulseStrip, isLoading, error: stateError, sample } = useAlgorithmState();
  const [filter, setFilter] = useState<BoardFilter>("all");
  // The picked card is the page's one selection (src/lib/agents-selection.ts): picking it here puts it on the
  // band above, and a row picked in the band's index opens here. A wall embed has no band, so it keeps its own.
  const shared = useAgentsSelection();
  const [wallId, setWallId] = useState<string | null>(null);
  const expandedId = wall ? wallId : shared?.kind === "run" ? shared.id : null;
  const setExpandedId = (id: string | null) => (wall ? setWallId(id) : selectAgents(id ? { kind: "run", id } : null));
  // Key bumped to v2 (2026-07-20): kanban is the default, and stale "list"
  // prefs saved under the old key must not override it.
  const [view, setView] = useState<"list" | "kanban">(() => {
    if (wall || typeof window === "undefined") return "kanban";
    return (localStorage.getItem("workboard-view-v2") as "list" | "kanban") || "kanban";
  });
  const switchView = (v: "list" | "kanban") => {
    setView(v);
    try {
      localStorage.setItem("workboard-view-v2", v);
    } catch {}
  };

  // Summarize satisfaction from the last 24 hours. Compute the cutoff inside the memo so it refreshes
  // when the rating data changes.
  const pulses = useMemo(() => {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const all = [...(pulseStrip ?? []), ...algorithmStates.flatMap((s) => s.ratings ?? [])];
    return all.filter((p) => p.timestamp > dayAgo).sort((a, b) => a.timestamp - b.timestamp);
  }, [algorithmStates, pulseStrip]);

  const { activeClimbs, liveSessions, resumable, doneList } = useMemo(() => {
    const byFilter = (s: AlgorithmState) =>
      filter === "all" ? true : filter === "tracked" ? s.tracked : !s.tracked;

    const visible = algorithmStates.filter(byFilter);
    const lcOf = (s: AlgorithmState) => deriveLifecycle(s);

    const activeClimbs = visible
      .filter((s) => s.tracked && s.active && lcOf(s) !== "cairn")
      .sort((a, b) => (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0));
    const liveSessions = visible
      .filter((s) => !s.tracked && s.active)
      .sort((a, b) => (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0));
    const resumable = visible
      .filter((s) => s.tracked && !s.active && lcOf(s) !== "cairn")
      .sort((a, b) => (b.phaseStartedAt || 0) - (a.phaseStartedAt || 0));
    // Un-windowed 2026-07-28 (was 24h): done is a list, the registry fold is
    // the retention bound — matches the kanban's Done section.
    const doneList = visible
      .filter((s) => lcOf(s) === "cairn")
      .sort((a, b) => (b.completedAt || b.phaseStartedAt || 0) - (a.completedAt || a.phaseStartedAt || 0));

    return { activeClimbs, liveSessions, resumable, doneList };
  }, [algorithmStates, filter]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full text-pewter">
        <Loader2 className="w-4 h-4 animate-spin mr-2" />
        <span className="text-[14px]">Loading work...</span>
      </div>
    );
  }

  const empty =
    activeClimbs.length + liveSessions.length + resumable.length + doneList.length === 0;

  // A read that failed is not an empty board: say so, and let the next poll replace it.
  if (stateError && algorithmStates.length === 0) {
    return (
      <div className="px-6 pt-5 text-[14px] font-semibold text-pewter">
        The work board could not be read just now ({stateError}). It tries again on its own.
      </div>
    );
  }

  if (empty && filter === "all") {
    return (
      <div className="px-6 pt-5">
        <EmptyStateGuide
          section="Work"
          description="Tracked runs land here as climbs — criteria closing on evidence until the summit. Untracked sessions show as live activity. Start work in any session and the board fills in."
          hideInterview
          daPromptExample="run the Algorithm on my next task"
        />
      </div>
    );
  }

  const totalDone = activeClimbs.reduce((n, s) => n + s.progress.done, 0);
  const totalClaims = activeClimbs.reduce((n, s) => n + s.progress.total, 0);
  // Aggregate ISC movement across active climbs — the live add/close pulse.
  const added1h = activeClimbs.reduce((n, s) => n + (s.iscDeltas?.added1h ?? 0), 0);
  const closed1h = activeClimbs.reduce((n, s) => n + (s.iscDeltas?.closed1h ?? 0), 0);

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden">
      {/* No work session has run here yet: the board is the shipped sample, under its mark (Pulse ISA F67, ISC-1325). */}
      {sample && (
        <div data-work-sample className="px-4 pt-3 pb-1 min-w-0">
          <SampleMark sample={sample} compact />
        </div>
      )}
      {!wall && <QuickPulseStrip pulses={pulses} />}

      {/* Summary + filter bar (hidden in spotlight wall: the embedder frames it) */}
      {wall !== "spotlight" && (
        <BoardToolbar
          filter={filter}
          onFilter={setFilter}
          totals={{ done: totalDone, total: totalClaims, added1h, closed1h }}
          view={view}
          onView={switchView}
          showSwitch={!wall}
        />
      )}

      {view === "kanban" && (
        <BoardKanban
          sessions={algorithmStates.filter((s) =>
            filter === "all" ? true : filter === "tracked" ? s.tracked : !s.tracked,
          )}
          selectedId={expandedId}
          onSelect={setExpandedId}
          wall={wall}
        />
      )}

      {view === "list" && (
      <>{/* list view */}

      <ScrollArea className="flex-1">
        {activeClimbs.length > 0 && (
          <div>
            <SectionHeader
              icon={<Mountain className="w-3.5 h-3.5" style={{ color: "var(--halo)" }} />}
              label="Active climbs"
              count={activeClimbs.length}
              tone="var(--halo)"
            />
            {activeClimbs.map((s) => (
              <BoardRow
                key={s.sessionId}
                s={s}
                expanded={expandedId === s.sessionId}
                onToggle={() => setExpandedId(expandedId === s.sessionId ? null : s.sessionId)}
              />
            ))}
          </div>
        )}

        {liveSessions.length > 0 && (
          <div>
            <SectionHeader
              icon={<Terminal className="w-3.5 h-3.5" style={{ color: "var(--bone)" }} />}
              label="Live sessions"
              count={liveSessions.length}
              tone="var(--bone)"
            />
            {/* Live rows drew a chevron that did nothing — same toggle as every
                other section. ported from public PR #1735, @elhoim */}
            {liveSessions.map((s) => (
              <BoardRow
                key={s.sessionId}
                s={s}
                expanded={expandedId === s.sessionId}
                onToggle={() => setExpandedId(expandedId === s.sessionId ? null : s.sessionId)}
              />
            ))}
          </div>
        )}

        {resumable.length > 0 && (
          <div>
            <SectionHeader
              icon={<Clock className="w-3.5 h-3.5" style={{ color: "var(--ash)" }} />}
              label="Resumable"
              count={resumable.length}
              tone="var(--ash)"
            />
            {resumable.map((s) => (
              <BoardRow
                key={s.sessionId}
                s={s}
                expanded={expandedId === s.sessionId}
                onToggle={() => setExpandedId(expandedId === s.sessionId ? null : s.sessionId)}
              />
            ))}
          </div>
        )}

        {doneList.length > 0 && (
          <div>
            <SectionHeader
              icon={<span className="text-[13px] leading-none" style={glyphStyle()} aria-hidden>{LIFECYCLE_META.cairn.icon}</span>}
              label={LIFECYCLE_META.cairn.label}
              count={doneList.length}
              tone={laneTone("cairn")}
            />
            {doneList.map((s) => (
              <BoardRow
                key={s.sessionId}
                s={s}
                expanded={expandedId === s.sessionId}
                onToggle={() => setExpandedId(expandedId === s.sessionId ? null : s.sessionId)}
              />
            ))}
          </div>
        )}
      </ScrollArea>
      </>
      )}
    </div>
  );
}
