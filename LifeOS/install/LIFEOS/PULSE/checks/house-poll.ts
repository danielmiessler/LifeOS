#!/usr/bin/env bun
import { PRIVATE_SKILL_NAMES } from "../../TOOLS/CodeDataBoundary.ts";
/**
 * House Poller — Script-type job
 *
 * Aggregates the reachable house devices into one cache the Pulse /house
 * page reads instantly. Shells out to the device CLIs inside the home skill
 * that own each system (lights, vacuums, the bed), so device logic lives in
 * one place and this stays a thin combiner. A machine without the home skill,
 * or without one of its CLIs, has not set that system up: the cache then says
 * "configured: false" with a reason for it, and a machine with no home skill
 * at all writes no cache, so the page invites the setup instead of showing a
 * fault. New device classes (climate, garage, cameras) slot in as new blocks
 * here + a tile on the page.
 *
 * The cron entry lives in LIFEOS/USER/CONFIG/PULSE.user.toml (install-specific:
 * it only makes sense where the principal owns these devices).
 *
 * Output: NO_ACTION on success, or a one-line error.
 */

import { join } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { readHouseDevices } from "../lib/house-devices";
import { withVacuumHistory } from "../lib/vacuum-history";
import { invariant } from "../../TOOLS/Invariant";
import { claudeDirFor } from "../../TOOLS/Paths";

const HOME = process.env.HOME ?? homedir();
const SKILL = join(claudeDirFor(process.env, HOME), `skills/${PRIVATE_SKILL_NAMES.home}`);
const CACHE_DIR = join(claudeDirFor(process.env, HOME), "LIFEOS/MEMORY/_HOUSE");
const LATEST = join(CACHE_DIR, "latest.json");

/** A device CLI the home skill does not carry: that system was never set up here. */
export const NOT_INSTALLED = Symbol("not installed");
type Reading = any | null | typeof NOT_INSTALLED;
const answered = (r: Reading): r is NonNullable<Reading> => r !== null && r !== NOT_INSTALLED;

/** Run a device CLI and parse its JSON stdout; null on any failure, NOT_INSTALLED when the CLI is not there. */
async function readJson(tool: string, args: string[]): Promise<Reading> {
  if (!existsSync(join(SKILL, tool))) return NOT_INSTALLED;
  try {
    const proc = Bun.spawn(["bun", join(SKILL, tool), ...args], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, LIFEOS_HOUSE_NOKICK: "1" }, // read paths never re-kick the poller
    });
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    if (proc.exitCode !== 0) return null;
    return JSON.parse(out.trim());
  } catch {
    return null;
  }
}

/** How long a thermostat reading stands in for a read that did not answer (ISC-1150), the same hold the robots get (ISC-844). */
export const CLIMATE_HOLD_MS = 5 * 60_000;

/**
 * The climate block for one poll (ISC-1150). A good read carries its read time; a read that did not answer keeps the
 * last good readings for five minutes, marked held with their read time and the error, so one slow Matter read does
 * not blank the Thermostats tab. Past five minutes, or with no good reading before it, the failure shows as it is.
 */
export function holdClimate(current: any, previous: any, previousAt: string | undefined, fetchedAt: string) {
  if (current.ok) return { ...current, readAt: fetchedAt };
  if (current.configured === false || !previous?.ok || !Array.isArray(previous.thermostats) || previous.thermostats.length === 0) return current;
  const readAt = typeof previous.readAt === "string" ? previous.readAt : previousAt;
  const age = readAt ? Date.parse(fetchedAt) - Date.parse(readAt) : NaN;
  if (!Number.isFinite(age) || age < 0 || age > CLIMATE_HOLD_MS) return current;
  return { ok: true, held: true, readAt, error: current.error ?? current.reason, thermostats: previous.thermostats };
}

