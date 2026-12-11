#!/usr/bin/env bun
/**
 * ModelSlots — one machine-wide ceiling on model processes running at once.
 *
 * Every local model call (a `claude` or `codex` CLI child, a Gemini or Grok helper) takes a slot
 * before it starts and frees it when it ends. Slots are plain lock files in one directory, so the ceiling holds
 * across every process and session on the machine, not only inside one caller's pool. A slot whose owner has
 * died is reclaimed, so a kill never leaks one.
 *
 * A shared cap keeps independently configured callers from overloading the host with concurrent model CLIs.
 *
 * Batch work (a Gauntlet run, any fan-out nobody is waiting on) passes `{ batch: true }` and may hold every slot but the
 * reserved slots, leaving capacity for deploy reviews and interactive calls.
 *
 * Calls nest safely: a call made inside a held slot (a Bench lane that goes through `inference()`) reuses it.
 *
 *   bun LIFEOS/TOOLS/ModelSlots.ts status     # ceiling, held slots and their owners
 *
 * Ceiling: LIFEOS_MODEL_SLOTS, else half the cores (minimum 2). Directory: LIFEOS_MODEL_SLOTS_DIR, else
 * MEMORY/STATE/model-slots.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { invariant } from "./Invariant";
import { lifeosPath } from "./Paths";

export const slotCeiling = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.LIFEOS_MODEL_SLOTS);
  return Number.isInteger(n) && n > 0 ? n : Math.max(2, Math.floor(availableParallelism() / 2));
};
export const slotDir = (env: NodeJS.ProcessEnv = process.env): string => env.LIFEOS_MODEL_SLOTS_DIR || lifeosPath("MEMORY", "STATE", "model-slots");

/** Slots batch callers never take, kept free for work someone is waiting on. */
export const BATCH_RESERVE = 2;
export const batchCeiling = (ceiling: number): number => Math.max(1, ceiling - BATCH_RESERVE);

const held = new Set<string>();
const inSlot = new AsyncLocalStorage<true>();
let exitHooked = false;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
};

/** The owner pid a slot file names, or null when it is unreadable or half-written. */
const ownerOf = (file: string): number | null => {
  try { const pid = JSON.parse(readFileSync(file, "utf8")).pid; return Number.isInteger(pid) ? pid : null; } catch { return null; }
};

/** Try each slot once; returns the file taken, or null when every slot is held by a live process. */
function tryTake(dir: string, ceiling: number, label: string): string | null {
  invariant(Number.isInteger(ceiling) && ceiling > 0, `bad model-slot ceiling ${ceiling}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < ceiling; i++) {
    const file = join(dir, `slot-${i}`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, "wx", 0o600);
        try { writeSync(fd, JSON.stringify({ pid: process.pid, label, at: new Date().toISOString() }) + "\n"); } finally { closeSync(fd); }
        held.add(file);
        return file;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const owner = ownerOf(file);
        // A dead owner's slot is reclaimed; a file with no readable owner is a write in progress and is left alone.
        if (owner === null || alive(owner)) break;
        try { unlinkSync(file); } catch { /* another process reclaimed it first */ }
      }
    }
  }
  return null;
}

function release(file: string) {
  held.delete(file);
  try { unlinkSync(file); } catch { /* already reclaimed */ }
}

/** Run fn holding one machine-wide model slot, waiting for a free one; a call nested inside a slot reuses it. */
export async function withModelSlot<T>(label: string, fn: () => Promise<T>, env: NodeJS.ProcessEnv = process.env, opts: { batch?: boolean } = {}): Promise<T> {
  if (inSlot.getStore()) return fn();
  if (!exitHooked) { exitHooked = true; process.on("exit", () => { for (const f of [...held]) release(f); }); }
  const dir = slotDir(env), ceiling = opts.batch ? batchCeiling(slotCeiling(env)) : slotCeiling(env);
  let file: string | null;
  for (let wait = 100; !(file = tryTake(dir, ceiling, label)); wait = Math.min(wait * 1.5, 2000)) {
    await Bun.sleep(wait + Math.random() * wait);
  }
  try { return await inSlot.run(true, fn); } finally { release(file!); }
}

/** The ceiling and who holds each slot now. */
export function slotStatus(env: NodeJS.ProcessEnv = process.env) {
  const dir = slotDir(env);
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => f.startsWith("slot-")); } catch { /* none yet */ }
  const slots = files.map((f) => {
    try { const o = JSON.parse(readFileSync(join(dir, f), "utf8")); return { slot: f, ...o, alive: alive(o.pid) }; } catch { return { slot: f, alive: false }; }
  });
  return { ceiling: slotCeiling(env), dir, held: slots.filter((s) => s.alive).length, slots };
}

if (import.meta.main) {
  const cmd = process.argv[2] ?? "status";
  if (cmd === "status") console.log(JSON.stringify(slotStatus(), null, 2));
  else { console.error("usage: ModelSlots.ts status"); process.exit(2); }
}
