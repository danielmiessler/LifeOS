"use client";
// The views of /content (Pulse ISA F44, ISC-867): the conveyor drawn as six stations, what waits on the principal,
// one card per recording in production with its stage rail, its made steps and its channels, what each type of
// content makes and where it ships, and the publishing record per channel. Each view takes its data as props, so
// tests/glow-content.test.tsx renders them without a server; page.tsx reads /api/content and /api/corpus and mounts them.
// Colours are theme variables only (HALO-13): the series palette for accents, the role tokens for state.
import { useState, type ReactNode } from "react";
import {
  AlertTriangle, AtSign, Briefcase, Check, ChevronDown, Circle, Clapperboard, FileText, Hourglass, Layers, Loader, Mail, Mic,
  Package, PenLine, Play, Radio, Video, X, type LucideIcon,
} from "lucide-react";
import { Panel } from "@/components/ui/chrome";
import SampleMark, { sampledScope } from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { tint } from "@/app/work/workPalette";
import { SERIES } from "@/lib/halo-series";
import {
  STAGE_NOTE, STATE_COLOR, STATE_WORD, agoWords, catalogParts, channelSpan, daysSince, perYearWords, yearAxis, elapsed, freshWithin, itemState, partColor, partName, partWord,
  plainActivity, productionOrder, sentence, shortDate, stageAccent, tally, typeAccents,
  type BoardData, type BoardSummary, type Channel, type CorpusView, type Item,
} from "./contentData";

/** Each section's accent, a series colour or a role token, so the five sections read apart. */
export const ACCENT = { conveyor: SERIES[5], waiting: "var(--hand)", production: SERIES[3], published: SERIES[2], recipes: SERIES[4] } as const;

/** How many item titles a station lists before its expander. */
export const STATION_PREVIEW = 3;
/** A channel counts as late once its newest piece is this many days old; the freshness track spans this many days. */
export const FRESH_SPAN = 30;

const plural = (n: number, one: string, many = one + "s") => n + " " + (n === 1 ? one : many);
const num = (n: number) => n.toLocaleString("en-US");

// ────────── Marks ──────────

/**
 * A coloured section: a glass card with its accent along the top, a faint wash of it, and its heading. A section drawn from
 * a shipped sample (Pulse ISA F67) carries the compact Sample mark in its heading and a calm scope (`data-sampled`), so
 * no invented recording wears an alarm colour; the page header holds the one action that makes it the reader's own.
 */
function Region({ name, accent, title, icon: Icon, meta, children, className, sample = null }: {
  name: string; accent: string; title: ReactNode; icon: LucideIcon; meta?: ReactNode; children: ReactNode; className?: string; sample?: SampleTag | null;
}) {
  return (
    <section data-region={name} data-accent={accent} {...sampledScope(sample)} className={"min-w-0 " + (className ?? "")}>
      <Panel
        variant="crystal"
        className="h-full relative flex flex-col gap-4"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 10) + ", transparent 55%)", boxShadow: "inset 0 0 0 1px " + tint(accent, 20) }}
      >
        <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px] rounded-t-lg" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 min-w-0">
          <span className="flex items-start gap-2.5 min-w-0">
            <Icon className="w-4 h-4 shrink-0 mt-[3px]" strokeWidth={1.8} style={{ color: accent }} />
            <h2 className="text-[17px] leading-[22px] font-bold text-halo min-w-0">{title}</h2>
            {sample && <SampleMark sample={sample} compact className="self-center" />}
          </span>
          {meta && <span className="ml-auto font-mono text-[12px] text-pewter">{meta}</span>}
        </div>
        {children}
      </Panel>
    </section>
  );
}

/** A word in a colour on a faint wash of it. */
function Capsule({ color, children, title, dot = false }: { color: string; children: ReactNode; title?: string; dot?: boolean }) {
  return (
    <span
      title={title}
      className="inline-flex items-center gap-1.5 rounded-full px-2 py-px text-[12px] font-semibold leading-[18px] whitespace-nowrap"
      style={{ color, backgroundColor: tint(color, 14), boxShadow: "inset 0 0 0 1px " + tint(color, 30) }}
    >
      {dot && <span aria-hidden className="w-[6px] h-[6px] rounded-full shrink-0" style={{ background: color }} />}
      {children}
    </span>
  );
}

/** A part of a whole as a ring in a colour, the count inside. */
export function ShareRing({ part, whole, color, label, size = 56, display }: { part: number; whole: number; color: string; label: string; size?: number; display?: ReactNode }) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const frac = whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  return (
    <svg data-ring={part + "/" + whole} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img" aria-label={label}>
      <title>{label}</title>
      <circle cx={size / 2} cy={size / 2} r={r} fill={tint(color, 8)} stroke={tint(color, 22)} strokeWidth={4} />
      {frac > 0 && (
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={4} strokeLinecap={frac < 1 ? "round" : "butt"}
          strokeDasharray={(frac * c).toFixed(2) + " " + c.toFixed(2)} transform={"rotate(-90 " + size / 2 + " " + size / 2 + ")"} />
      )}
      <text x={size / 2} y={size / 2 + 4.5} textAnchor="middle" fontSize={size >= 64 ? 16 : 13} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{display ?? part}</text>
    </svg>
  );
}

