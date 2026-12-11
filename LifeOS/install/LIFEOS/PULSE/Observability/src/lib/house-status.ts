/**
 * The House status strip (Pulse ISA ISC-849): one chip per system, so a state worth seeing shows above the tabs
 * whichever tab is open. Pure: the house cache and the clock in, chips out.
 */
import { TONE_COLOR, vacuumView, type VacTone, type VacuumReading } from "./vacuum-state";
import { bedSideView, type BedSideReading } from "./bed-state";

export type HouseTab = "cameras" | "thermostats" | "bed" | "vacuums" | "lights" | "efficiency";
/** Tab order: cameras first and default, thermostats second, then bed, vacuums, lights, efficiency (F56). */
export const HOUSE_TABS: HouseTab[] = ["cameras", "thermostats", "bed", "vacuums", "lights", "efficiency"];

export function houseTabFromHash(hash: string): HouseTab {
  const h = hash.replace(/^#/, "");
  if (h === "climate") return "thermostats"; // the first build's combined tab
  return HOUSE_TABS.includes(h as HouseTab) ? (h as HouseTab) : "cameras";
}

export interface StatusChip { key: string; tab: HouseTab; label: string; color: string; live: boolean }

interface HouseLike {
  lights?: { ok: boolean; rooms?: { lights: { on: boolean }[] }[] };
  vacuums?: { ok: boolean; robots?: (VacuumReading & { slug: string; name: string })[] };
  bed?: { ok: boolean; configured?: boolean; online?: boolean | null; priming?: boolean | null; sides?: (BedSideReading & { solo: boolean; side: string })[] };
  climate?: { ok: boolean; configured?: boolean; thermostats: { id: string; name: string; currentC: number | null; mode?: string | null }[] };
}

const QUIET = "var(--pewter)";
const tone = (t: VacTone) => (t === "quiet" ? QUIET : TONE_COLOR[t]);

export function statusChips(house: HouseLike, now: number, climateFresh = true): StatusChip[] {
  const chips: StatusChip[] = [];
  for (const r of house.vacuums?.ok ? house.vacuums.robots ?? [] : []) {
    const v = vacuumView(r, now);
    const when = v.moving && /^For /.test(v.detail) ? ` · ${v.detail.slice(4)}` : "";
    chips.push({ key: `vac:${r.slug}`, tab: "vacuums", label: `${r.name} ${v.word.toLowerCase()}${when}`, color: tone(v.tone), live: v.moving });
  }
  if (house.lights?.ok) {
    const on = (house.lights.rooms ?? []).reduce((n, room) => n + room.lights.filter((l) => l.on).length, 0);
    chips.push({ key: "lights", tab: "lights", label: on ? `${on} lights on` : "Lights off", color: on ? "var(--halo)" : QUIET, live: false });
  }
  const out: StatusChip[] = [];
  // Thermostats lead the strip, as their tab leads the others; a system that is set up but unread says so.
  if (house.climate?.ok && climateFresh) {
    for (const th of house.climate.thermostats) {
      if (typeof th.currentC === "number") out.push({ key: `th:${th.id}`, tab: "thermostats", label: `${th.name} ${th.currentC} °C${th.mode && th.mode !== "off" ? ` · ${th.mode}` : ""}`, color: th.mode === "cool" ? "var(--series-2)" : th.mode === "heat" ? "var(--series-4)" : QUIET, live: false });
    }
  } else if (house.climate && house.climate.configured !== false) out.push({ key: "th:none", tab: "thermostats", label: "Thermostats not connected", color: QUIET, live: false });
  if (house.bed?.ok) {
    // The chip says what the bed is doing, in the same word as its tab (ISC-1108): the first side that is on, else Off.
    const sides = house.bed.sides ?? [];
    const lead = sides.find((s) => s.on) ?? sides[0];
    const v = lead ? bedSideView(lead, house.bed, now) : null;
    const label = !v || v.word === "Off" ? `Bed off${v?.nextStart ? ` · starts ${v.nextStart}` : ""}` : `Bed ${v.headline.charAt(0).toLowerCase()}${v.headline.slice(1)}`;
    out.push({ key: "bed", tab: "bed", label, color: !v || v.word === "Off" ? QUIET : v.color, live: !!v?.live });
  } else if (house.bed && house.bed.configured !== false) out.push({ key: "bed", tab: "bed", label: "Bed not connected", color: QUIET, live: false });
  return [...out, ...chips];
}
