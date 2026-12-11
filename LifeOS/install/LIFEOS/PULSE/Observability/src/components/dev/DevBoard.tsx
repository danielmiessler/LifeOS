"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { parseFocus, selectAgents, useAgentsSelection } from "@/lib/agents-selection";
import { useDevRuns, useDevSample, useDevView } from "@/hooks/useDev";
import SampleMark from "@/components/SampleMark";
import { EmptyStage, RunBody, RunPicker, StageSkeleton, TeamStyles, useNow } from "@/components/teams/TeamsBoard";
import { fmtAgo, type RunSummary } from "@/components/teams/model";
import { devSelection, devViewRow, orderDevRuns, pickerRunsFor, resolveDevRun, selectsDevRun, type DevIsa, type DevRunSummary } from "./dev-model";

/**
 * The Development tab on /agents (Pulse ISA F26): regular work, done without a team, drawn the way Team Development
 * draws a team run. One session at a time: the main session as the lead card, each agent it spawned as a member
 * card, its briefs and hand-backs as the lines between them, its road to done, its thread and its tape.
 *
 * It is a reader only. Sessions appear here by themselves; nothing on this tab starts, steers or answers anything,
 * and nothing it reads is written by the session for its sake (the projection is the Agents system's, ISA F7).
 *
 * The session on screen is the page's one selection (`run:<Work board row>`), so a card picked on the Work board
 * opens here as the same session and the band above /agents follows a pick made here. A session that worked on
 * several ISAs names each one; picking one selects its row, so the band and the view move to that ISA together.
 *
 * On an install where no work session has ever run, the list is the shipped sample (Pulse ISA F67): the tab draws it
 * whole under its Sample mark, and each sampled session's view comes from the sample, never from the daemon.
 */

/**
 * A session's size in the list: the agents it spawned. No working count here: the list reads no transcript, so it
 * cannot tell a working agent from an idle one, and a guessed count disagreed with the cards (2026-11-17). The band
 * of the session on screen carries the real one.
 */
function devRunSize(r: RunSummary): string {
  const d = r as DevRunSummary;
  return `${d.agents} ${d.agents === 1 ? "agent" : "agents"}`;
}

/**
 * When a session was last active (ISC-609): "active 3m ago" from the list's `lastActive`. Before the list carries
 * it, the nearest honest word: when it finished, else when it started.
 */
function devRunWhen(r: RunSummary, now: number): string {
  const d = r as DevRunSummary;
  if (d.lastActive) return `active ${fmtAgo(d.lastActive, now)}`;
  if (r.ended) return `ended ${fmtAgo(r.ended, now)}`;
  return r.started ? `started ${fmtAgo(r.started, now)}` : "start unknown";
}

export default function DevBoard() {
  const runs = useDevRuns();
  const sample = useDevSample()?.tag ?? null;
  const shared = useAgentsSelection();
  // Sessions that spawned agents lead (ISC-608): the row takes live sessions in this order, so one with no agents is
  // drawn only while the row has room, and every other session waits in the collapsed list.
  const list = useMemo(() => orderDevRuns(runs.data ?? []), [runs.data]);
  const run = resolveDevRun(list, shared);
  // Nothing on this tab selected (or a selection this list does not hold): the first listed session becomes the
  // page's selection, as the Team tab does, so the band above shows what this tab shows.
  useEffect(() => {
    if (run && !selectsDevRun(shared, run)) selectAgents(devSelection(run));
  }, [run, shared]);
  const sessionId = run?.id ?? null;
  // The view is read for the selected Work board row, the row the band above draws, so both name the same ISA.
  const row = run ? devViewRow(run, shared) : null;
  const view = useDevView(sessionId, row, run?.live ?? false);
  const now = useNow(1000);
  const [focus, setFocus] = useState<string | null>(null);

  useEffect(() => setFocus(null), [sessionId]);

  // The session on screen names the ISA it is showing. The list describes each session by its default row, so when
  // another row is selected its chip takes that ISA's title and drops the default row's count rather than pair one
  // ISA's name with another's numbers (ISC-606, ISC-607).
  const pickerRuns = useMemo(() => pickerRunsFor(list, sessionId, row), [list, sessionId, row]);

  const pick = (id: string) => {
    const r = list.find((x) => x.id === id);
    if (r) selectAgents(devSelection(r));
  };

  return (
    <div className="w-full max-w-[1680px] mx-auto px-3 sm:px-5 lg:px-6 pt-3 pb-5 space-y-5 min-w-0" data-tab="dev">
      <TeamStyles />

      {runs.isLoading ? (
        <StageSkeleton label="Loading the session" />
      ) : list.length === 0 ? (
        <EmptyStage empty="dev" nodes={["Session", "Explore", "Opus", "Sonnet"]} eyebrow="Regular sessions" title="No Sessions Yet">
          <p className="mt-3 text-bone font-medium text-[16px] leading-relaxed">
            Regular sessions appear here by themselves, with nothing to start. Each one is drawn as its main session and
            the agents it spawned: who it briefed, what came back, what each agent touched, and which criteria close.
          </p>
          <p className="mt-3 text-ash font-medium text-[14px]">Work done by a team is under the Team tab.</p>
          {runs.isError && <p className="mt-3 text-[13.5px] font-semibold" style={{ color: "var(--warn)" }}>The sessions record is not being served yet; sessions appear here once it is.</p>}
        </EmptyStage>
      ) : (
        <>
          {sample && <div data-dev-sample className="min-w-0"><SampleMark sample={sample} compact /></div>}
          {/* Drawn even for a single session: the row entry is where its title is seen (the band's is for readers). */}
          <RunPicker
            label="Sessions"
            noun="sessions"
            runs={pickerRuns}
            active={sessionId}
            onPick={pick}
            now={now}
            detail={devRunSize}
            when={devRunWhen}
          />
          {/* Keyed by session, so an open list of ISAs never carries over to another session. */}
          {run && <IsaSwitch key={run.id} run={run} row={row} />}
          {view.isLoading ? (
            <StageSkeleton label="Loading the session" />
          ) : !view.data ? (
            <div className="halo-section pt-4 text-ash text-[15px] font-medium">
              This session&apos;s view could not be read{view.error ? `: ${view.error.message}` : "."}
            </div>
          ) : (
            <RunBody view={view.data} now={now} focus={focus} setFocus={setFocus} races={null} raceUnavailable={false} />
          )}
        </>
      )}
    </div>
  );
}

