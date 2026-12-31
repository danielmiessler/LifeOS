/**
 * The user crontab as an inventory source. On Linux a lot of scheduled work is plain cron, and the inventory reads
 * launchd, Pulse, Worker triggers and typed workflows only, so a job added with `crontab -e` never appeared in it.
 * Each job is listed under the existing `project-cron` runtime, grouped `crontab`, so no new runtime is needed.
 *
 * Only the script name and the schedule are kept. A cron line can carry arguments, tokens or inline env values, and the
 * inventory is rendered on Pulse, so the rest of the command never leaves this file.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { WorkflowRecord } from "../types.ts";
import { cronTrigger, record } from "./shared.ts";

/** `crontab -l` for the current user; "" when the user has no crontab or cron is not installed. `binary` is for tests. */
export function crontabText(binary = "crontab"): string {
  try {
    const r = Bun.spawnSync([binary, "-l"], { stdout: "pipe", stderr: "pipe", timeout: 5000 });
    return r.exitCode === 0 ? r.stdout.toString() : "";
  } catch { return ""; }
}

const NICKNAMES: Record<string, string> = {
  "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *", "@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *",
};

/** Programs that start another program: skipped when looking for the script a job runs. */
const LAUNCHERS = new Set(["bun", "node", "bash", "sh", "env", "timeout", "nice", "flock"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PATH_LIKE = /^(\/|~\/|\$HOME\/|\$\{HOME\}\/)\S/;
const SCRIPT_LIKE = /\.(ts|js|mjs|cjs|sh|py)$/;

/**
 * The script a cron command runs and a short name for it. The name is a file name, never an argument; `path` is the
 * script's location when the line states one (made absolute against a leading `cd <dir> &&`), else null.
 */
export function parseJob(command: string): { name: string; path: string | null } {
  const home = homedir();
  const cd = /^cd\s+(\S+)\s*(?:&&|;)\s*(.+)$/.exec(command.trim());
  const dir = cd ? cd[1].replace(/^["']|["']$/g, "").replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home) : null;
  const tokens = (cd ? cd[2] : command).split(/\s+/).filter(Boolean).map(t => t.replace(/^["']|["';]$/g, ""));
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (ENV_ASSIGNMENT.test(t)) continue;
    // Redirections: `>> file` or `2>&1` and the file that follows a bare operator.
    if (/^\d*[<>]/.test(t)) { if (/^\d*>>?$|^<$/.test(t)) i++; continue; }
    if (basename(t) === "flock") { i++; while (tokens[i]?.startsWith("-")) i++; continue; } // skip the lock file too
    if (LAUNCHERS.has(basename(t))) continue;
    if (!PATH_LIKE.test(t) && !SCRIPT_LIKE.test(t)) continue;
    const written = t.replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home);
    const path = written.startsWith("/") ? written : dir ? join(dir, written) : null;
    return { name: basename(written), path };
  }
  // No script in the line (a bare program call): name the program, and only if it is a plain word.
  const program = tokens.map(t => basename(t)).find(t => !ENV_ASSIGNMENT.test(t) && !LAUNCHERS.has(t) && /^[A-Za-z0-9][\w.-]*$/.test(t));
  return { name: program ?? (dir ? basename(dir) : "cron job"), path: null };
}

/**
 * One record per crontab job. Comments and environment assignments are skipped; `@reboot` is listed as on-boot and
 * the other `@` nicknames as their five-field form. A job whose script path no longer exists is marked absent.
 */
export function collectCrontab(text: string, error: (source: string, message: string) => void): WorkflowRecord[] {
  const out: WorkflowRecord[] = [];
  const seen = new Map<string, number>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
    let expr: string, command: string;
    const nick = /^(@\w+)\s+(.+)$/.exec(line);
    if (nick) {
      if (nick[1] === "@reboot") { expr = "@reboot"; command = nick[2]; }
      else if (NICKNAMES[nick[1]]) { expr = NICKNAMES[nick[1]]; command = nick[2]; }
      else { error("crontab", `unknown schedule ${nick[1]}`); continue; }
    } else {
      const m = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(line);
      if (!m) { error("crontab", "unparsed line"); continue; }
      expr = m[1]; command = m[2];
    }
    const { name, path } = parseJob(command);
    const base = `${name}@${expr}`.replace(/[^A-Za-z0-9@*/,._-]+/g, "_");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const trigger = expr === "@reboot"
      ? { kind: "schedule" as const, expr, display: "at boot", periodMinutes: null }
      : cronTrigger(expr);
    out.push(record("project-cron", `crontab:${base}${n > 1 ? `:${n}` : ""}`, `${name} · ${trigger.display}`, "crontab", trigger, "crontab -l",
      path && !existsSync(path) ? { installed: "absent" } : {}));
  }
  return out;
}
