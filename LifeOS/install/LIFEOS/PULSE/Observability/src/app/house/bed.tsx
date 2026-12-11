"use client";

import { useState } from "react";
import { BedDouble, Droplets, Flame, Power, Snowflake, Thermometer, WifiOff, type LucideIcon } from "lucide-react";
import { Panel, PanelHeader, EmptyState, Pill } from "@/components/ui/chrome";
import { ActBtn } from "./act-btn";
import { bedSideView, trackPos, type BedSideReading, type BedSideView } from "@/lib/bed-state";

export interface BedSide extends BedSideReading { side: string; solo: boolean; mine: boolean }
export interface Bed {
  ok: boolean; configured?: boolean; reason?: string; model?: string | null; online?: boolean | null; hasWater?: boolean | null;
  needsPriming?: boolean | null; priming?: boolean | null; lastHeard?: string | null; sides?: BedSide[]; error?: string;
}

function iconFor(v: BedSideView): LucideIcon {
  if (v.word === "Off") return Power;
  if (v.word === "Not answering") return WifiOff;
  if (v.word === "Priming") return Droplets;
  if (v.word === "Cooling" || (v.word === "Holding" && v.mode === "cool")) return Snowflake;
  if (v.word === "Warming" || (v.word === "Holding" && v.mode === "warm")) return Flame;
  return Thermometer;
}

/** The state as a lit badge: a ring that pulses only while the bed is still moving toward its target (ISC-1108). */
function StateBadge({ v }: { v: BedSideView }) {
  const Icon = iconFor(v);
  const off = v.word === "Off" || v.word === "Not answering";
  return (
    <span className="relative inline-flex items-center justify-center w-12 h-12 shrink-0" aria-hidden>
      {v.live && <span className="absolute inset-0 rounded-full animate-ping motion-reduce:animate-none" style={{ background: `color-mix(in srgb, ${v.color} 28%, transparent)`, animationDuration: "2.4s" }} />}
      <span className="relative inline-flex items-center justify-center w-12 h-12 rounded-full"
        style={{ background: `color-mix(in srgb, ${v.color} ${off ? 8 : 16}%, transparent)`, border: `1.5px solid color-mix(in srgb, ${v.color} ${off ? 40 : 85}%, transparent)`, boxShadow: off ? undefined : `0 0 14px -4px ${v.color}` }}>
        <Icon className="w-5 h-5" style={{ color: v.color }} />
      </span>
    </span>
  );
}

/** The Pod's 13–44 °C scale, cold to hot: the target as a ring you drag, the bed now as a dot, the stretch still to go lit. */
function Track({ s, v, draft, onDraft, onSet, busy }: {
  s: BedSide; v: BedSideView; draft: number | null; busy?: boolean;
  onDraft: (c: number | null) => void; onSet: (c: number) => void;
}) {
  const on = s.on && v.word !== "Not answering";
  const targetC = draft ?? s.targetC;
  const now = typeof s.currentC === "number" ? trackPos(s.currentC) : null;
  const target = on && typeof targetC === "number" ? trackPos(targetC) : null;
  const lo = now !== null && target !== null ? Math.min(now, target) : null;
  const hi = now !== null && target !== null ? Math.max(now, target) : null;
  const commit = (e: { currentTarget: HTMLInputElement }) => { const c = Number(e.currentTarget.value); onDraft(null); if (c !== s.targetC) onSet(c); };
  return (
    <div className="w-full">
      <div className="relative h-6 flex items-center">
        <div className="relative w-full h-2 rounded-full" style={{ background: "linear-gradient(90deg, color-mix(in srgb, var(--series-2) 55%, transparent), var(--line-2) 45%, color-mix(in srgb, var(--series-4) 55%, transparent))", opacity: on ? 1 : 0.45 }}>
          {v.live && draft === null && lo !== null && hi !== null && (
            <span className="absolute top-0 h-2 rounded-full" style={{ left: `${lo * 100}%`, width: `${(hi - lo) * 100}%`, background: v.color, boxShadow: `0 0 8px ${v.color}` }} />
          )}
          {now !== null && (
            <span className="absolute top-1/2 w-2.5 h-2.5 rounded-full -translate-x-1/2 -translate-y-1/2" style={{ left: `${now * 100}%`, background: "var(--bone)", boxShadow: "0 0 0 2px var(--surface-1)" }} />
          )}
          {target !== null && (
            <span className="absolute top-1/2 w-[18px] h-[18px] rounded-full -translate-x-1/2 -translate-y-1/2 pointer-events-none" style={{ left: `${target * 100}%`, border: `2.5px solid ${v.color}`, background: `color-mix(in srgb, ${v.color} 18%, var(--surface-1))`, boxShadow: `0 0 10px -2px ${v.color}` }} />
          )}
        </div>
        {on && (
          <input
            key={s.targetC ?? "none"}
            type="range" min={13} max={44} step={1}
            defaultValue={s.targetC ?? 27}
            disabled={busy}
            onInput={(e) => onDraft(Number(e.currentTarget.value))}
            onMouseUp={commit} onTouchEnd={commit} onKeyUp={commit}
            className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize disabled:cursor-wait"
            aria-label="Target temperature"
            title="Drag to set the target (13 °C cold … 44 °C hot)"
          />
        )}
      </div>
      <div className="flex justify-between mt-1 text-[11.5px] font-semibold text-pewter">
        <span className="whitespace-nowrap">13 °C cold</span><span className="whitespace-nowrap">27 °C neutral</span><span className="whitespace-nowrap">44 °C hot</span>
      </div>
    </div>
  );
}

