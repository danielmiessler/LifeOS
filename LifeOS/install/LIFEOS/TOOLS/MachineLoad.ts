#!/usr/bin/env bun
/**
 * MachineLoad.ts — what this Mac's load means for the work in front of it (Vigil ISA F32: ISC-1429..1435).
 *
 * The Workflows dispatcher holds scheduled work while the Mac is over its limit (admission.ts overLimit, on the shared
 * reading MachinePressure.ts writes). Interactive sessions and their agents are the other source of load, and nothing
 * told them. This reads the same reading and says it
 * three ways: a block every prompt and every subagent start carries while the Mac is busy or over its limit, `now` for
 * a person or a script, and `heavy`, which sends a heavy command to a Fleet machine while the Mac is busy (Fleet ISA F30)
 * and otherwise holds a shared local slot while it runs here, at background priority when the Mac is busy.
 *
 * The rule the block states: no cap on agents; work moves to a Fleet machine or waits; nothing is
 * done to a lower standard to fit the machine.
 *
 *   bun LIFEOS/TOOLS/MachineLoad.ts now [--json]
 *   bun LIFEOS/TOOLS/MachineLoad.ts wait [--max 9m]    exit 0 room (or no reading for a minute, said) · 3 still over at --max · 4 memory, which waiting does not clear
 *   bun LIFEOS/TOOLS/MachineLoad.ts heavy [--max 9m] [--fleet] -- <command> [args...]   busy Mac: to Fleet first; --fleet: to Fleet even with room
 *
 * @version 1.2.0.1
 */
import { existsSync, readFileSync } from "node:fs";
import type { Placed } from "../FLEET/lib/command.ts";
import { join } from "node:path";
import { leasesPath, releaseLease, startLocalLeaseHeartbeat, tryAcquireLocal, type LocalLease } from "../FLEET/lib/leases.ts";
import { overLimit, readMachine, type MachineState } from "../WORKFLOWS/engine/admission.ts";
import { BUSY_FREE_MEMORY_PCT } from "./MachinePressure.ts";

export type LoadLevel = "over" | "busy";
export interface LoadReading { level: LoadLevel; why: "memory" | "cpu"; detail: string }
export type Audience = "session" | "subagent";

const cpuWords = (m: MachineState): string => m.cpu ? `CPU is at ${Math.round(m.cpu.now)}% (${Math.round(m.cpu.avg60)}% over the last minute)` : "CPU is saturated";

/**
 * Over its limit or busy by the one shared reading admission also reads (ISC-1430, Vigil ISA F33), or null when the Mac
 * has room or the reading is unknown: a missing reading never draws a block (ISC-1444).
 */
export function loadReading(m: MachineState): LoadReading | null {
  const over = overLimit(m);
  if (over === "memory") return { level: "over", why: "memory", detail: "memory is nearly full" };
  if (over === "cpu") return { level: "over", why: "cpu", detail: cpuWords(m) };
  if (m.state !== "busy") return null;
  return m.why === "memory"
    ? { level: "busy", why: "memory", detail: `free memory is under ${BUSY_FREE_MEMORY_PCT}%` }
    : { level: "busy", why: "cpu", detail: cpuWords(m) };
}

/* ── Fleet machines with room, from Fleet's own last check ─────────────────── */

/** A Fleet check older than this names no machine (ISC-1432). */
export const FLEET_READING_MAX_AGE_MS = 30 * 60_000;
const FLEET_IDLE_CPU_PCT = 50;
const FLEET_IDLE_MEM_PCT = 80;

/**
 * The machines Fleet's last check saw up with room, by name. A lead for the session, never a placement: `--host auto`
 * still qualifies each machine itself. Empty when the reading is old, missing or not the shape Fleet writes.
 */
export function idleFleet(raw: unknown, nowMs: number): string[] {
  const o = raw as { at?: unknown; machines?: unknown } | null;
  if (!o || typeof o.at !== "string" || !Array.isArray(o.machines)) return [];
  const at = Date.parse(o.at);
  if (!Number.isFinite(at) || nowMs - at > FLEET_READING_MAX_AGE_MS) return [];
  return o.machines.flatMap((x) => {
    const m = x as { name?: unknown; self?: unknown; reachable?: unknown; facts?: { load?: { cpuPct?: unknown; memPct?: unknown }; trouble?: unknown } } | null;
    if (!m || typeof m.name !== "string" || !/^[a-z0-9-]{1,32}$/.test(m.name) || m.self === true || m.reachable !== true || m.facts?.trouble) return [];
    const cpu = m.facts?.load?.cpuPct, mem = m.facts?.load?.memPct;
    return typeof cpu === "number" && typeof mem === "number" && cpu < FLEET_IDLE_CPU_PCT && mem < FLEET_IDLE_MEM_PCT ? [m.name] : [];
  });
}

