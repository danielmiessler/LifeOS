"use client";

import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { alpha } from "./model";
import { isRunId, useRaceSample, useRaces, useTeamRuns, useTeamSample, useTeamView } from "@/hooks/useTeams";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";
import { selectAgents, useAgentsSelection } from "@/lib/agents-selection";
import { ApiError } from "@/lib/api";
import { DecisionCard } from "./DecisionCard";
import { RaceBoard } from "./RaceBoard";
import { RoomThread } from "./RoomThread";
import { previewOf, RoadToDone, RunBand } from "./RunHeader";
import { RunTape } from "./RunTape";
import { TeamStage } from "./TeamStage";
import { criteriaChip, defaultRun, fmtAgo, isNative, splitRuns, tapeLanes, summaryLive, type RaceWire, type RunSummary, type TeamViewWire } from "./model";
import { seriesColor } from "@/lib/halo-series";

/**
 * The Team Development tab on /agents (Team ISA F2, Pulse ISA F23): one agent-team run at a time, its lead and
 * members as live cards joined by the messages they send, the room threads in full, the decisions waiting on the
 * principal, the run's road to done, and the race between tracks. Past runs stay one click away.
 *
 * The run's body, its picker and its styles are exported: the Development tab (src/components/dev/DevBoard.tsx,
 * Pulse ISA F26) draws a regular session with these same pieces, so both tabs share one set of components.
 *
 * On an install where no Team run has ever started, the run list and the races are the shipped sample (Pulse ISA F67):
 * the tab draws them under their Sample marks, a sampled run's view comes from the sample, and nothing on it can be
 * answered.
 */

/** Motion for these tabs only. Time-based CSS, stilled for readers who ask for reduced motion. */
const TEAMS_CSS = `
.team-section-title { font-family: var(--jura); font-size: 17px; font-weight: 700; letter-spacing: 0.01em; text-transform: none; color: var(--halo); }
.team-spark { position: absolute; left: 0; top: 0; width: 7px; height: 7px; margin: -3.5px 0 0 -3.5px; border-radius: 999px; offset-rotate: 0deg; animation: team-spark 2.4s linear infinite; }
@keyframes team-spark { 0% { offset-distance: 0%; opacity: 0; } 12% { opacity: 1; } 88% { opacity: 1; } 100% { offset-distance: 100%; opacity: 0; } }
/* Halo: the only ambient motion is the flow (sparks on message lines, the live rail). Beads stay still. */
.team-dot-live { }
@keyframes team-breathe { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.team-rail-live { background-size: 200% 100% !important; animation: team-rail 2.6s linear infinite; }
@keyframes team-rail { from { background-position: 100% 0; } to { background-position: -100% 0; } }
.team-msg:target { outline: 1px solid var(--accent-soft); outline-offset: 2px; }
/* A card lays out by its own width, not the window's (ISC-614): four stats side by side when it has the room, two by
   two below 380 px, so labels never run into each other and values are never cut to a letter. */
.team-card { container-type: inline-size; }
.team-stats { grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr) minmax(0, 0.8fr) minmax(0, 1.05fr); }
@container (max-width: 379px) { .team-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (prefers-reduced-motion: reduce) {
  .team-spark { animation: none; offset-distance: 50%; opacity: 0.9; }
  .team-dot-live, .team-rail-live { animation: none; }
}
`;

/** The tab's styles: the section titles and the flow motion on message lines. Both tabs mount it once. */
export function TeamStyles() {
  return <style>{TEAMS_CSS}</style>;
}

export function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

