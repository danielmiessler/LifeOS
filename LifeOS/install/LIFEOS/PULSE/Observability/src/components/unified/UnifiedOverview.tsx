"use client";

import { alpha, linksOf, nameLabel, stateLabel, type MemberWire, type Track } from "@/components/teams/model";
import SampleChip from "@/components/SampleChip";
import { useTrackSample } from "./unified-data";
import {
  callsPerSpan,
  endedAt,
  isEnded,
  memberCalls10m,
  ROTATE_MS,
  runHref,
  runNumbers,
  stageOrder,
  TRACKS,
  type UnifiedRun,
  type UnifiedTrack,
} from "./unified-model";

/**
 * Unified's run cards (Pulse ISA F41, ISC-776, ISC-780, ISC-782, ISC-785): the strip's miniature of each live run, a
 * chip for a crowded strip, the featured mark, the track key, and the lead's shape for each track. Each miniature is
 * its run as a small live stage: the lead inside its criteria ring, every agent a node in its own colour (lit and
 * breathing while working, dim while idle, hollow when done, a broken red edge when stalled), the lines between them
 * flowing while work or messages are live, an hour of tool calls in five-minute bars, and the working count.
 */

/** A strip card's height: the picture, its minute bars, the name and the numbers, inside the strip's 180 px (ISC-782). */
export const CARD_H = 168;
/** A chip's height and the gap between chips: four rows of them fit the strip's 180 px. */
export const CHIP_H = 40;
export const CHIP_GAP = 6;
export const CHIP_MIN_W = 140;

/** A track's lead shape, centred on (x, y): a rounded square for a Native session, a hexagon for a Team lead. */
export function LeadShape({ track, x, y, r, fill, stroke, strokeWidth = 1.5 }: { track: UnifiedTrack; x: number; y: number; r: number; fill: string; stroke: string; strokeWidth?: number }) {
  if (track === "native") return <rect x={x - r} y={y - r} width={2 * r} height={2 * r} rx={r * 0.32} fill={fill} stroke={stroke} strokeWidth={strokeWidth} />;
  const pts = Array.from({ length: 6 }, (_, i) => {
    const a = Math.PI / 6 + (i * Math.PI) / 3;
    return `${(x + r * 1.12 * Math.cos(a)).toFixed(2)},${(y + r * 1.12 * Math.sin(a)).toFixed(2)}`;
  }).join(" ");
  return <polygon points={pts} fill={fill} stroke={stroke} strokeWidth={strokeWidth} strokeLinejoin="round" />;
}

/** A run's hour of work: one bar per five minutes, the newest on the right, in its track's colour; a quiet span keeps a faint stub so the hour still reads as a timeline. */
function PulseBars({ counts, color }: { counts: number[]; color: string }) {
  const peak = Math.max(1, ...counts);
  const bw = 100 / counts.length;
  return (
    <svg viewBox="0 0 100 20" preserveAspectRatio="none" className="block w-full h-[16px]" aria-hidden>
      {counts.map((c, i) => {
        const h = c ? 4 + (c / peak) * 16 : 1.6;
        return <rect key={i} data-minute={c} x={i * bw + bw * 0.14} y={20 - h} width={bw * 0.72} height={h} rx={1} fill={c ? color : alpha(color, 0.25)} opacity={c ? 0.5 + (i / counts.length) * 0.5 : 1} style={c && i === counts.length - 1 ? { filter: `drop-shadow(0 0 3px ${color})` } : undefined} />;
      })}
    </svg>
  );
}