/** A step's or a leg's status as an icon a phone reader can tell apart without colour or hover. */
function PartIcon({ status, color }: { status: string; color: string }) {
  const p = { className: "w-3 h-3 shrink-0", strokeWidth: 2.4, style: { color }, "aria-hidden": true } as const;
  if (status === "done") return <Check {...p} />;
  if (status === "running") return <Loader {...p} />;
  if (status === "failed") return <X {...p} />;
  if (status === "changes-requested") return <AlertTriangle {...p} />;
  return <Circle {...p} strokeWidth={2} />;
}

/** One step or leg: its icon and name in its status colour, the status in words for a screen reader and a title. */
function PartChip({ name, status }: { name: string; status: string }) {
  const color = partColor(status);
  const pending = !["done", "running", "failed", "changes-requested"].includes(status);
  return (
    <span data-part={name} data-status={status} title={partName(name) + ": " + partWord(status)}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-[2px] text-[12.5px] font-semibold leading-[18px] whitespace-nowrap"
      style={{ color: pending ? "var(--ash)" : color, background: pending ? "transparent" : tint(color, 12), boxShadow: "inset 0 0 0 1px " + (pending ? "var(--line-2)" : tint(color, 32)) }}>
      <PartIcon status={status} color={pending ? "var(--pewter)" : color} />
      {partName(name)}
      <span className="sr-only">{" " + partWord(status)}</span>
    </span>
  );
}

/** The legend for the step and leg chips, in words. */
export function PartLegend() {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-pewter font-sans">
      {(["done", "running", "pending", "failed"] as const).map((s) => (
        <span key={s} className="inline-flex items-center gap-1 whitespace-nowrap"><PartIcon status={s} color={s === "pending" ? "var(--pewter)" : partColor(s)} />{partWord(s)}</span>
      ))}
    </span>
  );
}

// ────────── Header ──────────

export function ContentHeaderStats({ summary, live, corpus, now, sampled = false }: { summary: BoardSummary | null; live: boolean; corpus: CorpusView | null; now: number;
  /** The board is the shipped sample: no stream is connected, so the page says nothing about one (F67 wave 9: a green "Live" beside the mark). */
  sampled?: boolean }) {
  const fresh = corpus ? freshWithin(corpus, now, 7).length : null;
  return (
    <div className="flex flex-wrap items-center gap-2 min-w-0">
      {!sampled && <Capsule color={live ? SERIES[2] : "var(--ash)"} dot title={live ? "The board is pushed to this page as it changes" : "The live stream is off, so the page asks every few seconds"}>{live ? "Live" : "Polling"}</Capsule>}
      <span className="font-mono text-[12.5px] text-ash whitespace-nowrap">{summary ? plural(summary.total, "item") : "…"}</span>
      {summary && <Capsule color={ACCENT.waiting}>{summary.awaiting.length} in review</Capsule>}
      {summary && summary.blocked.length > 0 && <Capsule color="var(--flare)">{summary.blocked.length} blocked</Capsule>}
      {corpus && fresh !== null && <Capsule color={ACCENT.published}>{fresh} of {corpus.channels.length} channels out this week</Capsule>}
    </div>
  );
}

// ────────── The conveyor ──────────

