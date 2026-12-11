"use client";

/**
 * /replay — can the record be trusted right now, and what was going on at any moment (Pulse ISA F60, ISC-1165..1167).
 *
 * Reading order is the design: one sentence and the trust checks first, then the moment (step back and forward through
 * the record a window at a time), then what each writer adds to the record, the rebuild scoreboard and the proofs.
 * Draws what /api/replay and /api/replay/moment send (LIFEOS/REPLAY/lib/health.ts and moment.ts) and holds no data.
 * Those reads carry envelopes, counts, sizes and states, never a row's data. A check with no proof behind it reads
 * "No reading" and is never drawn as healthy. There are no action buttons: a problem shows the command that fixes or
 * re-runs it, with a copy button.
 *
 * While the record has never been written (Pulse ISA F67), each region draws the shipped sample with a compact SampleMark in
 * its header (the page header carries the full mark and its one action): the views take the tag as `sample`, the moment's
 * window controls give way to the mark, and nothing here counts a sample.
 */

import { useState } from "react";
import { ChevronLeft, ChevronRight, Copy, Check as CheckIcon, Database, FlaskConical, HardDrive, History, Info, ShieldCheck, TriangleAlert } from "lucide-react";
import { fmtClock, fmtDateTime } from "@/lib/time";
import { Capsule, Expander, Region, SegmentBar, fmt, tint, type Part } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import SampleMark from "@/components/SampleMark";
import type { SampleTag } from "@/lib/samples";

export type State = "ok" | "watch" | "bad" | "unknown";
export interface TrustCheck { key: string; name: string; state: State; reading: string; detail: string; at: string | null; fix?: string }
export interface DrillPoint { date: string; loss: number; unclaimed: number; viewsEqual: number; viewsTotal: number }
export interface Overview {
  available: boolean; reason?: string; generated_at: string;
  health: {
    state: State; line: string; checks: TrustCheck[];
    drill: { at: string | null; historyAtRisk: number | null; loss: number | null; viewsTotal: number; viewsEqual: number; unequal: string[]; unmaterialized: string[]; unclaimedTop: { dir: string; files: number }[]; trend: DrillPoint[]; refusedSinceLast: number | null } | null;
    restore: { at: string; restored: number; exact: number; prefix: number; notBackedUp: number; verifyOk: boolean; offsite: boolean } | null;
    proofs: { reviewSuite: { at: string; verdict: string | null; reason: string | null } | null; turnReplays30d: number; lastTurnReplay: string | null };
    jobs: { name: string; at: string | null; state: string | null }[];
  };
  footprint: { days: string[]; perDay: { date: string; bytes: number; byClass: Record<string, number> }[]; writers: { writer: string; bytes: number; days: Record<string, number> }[]; floods: { writer: string; date: string; bytes: number; median: number }[]; total: number; silentStreams: string[] };
  index: { days: number; earliest: string | null; latest: string | null };
}
export interface MomentRow { ts: string; writer: string; stream: string; class: string; kind?: string; severity?: string; op?: string; subject?: string; session?: string; app?: string; title?: string }
export interface Lane { key: string; label: string; rows: number; streams: Record<string, number>; perMinute: number[] }
export interface Moment {
  available: boolean; reason?: string; obfuscated?: boolean;
  from: string; to: string; minutes: number; rows: MomentRow[]; truncated: boolean; total: number; lanes: Lane[];
  counts: Record<string, number>; sentence: string;
  blind: { silentWriters: string[]; unsealedDays: string[]; gaps: { day: string; check: string; count: number | null }[]; notIndexed: boolean };
}