/** One agent as a lit tile: filled and glowing while working, dim while idle, hollow when done, a broken red edge when stalled; a bar inside for its calls in the last ten minutes. */
function AgentTile({ m, x, y, w, h, now, track }: { m: MemberWire; x: number; y: number; w: number; h: number; now: number; track: Track }) {
  const color = m.color || "var(--ash)";
  const calls = memberCalls10m(m, now).count;
  const working = m.state === "working";
  const fill = working ? color : m.state === "idle" ? alpha(color, 0.4) : m.state === "done" ? alpha(color, 0.22) : "transparent";
  const stroke = m.state === "stalled" ? "var(--flare)" : m.state === "not-started" ? "var(--pewter)" : alpha(color, working ? 1 : 0.6);
  return (
    <g data-agent-node={m.name} data-state={m.state} data-calls={calls}>
      <title>{`${nameLabel(m.name, track)} · ${stateLabel(m.state)} · ${calls} calls in 10 min`}</title>
      {working && <rect x={x - 1.5} y={y - 1.5} width={w + 3} height={h + 3} rx={3.5} fill="none" stroke={alpha(color, 0.45)} className="uv-breathe" />}
      <rect x={x} y={y} width={w} height={h} rx={2.5} fill={fill} stroke={stroke} strokeWidth={1} strokeDasharray={m.state === "stalled" ? "2 1.5" : m.state === "not-started" ? "1 1.5" : undefined} />
      {calls > 0 && <rect x={x + 2} y={y + h - 2 - Math.min(h - 4, (calls / 5) * (h - 4))} width={2} height={Math.min(h - 4, (calls / 5) * (h - 4))} fill={working ? "var(--abyss)" : color} opacity={0.85} />}
    </g>
  );
}

/** The tiles of a run's agents, the lead first in its track's shape, then one tile per agent; past the room, a count. */
function AgentTiles({ run, now, cols, rows, tile, gap, c }: { run: UnifiedRun; now: number; cols: number; rows: number; tile: { w: number; h: number }; gap: number; c: string }) {
  const members = run.view?.members ?? [];
  const lead = members.find((m) => m.role === "lead") ?? null;
  const crew = stageOrder(members);
  const leadW = rows * tile.h + (rows - 1) * gap;
  const room = cols * rows;
  // Past the room, the last cell (two cells once the count has two digits) carries the count of the rest.
  const moreCells = crew.length <= room ? 0 : crew.length - (room - 1) >= 10 ? 2 : 1;
  const shown = crew.slice(0, room - moreCells);
  const more = crew.length - shown.length;
  const W = leadW + 6 + cols * (tile.w + gap);
  const H = leadW;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMinYMid meet" className="block w-full" style={{ height: H }} role="img" aria-label={`${members.length} agents: ${crew.filter((m) => m.state === "working").length} working`}>
      {lead && (
        <g data-agent-node={lead.name} data-state={lead.state}>
          <title>{`${nameLabel(lead.name, run.track)} · ${stateLabel(lead.state)}`}</title>
          <LeadShape track={run.track} x={leadW / 2} y={H / 2} r={leadW / 2 - 4} fill={alpha(c, lead.state === "working" ? 0.55 : 0.2)} stroke={c} strokeWidth={1.8} />
          <circle cx={leadW / 2} cy={H / 2} r={3.5} fill={lead.state === "stalled" ? "var(--flare)" : lead.color || c} />
        </g>
      )}
      {shown.map((m, i) => (
        <AgentTile key={m.name} m={m} track={run.track} x={leadW + 6 + (i % cols) * (tile.w + gap)} y={Math.floor(i / cols) * (tile.h + gap)} w={tile.w} h={tile.h} now={now} />
      ))}
      {more > 0 && (
        <text x={leadW + 6 + (cols - moreCells / 2) * (tile.w + gap) - gap / 2} y={(rows - 1) * (tile.h + gap) + tile.h / 2} dominantBaseline="central" textAnchor="middle" fontSize={9} fontWeight={700} fill="var(--ash)">{`+${more}`}</text>
      )}
    </svg>
  );
}

/** How long a message keeps a strip card's line lit. */
const CARD_HOT_MS = 6 * 60_000;

/** Where the strip card's graph puts its agents: up to ten on an inner orbit, eighteen more on an outer one. */
const ORBITS = [
  { cap: 10, rx: 54, ry: 27 },
  { cap: 18, rx: 86, ry: 37 },
] as const;
const GW = 200;
const GH = 86;

/**
 * A run drawn as a small live stage (ISC-776, ISC-785): the lead in its track's shape at the centre inside a ring for
 * the ISA's criteria, every agent a node in its own colour on an orbit round it, working ones first at the top, lit
 * and breathing, a dot per call each made in the last ten minutes, a line from the lead to each agent that thickens
 * with the messages between them and flows while the agent works or a message is fresh, and arcs between agents that
 * talked. Past twenty-eight agents, a count.
 */