export default function TeamsBoard() {
  const runs = useTeamRuns();
  const races = useRaces();
  const sample = useTeamSample()?.tag ?? null;
  const raceSample = useRaceSample();
  // The run on this tab is the page's one selection (src/lib/agents-selection.ts), so the band above /agents
  // shows the same run: a pick here, or the newest run while nothing on this tab has been picked.
  const shared = useAgentsSelection();
  const selected = shared?.kind === "team" ? shared.id : null;
  const setSelected = (id: string) => selectAgents({ kind: "team", id });
  const list = runs.data ?? [];
  const runId = selected && list.some((r) => r.id === selected) ? selected : defaultRun(list)?.id ?? null;
  useEffect(() => {
    if (runId && isRunId(runId) && runId !== selected) selectAgents({ kind: "team", id: runId });
  }, [runId, selected]);
  const summary = list.find((r) => r.id === runId) ?? null;
  const view = useTeamView(runId, summary ? summary.ended === null : false);
  const now = useNow(1000);
  const [focus, setFocus] = useState<string | null>(null);

  useEffect(() => setFocus(null), [runId]);

  const raceUnavailable = races.error instanceof ApiError && races.error.status === 404;

  return (
    <div className="w-full max-w-[1680px] mx-auto px-3 sm:px-5 lg:px-6 pt-3 pb-5 space-y-5 min-w-0" data-tab="teams">
      <TeamStyles />

      {runs.isLoading ? (
        <StageSkeleton />
      ) : list.length === 0 ? (
        <StartHint unreachable={runs.isError} races={races.data ?? []} raceUnavailable={raceUnavailable || races.isError} />
      ) : (
        <>
          {sample && <div data-teams-sample className="min-w-0"><SampleMark sample={sample} compact /></div>}
          {/* Drawn even for a single run: the row entry is where the run's title is seen (the band's is for readers). */}
          <RunPicker label="Team runs" noun="runs" runs={list} active={runId} onPick={setSelected} now={now} detail={teamRunSize} />
          {view.isLoading ? (
            <StageSkeleton />
          ) : !view.data ? (
            <div className="halo-section pt-4 text-ash text-[15px] font-medium">
              This run&apos;s view could not be read{view.error ? `: ${view.error.message}` : "."}
            </div>
          ) : (
            <RunBody view={view.data} now={now} focus={focus} setFocus={setFocus} races={races.data ?? []} raceUnavailable={raceUnavailable || races.isError} raceSample={raceSample} />
          )}
        </>
      )}
    </div>
  );
}

/** A team run's size in the run list: its members, or its messages when the list does not count members. */
function teamRunSize(r: RunSummary): string {
  if (r.members !== null) return `${r.members} ${r.members === 1 ? "member" : "members"}`;
  return r.messages !== null ? `${r.messages} ${r.messages === 1 ? "message" : "messages"}` : "";
}

/**
 * One run's body: the band, the stage, the road to done, the thread, the tape and the decisions. A team run adds the
 * strip of decisions waiting on the principal and the race board. A regular session (`run.track: "native"`) is
 * drawn with the same parts in its own words, and every decision is a record: nothing here can answer one.
 */