const LABEL: Record<State, string> = { ok: "Healthy", watch: "Watch", bad: "Wrong", unknown: "No reading" };
export const STATE_COLOR: Record<State, string> = { ok: SERIES[2], watch: "var(--warn)", bad: "var(--flare)", unknown: "var(--pewter)" };
const LANE_COLOR: Record<string, string> = { sessions: SERIES[0], code: SERIES[1], apps: SERIES[3], gates: SERIES[4], watch: SERIES[5], work: SERIES[6], people: SERIES[7], record: SERIES[2], other: "var(--ash)" };
const CLASS_COLOR: Record<string, string> = { personal: SERIES[0], system: SERIES[2], public: SERIES[5] };
/** [count key, label for many, label for one]. */
const COUNT_WORDS: [string, string, string][] = [["sessions", "Sessions", "Session"], ["asks", "Asks", "Ask"], ["toolCalls", "Tool calls", "Tool call"], ["commits", "Commits", "Commit"], ["deploys", "Deploys", "Deploy"], ["releases", "Releases", "Release"], ["refusals", "Gate refusals", "Gate refusal"], ["events", "Events", "Event"], ["appErrors", "App errors", "App error"], ["workflowRuns", "Workflow runs", "Workflow run"], ["conversations", "Conversations", "Conversation"]];
export const mb = (b: number) => (b >= 1 << 30 ? (b / (1 << 30)).toFixed(1) + " GB" : b >= 1 << 20 ? (b / (1 << 20)).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const ago = (iso: string | null, now: number) => {
  if (!iso) return "never";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "unknown";
  return ms < 90_000 ? "just now" : ms < 2 * 3_600_000 ? Math.round(ms / 60_000) + " min ago" : ms < 2 * 86_400_000 ? Math.round(ms / 3_600_000) + " h ago" : Math.round(ms / 86_400_000) + " days ago";
};

/** "22 Nov" for a YYYY-MM-DD day, read at its noon so no zone moves it a day. */
const dayWord = (d: string) => { const t = Date.parse(d + "T12:00:00Z"); return Number.isFinite(t) ? new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : d; };

function Bead({ state, size = 8 }: { state: State; size?: number }) {
  const c = STATE_COLOR[state];
  return <span aria-hidden className="block rounded-full shrink-0" style={state === "unknown" ? { width: size, height: size, border: "1.5px solid " + c } : { width: size, height: size, background: c, boxShadow: state === "ok" ? undefined : "0 0 6px " + tint(c, 55) }} />;
}

/** A command to copy, never to run from here (ISC-1167). */
export function CopyCommand({ cmd }: { cmd: string }) {
  const [done, setDone] = useState(false);
  return (
    <span data-command className="inline-flex items-center gap-1.5 min-w-0 max-w-full rounded px-2 py-1 font-mono text-[12px] text-bone" style={{ background: "var(--lead)" }}>
      <code className="min-w-0 break-words">{cmd}</code>
      <button type="button" aria-label={"Copy " + cmd} title="Copy the command" className="shrink-0 text-pewter hover:text-halo"
        onClick={() => { void navigator.clipboard?.writeText(cmd).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }); }}>
        {done ? <CheckIcon className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </span>
  );
}

/** The verdict and every trust check, worst first. */
export function TrustView({ data, now, sample = null }: { data: Overview; now: number; sample?: SampleTag | null }) {
  const h = data.health;
  const rank: Record<State, number> = { bad: 0, watch: 1, unknown: 2, ok: 3 };
  const checks = [...h.checks].sort((a, b) => rank[a.state] - rank[b.state]);
  const parts: Part[] = (["bad", "watch", "unknown", "ok"] as State[]).map((s) => ({ key: s, label: LABEL[s], value: h.checks.filter((c) => c.state === s).length, color: STATE_COLOR[s] }));
  return (
    <Region ask={false} name="replay-trust" accent={STATE_COLOR[h.state]} title="Can I trust the record" icon={<ShieldCheck className="w-4 h-4" />}
      meta={h.checks.length + " checks · read " + fmtClock(data.generated_at)} actions={<>{sample && <SampleMark sample={sample} compact />}<Capsule color={STATE_COLOR[h.state]}>{LABEL[h.state]}</Capsule></>}>
      <div className="flex flex-col gap-4 min-w-0">
        <p className="flex items-start gap-3.5 font-sans font-light text-[21px] sm:text-[26px] leading-[1.2] text-halo min-w-0 break-words">
          <span className="mt-[0.4em]"><Bead state={h.state} size={11} /></span>
          <span data-testid="replay-line" className="min-w-0">{h.line}</span>
        </p>
        <SegmentBar name="replay-checks" parts={parts} label={parts.filter((p) => p.value).map((p) => p.value + " " + p.label.toLowerCase()).join(", ")} />
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5 min-w-0">
          {checks.map((c) => {
            const col = STATE_COLOR[c.state];
            return (
              <div key={c.key} data-check={c.key} data-state={c.state} className="min-w-0 rounded-md px-3 py-2.5 flex flex-col gap-1.5" style={{ background: tint(col, 9), boxShadow: "inset 0 0 0 1px " + tint(col, 24) }}>
                <div className="flex items-center gap-2 min-w-0"><Bead state={c.state} /><span className="text-[13px] font-semibold text-pewter truncate" title={c.name}>{c.name}</span>
                  <span className="ml-auto text-[11.5px] font-mono text-ash shrink-0">{c.at ? ago(c.at, now) : ""}</span></div>
                <div className="font-sans text-[19px] leading-tight break-words" style={{ color: c.state === "ok" ? "var(--halo)" : col }}>{c.reading}</div>
                <div className="text-[12.5px] text-ash leading-snug break-words">{c.detail}</div>
                {c.fix && c.state !== "ok" && <CopyCommand cmd={c.fix} />}
              </div>
            );
          })}
        </div>
      </div>
    </Region>
  );
}