/**
 * The ISAs one session worked on (ISC-607), shown when there is more than one: the one on screen, then "Also worked
 * on" and the others. Picking one selects its Work board row (`run:<row>`), so the band above and the view below
 * both move to that ISA. Only rows of this session that are valid selections are offered.
 *
 * It keeps to one line (Pulse ISA F39, ISC-744): with one other ISA it is named outright; with more, they wait behind
 * a count that opens them in a row under it.
 */
function IsaSwitch({ run, row }: { run: DevRunSummary; row: string | null }) {
  const [open, setOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const isas = run.isas.filter((i) => run.rows.includes(i.row) && parseFocus(`run:${i.row}`));
  if (isas.length < 2) return null;
  const current = isas.find((i) => i.row === row) ?? isas[0];
  const others = isas.filter((i) => i !== current);
  const item = (i: DevIsa) => {
    const on = i === current;
    return (
      <button
        key={i.row}
        type="button"
        data-isa-row={i.row}
        aria-current={on ? "true" : undefined}
        title={i.isa ?? i.title}
        onClick={() => {
          setOpen(false);
          selectAgents({ kind: "run", id: i.row });
        }}
        className={`text-left text-[14px] [overflow-wrap:anywhere] ${on ? "font-bold text-hand" : "font-semibold text-bone hover:text-halo underline decoration-dotted underline-offset-4"}`}
      >
        {i.title}
      </button>
    );
  };
  const folded = others.length > 1;
  return (
    <nav
      aria-label="ISAs this session worked on"
      data-isa-switch
      className="min-w-0"
      style={{ marginTop: 10 }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
        moreRef.current?.focus();
      }}
    >
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 min-w-0">
        <span className="text-[12.5px] font-semibold text-pewter">Showing</span>
        {item(current)}
        <span className="text-[12.5px] font-semibold text-pewter">Also worked on</span>
        {folded ? (
          <button
            ref={moreRef}
            type="button"
            data-isa-more={others.length}
            aria-controls={`isa-more-${run.id}`}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            className="flex items-center gap-1.5 text-[13px] font-semibold text-ash hover:text-halo whitespace-nowrap transition-colors"
          >
            {`${others.length} other ISAs`}
            <svg aria-hidden width="10" height="10" viewBox="0 0 10 10" className="transition-transform motion-reduce:transition-none" style={{ transform: open ? "rotate(180deg)" : "none" }}>
              <path d="M1.5 3.5 5 7l3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        ) : (
          others.map(item)
        )}
      </div>
      {folded && (
        <div id={`isa-more-${run.id}`} hidden={!open} className={open ? "mt-1.5 flex flex-wrap items-baseline gap-x-4 gap-y-1.5 min-w-0" : undefined}>
          {others.map(item)}
        </div>
      )}
    </nav>
  );
}
