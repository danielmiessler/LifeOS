"use client";
// The house at a glance (Pulse ISA F44, ISC-1090): one card per system above the tabs, each drawn, not listed. Climate
// as each room's temperature on a scale, the bed's state against its cold-to-hot track, each vacuum's battery ring and
// what it is doing, and the lights as a share ring with one pip per room. A card opens its system's tab, as the status
// chips did (ISC-849), and says what each chip said. Each view takes its data as props, so
// tests/glow-house.test.tsx renders it without a server. Colours are theme variables only (HALO-13).
import type { ReactNode } from "react";
import { BedDouble, Bot, Lightbulb, Thermometer } from "lucide-react";
import { Ring, tint } from "@/app/atlas/atlasMarks";
import { SERIES } from "@/lib/halo-series";
import { thermostatTone, type ThReading } from "@/lib/thermostat-view";
import { bedSideView, trackPos, type BedDevice, type BedSideReading } from "@/lib/bed-state";
import { TONE_COLOR, vacuumView, type VacuumReading } from "@/lib/vacuum-state";
import type { HouseTab, StatusChip } from "@/lib/house-status";

export interface GlanceHouse {
  lights?: { ok: boolean; rooms?: Array<{ id: string; name: string; anyOn: boolean; lights: Array<{ on: boolean }> }> };
  vacuums?: { ok: boolean; robots?: Array<VacuumReading & { slug: string; name: string }> };
  bed?: (BedDevice & { ok: boolean; configured?: boolean; sides?: Array<BedSideReading & { side: string; solo: boolean }> }) | undefined;
  climate?: { ok: boolean; configured?: boolean; thermostats: ThReading[] } | undefined;
}

/** Where a room temperature sits on a 14–30 °C scale, 0 to 1, for the climate card's track. Pure. */
export function climatePos(c: number): number {
  return Math.max(0, Math.min(1, (c - 14) / 16));
}

/** The share of lights that are on, 0–100, or null when none are known. Pure. */
export function lightShare(rooms: ReadonlyArray<{ lights: ReadonlyArray<{ on: boolean }> }>): { on: number; total: number; pct: number | null; roomsLit: number; rooms: number } {
  const total = rooms.reduce((n, r) => n + r.lights.length, 0);
  const on = rooms.reduce((n, r) => n + r.lights.filter((l) => l.on).length, 0);
  const withLights = rooms.filter((r) => r.lights.length > 0);
  return { on, total, pct: total ? (on / total) * 100 : null, roomsLit: withLights.filter((r) => r.lights.some((l) => l.on)).length, rooms: withLights.length };
}

function Card({ tab, active, onPick, accent, icon, title, children }: {
  tab: HouseTab; active: HouseTab; onPick: (t: HouseTab) => void; accent: string; icon: ReactNode; title: string; children: ReactNode;
}) {
  const on = active === tab;
  return (
    <button type="button" data-glance-card={tab} aria-pressed={on} onClick={() => onPick(tab)}
      className="relative text-left min-w-0 rounded-lg px-4 py-3.5 flex flex-col gap-3 overflow-hidden cursor-pointer transition-shadow"
      style={{ background: "linear-gradient(160deg, " + tint(accent, on ? 16 : 9) + ", transparent 65%), color-mix(in srgb, var(--abyss) 55%, transparent)", boxShadow: "inset 0 0 0 1px " + tint(accent, on ? 55 : 22) }}>
      <span aria-hidden className="absolute left-0 right-0 top-0 h-[2px]" style={{ background: "linear-gradient(90deg, " + accent + ", " + tint(accent, 0) + ")" }} />
      <span className="flex items-center gap-2 min-w-0">
        <span className="inline-flex items-center justify-center w-7 h-7 rounded-md shrink-0" style={{ background: tint(accent, 18), color: accent }}>{icon}</span>
        <span className="text-[15px] font-bold text-halo">{title}</span>
        {on && <span className="ml-auto font-mono text-[12px] text-pewter">open below</span>}
      </span>
      {children}
    </button>
  );
}