/** The cache body for one poll: each system answered, never set up (configured false) or failed (error). */
export function housePayload(input: { lights: Reading; vacuums: Reading; bed: Reading; additions: Awaited<ReturnType<typeof readHouseDevices>>; previousRobots: any[]; previousAt?: string; previousClimate?: any; fetchedAt: string }) {
  const { lights, vacuums, bed, additions, previousRobots, previousAt, previousClimate, fetchedAt } = input;
  return {
    fetchedAt,
    ...additions,
    climate: holdClimate(additions.climate, previousClimate, previousAt, fetchedAt),
    lights: answered(lights)
      ? { ok: true, roomCount: lights.roomCount, lightCount: lights.lightCount, anyOn: lights.anyOn, rooms: lights.rooms }
      : lights === NOT_INSTALLED
        ? { ok: false, configured: false, reason: "No lights are set up on this machine." }
        : { ok: false, error: "The lights did not answer" },
    vacuums: answered(vacuums)
      ? { ok: true, count: vacuums.count, robots: withVacuumHistory(previousRobots, vacuums.robots ?? [], fetchedAt, previousAt) }
      : vacuums === NOT_INSTALLED
        ? { ok: false, configured: false, reason: "No vacuums are set up on this machine." }
        : { ok: false, error: "The vacuums did not answer" },
    bed: answered(bed)
      ? {
          ok: true,
          model: bed.device?.modelString ?? null,
          online: bed.device?.online ?? null,
          hasWater: bed.device?.hasWater ?? null,
          needsPriming: bed.device?.needsPriming ?? null,
          priming: bed.device?.priming ?? null,
          lastHeard: bed.device?.lastHeard ?? null,
          sides: (bed.sides ?? []).map((s: any) => ({
            side: s.side, solo: s.solo === true, mine: s.mine === true, state: s.state ?? null,
            on: typeof s.state === "string" && s.state !== "off",
            targetC: s.target_c ?? null, currentC: s.current_c ?? null,
            // The Pod's own levels (-100..100) say which way it works and whether it is still getting there (ISC-1108).
            targetLevel: typeof s.target_level === "number" ? s.target_level : null,
            currentLevel: typeof s.current_level === "number" ? s.current_level : null,
            nextStartAt: s.raw?.nextSchedule?.enabled === false ? null : (s.raw?.nextSchedule?.nextTimestamp ?? null),
          })),
        }
      : bed === NOT_INSTALLED
        ? { ok: false, configured: false, reason: "No smart bed is set up on this machine." }
        : { ok: false, error: "The bed did not answer (cloud service or credentials)" },
  };
}

async function main(): Promise<void> {
  // No home skill at all: nothing was ever set up, so no cache is written and the page shows its invitation.
  if (!existsSync(SKILL)) return void console.log("NO_ACTION");
  let previousCameras = [];
  let previousRobots = [];
  let previousAt: string | undefined;
  let previousClimate: any;
  try {
    const previous = JSON.parse(readFileSync(LATEST, "utf8"));
    previousCameras = previous.cameras?.devices ?? [];
    previousRobots = previous.vacuums?.robots ?? [];
    previousAt = typeof previous.fetchedAt === "string" ? previous.fetchedAt : undefined;
    previousClimate = previous.climate;
  } catch { /* first poll */ }
  const [lights, vacuums, bed, additions] = await Promise.all([
    readJson("hue.ts", ["state", "--json"]),
    readJson("roomba.ts", ["state", "--json"]),
    readJson("eightsleep.ts", ["status", "--json"]),
    readHouseDevices(previousCameras),
  ]);

  const fetchedAt = new Date().toISOString();
  const payload = housePayload({ lights, vacuums, bed, additions, previousRobots, previousAt, previousClimate, fetchedAt });

  mkdirSync(CACHE_DIR, { recursive: true });
  invariant(Array.isArray(payload.cameras.devices) && typeof payload.climate.ok === "boolean", "house device state must be shaped before caching");
  invariant(!payload.vacuums.ok || (payload.vacuums.robots ?? []).every((r: any) => typeof r.slug === "string" && (r.reachable ? typeof r.phaseSince === "string" : r.battery === undefined || r.battery === null)), "a reachable robot carries phaseSince and an unreachable one carries no current battery");
  const temporary = `${LATEST}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload, null, 2), { mode: 0o600 });
  renameSync(temporary, LATEST);

  // A poll that reached nothing is a failure worth surfacing in the job log.
  // Systems that were never set up are not an outage: only a system that is set up and did not answer counts.
  const neverSetUp = (s: { configured?: boolean }) => s.configured === false;
  const anySetUp = [lights, vacuums, bed].some((r) => r !== NOT_INSTALLED) || !neverSetUp(additions.climate) || !neverSetUp(additions.cameras);
  const anyAnswered = [lights, vacuums, bed].some(answered) || additions.climate.ok || additions.cameras.ok;
  console.log(anySetUp && !anyAnswered ? "ERROR: no house devices reachable" : "NO_ACTION");
}

if (import.meta.main) main().catch((e) => console.log(`ERROR: ${e instanceof Error ? e.message : String(e)}`));