export function RunBody({
  view,
  now,
  focus,
  setFocus,
  races,
  raceUnavailable,
  raceSample = null,
}: {
  view: TeamViewWire;
  now: number;
  focus: string | null;
  setFocus: (n: string | null) => void;
  /** The race board's races; null draws no race board (a regular session never races). */
  races: RaceWire[] | null;
  raceUnavailable: boolean;
  /** The races' Sample tag while they are the shipped sample; the race board then carries its mark. */
  raceSample?: SampleTag | null;
}) {
  const live = view.run.ended === null;
  const native = isNative(view);
  const pending = view.decisions.filter((d) => d.answer === null);
  const decided = view.decisions.filter((d) => d.answer !== null);
  const color = (n: string) => view.run.roster.find((r) => r.name === n)?.color ?? "var(--ash)";
  const roomTitle = (id: string | null) => (id ? view.rooms.find((r) => r.id === id)?.title ?? id : null);
  const raceForRun = useMemo(() => {
    if (!races) return null;
    const own = races.filter((r) => r.arms.some((a) => a.run === view.run.id));
    return own.length ? own : races;
  }, [races, view.run.id]);
  // The tape gives a lane to each card on the stage and to a followed agent from the fold; the rest share one lane.
  const lanes = useMemo(() => tapeLanes(view.members, focus), [view.members, focus]);

  const health = view.recordHealth;
  const [pendingOpen, setPendingOpen] = useState(false);

  return (
    <>
      {health && health.status !== "ok" && (
        <div role="alert" data-record-health={health.status} className="border-l-2 pl-4 py-1.5 text-[14px] leading-snug" style={{ borderColor: "var(--flare)", color: "var(--flare)" }}>
          <div className="font-bold">Part of this {native ? "session" : "run"}&apos;s record could not be read, so some cards may be empty or behind.</div>
          {health.files.length > 0 && (
            <ul className="mt-1 font-mono text-[12px] break-all text-ash">
              {health.files.map((f) => <li key={f}>{f}</li>)}
            </ul>
          )}
        </div>
      )}
      <RunBand view={view} now={now} live={live} />

      {!native && pending.length > 0 && (
        <section aria-labelledby="team-pending-title" data-pending-strip={pendingOpen ? "open" : "closed"} className="halo-section">
          <button
            type="button"
            onClick={() => setPendingOpen((v) => !v)}
            aria-expanded={pendingOpen}
            className="w-full flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 py-2.5 text-left min-w-0"
          >
            <span aria-hidden className="team-dot-live shrink-0" style={{ width: 8, height: 8, borderRadius: 99, background: "var(--warn)" }} />
            <span id="team-pending-title" className="shrink-0 text-[14px] font-bold" style={{ color: "var(--warn)" }}>
              {pending.length === 1 ? "One decision waits on you" : `${pending.length} decisions wait on you`}
            </span>
            {/* Phone: the question drops to its own full-width line instead of truncating to "Add t…". */}
            <span className="min-w-0 order-last basis-full sm:order-none sm:basis-0 sm:flex-1 sm:truncate text-[14px] font-medium text-bone">{pending[0].question}</span>
            <span className="shrink-0 ml-auto sm:ml-0 rounded-md px-3 py-1 text-[13px] font-bold border text-hand" style={{ borderColor: "var(--hand)" }}>
              {pendingOpen ? "Close" : "Answer"}
            </span>
          </button>
          {pendingOpen && (
            <div className={`grid gap-x-8 gap-y-5 pb-3 ${pending.length > 1 ? "xl:grid-cols-2" : ""}`}>
              {pending.map((d) => (
                <DecisionCard key={d.id} runId={view.run.id} decision={d} color={color(d.from)} roomTitle={roomTitle(d.room)} now={now} />
              ))}
            </div>
          )}
        </section>
      )}

      <section aria-labelledby="team-stage-title" data-team-stage className="halo-section">
        <div className="flex items-baseline justify-between gap-2 flex-wrap mb-4 lg:mb-5">
          <h3 id="team-stage-title" className="team-section-title">{native ? "The Session" : "The Team"}</h3>
          <span className="text-[12.5px] font-semibold text-pewter">
            {native ? "Lines are briefs, messages and hand-backs. Tap a card to follow one agent." : "Lines are messages. Tap a card to follow one member."}
          </span>
        </div>
        <TeamStage view={view} now={now} live={live} focus={focus} onFocus={setFocus} />
      </section>

      <RoadToDone view={view} />

      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] items-start">
        <RoomThread view={view} now={now} focus={focus} onClearFocus={() => setFocus(null)} />
        <div className="space-y-8 min-w-0">
          <RunTape view={view} now={now} live={live} lanes={lanes} />
          <section aria-labelledby="team-decided-title" className="halo-section">
            <div className="flex items-baseline justify-between gap-2">
              <h3 id="team-decided-title" className="team-section-title">Decisions</h3>
              <span className="font-mono text-[12px] text-pewter">
                {native ? `${view.decisions.length} asked · ${decided.length} answered` : `${pending.length} waiting · ${decided.length} decided`}
              </span>
            </div>
            {native ? (
              view.decisions.length === 0 ? (
                <p className="mt-2 text-[14px] font-medium text-ash leading-snug">Nothing was put to you in this session. A question it asks you lands here as a record of what was asked and what you answered in the terminal.</p>
              ) : (
                <div className="mt-3 space-y-2.5">
                  {view.decisions.map((d) => (
                    <DecisionCard key={d.id} runId={view.run.id} decision={d} color={color(d.from)} roomTitle={null} now={now} compact readOnly track="native" />
                  ))}
                </div>
              )
            ) : view.decisions.length === 0 ? (
              <p className="mt-2 text-[14px] font-medium text-ash leading-snug">No decision has been put to you in this run. When a choice belongs to you, it lands here as a card you answer with one click.</p>
            ) : decided.length === 0 ? (
              <p className="mt-2 text-[14px] font-medium text-ash">Every open decision is above.</p>
            ) : (
              <div className="mt-3 space-y-2.5">
                {decided.map((d) => (
                  <DecisionCard key={d.id} runId={view.run.id} decision={d} color={color(d.from)} roomTitle={roomTitle(d.room)} now={now} compact />
                ))}
              </div>
            )}
          </section>
          {raceForRun && (
            <div className="space-y-2 min-w-0">
              {raceSample && <div data-race-sample className="min-w-0"><SampleMark sample={raceSample} compact /></div>}
              <RaceBoard races={raceForRun} unavailable={raceUnavailable} />
            </div>
          )}
        </div>
      </div>
    </>
  );
}