function readIdleFleet(nowMs: number = Date.now()): string[] {
  try {
    return idleFleet(JSON.parse(readFileSync(join(import.meta.dir, "..", "MEMORY", "STATE", "fleet", "check.json"), "utf8")), nowMs);
  } catch {
    return [];
  }
}

/* ── The block ─────────────────────────────────────────────────────────────── */

/** The sentence every form of the block carries (ISC-1434). */
export const NEVER_CUT = "Nothing is done to a lower standard to fit the machine: no check, test, agent, model, effort level or review is dropped, shrunk or swapped. The work moves or waits, at full size. There is no cap on agents; what waits is a heavy local step, never an agent.";

/** The same rule in the room a subagent's start context has left after its rules digest (ISC-1431, ISC-1434). */
export const NEVER_CUT_SHORT = "Nothing is cut to fit the machine: no check, test or review is dropped, shrunk or swapped; the work moves or waits, at full size.";

const HEAVY = "a heavy local step (a whole test suite, a build, a render, a large scan)";
const HEAVY_COMMAND = "`bun LIFEOS/TOOLS/MachineLoad.ts heavy -- <command>`";

/** The block a prompt or a subagent start carries, or null when the Mac has room (ISC-1429, ISC-1431, ISC-1432). */
export function machineLoadBlock(r: LoadReading | null, fleet: string[], audience: Audience = "session"): string | null {
  if (!r) return null;
  if (audience === "subagent") {
    // A subagent's start context is capped and its rules digest takes most of it, so this form is short and names no machines.
    const mark = r.level === "over" ? "🔴 This Mac is over its limit" : "🟠 This Mac is busy";
    const move = `Run what can leave this Mac on a Fleet machine (commands/f.md). For heavy local steps, use ${HEAVY_COMMAND}.`;
    return `<machine-load>\n${mark}: ${r.detail}.\n${move}\n${NEVER_CUT_SHORT} Name in your report what moved and what waited.\n</machine-load>\n`;
  }
  const room = fleet.length
    ? `The last Fleet check saw these machines up with room: ${fleet.join(", ")}.`
    : "No Fleet machine is known to have room right now; `bun LIFEOS/FLEET/Fleet.ts check` says which do.";
  const where = `commands/f.md says what can go to a Fleet machine and how. ${room}`;
  const head = (mark: string, state: string): string =>
    `<machine-load>\n${mark} This Mac is ${state}: ${r.detail}. This replaces any earlier machine-load block, and a later prompt without one means the Mac has room again.`;
  if (r.level === "busy") {
    return [head("🟠", "busy"), `New work that can leave this Mac goes to a Fleet machine. ${where}`, `Heavy local steps use ${HEAVY_COMMAND}. ${NEVER_CUT}`, "</machine-load>", ""].join("\n");
  }
  const hold = r.why === "memory"
    ? `Waiting does not clear memory, so ${HEAVY} that cannot leave this Mac does not start until this block is gone.`
    : `Run ${HEAVY} with ${HEAVY_COMMAND}. It waits for room and a slot, then runs the step in full.`;
  const tell = "Say once in this session, in one plain line, that the Mac is over its limit, what moved and what is waiting.";
  return [head("🔴", "over its limit"), `Work that can leave this Mac runs on a Fleet machine. ${where}`, hold, `${tell} ${NEVER_CUT}`, "</machine-load>", ""].join("\n");
}

/** A machine state handed in by a test of the hooks; honored only inside a test run. */
function injected(env: NodeJS.ProcessEnv): MachineState | null {
  if (env.NODE_ENV !== "test" || !env.LIFEOS_MACHINE_LOAD_TEST_STATE) return null;
  return JSON.parse(env.LIFEOS_MACHINE_LOAD_TEST_STATE) as MachineState;
}

/** The block for this Mac right now, or null: when it has room, and on any failure, since a load note never blocks a turn (ISC-1435). */
export function machineLoadContext(audience: Audience = "session", deps: { read?: () => MachineState; fleet?: () => string[]; env?: NodeJS.ProcessEnv } = {}): string | null {
  try {
    const env = deps.env ?? process.env;
    const r = loadReading(deps.read ? deps.read() : injected(env) ?? readMachine());
    return r ? machineLoadBlock(r, (deps.fleet ?? readIdleFleet)(), audience) : null;
  } catch {
    return null;
  }
}

/* ── wait: the hold, in code (ISC-1433) ────────────────────────────────────── */