/** One station of the conveyor: a ring with its count, its name and what happens there, and the items standing at it. */
function Station({ stage, items, total, index, onPick }: { stage: string; items: Item[]; total: number; index: number; onPick?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const accent = stageAccent(stage);
  const shown = open ? items : items.slice(0, STATION_PREVIEW);
  const more = items.length - STATION_PREVIEW;
  return (
    <li data-station={stage} data-count={items.length} className="relative flex flex-col items-center text-center gap-1.5 min-w-0">
      <span className="relative z-[1] rounded-full" style={{ background: "var(--midnight)" }}>
        <ShareRing part={items.length} whole={Math.max(1, total)} color={items.length ? accent : "var(--slate)"} size={52}
          label={sentence(stage) + ": " + plural(items.length, "item") + " of " + total} />
      </span>
      <span className="text-[15px] font-bold leading-tight" style={{ color: items.length ? "var(--halo)" : "var(--ash)" }}>
        <span className="font-mono text-[12px] font-normal text-pewter mr-1">{index + 1}</span>{sentence(stage)}
      </span>
      <span className="text-[12px] leading-snug text-pewter">{STAGE_NOTE[stage] ?? ""}</span>
      {shown.length > 0 && (
        <div className="flex flex-col gap-1 w-full mt-1 min-w-0">
          {shown.map((it) => {
            const st = itemState(it);
            return (
              <button key={it.id} type="button" onClick={() => onPick?.(it.id)} data-station-item={it.id}
                className="text-left rounded-md px-2 py-1 text-[12.5px] font-semibold leading-snug break-words cursor-pointer min-w-0"
                style={{ color: "var(--bone)", background: tint(accent, 12), boxShadow: "inset 2px 0 0 " + (st === "blocked" ? "var(--flare)" : accent) }}>
                {it.title}
                {st !== "idle" && <span className="block text-[12px] font-medium" style={{ color: STATE_COLOR[st] }}>{STATE_WORD[st]}</span>}
              </button>
            );
          })}
          {more > 0 && (
            <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="text-[12.5px] font-semibold text-ash hover:text-halo cursor-pointer">
              {open ? "Show fewer" : "+" + more + " more"}
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function Conveyor({ summary, onPick, sample = null }: { summary: BoardSummary; onPick?: (id: string) => void; sample?: SampleTag | null }) {
  const stages = summary.byStage;
  const busiest = stages.reduce((b, s) => (s.items.length > b.items.length ? s : b), stages[0] ?? { stage: "", items: [] });
  return (
    <Region name="conveyor" accent={ACCENT.conveyor} icon={Layers} title="The conveyor" sample={sample}
      meta={plural(summary.total, "recording") + " · " + stages.filter((s) => s.items.length).length + " of " + stages.length + " stages busy"}>
      <p className="text-[14px] leading-snug text-ash">
        {summary.total === 0
          ? "Nothing is on the conveyor right now."
          : busiest.items.length
            ? "Most of what is moving sits in " + sentence(busiest.stage).toLowerCase() + " (" + busiest.items.length + "). Each recording walks these six stations in order."
            : "Each recording walks these six stations in order."}
      </p>
      {/* Two stations a row on a phone: three left each about 100 px and broke words mid-word ("conversatio/n"). */}
      <ol aria-label="Stages in order" className="relative grid grid-cols-2 sm:grid-cols-6 gap-x-3 gap-y-5">
        <span aria-hidden className="hidden sm:block absolute top-[25px] h-[2px] rounded-full" style={{ left: "8%", right: "8%", background: "linear-gradient(90deg, " + stages.map((s) => tint(stageAccent(s.stage), 55)).join(", ") + ")" }} />
        {stages.map((s, i) => <Station key={s.stage} stage={s.stage} items={s.items} total={summary.total} index={i} onPick={onPick} />)}
      </ol>
      <div className="mt-auto flex flex-col gap-2 pt-1">
        <div data-segment-bar="stages" role="img" aria-label={stages.map((s) => sentence(s.stage) + " " + s.items.length).join(", ")}
          className="flex rounded-full overflow-hidden gap-px w-full h-[8px]" style={{ background: "var(--lead)" }}>
          {stages.filter((s) => s.items.length).map((s) => (
            <span key={s.stage} data-segment={s.stage} style={{ width: (s.items.length / Math.max(1, summary.total)) * 100 + "%", background: stageAccent(s.stage) }} />
          ))}
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ash">
          {stages.map((s) => (
            <span key={s.stage} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span aria-hidden className="w-[8px] h-[8px] rounded-[2px]" style={{ background: s.items.length ? stageAccent(s.stage) : "var(--lead)" }} />
              {sentence(s.stage)} <span className="font-mono text-pewter">{s.items.length}</span>
            </span>
          ))}
        </div>
      </div>
    </Region>
  );
}

// ────────── Waiting on you ──────────

export function WaitingOnYou({ summary, nowMs, onPick, sample = null }: { summary: BoardSummary; nowMs: number; onPick?: (id: string) => void; sample?: SampleTag | null }) {
  const needs = [...summary.awaiting, ...summary.blocked];
  return (
    <Region name="waiting" accent={ACCENT.waiting} icon={Hourglass} title={needs.length ? "Waiting on you" : "Nothing waiting on you"} sample={sample}
      meta={summary.awaiting.length + " in review" + (summary.blocked.length ? " · " + summary.blocked.length + " blocked" : "")}>
      <div className="flex items-end gap-4 flex-wrap">
        <div className="min-w-0">
          <div className="pulse-stat-value leading-none" style={{ color: summary.awaiting.length ? ACCENT.waiting : "var(--halo)" }}>{summary.awaiting.length}</div>
          <div className="mt-1.5 text-[12.5px] font-semibold text-ash">
            awaiting review{summary.blocked.length > 0 && <span className="font-mono font-normal text-flare"> · {summary.blocked.length} blocked</span>}
          </div>
        </div>
      </div>
      {needs.length > 0 ? (
        <ul className="flex flex-col gap-2 min-w-0">
          {needs.map((it) => {
            const blocked = itemState(it) === "blocked" && it.stage !== "review";
            const steps = tally(it.steps);
            const color = blocked ? "var(--flare)" : ACCENT.waiting;
            return (
              <li key={it.id} data-waiting={it.id}>
                <button type="button" onClick={() => onPick?.(it.id)}
                  className="w-full text-left grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 items-start rounded-md px-3 py-2.5 cursor-pointer"
                  style={{ background: tint(color, 8), boxShadow: "inset 3px 0 0 " + color }}>
                  <ShareRing part={steps.done} whole={steps.total} color={color} size={44} display={steps.total ? steps.done + "/" + steps.total : "–"}
                    label={steps.total ? steps.done + " of " + steps.total + " steps made" : "No steps yet"} />
                  <span className="min-w-0 flex flex-col gap-0.5">
                    <span className="text-[15.5px] font-bold leading-snug text-halo break-words">{it.title}</span>
                    <span className="text-[12.5px] font-semibold" style={{ color }}>{blocked ? "Blocked in " + it.stage : sentence(it.stage)}
                      {it.activity_at && <span className="font-mono font-normal text-pewter"> · {elapsed(it.activity_at, nowMs)} since its last step</span>}
                    </span>
                    {it.activity && <span className="text-[13px] leading-snug break-words" style={{ color: blocked ? "var(--flare)" : "var(--ash)" }}>{plainActivity(it.activity)}</span>}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="text-[14px] font-medium text-ash leading-snug">The conveyor is running on its own. Items land here when they reach review or block.</p>
      )}
      <div className="mt-auto grid grid-cols-3 gap-3 pt-2 border-t border-[color:var(--line-1)]">
        {[
          { k: "made", label: "Steps made", part: summary.stepsDone, whole: summary.stepsTotal, color: SERIES[2] },
          { k: "shipped", label: "Channels shipped", part: summary.legsDone, whole: summary.legsTotal, color: SERIES[7] },
          { k: "running", label: "Running now", part: summary.running, whole: summary.total, color: SERIES[3] },
        ].map((m) => (
          <div key={m.k} data-kpi={m.k} className="flex flex-col items-center gap-1 text-center min-w-0">
            <ShareRing part={m.part} whole={m.whole} color={m.color} size={56} display={m.part + "/" + m.whole} label={m.label + ": " + m.part + " of " + m.whole} />
            <span className="text-[12.5px] font-semibold text-ash leading-tight">{m.label}</span>
          </div>
        ))}
      </div>
    </Region>
  );
}

// ────────── In production ──────────

/** Where an item stands: six pips, the stations behind it filled, its own lit in the stage colour. */
function StageRail({ columns, stage, blocked }: { columns: string[]; stage: string; blocked: boolean }) {
  const at = Math.max(0, columns.indexOf(stage));
  return (
    <div data-stage-rail={stage} className="flex flex-col gap-1.5 min-w-0" role="img" aria-label={"Stage " + (at + 1) + " of " + columns.length + ": " + stage}>
      <div className="flex gap-1">
        {columns.map((c, i) => (
          <span key={c} className="h-[6px] flex-1 rounded-full" style={{ background: i < at ? tint(stageAccent(c), 55) : i === at ? (blocked ? "var(--flare)" : stageAccent(c)) : "var(--lead)" }} />
        ))}
      </div>
      <div className="hidden sm:flex gap-1" aria-hidden>
        {columns.map((c, i) => (
          <span key={c} className="flex-1 text-[12px] leading-tight" style={{ color: i === at ? "var(--halo)" : "var(--pewter)", fontWeight: i === at ? 700 : 500 }}>{sentence(c)}</span>
        ))}
      </div>
      <div className="sm:hidden text-[12.5px] text-ash" aria-hidden>
        Stage {at + 1} of {columns.length} · <span className="font-semibold text-halo">{sentence(stage)}</span>
      </div>
    </div>
  );
}

export interface ItemControls {
  onDelete: (it: Item) => void;
  onSetType: (it: Item, type: string) => void;
  onRun: (it: Item) => void;
}

/** `controls` null: the card is a shipped sample (Pulse ISA F67), so it offers no delete, retype or run. */
export function ProductionCard({ it, board, accents, nowMs, controls, wide = false }: {
  it: Item; board: BoardData; accents: Record<string, string>; nowMs: number; controls: ItemControls | null; wide?: boolean;
}) {
  const st = itemState(it);
  const profile = board.types[it.type];
  const typed = Boolean(profile);
  const accent = accents[it.type] ?? "var(--ash)";
  const retypable = !!controls && ["inbox", "prep"].includes(it.stage) && Object.keys(board.types).length > 0;
  const steps = tally(it.steps), legs = tally(it.legs);
  const runName = it.run ?? profile?.run ?? "regular";
  const rows = [
    { label: "Make", entries: Object.entries(it.steps ?? {}) },
    { label: "Ship", entries: Object.entries(it.legs ?? {}) },
  ].filter((r) => r.entries.length > 0);
  return (
    <article id={"item-" + it.id} data-item={it.id} aria-label={it.title} className={"min-w-0 scroll-mt-28 " + (wide ? "xl:col-span-2" : "")}>
      <div className="glass rounded-lg p-4 sm:p-5 h-full flex flex-col gap-3 relative min-w-0"
        style={{ backgroundImage: "linear-gradient(160deg, " + tint(accent, 9) + ", transparent 60%)", boxShadow: "inset 3px 0 0 " + (st === "blocked" ? "var(--flare)" : accent) + ", inset 0 0 0 1px " + tint(accent, 18) }}>
        <div className="flex items-start gap-3 min-w-0">
          <ShareRing part={steps.done} whole={steps.total} color={accent} size={64} display={steps.total ? steps.done + "/" + steps.total : "–"}
            label={steps.total ? steps.done + " of " + steps.total + " steps made" : "No steps for this type yet"} />
          <div className="flex-1 min-w-0 flex flex-col gap-1.5">
            <div className="flex items-start gap-2 min-w-0">
              <h3 className="text-[17px] font-bold leading-snug text-halo flex-1 min-w-0 break-words">{it.title}</h3>
              {controls && (
                <button type="button" className="conv-x shrink-0 w-7 h-7 -mt-0.5 rounded-md inline-flex items-center justify-center" title="Delete item — stops its tasks" aria-label={"Delete " + it.title}
                  onClick={(e) => { e.stopPropagation(); if (window.confirm('Delete "' + it.title + '" and stop its tasks?')) controls.onDelete(it); }}>
                  <X className="w-4 h-4" strokeWidth={2} aria-hidden />
                </button>
              )}
            </div>
            <div className="flex items-center gap-x-2.5 gap-y-1.5 flex-wrap">
              {retypable ? (
                <span className="relative inline-flex items-baseline">
                  <select value={typed ? it.type : ""} title="Content type — decides which steps get made and which legs it ships on" aria-label={"Type for " + it.title}
                    onClick={(e) => e.stopPropagation()} onChange={(e) => { e.stopPropagation(); controls?.onSetType(it, e.target.value); }}
                    className="conv-type text-[13px] font-semibold cursor-pointer font-sans" style={{ color: accent }}>
                    {!typed && <option value="">untyped · pick</option>}
                    {Object.entries(board.types).map(([k, p]) => <option key={k} value={k}>{p.label}</option>)}
                  </select>
                  <ChevronDown aria-hidden className="pointer-events-none absolute right-0 bottom-[3px] w-3 h-3 text-pewter" />
                </span>
              ) : (
                <Capsule color={accent} dot title={typed ? it.type + " · " + runName + " run" : "untyped"}>{profile?.label ?? (it.type || "Untyped")}</Capsule>
              )}
              <Capsule color={STATE_COLOR[st]} dot>{STATE_WORD[st]}</Capsule>
              {it.requested_run ? (
                <span className="text-[12.5px] font-semibold text-ash whitespace-nowrap" title={it.requested_run + " run queued"}>
                  Run queued <span className="font-mono font-normal text-pewter">· {it.requested_run}</span>
                </span>
              ) : (
                controls && !["review", "publishing", "done"].includes(it.stage) && (
                  <button type="button" title={"Queue the " + runName + " run for this type (staged, never auto-published)"}
                    onClick={(e) => { e.stopPropagation(); controls.onRun(it); }}
                    className="conv-run-btn inline-flex items-center gap-1 text-[12.5px] font-semibold cursor-pointer">
                    <Play className="w-3 h-3" strokeWidth={2.2} aria-hidden /> Run
                  </button>
                )
              )}
              {st === "blocked" && it.attempt ? <span className="font-mono text-[12px] text-flare whitespace-nowrap">try {it.attempt}</span> : null}
            </div>
          </div>
        </div>

        <StageRail columns={board.columns} stage={it.stage} blocked={st === "blocked"} />

        {it.activity && (
          <p className="text-[13.5px] leading-snug break-words" style={{ color: st === "running" ? "var(--bone)" : st === "blocked" ? "var(--flare)" : "var(--ash)" }}>
            {plainActivity(it.activity)}
          </p>
        )}

        <div className={"grid gap-x-6 gap-y-2.5 " + (wide ? "xl:grid-cols-2" : "")}>
          {rows.map((row) => {
            const t = row.label === "Make" ? steps : legs;
            return (
              <div key={row.label} data-branch={row.label} className="flex flex-col gap-1.5 min-w-0">
                <div className="flex items-baseline gap-2">
                  <span className="text-[12.5px] font-semibold text-pewter">{row.label === "Make" ? "Make" : "Ship to"}</span>
                  <span className="font-mono text-[12px] text-pewter">{t.done}/{t.total}</span>
                  <span className="flex-1 h-[4px] rounded-full overflow-hidden self-center" style={{ background: "var(--lead)" }} aria-hidden>
                    <span className="block h-full rounded-full" style={{ width: (t.total ? (t.done / t.total) * 100 : 0) + "%", background: row.label === "Make" ? SERIES[2] : SERIES[7] }} />
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {row.entries.map(([name, status]) => <PartChip key={name} name={name} status={status} />)}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-auto flex flex-wrap gap-x-3 gap-y-1 font-mono text-[12px] text-pewter pt-1">
          {it.created && <span className="whitespace-nowrap">dropped {shortDate(it.created)}</span>}
          {it.activity_at && <span className="whitespace-nowrap">last step {elapsed(it.activity_at, nowMs)} ago</span>}
          {typed && <span className="whitespace-nowrap">{runName} run</span>}
        </div>
      </div>
    </article>
  );
}

/** `sample`: the board is the shipped sample (Pulse ISA F67), drawn under its compact mark with no item controls. */
export function InProduction({ board, nowMs, controls, sample = null }: { board: BoardData; nowMs: number; controls: ItemControls | null; sample?: SampleTag | null }) {
  const items = productionOrder(board);
  const accents = typeAccents(board.types);
  const odd = items.length % 2 === 1;
  return (
    <Region name="production" accent={ACCENT.production} icon={Clapperboard} title="In production" meta={<PartLegend />} sample={sample}>
      {items.length === 0 ? (
        <p className="text-[14px] font-medium text-ash">Nothing is in production right now.</p>
      ) : (
        <div className="grid gap-4 grid-cols-1 xl:grid-cols-2">
          {items.map((it, i) => <ProductionCard key={it.id} it={it} board={board} accents={accents} nowMs={nowMs} controls={controls} wide={odd && i === items.length - 1} />)}
        </div>
      )}
    </Region>
  );
}

// ────────── What each type makes ──────────

export function Recipes({ board, sample = null }: { board: BoardData; sample?: SampleTag | null }) {
  const accents = typeAccents(board.types);
  const entries = Object.entries(board.types);
  const { legs } = catalogParts(board.types, board.legs);
  if (!entries.length) {
    return (
      <Region name="recipes" accent={ACCENT.recipes} icon={Package} title="What each type makes">
        <p className="text-[14px] font-medium text-ash">No content types are set up yet.</p>
      </Region>
    );
  }
  const reach = legs.map((l) => ({ leg: l, n: entries.filter(([, p]) => p.legs.includes(l)).length })).sort((a, b) => b.n - a.n);
  const inProd = (k: string) => board.items.filter((it) => it.type === k).length;
  return (
    <Region name="recipes" accent={ACCENT.recipes} icon={Package} title="What each type makes" meta={plural(entries.length, "type") + " · " + plural(legs.length, "channel")} sample={sample}>
      <div className="flex flex-col gap-1.5" data-reach>
        <span className="text-[12.5px] font-semibold text-pewter">Where the types ship</span>
        {reach.map((r) => (
          <div key={r.leg} data-reach-leg={r.leg} className="grid grid-cols-[84px_minmax(0,1fr)_auto] items-center gap-3">
            <span className="text-[13px] font-semibold text-bone">{partName(r.leg)}</span>
            <span className="flex gap-[3px]" aria-hidden>
              {entries.map(([k, p]) => (
                <span key={k} className="h-[10px] flex-1 rounded-[2px]" style={{ background: p.legs.includes(r.leg) ? accents[k] : "var(--lead)" }} />
              ))}
            </span>
            <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{r.n} of {entries.length}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-col gap-1.5" data-workload>
        <span className="text-[12.5px] font-semibold text-pewter">What one recording of each type takes: steps made, then channels shipped to</span>
        {entries.map(([k, p]) => {
          const most = Math.max(...entries.map(([, q]) => q.steps.length + q.legs.length), 1);
          const a = accents[k]!;
          return (
            <div key={k} data-workload-type={k} className="grid grid-cols-[96px_minmax(0,1fr)_auto] items-center gap-3">
              <span className="text-[13px] font-semibold" style={{ color: a }}>{p.label}</span>
              <span className="flex gap-[3px] h-[10px]" aria-hidden>
                {p.steps.map((s) => <span key={"s" + s} className="rounded-[2px]" style={{ width: (100 / most) + "%", background: a }} />)}
                {p.legs.map((l) => <span key={"l" + l} className="rounded-[2px]" style={{ width: (100 / most) + "%", background: tint(a, 30), boxShadow: "inset 0 0 0 1px " + tint(a, 60) }} />)}
              </span>
              <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{p.steps.length} + {p.legs.length}</span>
            </div>
          );
        })}
      </div>
      <ul className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 min-w-0">
        {entries.map(([k, p], i) => {
          const a = accents[k]!;
          const n = inProd(k);
          const lastOdd = entries.length % 2 === 1 && i === entries.length - 1;
          return (
            <li key={k} data-type={k} className={"rounded-md px-3 py-2 flex flex-col gap-1.5 min-w-0" + (lastOdd ? " sm:col-span-2" : "")} style={{ background: tint(a, 7), boxShadow: "inset 3px 0 0 " + a }}>
              <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
                <span className="text-[14.5px] font-bold" style={{ color: a }}>{p.label}</span>
                <span className="text-[12.5px] text-pewter">{p.run} run</span>
                {n > 0 && <span className="ml-auto"><Capsule color={a}>{n} in production</Capsule></span>}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                <span className="text-pewter font-semibold mr-0.5">Makes</span>
                {p.steps.map((s, i) => (
                  <span key={s} className="inline-flex items-center gap-1 whitespace-nowrap text-bone">
                    <span className="font-mono text-[12px] w-[16px] h-[16px] rounded-full inline-flex items-center justify-center" style={{ background: tint(a, 22), color: a }}>{i + 1}</span>
                    {partName(s)}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                <span className="text-pewter font-semibold mr-0.5">Ships to</span>
                {p.legs.map((l) => <span key={l} className="rounded px-1.5 text-bone whitespace-nowrap" style={{ boxShadow: "inset 0 0 0 1px " + tint(a, 40) }}>{partName(l)}</span>)}
              </div>
            </li>
          );
        })}
      </ul>
    </Region>
  );
}

// ────────── Published ──────────

const CHANNEL_ICON: Record<string, LucideIcon> = { video: Video, blog: PenLine, newsletter: Mail, linkedin: Briefcase, tweet: AtSign, podcast: Mic, article: FileText, project: Package };

/** An arc-band path (a wedge with a hole) from angle a0 to a1 in degrees, clockwise from twelve o'clock. */
function wedge(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => { const t = ((a - 90) * Math.PI) / 180; return (cx + r * Math.cos(t)).toFixed(2) + " " + (cy + r * Math.sin(t)).toFixed(2); };
  const large = a1 - a0 > 180 ? 1 : 0;
  return "M " + p(r0, a0) + " L " + p(r1, a0) + " A " + r1 + " " + r1 + " 0 " + large + " 1 " + p(r1, a1) + " L " + p(r0, a1) + " A " + r0 + " " + r0 + " 0 " + large + " 0 " + p(r0, a0) + " Z";
}

/**
 * Every channel as a wedge of one rose: a wedge reaches further the more pieces it holds (log scale, since a
 * high-frequency channel can outnumber a long-form one a hundredfold), and the bead past its tip is lit when the
 * channel published this week.
 */
export function ChannelRose({ corpus, now, size = 212 }: { corpus: CorpusView; now: number; size?: number }) {
  const c = size / 2, r0 = 34, rMax = size / 2 - 16;
  const n = corpus.channels.length;
  const top = Math.log10(Math.max(...corpus.channels.map((ch) => ch.documents), 10) + 1);
  const reach = (docs: number) => r0 + 6 + (rMax - r0 - 6) * (Math.log10(docs + 1) / top);
  const step = 360 / Math.max(1, n), gap = n > 1 ? 3 : 0;
  const guides = [10, 100, 1000, 10000, 100000].filter((g) => Math.log10(g + 1) <= top + 0.01);
  return (
    <svg data-rose={n} width={size} height={size} viewBox={"0 0 " + size + " " + size} className="shrink-0" role="img"
      aria-label={"Pieces by channel: " + corpus.channels.map((ch) => ch.label + " " + num(ch.documents)).join(", ")}>
      <title>{"Pieces by channel: " + corpus.channels.map((ch) => ch.label + " " + num(ch.documents)).join(", ")}</title>
      {guides.map((g) => <circle key={g} cx={c} cy={c} r={reach(g)} fill="none" stroke="var(--line-1)" strokeDasharray="2 3" />)}
      {corpus.channels.map((ch, i) => {
        const a0 = i * step + gap / 2, a1 = (i + 1) * step - gap / 2, mid = (a0 + a1) / 2;
        const r1 = reach(ch.documents);
        const days = daysSince(ch.newest, now);
        const fresh = days !== null && days < 7;
        const t = ((mid - 90) * Math.PI) / 180;
        return (
          <g key={ch.source} data-wedge={ch.source}>
            <path d={wedge(c, c, r0, r1, a0, a1)} fill={tint(ch.accent, 42)} stroke={ch.accent} strokeWidth={1.2} />
            <path d={wedge(c, c, r1 - 3, r1, a0, a1)} fill={ch.accent} />
            <circle cx={c + (rMax + 9) * Math.cos(t)} cy={c + (rMax + 9) * Math.sin(t)} r={4} fill={fresh ? ch.accent : "var(--midnight)"} stroke={fresh ? ch.accent : "var(--slate)"} strokeWidth={1.5} />
          </g>
        );
      })}
      <circle cx={c} cy={c} r={r0 - 3} fill="var(--midnight)" stroke="var(--line-2)" />
      <text x={c} y={c + 2} textAnchor="middle" fontSize={15} fontWeight={700} fill="var(--halo)" fontFamily="var(--mono)">{corpus.total >= 10000 ? Math.round(corpus.total / 1000) + "k" : num(corpus.total)}</text>
      <text x={c} y={c + 16} textAnchor="middle" fontSize={12} fill="var(--pewter)">pieces</text>
    </svg>
  );
}

/** The shared year scale above the strips: a label at each decade (or every few years on a short scale). */
function YearScale({ from, to }: { from: number; to: number }) {
  const span = to - from + 1;
  const every = span > 24 ? 10 : span > 10 ? 5 : 2;
  const marks: number[] = [];
  for (let y = from; y <= to; y++) if (y % every === 0 && (y - from) / span > 0.04 && (to - y) / span > 0.04) marks.push(y);
  return (
    <div className="relative h-[16px] ml-[24px] font-mono text-[12px] text-pewter" aria-hidden>
      <span className="absolute left-0">{from}</span>
      {marks.filter((y) => (y - from) / span > 0.18 && (to - y) / span > 0.18).map((y) => (
        <span key={y} className="absolute -translate-x-1/2" style={{ left: ((y - from + 0.5) / span) * 100 + "%" }}>{y}</span>
      ))}
      <span className="absolute right-0">{to}</span>
    </div>
  );
}

/** A channel's years on record as a strip of year cells, its span shaded by its average a year, its newest year lit. */
function YearStrip({ ch, from, to, maxPerYear }: { ch: Channel; from: number; to: number; maxPerYear: number }) {
  const s = channelSpan(ch);
  const shade = s.perYear === null ? 0.35 : Math.log10(s.perYear + 1) / Math.log10(maxPerYear + 1);
  const years = Array.from({ length: to - from + 1 }, (_, i) => from + i);
  return (
    <div data-year-strip={ch.source} data-span={s.from === null ? "none" : s.from + "-" + s.to} className="flex gap-px h-[12px] ml-[24px]" aria-hidden>
      {years.map((y) => {
        const inSpan = s.from !== null && s.to !== null && y >= s.from && y <= s.to;
        const newest = y === s.to;
        return (
          <span key={y} className="flex-1 rounded-[2px]"
            style={{ background: newest ? ch.accent : inSpan ? tint(ch.accent, Math.round(18 + 52 * shade)) : "var(--lead)", boxShadow: newest ? "0 0 0 1px " + tint(ch.accent, 70) : undefined }} />
        );
      })}
    </div>
  );
}

/** One channel: its name, count and how long since it last published; its strip of years; its span and pace in words. */
function ChannelRow({ ch, now, from, to, maxPerYear }: { ch: Channel; now: number; from: number; to: number; maxPerYear: number }) {
  const Icon = CHANNEL_ICON[ch.source] ?? Radio;
  const days = daysSince(ch.newest, now);
  const late = days !== null && days >= FRESH_SPAN;
  const tone = days === null ? "var(--pewter)" : days < 7 ? ch.accent : late ? "var(--warn)" : "var(--ash)";
  const scanOff = ch.scan && ch.scan !== "complete";
  const s = channelSpan(ch);
  return (
    <li data-channel={ch.source} data-age={days ?? "none"} className="flex flex-col gap-1.5 min-w-0">
      <div className="flex items-baseline gap-2 min-w-0 flex-wrap">
        <Icon className="w-4 h-4 shrink-0 self-center" strokeWidth={1.8} style={{ color: ch.accent }} aria-hidden />
        <span className="text-[14px] font-semibold text-bone">{ch.label}</span>
        <span className="font-mono text-[12.5px] text-ash">{num(ch.documents)}</span>
        {scanOff && <Capsule color="var(--warn)" title={ch.scanError ?? undefined}>last sync {ch.scan}</Capsule>}
        <span className="ml-auto text-[12.5px] font-semibold whitespace-nowrap" style={{ color: tone }}>
          {agoWords(days)}{ch.newest && <span className="font-mono font-normal text-pewter"> · {shortDate(ch.newest, false)}</span>}
        </span>
      </div>
      <YearStrip ch={ch} from={from} to={to} maxPerYear={maxPerYear} />
      <p className="ml-[24px] text-[12.5px] text-pewter leading-snug">
        {s.from === null
          ? "no dates on record for this channel"
          : s.perYear === null
            ? "only its newest date is on record"
            : (s.from === s.to ? "all in " + s.to : s.from + " to " + s.to) + " · " + perYearWords(s.perYear)}
        {ch.undated > 0 && " · " + num(ch.undated) + " undated"}
        {late && <span style={{ color: "var(--warn)" }}>{" · nothing in the last " + FRESH_SPAN + " days"}</span>}
      </p>
    </li>
  );
}

/**
 * `sample`: the record is a shipped sample (Pulse ISA F67). The corpus's own sample draws its mark with its action;
 * `compact` draws the mark alone in the heading, for the record the content sample carries, whose action is the page's.
 */
export function Published({ corpus, now, sample = null, compact = false }: { corpus: CorpusView; now: number; sample?: SampleTag | null; compact?: boolean }) {
  const week = freshWithin(corpus, now, 7);
  const latest = [...corpus.channels].filter((c) => c.newest).sort((a, b) => (b.newest ?? "").localeCompare(a.newest ?? ""))[0];
  const run = corpus.lastRun;
  const axis = yearAxis(corpus.channels, now);
  const maxPerYear = Math.max(1, ...corpus.channels.map((ch) => channelSpan(ch).perYear ?? 0));
  const late = corpus.channels.filter((ch) => { const d = daysSince(ch.newest, now); return d === null || d >= FRESH_SPAN; });
  return (
    <Region name="published" accent={ACCENT.published} icon={Radio} title="Published" meta={plural(corpus.channels.length, "channel") + " · " + num(corpus.total) + " pieces"} sample={compact ? sample : null}>
      {sample && !compact && <SampleMark sample={sample} />}
      <div className="flex items-center gap-x-5 gap-y-3 flex-wrap">
        <ChannelRose corpus={corpus} now={now} />
        <div className="flex flex-col gap-1.5 min-w-0 flex-1 basis-[200px]">
          <span data-fresh-week={week.length} className="text-[15px] font-semibold text-bone leading-snug">{week.length} of {corpus.channels.length} channels out this week</span>
          {latest && <span className="text-[13px] text-ash leading-snug">Latest: {latest.label}, {agoWords(daysSince(latest.newest, now))}</span>}
          {late.length > 0 && <span className="text-[13px] leading-snug" style={{ color: "var(--warn)" }}>Quiet for {FRESH_SPAN} days or more: {late.map((ch) => ch.label).join(", ")}</span>}
          {run && (
            <span className="text-[12.5px] text-pewter leading-snug">
              Record synced {run.finishedAt ? shortDate(run.finishedAt, false) : "at an unknown time"} · {run.status === "complete" ? "complete" : run.status}
            </span>
          )}
          <span className="text-[12.5px] text-pewter leading-snug">Each wedge is a channel, longer for more pieces; its bead is lit when it published this week.</span>
        </div>
      </div>
      <div className="flex flex-col gap-1 min-w-0">
        <YearScale from={axis.from} to={axis.to} />
        <ul className="flex flex-col gap-3.5 min-w-0">
          {corpus.channels.map((ch) => <ChannelRow key={ch.source} ch={ch} now={now} from={axis.from} to={axis.to} maxPerYear={maxPerYear} />)}
        </ul>
      </div>
      <p className="mt-auto text-[12.5px] text-pewter leading-snug border-t border-[color:var(--line-1)] pt-2.5">
        Each strip runs from a channel&apos;s first piece to its newest, shaded by its average a year, with the newest year lit. The record keeps no count per year, so a quiet year inside a span does not show.
      </p>
    </Region>
  );
}

/** The publishing record while it loads, or when it cannot be read: a plain line in the section's own card. */
export function PublishedShell({ children }: { children: ReactNode }) {
  return (
    <Region name="published" accent={ACCENT.published} icon={Radio} title="Published">
      {children}
    </Region>
  );
}
