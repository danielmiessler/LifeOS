"use client";

// The top band of /agents, the Dossier: its header reflects whatever is actively selected.
//
//   the page    whatever is selected on /agents stands on the lit table rim as a tilted sheet of smoked glass:
//               its title, its Ideal State line (a team run's ask) and its criteria lines with real ticks, opened
//               where the work has got to. With nothing selected, the most active climb.
//   the index   the Criteria panel (IsaFill): the numbered live climbs; the selection leads it when it is not one.
//   the clock   a 24-hour instrument as tall as the page. The hour ring carries runs alive per hour; lanes
//               outside it are the other live climbs (or a team run's members, by state); the selection is the
//               outer lit arc with its start dot; ticks inside the ring are its criteria closed per hour; the
//               centre reads running now, the selection's elapsed time, its state and its closes in the last hour.
//   the thread  one hand-coloured thread joins the page's stamp, the selection's index row and its lit arc.
//
// The selection is the page's one store (src/lib/agents-selection.ts): a Work card, a Teams run or an index row
// all write it, and ?focus= carries it in the address. One fill-in plays when the band first has data, never again
// and never under reduced motion. Nothing moves continuously. Every colour is a theme role.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { useApi } from "@/lib/api";
import { sampleOf, type SampleTag } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { selectAgents, useAgentsSelection, type AgentsSelection } from "@/lib/agents-selection";
import { useTeamView } from "@/hooks/useTeams";
import type { AlgorithmApiResponse, AlgorithmState } from "@/types/algorithm";
import IsaFill, { indexNo, type ExtraRow } from "./IsaFill";
import {
  CLOCK,
  INDEX_ROWS,
  PAGE_LINES,
  arc,
  claimText,
  climbsOf,
  clockModel,
  elapsed,
  hhmm,
  pageWindow,
  polar,
  resolveSubject,
  subjectCells,
  type ClockModel,
  type LaneTone,
  type Subject,
  type TeamViewLike,
} from "./isa-band-model";

/** One query for the phone layout, shared by the CSS below and the code that sizes the page. */
const PHONE_MAX = 767;
const PHONE_QUERY = `(max-width: ${PHONE_MAX}px)`;
const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";
/** How long the one-time fill-in runs before the band settles. */
const FILL_MS = 2600;

function useMedia(query: string): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const mq = window.matchMedia(query);
      mq.addEventListener("change", onChange);
      return () => mq.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}

/** Where the run tabs remember whether the band is unfolded (Pulse ISA ISC-757): one key in this browser's localStorage. */
const DOSSIER_OPEN_KEY = "pulse.agents.dossier-open";