/** One lane's rows per minute as columns, so a burst and a silence read at a glance. */
function LaneStrip({ lane, max }: { lane: Lane; max: number }) {
  const n = lane.perMinute.length;
  const w = 600, hgt = 22, step = w / Math.max(1, n);
  const c = LANE_COLOR[lane.key] ?? "var(--ash)";
  return (
    <svg viewBox={"0 0 " + w + " " + hgt} preserveAspectRatio="none" className="block w-full h-[22px]" role="img" aria-label={lane.label + ": " + lane.rows + " rows"}>
      {lane.perMinute.map((v, i) => v > 0 && (
        <rect key={i} x={i * step + 0.5} width={Math.max(1, step - 1)} y={hgt - Math.max(2, (Math.sqrt(v) / Math.sqrt(Math.max(1, max))) * hgt)} height={Math.max(2, (Math.sqrt(v) / Math.sqrt(Math.max(1, max))) * hgt)} fill={c} rx={1} />
      ))}
    </svg>
  );
}

const SHOWN_ROWS = 250;
/**
 * Rows the moment's list draws before "Show all". The list is in the page's flow, never a scroll box: rows scrolled out of
 * a box were still laid out under the card's edge, so one always sat half cut by the card with no mark of the cut
 * (Pulse ISA F73). The end of the list is the control that says there is more.
 */
export const FIRST_ROWS = 20;

