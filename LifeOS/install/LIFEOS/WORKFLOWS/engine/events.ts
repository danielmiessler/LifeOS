/**
 * The one writer of the dispatcher's event inbox (ISC-71). `workflow emit` (workflow-ops.ts) and every in-process
 * emitter (dispatcher.ts, Vigil's hand-off) call recordEvent so all producers use the folder and format the dispatcher reads.
 */
import { existsSync, mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { invariant } from "../../TOOLS/Invariant.ts";
import { writeFileAtomic } from "./ledger.ts";

export const EVENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** A caller-chosen event id: one path segment, so it can name the inbox file. */
export const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Writes one event to `<stateDir>/events/<id>.json` as {id, name, input, at}, where the next dispatcher tick reads it.
 * With an id the call is idempotent: an event already waiting or already dispatched into `done/` is not written again.
 */
export function recordEvent(stateDir: string, name: string, input: unknown, opts: { id?: string; now?: Date } = {}): { id: string; path: string; at: string; written: boolean } {
  invariant(EVENT_NAME_RE.test(name), `"${name}" is not an event name`);
  if (opts.id !== undefined) invariant(EVENT_ID_RE.test(opts.id), `"${opts.id}" is not an event id`);
  const id = opts.id ?? randomUUID();
  const dir = join(stateDir, "events");
  const path = join(dir, `${id}.json`);
  const at = (opts.now ?? new Date()).toISOString();
  if (opts.id !== undefined && (existsSync(path) || existsSync(join(dir, "done", `${id}.json`)))) return { id, path, at, written: false };
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(path, `${JSON.stringify({ id, name, ...(input !== undefined ? { input } : {}), at })}\n`);
  return { id, path, at, written: true };
}