/**
 * How many runs the closed row draws (ISC-743, ISC-750): three entries and the collapsed control sit on one line at
 * 1440 and stay under 220 px stacked at 390. Live runs past it wait in the collapsed list.
 */
export const RUN_ROW_CAP = 3;

/**
 * How much of a title a row entry shows (ISC-743, ISC-750: the row's height is bounded however long the titles are).
 * The cut is in words, so nothing runs under its neighbour; a line clamp holds the bound for any title that still
 * wraps. The full title is in the entry for screen readers and its tooltip, and in the opened list.
 */
const ROW_TITLE_CHARS = 44;
const ROW_TITLE_PHONE = 34;

/** The most roster swatches an opened-list entry draws: a run with a hundred members shows a few. */
const REST_SWATCHES = 8;

/** A run's live state as the list draws it: a lit dot for a live run, a hollow ring for a finished one. */
function RunDot({ live }: { live: boolean }) {
  return (
    <span
      aria-hidden
      className={`shrink-0 ${live ? "team-dot-live" : ""}`}
      style={{ width: 7, height: 7, borderRadius: 99, background: live ? "var(--hand)" : "transparent", boxShadow: live ? "none" : "inset 0 0 0 1.5px var(--pewter)" }}
    />
  );
}

/** A title cut for the row: the words that fit in `max` characters and an ellipsis, or the title when it is short. */
function rowTitle(title: string, max: number): string {
  const cut = previewOf(title, max);
  return cut === title ? title : `${cut}…`;
}

/**
 * The run list above the body (Pulse ISA F39): one quiet row of the live runs, plus the run on screen when it is a
 * finished one (`splitRuns` decides which, never this component), the one on screen underlined. Every other run
 * waits behind one control at the row's end that says how many there are; opened, it lists them under the row,
 * newest first, title, roster, when, size and criteria, and a pick puts that run on screen and closes the list.
 *
 * It holds no state itself (the open list lives in RunListFrame), so the entries it hands over can be read as they are.
 */
