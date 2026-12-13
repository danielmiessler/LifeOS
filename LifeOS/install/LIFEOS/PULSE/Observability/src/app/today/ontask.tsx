"use client";

/**
 * Line of sight (Pulse ISA F71, ISC-1401 to ISC-1404): the first card on Today. One row per goal, read left to right from
 * today through this week and this month to the goal's own date, so each thing he is to do sits beside the goal it serves,
 * and a goal with nothing moving this week reads as a broken line. His top-ranked move is marked Next in its cell. A last,
 * quieter row holds the dated things that serve no goal. On a phone each goal is a block of its own.
 *
 * It draws from props (`horizons` from /api/today), so a test renders it from fixtures. Nothing is computed here but
 * layout: which goal an item serves, what is due when, what is Next and what counts as moving are decided in
 * modules/today.ts.
 */
import { useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, Crosshair, Maximize2, Minimize2 } from "lucide-react";
import { countWord } from "@/lib/count-words";
import { fmtDayKeyParts } from "@/lib/time";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { ACCENT, Capsule, Dot, Section, SectionHead, tint } from "./marks";
import { ErrorLine, type Unavailable } from "./sections";
import { useAsk } from "@/components/Ask";
import { RowMenu, type RowAction } from "./menu";
import { SectionCommand } from "./command";

export interface HorizonGoal { id: string; title: string; text: string; by: string | null; days: number | null; moving: boolean }
export interface HorizonItem {
  key: string; kind: "do" | "count" | "date" | "milestone"; text: string; sub: string | null; goal: string | null;
  owner: "you" | "assistant"; when: string | null; days: number | null; count: { have: number; need: number } | null; done: boolean; href: string | null;
  /** The whole title when `text` is its short label (ISC-1408). */
  full?: string;
}
export interface Horizons {
  today: HorizonItem[]; week: HorizonItem[]; month: HorizonItem[]; goals: HorizonGoal[];
  parked: number; pace_as_of: string | null; pace_stale: boolean;
  /** The key of his top-ranked move, marked Next (ISC-1400, ISC-1402). */
  next?: string | null;
}

export type Horizon = "today" | "week" | "month";
export const HORIZONS: ReadonlyArray<{ name: Horizon; title: string }> = [
  { name: "today", title: "Today" }, { name: "week", title: "This week" }, { name: "month", title: "This month" },
];
/** Items a cell draws before it says how many more there are (ISC-1401). */
export const CELL_MAX = 3;
/** The row key for what serves no goal. */
export const NO_GOAL = "none";

/** One colour per goal, in the order the goals are listed, from the theme's series palette. */
export function goalColors(goals: HorizonGoal[]): Map<string, string> {
  return new Map(goals.map((g, i) => [g.id, SERIES[i % SERIES.length]!]));
}

const capital = (t: string): string => t.replace(/^\p{Ll}/u, (c) => c.toUpperCase());

/** How far off a date is, in the largest unit that reads plainly: "Today", "Tomorrow", "25 days", "16 weeks", "2 years". */
export function span(days: number): string {
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  if (days <= 31) return days + " days";
  if (days <= 119) return Math.round(days / 7) + " weeks";
  if (days <= 729) return Math.round(days / 30.44) + " months";
  const years = Math.round(days / 365.25);
  return years + (years === 1 ? " year" : " years");
}

/** An item's day and time, short enough for a cell (ISC-1408): "Today", "Tmrw 09:00", "Tue 09:00" inside the week, "15 Dec" after it. */
export function whenLabel(when: string, days: number | null): string {
  const time = when.length > 10 ? when.slice(11, 16) : "";
  const day = days === 0 ? (time ? "" : "Today") : days === 1 ? "Tmrw"
    : days !== null && days > 1 && days <= 6 ? fmtDayKeyParts(when, { weekday: "short" }, when.slice(0, 10))
    : fmtDayKeyParts(when, { day: "numeric", month: "short" }, when.slice(0, 10));
  return [day, time].filter(Boolean).join(" ");
}


/**
 * The band's rows: one per goal in the order given, then the no-goal row when anything serves none, each with its items
 * by horizon in the order the server sent them. An item that names a goal not listed falls to the no-goal row. Pure.
 */
export interface SightRow { key: string; goal: HorizonGoal | null; cells: Record<Horizon, HorizonItem[]> }
export function sightRows(h: Horizons): SightRow[] {
  const listed = new Set(h.goals.map((g) => g.id));
  const empty = (): Record<Horizon, HorizonItem[]> => ({ today: [], week: [], month: [] });
  const rows = new Map<string, SightRow>(h.goals.map((g) => [g.id, { key: g.id, goal: g, cells: empty() }]));
  const none: SightRow = { key: NO_GOAL, goal: null, cells: empty() };
  for (const { name } of HORIZONS) for (const i of h[name]) (i.goal && listed.has(i.goal) ? rows.get(i.goal)! : none).cells[name].push(i);
  const out = [...rows.values()];
  if (HORIZONS.some(({ name }) => none.cells[name].length > 0)) out.push(none);
  return out;
}

