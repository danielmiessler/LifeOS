// Timezone.ts — the principal's IANA timezone, from config, never a literal.
//
// Order: LIFEOS_TIMEZONE (tests, one-off runs) → the zone of a fresh iPhone fix (LIFEOS/LOCATION, so
// quiet hours and stamps follow the principal on a trip) → `[principal] timezone` in LIFEOS_CONFIG.toml
// → the machine's own zone → UTC. Eleven shipped sites once carried the maintainer's zone as
// a literal, so every Pulse-hosted DA turn told anyone outside it the wrong hour (Fable
// in-family audit, 7.52.0 cut). Import this; never write a zone into code.
import { lastTimezone } from "../../LOCATION/Here";
import { loadLifeosConfig } from "../LifeosConfig";

let cached: string | undefined;

/** Forget the configured zone so the next call re-reads it (tests). The location zone is never cached: it is read on every call. */
export function resetPrincipalTimezoneCache(): void { cached = undefined; }

const zoneValidity = new Map<string, boolean>();

/** Cache whether Intl accepts each zone so table reads reuse the validation across rows. */
export function isValidTimezone(tz: string): boolean {
  const known = zoneValidity.get(tz);
  if (known !== undefined) return known;
  let ok: boolean;
  try { new Intl.DateTimeFormat(undefined, { timeZone: tz }); ok = true; } catch { ok = false; }
  if (zoneValidity.size >= 256) zoneValidity.clear();
  zoneValidity.set(tz, ok);
  return ok;
}

/** Short display name for the configured zone ("PDT", "CEST"), for stamped timestamps. */
export function principalTimezoneShort(): string {
  const tz = principalTimezone();
  return new Date().toLocaleString("en-US", { timeZone: tz, timeZoneName: "short" }).split(" ").pop() || tz;
}

export function principalTimezone(): string {
  const env = process.env.LIFEOS_TIMEZONE;
  if (env && isValidTimezone(env)) return env;
  // The last known fix's zone wins, fresh or stale (Location ISA ISC-20): a stale fix is still the best guess.
  try { const here = lastTimezone(); if (here && isValidTimezone(here)) return here; } catch { /* no location: fall through */ }
  if (cached) return cached;
  try {
    // A scaffold that still carries the install token, or a hand-typed zone Intl rejects,
    // falls through to the machine's zone instead of throwing in every DA turn (round-6 audit).
    const tz = loadLifeosConfig().principal.timezone;
    if (tz && isValidTimezone(tz)) return (cached = tz);
  } catch { /* no config yet: fall through to the machine's zone */ }
  return (cached = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Calendar day ("YYYY-MM-DD") of an instant in a zone, default the principal's zone; null when the
 * input does not parse. Usage and performance day buckets are cut with this, so "today" follows the
 * principal and the two Pulse tabs agree (public PR #2294, @jacobo-ortiz; the helper reuses this
 * resolver rather than adding a second one). A bare "YYYY-MM-DD" key has no instant and passes
 * through unchanged. Hot loops resolve the zone once and pass it in: the default re-reads the
 * location fix on every call.
 */
export function dayKey(timestamp: string | number | Date | null | undefined, tz: string = principalTimezone()): string | null {
  if (timestamp === null || timestamp === undefined || timestamp === "") return null;
  if (typeof timestamp === "string" && /^\d{4}-\d{2}-\d{2}$/.test(timestamp)) return timestamp;
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(d.getTime())) return null;
  const zone = isValidTimezone(tz) ? tz : "UTC";
  let f = dayFormatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    dayFormatters.set(zone, f);
  }
  const parts = f.formatToParts(d);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
