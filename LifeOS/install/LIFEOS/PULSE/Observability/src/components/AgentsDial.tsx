"use client";

// The Agents dial (Pulse ISA ISC-934): the pinned Agents link at laptop widths, one big radial mark in the header's right
// column with its counts spelled out beside it. Rings from the centre out: the count of live sessions; a segment per
// session (solid while it works, outlined while it waits for you) with a bar per agent under it; the last hour, now at
// the hand, each session notched where it last acted; and the Fleet, a segment per machine (thick while in use, thin
// while idle, red when down) with a diamond per skiff it has out. Beside it: sessions working, agents, machines busy,
// skiffs out, and the waiting sessions by name, longest wait first. Narrower screens keep the small crown (AgentsCrown).
// Rolling over it opens a card with every session and every machine in full: names, waits, agents, ISA progress, and what
// each machine is running; the segment under the pointer lights its row. Reduced motion: nothing moves.
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useApi } from "@/lib/api";
import { sampleOf, own } from "@/lib/samples";
import SampleMark from "@/components/SampleMark";
import { useEnabledModules } from "@/lib/use-enabled-modules";
import { planets, quietText, type DevRunFull, type TeamRunFull } from "@/lib/agentsCrown";
import { arcPath, boxes, dialOrder, fit, notchDeg, polar, shortQuiet, waitingList, MAX_BARS, MAX_DIAMONDS, MAX_ROWS, type FleetLite } from "@/lib/agentsDial";
import { useReducedMotion } from "@/components/AgentsCrown";

/** Drawn at half size: 424 by 160 px, the height of the header at 1440. */
const W = 848, H = 320, CX = 684, CY = 160;
const R_CORE = 58, R_SESS = 74, R_HALO = 104, R_FLEET = 131, R_HAND = 150;
const COL1 = 14, COL2 = 256, TIME_X = COL2 + 46, NAME_X = COL2 + 60, NAME_MAX = 15;
/** Series slots hold the same hue in every theme (themes.ts): 2 blue, 4 amber, 6 teal, 8 orange. */
const C = { work: "var(--hand)", wait: "var(--series-4)", agent: "var(--series-2)", fleet: "var(--series-6)", skiff: "var(--series-8)" };

const plural = (n: number, one: string, many = one + "s") => (n === 1 ? one : many);