/**
 * What an item's menu offers (ISC-1395): a recommendation can be marked done or deleted, and either dismisses it in
 * Prioritize, the store that owns it; every item can be asked about. A card, a matter's dated step and a count are
 * closed where they live, so they offer Ask only. Pure but for the callbacks.
 */
export function itemActions(i: HorizonItem, on: { done?: (i: HorizonItem, action?: "done" | "delete") => void; ask?: (i: HorizonItem) => void }): RowAction[] {
  // A recommendation is dismissed in Prioritize; a to-do (ISC-1488) is closed like its row on the To do card.
  const closable = i.key.startsWith("rec:") || i.key.startsWith("todo:");
  return [
    ...(on.done && closable ? [{ id: "done", label: "Mark done", run: () => on.done!(i, "done") }, { id: "delete", label: "Delete", tone: "danger" as const, run: () => on.done!(i, "delete") }] : []),
    ...(on.ask ? [{ id: "ask", label: "Ask about this", run: () => on.ask!(i) }] : []),
  ];
}
interface RowHooks { done?: (i: HorizonItem, action?: "done" | "delete") => void; ask?: (i: HorizonItem) => void }

function GoalChip({ id, title, color }: { id: string; title?: string; color: string }) {
  return <Capsule color={color} mark="goal" title={title ? id + " · " + title : id} className="font-mono !px-1.5">{id}</Capsule>;
}

/** One item in a cell: one line (wrapping when the band is expanded), its count or day at the end, its actions on right-click. */
function Item({ item, next, expanded, hooks }: { item: HorizonItem; next: boolean; expanded: boolean; hooks: RowHooks }) {
  const [why, setWhy] = useState(false);
  const quiet = item.owner === "assistant" || (item.kind === "count" && item.done);
  const urgent = item.days !== null && item.days <= 1 && !item.done;
  // The cell shows the short form; the hover holds the whole of it, the matter a dated step belongs to included (ISC-1408).
  const label = capital(item.text);
  const whole = capital(item.full ?? item.text) + (item.sub && item.kind === "date" ? " · " + capital(item.sub) : "") + (item.owner === "assistant" ? " · the assistant is doing this" : "");
  const end = item.count
    ? <span data-count className="inline-flex items-center gap-1 font-mono text-[12px] whitespace-nowrap pt-[2px]" style={{ color: item.done ? "var(--pewter)" : urgent ? "var(--warn)" : "var(--bone)" }}>
        {item.done && <Check className="w-3 h-3" strokeWidth={2} />}{item.count.have}/{item.count.need}{!item.done && item.days === 0 ? " · today" : ""}
      </span>
    : item.when
      ? <span data-when className="font-mono text-[12px] whitespace-nowrap pt-[2px]" style={{ color: urgent ? "var(--warn)" : "var(--ash)" }}>{whenLabel(item.when, item.days)}</span>
      : null;
  return (
    <li data-item={item.kind} data-owner={item.owner} {...(next ? { "data-next": "" } : {})} {...(item.done ? { "data-done": "" } : {})} className="min-w-0">
      <RowMenu actions={itemActions(item, hooks)} label={capital(item.text)}>
        <div className={"grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 items-start min-w-0 rounded " + (next ? "px-1.5 -mx-1.5 " : "")}
          style={next ? { background: tint("var(--hand)", 12), boxShadow: "inset 0 0 0 1px " + tint("var(--hand)", 45) } : undefined}>
          <span data-item-text title={whole} className={"min-w-0 text-[13px] font-semibold leading-[18px] py-[2px] " + (expanded ? "" : "line-clamp-2") + (quiet ? " text-pewter" : next ? " text-halo" : " text-bone")}>
            {next && <span data-next-mark className="mr-1.5 text-[11.5px] font-bold tracking-[0.04em]" style={{ color: "var(--hand)" }}>NEXT</span>}
            {label}
          </span>
          {end}
        </div>
      </RowMenu>
      {next && item.sub && (
        <div className="min-w-0">
          <button type="button" data-next-why aria-expanded={why} onClick={() => setWhy((v) => !v)} className="inline-flex items-center gap-0.5 text-[12px] font-semibold text-pewter hover:text-halo cursor-pointer">
            Why <ChevronDown className={"w-3 h-3 transition-transform " + (why ? "rotate-180" : "")} strokeWidth={1.8} />
          </button>
          {why && <p data-next-why-text className="text-[12.5px] leading-snug text-ash">{item.sub}</p>}
        </div>
      )}
    </li>
  );
}