function RunGraph({ run, now, c }: { run: UnifiedRun; now: number; c: string }) {
  const members = run.view?.members ?? [];
  const lead = members.find((m) => m.role === "lead") ?? null;
  const crew = stageOrder(members);
  const room = ORBITS[0].cap + ORBITS[1].cap;
  const shown = crew.length > room ? crew.slice(0, room - 1) : crew;
  const more = crew.length - shown.length;
  const inner = shown.slice(0, ORBITS[0].cap);
  const outer = shown.slice(ORBITS[0].cap);
  const cx = GW / 2;
  const cy = GH / 2;
  const nodeR = shown.length <= 6 ? 7 : shown.length <= 10 ? 6 : 4.6;
  const place = (list: MemberWire[], o: (typeof ORBITS)[number]) =>
    list.map((m, i) => {
      const a = -Math.PI / 2 + ((i + (list.length % 2 ? 0 : 0.5)) * 2 * Math.PI) / Math.max(list.length, 1);
      return { m, x: cx + o.rx * Math.cos(a), y: cy + o.ry * Math.sin(a), r: o === ORBITS[0] ? nodeR : Math.min(nodeR, 4.2) };
    });
  const nodes = [...place(inner, ORBITS[0]), ...place(outer, ORBITS[1])];
  const at = new Map(nodes.map((n) => [n.m.name, n]));
  const links = linksOf(run.view?.messages ?? []);
  const linkOf = (a: string, b: string) => links.find((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a)) ?? null;
  const fresh = (iso: string | null) => !!iso && now - Date.parse(iso) < CARD_HOT_MS;
  const crit = run.view?.criteria ?? run.criteria;
  const ticked = crit ? (crit as { ticked?: number }).ticked ?? crit.checked : 0;
  const f = crit && crit.total > 0 ? Math.min(1, ticked / crit.total) : 0;
  const ringR = 15;
  const circ = 2 * Math.PI * ringR;
  const leadWorking = lead?.state === "working";
  const working = crew.filter((m) => m.state === "working").length;
  return (
    <svg viewBox={`0 0 ${GW} ${GH}`} preserveAspectRatio="xMidYMid meet" className="block w-full flex-1 min-h-0" style={{ maxHeight: GH, minHeight: 58 }} role="img" aria-label={`${members.length} agents: ${working} working`}>
      {ORBITS.map((o, i) => (
        <ellipse key={i} cx={cx} cy={cy} rx={o.rx} ry={o.ry} fill="none" stroke={alpha(c, i ? 0.08 : 0.14)} strokeWidth={1} strokeDasharray={i ? "2 4" : undefined} />
      ))}
      <ellipse cx={cx} cy={cy} rx={36} ry={22} fill={alpha(c, leadWorking ? 0.14 : 0.07)} />
      {lead &&
        nodes.map((n) => {
          const l = linkOf(lead.name, n.m.name);
          const msgs = l ? l.ab + l.ba : 0;
          const hot = n.m.state === "working" || fresh(l?.last ?? null);
          const col = n.m.color || "var(--ash)";
          const mx = (cx + n.x) / 2 + (n.y - cy) * 0.18;
          const my = (cy + n.y) / 2 - (n.x - cx) * 0.18;
          const d = `M ${cx} ${cy} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${n.x.toFixed(1)} ${n.y.toFixed(1)}`;
          return (
            <g key={`l-${n.m.name}`} data-card-line={n.m.name} data-hot={hot ? "true" : undefined}>
              {hot && <path d={d} fill="none" stroke={col} strokeWidth={4 + Math.min(3, msgs / 3)} opacity={0.18} strokeLinecap="round" />}
              <path d={d} fill="none" stroke={col} strokeWidth={(hot ? 1.6 : 1) + Math.min(2.2, msgs / 4)} opacity={hot ? 0.95 : msgs ? 0.42 : 0.2} strokeLinecap="round" className={hot ? "uv-flow" : undefined} strokeDasharray={hot ? "5 4" : undefined} />
            </g>
          );
        })}
      {links
        .filter((l) => (!lead || (l.a !== lead.name && l.b !== lead.name)) && at.has(l.a) && at.has(l.b))
        .map((l) => {
          const A = at.get(l.a)!;
          const B = at.get(l.b)!;
          const bx = (A.x + B.x) / 2 + (cx - (A.x + B.x) / 2) * 0.5;
          const by = (A.y + B.y) / 2 + (cy - (A.y + B.y) / 2) * 0.5;
          const hot = fresh(l.last);
          return <path key={`c-${l.key}`} data-card-chord={l.key} d={`M ${A.x.toFixed(1)} ${A.y.toFixed(1)} Q ${bx.toFixed(1)} ${by.toFixed(1)} ${B.x.toFixed(1)} ${B.y.toFixed(1)}`} fill="none" stroke={A.m.color || "var(--ash)"} strokeWidth={1 + Math.min(1.6, (l.ab + l.ba) / 5)} opacity={hot ? 0.85 : 0.35} className={hot ? "uv-flow" : undefined} strokeDasharray={hot ? "4 3" : undefined} />;
        })}
      {nodes.map(({ m, x, y, r }) => {
        const col = m.color || "var(--ash)";
        const live = m.state === "working";
        const calls = memberCalls10m(m, now).count;
        const fill = live ? col : m.state === "idle" ? alpha(col, 0.45) : m.state === "done" ? alpha(col, 0.16) : "transparent";
        const stroke = m.state === "stalled" ? "var(--flare)" : m.state === "not-started" ? "var(--pewter)" : alpha(col, live ? 1 : 0.7);
        return (
          <g key={m.name} data-agent-node={m.name} data-state={m.state} data-calls={calls}>
            <title>{`${nameLabel(m.name, run.track)} · ${stateLabel(m.state)} · ${calls} calls in 10 min`}</title>
            {live && <circle cx={x} cy={y} r={r + 4.5} fill={alpha(col, 0.22)} stroke={alpha(col, 0.55)} strokeWidth={1} className="uv-breathe" />}
            <circle cx={x} cy={y} r={r} fill={fill} stroke={stroke} strokeWidth={live ? 1.6 : 1.2} strokeDasharray={m.state === "stalled" ? "2 1.5" : m.state === "not-started" ? "1 1.5" : undefined} style={live ? { filter: `drop-shadow(0 0 4px ${col})` } : undefined} />
            {live && <circle cx={x} cy={y} r={Math.max(1.4, r * 0.32)} fill="var(--abyss)" opacity={0.7} />}
            {Array.from({ length: Math.min(5, calls) }, (_, k) => {
              const a = -Math.PI / 2 + (k - (Math.min(5, calls) - 1) / 2) * 0.62;
              return <circle key={k} data-call-dot cx={x + (r + 3.2) * Math.cos(a)} cy={y + (r + 3.2) * Math.sin(a)} r={1.15} fill={col} />;
            })}
          </g>
        );
      })}
      {lead && (
        <g data-agent-node={lead.name} data-state={lead.state} data-calls={memberCalls10m(lead, now).count}>
          <title>{`${nameLabel(lead.name, run.track)} · ${stateLabel(lead.state)}`}</title>
          <g data-progress={crit && crit.total ? Math.round(f * 100) : "none"}>
            <circle cx={cx} cy={cy} r={ringR} fill="var(--surface-2)" stroke={crit && crit.total ? alpha("var(--ok)", 0.2) : alpha("var(--pewter)", 0.35)} strokeWidth={3} strokeDasharray={crit && crit.total ? undefined : "1.5 3"} />
            {crit && crit.total > 0 && <circle cx={cx} cy={cy} r={ringR} fill="none" stroke="var(--ok)" strokeWidth={3} strokeLinecap="round" strokeDasharray={`${(circ * f).toFixed(1)} ${circ.toFixed(1)}`} transform={`rotate(-90 ${cx} ${cy})`} style={{ filter: "drop-shadow(0 0 3px var(--ok))" }} />}
          </g>
          {leadWorking && <circle cx={cx} cy={cy} r={ringR + 5} fill="none" stroke={alpha(c, 0.5)} strokeWidth={1.2} className="uv-breathe" />}
          <LeadShape track={run.track} x={cx} y={cy} r={8.5} fill={alpha(c, leadWorking ? 0.7 : 0.3)} stroke={c} strokeWidth={1.8} />
          <circle cx={cx} cy={cy} r={2.6} fill={lead.state === "stalled" ? "var(--flare)" : leadWorking ? "var(--abyss)" : c} />
        </g>
      )}
      {more > 0 && (
        <text x={GW - 4} y={GH - 4} textAnchor="end" fontSize={10} fontWeight={700} fill="var(--ash)">{`+${more}`}</text>
      )}
    </svg>
  );
}

