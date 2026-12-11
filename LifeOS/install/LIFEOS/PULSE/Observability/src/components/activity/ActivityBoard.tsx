/**
 * The Activity tab's drawing (Pulse ISA F41: ISC-763 to ISC-766). Hook-free: it draws an ActivityModel and reports
 * clicks through onSelect, so what a click opens is decided by props alone and the tests can press the real handlers.
 *
 *   Summary   agents active, calls a minute (with a per-bucket histogram in family colours), failures, the window
 *   Legend    every tool family as a share of the window's calls
 *   Lanes     one lane per agent, grouped under its session, every call a mark on one shared time axis
 *   Detail    a call or a lane opened in place; with nothing picked, the latest calls
 *   Log       every call in the window, newest first
 */

import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { modelName } from "@/lib/activity-attribution";
import { VendorMark } from "@/components/ui/VendorMark";
import {
  FAMILIES,
  NOW_MS,
  WINDOWS,
  ago,
  clockLabel,
  clockLabelSeconds,
  familySpec,
  fmtRate,
  windowSpec,
  xOf,
  type ActivityModel,
  type Call,
  type Lane,
  type Selection,
  type SessionGroup,
  type WindowId,
} from "./activity-model";

const tint = (c: string, pct: number) => `color-mix(in srgb, ${c} ${pct}%, transparent)`;

/** A model as a person reads it (`Sonnet 5.5`); a lane whose model was not logged says so. */
export const modelLabel = (model: string | null): string => (model ? modelName(model) : "model not logged");

export interface ActivityBoardProps {
  model: ActivityModel;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onWindow: (w: WindowId) => void;
  /** How many log rows to draw; the rest sit behind "Show every call". */
  logLimit: number;
  onShowAllLog: () => void;
  /** True until the first poll answers. */
  waiting?: boolean;
  /** True when the events feed could not be read; with nothing held yet the page says so instead of waiting. */
  failed?: boolean;
}

const ACTIVITY_CSS = `
.activity-root .act-mark { transition: left 2s linear; }
.activity-root .act-mark:focus-visible { outline: 2px solid var(--halo); outline-offset: 2px; }
.activity-root .act-lane-label:focus-visible, .activity-root .act-row:focus-visible { outline: 2px solid var(--halo); outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) {
  .activity-root .act-mark { transition: none; }
  .activity-root .halo-flow { animation: none; }
}
`;

export default function ActivityBoard(props: ActivityBoardProps) {
  const { model, selection, onSelect } = props;
  const laneOf = new Map(model.lanes.map((l) => [l.key, l]));
  return (
    <div className="activity-root flex flex-col gap-7 px-4 pt-5 pb-10 min-w-0" data-activity-window={model.window}>
      <style>{ACTIVITY_CSS}</style>
      <SummaryBand model={model} onWindow={props.onWindow} />
      <FamilyLegend model={model} />
      {props.waiting && props.failed && model.calls.length === 0 ? (
        <Quiet title="The events feed could not be read" hint="Activity reads the tool calls the hooks log. Pulse did not answer the last request; this page tries again every 3 seconds." />
      ) : props.waiting && model.calls.length === 0 ? (
        <Quiet title="Waiting for the first events" hint="Activity reads the tool calls the hooks log, every 3 seconds." />
      ) : model.calls.length === 0 ? (
        <Quiet title={`No tool calls in the last ${windowSpec(model.window).label}`} hint="Tool calls appear here the moment an agent makes them. A longer window may hold earlier work." />
      ) : (
        <div className="grid gap-8 min-w-0 xl:grid-cols-[minmax(0,1fr)_minmax(320px,380px)]">
          <LaneChart model={model} selection={selection} onSelect={onSelect} />
          <Detail model={model} laneOf={laneOf} selection={selection} onSelect={onSelect} />
        </div>
      )}
      {model.calls.length > 0 && <CallLog model={model} laneOf={laneOf} selection={selection} onSelect={onSelect} limit={props.logLimit} onShowAll={props.onShowAllLog} />}
    </div>
  );
}

function Quiet({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center text-center gap-2 py-16 border-t border-line-1" data-activity-empty>
      <div className="text-ash font-semibold">{title}</div>
      <div className="text-[13px] text-pewter max-w-md">{hint}</div>
    </div>
  );
}

// ─── Summary ───