/** A goal's date at the end of its row: how far off in plain words, and the day when it is within a year. */
function goalWhen(g: HorizonGoal): string {
  if (!g.by || g.days === null) return "No date";
  return span(g.days) + (g.days <= 365 ? " · " + fmtDayKeyParts(g.by, { day: "numeric", month: "short" }, g.by) : "");
}

/** One row: the goal, its three cells, its date. Below md it is a block: the goal line, then a line per horizon that has something. */
function Row({ row, colors, next, expanded, onMore, hooks }: { row: SightRow; colors: Map<string, string>; next: string | null; expanded: boolean; onMore: () => void; hooks: RowHooks }) {
  const g = row.goal;
  const color = g ? colors.get(g.id) ?? "var(--pewter)" : "var(--slate)";
  const stalled = !!g && !g.moving;
  const bare = HORIZONS.every(({ name }) => row.cells[name].length === 0);
  return (
    <div data-sight-row={row.key} data-moving={g ? (g.moving ? "yes" : "no") : undefined}
      className="grid grid-cols-1 md:grid-cols-[minmax(0,18fr)_minmax(0,19fr)_minmax(0,19fr)_minmax(0,16fr)] gap-x-4 gap-y-1 min-w-0 rounded-md px-2 py-1 border-t border-[color:var(--line-1)] first:border-t-0"
      style={stalled ? { background: tint("var(--warn)", 8), boxShadow: "inset 3px 0 0 " + tint("var(--warn)", 70) } : undefined}>
      <div data-sight-goal className="flex items-start gap-2 min-w-0">
        {g ? <GoalChip id={g.id} title={g.title} color={color} /> : <span className="text-[11px] font-semibold tracking-[0.04em] text-pewter pt-[3px] whitespace-nowrap">NO GOAL</span>}
        <div className="flex flex-col min-w-0 flex-1">
          {g ? (
            <Link href="/telos" title={g.text} className={"text-[13px] leading-[18px] font-semibold hover:text-halo line-clamp-2 " + (stalled ? "text-halo" : "text-bone")}>{g.title}</Link>
          ) : <span className="text-[12.5px] leading-[18px] text-pewter">Serves no goal</span>}
          {/* One line under the title: the goal's date, or that nothing moves it this week, never both on separate lines. */}
          {g && (
            <span className="inline-flex items-center gap-1.5 text-[12px] leading-[16px] whitespace-nowrap min-w-0">
              {stalled && <span data-goal-state className="inline-flex items-center gap-1 font-semibold" style={{ color: "var(--warn)" }}><Dot color="var(--warn)" size={6} glow /> Not moving</span>}
              {stalled && g.by && <span className="text-pewter">·</span>}
              {(g.by || !stalled) && <span data-goal-when className="font-mono truncate" style={{ color: g.days !== null && g.days <= 31 ? "var(--warn)" : "var(--pewter)" }}>{goalWhen(g)}</span>}
            </span>
          )}
        </div>
      </div>
      {HORIZONS.map(({ name, title }) => {
        const items = row.cells[name];
        const shown = expanded ? items : items.slice(0, CELL_MAX);
        const more = items.length - shown.length;
        return (
          <div key={name} data-cell={name} className={"min-w-0 " + (items.length === 0 ? "hidden md:block" : "")}>
            <span className="md:hidden text-[11.5px] font-semibold tracking-[0.04em] text-pewter">{title.toUpperCase()}</span>
            {items.length === 0
              ? <span data-cell-empty className="hidden md:block h-[22px] border-b border-dashed" style={{ borderColor: stalled ? tint("var(--warn)", 40) : "var(--line-1)", width: "60%", marginTop: 0 }} />
              : (
                <ul className="flex flex-col min-w-0">
                  {shown.map((i) => <Item key={i.key} item={i} next={i.key === next} expanded={expanded} hooks={hooks} />)}
                  {more > 0 && <li><button type="button" data-cell-more onClick={onMore} className="text-[12px] font-semibold text-pewter hover:text-halo cursor-pointer">{more} more</button></li>}
                </ul>
              )}
          </div>
        );
      })}
      {bare && stalled && <span className="md:hidden text-[12.5px] text-ash">Nothing in today, this week or this month.</span>}
    </div>
  );
}

/** The day `n` days after a day key, as a day key. */
const addDays = (key: string, n: number): string => {
  const [y, m, d] = key.split("-").map(Number);
  const t = Date.UTC(y!, m! - 1, d! + n);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : key;
};

