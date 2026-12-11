#!/usr/bin/env bun
/**
 * @version 1.0.0.0
 * InstallDeriverSystemd.ts - the Linux (systemd --user) install for the nightly Pulse deriver.
 *
 * macOS schedules the deriver with PULSE/com.lifeos.deriver.plist through manage-deriver.sh, and that
 * path is untouched. On every other host manage-deriver.sh used to print "macOS only. Skipping" and
 * exit 0, so a Linux install never scheduled the job. It now hands install/uninstall/status to this
 * script, which writes a oneshot service plus a daily 03:00 timer through the shared SystemdUser backend.
 * ported from public PR #2815, @Heretic-tripto
 *
 *   bun LIFEOS/TOOLS/InstallDeriverSystemd.ts             # install
 *   bun LIFEOS/TOOLS/InstallDeriverSystemd.ts --uninstall # remove
 *   bun LIFEOS/TOOLS/InstallDeriverSystemd.ts --status    # check
 */

import { homedir } from "node:os";
import { dirname } from "node:path";
import { defaultClaudeDir, getClaudeDir, lifeosPath } from "./Paths";
import { installVerb } from "./lib/InstallVerb";
import * as systemd from "./lib/SystemdUser";

const LABEL = "com.lifeos.deriver";

/**
 * The unit mirrors the plist: LearningPatternSynthesis --hypothesize --once-daily at 03:00 local,
 * appending to deriver.log, run from the install root. --once-daily keeps the plist's guard
 * (public issue #1612) so a catch-up run never repeats a date. A root other than ~/.claude is handed to
 * the job as CLAUDE_CONFIG_DIR, as manage-deriver.sh does for the plist (public issue #2492); the
 * default root adds nothing. Headless, because a scheduled job never voices.
 * public PR #2815, @Heretic-tripto
 */
export function deriverSpec(bunBin: string, home: string = homedir()): systemd.UnitSpec {
  const root = getClaudeDir();
  return {
    label: LABEL,
    description: "LifeOS proactive deriver (nightly hypotheses)",
    exec: [bunBin, "run", lifeosPath("TOOLS", "LearningPatternSynthesis.ts"), "--hypothesize", "--once-daily"],
    logPath: lifeosPath("MEMORY", "OBSERVABILITY", "deriver.log"),
    workingDirectory: root,
    environment: {
      PATH: `${dirname(bunBin)}:${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
      LIFEOS_NOTIFICATION_CHANNEL: "headless",
      ...(root !== defaultClaudeDir(home) ? { CLAUDE_CONFIG_DIR: root } : {}),
    },
    schedule: { kind: "calendar", hour: 3, minute: 0 },
  };
}

export async function main(): Promise<void> {
  const arg = installVerb(process.argv, "InstallDeriverSystemd");
  const spec = deriverSpec(process.execPath);
  const log = (m: string) => console.log(`[InstallDeriverSystemd] ${m}`);
  if (arg === "--uninstall") { await systemd.uninstall(spec, log); return; }
  if (arg === "--status") { if (!(await systemd.status(spec, log))) process.exit(1); return; }
  if (!(await systemd.install(spec, log))) process.exit(1);
  log(`Installed ${LABEL} (daily 03:00)`);
}

// Guarded so a test can import deriverSpec without installing anything.
if (import.meta.main) await main();