export function RunPicker({
  label,
  noun = "runs",
  runs,
  active,
  onPick,
  now,
  detail,
  when,
  cap = RUN_ROW_CAP,
}: {
  label: string;
  /** The plural the collapsed control counts in: "runs" on the Team tab, "sessions" on the Native tab. */
  noun?: string;
  runs: RunSummary[];
  active: string | null;
  onPick: (id: string) => void;
  now: number;
  /** How big a run is, in the tab's own words: "4 members", "3 agents". */
  detail: (r: RunSummary) => string;
  /** The time beside Live or Finished; a team run gives when it started. */
  when?: (r: RunSummary, now: number) => string;
  cap?: number;
}) {
  // The rest comes live first, and restLive counts the live ones (splitRuns): they are named on the control and set
  // apart in the opened list.
  const { drawn, rest, restLive: liveRest } = splitRuns(runs, active, cap);
  const grouped = liveRest > 0 && liveRest < rest.length;
  const status = (r: RunSummary) => `${summaryLive(r) ? "Live" : "Finished"} · ${when ? when(r, now) : r.started ? fmtAgo(r.started, now) : "start unknown"}`;

  const row = drawn.map((r) => {
    const on = r.id === active;
    const live = summaryLive(r);
    const size = detail(r);
    const wide = rowTitle(r.title, ROW_TITLE_CHARS);
    const phone = rowTitle(r.title, ROW_TITLE_PHONE);
    return (
      <button
        key={r.id}
        type="button"
        onClick={() => onPick(r.id)}
        aria-current={on ? "true" : undefined}
        data-run={r.id}
        title={wide === r.title && phone === r.title ? undefined : r.title}
        className="-mb-px border-b-2 pb-1 pt-0.5 sm:pb-1.5 sm:pt-1 text-left basis-full sm:basis-auto sm:max-w-[420px] min-w-0 transition-colors hover:border-[color:var(--halo)]"
        style={{ borderColor: on ? "var(--hand)" : "transparent" }}
      >
        <span className="flex items-center gap-2 min-w-0">
          <RunDot live={live} />
          <span className="sr-only">{r.title}</span>
          <span
            aria-hidden
            data-clip="preview"
            className={(on ? "text-[15px] font-bold text-hand" : "text-[14.5px] font-semibold text-bone") + " min-w-0 leading-snug line-clamp-1 [overflow-wrap:anywhere]"}
          >
            <span className="sm:hidden">{phone}</span>
            <span className="hidden sm:inline">{wide}</span>
          </span>
        </span>
        <span data-clip="preview" className="sm:mt-0.5 flex flex-wrap items-center gap-x-2 pl-[15px] font-mono text-[12px] leading-snug max-h-[1.375em] sm:max-h-[2.75em] overflow-hidden">
          <span style={{ color: live ? "var(--hand)" : "var(--pewter)" }}>{status(r)}</span>
          {size && <span className="text-pewter">{`· ${size}`}</span>}
          {/* On a phone the row keeps one meta line; the criteria count is in the band for the run on screen. */}
          {r.criteria && <span className="hidden sm:inline text-pewter">{`· ${criteriaChip(r.criteria)}`}</span>}
        </span>
      </button>
    );
  });

  return (
    <RunListFrame label={label} noun={noun} row={row} count={rest.length} live={liveRest}>
      {rest.map((r, i) => {
        const live = summaryLive(r);
        // With both live and finished runs waiting, each group opens on a small label so the live ones read as a set.
        const opensGroup = i === 0 ? live : !live && summaryLive(rest[i - 1]);
        const groupHead = grouped && opensGroup ? (
          <li key={`group-${live ? "live" : "finished"}`} data-run-rest-group={live ? "live" : "finished"} aria-hidden className={`col-span-full pt-2 pb-0.5 text-[12px] font-semibold ${live ? "text-hand" : "text-pewter"}`}>
            {live ? `Live · ${liveRest}` : `Finished · ${rest.length - liveRest}`}
          </li>
        ) : null;
        const size = [detail(r), r.messages !== null ? `${r.messages} ${r.messages === 1 ? "message" : "messages"}` : ""].filter(Boolean).join(" · ");
        return (
          <Fragment key={r.id}>
          {groupHead}
          <li className="min-w-0 border-b border-line-1 last:border-b-0">
            <button
              type="button"
              data-run-rest-item={r.id}
              onClick={() => onPick(r.id)}
              className="w-full grid grid-cols-[7px_minmax(0,1fr)] lg:grid-cols-[7px_minmax(0,1fr)_12.5rem_12rem_8.5rem] items-baseline gap-x-3 gap-y-0.5 py-1.5 text-left transition-colors hover:bg-[color:var(--surface-1)]"
            >
              <RunDot live={live} />
              <span className="min-w-0 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                <span className="min-w-0 text-[14px] font-semibold text-bone leading-snug [overflow-wrap:anywhere]">{r.title}</span>
                {r.colors.length > 0 && (
                  <span className="flex -space-x-1 shrink-0" aria-hidden>
                    {r.colors.slice(0, REST_SWATCHES).map((c, i) => <span key={i} style={{ width: 8, height: 8, borderRadius: 99, background: c, outline: "1.5px solid var(--midnight)" }} />)}
                  </span>
                )}
              </span>
              <span className="col-start-2 lg:col-start-auto flex flex-wrap gap-x-3 lg:contents font-mono text-[12px] leading-snug">
                <span style={{ color: live ? "var(--hand)" : "var(--pewter)" }}>{status(r)}</span>
                <span className="text-pewter">{size}</span>
                <span className="text-pewter">{r.criteria ? criteriaChip(r.criteria) : "No criteria"}</span>
              </span>
            </button>
          </li>
          </Fragment>
        );
      })}
    </RunListFrame>
  );
}