function Readout({ label, value, sub, valueColor, stat, children }: { label: string; value: ReactNode; sub: ReactNode; valueColor?: string; stat: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 min-w-0 border-t border-line-1 pt-3" data-stat={stat}>
      <span className="font-sans text-[12.5px] font-semibold text-ash">{label}</span>
      <div className="flex items-end gap-4 min-w-0">
        <span className="font-sans font-light text-[44px] leading-[44px] tabular-nums" style={{ color: valueColor ?? "var(--halo)" }} data-value>
          {value}
        </span>
        {children}
      </div>
      <span className="font-mono text-[12px] text-pewter min-w-0 break-words">{sub}</span>
    </div>
  );
}

function SummaryBand({ model, onWindow }: { model: ActivityModel; onWindow: (w: WindowId) => void }) {
  const s = model.summary;
  const spec = windowSpec(model.window);
  return (
    <section aria-label="Activity now" className="grid gap-x-10 gap-y-6 grid-cols-2 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1.5fr)_minmax(0,0.9fr)_auto] items-end">
      <Readout label="Agents active" value={s.agents} stat="agents" sub={`in ${s.sessions} ${s.sessions === 1 ? "session" : "sessions"} · ${model.live ? `last ${spec.label}` : `quiet since ${clockLabel(model.now)}`}`}>
        <span className="flex flex-wrap gap-[5px] pb-2 max-w-[150px]" aria-hidden>
          {model.lanes.slice(0, 24).map((l) => (
            <span key={l.key} className="block w-[9px] h-[9px] rounded-full" style={{ background: l.color, boxShadow: `0 0 8px ${tint(l.color, 55)}` }} />
          ))}
        </span>
      </Readout>
      <Readout label="Tool calls a minute" value={fmtRate(s.perMinute)} stat="rate" sub={`${s.calls} ${s.calls === 1 ? "call" : "calls"} in the last ${spec.label}`}>
        <Histogram model={model} />
      </Readout>
      <Readout
        label="Failures"
        value={s.failures}
        stat="failures"
        valueColor={s.failures > 0 ? "var(--flare)" : undefined}
        sub={s.calls ? `of ${s.calls} · ${((s.failures / s.calls) * 100).toFixed(s.failures && s.failures / s.calls < 0.1 ? 1 : 0)}%` : "no calls yet"}
      />
      <div className="flex flex-col gap-2 border-t border-line-1 pt-3 min-w-0">
        <span className="font-sans text-[12.5px] font-semibold text-ash">Window</span>
        <div role="radiogroup" aria-label="Window" className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {WINDOWS.map((w) => {
            const on = w.id === model.window;
            return (
              <button
                key={w.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onWindow(w.id)}
                className={cn("font-mono text-[13px] pb-1 border-b-2 whitespace-nowrap transition-colors", on ? "text-hand border-hand" : "text-ash border-transparent hover:text-halo")}
              >
                {w.label}
              </button>
            );
          })}
        </div>
        {model.heldFrom !== null && <span className="font-mono text-[12px] text-pewter">holding calls from {clockLabel(model.heldFrom)}</span>}
      </div>
    </section>
  );
}

/** Calls per bucket across the window, stacked by family: the rate's shape, in the legend's colours. */
function Histogram({ model }: { model: ActivityModel }) {
  const max = Math.max(1, ...model.buckets.map((b) => b.total));
  const W = 300;
  const H = 46;
  const bw = W / model.buckets.length;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-[46px] w-full max-w-[260px] min-w-0 flex-1" aria-hidden>
      {model.buckets.map((b, i) => {
        let y = H;
        return (
          <g key={b.start}>
            <rect x={i * bw + 1} y={H - 1} width={bw - 2} height={1} style={{ fill: "var(--line-2)" }} />
            {FAMILIES.map((f) => {
              const n = b.counts[f.id];
              if (!n) return null;
              const h = (n / max) * (H - 4);
              y -= h;
              return <rect key={f.id} x={i * bw + 1} y={y} width={bw - 2} height={h} rx={1} style={{ fill: f.color }} />;
            })}
            {b.failures > 0 && <circle cx={i * bw + bw / 2} cy={Math.max(3, y - 4)} r={2.4} style={{ fill: "var(--flare)" }} />}
          </g>
        );
      })}
    </svg>
  );
}

// ─── Legend ───

