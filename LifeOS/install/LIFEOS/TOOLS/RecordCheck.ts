#!/usr/bin/env bun
/**
 * RecordCheck — run an existing check command and record its result for Socrates.
 *
 *   bun LIFEOS/TOOLS/RecordCheck.ts <name> -- <command> [args...]
 *
 * Runs the command (argument array, no shell), then writes
 * LIFEOS/MEMORY/STATE/checks/<name>.json: { name, ts, exit, lines }. `lines` is the
 * first 20 lines of the command's own output, which is already masked by the check
 * itself (CloudflareSweep masks addresses and never prints tokens). The `checks`
 * Socrates adapter reads these files; it never runs anything itself.
 *
 * Exits 0 whenever the record was written, whatever the check said, so a failing
 * check is a Socrates verdict rather than a failed workflow run. Exits 2 when the
 * command could not start or the record could not be written.
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { invariant } from "./Invariant";
import { lifeosPath } from "./Paths";

export const CHECKS_DIR = process.env.LIFEOS_CHECKS_DIR ?? lifeosPath("MEMORY", "STATE", "checks");
/** A check name: lowercase words and hyphens, so it is always one safe filename inside CHECKS_DIR. */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const TIMEOUT_MS = 10 * 60_000;

export interface CheckRecord { name: string; ts: string; exit: number | null; lines: string[] }

export function writeRecord(rec: CheckRecord, dir = CHECKS_DIR): string {
  invariant(NAME_RE.test(rec.name), `bad check name: ${rec.name}`);
  invariant(!Number.isNaN(Date.parse(rec.ts)), "record ts must be an ISO time");
  invariant(rec.lines.length <= 20, "record keeps at most 20 lines");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${rec.name}.json`);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  const name = argv[0];
  const cmd = sep >= 0 ? argv.slice(sep + 1) : [];
  if (!name || !NAME_RE.test(name) || sep !== 1 || cmd.length === 0) {
    console.error("usage: RecordCheck.ts <name> -- <command> [args...]");
    process.exit(2);
  }
  const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: "utf8", timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
  if (r.error && r.status === null) {
    console.error(`could not run ${cmd[0]}: ${r.error.message}`);
    process.exit(2);
  }
  const lines = `${r.stdout ?? ""}`.split("\n").map((l) => l.trimEnd()).filter(Boolean).slice(0, 20);
  const path = writeRecord({ name, ts: new Date().toISOString(), exit: r.status, lines });
  console.error(`${name}: exit ${r.status} → ${path}`);
  process.exit(0);
}
