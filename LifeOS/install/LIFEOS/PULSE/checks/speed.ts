#!/usr/bin/env bun
/**
 * Pulse's standing speed and memory check (Pulse ISA ISC-1102, F54).
 *
 *   bun LIFEOS/PULSE/checks/speed.ts [--json]
 *
 * Fails, naming each breach, when Pulse's physical footprint is over the ISA cap, a trivial endpoint's p95 over 50
 * probes is at or over 100 ms, or the running Pulse logged more than 60 stalled seconds in the last hour. Exit 0 within bounds,
 * 1 on a breach, 2 when Pulse cannot be found or reached (a down Pulse fails too). Read-only.
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

export const FOOTPRINT_CAP_MB = 2560;
export const P95_CAP_MS = 100;
export const STALL_CAP_S = 60;
const PROBES = 50;
const PROBE_GAP_MS = 100;
const PROBE_TIMEOUT_MS = 5000;
const LOG_TAIL_BYTES = 8 * 1024 * 1024;

const PULSE_DIR = join(import.meta.dir, "..");
const PORT = Number(process.env.LIFEOS_PULSE_PORT ?? 31337);

/** "Footprint: 77 GB" / "4433 MB" / "812 KB" from `footprint <pid>`, in MB; null when absent. */
export function parseFootprintMb(text: string): number | null {
  const m = /Footprint:\s*([\d.]+)\s*(KB|MB|GB|TB|B)\b/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  const scale: Record<string, number> = { B: 1 / 1048576, KB: 1 / 1024, MB: 1, GB: 1024, TB: 1024 * 1024 };
  return Math.round(n * scale[m[2]!]!);
}

/** Stalled milliseconds Pulse logged at or after `sinceMs`, from its JSON log lines. */
export function stalledMsSince(logText: string, sinceMs: number): number {
  let total = 0;
  for (const line of logText.split("\n")) {
    if (!line.includes('"event loop stalled"')) continue;
    try {
      const j = JSON.parse(line) as { ts?: string; ms?: number };
      if (Date.parse(j.ts ?? "") >= sinceMs && typeof j.ms === "number") total += j.ms;
    } catch { /* a torn tail line */ }
  }
  return total;
}

export function p95(samples: number[]): number {
  const s = [...samples].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(0.95 * s.length))]! : Infinity;
}

function pulsePid(): number | null {
  const pidFile = join(PULSE_DIR, "state", "pulse.pid");
  const fromFile = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : NaN;
  if (Number.isInteger(fromFile) && fromFile > 0) {
    try { process.kill(fromFile, 0); return fromFile; } catch { /* stale pid file */ }
  }
  const r = Bun.spawnSync(["pgrep", "-f", "bun run pulse.ts"]);
  const pid = Number(r.stdout.toString().trim().split("\n")[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** When the process started, from ps; null when ps cannot say. Stalls from an earlier process are not this one's. */
function startedMs(pid: number): number | null {
  const t = Date.parse(Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)]).stdout.toString().trim());
  return Number.isFinite(t) ? t : null;
}

function tail(path: string, bytes: number): string {
  if (!existsSync(path)) return "";
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally { closeSync(fd); }
}

async function probe(): Promise<number> {
  const t0 = performance.now();
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/obfuscate`, { headers: { host: `localhost:${PORT}` }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await r.arrayBuffer();
    if (!r.ok) return PROBE_TIMEOUT_MS;
  } catch { return PROBE_TIMEOUT_MS; }
  return performance.now() - t0;
}

if (import.meta.main) {
  const json = process.argv.includes("--json");
  const pid = pulsePid();
  if (pid === null) { console.log("Pulse is not running."); process.exit(2); }
  const footprintMb = parseFootprintMb(Bun.spawnSync(["/usr/bin/footprint", String(pid)]).stdout.toString());
  const samples: number[] = [];
  // Three timeouts already put p95 over the bar; stop there so a wedged Pulse costs this check seconds, not minutes.
  for (let i = 0, timeouts = 0; i < PROBES && timeouts < 3; i++) {
    const ms = await probe();
    if (ms >= PROBE_TIMEOUT_MS) timeouts++;
    samples.push(ms);
    await Bun.sleep(PROBE_GAP_MS);
  }
  while (samples.length < PROBES && samples.filter((s) => s >= PROBE_TIMEOUT_MS).length >= 3) samples.push(PROBE_TIMEOUT_MS);
  const p95Ms = Math.round(p95(samples));
  const stalledS = Math.round(stalledMsSince(tail(join(PULSE_DIR, "logs", "pulse-stdout.log"), LOG_TAIL_BYTES), Math.max(Date.now() - 3_600_000, startedMs(pid) ?? 0)) / 1000);
  const breaches: string[] = [];
  if (footprintMb === null) breaches.push("footprint could not be read");
  else if (footprintMb > FOOTPRINT_CAP_MB) breaches.push(`memory ${footprintMb} MB is over the ${FOOTPRINT_CAP_MB} MB cap`);
  if (p95Ms >= P95_CAP_MS) breaches.push(`a trivial request takes ${p95Ms} ms at p95, the bar is under ${P95_CAP_MS} ms`);
  if (stalledS > STALL_CAP_S) breaches.push(`Pulse froze for ${stalledS} s in the last hour, the bar is ${STALL_CAP_S} s`);
  const out = { ok: breaches.length === 0, pid, footprintMb, p95Ms, stalledS, breaches };
  console.log(json ? JSON.stringify(out) : breaches.length ? `Pulse is slow: ${breaches.join("; ")}.` : `Pulse is within bounds: ${footprintMb} MB, p95 ${p95Ms} ms, ${stalledS} s frozen in the last hour.`);
  process.exit(breaches.length ? 1 : 0);
}