export const WAIT_STEP_MS = 30_000;
/** Under ten minutes, so one shell call can hold it; run it again to keep waiting. */
export const WAIT_DEFAULT_MAX_MS = 9 * 60_000;
/** `unread`: no fresh reading for a minute, so the step goes ahead without one; never called room (ISC-1433, ISC-1444). */
export type WaitResult = "room" | "memory" | "timeout" | "unread";
export interface WaitDeps {
  read: () => MachineState; sleep: (ms: number) => Promise<void>; now: () => number; say: (line: string) => void;
  /** Sends the command to a Fleet machine (Fleet ISA F30); lib/command.ts placeCommand when not given. */
  place?: (argv: string[], cwd: string) => Promise<Placed>;
}

/** How long `wait` waits for a fresh reading when there is none before going ahead (ISC-1433). */
export const UNKNOWN_WAIT_MS = 60_000;

/**
 * Returns when the Mac has room for a heavy local step: as soon as the shared reading is not over, the same moment
 * admission and the prompt block stop saying so (ISC-1433). Memory is never waited on. With no fresh reading it waits
 * up to a minute for one, then goes ahead and says so, since a dead sampler must not stall every heavy step.
 */
export async function waitForRoom(maxMs: number, deps: WaitDeps, trySlot?: () => boolean): Promise<WaitResult> {
  const start = deps.now();
  let blindSince: number | null = null;
  for (;;) {
    const m = deps.read();
    const waited = deps.now() - start;
    const left = maxMs - waited;
    if (m.state === "unknown") {
      blindSince ??= deps.now();
      const blindLeft = Math.min(UNKNOWN_WAIT_MS, maxMs) - (deps.now() - blindSince);
      if (blindLeft > 0) {
        deps.say("Waiting for a fresh machine reading.");
        await deps.sleep(Math.min(5_000, blindLeft));
        continue;
      }
    } else {
      blindSince = null;
      const r = loadReading(m);
      if (r?.level === "over") {
        if (r.why === "memory") { deps.say(`Not waiting: ${r.detail}, and waiting does not clear it.`); return "memory"; }
        if (left <= 0) { deps.say(`The Mac is still over its limit after ${Math.round(maxMs / 60_000)} min: ${r.detail}.`); return "timeout"; }
        deps.say(`Waiting for the Mac: ${r.detail}.`);
        await deps.sleep(Math.min(WAIT_STEP_MS, left));
        continue;
      }
    }
    if (!trySlot || trySlot()) {
      if (m.state !== "unknown") return "room";
      deps.say("No fresh machine reading for a minute (is the Workflows dispatcher running?); going ahead without one.");
      return "unread";
    }
    if (left <= 0) { deps.say("A local heavy slot was unavailable at the wait limit."); return "timeout"; }
    deps.say("Waiting for a local heavy slot.");
    await deps.sleep(Math.min(WAIT_STEP_MS, left));
  }
}

const EXIT: Record<WaitResult, number> = { room: 0, unread: 0, timeout: 3, memory: 4 };

/** macOS background priority for a command and everything it starts (ISC-1504); absent off macOS. */
export const TASKPOLICY = "/usr/sbin/taskpolicy";

/**
 * Runs one heavy step in full (Fleet ISA F30, ISC-1500..1505; ISC-1496). Every command is offered to Fleet first,
 * whatever the load (ISC-1545). Declined on a Mac with room, it runs here once it holds a local heavy slot. Declined on
 * a busy or over Mac, when no machine takes it, it runs here at once at
 * background priority with the reason said, in a slot when one is free and without one otherwise, and a CPU-over
 * reading never holds it. With room but no free slot it offers Fleet once before waiting (ISC-1540). Memory over and
 * Fleet declining, it waits for memory to recover, and only at --max exits 4 asking for a re-run (ISC-1541).
 */