/**
 * The run list's frame: the row, the one control that opens the rest, and the opened list under the row. It is in
 * the page while closed but drawn only while open, so the closed list takes no height and the team keeps its place.
 * A pick closes it and puts focus on the picked run's entry in the row; Escape inside the list closes it and puts
 * focus back on the control. When nothing is left to list it closes, so a control that comes back comes back closed.
 */
function RunListFrame({ label, noun, row, count, live, children }: { label: string; noun: string; row: ReactNode; count: number; live: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const navRef = useRef<HTMLElement>(null);
  const controlRef = useRef<HTMLButtonElement>(null);
  const focusAfterPick = useRef<string | null>(null);
  const shown = open && count > 0;
  const one = noun.replace(/s$/, "");

  useEffect(() => {
    if (count === 0 && open) setOpen(false);
  }, [count, open]);
  // The picked run joins the row once the selection lands; focus follows it there.
  useEffect(() => {
    const id = focusAfterPick.current;
    if (!id || !navRef.current) return;
    const entry = Array.from(navRef.current.querySelectorAll<HTMLElement>("[data-run]")).find((el) => el.dataset.run === id);
    if (entry) {
      focusAfterPick.current = null;
      entry.focus();
    }
  });

  return (
    // The list opens the tab body: no gap above it beyond the body's own padding.
    <nav
      ref={navRef}
      aria-label={label}
      className="border-b border-line-1 min-w-0"
      style={{ marginTop: 0 }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !shown) return;
        e.stopPropagation();
        setOpen(false);
        controlRef.current?.focus();
      }}
    >
      <div className="flex flex-wrap sm:flex-nowrap items-end gap-x-6 gap-y-1 sm:gap-y-2 min-w-0">
        {row}
        {count > 0 && (
          <button
            ref={controlRef}
            type="button"
            data-run-rest={count}
            data-run-rest-live={live > 0 ? live : undefined}
            aria-expanded={shown}
            aria-controls={listId}
            onClick={() => setOpen((v) => !v)}
            className="sm:ml-auto shrink-0 flex items-center gap-1.5 pb-2 pt-1 sm:pb-2.5 text-[13px] font-semibold text-ash hover:text-halo whitespace-nowrap transition-colors"
          >
            {live > 0 ? (
              // The live ones waiting are named first, in the live colour: they are what the reader came for.
              <span>
                <span className="text-hand">{`${live} more live ${live === 1 ? one : noun}`}</span>
                {count > live && ` · ${count - live} finished`}
              </span>
            ) : (
              `${count} more ${count === 1 ? one : noun}`
            )}
            <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className="transition-transform motion-reduce:transition-none" style={{ transform: shown ? "rotate(180deg)" : "none" }}>
              <path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        )}
      </div>
      {count > 0 && (
        <ul
          id={listId}
          data-run-rest-list
          hidden={!shown}
          aria-label={`Every other ${one}, newest first`}
          onClick={(e) => {
            const item = (e.target as HTMLElement).closest<HTMLElement>("[data-run-rest-item]");
            if (!item) return;
            focusAfterPick.current = item.dataset.runRestItem ?? null;
            setOpen(false);
          }}
          className={shown ? "grid gap-x-10 min-[1800px]:grid-cols-2 pt-1 pb-2 border-t border-line-1" : undefined}
        >
          {children}
        </ul>
      )}
    </nav>
  );
}