export interface OnTaskProps {
  /** Marks a recommendation done or deleted (dismisses it in Prioritize); without it no row offers that. */
  onDone?: (i: HorizonItem, action?: "done" | "delete") => void;
  /** Opens with every item showing. */
  expanded?: boolean;
  horizons: Horizons | null | undefined;
  /** The day the page is drawing, YYYY-MM-DD. */
  date: string;
  /** The payload's `errors.goals` and `unavailable.goals`. */
  error?: string; unavailable?: Unavailable; sample?: SampleTag | null; className?: string;
}

export function OnTask({ horizons, date, error, unavailable, sample, className, onDone, expanded: initiallyExpanded = false }: OnTaskProps) {
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const { openAsk, enabled: askEnabled } = useAsk();
  // A sampled band offers no actions: nothing in it is his to close.
  const hooks: RowHooks = sample ? {} : { done: onDone, ask: askEnabled ? (i) => openAsk({ kind: "section", label: "Line of sight · " + capital(i.text) }) : undefined };
  // An install with no goals code at all sends neither horizons nor a reason: the band is not part of that page.
  if (!horizons && !error && !unavailable) return null;
  const colors = goalColors(horizons?.goals ?? []);
  const still = horizons ? horizons.goals.filter((g) => !g.moving).length : 0;
  const short = (key: string) => fmtDayKeyParts(key, { weekday: "short", day: "numeric", month: "short" }, key);
  const rows = horizons ? sightRows(horizons) : [];
  return (
    <Section name="ontask" accent={ACCENT.ontask} id="today-ontask" sampled={!!sample} className={className}>
      <SectionHead title="Line of sight" icon={Crosshair} accent={ACCENT.ontask}
        meta={horizons ? <span className="hidden sm:inline text-[11px] whitespace-nowrap">{countWord(horizons.goals.length, "goal")}{still > 0 ? " · " + still + " not moving" : ""}{horizons.parked > 0 ? " · " + horizons.parked + " parked" : ""}</span> : undefined}
        actions={
          <>
            {sample && <SampleMark sample={sample} compact />}
            {/* The command line sits in the heading at desk width, where it costs no height; on a phone it is at the foot. */}
            {horizons && !sample && <div className="hidden md:block min-w-0"><SectionCommand section="Line of sight" inline placeholder="Tell me what to change here" /></div>}
            {horizons && (
              <button type="button" data-expand aria-expanded={expanded} aria-label={expanded ? "Collapse Line of sight" : "Expand Line of sight"} onClick={() => setExpanded((v) => !v)} title={expanded ? "Collapse the section" : "Expand: every item in every cell"}
                className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-ash hover:text-halo cursor-pointer whitespace-nowrap">
                {expanded ? <Minimize2 className="w-3.5 h-3.5" strokeWidth={1.8} /> : <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.8} />} <span className="hidden sm:inline">{expanded ? "Collapse" : "Expand"}</span>
              </button>
            )}
          </>
        } />
      {!horizons && <ErrorLine msg={error} feed="Goals" still="The rest of the page is unaffected." />}
      {!horizons && !error && unavailable && <div data-testid="not-set-up" className="text-ash text-[14px]">{unavailable.title}{unavailable.message ? ". " + unavailable.message : ""}</div>}
      {horizons && (
        <>
          <div data-sight className="flex flex-col min-w-0">
            {/* The heading row: what each column is, and how far it reaches. Desk width only; a phone labels each line instead. */}
            <div data-sight-head className="hidden md:grid grid-cols-[minmax(0,18fr)_minmax(0,19fr)_minmax(0,19fr)_minmax(0,16fr)] gap-x-4 px-2 pb-0 min-w-0">
              <span className="text-[12px] font-semibold text-pewter">Goal · its date</span>
              <span className="text-[14px] font-bold" style={{ color: "var(--hand)" }}>Today <span className="text-[12px] font-normal text-pewter">{short(date)}</span></span>
              <span className="text-[13px] font-bold" style={{ color: "var(--glow)" }}>This week <span className="text-[12px] font-normal text-pewter">To {short(addDays(date, 7))}</span></span>
              <span className="text-[13px] font-bold" style={{ color: "var(--glow)" }}>This month <span className="text-[12px] font-normal text-pewter">To {short(addDays(date, 31))}</span></span>
            </div>
            {rows.length === 0
              ? <div data-sight-empty className="text-ash text-[13.5px] px-2">No goal is active, and nothing is dated this month.</div>
              : rows.map((r) => <Row key={r.key} row={r} colors={colors} next={horizons.next ?? null} expanded={expanded} onMore={() => setExpanded(true)} hooks={hooks} />)}
          </div>
          {horizons.pace_stale && <div data-pace-stale className="text-[12.5px] text-pewter">The weekly and monthly counts are missing: the daily measure has not run in over a day.</div>}
          {!sample && <div className="md:hidden"><SectionCommand section="Line of sight" placeholder="Tell me what to change here" /></div>}
        </>
      )}
    </Section>
  );
}