/** What was going on in one window: the sentence, the lanes, the blind spots, then the rows themselves. */
export function MomentView({ m, live, onStep, onNow, minutes, onMinutes, atValue, onAt, sample = null }: {
  m: Moment; live: boolean; onStep: (dir: -1 | 1) => void; onNow: () => void; minutes: number; onMinutes: (n: number) => void; atValue: string; onAt: (v: string) => void;
  /** A sample is one fixed window: the mark stands where the window controls would. */
  sample?: SampleTag | null;
}) {
  const [lane, setLane] = useState<string | null>(null);
  const [allRows, setAllRows] = useState(false);
  const lanes = m.lanes.filter((l) => l.rows > 0);
  const max = Math.max(1, ...lanes.flatMap((l) => l.perMinute));
  const laneOf = (stream: string) => m.lanes.find((l) => l.streams[stream] !== undefined)?.key ?? "other";
  const rows = (lane ? m.rows.filter((r) => laneOf(r.stream) === lane) : m.rows).slice(0, SHOWN_ROWS);
  const blind = m.blind;
  // The note that tool calls are counted but not listed stands only while none of the window's rows is a tool call.
  const toolsUnlisted = (m.counts.toolCalls ?? 0) > 0 && !m.rows.some((r) => /tool/i.test(r.stream));
  return (
    <Region ask={false} name="replay-moment" accent={SERIES[0]} title="What was going on" icon={<History className="w-4 h-4" />}
      meta={fmtDateTime(m.from) + " to " + fmtClock(m.to) + (live && !sample ? " · live" : "")}
      actions={sample ? <SampleMark sample={sample} compact /> :
        <div className="flex flex-wrap items-center gap-1.5">
          <button type="button" data-step="back" aria-label="One window earlier" className="rounded p-1 text-pewter hover:text-halo" style={{ background: "var(--lead)" }} onClick={() => onStep(-1)}><ChevronLeft className="w-4 h-4" /></button>
          <input type="datetime-local" aria-label="Centre the window on a time" value={atValue} onChange={(e) => onAt(e.target.value)} className="rounded px-2 py-0.5 text-[12.5px] font-mono text-bone" style={{ background: "var(--lead)", colorScheme: "dark" }} />
          <select aria-label="Window length" value={minutes} onChange={(e) => onMinutes(Number(e.target.value))} className="rounded px-1.5 py-0.5 text-[12.5px] text-bone" style={{ background: "var(--lead)" }}>
            {[5, 10, 20, 60, 120].map((n) => <option key={n} value={n}>{n} min</option>)}
          </select>
          <button type="button" data-step="forward" aria-label="One window later" disabled={live} className="rounded p-1 text-pewter hover:text-halo disabled:opacity-30" style={{ background: "var(--lead)" }} onClick={() => onStep(1)}><ChevronRight className="w-4 h-4" /></button>
          <button type="button" aria-label="Back to now" disabled={live} className="rounded px-2 py-0.5 text-[12.5px] font-semibold text-pewter hover:text-halo disabled:opacity-30" style={{ background: "var(--lead)" }} onClick={onNow}>Now</button>
        </div>
      }>
      <div className="flex flex-col gap-4 min-w-0">
        <p data-testid="moment-sentence" className="font-sans font-light text-[18px] sm:text-[21px] leading-snug text-halo break-words">{m.sentence}</p>
        <div className="flex flex-wrap gap-2 min-w-0" data-counts>
          {COUNT_WORDS.filter(([k]) => (m.counts[k] ?? 0) > 0).map(([k, many, one]) => (
            <span key={k} data-count={k} className="inline-flex items-baseline gap-1.5 rounded px-2 py-1 min-w-0" style={{ background: k === "refusals" || k === "appErrors" ? tint("var(--warn)", 12) : "var(--lead)" }}>
              <span className="font-sans text-[17px] text-halo">{fmt(m.counts[k]!)}</span><span className="text-[12px] text-ash">{m.counts[k] === 1 ? one : many}</span>
            </span>
          ))}
        </div>
        <div className="flex flex-col gap-1.5 min-w-0" data-lanes>
          {lanes.map((l) => (
            <button type="button" key={l.key} data-lane={l.key} aria-pressed={lane === l.key} onClick={() => setLane(lane === l.key ? null : l.key)}
              className="grid grid-cols-[minmax(0,8.5rem)_minmax(0,1fr)_3.5rem] sm:grid-cols-[11rem_minmax(0,1fr)_4.5rem] items-center gap-3 text-left rounded px-1.5 py-0.5 min-w-0"
              style={{ background: lane === l.key ? tint(LANE_COLOR[l.key] ?? "var(--ash)", 12) : undefined }}>
              <span className="flex items-center gap-2 min-w-0"><span aria-hidden className="block w-2 h-2 rounded-full shrink-0" style={{ background: LANE_COLOR[l.key] }} /><span className="text-[13px] leading-tight text-bone break-words sm:truncate min-w-0" title={l.label}>{l.label}</span></span>
              <LaneStrip lane={l} max={max} />
              <span className="font-mono text-[12px] text-pewter text-right">{fmt(l.rows)}</span>
            </button>
          ))}
          {lanes.length === 0 && <p className="text-[13px] text-ash">Nothing on this Mac wrote to the record in this window.</p>}
        </div>
        {/* Always drawn: the window is this Mac's record, and rows other machines and apps write straight to the cloud record are not in it until they are pulled. A sample's note is calm: it names no blind spot (Pulse ISA F67). */}
        {(
          <div data-blind className="flex flex-col gap-1.5 rounded-md px-3 py-2.5 min-w-0" style={sample ? { background: "var(--lead)", boxShadow: "inset 0 0 0 1px var(--line-1)" } : { background: tint("var(--warn)", 8), boxShadow: "inset 0 0 0 1px " + tint("var(--warn)", 22) }}>
            <div className="flex items-center gap-2 text-[13px] font-semibold text-bone">{sample ? <Info className="w-3.5 h-3.5 text-pewter" /> : <TriangleAlert className="w-3.5 h-3.5" style={{ color: "var(--warn)" }} />}What this window cannot show</div>
            {blind.silentWriters.length > 0 && <div className="text-[12.5px] text-ash break-words">Usually writing at this hour, silent here: <span className="font-mono text-bone">{blind.silentWriters.join(", ")}</span></div>}
            {blind.unsealedDays.length > 0 && <div className="text-[12.5px] text-ash">Not sealed yet, so still editable: {blind.unsealedDays.join(", ")}</div>}
            {blind.gaps.map((g) => <div key={g.day + g.check} className="text-[12.5px] text-ash">The witness check found a {g.check} gap on {g.day}{g.count !== null ? " (" + fmt(g.count) + ")" : ""}.</div>)}
            {blind.notIndexed && <div className="text-[12.5px] text-ash">Part of this window is not indexed yet.</div>}
            <div className="text-[12.5px] text-ash">This is the record on this Mac: rows other machines and apps write straight to the cloud record are not shown here.</div>
          </div>
        )}
        <div className="min-w-0" data-rows>
          <div className="flex items-baseline gap-2 mb-1.5"><span className="text-[13px] font-semibold text-pewter">Rows, newest first</span>
            <span className="font-mono text-[12px] text-ash">{fmt(rows.length)} of {fmt(lane ? m.lanes.find((l) => l.key === lane)?.rows ?? 0 : m.total)}{m.truncated ? " (capped)" : ""}{toolsUnlisted ? " · tool calls counted, not listed" : ""}</span></div>
          <ol className="flex flex-col min-w-0">
            {(allRows ? rows : rows.slice(0, FIRST_ROWS)).map((r, i) => (
              <li key={i} data-row={r.stream} className="grid grid-cols-[3.2rem_minmax(0,1fr)] sm:grid-cols-[3.6rem_9rem_12rem_minmax(0,1fr)] gap-x-3 items-baseline py-[3px] border-b border-[color:var(--line-1)] min-w-0">
                <span className="font-mono text-[12px] text-pewter">{fmtClock(r.ts)}</span>
                <span className="flex items-center gap-1.5 min-w-0"><span aria-hidden className="block w-1.5 h-1.5 rounded-full shrink-0" style={{ background: LANE_COLOR[laneOf(r.stream)] }} /><span className="font-mono text-[12px] text-bone min-w-0 break-words sm:truncate" title={r.stream + (r.kind ? " · " + r.kind : "")}>{r.stream}{r.kind ? " · " + r.kind : ""}</span></span>
                <span className="hidden sm:block font-mono text-[12px] text-ash truncate" title={r.writer}>{r.writer}</span>
                <span className="col-start-2 sm:col-start-auto text-[12.5px] text-bone break-words sm:truncate min-w-0" data-sensitive title={r.title ?? r.subject ?? r.op ?? r.app ?? ""}>{r.title ?? r.subject ?? r.op ?? r.app ?? ""}</span>
              </li>
            ))}
          </ol>
          {rows.length > FIRST_ROWS && (
            <div className="mt-2"><Expander name="replay-rows" open={allRows} onToggle={() => setAllRows((v) => !v)} more={"Show all " + fmt(rows.length)} less={"Show the first " + FIRST_ROWS} /></div>
          )}
        </div>
      </div>
    </Region>
  );
}