/**
 * A run's small card: a strip card of the overview (ISC-776, ISC-780, ISC-785). A miniature of the run: its track's
 * colour on the rail, the run drawn as a small live stage, an hour of tool calls, the working count and the calls made. `featured` marks the run the stage is showing, with a bar that fills while
 * the rotation counts toward the next run (`held` stops it).
 */
export function RunPicture({ run, now, selected, featured = false, held = false, onPick }: { run: UnifiedRun; now: number; selected: boolean; featured?: boolean; held?: boolean; onPick: (r: UnifiedRun) => void }) {
  const track = TRACKS[run.track];
  const c = track.color;
  const n = runNumbers(run, now);
  const toolsAll = (run.view?.members ?? []).reduce((sum, m) => sum + (m.tools ?? 0), 0);
  const callsText = `${toolsAll.toLocaleString("en-US")} calls`;
  const ended = isEnded(run);
  const endText = ended ? `Ended ${endedAt(run.ended as string, now)}` : "";
  const sample = useTrackSample(run.track);
  return (
    <li
      data-run={run.id}
      data-track={run.track}
      data-track-color={c}
      data-picture
      data-ended={ended ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      data-featured={featured ? "true" : undefined}
      className="uv-tile relative min-w-0 rounded-lg overflow-hidden"
      style={{
        height: CARD_H,
        background: `linear-gradient(165deg, ${alpha(c, featured ? 0.26 : 0.12)} 0%, transparent 55%), var(--surface-2)`,
        border: `1px solid ${featured ? "var(--hand)" : selected ? alpha("var(--hand)", 0.6) : alpha(c, 0.35)}`,
        borderTop: `3px solid ${c}`,
        boxShadow: featured ? `0 0 0 1px var(--hand), 0 0 26px ${alpha(c, 0.35)}, inset 0 1px 0 ${alpha(c, 0.4)}` : `0 0 18px ${alpha(c, 0.08)}, inset 0 1px 0 var(--glass-edge)`,
      }}
    >
      <button
        type="button"
        data-pick={run.id}
        aria-current={selected ? "true" : undefined}
        aria-label={`${track.label}: ${run.title}. ${ended ? `${endText}.` : `${n.working} of ${n.agents} agents working.`} Select it.`}
        title={run.title}
        onClick={() => onPick(run)}
        className="relative flex flex-col w-full h-full text-left px-2.5 pt-2 pb-1.5 gap-1"
      >
        <span className="flex items-center gap-2 min-w-0 pr-7">
          {/* A long title wraps to a second line rather than being cut (Pulse ISA F67, wave 7); the graph below gives up the height. */}
          <span className="min-w-0 flex-1 text-[13px] font-bold leading-snug text-bone line-clamp-2 [overflow-wrap:anywhere]">{run.title}</span>
        </span>
        {/* The graph and its corner mark share one box under the title, so the mark follows a title that wraps to two lines. */}
        <span className="relative flex flex-col flex-1 min-h-0">
        {/* A run from the shipped sample carries its own small Sample tag, where an ended run says Ended (Pulse ISA F67). On a
            phone it stands in flow above the graph, which it overlapped in the corner (wave 9 at 390). */}
        {sample && !ended && (
          <span data-picture-sample className="self-start mb-1 sm:mb-0 sm:absolute sm:left-0 sm:top-0 sm:z-[1]">
            <SampleChip />
          </span>
        )}
        <RunGraph run={run} now={now} c={c} />
        {ended && (
          <span data-ended-mark title={`${track.label} run, ended ${endedAt(run.ended as string, now)}`} className="absolute left-0 top-0 rounded-sm px-1.5 py-px font-mono text-[10.5px] font-bold whitespace-nowrap" style={{ color: "var(--bone)", background: "var(--surface-1)", border: `1px solid ${alpha(c, 0.55)}` }}>
            {endText}
          </span>
        )}
        </span>
        <PulseBars counts={callsPerSpan(run, now, 12, 5 * 60_000)} color={c} />
        <span className="flex items-baseline gap-x-1.5 whitespace-nowrap mt-auto" title={ended ? `${endText} · ${callsText} in all` : `${n.working} of ${n.agents} agents working · ${callsText} so far, ${n.tools10m}${n.toolsFloor ? "+" : ""} in the last 10 min`}>
          <span data-working={ended ? 0 : n.working} className="tabular-nums" style={{ fontFamily: "var(--jura)", fontSize: 19, fontWeight: 300, lineHeight: 1.15, color: n.working && !ended ? c : "var(--pewter)" }}>
            {ended ? 0 : n.working}
          </span>
          <span className="text-[12.5px] font-semibold text-pewter">{`/${n.agents}`}</span>
          <span className="ml-auto font-mono text-[12px] tabular-nums" style={{ color: c }}>{callsText}</span>
        </span>
      </button>
      {featured && <FeaturedBar held={held} />}
      <a
        href={runHref(run)}
        data-open-tab={track.tab}
        aria-label={`Open ${run.title} on the ${track.label} tab`}
        title={`Open on the ${track.label} tab`}
        className="absolute top-1.5 right-1.5 flex items-center justify-center rounded-md transition-colors hover:bg-[color:var(--surface-2)]"
        style={{ width: 24, height: 24, color: c, border: `1px solid ${alpha(c, 0.4)}` }}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" aria-hidden>
          <path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </a>
    </li>
  );
}

/** The featured card's mark: a bar along its foot that fills while the stage counts toward the next run, still while held. */
export function FeaturedBar({ held }: { held: boolean }) {
  return (
    <span aria-hidden data-featured-bar={held ? "held" : "running"} className="absolute left-0 right-0 bottom-0 h-[3px]" style={{ background: alpha("var(--hand)", 0.25) }}>
      <span className={held ? undefined : "uv-countdown"} style={{ display: "block", height: "100%", background: "var(--hand)", width: held ? "100%" : undefined, animationDuration: `${ROTATE_MS}ms` }} />
    </span>
  );
}

/**
 * A run as a chip, for a strip of many runs (ISC-782): a tiny picture of its agents (the lead's shape in the track's
 * colour, one dot per agent, lit while working), its name and its working count, in a box 40 px tall.
 */
export function RunChip({ run, now, featured, held, onPick }: { run: UnifiedRun; now: number; featured: boolean; held: boolean; onPick: (r: UnifiedRun) => void }) {
  const track = TRACKS[run.track];
  const c = track.color;
  const n = runNumbers(run, now);
  const ended = isEnded(run);
  const endText = ended ? `Ended ${endedAt(run.ended as string, now)}` : "";
  return (
    <li
      data-run={run.id}
      data-track={run.track}
      data-track-color={c}
      data-picture
      data-ended={ended ? "true" : undefined}
      data-chip
      data-featured={featured ? "true" : undefined}
      className="relative min-w-0 rounded-md overflow-hidden"
      style={{ height: CHIP_H, background: `linear-gradient(90deg, ${alpha(c, featured ? 0.22 : 0.1)}, var(--surface-1) 70%)`, border: `1px solid ${featured ? "var(--hand)" : alpha(c, 0.3)}`, borderLeft: `3px solid ${c}` }}
    >
      <button type="button" data-pick={run.id} title={run.title} aria-label={`${track.label}: ${run.title}. ${ended ? `${endText}.` : `${n.working} of ${n.agents} agents working.`} Feature it.`} onClick={() => onPick(run)} className="flex items-center gap-2 w-full h-full pl-1 pr-2 text-left">
        <span className="shrink-0 w-[64px]"><AgentTiles run={run} now={now} cols={4} rows={2} tile={{ w: 10, h: 9 }} gap={2} c={c} /></span>
        <span className="min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere] text-[12.5px] leading-tight font-semibold text-bone">{run.title}</span>
        <span className="shrink-0 font-mono text-[12px] tabular-nums" title={ended ? endText : undefined} style={{ color: n.working && !ended ? c : "var(--pewter)" }}>{ended ? endText : n.working}</span>
      </button>
      {featured && <FeaturedBar held={held} />}
    </li>
  );
}

/** The track key, drawn: each track's lead shape in its colour. */
export function TrackKey() {
  return (
    <ul aria-label="Tracks" className="flex flex-wrap gap-x-4 gap-y-1">
      {(Object.keys(TRACKS) as UnifiedTrack[]).map((t) => (
        <li key={t} className="flex items-center gap-2 text-[13px] font-semibold" style={{ color: TRACKS[t].color }}>
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
            <LeadShape track={t} x={8} y={8} r={6} fill={alpha(TRACKS[t].color, 0.35)} stroke={TRACKS[t].color} />
          </svg>
          {TRACKS[t].label}
        </li>
      ))}
    </ul>
  );
}