/** Whether the band was left unfolded. A missing or unreadable store reads as folded. */
export function readDossierOpen(store: Pick<Storage, "getItem"> | null): boolean {
  try {
    return store?.getItem(DOSSIER_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/** Remembers the fold. A store that refuses the write leaves the band working, only unremembered. */
export function writeDossierOpen(store: Pick<Storage, "setItem"> | null, open: boolean): void {
  try {
    store?.setItem(DOSSIER_OPEN_KEY, open ? "1" : "0");
  } catch {
    // private mode or a full store: the choice holds for this visit only
  }
}

/**
 * `foldable` is set on the run tabs (Native and Team, Pulse ISA F40): there the band opens on its title line and one
 * control unfolds it, so the team itself is high on the page. Work and Activity leave it unset and keep the band whole.
 */
export default function IsaDossier({ foldable = false, aside }: { foldable?: boolean; aside?: ReactNode } = {}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    setOpen(readDossierOpen(window.localStorage));
  }, []);
  const toggleFold = () =>
    setOpen((was) => {
      writeDossierOpen(window.localStorage, !was);
      return !was;
    });
  const q = useApi<AlgorithmApiResponse>("/api/algorithm", { refetchInterval: 30000, retry: false });
  const selection = useAgentsSelection();
  const team = useTeamView(selection?.kind === "team" ? selection.id : null, true);
  const phone = useMedia(PHONE_QUERY);
  const reduced = useMedia(REDUCED_QUERY);
  const [pinned, setPinned] = useState<string | null>(null);
  const [fill, setFill] = useState<"waiting" | "playing" | "done">("waiting");
  const ready = !!q.data;
  // A board or a team run never set up is drawn from its shipped sample (Pulse ISA F67): the band then carries the mark.
  const sample = sampleOf(q.data) ?? team.sample ?? null;

  // With nothing selected the most active climb stands on the table, pinned when the band first reads the board
  // so the 30-second refetch never swaps it; it moves on only when that climb stops climbing.
  const climbIds = climbsOf(q.data?.algorithms ?? []).map((s) => s.sessionId);
  const pinTo = pinned && climbIds.includes(pinned) ? null : climbIds[0] ?? null;
  useEffect(() => {
    if (pinTo) setPinned(pinTo);
  }, [pinTo]);

  // The fill-in plays once, when the board is first read; a new selection swaps the page without it.
  useEffect(() => {
    if (!ready || fill !== "waiting") return;
    setFill(reduced ? "done" : "playing");
  }, [ready, fill, reduced]);
  useEffect(() => {
    if (fill !== "playing") return;
    const t = setTimeout(() => setFill("done"), FILL_MS);
    return () => clearTimeout(t);
  }, [fill]);

  return (
    <DossierBand
      state={q.isPending ? "pending" : q.isError ? "error" : "ok"}
      rows={q.data?.algorithms ?? []}
      now={Date.now()}
      phone={phone}
      filling={fill === "playing"}
      selection={selection}
      team={team.data ?? null}
      pinnedId={pinned}
      onPick={(id) => selectAgents({ kind: "run", id })}
      fold={foldable ? { open, onToggle: toggleFold } : undefined}
      aside={aside}
      sample={sample}
    />
  );
}

/** Where the thread runs, in the band's own pixels. */
type Thread = { w: number; h: number; d: string[] };

/** The index tag for a selection with no index number: one short word, so it fits the number column. */
const SHORT_STOPPED: Record<string, string> = { finished: "done", camped: "camp", ended: "end" };
function kindLabel(s: Subject): string {
  return s.kind === "team" ? "team" : s.ended === null ? "run" : SHORT_STOPPED[s.status] ?? "run";
}

export function DossierBand({
  state,
  rows,
  now,
  phone,
  filling,
  selection,
  team,
  pinnedId,
  onPick,
  fold,
  aside,
  sample = null,
}: {
  state: "pending" | "error" | "ok";
  rows: readonly AlgorithmState[];
  now: number;
  phone: boolean;
  filling: boolean;
  selection: AgentsSelection | null;
  team: TeamViewLike | null;
  pinnedId: string | null;
  onPick: (sessionId: string) => void;
  /** On the run tabs the band can fold to its title line (Pulse ISA F40); without it the band is always whole. */
  fold?: { open: boolean; onToggle: () => void };
  /** Quiet marks on the title line's right, before the fold control (Pulse ISA F49: the health marks live here). */
  aside?: ReactNode;
  /** The Sample tag while the band draws a shipped sample (Pulse ISA F67, ISC-1325); its mark sits on the title line. */
  sample?: SampleTag | null;
}) {
  const folded = !!fold && !fold.open;
  const climbs = climbsOf(rows);
  const subject = resolveSubject(selection, rows, team, pinnedId, now);
  const clock = clockModel(rows, subject, now);

  // The selection's line in the index: its own numbered row when it is a listed climb, else a row of its own on top.
  const climbAt = subject && subject.kind === "climb" ? climbs.findIndex((s) => s.sessionId === subject.rowId) : -1;
  const listed = climbAt >= 0 && climbAt < INDEX_ROWS;
  const extra: ExtraRow | null =
    subject && !listed
      ? {
          key: subject.key,
          label: climbAt >= 0 ? indexNo(climbAt) : kindLabel(subject),
          title: subject.title,
          cells: subjectCells(subject),
          done: subject.done,
          total: subject.total,
        }
      : null;
  // The page's head names what the selection is: an ISA (with its index number), a team run, or a session with no ISA.
  const no = climbAt >= 0 ? `№ ${indexNo(climbAt)}` : subject?.kind === "team" ? "run" : subject && subject.ended !== null ? subject.status : "";
  const headWord = subject?.kind === "team" ? "TEAM" : subject && subject.claims.length === 0 && subject.total === 0 ? "SESSION" : "ISA";

  const bandRef = useRef<HTMLElement>(null);
  const stampRef = useRef<HTMLSpanElement>(null);
  const clockRef = useRef<SVGSVGElement>(null);
  const attachRef = useRef<SVGCircleElement>(null);
  const [thread, setThread] = useState<Thread | null>(null);
  const lit = clock.lit;

  // The thread is drawn to the boxes the browser laid out (the stamp and the clock stand on tilted glass), so both
  // ends are measured from marks on those sheets, never computed from the untilted geometry.
  const measure = useCallback(() => {
    const band = bandRef.current, stamp = stampRef.current, svg = clockRef.current;
    const row = band?.querySelector<HTMLElement>('.ds-row[aria-pressed="true"]');
    if (!band || !stamp || !svg || !row) {
      setThread((prev) => (prev === null ? prev : null));
      return;
    }
    const bb = band.getBoundingClientRect();
    const sb = stamp.getBoundingClientRect();
    const rb = row.getBoundingClientRect();
    const x = (v: number) => v - bb.left;
    const y = (v: number) => v - bb.top;
    const f = (v: number) => v.toFixed(1);
    const ry = y(rb.top + rb.height / 2);
    const d: string[] = [];
    // stamp → the selected row's left edge, only while the page stands beside the index
    const sx = x(sb.right) + 6, sy = y(sb.top + sb.height / 2), tx = x(rb.left) - 4;
    if (tx > sx) d.push(`M${f(sx)} ${f(sy)}C${f(sx + (tx - sx) * 0.9)} ${f(sy)} ${f(tx - (tx - sx) * 0.9)} ${f(ry)} ${f(tx)} ${f(ry)}`);
    // the selected row's right edge → its lit arc, at the mark the clock draws at the point nearest the index (nine
    // o'clock when the arc passes it), so the thread never crosses the dial; only while the clock stands beside the index
    const rx = x(rb.right) + 4;
    const attach = attachRef.current;
    if (attach && lit) {
      const ab = attach.getBoundingClientRect();
      const ex = x(ab.left + ab.width / 2), ey = y(ab.top + ab.height / 2);
      if (ex > rx + 8) {
        const mid = rx + (ex - rx) * 0.55;
        d.push(`M${f(rx)} ${f(ry)}C${f(mid)} ${f(ry)} ${f(mid)} ${f(ey)} ${f(ex)} ${f(ey)}`);
      }
    }
    const next: Thread = { w: Math.round(bb.width), h: Math.round(bb.height), d };
    setThread((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, [lit]);

  const shapeKey = `${state}|${subject?.key ?? ""}|${phone}|${climbs.map((s) => s.sessionId).join(",")}|${lit ? `${lit.a0.toFixed(1)}:${lit.a1.toFixed(1)}` : ""}`;
  useLayoutEffect(measure, [measure, shapeKey]);
  useEffect(() => {
    const band = bandRef.current;
    if (!band) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(band);
    let live = true;
    document.fonts?.ready.then(() => live && measure());
    return () => {
      live = false;
      ro.disconnect();
    };
  }, [measure, state]);

  const verdict =
    state === "pending" ? (
      "Reading the work board…"
    ) : state === "error" ? (
      "The work board could not be read."
    ) : clock.live === 0 ? (
      "No agent is working right now."
    ) : (
      <>
        {sample ? "In this sample, " : ""}<span className="ds-mono ds-v">{clock.live}</span> {clock.live === 1 ? "session is" : "sessions are"} {sample ? "at work" : "working now"}
        {/* a phone keeps the first clause; the index under the page carries the other two */}
        <span className="ds-v-more">
          <span className="ds-sep"> · </span>
          <span className="ds-mono ds-v">{clock.climbs}</span> working to written criteria
          <span className="ds-sep"> · </span>
          <span className="ds-mono ds-v">{clock.finished}</span> done in 24 h
        </span>
      </>
    );

  return (
    <section
      ref={bandRef}
      className={"ds-band" + (filling ? " ds-fill" : "") + (folded ? " ds-folded" : "")}
      aria-label="Agents: the selected work on the table, the index of live ISAs and the 24-hour clock"
      data-subject={subject?.key ?? ""}
    >
      <style>{CSS}</style>
      {!folded && <div className="ds-floor" aria-hidden />}
      <header className="ds-head">
        <h1>Agents</h1>
        <p>{verdict}</p>
        {sample && (
          <div className="ds-sample" data-dossier-sample>
            <SampleMark sample={sample} />
          </div>
        )}
        {aside && <div className="ds-aside">{aside}</div>}
        {fold && (
          <button type="button" className="ds-fold" data-dossier-toggle aria-expanded={fold.open} onClick={fold.onToggle}>
            {fold.open ? "Fold the dossier" : "Show the dossier"}
          </button>
        )}
      </header>

      {folded ? null : state === "ok" ? (
        <>
          <TablePage subject={subject} headWord={headWord} no={no} now={now} phone={phone} stampRef={stampRef} />
          <IsaFill climbs={climbs} selectedRowId={listed ? subject?.rowId ?? null : null} extra={extra} onPick={onPick} />
          <div className="ds-clock">
            {/* the clock's plate: the sheet's twin, the same glass and size, tilted the other way so both face the index */}
            <div className="ds-plate-wrap">
              <div className="ds-plate-glow" aria-hidden />
              <div className="ds-plate">
                <Clock svgRef={clockRef} attachRef={attachRef} model={clock} subject={subject} no={no} now={now} />
              </div>
            </div>
            <div className="ds-reflect ds-reflect-r" aria-hidden />
            {subject && (
              <div className="ds-cap">
                {no ? `${no} · ` : ""}<span className="ds-mono ds-h">{elapsed((subject.ended ?? now) - subject.started)}</span>
              </div>
            )}
          </div>
          {thread && thread.d.length > 0 && (
            <svg className="ds-thread" aria-hidden viewBox={`0 0 ${thread.w} ${thread.h}`}>
              {thread.d.map((d, i) => (
                <path key={i} d={d} fill="none" stroke="var(--hand)" strokeOpacity={0.85} strokeWidth={1} />
              ))}
            </svg>
          )}
        </>
      ) : (
        <div className="ds-wait" aria-hidden />
      )}
      {!folded && <div className="ds-rim" aria-hidden />}
    </section>
  );
}

// ── the page on the table ──

const vars = (v: Record<string, number>): CSSProperties =>
  Object.fromEntries(Object.entries(v).map(([k, n]) => [`--${k}`, n])) as CSSProperties;

function TablePage({
  subject,
  headWord,
  no,
  now,
  phone,
  stampRef,
}: {
  subject: Subject | null;
  /** ISA, TEAM or SESSION: what the selection is. */
  headWord: string;
  no: string;
  now: number;
  phone: boolean;
  stampRef: RefObject<HTMLSpanElement | null>;
}) {
  const win = subject ? pageWindow(subject.claims, phone ? PAGE_LINES.phone : PAGE_LINES.wide) : null;
  const listRef = useRef<HTMLOListElement>(null);
  const [fit, setFit] = useState(Number.MAX_SAFE_INTEGER);

  // The page shows as many lines as fit; the rest are counted at its foot. Offsets ignore the tilt.
  const measureFit = useCallback(() => {
    const ol = listRef.current;
    if (!ol) return;
    let n = 0;
    for (const li of Array.from(ol.children) as HTMLElement[]) {
      if (li.offsetTop + li.offsetHeight <= ol.clientHeight + 1) n++;
      else break;
    }
    setFit((prev) => (prev === n ? prev : n));
  }, []);
  const winKey = win ? `${subject?.key}|${win.start}|${win.rows.length}` : "";
  useLayoutEffect(measureFit, [measureFit, winKey]);
  useEffect(() => {
    const ol = listRef.current;
    if (!ol) return;
    const ro = new ResizeObserver(() => measureFit());
    ro.observe(ol);
    return () => ro.disconnect();
  }, [measureFit, winKey]);

  if (!subject || !win) {
    return (
      <Table>
        <div className="ds-doc-head">
          <b>ISA</b>
        </div>
        <p className="ds-intent ds-none">No ISA is climbing right now.</p>
      </Table>
    );
  }

  const shown = Math.min(fit, win.rows.length);
  const rest = Math.max(0, win.total - win.start - shown);
  const age = elapsed((subject.ended ?? now) - subject.started);

  return (
    <Table>
      <div className="ds-doc-head">
        <span>
          <b>{headWord}</b>
          <span className="ds-no">{no.startsWith("№") ? <>№ <span className="ds-mono">{no.slice(2)}</span></> : no}</span>
        </span>
        <span
          ref={stampRef}
          className={subject.ended === null ? "ds-stamp" : "ds-stamp ds-stamp-off"}
          title={`Began ${hhmm(subject.started)}, the lit arc on the clock`}
        >
          {subject.status} <span className="ds-mono">{age}</span>
        </span>
      </div>
      <h2 className="ds-title" title={subject.title}>
        {subject.title}
      </h2>
      {subject.ideal && (
        <>
          <div className="ds-label">{subject.kind === "team" ? "The ask" : "Ideal state"}</div>
          <p className="ds-intent" title={subject.ideal}>
            {subject.ideal}
          </p>
        </>
      )}
      <div className="ds-label">
        Criteria{" "}
        <span className="ds-mono">
          {subject.done.toLocaleString()} / {subject.total.toLocaleString()}
        </span>
      </div>
      <div className="ds-prog">
        <i style={{ width: `${subject.total ? (subject.done / subject.total) * 100 : 0}%` }} />
      </div>
      <ol ref={listRef} className="ds-lines">
        {win.rows.map((c, i) => (
          <li
            key={c.id || i}
            className={`ds-${c.status}`}
            data-cut={i >= fit ? "" : undefined}
            style={vars({ k: i })}
            title={`${c.id}: ${c.description}`}
          >
            <span className="ds-box" aria-label={c.status.replace("_", " ")} />
            <span className="ds-id ds-mono">{c.id}</span>
            <span className="ds-tx">{claimText(c)}</span>
          </li>
        ))}
        {win.rows.length === 0 && <li className="ds-empty">No criteria: this work runs without an ISA.</li>}
      </ol>
      <div className="ds-doc-foot">
        <span>
          {win.start > 0 ? (
            <>
              ↑ <span className="ds-mono">{win.start}</span> {win.aboveClosed ? "closed above" : "above"}
            </>
          ) : (
            "from the top"
          )}
        </span>
        <span>
          {rest > 0 ? (
            <>
              ↓ <span className="ds-mono">{rest}</span> more
            </>
          ) : win.rows.length ? (
            "end of criteria"
          ) : null}
        </span>
      </div>
    </Table>
  );
}

/** A sheet of smoked glass standing on the table rim, tilted toward the index, with a dog-eared corner. */
function Table({ children }: { children: ReactNode }) {
  return (
    <div className="ds-table" aria-label="The selected work on the table">
      <div className="ds-sheet-wrap">
        <div className="ds-sheet-glow" aria-hidden />
        <article className="ds-sheet">
          <div className="ds-doc">{children}</div>
          <span className="ds-ear" aria-hidden />
        </article>
      </div>
      <div className="ds-reflect" aria-hidden />
    </div>
  );
}

// ── the clock ──

const LANE_STROKE: Record<LaneTone, { color: string; opacity: number; width: number }> = {
  climb: { color: "var(--halo)", opacity: 0.6, width: 2 },
  working: { color: "var(--halo)", opacity: 0.95, width: 2.4 },
  idle: { color: "var(--ash)", opacity: 0.5, width: 2 },
  stalled: { color: "var(--warn)", opacity: 0.95, width: 2.4 },
  done: { color: "var(--halo)", opacity: 0.32, width: 2 },
};

/** The four lines at the centre: running now, the selection's time, its state, its closes in the last hour. */
function readout(model: ClockModel, subject: Subject | null, no: string, now: number): { top: ReactNode; big: string; state: string; foot: ReactNode } {
  const running = (
    <>
      <tspan className="ds-ck-num">{model.live}</tspan> running now
    </>
  );
  if (!subject) {
    return { top: running, big: String(model.climbs), state: "working to criteria", foot: <>{model.finished} done in 24 h</> };
  }
  const working = subject.members?.filter((m) => m.state === "working").length ?? 0;
  const state =
    subject.kind === "team"
      ? `team, ${working} working`
      : subject.ended !== null
        ? subject.status
        : `${no.startsWith("№") ? `${no} ` : ""}${subject.status}`;
  const foot =
    subject.kind === "team" && subject.rowId === null ? (
      <>
        <tspan className="ds-ck-num">{subject.done}/{subject.total}</tspan> closed
      </>
    ) : (
      <>
        <tspan className="ds-ck-hand">✓{subject.closed1h}</tspan> closed in 1 h
      </>
    );
  return { top: running, big: elapsed((subject.ended ?? now) - subject.started), state, foot };
}

/** The clock's drawing area: the dial's square, widened a little each side so it fills the plate and its legend sits in the plate's corners. */
const PLATE = { x: -18, w: CLOCK.size + 36 } as const;

function Clock({
  svgRef,
  attachRef,
  model,
  subject,
  no,
  now,
}: {
  svgRef: RefObject<SVGSVGElement | null>;
  /** A mark at the point on the lit arc the thread runs to; the band measures it where the browser drew it. */
  attachRef?: RefObject<SVGCircleElement | null>;
  model: ClockModel;
  subject: Subject | null;
  no: string;
  now: number;
}) {
  const { c, ring, lit: R } = CLOCK;
  const r = readout(model, subject, no, now);
  const litDot = model.lit ? polar(R, model.lit.a0) : null;
  const litEnd = model.lit && subject?.ended !== null ? polar(R, model.lit.a1) : null;
  const attach = model.lit ? polar(R, Math.min(model.lit.a1, Math.max(model.lit.a0, -90))) : null;
  const groove = (CLOCK.laneIn + CLOCK.laneOut) / 2;
  return (
    <svg
      ref={svgRef}
      viewBox={`${PLATE.x} 0 ${PLATE.w} ${CLOCK.size}`}
      role="img"
      aria-label={`The last 24 hours, now at the top under the hand: ${model.live} running now, ${model.finished} finished.${subject ? ` The lit arc is ${subject.title}, ${elapsed((subject.ended ?? now) - subject.started)}; ${subject.closed1h} criteria closed in the last hour.` : ""}`}
    >
      <defs>
        <linearGradient id="ds-bezel" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--glow)" stopOpacity={0.7} />
          <stop offset="0.5" stopColor="var(--glow)" stopOpacity={0.1} />
          <stop offset="1" stopColor="var(--glow)" stopOpacity={0.38} />
        </linearGradient>
        <radialGradient id="ds-well" cx="50%" cy="50%" r="50%">
          <stop offset="0.62" stopColor="var(--shadow-ink)" stopOpacity={0} />
          <stop offset="1" stopColor="var(--shadow-ink)" stopOpacity={0.42} />
        </radialGradient>
        <linearGradient id="ds-sheen" x1="1" y1="0" x2="0" y2="1">
          <stop offset="0.34" stopColor="var(--glow)" stopOpacity={0} />
          <stop offset="0.47" stopColor="var(--glow)" stopOpacity={0.1} />
          <stop offset="0.6" stopColor="var(--glow)" stopOpacity={0} />
        </linearGradient>
        <filter id="ds-soft" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="7" />
        </filter>
      </defs>

      {/* depth, back to front: the dial's shadow on the plate, its body with a lit bezel, the groove the lanes run
          in, and the face set down inside the hour ring */}
      <circle cx={c} cy={c + 9} r={R + 2} fill="var(--shadow-ink)" fillOpacity={0.5} filter="url(#ds-soft)" />
      <circle cx={c} cy={c} r={R + 5} fill="var(--midnight)" fillOpacity={0.72} stroke="url(#ds-bezel)" strokeWidth={2} />
      <circle cx={c} cy={c} r={groove} fill="none" stroke="var(--shadow-ink)" strokeOpacity={0.3} strokeWidth={CLOCK.laneOut - CLOCK.laneIn + 12} />
      <circle cx={c} cy={c} r={ring - 2} fill="var(--abyss)" fillOpacity={0.62} />
      <circle cx={c} cy={c} r={ring - 2} fill="url(#ds-well)" />
      <path d={arc(ring - 4, 105, 172)} fill="none" stroke="var(--glow)" strokeOpacity={0.4} strokeWidth={1.5} strokeLinecap="round" />

      {/* the hour ring, and runs alive in each hour as its weight */}
      <circle cx={c} cy={c} r={ring} fill="none" stroke="var(--halo)" strokeWidth={1.4} />
      {model.perHour.map((n, k) =>
        n === 0 ? null : (
          <path
            key={`h${k}`}
            d={arc(CLOCK.weight, -(k + 1) * 15 + 0.9, -k * 15 - 0.9)}
            fill="none"
            stroke="var(--halo)"
            strokeOpacity={k === 0 ? 1 : 0.4}
            strokeWidth={2 + (8 * n) / model.peak}
          />
        ),
      )}
      {model.ticks.map((tk) => {
        const [ax, ay] = polar(tk.major ? ring - 12 : ring - 7, tk.phi);
        const [bx, by] = polar(ring, tk.phi);
        return (
          <line key={tk.t} x1={ax} y1={ay} x2={bx} y2={by} stroke={tk.major ? "var(--halo)" : "var(--ash)"} strokeOpacity={tk.major ? 1 : 0.45} strokeWidth={tk.major ? 2 : 1.2} />
        );
      })}
      {model.ticks
        .filter((tk) => tk.major && tk.phi < -12 && tk.phi > -348)
        .map((tk) => {
          const [x, y] = polar(CLOCK.labels, tk.phi);
          return (
            <text key={`l${tk.t}`} className="ds-ck-txt" x={x} y={y + 7} textAnchor="middle" fontSize={20} fill="var(--ash)" style={{ fontFamily: "var(--mono)" }}>
              {String(tk.h).padStart(2, "0")}
            </text>
          );
        })}

      {/* the selection's criteria closed in each hour, outward from the ring's weight */}
      {model.closesPerHour.map((n, k) => {
        if (n === 0) return null;
        const phi = -(k + 0.5) * 15;
        const [ax, ay] = polar(CLOCK.closesFrom, phi);
        const [bx, by] = polar(CLOCK.closesFrom + Math.min(CLOCK.closesMax, 3 + 3 * n), phi);
        return <line key={`c${k}`} className="ds-close" x1={ax} y1={ay} x2={bx} y2={by} stroke="var(--hand)" strokeWidth={5} style={vars({ k })} />;
      })}

      {/* the other live climbs, or a team run's members, oldest innermost */}
      {model.lanes.map((l, i) => {
        const s = LANE_STROKE[l.tone];
        return (
          <path
            key={l.key}
            className="ds-lane"
            pathLength={1}
            style={vars({ k: i })}
            d={arc(l.r, l.a0, l.a1)}
            fill="none"
            stroke={s.color}
            strokeOpacity={s.opacity}
            strokeWidth={s.width}
            strokeLinecap="round"
          />
        );
      })}

      {/* the selection, lit: from when it began to now (or to when it ended) */}
      {model.lit && litDot && (
        <>
          <path className="ds-lane" pathLength={1} style={vars({ k: 0 })} d={arc(R, model.lit.a0, model.lit.a1)} fill="none" stroke="var(--hand)" strokeWidth={4} strokeLinecap="round" />
          <circle cx={litDot[0]} cy={litDot[1]} r={6} fill="var(--abyss)" stroke="var(--hand)" strokeWidth={2.6} />
          {litEnd && <circle cx={litEnd[0]} cy={litEnd[1]} r={4} fill="var(--hand)" />}
        </>
      )}
      {attach && <circle ref={attachRef} cx={attach[0]} cy={attach[1]} r={1} fill="none" />}
      {/* the glass over the dial catches the same light as the page's */}
      <circle cx={c} cy={c} r={R + 4} fill="url(#ds-sheen)" pointerEvents="none" />

      {/* the hand: now */}
      <line x1={c} y1={c - 88} x2={c} y2={c - R - 8} stroke="var(--hand)" strokeWidth={2.6} />
      <circle cx={c} cy={c - 88} r={4} fill="var(--hand)" />

      {/* the readout, inside the hour ring */}
      <g className="ds-ck-txt" textAnchor="middle" style={{ fontFamily: "var(--jura)" }}>
        <text x={c} y={c - 40} fontSize={20} fontWeight={600} fill="var(--ash)">
          {r.top}
        </text>
        <text x={c} y={c + 4} fontSize={36} fill="var(--hand)" style={{ fontFamily: "var(--mono)" }}>
          {r.big}
        </text>
        <text x={c} y={c + 32} fontSize={20} fontWeight={600} fill="var(--bone)">
          {r.state}
        </text>
        <text x={c} y={c + 58} fontSize={20} fontWeight={600} fill="var(--ash)">
          {r.foot}
        </text>
      </g>

      <CornerLegend team={subject?.kind === "team"} />
    </svg>
  );
}

/** What each mark on the clock means, one per corner, where the round dial leaves room. */
function CornerLegend({ team }: { team: boolean }) {
  // the plate's four corners, the same inset from each edge
  const x0 = PLATE.x + 6, x1 = PLATE.x + PLATE.w - 6, y0 = 30, y1 = CLOCK.size - 14;
  const items: { key: string; x: number; y: number; end: boolean; mark: ReactNode; label: string }[] = [
    { key: "runs", x: x0, y: y0, end: false, mark: <path d="M0 -6H20" stroke="var(--halo)" strokeOpacity={0.6} strokeWidth={6} />, label: "runs/h" },
    {
      key: "lanes",
      x: x1,
      y: y0,
      end: true,
      mark: <path d="M0 -2Q10 -12 20 -2" fill="none" stroke="var(--halo)" strokeOpacity={team ? 0.95 : 0.6} strokeWidth={2.4} />,
      label: team ? "members" : "climbs",
    },
    { key: "lit", x: x0, y: y1, end: false, mark: <path d="M0 -2Q10 -12 20 -2" fill="none" stroke="var(--hand)" strokeWidth={4} />, label: team ? "this run" : "this ISA" },
    { key: "closes", x: x1, y: y1, end: true, mark: <path d="M10 -16V2" stroke="var(--hand)" strokeWidth={5} />, label: "closed/h" },
  ];
  return (
    <g className="ds-ck-txt ds-ck-legend" fontSize={20} fontWeight={600} fill="var(--pewter)" style={{ fontFamily: "var(--jura)" }}>
      {items.map((it) =>
        it.end ? (
          <g key={it.key}>
            <g transform={`translate(${it.x - 20} ${it.y})`}>{it.mark}</g>
            <text x={it.x - 26} y={it.y} textAnchor="end">
              {it.label}
            </text>
          </g>
        ) : (
          <g key={it.key}>
            <g transform={`translate(${it.x} ${it.y})`}>{it.mark}</g>
            <text x={it.x + 26} y={it.y}>
              {it.label}
            </text>
          </g>
        ),
      )}
    </g>
  );
}

// ── styles (every selector `ds-`-prefixed; colours are theme roles only) ──
//
// One type scale, on a 4 px rhythm: 11 (labels, captions) · 12 (sheet lines, mono ids) · 13 (chips, legend) ·
// 14 (index names) · 15 (verdict) · 16 (sheet title) · 32 (page title) · 44 (the index total). Jura for words,
// Geist Mono for numbers and ids; the two display numerals stay Jura light, the Pulse readout face.

const CSS = `
/* the band: the title row, then page | index | clock standing on one lit table rim. The page and the clock's
   plate are mirror images (same width, height, glass and tilt, facing in), so the index between them is centred
   by construction: equal columns, equal gaps, and nothing of the index drawn outside its own edges. */
.ds-band {
  position: relative; flex-shrink: 0; min-width: 0;
  display: grid;
  grid-template-columns: 340px minmax(0, 1fr) 340px;
  grid-template-rows: auto 316px;
  grid-template-areas: "head head head" "doc idx dial";
  column-gap: 40px; row-gap: 12px;
  padding: 16px 12px 0;
  font-family: var(--jura); color: var(--bone);
}
.ds-band .ds-mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.ds-floor { position: absolute; left: 0; right: 0; bottom: 0; height: 64px; pointer-events: none;
  background: linear-gradient(0deg, color-mix(in srgb, var(--glow) 6%, transparent), transparent); }
.ds-rim { position: absolute; left: 8px; right: 8px; bottom: 0; height: 1px; pointer-events: none;
  background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--glow) 85%, transparent) 12%, color-mix(in srgb, var(--glow) 30%, transparent) 30%,
    color-mix(in srgb, var(--glow) 22%, transparent) 60%, color-mix(in srgb, var(--glow) 70%, transparent) 88%, transparent);
  box-shadow: 0 0 10px color-mix(in srgb, var(--glow) 40%, transparent); }
.ds-rim::before, .ds-rim::after { content: ""; position: absolute; bottom: -18px; height: 36px; border-radius: 50%;
  background: radial-gradient(closest-side, color-mix(in srgb, var(--glow) 26%, transparent), transparent); }
.ds-rim::before { left: 0; width: 360px; }
.ds-rim::after { right: 0; width: 360px; }
.ds-wait { grid-column: 1 / -1; grid-row: 2; }

/* row 1: the title and its verdict, top-left, on one baseline */
.ds-head { grid-area: head; display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 24px; row-gap: 4px; min-width: 0; position: relative; }
.ds-head h1 { margin: 0; font-weight: 300; font-size: 32px; line-height: 40px; color: var(--halo); }
.ds-head p { margin: 0; font-size: 15px; line-height: 20px; font-weight: 600; color: var(--ash); }
.ds-head .ds-v { color: var(--halo); font-weight: 500; }
.ds-head .ds-sep { color: var(--slate); }
.ds-aside { margin-left: auto; align-self: center; display: flex; align-items: center; min-width: 0; }
.ds-sample { align-self: center; display: flex; align-items: center; min-width: 0; border-radius: 10px; background: color-mix(in srgb, var(--surface-1) 85%, transparent); }
.ds-aside + .ds-fold { margin-left: 0; }

/* the page: a sheet of smoked glass standing on the table */
.ds-table { grid-area: doc; position: relative; perspective: 900px; perspective-origin: 75% 55%; min-width: 0; }
.ds-sheet-wrap { position: absolute; left: 8px; right: 0; bottom: 1px; height: 306px; transform-origin: 50% 100%; transform: rotateY(-15deg) rotateX(2deg); transform-style: preserve-3d; }
.ds-sheet-glow { position: absolute; inset: -1px; border-radius: 4px;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--glow) 34%, transparent), 0 0 36px -6px color-mix(in srgb, var(--glow) 34%, transparent), 0 26px 40px -18px color-mix(in srgb, var(--abyss) 90%, transparent);
  clip-path: polygon(-60px -60px, calc(100% - 20px) -60px, calc(100% + 60px) 20px, calc(100% + 60px) calc(100% + 60px), -60px calc(100% + 60px)); }
.ds-sheet { position: absolute; inset: 0; overflow: hidden; border-radius: 3px; margin: 0;
  clip-path: polygon(0 0, calc(100% - 20px) 0, 100% 20px, 100% 100%, 0 100%);
  background: linear-gradient(180deg, color-mix(in srgb, var(--glow) 9%, transparent), transparent 22%),
    linear-gradient(158deg, color-mix(in srgb, var(--navy) 86%, transparent), color-mix(in srgb, var(--midnight) 92%, transparent) 70%);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--glow) 55%, transparent); }
.ds-sheet::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  background: linear-gradient(118deg, transparent 38%, color-mix(in srgb, var(--glow) 7%, transparent) 46%, transparent 58%); }
.ds-ear { position: absolute; top: 0; right: 0; width: 20px; height: 20px; border-bottom-left-radius: 2px;
  background: linear-gradient(225deg, transparent 50%, color-mix(in srgb, var(--lapis) 80%, var(--glow) 20%) 50%); }
.ds-reflect { position: absolute; left: 8px; right: 0; top: 100%; height: 26px; pointer-events: none; transform-origin: 50% 0;
  transform: rotateY(-15deg) rotateX(-72deg); background: linear-gradient(180deg, color-mix(in srgb, var(--glow) 16%, transparent), transparent); filter: blur(3px); }

.ds-doc { position: relative; height: 100%; display: flex; flex-direction: column; padding: 0 16px; }
.ds-doc > * { flex-shrink: 0; }
.ds-doc-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; padding: 10px 22px 8px 0;
  font-size: 11px; line-height: 16px; letter-spacing: .12em; color: var(--pewter); border-bottom: 1px solid color-mix(in srgb, var(--glow) 22%, transparent); }
.ds-doc-head b { color: var(--halo); font-weight: 700; letter-spacing: .2em; }
.ds-no { margin-left: 10px; text-transform: uppercase; }
.ds-no .ds-mono { color: var(--ash); letter-spacing: 0; font-size: 12px; }
.ds-stamp { color: var(--hand); letter-spacing: .02em; display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; }
.ds-stamp::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: var(--hand); }
.ds-stamp-off { color: var(--ash); }
.ds-stamp-off::before { background: var(--ash); }
.ds-title { margin: 8px 8px 0 0; font-size: 16px; line-height: 20px; font-weight: 600; color: var(--halo);
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ds-label { margin-top: 8px; font-size: 11px; line-height: 16px; letter-spacing: .16em; text-transform: uppercase; color: var(--pewter); font-weight: 700;
  display: flex; justify-content: space-between; align-items: baseline; }
.ds-label .ds-mono { letter-spacing: 0; font-size: 12px; font-weight: 400; color: var(--ash); text-transform: none; white-space: nowrap; }
.ds-intent { margin: 2px 0 0; padding-left: 8px; border-left: 2px solid color-mix(in srgb, var(--glow) 50%, transparent);
  font-size: 12px; line-height: 16px; color: var(--ash); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.ds-intent.ds-none { margin-top: 16px; }
.ds-prog { margin-top: 4px; height: 2px; background: var(--lead); position: relative; }
.ds-prog i { position: absolute; left: 0; top: 0; bottom: 0; background: var(--halo); box-shadow: 0 0 6px color-mix(in srgb, var(--glow) 70%, transparent); }
.ds-doc > .ds-lines { flex: 1 1 0; min-height: 0; overflow: hidden; }
.ds-lines { position: relative; list-style: none; margin: 6px 0 2px; padding: 0; display: flex; flex-direction: column; }
.ds-lines li { display: grid; grid-template-columns: 11px 52px minmax(0, 1fr); align-items: center; column-gap: 6px; flex-shrink: 0;
  height: 19px; font-size: 12px; margin-left: -4px; padding-left: 4px; border-radius: 2px; }
.ds-lines li[data-cut] { visibility: hidden; }
.ds-lines li.ds-empty { display: block; height: auto; font-size: 12px; line-height: 16px; color: var(--pewter); padding-top: 4px; }
.ds-lines .ds-id { font-size: 11px; color: var(--pewter); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ds-lines .ds-tx { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--ash); }
.ds-lines .ds-completed .ds-tx { color: var(--bone); }
.ds-lines .ds-completed .ds-id { color: var(--ash); }
.ds-lines .ds-in_progress { background: color-mix(in srgb, var(--hand) 10%, transparent); }
.ds-lines .ds-in_progress .ds-tx, .ds-lines .ds-in_progress .ds-id { color: var(--hand); }
.ds-lines .ds-failed .ds-tx, .ds-lines .ds-failed .ds-id { color: var(--flare); }
.ds-box { width: 10px; height: 10px; box-sizing: border-box; border: 1px solid var(--slate); border-radius: 1.5px; position: relative; }
.ds-completed .ds-box { border-color: var(--halo); background: var(--halo); box-shadow: 0 0 7px color-mix(in srgb, var(--glow) 75%, transparent); }
.ds-completed .ds-box::after { content: ""; position: absolute; left: 2.8px; top: .3px; width: 2.6px; height: 5.4px; border: solid var(--abyss); border-width: 0 1.5px 1.5px 0; transform: rotate(42deg); }
.ds-in_progress .ds-box { border-color: var(--hand); }
.ds-in_progress .ds-box::after { content: ""; position: absolute; inset: 2px; background: var(--hand); }
.ds-failed .ds-box { border-color: var(--flare); }
.ds-failed .ds-box::after { content: "×"; position: absolute; inset: -4px 0 0 0; font-size: 11px; line-height: 1; text-align: center; color: var(--flare); }
.ds-doc-foot { margin-top: auto; display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding: 4px 4px 8px 0;
  border-top: 1px dashed color-mix(in srgb, var(--glow) 22%, transparent); font-size: 11px; line-height: 16px; color: var(--pewter); }
.ds-doc-foot .ds-mono { color: var(--ash); font-size: 12px; }
/* Each phrase keeps to one line, so the footer is always one line tall and fits its slot on the sheet. A narrower sheet
   wrapped "from the top" and pushed "↓ 49 more" under the sheet's edge (ISC-612). */
.ds-doc-foot > span { white-space: nowrap; }

/* the index: totals on the top edge, its rows ruled down to the rim */
.ds-idx { grid-area: idx; min-width: 0; position: relative; display: flex; flex-direction: column; padding: 2px 0 10px; }
.ds-count { display: flex; align-items: baseline; gap: 8px; white-space: nowrap; }
.ds-big { font-weight: 300; font-size: 44px; line-height: 44px; color: var(--halo); font-variant-numeric: tabular-nums; }
.ds-of { font-size: 15px; line-height: 20px; font-weight: 600; color: var(--ash); }
.ds-of .ds-mono { color: var(--bone); font-weight: 400; }
.ds-pct { margin-left: auto; font-weight: 300; font-size: 44px; line-height: 44px; color: var(--halo); font-variant-numeric: tabular-nums; }
.ds-pct small { font-size: 20px; font-weight: 400; color: var(--ash); margin-left: 2px; }
.ds-chips { margin-top: 8px; display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px;
  font-size: 13px; line-height: 20px; font-weight: 600; color: var(--pewter); padding-bottom: 8px; border-bottom: 1px solid var(--line-1); }
.ds-chips > span:first-child { display: flex; flex-wrap: wrap; gap: 0 16px; }
.ds-chips .ds-mono { font-weight: 400; color: var(--bone); }
.ds-chips .ds-h { color: var(--hand); }
.ds-chips .ds-f { color: var(--flare); }
.ds-chips .ds-k { color: var(--halo); }
.ds-lbl { font-size: 11px; letter-spacing: .2em; text-transform: uppercase; color: var(--pewter); font-weight: 700; }
.ds-agg { height: 4px; margin-top: 10px; display: flex; overflow: hidden; background: var(--lead); border-radius: 1px; }
.ds-agg i { display: block; height: 100%; }
.ds-rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; flex: 1 1 0; min-height: 0; }
.ds-rows > li { flex: 1 1 0; min-height: 30px; max-height: 46px; display: flex; align-items: center; border-bottom: 1px solid var(--line-1); }
.ds-rows > li:last-child { border-bottom: 0; }
.ds-rows > li.ds-more { display: block; border-bottom: 0; flex: 0 0 24px; min-height: 24px; line-height: 24px; }
.ds-row { all: unset; box-sizing: border-box; cursor: pointer; width: 100%; position: relative;
  display: grid; grid-template-columns: 36px minmax(0, 220px) minmax(0, 1fr) 72px; align-items: center; column-gap: 12px;
  height: 28px; padding: 0 10px; border-radius: 2px; }
.ds-row:hover { background: color-mix(in srgb, var(--lapis) 22%, transparent); }
.ds-row:focus-visible { outline: 1px solid var(--glow); }
.ds-row[data-extra] { cursor: default; }
.ds-row .ds-n { font-size: 12px; color: var(--pewter); }
.ds-row .ds-tag { font-family: var(--jura); font-size: 11px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
.ds-row .ds-nm { font-size: 14px; font-weight: 600; color: var(--bone); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ds-row .ds-ct { font-size: 13px; color: var(--ash); text-align: right; }
.ds-row[aria-pressed="true"] { background: color-mix(in srgb, var(--lapis) 34%, transparent); }
.ds-row[aria-pressed="true"]::before, .ds-row[aria-pressed="true"]::after { content: ""; position: absolute; top: 4px; bottom: 4px; width: 3px; border-radius: 1px; background: var(--hand); }
.ds-row[aria-pressed="true"]::before { left: 0; }
.ds-row[aria-pressed="true"]::after { right: 0; }
.ds-row[aria-pressed="true"] .ds-n { color: var(--hand); }
.ds-row[aria-pressed="true"] .ds-nm { color: var(--halo); }
.ds-cells { display: flex; height: 10px; gap: 1px; min-width: 0; }
.ds-cells i { flex: 1 1 0; min-width: 0; max-width: 10px; border-radius: 1px; }
.ds-cells.ds-dense { gap: 0; }
.ds-cells.ds-dense i { max-width: none; border-radius: 0; background-image: repeating-linear-gradient(90deg, transparent 0 2px, color-mix(in srgb, var(--midnight) 70%, transparent) 2px 3px); }
.ds-more { font-size: 13px; font-weight: 600; color: var(--pewter); padding-left: 58px; }
.ds-more .ds-mono { color: var(--ash); font-weight: 400; }

/* the clock: an instrument on its own plate of smoked glass, the page's mirror image, standing on the same rim */
.ds-clock { grid-area: dial; position: relative; min-width: 0; min-height: 0; perspective: 900px; perspective-origin: 25% 55%; }
.ds-plate-wrap { position: absolute; left: 0; right: 8px; bottom: 1px; height: 306px; transform-origin: 50% 100%; transform: rotateY(15deg) rotateX(2deg); transform-style: preserve-3d; }
.ds-plate-glow { position: absolute; inset: -1px; border-radius: 4px;
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--glow) 34%, transparent), 0 0 36px -6px color-mix(in srgb, var(--glow) 34%, transparent), 0 26px 40px -18px color-mix(in srgb, var(--abyss) 90%, transparent); }
.ds-plate { position: absolute; inset: 0; overflow: hidden; border-radius: 3px; padding: 7px 8px;
  background: linear-gradient(180deg, color-mix(in srgb, var(--glow) 9%, transparent), transparent 22%),
    linear-gradient(202deg, color-mix(in srgb, var(--navy) 86%, transparent), color-mix(in srgb, var(--midnight) 92%, transparent) 70%);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--glow) 55%, transparent); }
.ds-plate::after { content: ""; position: absolute; inset: 0; pointer-events: none;
  background: linear-gradient(242deg, transparent 38%, color-mix(in srgb, var(--glow) 7%, transparent) 46%, transparent 58%); }
.ds-plate > svg { position: relative; width: 100%; height: 100%; display: block; }
.ds-reflect-r { left: 0; right: 8px; transform: rotateY(15deg) rotateX(-72deg); }
.ds-cap { display: none; font-size: 12px; line-height: 16px; color: var(--ash); text-align: center; }
.ds-cap .ds-h { color: var(--hand); }
.ds-ck-num { font-family: var(--mono); fill: var(--halo); font-weight: 400; }
.ds-ck-hand { font-family: var(--mono); fill: var(--hand); font-weight: 400; }

/* the thread: page → index → clock */
.ds-thread { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; pointer-events: none; }

/* the one-time fill-in on load. A tab that is not painting keeps each first frame, so no box, row or bar may start
   moved or shrunk (ISC-824): they fade from 0.6 and draw at their full size in a capture. */
@keyframes ds-lit { from { opacity: 0.6; } to { opacity: 1; } }
@keyframes ds-rise { from { opacity: 0.6; } to { opacity: 1; } }
@keyframes ds-draw { from { opacity: 0.6; } to { opacity: 1; } }
@keyframes ds-grow { from { opacity: 0.6; } to { opacity: 1; } }
@keyframes ds-fade { from { opacity: 0.6; } to { opacity: 1; } }
.ds-fill .ds-lines li { animation: ds-rise .35s ease-out both; animation-delay: calc(var(--k) * 45ms); }
.ds-fill .ds-completed .ds-box { animation: ds-lit .3s cubic-bezier(.2, 1.6, .5, 1) both; animation-delay: calc(240ms + var(--k) * 70ms); }
.ds-fill .ds-cells i { animation: ds-lit .28s ease-out both; animation-delay: calc(var(--c, 0) * 4ms + var(--r) * 60ms); }
.ds-fill .ds-cells.ds-dense i { transform-origin: 0 50%; animation: ds-grow .9s cubic-bezier(.2, .8, .2, 1) both; animation-delay: calc(var(--r) * 60ms); }
.ds-fill .ds-agg i, .ds-fill .ds-prog i { transform-origin: 0 50%; animation: ds-grow .9s cubic-bezier(.2, .8, .2, 1) both; }
.ds-fill .ds-lane { stroke-dasharray: 1; animation: ds-draw 1.1s cubic-bezier(.3, .7, .2, 1) both; animation-delay: calc(var(--k) * 40ms); }
.ds-fill .ds-close { animation: ds-fade .4s ease-out both; animation-delay: calc(600ms + var(--k) * 30ms); }
.ds-fill .ds-thread path { animation: ds-rise .6s ease-out 1.1s both; }

/* narrower: the same three blocks, the page and the clock a little smaller */
@media (max-width: 1180px) {
  .ds-band { grid-template-columns: 280px minmax(0, 1fr) 280px; column-gap: 28px; }
  .ds-row { grid-template-columns: 36px minmax(0, 150px) minmax(0, 1fr) 62px; }
}
/* phone: the title with a small clock beside it, the page laid flatter (four lines), then the index */
@media (max-width: ${PHONE_MAX}px) {
  .ds-band { grid-template-columns: minmax(0, 1fr) 120px; grid-template-rows: auto auto auto;
    grid-template-areas: "head dial" "doc doc" "idx idx"; column-gap: 12px; row-gap: 0; padding: 12px 12px 16px; }
  .ds-head { flex-direction: column; align-items: flex-start; align-self: start; }
  .ds-aside { margin-left: 0; align-self: flex-start; }
  .ds-head h1 { font-size: 30px; line-height: 36px; }
  .ds-head p { font-size: 14px; line-height: 20px; }
  .ds-clock { perspective: none; display: grid; justify-items: center; row-gap: 4px; }
  .ds-plate-wrap { position: static; height: auto; transform: none; }
  .ds-plate { position: static; padding: 0; overflow: visible; background: none; box-shadow: none; }
  .ds-plate::after, .ds-plate-glow, .ds-reflect-r { display: none; }
  .ds-plate > svg { width: 128px; height: 120px; }
  .ds-ck-txt { display: none; }
  .ds-cap { display: block; }
  .ds-v-more { display: none; }
  .ds-table { height: 306px; margin-top: 16px; perspective: 1200px; perspective-origin: 50% 0%; }
  .ds-sheet-wrap { left: 4px; right: 4px; height: 296px; bottom: 6px; transform: rotateX(9deg); }
  .ds-reflect { left: 4px; right: 4px; transform: rotateX(-70deg); }
  .ds-rim { left: 0; right: 0; }
  .ds-rim::before { width: 100%; }
  .ds-rim::after { display: none; }
  .ds-idx { padding-bottom: 0; margin-top: 20px; }
  .ds-big, .ds-pct { font-size: 32px; line-height: 36px; }
  .ds-pct small { font-size: 16px; }
  .ds-chips { margin-top: 12px; }
  .ds-lbl { display: none; }
  .ds-row { grid-template-columns: 32px minmax(0, 104px) minmax(0, 1fr) 56px; column-gap: 8px; padding: 0 8px; }
  /* The wide band shares a fixed-height column among the rows (flex: 1 1 0). The phone's index sits in an auto-height
     grid row, where that zero basis collapsed it and the rows ran over the vitals and capabilities strips (ISC-601):
     here every row takes its own height and the index grows to hold them. */
  .ds-rows { flex: none; }
  .ds-rows > li { flex: none; height: 34px; }
  .ds-rows > li.ds-more { height: 24px; }
  .ds-row .ds-nm { font-size: 13px; }
  .ds-more { padding-left: 40px; }
  .ds-wait { height: 560px; }
}
/* Folded on the run tabs (Pulse ISA F40): the head alone, its control at the right end of the line. */
.ds-band.ds-folded { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto; grid-template-areas: "head"; padding-bottom: 8px; }
.ds-fold { margin-left: auto; align-self: center; font-family: var(--jura); font-size: 13px; line-height: 20px; font-weight: 600; color: var(--ash);
  background: transparent; border: 1px solid var(--line-2); border-radius: 6px; padding: 2px 10px; cursor: pointer; white-space: nowrap; }
.ds-fold:hover, .ds-fold:focus-visible { color: var(--halo); border-color: var(--halo); }
@media (max-width: ${PHONE_MAX}px) {
  .ds-band.ds-folded { grid-template-columns: minmax(0, 1fr); grid-template-areas: "head"; }
  .ds-fold { margin-left: 0; align-self: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .ds-band * { animation: none !important; }
}
`;