export async function runHeavy(argv: string[], maxMs: number, deps: WaitDeps, path = leasesPath(), cwd = process.cwd(), fleet = false): Promise<number> {
  const m = deps.read();
  const r = m.state === "unknown" ? null : loadReading(m);
  let background = false;
  void fleet; // `--fleet` is still accepted; since ISC-1545 every heavy command is offered to Fleet first.
  // Fleet first, whatever the load (ISC-1545).
  const placed = await (deps.place ?? defaultPlace)(argv, cwd);
  if (placed.placed) return placed.code;
  if (!r) deps.say(`Running here: ${placed.why}.`);
  if (r) {
    if (r.level === "over" && r.why === "memory") {
      // Memory over and Fleet declined: wait for it to recover, never drop the command (ISC-1541).
      deps.say(`Waiting for memory: ${r.detail}, and Fleet could not take it (${placed.why}).`);
      const since = deps.now();
      for (;;) {
        const left = maxMs - (deps.now() - since);
        if (left <= 0) { deps.say(`Not run: memory is still nearly full after ${Math.round(maxMs / 60_000)} min. Run the command again.`); return EXIT.memory; }
        await deps.sleep(Math.min(WAIT_STEP_MS, left));
        const again = loadReading(deps.read());
        if (!(again?.level === "over" && again.why === "memory")) break;
      }
    }
    background = existsSync(TASKPOLICY);
    deps.say(`Running here${background ? " at background priority" : ""}: ${placed.why}.`);
  }
  const slot: { lease?: LocalLease } = {};
  const start = deps.now();
  let offered = true; // offered above, before anything ran here (ISC-1545; ISC-1540 is now the general case)
  for (;;) {
    const lease = tryAcquireLocal("MachineLoad heavy", process.pid, { path });
    if (lease) { slot.lease = lease; break; }
    if (!offered) {
      // Room, but every local heavy slot is taken: the work moves before it waits (ISC-1540).
      offered = true;
      const placed = await (deps.place ?? defaultPlace)(argv, cwd);
      if (placed.placed) return placed.code;
      deps.say(`Both local heavy slots are taken and Fleet could not take it (${placed.why}); waiting for a slot.`);
      continue;
    }
    const left = maxMs - (deps.now() - start);
    // Already at background priority on a busy Mac, it yields to the principal's apps by itself; a full slot list (two
    // scheduled workflows hold both today) never makes it wait on top of that.
    if (background && r) { deps.say("Both local heavy slots are taken; running at background priority without one."); break; }
    if (left <= 0) {
      background = existsSync(TASKPOLICY);
      deps.say(`No local heavy slot after ${Math.round(maxMs / 60_000)} min; running anyway${background ? " at background priority" : ""}.`);
      break;
    }
    deps.say("Waiting for a local heavy slot.");
    await deps.sleep(Math.min(WAIT_STEP_MS, left));
  }
  const id = slot.lease?.id;
  const stopHeartbeat = id ? startLocalLeaseHeartbeat(id, path) : () => {};
  try {
    const child = Bun.spawn(background ? [TASKPOLICY, "-b", ...argv] : argv, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    const interrupt = () => child.kill("SIGINT");
    const terminate = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", terminate);
    try { return await child.exited; }
    finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  } finally {
    stopHeartbeat();
    if (id) releaseLease(id, path);
  }
}

async function defaultPlace(argv: string[], cwd: string): Promise<Placed> {
  try { return await (await import("../FLEET/lib/command.ts")).placeCommand(argv, cwd); }
  catch (e) { return { placed: false, why: `Fleet placement failed: ${(e as Error).message}` }; }
}

function minutes(text: string | undefined): number {
  const m = /^(\d+)(s|m)?$/.exec(text ?? "");
  if (!m) return WAIT_DEFAULT_MAX_MS;
  return Number(m[1]) * (m[2] === "s" ? 1_000 : 60_000);
}

if (import.meta.main) {
  const [verb, ...rest] = process.argv.slice(2);
  const deps: WaitDeps = { read: readMachine, sleep: (ms) => Bun.sleep(ms), now: Date.now, say: (l) => (verb === "heavy" ? console.error : console.log)(l) };
  if (verb === "wait") {
    const max = rest.indexOf("--max");
    const result = await waitForRoom(minutes(max >= 0 ? rest[max + 1] : undefined), deps);
    process.exit(EXIT[result]);
  }
  if (verb === "heavy") {
    const sep = rest.indexOf("--");
    const opts = sep >= 0 ? rest.slice(0, sep) : [];
    const fleet = opts.includes("--fleet");
    const max = opts.indexOf("--max");
    const known = opts.every((o, i) => o === "--fleet" || o === "--max" || (i > 0 && opts[i - 1] === "--max"));
    if (sep >= 0 && known && rest[sep + 1]) {
      process.exit(await runHeavy(rest.slice(sep + 1), minutes(max >= 0 ? opts[max + 1] : undefined), deps, leasesPath(), process.cwd(), fleet));
    }
  }
  if (verb === "now") {
    const m = readMachine();
    if (m.state === "unknown") {
      console.log(rest.includes("--json") ? JSON.stringify({ level: "unknown", why: null, detail: "no fresh machine reading", fleet: [] }) : "No fresh machine reading: the sampler in the Workflows dispatcher has not written one in the last 20 seconds.");
      process.exit(0);
    }
    const r = loadReading(m);
    const fleet = r ? readIdleFleet() : [];
    console.log(rest.includes("--json") ? JSON.stringify({ level: r?.level ?? "room", why: r?.why ?? null, detail: r?.detail ?? null, fleet }) : r ? `This Mac is ${r.level === "over" ? "over its limit" : "busy"}: ${r.detail}.${fleet.length ? ` Fleet machines with room: ${fleet.join(", ")}.` : ""}` : "This Mac has room.");
    process.exit(0);
  }
  console.error("usage: MachineLoad.ts now [--json] | wait [--max 9m] | heavy [--max 9m] [--fleet] -- <command> [args...]");
  process.exit(2);
}
