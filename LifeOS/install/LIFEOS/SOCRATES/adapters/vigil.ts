/**
 * vigil adapter — answers "is Vigil ticking?" from the Vigil reader's own
 * last-tick record (LIFEOS/VIGIL/Heartbeat.ts) (maintainer-side; not in the public release). Read-only; the engine is the
 * tick itself. A missing record is a fail, never unknown: a reader that has
 * never run is the silent failure Vigil ISC-27 exists to make loud.
 * @version 1.0.0.0
 */

import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

const VERSION = "vigil/1.0.0";

function upSince(now: number): number | null {
  const up = uptime();
  const boot = Number.isFinite(up) && up > 0 ? now - up * 1_000 : null;
  if (process.platform === "darwin") {
    try {
      const probe = spawnSync("/usr/sbin/sysctl", ["-n", "kern.waketime"], { encoding: "utf8", timeout: 1_000 });
      const wake = probe.status === 0 ? /\{\s*sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)\s*\}/.exec(probe.stdout) : null;
      if (wake && Number(wake[2]) < 1_000_000) {
        const wakeTime = Number(wake[1]) * 1_000 + Number(wake[2]) / 1_000;
        if (wakeTime > 0 && wakeTime <= now) return boot === null ? wakeTime : Math.max(boot, wakeTime);
      }
    } catch { /* Use boot time if the wake probe fails. */ }
  }
  return boot;
}

export const vigil: Adapter = {
  name: "vigil",
  version: VERSION,
  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const heartbeatPath = join(import.meta.dir, "../../VIGIL/Heartbeat.ts");
    const statePath = join(import.meta.dir, "../../VIGIL/State.ts");
    if (!existsSync(heartbeatPath) || !existsSync(statePath)) return questions.map(q => ({ question_id: q.id, verdict: "unknown", value: "unavailable", evidence: "Vigil private implementation is not installed", computed_from: { touched: [], untouched: ["Vigil heartbeat"] }, closer_version: VERSION }));
    const { readLastTick, HEARTBEAT_STALE_MS } = await import(heartbeatPath);
    const { stateDir } = await import(statePath);
    const dir = stateDir();
    const now = Date.now();
    const tick = readLastTick(dir);
    const fresh = tick !== null && now - tick <= HEARTBEAT_STALE_MS;
    let inGrace = false;
    if (tick !== null && !fresh) {
      const start = upSince(now);
      inGrace = start !== null && tick < start && now - start < HEARTBEAT_STALE_MS;
    }
    const computed_from = { touched: [`${dir}/last-tick.json`], untouched: ["whether routed events reached the principal (delivery is Relay's record)"] };
    return questions.map((q) => ({
      question_id: q.id,
      verdict: fresh ? "pass" : inGrace ? "unknown" : "fail",
      value: fresh ? "fresh" : inGrace ? "post-boot-grace" : "stale",
      evidence: fresh ? "tick recorded within 10 minutes"
        : inGrace ? "waiting for the first Vigil tick after boot or wake"
        : "no Vigil tick recorded in the last 10 minutes (2× the 5-minute cadence)",
      computed_from, closer_version: VERSION,
    }));
  },
};