function FamilyLegend({ model }: { model: ActivityModel }) {
  const total = model.summary.calls;
  return (
    <section aria-label="Tool families" className="flex flex-col gap-2.5 min-w-0" data-legend>
      <div className="flex h-[6px] w-full overflow-hidden rounded-full" style={{ background: "var(--line-1)" }} aria-hidden>
        {total > 0 &&
          model.families
            .filter((f) => f.count > 0)
            .map((f) => <span key={f.family.id} className="block h-full" style={{ width: `${(f.count / total) * 100}%`, background: f.family.color }} />)}
      </div>
      <ul className="flex flex-wrap gap-x-6 gap-y-1.5 min-w-0">
        {model.families.map((f) => (
          <li key={f.family.id} data-family={f.family.id} data-count={f.count} className={cn("flex items-center gap-2 whitespace-nowrap", f.count === 0 && "opacity-45")}>
            <span aria-hidden className="block w-[10px] h-[10px] rounded-[3px]" style={{ background: f.family.color }} />
            <span className="font-sans text-[13.5px] font-semibold text-bone">{f.family.label}</span>
            <span className="font-mono text-[12.5px] text-ash tabular-nums">{f.count}</span>
            {f.failures > 0 && <span className="font-mono text-[12px] text-flare">{f.failures} failed</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ─── Lanes ───

const LABEL_COLS = "sm:grid-cols-[minmax(190px,260px)_minmax(0,1fr)]";

function Gridlines({ model }: { model: ActivityModel }) {
  return (
    <>
      {model.ticks.map((t) => (
        <span key={t.at} aria-hidden className="absolute top-0 bottom-0 w-px" style={{ left: `${t.x * 100}%`, background: "var(--line-1)" }} />
      ))}
      <span aria-hidden className="absolute top-0 bottom-0 right-0 w-px" style={{ background: tint("var(--hand)", 55) }} />
    </>
  );
}

function LaneChart({ model, selection, onSelect }: { model: ActivityModel; selection: Selection; onSelect: (s: Selection) => void }) {
  const spec = windowSpec(model.window);
  return (
    <section aria-label="Agents at work" className="min-w-0" data-lanes>
      <div className="pulse-section-header flex flex-wrap items-baseline gap-x-2.5 gap-y-1 mb-2 min-w-0">
        <h2 className="font-sans text-[17px] leading-[22px] font-bold text-halo">Agents at work</h2>
        <span className="font-mono text-[12px] text-pewter">
          {model.summary.agents} {model.summary.agents === 1 ? "agent" : "agents"} · {model.summary.sessions} {model.summary.sessions === 1 ? "session" : "sessions"} · every tool call, last {spec.label}
        </span>
      </div>
      <div className={cn("grid grid-cols-1 min-w-0", LABEL_COLS)}>
        <div className="hidden sm:flex items-end pb-1 font-sans text-[12.5px] font-semibold text-pewter">Agent · model · calls</div>
        <div className="relative h-7 min-w-0" aria-hidden data-axis>
          {model.ticks
            .filter((t) => t.x > 0.06 && t.x < 0.85)
            .map((t) => (
              <span key={t.at} className="absolute bottom-1 -translate-x-1/2 font-mono text-[12px] text-pewter tabular-nums" style={{ left: `${t.x * 100}%` }}>
                {t.label}
              </span>
            ))}
          <span className={cn("absolute bottom-1 right-2 font-mono text-[12px] font-semibold", model.live ? "text-hand" : "text-ash")}>{model.live ? "now" : clockLabel(model.now)}</span>
          <svg className="absolute right-0 bottom-0 h-3 w-[3px] overflow-visible" viewBox="0 0 3 12" aria-hidden>
            <line x1={1.5} y1={0} x2={1.5} y2={12} className="halo-flow" />
          </svg>
        </div>
      </div>
      <div className="flex flex-col min-w-0" role="list">
        {model.groups.map((g, gi) => (
          <Group key={g.sessionId} group={g} first={gi === 0} model={model} selection={selection} onSelect={onSelect} />
        ))}
      </div>
    </section>
  );
}

function Group({ group, first, model, selection, onSelect }: { group: SessionGroup; first: boolean; model: ActivityModel; selection: Selection; onSelect: (s: Selection) => void }) {
  const subagents = group.lanes.filter((l) => l.kind === "subagent").length;
  return (
    <div role="listitem" data-session={group.sessionId} className={cn("min-w-0", !first && "mt-2")}>
      <div className="flex items-center gap-2.5 min-w-0 min-h-8 py-1 pl-0.5" title={group.title} data-session-head>
        <span aria-hidden className="block w-[7px] h-[7px] rotate-45 border border-ash shrink-0" />
        <span className="font-sans text-[14px] font-bold text-bone min-w-0 truncate sm:whitespace-normal sm:overflow-visible">{group.title}</span>
        <span className="font-mono text-[12px] text-pewter whitespace-nowrap shrink-0">
          {`${group.calls} ${group.calls === 1 ? "call" : "calls"}${subagents > 0 ? ` · +${subagents} ${subagents === 1 ? "agent" : "agents"}` : ""}`}
        </span>
        <span aria-hidden className="hidden sm:block flex-1 h-px min-w-6" style={{ background: "var(--line-2)" }} />
      </div>
      {group.lanes.map((lane, i) => (
        <LaneRow key={lane.key} lane={lane} lastChild={i === group.lanes.length - 1} model={model} selection={selection} onSelect={onSelect} />
      ))}
    </div>
  );
}

function LaneRow({ lane, lastChild, model, selection, onSelect }: { lane: Lane; lastChild: boolean; model: ActivityModel; selection: Selection; onSelect: (s: Selection) => void }) {
  const picked = selection?.kind === "lane" && selection.key === lane.key;
  const live = model.clock - lane.last.at < NOW_MS;
  const fam = familySpec(lane.last.family);
  const calls = model.calls.filter((c) => c.laneKey === lane.key);
  const sub = lane.kind === "subagent";
  return (
    <div className={cn("grid grid-cols-1 min-w-0", LABEL_COLS)} data-lane={lane.key} data-lane-kind={lane.kind} data-lane-color={lane.color}>
      <button
        type="button"
        onClick={() => onSelect(picked ? null : { kind: "lane", key: lane.key })}
        aria-pressed={picked}
        aria-label={`${lane.name}, ${modelLabel(lane.model)}, ${lane.calls} tool calls, last ${lane.last.tool} ${ago(lane.last.at, model.clock)}`}
        className={cn("act-lane-label relative flex items-center gap-2.5 min-w-0 h-[50px] pr-3 text-left transition-colors", sub ? "pl-6" : "pl-1", picked ? "bg-surface-2" : "hover:bg-surface-1")}
      >
        {sub && (
          <>
            <span aria-hidden className={cn("absolute left-[9px] top-0 w-px", lastChild ? "h-1/2" : "h-full")} style={{ background: "var(--line-2)" }} />
            <span aria-hidden className="absolute left-[9px] top-1/2 w-[10px] h-px" style={{ background: "var(--line-2)" }} />
          </>
        )}
        <span aria-hidden className={cn("block rounded-full shrink-0 transition-all", picked ? "w-[5px] h-[34px]" : "w-[4px] h-[30px]")} style={{ background: lane.color, boxShadow: `0 0 10px ${tint(lane.color, 45)}` }} />
        <span className="flex flex-col min-w-0 flex-1 gap-0.5">
          <span className="flex items-baseline gap-2 min-w-0">
            <span className={cn("font-sans text-[14.5px] font-bold truncate min-w-0", sub ? "text-bone" : "text-halo")} title={lane.name} data-lane-name>
              {lane.name}
            </span>
            <span className="ml-auto font-mono text-[13px] font-semibold tabular-nums shrink-0" style={{ color: lane.color }} data-lane-calls>
              {lane.calls}
            </span>
          </span>
          <span className="flex items-center gap-1.5 min-w-0 font-mono text-[12px] leading-4">
            <span className="flex items-center gap-1 text-pewter min-w-0 shrink" title={modelLabel(lane.model)}>
              <VendorMark model={lane.model} size={14} />
              <span className="truncate min-w-0" data-lane-model>{modelLabel(lane.model)}</span>
            </span>
            <span aria-hidden className="text-pewter shrink-0">·</span>
            <span className="flex items-center gap-1 shrink-0" data-lane-tool={lane.last.tool}>
              <span aria-hidden className="block w-[6px] h-[6px] rounded-full" style={{ background: lane.last.failed ? "var(--flare)" : fam.color }} />
              <span style={{ color: fam.color }}>{lane.last.tool}</span>
            </span>
            <span className={cn("ml-auto shrink-0 pl-1", live ? "text-hand font-semibold" : "text-pewter")}>{ago(lane.last.at, model.clock)}</span>
          </span>
        </span>
      </button>
      <div
        className="relative h-9 sm:h-[50px] min-w-0 border-b border-line-1"
        style={{ background: `linear-gradient(90deg, ${tint(lane.color, 3)}, ${tint(lane.color, picked ? 18 : 11)})` }}
        data-track
      >
        <Gridlines model={model} />
        <span aria-hidden className="absolute left-0 right-0 top-1/2 h-px" style={{ background: tint(lane.color, 22) }} />
        {calls.map((c) => (
          <Mark key={c.id} call={c} lane={lane} model={model} picked={selection?.kind === "call" && selection.id === c.id} onSelect={onSelect} />
        ))}
      </div>
    </div>
  );
}

function Mark({ call, lane, model, picked, onSelect }: { call: Call; lane: Lane; model: ActivityModel; picked: boolean; onSelect: (s: Selection) => void }) {
  const fam = familySpec(call.family);
  const style: CSSProperties = { left: `${xOf(call.at, model) * 100}%` };
  return (
    <button
      type="button"
      className="act-mark absolute top-0 bottom-0 w-[9px] -ml-[4.5px] flex items-center justify-center"
      style={style}
      onClick={() => onSelect(picked ? null : { kind: "call", id: call.id })}
      aria-pressed={picked}
      aria-label={`${call.tool} by ${lane.name} at ${clockLabelSeconds(call.at)}${call.failed ? ", failed" : ""}`}
      title={`${call.tool} · ${call.summary}`}
      data-call={call.id}
      data-family={call.family}
      data-family-color={fam.color}
      data-outcome={call.failed ? "failed" : "ok"}
    >
      <span
        aria-hidden
        className={cn("block rounded-full", picked ? "w-[6px] h-[32px]" : "w-[4px] h-[22px]")}
        style={{
          background: fam.color,
          boxShadow: picked ? `0 0 0 2px var(--halo), 0 0 12px ${tint(fam.color, 70)}` : `0 0 6px ${tint(fam.color, 40)}`,
        }}
      />
      {call.failed && (
        <span aria-hidden className="absolute top-[3px] sm:top-[5px] left-1/2 -translate-x-1/2 block w-[9px] h-[9px] rounded-full border-2" style={{ borderColor: "var(--flare)", background: "var(--ground)" }} data-failed-mark />
      )}
    </button>
  );
}

// ─── Detail ───

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[76px_minmax(0,1fr)] gap-3 py-2 border-b border-line-1 min-w-0">
      <dt className="font-sans text-[12.5px] font-semibold text-pewter pt-px">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function AgentChip({ lane }: { lane: Lane | undefined }) {
  if (!lane) return <span className="text-ash">Not in the window</span>;
  return (
    <span className="flex items-center gap-2 min-w-0">
      <span aria-hidden className="block w-[8px] h-[8px] rounded-full shrink-0" style={{ background: lane.color }} />
      <span className="font-sans text-[14px] font-bold truncate min-w-0" style={{ color: lane.color }} title={lane.name}>
        {lane.name}
      </span>
      <span className="flex items-center gap-1 font-mono text-[12px] text-pewter shrink-0" data-agent-model>
        <VendorMark model={lane.model} size={16} />
        {modelLabel(lane.model)}
      </span>
    </span>
  );
}

function Detail({ model, laneOf, selection, onSelect }: { model: ActivityModel; laneOf: Map<string, Lane>; selection: Selection; onSelect: (s: Selection) => void }) {
  return (
    <aside id="activity-detail" aria-label="Detail" aria-live="polite" className="min-w-0 xl:sticky xl:top-4 self-start rounded-lg border border-line-2 bg-surface-1 p-4" data-detail={selection?.kind ?? "latest"}>
      {selection?.kind === "call" ? (
        <CallDetail call={model.calls.find((c) => c.id === selection.id)} model={model} laneOf={laneOf} onSelect={onSelect} />
      ) : selection?.kind === "lane" ? (
        <LaneDetail lane={laneOf.get(selection.key)} model={model} onSelect={onSelect} />
      ) : (
        <Latest model={model} laneOf={laneOf} onSelect={onSelect} />
      )}
    </aside>
  );
}

function DetailHead({ title, sub, onClose }: { title: ReactNode; sub?: ReactNode; onClose: () => void }) {
  return (
    <div className="flex items-start gap-3 mb-2 min-w-0">
      <div className="flex flex-col gap-1 min-w-0 flex-1">
        {title}
        {sub}
      </div>
      <button type="button" onClick={onClose} className="shrink-0 font-mono text-[12px] text-ash hover:text-halo border border-line-2 rounded px-2 py-0.5" aria-label="Close the detail">
        Close
      </button>
    </div>
  );
}

function CallDetail({ call, model, laneOf, onSelect }: { call: Call | undefined; model: ActivityModel; laneOf: Map<string, Lane>; onSelect: (s: Selection) => void }) {
  if (!call) {
    return (
      <>
        <DetailHead title={<span className="font-sans text-[17px] font-bold text-halo">That call has left the window</span>} onClose={() => onSelect(null)} />
        <p className="text-[13px] text-pewter">A longer window holds it again.</p>
      </>
    );
  }
  const fam = familySpec(call.family);
  const lane = laneOf.get(call.laneKey);
  const group = model.groups.find((g) => g.sessionId === call.sessionId);
  return (
    <div data-call-detail={call.id}>
      <DetailHead
        title={
          <span className="flex items-center gap-2.5 min-w-0">
            <span aria-hidden className="block w-[5px] h-[22px] rounded-full shrink-0" style={{ background: fam.color, boxShadow: `0 0 10px ${tint(fam.color, 60)}` }} />
            <span className="font-mono text-[19px] font-semibold text-halo truncate">{call.tool}</span>
          </span>
        }
        sub={<span className="font-sans text-[13px] font-semibold" style={{ color: fam.color }}>{fam.label}</span>}
        onClose={() => onSelect(null)}
      />
      <dl className="flex flex-col">
        <Field label="Agent">
          <button type="button" className="flex flex-col gap-0.5 min-w-0 w-full text-left hover:opacity-90" onClick={() => onSelect({ kind: "lane", key: call.laneKey })}>
            <AgentChip lane={lane} />
            <span className="font-sans text-[12.5px] text-pewter truncate">{group?.title}</span>
          </button>
        </Field>
        <Field label="Tool">
          <span className="font-mono text-[13px] text-bone">{call.tool}</span>
        </Field>
        <Field label="Summary">
          <pre className="font-mono text-[12.5px] leading-[18px] text-bone whitespace-pre-wrap break-words max-h-48 overflow-y-auto" data-detail-summary>
            {call.summary || "No input logged"}
          </pre>
        </Field>
        <Field label="Time">
          <span className="font-mono text-[13px] text-bone">
            {clockLabelSeconds(call.at)} <span className="text-pewter">· {ago(call.at, model.clock)}</span>
          </span>
        </Field>
        <Field label="Outcome">
          {call.failed ? (
            <span className="flex flex-col gap-1.5 min-w-0" data-detail-outcome="failed">
              <span className="font-sans text-[14px] font-bold text-flare">Failed</span>
              <pre className="font-mono text-[12px] leading-[17px] text-ash whitespace-pre-wrap break-words max-h-40 overflow-y-auto">{call.error}</pre>
            </span>
          ) : (
            <span className="font-sans text-[14px] font-bold text-ok" data-detail-outcome="ok">
              Succeeded
            </span>
          )}
        </Field>
      </dl>
    </div>
  );
}

function FamilyBar({ counts, total }: { counts: Record<string, number>; total: number }) {
  return (
    <div className="flex h-[6px] w-full overflow-hidden rounded-full" style={{ background: "var(--line-1)" }} aria-hidden>
      {FAMILIES.filter((f) => counts[f.id] > 0).map((f) => (
        <span key={f.id} className="block h-full" style={{ width: `${(counts[f.id] / Math.max(1, total)) * 100}%`, background: f.color }} />
      ))}
    </div>
  );
}

function LaneDetail({ lane, model, onSelect }: { lane: Lane | undefined; model: ActivityModel; onSelect: (s: Selection) => void }) {
  if (!lane) {
    return <DetailHead title={<span className="font-sans text-[17px] font-bold text-halo">That agent has left the window</span>} onClose={() => onSelect(null)} />;
  }
  const group = model.groups.find((g) => g.sessionId === lane.sessionId);
  const calls = model.calls.filter((c) => c.laneKey === lane.key).slice(-8).reverse();
  return (
    <div data-lane-detail={lane.key}>
      <DetailHead
        title={
          <span className="flex items-center gap-2.5 min-w-0">
            <span aria-hidden className="block w-[5px] h-[22px] rounded-full shrink-0" style={{ background: lane.color, boxShadow: `0 0 10px ${tint(lane.color, 60)}` }} />
            <span className="font-sans text-[19px] font-bold truncate" style={{ color: lane.color }} title={lane.name}>
              {lane.name}
            </span>
          </span>
        }
        sub={
          <span className="flex items-center gap-1.5 font-mono text-[12.5px] text-pewter min-w-0" data-agent-model>
            <VendorMark model={lane.model} size={16} />
            <span className="truncate min-w-0">{`${modelLabel(lane.model)} · ${lane.kind === "main" ? "the session itself" : lane.agentType ?? "an agent"} in ${group?.title ?? "its session"}`}</span>
          </span>
        }
        onClose={() => onSelect(null)}
      />
      <div className="grid grid-cols-3 gap-3 py-3">
        <div className="flex flex-col">
          <span className="font-sans font-light text-[30px] leading-8 text-halo tabular-nums">{lane.calls}</span>
          <span className="font-sans text-[12.5px] font-semibold text-pewter">calls</span>
        </div>
        <div className="flex flex-col">
          <span className="font-sans font-light text-[30px] leading-8 tabular-nums" style={{ color: lane.failures ? "var(--flare)" : "var(--halo)" }}>
            {lane.failures}
          </span>
          <span className="font-sans text-[12.5px] font-semibold text-pewter">failed</span>
        </div>
        <div className="flex flex-col min-w-0">
          <span className="font-mono text-[15px] leading-8 text-halo truncate">{clockLabel(lane.first)}</span>
          <span className="font-sans text-[12.5px] font-semibold text-pewter">first call</span>
        </div>
      </div>
      <FamilyBar counts={lane.families} total={lane.calls} />
      <ul className="flex flex-wrap gap-x-4 gap-y-1 mt-2 mb-3">
        {FAMILIES.filter((f) => lane.families[f.id] > 0).map((f) => (
          <li key={f.id} className="flex items-center gap-1.5 font-mono text-[12px]">
            <span aria-hidden className="block w-[8px] h-[8px] rounded-[2px]" style={{ background: f.color }} />
            <span className="text-ash">{f.label}</span>
            <span className="text-bone">{lane.families[f.id]}</span>
          </li>
        ))}
      </ul>
      <div className="font-sans text-[12.5px] font-semibold text-pewter mb-1">Latest calls</div>
      <CallList calls={calls} model={model} lanes={new Map([[lane.key, lane]])} onSelect={onSelect} showAgent={false} />
    </div>
  );
}

function Latest({ model, laneOf, onSelect }: { model: ActivityModel; laneOf: Map<string, Lane>; onSelect: (s: Selection) => void }) {
  const calls = model.calls.slice(-14).reverse();
  return (
    <div>
      <div className="flex items-baseline gap-2 mb-2">
        <h2 className="font-sans text-[17px] font-bold text-halo">Latest calls</h2>
        <span className="ml-auto font-mono text-[12px] text-pewter">pick a mark or a lane</span>
      </div>
      <CallList calls={calls} model={model} lanes={laneOf} onSelect={onSelect} showAgent />
    </div>
  );
}

function CallList({ calls, model, lanes, onSelect, showAgent }: { calls: Call[]; model: ActivityModel; lanes: Map<string, Lane>; onSelect: (s: Selection) => void; showAgent: boolean }) {
  return (
    <ul className="flex flex-col">
      {calls.map((c) => {
        const fam = familySpec(c.family);
        const lane = lanes.get(c.laneKey);
        return (
          <li key={c.id}>
            <button type="button" onClick={() => onSelect({ kind: "call", id: c.id })} className="act-row group grid grid-cols-[3px_minmax(0,1fr)_auto] gap-x-2.5 items-center w-full text-left py-1.5 border-b border-line-1 hover:bg-surface-2" data-call-row={c.id}>
              <span aria-hidden className="block w-[3px] h-[30px] rounded-full" style={{ background: c.failed ? "var(--flare)" : fam.color }} />
              <span className="flex flex-col min-w-0">
                <span className="flex items-baseline gap-2 min-w-0">
                  <span className="font-mono text-[12.5px] font-semibold shrink-0" style={{ color: fam.color }}>
                    {c.tool}
                  </span>
                  {showAgent && lane && (
                    <span className="font-sans text-[12.5px] font-bold truncate min-w-0" style={{ color: lane.color }} title={lane.name}>
                      {lane.name}
                    </span>
                  )}
                  {c.failed && <span className="font-mono text-[12px] text-flare shrink-0">failed</span>}
                </span>
                <span className="font-mono text-[12px] text-ash truncate" data-clip="preview">{c.summary || "No input logged"}</span>
              </span>
              <span className="font-mono text-[12px] text-pewter whitespace-nowrap">{ago(c.at, model.clock)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ─── Log ───

function CallLog({ model, laneOf, selection, onSelect, limit, onShowAll }: { model: ActivityModel; laneOf: Map<string, Lane>; selection: Selection; onSelect: (s: Selection) => void; limit: number; onShowAll: () => void }) {
  const rows = [...model.calls].reverse();
  const shown = rows.slice(0, limit);
  return (
    <section aria-label="Every call" className="min-w-0" data-log>
      <div className="pulse-section-header flex flex-wrap items-baseline gap-x-2.5 gap-y-1 mb-2 min-w-0">
        <h2 className="font-sans text-[17px] leading-[22px] font-bold text-halo">Every call</h2>
        <span className="font-mono text-[12px] text-pewter">
          {rows.length} in the last {windowSpec(model.window).label}, newest first
        </span>
      </div>
      <div className="hidden md:grid grid-cols-[72px_minmax(0,190px)_minmax(0,120px)_minmax(0,1fr)_64px] gap-x-4 pb-1.5 border-b border-line-2 font-sans text-[12.5px] font-semibold text-pewter">
        <span>Time</span>
        <span>Agent</span>
        <span>Tool</span>
        <span>Summary</span>
        <span className="text-right">Outcome</span>
      </div>
      <ul className="flex flex-col min-w-0">
        {shown.map((c) => {
          const fam = familySpec(c.family);
          const lane = laneOf.get(c.laneKey);
          const picked = selection?.kind === "call" && selection.id === c.id;
          return (
            <li key={c.id} className="min-w-0">
              <button
                type="button"
                onClick={() => onSelect(picked ? null : { kind: "call", id: c.id })}
                aria-pressed={picked}
                title={`${lane?.name ?? "Agent"} · ${c.tool}`}
                className={cn(
                  "act-row relative grid grid-cols-[60px_minmax(0,1fr)] md:grid-cols-[72px_minmax(0,190px)_minmax(0,120px)_minmax(0,1fr)_64px] gap-x-4 gap-y-0.5 items-center w-full text-left py-[5px] pl-2 border-b border-line-1",
                  picked ? "bg-surface-2" : "hover:bg-surface-1",
                )}
                data-log-row={c.id}
              >
                <span aria-hidden className="absolute left-0 top-1 bottom-1 w-[2px] rounded-full" style={{ background: fam.color }} />
                <span className="font-mono text-[12.5px] text-pewter tabular-nums row-span-2 md:row-span-1">{clockLabelSeconds(c.at)}</span>
                <span className="flex items-center gap-2 min-w-0">
                  <span aria-hidden className="block w-[7px] h-[7px] rounded-full shrink-0" style={{ background: lane?.color ?? "var(--ash)" }} />
                  <span className="font-sans text-[13.5px] font-semibold text-bone truncate">{lane?.name ?? "Agent"}</span>
                  <span className="md:hidden ml-auto font-mono text-[12.5px] shrink-0" style={{ color: fam.color }}>
                    {c.tool}
                  </span>
                </span>
                <span className="hidden md:block font-mono text-[12.5px] truncate" style={{ color: fam.color }}>
                  {c.tool}
                </span>
                <span className="font-mono text-[12.5px] text-ash truncate min-w-0" data-clip="preview">{c.summary || "No input logged"}</span>
                <span className={cn("hidden md:block text-right font-mono text-[12px]", c.failed ? "text-flare font-semibold" : "text-pewter")}>{c.failed ? "failed" : "ok"}</span>
              </button>
            </li>
          );
        })}
      </ul>
      {rows.length > shown.length && (
        <button type="button" onClick={onShowAll} className="mt-3 font-mono text-[12.5px] text-ash hover:text-halo border border-line-2 rounded px-3 py-1">
          Show every call ({rows.length})
        </button>
      )}
    </section>
  );
}
