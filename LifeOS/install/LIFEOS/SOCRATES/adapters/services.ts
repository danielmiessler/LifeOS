/**
 * services adapter — answers "are the background services alive?" from launchd
 * (macOS) for com.lifeos.* jobs, and from the systemd user manager (Linux) for
 * com.lifeos.* units (public PR #3158, @photomohsen). Per-service instances under one question.
 *
 * On Linux the installers write each job through lib/SystemdUser.ts, which
 * reuses the launchd label as the unit basename (com.lifeos.<name>.service,
 * plus a .timer or .path when the job is scheduled or watches files).
 */

import type { Adapter } from "./types";
import type { AnswerInput } from "../Store";
import type { Question } from "../Registry";
import { systemctl } from "../../TOOLS/lib/SystemdUser";

const VERSION = "services/1.1.0";

/** One service as either platform reports it. */
export interface ServiceRow { label: string; healthy: boolean; value: string; evidence: string }

/** `launchctl list` output → com.lifeos.* rows. Format: PID\tStatus\tLabel; PID "-" means not running, Status is the last exit code. */
export function parseLaunchctlList(out: string): ServiceRow[] {
  return out.split("\n")
    .map((l) => l.split("\t"))
    .filter((c) => c.length === 3 && c[2]!.startsWith("com.lifeos."))
    .map(([pid, status, label]) => {
      const healthy = pid !== "-" || status === "0"; // running now, or last run exited clean
      return { label: label!, healthy, value: healthy ? "ok" : `exit ${status}`, evidence: pid !== "-" ? `running (pid ${pid})` : `not running, last exit ${status}` };
    });
}

/**
 * `systemctl --user list-units --all --plain --no-legend` output → com.lifeos.* rows. Columns: UNIT LOAD ACTIVE SUB
 * DESCRIPTION. A service keeps its bare label (the launchd label, so instance keys match a Mac); a .timer or .path unit
 * keeps its suffix. A scheduled or watch-triggered service sits inactive/dead between runs, which is healthy the way a
 * launchd job that is not running but last exited 0 is; only "failed" is unhealthy.
 */
export function parseSystemdUnits(out: string): ServiceRow[] {
  return out.split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((c) => c.length >= 4 && c[0]!.startsWith("com.lifeos.") && /\.(service|timer|path)$/.test(c[0]!))
    .map(([unit, , active, sub]) => {
      const healthy = active !== "failed";
      return { label: unit!.replace(/\.service$/, ""), healthy, value: healthy ? "ok" : "failed", evidence: `${active}/${sub}` };
    });
}

/** How the two service managers are read; injectable so the Linux branch is testable on a Mac. */
export interface ServiceReaders {
  launchctl: () => { code: number | null; out: string };
  systemctl: (args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
}

const realReaders: ServiceReaders = {
  launchctl: () => {
    const p = Bun.spawnSync(["launchctl", "list"], { stdout: "pipe", stderr: "pipe" });
    return { code: p.exitCode, out: p.stdout.toString() };
  },
  systemctl,
};

/** The com.lifeos.* rows for a platform: systemd user units on Linux, launchd jobs everywhere else. */
export async function serviceRows(platform: NodeJS.Platform = process.platform, readers: ServiceReaders = realReaders): Promise<{ rows: ServiceRow[]; touched: string; none: string }> {
  if (platform === "linux") {
    const r = await readers.systemctl(["list-units", "--all", "--plain", "--no-legend", "--type=service,timer,path", "com.lifeos.*"]);
    if (!r.ok && !r.out.trim()) throw new Error(`systemctl --user list-units failed: ${r.err.trim().split("\n")[0] || "no output"}`);
    const rows = parseSystemdUnits(r.out);
    return { rows, touched: `systemctl --user list-units (${rows.length} com.lifeos.* units)`, none: "no com.lifeos.* units visible to systemctl --user" };
  }
  const p = readers.launchctl();
  if (p.code !== 0) throw new Error(`launchctl list exit ${p.code}`);
  const rows = parseLaunchctlList(p.out);
  return { rows, touched: `launchctl list (${rows.length} com.lifeos.* jobs)`, none: "no com.lifeos.* jobs visible to launchctl" };
}

export const services: Adapter = {
  name: "services",
  version: VERSION,

  async answers(questions: Question[]): Promise<AnswerInput[]> {
    const { rows, touched, none } = await serviceRows();
    const computed_from = {
      touched: [touched],
      untouched: ["whether a running service is doing useful work (liveness ≠ correctness)"],
    };
    const out: AnswerInput[] = [];
    for (const q of questions) {
      for (const r of rows) {
        out.push({
          question_id: q.id,
          instance_key: r.label,
          verdict: r.healthy ? "pass" : "fail",
          value: r.value,
          evidence: r.evidence,
          computed_from, closer_version: VERSION,
        });
      }
      if (rows.length === 0) {
        out.push({
          question_id: q.id, verdict: "unknown",
          evidence: none,
          computed_from, closer_version: VERSION,
        });
      }
    }
    return out;
  },
};