// The sample team graph: members are nodes whose message lines must be told apart, so each member
// takes a Halo series colour, as live roster members do.
const DEMO_NODES = [
  { name: "Lead", color: seriesColor(6), x: 50, y: 16 },
  { name: "Engineer", color: seriesColor(5), x: 16, y: 78 },
  { name: "Designer", color: seriesColor(4), x: 50, y: 84 },
  { name: "Prover", color: seriesColor(3), x: 84, y: 78 },
];

/** The empty state's frame: a sample graph beside what the tab is for. `nodes` renames the sample's cards. */
export function EmptyStage({ empty, nodes, eyebrow, title, children }: { empty: string; nodes?: string[]; eyebrow: string; title: string; children: ReactNode }) {
  const demo = DEMO_NODES.map((n, i) => ({ ...n, name: nodes?.[i] ?? n.name }));
  const lead = demo[0];
  return (
    <section data-empty={empty} className="halo-section">
      <div className="grid lg:grid-cols-2 items-center gap-8 py-6 md:py-10">
        <div className="relative mx-auto w-full max-w-[420px] aspect-[4/3]" aria-hidden>
          <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 w-full h-full">
            {demo.slice(1).map((n) => (
              <path key={n.name} d={`M ${lead.x} ${lead.y} C ${lead.x} ${(lead.y + n.y) / 2}, ${n.x} ${(lead.y + n.y) / 2}, ${n.x} ${n.y}`} fill="none" stroke={n.color} strokeOpacity={0.45} strokeWidth={0.6} vectorEffect="non-scaling-stroke" />
            ))}
          </svg>
          {demo.map((n) => (
            <span key={n.name} className="glass absolute -translate-x-1/2 -translate-y-1/2 rounded-md px-3 py-1.5 text-[13.5px] font-bold whitespace-nowrap" style={{ left: `${n.x}%`, top: `${n.y}%`, color: n.color, border: `1px solid ${alpha(n.color, 0.33)}` }}>
              {n.name}
            </span>
          ))}
        </div>
        <div className="text-center lg:text-left">
          <div className="text-[12.5px] font-semibold text-pewter">{eyebrow}</div>
          <h2 className="mt-2 text-halo font-light" style={{ fontSize: "clamp(1.8rem, 3vw, 2.6rem)", textTransform: "none" }}>{title}</h2>
          {children}
        </div>
      </div>
    </section>
  );
}

/** No runs yet: what the tab is for and the one word that starts a run (Team ISA ISC-24). */
function StartHint({ unreachable, races, raceUnavailable }: { unreachable: boolean; races: RaceWire[]; raceUnavailable: boolean }) {
  return (
    <div className="space-y-5">
      <EmptyStage empty="teams" eyebrow="Team track" title="No Team Runs Yet">
        <p className="mt-3 text-bone font-medium text-[16px] leading-relaxed">
          Start one from any session: type <code className="font-mono text-halo bg-surface-1 rounded-sm px-1.5 py-0.5">tt</code> and your ask. A lead forms a team of specialists, and you watch them here as they work: who is on what, what they say to each other, what they change, what it costs, and which criteria close.
        </p>
        <p className="mt-3 text-ash font-medium text-[14px]">
          <code className="font-mono text-bone bg-surface-1 rounded-sm px-1">tt race</code> and an ask runs it on both tracks and scores them side by side.
        </p>
        {unreachable && <p className="mt-3 text-[13.5px] font-semibold" style={{ color: "var(--warn)" }}>The teams record is not being served yet; runs appear here once it is.</p>}
      </EmptyStage>
      <RaceBoard races={races} unavailable={raceUnavailable} />
    </div>
  );
}

export function StageSkeleton({ label = "Loading the team run" }: { label?: string }) {
  return (
    <div className="space-y-4" aria-busy="true" aria-label={label}>
      {[120, 380, 260].map((h, i) => (
        <div key={i} className="rounded-md bg-surface-1 animate-pulse" style={{ height: h }} />
      ))}
    </div>
  );
}
