/** Vigil local state paths and guarded JSON writes. @version 0.0.1.0 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../TOOLS/Invariant";

/** Under `bun test` with no VIGIL_STATE_DIR the state is a per-process temp dir, so a test can never write the real outbox. */
export const stateDir = () => process.env.VIGIL_STATE_DIR || (process.env.NODE_ENV === "test" ? join(tmpdir(), `lifeos-vigil-state-test-${process.pid}`) : join(homedir(), ".local/state/lifeos/vigil"));
export const statePath = (...parts: string[]) => join(stateDir(), ...parts);
export function readJson<T>(path: string, fallback: T): T { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } }
/**
 * The rows of JSONL text. A power loss can leave NUL bytes in front of a good row: they are dropped and the row is kept.
 * A row that still does not parse is skipped and counted on stderr, so one damaged line cannot stop every later tick.
 */
export function parseJsonl<T>(text: string, source: string): T[] {
  let skipped = 0;
  const rows = text.split("\n").flatMap((line) => {
    const row = line.replaceAll("\0", "");
    if (!row.trim()) return [];
    try { return [JSON.parse(row) as T]; } catch { skipped++; return []; }
  });
  if (skipped > 0) console.error(`vigil: skipped ${skipped} unreadable line(s) in ${source}`);
  return rows;
}
/** Every row of a JSONL file; a missing file has none. */
export const readJsonl = <T>(path: string): T[] => existsSync(path) ? parseJsonl<T>(readFileSync(path, "utf8"), path) : [];
export function writeJson(path: string, value: unknown): void { const body = JSON.stringify(value, null, 2) + "\n"; invariant(body.length > 2, "state JSON is nonempty"); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); }
export function appendJson(path: string, value: unknown): void { const body = JSON.stringify(value); invariant(!body.includes("\n"), "JSONL record is one line"); mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, body + "\n"); }
