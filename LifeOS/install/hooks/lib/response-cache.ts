import { createHash } from "node:crypto";
import { lstatSync, lutimesSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getLifeosDir } from "./paths";
import { invariant, InvariantViolation } from "../../LIFEOS/TOOLS/Invariant";
import { atomicWrite, redact } from "../../LIFEOS/TOOLS/lib/Boundary";

function cachePath(root: string, session: string): string {
  return join(root, `response-${createHash("sha256").update(session).digest("hex")}.json`);
}
const defaultRoot = () => join(getLifeosDir(), "MEMORY", "STATE");

const SESSION_FILE = /^response-[0-9a-f]{64}\.json$/;
const PRUNE_MARKER = ".response-cache-pruned";
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;

/** Bound the cache to prevent a file per session from accumulating indefinitely. Delete sibling
 *  session files older than 7 days, at most one directory scan an hour (the
 *  marker's mtime records the last scan). Never the current session's file.
 *  Housekeeping only: a failed scan leaves the files for the next one. */
function pruneStaleResponses(root: string, keep: string, now: number): void {
  const marker = join(root, PRUNE_MARKER);
  try {
    const entry = lstatSync(marker);
    const since = now - entry.mtimeMs;
    if (entry.isFile() && since >= 0 && since < PRUNE_EVERY_MS) return;
  } catch { /* no marker yet: scan */ }
  try {
    atomicWrite(marker, "");
    lutimesSync(marker, now / 1000, now / 1000);
    for (const name of readdirSync(root)) {
      if (!SESSION_FILE.test(name) || name === keep) continue;
      const file = join(root, name);
      try {
        const entry = lstatSync(file);
        if (!entry.isFile() || now - entry.mtimeMs <= PRUNE_AFTER_MS) continue;
        invariant(name !== keep && SESSION_FILE.test(name), "Response-cache prune deletes only stale sibling session files");
        unlinkSync(file);
      } catch (err) {
        // ENOENT (a concurrent prune got it first) or an unreadable entry: skip it.
        if (err instanceof InvariantViolation) throw err;
      }
    }
  } catch (err) {
    if (err instanceof InvariantViolation) throw err;
  }
}

/** Rating feedback uses the legacy preview; formatting feedback uses the
 * session-owned answer. Redact the complete answer before writing either. */
export function cacheResponse(session: string, answer: string, root = defaultRoot(), now = Date.now()): void {
  invariant(typeof answer === "string" && Number.isFinite(now), "Valid response cache payload");
  const clean = redact(answer);
  const directory = resolve(root);
  atomicWrite(join(directory, "last-response.txt"), clean.slice(0, 2000));
  if (session) {
    const file = cachePath(directory, session);
    atomicWrite(file, JSON.stringify({ session, answer: clean, at: now }));
    pruneStaleResponses(directory, basename(file), now);
  }
}

export function readSessionResponse(session: string, root = defaultRoot(), now = Date.now()): string | null {
  if (!session) return null;
  try {
    const value = JSON.parse(readFileSync(cachePath(root, session), "utf8"));
    return value.session === session && typeof value.answer === "string" &&
      typeof value.at === "number" && now >= value.at && now - value.at <= 30 * 60_000
      ? value.answer : null;
  } catch { return null; }
}
