#!/usr/bin/env bun
/**
 * @version 1.0.2.0
 * MemoryHealthGate.hook.ts — Stop-chain hook that runs the autonomic-memory
 * health check on every turn end.
 *
 * Output: written to MEMORY/OBSERVABILITY/memory-health.jsonl by the check
 * itself. This hook just invokes it and surfaces a one-line warning to
 * stderr when overall != ok, so the DA sees the warning at session-end.
 *
 * Non-blocking: the hook NEVER fails the Stop chain — health surfacing is
 * an observability concern, not a gating concern. It always exits 0.
 *
 * A gate that cannot run the check (timeout, spawn failure, unreadable
 * output) is itself a finding: it appends a critical row to the log the
 * MemoryDeltaSurface nag reads, so a dead gate never looks like an old "ok"
 * row. public issue #2506, @drpaulobernardy
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { lifeosPath } from "./lib/paths"; // public issue #1974 @sabo961, PR #1918 @PigLardLord

const CHECK = lifeosPath("TOOLS", "MemoryHealthCheck.ts");
const HEALTH_LOG = lifeosPath("MEMORY", "OBSERVABILITY", "memory-health.jsonl");
const GATE_TIMEOUT_MS = 10000; // the hook entry allows 15 s

/** Append a critical row naming why the gate could not run the check. */
export function recordGateFailure(why: string, path: string = HEALTH_LOG): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, JSON.stringify({
      ts: new Date().toISOString(),
      overall: "critical",
      counts: { critical: 1, warn: 0, ok: 0 },
      findings: [{ id: "health-gate-failed", severity: "critical", message: `memory health check could not run: ${why}` }],
    }) + "\n");
  } catch { /* nothing left to try */ }
}

/**
 * Judge one check outcome. Exit 1/2 with a valid report is the normal
 * unhealthy path. A timeout, a spawn error, or a missing/unparseable report
 * means the gate failed. Returns the reason, or null when the report is good.
 */
export function gateFailure(err: any, stdout: string): string | null {
  if (err && (err.code === "ETIMEDOUT" || err.killed || err.signal === "SIGTERM")) {
    return `timed out after ${GATE_TIMEOUT_MS}ms`;
  }
  if (err && typeof err.code === "string" && err.status == null) {
    return `spawn failed (${err.code})`;
  }
  if (!stdout) return `no report on stdout${err?.status != null ? ` (exit ${err.status})` : ""}`;
  try {
    const r = JSON.parse(stdout);
    if (!r || typeof r.overall !== "string") return "report had no overall field";
  } catch {
    return "report was not valid JSON";
  }
  return null;
}

function surface(report: any): void {
  if (report.overall === "critical") {
    console.error(`🚨 Memory health: CRITICAL — ${report.counts.critical} blocker(s). Run: bun ~/.claude/LIFEOS/TOOLS/MemoryHealthCheck.ts`);
  } else if (report.overall === "warn") {
    console.error(`⚠️  Memory health: WARN — ${report.counts.warn} finding(s).`);
  }
  // ok: silent
}

function main(): void {
  let stdout = "";
  let err: any = null;
  try {
    stdout = execFileSync("bun", [CHECK], {
      timeout: GATE_TIMEOUT_MS,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: any) {
    err = e; // non-zero exit is expected when memory is not healthy
    stdout = e?.stdout?.toString?.() || "";
  }
  const why = gateFailure(err, stdout);
  if (why) {
    recordGateFailure(why);
    console.error(`🚨 Memory health: check could not run — ${why}`);
  } else {
    surface(JSON.parse(stdout));
  }
  process.exit(0);
}

if (import.meta.main) main();