function Reading({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-[11.5px] font-semibold uppercase tracking-wide text-pewter">{label}</div>
      <div className="font-mono text-[22px] leading-tight font-semibold" style={color ? { color } : undefined}>{value}</div>
    </div>
  );
}

/** One side of the bed: what it is doing, the two temperatures, the scale, and the controls (ISC-1108). */
function SideCard({ s, bed, pending, act, freshness, wide }: {
  s: BedSide; bed: Bed; pending: string | null; wide: boolean; freshness: (iso: string | null) => string;
  act: (device: string, target: string, action: string, value?: number) => void;
}) {
  const [draft, setDraft] = useState<number | null>(null);
  const sideArg = s.solo ? "mine" : s.side;
  const busy = !!pending?.startsWith(`bed:${sideArg}`);
  const v = bedSideView(s, bed, Date.now());
  return (
    <div data-bed-side={s.side} data-bed-state={v.word} className={`py-3 border-b border-[color:var(--line-1)] grid gap-5 min-w-0 ${wide ? "lg:grid-cols-2 lg:gap-x-12 items-start" : ""}`}>
      <div className="flex flex-col gap-4 min-w-0">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="text-[14px] font-semibold text-ash capitalize">{s.solo ? "Whole bed" : `${s.side} side`}</div>
          {v.phase && <Pill dim="neutral">{v.phase}</Pill>}
        </div>
        <div className="flex items-center gap-4 min-w-0">
          <StateBadge v={v} />
          <div className="min-w-0">
            <div className="text-[22px] leading-tight font-bold" style={{ color: v.word === "Off" ? "var(--bone)" : v.color }}>{v.headline}</div>
            <div className="text-[13.5px] text-ash mt-0.5">{v.detail}</div>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-4">
          <Reading label="Bed now" value={typeof s.currentC === "number" ? `${s.currentC} °C` : "—"} />
          <Reading label={draft !== null ? "New target" : "Target"} value={s.on && typeof (draft ?? s.targetC) === "number" ? `${draft ?? s.targetC} °C` : "—"} color={s.on ? v.color : undefined} />
        </div>
      </div>
      <div className={`flex flex-col gap-4 min-w-0 ${wide ? "lg:pt-9" : ""}`}>
        <Track s={s} v={v} draft={draft} onDraft={setDraft} onSet={(c) => act("bed", sideArg, "temp", c)} busy={busy} />
        <div className="flex gap-2 flex-wrap">
          {s.on ? (
            <ActBtn label="Turn off" onClick={() => act("bed", sideArg, "off")} busy={busy} />
          ) : (
            <ActBtn label="Turn on" primary onClick={() => act("bed", sideArg, "on")} busy={busy} />
          )}
          <ActBtn label="Cool 19°" onClick={() => act("bed", sideArg, "temp", 19)} busy={busy} />
          <ActBtn label="Warm 30°" onClick={() => act("bed", sideArg, "temp", 30)} busy={busy} />
        </div>
        <div className="flex items-center gap-3 text-[12.5px] font-semibold text-pewter flex-wrap">
          <span className="inline-flex items-center gap-1 whitespace-nowrap"><Droplets className="w-3.5 h-3.5" /> {bed.hasWater ? "Water ok" : "Low water"}</span>
          {bed.needsPriming && <span className="text-warn">Needs priming</span>}
          {bed.lastHeard && <span className="whitespace-nowrap">Heard {freshness(bed.lastHeard)}</span>}
        </div>
      </div>
    </div>
  );
}

export function BedPanel({ bed, pending, act, freshness }: {
  bed: Bed | undefined; pending: string | null; freshness: (iso: string | null) => string;
  act: (device: string, target: string, action: string, value?: number) => void;
}) {
  const sides = bed?.ok ? bed.sides ?? [] : [];
  const lead = sides.find((s) => s.on) ?? sides[0];
  const leadView = lead && bed ? bedSideView(lead, bed, Date.now()) : null;
  return (
    <Panel as="section">
      <PanelHeader title="Bed" icon={BedDouble} meta={bed?.ok ? `${bed.model ?? "Smart bed"}${leadView ? ` · ${leadView.word}` : ""}` : undefined} />
      {bed?.ok ? (
        <div className={`grid gap-x-8 gap-y-2 ${sides.length > 1 ? "sm:grid-cols-2" : ""}`}>
          {sides.map((s) => <SideCard key={s.side} s={s} bed={bed} pending={pending} act={act} freshness={freshness} wide={sides.length === 1} />)}
        </div>
      ) : (
        <EmptyState icon={BedDouble} title="Bed not connected" hint={bed?.error ?? bed?.reason ?? "No smart bed is set up."} />
      )}
    </Panel>
  );
}