/** Bytes per day by class for thirty days, the floods named, the biggest writers listed. */
export function FootprintView({ data, sample = null }: { data: Overview; sample?: SampleTag | null }) {
  const f = data.footprint;
  const max = Math.max(1, ...f.perDay.map((d) => d.bytes));
  const flooded = new Set(f.floods.map((x) => x.date));
  const w = 600, hgt = 90, step = w / Math.max(1, f.perDay.length);
  return (
    <Region ask={false} name="replay-footprint" accent={SERIES[5]} title="What each writer adds" icon={<HardDrive className="w-4 h-4" />} meta={mb(f.total) + " in 30 days · indexed " + data.index.days + " days since " + (data.index.earliest ?? "—")} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
      <div className="flex flex-col gap-4 min-w-0">
        <svg viewBox={"0 0 " + w + " " + hgt} preserveAspectRatio="none" className="block w-full h-[90px]" role="img" aria-label={"Bytes per day for 30 days, largest " + mb(max)}>
          {f.perDay.map((d, i) => {
            let y = hgt;
            return (["personal", "system", "public"] as const).map((cls) => {
              const v = d.byClass[cls] ?? 0;
              const share = d.bytes ? (Math.sqrt(d.bytes) / Math.sqrt(max)) * (hgt - 4) * (v / d.bytes) : 0;
              y -= share;
              return share > 0 ? <rect key={d.date + cls} x={i * step + 1} y={y} width={Math.max(1, step - 2)} height={share} fill={flooded.has(d.date) ? "var(--flare)" : CLASS_COLOR[cls]} opacity={flooded.has(d.date) ? 0.85 : 0.8}><title>{d.date + " " + cls + " " + mb(v)}</title></rect> : null;
            });
          })}
        </svg>
        {f.floods.length > 0 && (
          <div data-floods className="flex flex-col gap-1 min-w-0">
            <span className="text-[13px] font-semibold text-pewter">Floods: a day over ten times the writer's usual size</span>
            {f.floods.slice(0, 12).map((x) => (
              <div key={x.writer + x.date} className="flex flex-wrap items-baseline gap-x-3 text-[12.5px] min-w-0"><span className="font-mono text-pewter">{x.date}</span><span className="font-mono text-bone truncate" title={x.writer}>{x.writer}</span>
                <span style={{ color: "var(--flare)" }}>{mb(x.bytes)}</span><span className="text-ash">usually {mb(x.median)}</span></div>
            ))}
          </div>
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1 min-w-0" data-writers>
          {f.writers.slice(0, 12).map((x) => (
            <div key={x.writer} className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3 items-center min-w-0">
              <div className="min-w-0"><div className="font-mono text-[12px] text-bone truncate" title={x.writer}>{x.writer}</div>
                <div className="h-[4px] rounded-full mt-0.5" style={{ width: Math.max(2, (x.bytes / Math.max(1, f.writers[0]!.bytes)) * 100) + "%", background: SERIES[5] }} /></div>
              <span className="font-mono text-[12px] text-pewter text-right">{mb(x.bytes)}</span>
            </div>
          ))}
        </div>
        {f.silentStreams.length > 0 && <p className="text-[12.5px] text-ash break-words">Registered streams with no rows in 30 days: <span className="font-mono text-bone">{f.silentStreams.join(", ")}</span></p>}
      </div>
    </Region>
  );
}

/** Can STATE be rebuilt from the record, and do the replays that prove fixes run. */
export function ProofsView({ data, now, sample = null }: { data: Overview; now: number; sample?: SampleTag | null }) {
  const d = data.health.drill, r = data.health.restore, p = data.health.proofs;
  const trend = d?.trend ?? [];
  const maxLoss = Math.max(1, ...trend.map((t) => t.loss));
  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 min-w-0">
      <Region ask={false} name="replay-rebuild" accent={SERIES[2]} title="Rebuild scoreboard" icon={<Database className="w-4 h-4" />} meta={d?.at ? "drill " + ago(d.at, now) : "no drill"} actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
        {d ? (
          <div className="flex flex-col gap-3 min-w-0">
            <div className="grid grid-cols-3 gap-3 min-w-0">
              <div data-stat="history"><div className="text-[12px] text-ash">History at risk</div><div className="font-sans text-[22px]" style={{ color: d.historyAtRisk === null ? "var(--pewter)" : d.historyAtRisk ? "var(--flare)" : "var(--halo)" }}>{d.historyAtRisk === null ? "Not measured" : fmt(d.historyAtRisk)}</div></div>
              <div data-stat="views"><div className="text-[12px] text-ash">Views rebuild equal</div><div className="font-sans text-[22px] text-halo">{d.viewsEqual} of {d.viewsTotal}</div></div>
              <div data-stat="unclaimed"><div className="text-[12px] text-ash">Files no view claims</div><div className="font-sans text-[22px] text-halo">{fmt(d.loss ?? 0)}</div></div>
            </div>
            {trend.length > 1 && (
              <div data-drill-trend className="flex flex-col gap-1 min-w-0">
                <span className="text-[12.5px] font-semibold text-pewter">Files no view claims, over the last {trend.length} drills</span>
                <svg viewBox="0 0 600 40" preserveAspectRatio="none" className="block w-full h-[40px]" role="img" aria-label={"Unclaimed files over " + trend.length + " drills, latest " + fmt(trend[trend.length - 1]!.loss)}>
                  <polyline fill="none" stroke={SERIES[2]} strokeWidth={1.6} points={trend.map((t, i) => (i / (trend.length - 1)) * 600 + "," + (38 - (t.loss / maxLoss) * 34)).join(" ")} vectorEffect="non-scaling-stroke" />
                </svg>
                <div className="flex justify-between font-mono text-[12px] text-pewter"><span>{dayWord(trend[0]!.date)}</span><span>{dayWord(trend[trend.length - 1]!.date)}</span></div>
              </div>
            )}
            {d.unequal.length > 0 && <p className="text-[12.5px] text-ash break-words">Views that rebuild differently: <span className="font-mono text-bone">{d.unequal.join(", ")}</span></p>}
            {d.unmaterialized.length > 0 && <p className="text-[12.5px] text-ash break-words">Views with no rebuild yet: <span className="font-mono text-bone">{d.unmaterialized.join(", ")}</span></p>}
            {d.unclaimedTop.length > 0 && (
              <div className="flex flex-col gap-0.5 min-w-0"><span className="text-[12.5px] font-semibold text-pewter">{sample ? "Largest folders kept outside the record" : "Largest unclaimed folders in STATE"}</span>
                {d.unclaimedTop.map((u) => <div key={u.dir} className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3 text-[12px] min-w-0"><span className="font-mono text-bone truncate" title={u.dir}>{u.dir}</span><span className="font-mono text-pewter text-right">{fmt(u.files)}</span></div>)}
              </div>
            )}
            {!sample && <p className="text-[12px] text-ash">Unclaimed files are a raw count, not the score: history at risk is the score, and nothing measures it yet.</p>}
          </div>
        ) : <p className="text-[13px] text-ash">No drill in the last three days.</p>}
      </Region>
      <Region ask={false} name="replay-proofs" accent={SERIES[4]} title="Proofs" icon={<FlaskConical className="w-4 h-4" />} meta="replays that test a fix against its miss" actions={sample ? <SampleMark sample={sample} compact /> : undefined}>
        <div className="flex flex-col gap-3 min-w-0">
          <div data-proof="restore" className="min-w-0"><div className="text-[13px] font-semibold text-pewter">Restore from backup</div>
            <div className="text-[13.5px] text-bone">{r ? (r.verifyOk ? "Verified" : "Failed") + " " + ago(r.at, now) + ": " + fmt(r.restored) + " segments, " + fmt(r.notBackedUp) + " not backed up yet, from the " + (r.offsite ? "offsite" : "local") + " copy" : "No restore drill in 14 days."}</div></div>
          <div data-proof="review" className="min-w-0"><div className="text-[13px] font-semibold text-pewter">Fix replays (review suite)</div>
            <div className="text-[13.5px] text-bone break-words">{p.reviewSuite ? (p.reviewSuite.verdict ?? "no verdict") + " " + ago(p.reviewSuite.at, now) + (p.reviewSuite.reason ? ": " + p.reviewSuite.reason : "") : "No run in 30 days."}</div></div>
          <div data-proof="turn" className="min-w-0"><div className="text-[13px] font-semibold text-pewter">Turn replays</div>
            <div className="text-[13.5px] text-bone">{p.turnReplays30d ? fmt(p.turnReplays30d) + " in 30 days, last " + ago(p.lastTurnReplay, now) : "None in 30 days."}</div></div>
          <div data-jobs className="flex flex-col gap-0.5 min-w-0"><div className="text-[13px] font-semibold text-pewter">The record's own jobs</div>
            {data.health.jobs.map((j) => {
              const s: State = !j.at ? "unknown" : j.state === "succeeded" ? "ok" : "bad";
              return <div key={j.name} data-job={j.name} className="flex items-center gap-2 text-[12.5px] min-w-0"><Bead state={s} size={7} /><span className="font-mono text-bone">{j.name}</span><span className="text-ash">{j.at ? (j.state ?? "ran") + " " + ago(j.at, now) : "no run in two days"}</span></div>;
            })}
          </div>
        </div>
      </Region>
    </div>
  );
}