export function AgentsDial({ active: pageActive }: { active: boolean }) {
  const isEnabled = useEnabledModules();
  const dev = useApi<{ runs: DevRunFull[] }>("/api/dev", { refetchInterval: 10_000 });
  const teams = useApi<{ runs: TeamRunFull[] }>("/api/teams", { refetchInterval: 20_000 });
  const fleet = useApi<FleetLite>(isEnabled({ module: "fleet" }) ? "/api/fleet" : null, { refetchInterval: 20_000, retry: false });
  // A roster never filled answers the shipped sample (Pulse ISA F67); the dial counts only the reader's own machines (ISC-1326).
  const ownFleet = own(fleet.data);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);
  // A track that never ran answers its shipped sample (Pulse ISA F67); the dial counts only the reader's own sessions and
  // runs (ISC-1326), so a fresh install's header reads "nothing running" rather than counting invented work.
  const all = useMemo(() => planets(own(dev.data)?.runs, own(teams.data)?.runs, now), [dev.data, teams.data, now]);
  // Observer mode fills the sessions' names from the shipped sample (Pulse ISA F73): the names it draws carry the mark.
  // Only an answer the dial draws (own) can carry such a tag; a first install's whole sample is never drawn here.
  const fillTag = (own(dev.data) && sampleOf(dev.data)) || (own(teams.data) && sampleOf(teams.data)) || null;
  const filled = !!fillTag;
  const reduced = useReducedMotion();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const blind = dev.isError && !dev.data;
  const [hot, setHot] = useState<string | null>(null);
  const over = (k: string) => ({ onMouseEnter: () => setHot(k), onMouseLeave: () => setHot(null) });

  const order = dialOrder(all), waiting = waitingList(all);
  const working = order.length - waiting.length;
  const agents = all.reduce((k, p) => k + p.moons.length, 0);
  const fleetBoxes = useMemo(() => boxes(ownFleet ?? undefined, all.length), [ownFleet, all.length]);
  const busy = fleetBoxes.filter((b) => b.busy).length, skiffs = fleetBoxes.reduce((k, b) => k + b.skiffs, 0);
  const hasFleet = fleetBoxes.length > 0;

  const slot = 360 / Math.max(order.length, 1), gap = Math.min(5, slot * 0.2);
  const fslot = 360 / Math.max(fleetBoxes.length, 1), fgap = Math.min(4, fslot * 0.2);
  const label = blind ? "Agents: activity unavailable"
    : `Agents: ${working} ${plural(working, "session")} working, ${waiting.length} waiting on you, ${agents} ${plural(agents, "agent")}`
      + (hasFleet ? `, ${busy} of ${fleetBoxes.length} machines busy, ${skiffs} ${plural(skiffs, "skiff")} out` : "");

  const count = (x: number, y: number, col: string, n: ReactNode, word: string, key: string) => (
    <text key={key} x={x} y={y} className="font-sans" fontSize={26} fontWeight={600} fill="var(--bone)" data-count={key}>
      <tspan className="font-mono" fill={col} fontSize={40} fontWeight={400} style={{ fontVariantNumeric: "tabular-nums" }}>{n}</tspan>{" " + word}
    </text>
  );

  const row = (k: string) => ({ "data-hot": hot === k || undefined, style: hot === k ? { background: "color-mix(in srgb, var(--halo) 12%, transparent)" } : undefined });
  return (
    <>
    <svg viewBox={`0 0 ${W} ${H}`} width={W / 2} height={H / 2} className="block overflow-visible" role="img" aria-label={label}
      data-dial data-working={working} data-waiting={waiting.length} data-agents={agents} data-boxes={fleetBoxes.length} data-boxes-busy={busy} data-skiffs={skiffs}>
      <defs>
        <radialGradient id={uid + "t"} cx={0} cy={-6} r={R_CORE} gradientUnits="userSpaceOnUse">
          <stop offset="0" style={{ stopColor: "var(--abyss)", stopOpacity: 0.9 }} />
          <stop offset=".7" style={{ stopColor: "var(--midnight)", stopOpacity: 0.75 }} />
          <stop offset="1" style={{ stopColor: "var(--navy)", stopOpacity: 0.6 }} />
        </radialGradient>
        <radialGradient id={uid + "f"} cx={0} cy={0} r={R_CORE} gradientUnits="userSpaceOnUse">
          <stop offset=".7" style={{ stopColor: "var(--halo)", stopOpacity: 0 }} />
          <stop offset="1" style={{ stopColor: "var(--halo)", stopOpacity: 0.16 }} />
        </radialGradient>
      </defs>

      {/* the counts, spelled out */}
      {count(COL1, 70, C.work, blind ? "–" : working, "working", "working")}
      {count(COL1, 136, C.agent, blind ? "–" : agents, plural(agents, "agent"), "agents")}
      {hasFleet && count(COL1, 202, C.fleet, <>{busy}<tspan fontSize={24} fill="var(--pewter)">/{fleetBoxes.length}</tspan></>, plural(busy, "box busy", "boxes busy"), "boxes")}
      {hasFleet && count(COL1, 268, C.skiff, skiffs, plural(skiffs, "skiff out", "skiffs out"), "skiffs")}
      {count(COL2, 70, C.wait, blind ? "–" : waiting.length, "waiting on you", "waiting")}
      <g className="font-mono" fontSize={23} data-waiting-list>
        {waiting.slice(0, MAX_ROWS).map((p, i) => (
          <g key={p.key} data-waiting-row {...over("s:" + p.key)}>
            <text x={TIME_X} y={108 + i * 30} textAnchor="end" fill={C.wait} style={{ fontVariantNumeric: "tabular-nums" }}>{shortQuiet(p.quietMs)}</text>
            <text x={NAME_X} y={108 + i * 30} fill="var(--ash)">{fit(p.long, NAME_MAX)}</text>
          </g>
        ))}
        {waiting.length > MAX_ROWS && <text x={NAME_X} y={108 + MAX_ROWS * 30} fill="var(--pewter)">+{waiting.length - MAX_ROWS} more</text>}
        {!blind && waiting.length === 0 && <text x={COL2 + 4} y={108} fill="var(--pewter)">nothing needs you</text>}
        {blind && <text x={COL2 + 4} y={108} fill="var(--pewter)">activity unavailable</text>}
        {filled && order.length > 0 && <text x={COL2 + 4} y={292} fontSize={19} letterSpacing={2} fill="var(--hand)" data-observer-standin="">EXAMPLE DATA</text>}
      </g>

      <g transform={`translate(${CX} ${CY})`}>
        {/* ring 1: a segment per live session; ring 2: a bar per agent under it */}
        <circle r={R_SESS} fill="none" stroke="var(--lead)" strokeOpacity={0.55} strokeWidth={12} strokeDasharray={blind ? "3 5" : undefined} />
        {order.map((p, i) => {
          const a0 = i * slot + gap / 2, a1 = (i + 1) * slot - gap / 2, k = Math.min(p.moons.length, MAX_BARS);
          return (
            <g key={p.key} data-seg={p.active ? "working" : "waiting"} {...over("s:" + p.key)}>
              {p.active
                ? <path d={arcPath(R_SESS, a0, a1)} fill="none" stroke={C.work} strokeWidth={12}>
                    {!reduced && <animate attributeName="opacity" values="1;0.6;1" dur="3.2s" begin={`${(i * 0.37).toFixed(2)}s`} repeatCount="indefinite" />}
                  </path>
                : <>
                    <path d={arcPath(R_SESS, a0, a1)} fill="none" stroke={C.wait} strokeWidth={12} strokeOpacity={0.28} />
                    <path d={arcPath(R_SESS + 5, a0, a1)} fill="none" stroke={C.wait} strokeWidth={2} />
                    <path d={arcPath(R_SESS - 5, a0, a1)} fill="none" stroke={C.wait} strokeWidth={2} />
                  </>}
              {Array.from({ length: k }, (_, j) => {
                const phi = a0 + (a1 - a0) * ((j + 1) / (k + 1));
                const [x0, y0] = polar(R_SESS + 10, phi), [x1, y1] = polar(R_SESS + 22, phi);
                return <line key={j} x1={x0} y1={y0} x2={x1} y2={y1} stroke={C.agent} strokeWidth={4} strokeLinecap="round" data-agent-bar />;
              })}
            </g>
          );
        })}

        {/* ring 3: the last hour, now at the hand, each session notched where it last acted */}
        <circle r={R_HALO} fill="none" stroke="var(--halo)" strokeOpacity={0.9} strokeWidth={2} />
        {Array.from({ length: 60 }, (_, m) => {
          const major = m % 15 === 0, mid = m % 5 === 0;
          const [x0, y0] = polar(R_HALO + 2, m * 6), [x1, y1] = polar(R_HALO + (major ? 10 : mid ? 7 : 4), m * 6);
          return <line key={m} x1={x0} y1={y0} x2={x1} y2={y1} stroke="var(--halo)" strokeOpacity={major ? 0.85 : mid ? 0.45 : 0.22} strokeWidth={major ? 2 : 1.2} />;
        })}
        {order.map((p) => {
          const phi = notchDeg(p.quietMs);
          const [x0, y0] = polar(R_HALO - 6, phi), [x1, y1] = polar(R_HALO + 13, phi);
          return <line key={p.key} x1={x0} y1={y0} x2={x1} y2={y1} stroke={p.active ? C.work : C.wait} strokeWidth={2.4} data-notch />;
        })}

        {/* ring 4: the Fleet, a segment per machine and a diamond per skiff it has out */}
        {fleetBoxes.map((b, i) => {
          const a0 = i * fslot + fgap / 2, a1 = (i + 1) * fslot - fgap / 2, k = Math.min(b.skiffs, MAX_DIAMONDS);
          return (
            <g key={b.name} data-box={!b.up ? "down" : b.busy ? "busy" : "idle"} data-why={`${b.name}: ${b.why}`} {...over("b:" + b.name)}>
              <path d={arcPath(R_FLEET, a0, a1)} fill="none" stroke={!b.up ? "var(--flare)" : b.busy ? C.fleet : "var(--slate)"} strokeOpacity={b.busy || !b.up ? 1 : 0.55} strokeWidth={b.busy ? 8 : 4} />
              {Array.from({ length: k }, (_, j) => {
                const phi = a0 + (a1 - a0) * ((j + 1) / (k + 1));
                const [sx, sy] = polar(R_FLEET + 13, phi);
                return <rect key={j} x={sx - 3.6} y={sy - 3.6} width={7.2} height={7.2} fill={C.skiff} transform={`rotate(${(phi + 45).toFixed(1)} ${sx.toFixed(2)} ${sy.toFixed(2)})`} data-skiff />;
              })}
            </g>
          );
        })}

        {/* the core: how many sessions are live */}
        <circle r={R_CORE} fill={`url(#${uid}t)`} />
        <circle r={R_CORE} fill={`url(#${uid}f)`} />
        <circle r={R_CORE} fill="none" stroke={pageActive ? "var(--hand)" : "var(--halo)"} strokeOpacity={pageActive ? 0.8 : 0.34} strokeWidth={1.2} />
        <text y={12} textAnchor="middle" className="font-sans" fontSize={62} fontWeight={300} fill={order.length ? "var(--halo)" : "var(--pewter)"} style={{ fontVariantNumeric: "tabular-nums" }}>{blind ? "–" : order.length}</text>
        <text y={36} textAnchor="middle" className="font-sans" fontSize={19} fontWeight={600} fill="var(--ash)">live</text>

        {/* the hand: now */}
        <line x1={0} y1={-R_HALO + 8} x2={0} y2={-R_HAND} stroke="var(--hand)" strokeWidth={2.6} />
        <path d={`M -5 ${-R_HAND + 4} L 0 ${-R_HAND - 6} L 5 ${-R_HAND + 4} Z`} fill="var(--hand)" />
      </g>
    </svg>

    {/* the roll-over card: everything the dial counts, in full */}
    <span role="tooltip" data-dial-card className="pointer-events-none absolute right-0 top-full z-[60] mt-1 hidden w-[720px] rounded-lg border border-line-2 bg-midnight p-4 text-left text-[13px] leading-5 shadow-[0_24px_60px_-12px_rgba(0,0,0,0.7)] group-hover/dial:block group-focus-visible/dial:block">
      <span className="flex gap-5">
        <span className="block min-w-0 flex-1">
          <span className="mb-1.5 block font-semibold text-halo">Sessions <span className="font-normal text-pewter">· {order.length} live · {working} working · {waiting.length} waiting on you</span>{fillTag && <SampleMark sample={fillTag} compact className="ml-2" />}</span>
          {order.map((p) => (
            <span key={p.key} className="-mx-1.5 flex items-baseline gap-2 rounded px-1.5" data-card-session {...row("s:" + p.key)}>
              <span className="h-2 w-2 shrink-0 translate-y-[-1px] rounded-[2px]" style={p.active ? { background: C.work } : { border: `1.5px solid ${C.wait}` }} />
              <span className="min-w-0 flex-1 truncate text-bone">{p.full}</span>
              <span className="shrink-0 font-mono text-[12px]" style={{ color: p.active ? C.work : C.wait }}>
                {p.active ? "working" : `waiting ${quietText(p.quietMs) || "a while"}`}
              </span>
              {p.moons.length > 0 && <span className="shrink-0 font-mono text-[12px]" style={{ color: C.agent }}>{p.moons.length} {plural(p.moons.length, "agent")}</span>}
              {p.progress != null && <span className="shrink-0 font-mono text-[12px] text-pewter">{Math.round(p.progress * 100)}% of ISA</span>}
            </span>
          ))}
          {order.length === 0 && <span className="block text-pewter">{blind ? "Activity unavailable" : "Nothing running"}</span>}
        </span>
        {hasFleet && <span className="block w-[290px] shrink-0 border-l border-line-2 pl-5">
          <span className="mb-1.5 block font-semibold text-halo">Fleet <span className="font-normal text-pewter">· {busy} of {fleetBoxes.length} busy · {skiffs} {plural(skiffs, "skiff")} out</span></span>
          {fleetBoxes.map((b) => (
            <span key={b.name} className="-mx-1.5 flex items-baseline gap-2 rounded px-1.5" data-card-box {...row("b:" + b.name)}>
              <span className="h-2 w-2 shrink-0 translate-y-[-1px] rounded-[2px]" style={{ background: !b.up ? "var(--flare)" : b.busy ? C.fleet : "var(--slate)" }} />
              <span className="shrink-0 text-bone">{b.name}{b.self ? " (here)" : ""}</span>
              <span className="min-w-0 flex-1 text-right font-mono text-[12px]" style={{ color: !b.up ? "var(--flare)" : b.busy ? C.fleet : "var(--pewter)" }}>{b.why}</span>
            </span>
          ))}
        </span>}
      </span>
      <span className="mt-3 block border-t border-line-2 pt-2 text-[12px] text-pewter">Rings, centre out: sessions · agents under each · when each last acted in the last hour (now at the hand) · Fleet machines and their skiffs. Click for the Agents page.</span>
    </span>
    </>
  );
}