/** A value on a track: a lit fill to the marker, the scale's ends named under it. */
function Track({ pos, color, lo, hi, label }: { pos: number; color: string; lo: string; hi: string; label: string }) {
  return (
    <span className="flex flex-col gap-1 min-w-0" role="img" aria-label={label}>
      <span className="relative block h-[6px] rounded-full" style={{ background: "var(--lead)" }}>
        <span className="absolute left-0 top-0 bottom-0 rounded-full" style={{ width: pos * 100 + "%", background: "linear-gradient(90deg, " + tint(color, 30) + ", " + color + ")" }} />
        <span className="absolute top-1/2 w-3 h-3 -translate-y-1/2 -translate-x-1/2 rounded-full" style={{ left: pos * 100 + "%", background: color, boxShadow: "0 0 0 3px " + tint(color, 25) }} />
      </span>
      <span className="flex justify-between font-mono text-[12px] text-pewter"><span>{lo}</span><span>{hi}</span></span>
    </span>
  );
}

const Quiet = ({ children }: { children: ReactNode }) => <span className="text-[13px] text-ash leading-snug">{children}</span>;

/** The house's systems as one band of cards; a card opens its tab. */
export function HouseGlance({ house, chips, now, fresh, active, onPick }: { house: GlanceHouse; chips: StatusChip[]; now: number; fresh: boolean; active: HouseTab; onPick: (t: HouseTab) => void }) {
  const of = (t: HouseTab) => chips.filter((c) => c.tab === t);
  const climate = house.climate;
  const bed = house.bed;
  const robots = house.vacuums?.ok ? house.vacuums.robots ?? [] : [];
  const share = lightShare(house.lights?.ok ? house.lights.rooms ?? [] : []);
  const showBed = bed?.configured !== false;
  const lead = bed?.ok ? (bed.sides ?? []).find((s) => s.on) ?? (bed.sides ?? [])[0] : undefined;
  const bv = bed?.ok && lead ? bedSideView(lead, bed, now) : null;
  const bedC = lead ? (lead.currentC ?? lead.targetC) : null;
  return (
    <div data-house-glance className={"grid gap-4 grid-cols-1 sm:grid-cols-2 " + (showBed ? "xl:grid-cols-4" : "xl:grid-cols-3") + " min-w-0"}>
      <Card tab="thermostats" active={active} onPick={onPick} accent={SERIES[1]!} icon={<Thermometer size={15} />} title="Climate">
        {climate?.ok && fresh && climate.thermostats.length > 0 ? (
          <span className="flex flex-col gap-3 min-w-0">
            {climate.thermostats.map((t) => {
              const tone = thermostatTone(t);
              return (
                <span key={t.id} className="flex flex-col gap-1.5 min-w-0">
                  <span className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[13px] font-semibold text-bone min-w-0 truncate" title={t.name}>{t.name}</span>
                    <span className="ml-auto font-sans font-light text-[24px] leading-none tabular-nums text-halo">{t.currentC ?? "–"}<span className="text-[13px] text-pewter"> °C</span></span>
                  </span>
                  {typeof t.currentC === "number" && <Track pos={climatePos(t.currentC)} color={tone.color === "var(--ash)" ? SERIES[1]! : tone.color} lo="14 °C" hi="30 °C" label={t.name + " at " + t.currentC + " °C"} />}
                  <span className="flex gap-3 font-mono text-[12px] text-pewter"><span style={{ color: tone.color }}>{tone.word}</span>{typeof t.humidity === "number" && <span>{t.humidity}% humidity</span>}</span>
                </span>
              );
            })}
          </span>
        ) : <Quiet>{of("thermostats")[0]?.label ?? (climate?.configured === false ? "No thermostat is set up." : "Thermostats not connected")}</Quiet>}
      </Card>
      {showBed && (
        <Card tab="bed" active={active} onPick={onPick} accent={bv && bv.word !== "Off" ? bv.color : SERIES[4]!} icon={<BedDouble size={15} />} title="Bed">
          {bv ? (
            <span className="flex flex-col gap-2 min-w-0">
              <span className="font-sans font-light text-[24px] leading-tight text-halo">{bv.headline}</span>
              <span className="text-[13px] text-ash leading-snug">{bv.detail}</span>
              <span className="grid grid-cols-2 gap-2 min-w-0">
                <span className="rounded-md px-2.5 py-1.5" style={{ background: tint(bv.color, 8), boxShadow: "inset 0 0 0 1px " + tint(bv.color, 20) }}><span className="block text-[12px] font-semibold text-pewter">Bed now</span><span className="font-mono text-[15px] text-halo">{typeof lead?.currentC === "number" ? lead.currentC + " °C" : "–"}</span></span>
                <span className="rounded-md px-2.5 py-1.5" style={{ background: tint(bv.color, 8), boxShadow: "inset 0 0 0 1px " + tint(bv.color, 20) }}><span className="block text-[12px] font-semibold text-pewter">Target</span><span className="font-mono text-[15px]" style={{ color: bv.color }}>{typeof lead?.targetC === "number" ? lead.targetC + " °C" : "–"}</span></span>
              </span>
              {typeof bedC === "number" && <Track pos={trackPos(bedC)} color={bv.word === "Off" ? "var(--ash)" : bv.color} lo="13 °C cold" hi="44 °C hot" label={"Bed at " + bedC + " °C on the 13 to 44 °C scale"} />}
            </span>
          ) : <Quiet>The bed is not answering; its state draws here when it does.</Quiet>}
        </Card>
      )}
      <Card tab="vacuums" active={active} onPick={onPick} accent={SERIES[5]!} icon={<Bot size={15} />} title="Vacuums">
        {robots.length > 0 ? (
          <span className="flex flex-col gap-2.5 min-w-0">
            {robots.map((r) => {
              const v = vacuumView(r, now);
              const c = v.tone === "quiet" ? "var(--pewter)" : TONE_COLOR[v.tone];
              return (
                <span key={r.slug} className="grid grid-cols-[52px_minmax(0,1fr)] items-center gap-3 min-w-0">
                  <Ring pct={v.battery} color={c} size={52} label={r.name + (v.battery == null ? ": battery unknown" : ": " + v.battery + "% battery")} />
                  <span className="min-w-0 flex flex-col">
                    <span className="text-[13.5px] font-semibold text-bone">{r.name} <span style={{ color: c }}>{v.word.toLowerCase()}</span></span>
                    <span className="text-[12.5px] text-ash leading-snug break-words">{v.detail}</span>
                    {v.bin && <span className="font-mono text-[12px]" style={{ color: v.bin === "ok" ? "var(--pewter)" : "var(--warn)" }}>{v.bin === "ok" ? "Bin ok" : v.bin === "full" ? "Bin full" : "Bin missing"}</span>}
                  </span>
                </span>
              );
            })}
          </span>
        ) : <Quiet>{house.vacuums?.ok ? "No vacuum reported." : "Vacuums not connected."}</Quiet>}
      </Card>
      <Card tab="lights" active={active} onPick={onPick} accent="var(--halo)" icon={<Lightbulb size={15} />} title="Lights">
        {house.lights?.ok && share.total > 0 ? (
          <span className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-3 min-w-0">
            <Ring pct={share.pct} color="var(--halo)" size={64} label={share.on + " of " + share.total + " lights on"} />
            <span className="flex flex-col gap-1.5 min-w-0">
              <span className="text-[13.5px] font-semibold text-bone"><span className="font-mono text-halo">{share.on}</span> of {share.total} lights on</span>
              <span className="flex flex-wrap gap-[3px]" role="img" aria-label={share.roomsLit + " of " + share.rooms + " rooms lit"}>
                {(house.lights.rooms ?? []).filter((r) => r.lights.length > 0).map((r) => <span key={r.id} title={r.name + (r.anyOn ? ": lit" : ": dark")} className="w-[10px] h-[10px] rounded-[2px]" style={{ background: r.anyOn ? "var(--halo)" : "var(--lead)", boxShadow: r.anyOn ? "0 0 5px " + tint("var(--halo)", 40) : undefined }} />)}
              </span>
              <span className="font-mono text-[12px] text-pewter">{share.roomsLit} of {share.rooms} rooms lit</span>
            </span>
            <span className="col-span-2 flex flex-col gap-1 min-w-0" data-glance-rooms>
              {[...(house.lights.rooms ?? [])].filter((r) => r.lights.length > 0).sort((a, b) => b.lights.length - a.lights.length).slice(0, 4).map((r) => {
                const lit = r.lights.filter((l) => l.on).length;
                return (
                  <span key={r.id} className="grid grid-cols-[minmax(0,1fr)_minmax(40px,1fr)_auto] items-center gap-2 min-w-0" title={r.name + ": " + lit + " of " + r.lights.length + " on"}>
                    <span className="text-[12.5px] text-bone truncate">{r.name}</span>
                    <span aria-hidden className="h-[5px] rounded-full overflow-hidden" style={{ background: "var(--lead)" }}><span className="block h-full rounded-full" style={{ width: (lit / r.lights.length) * 100 + "%", background: "var(--halo)" }} /></span>
                    <span className="font-mono text-[12px] text-ash tabular-nums">{lit}/{r.lights.length}</span>
                  </span>
                );
              })}
            </span>
          </span>
        ) : <Quiet>{house.lights?.ok ? "No lights reported." : "Lights not reachable."}</Quiet>}
      </Card>
    </div>
  );
}
