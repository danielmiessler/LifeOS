/**
 * Workflows inventory source for Linux: LifeOS's own systemd --user units, read the way
 * launchd.ts reads com.lifeos.* plists on macOS. Off macOS a registry service keeps its systemd units (Services.ts
 * movedToWorkflow), named `<label>.timer`, `.path` or `.service` by TOOLS/lib/SystemdUser.ts. Only com.lifeos.* labels
 * enter the inventory. Unit files supply details for installations on disk, the user manager reports units from
 * other locations, and the registry says which services are declared.
 *
 * public PR #2870, @MatiasBarboza (reference, rewritten here); public issue #2845, @selinium
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { allServices, type Svc } from "../../TOOLS/Services.ts";
import type { LabelView } from "../../TOOLS/lib/SystemdUnits.ts";
import { card, cronTrigger, emptyEvidence, everySeconds, record, scriptName, step } from "./shared.ts";
import type { Evidence, Trigger, WorkflowRecord } from "../types.ts";

/** A unit file LifeOS writes. Strict, so a file named like a flag or a path never reaches systemctl. */
export const UNIT_RE = /^com\.lifeos\.[A-Za-z0-9][A-Za-z0-9._-]*\.(timer|path|service)$/;
const PROPS = "Id,ActiveState,UnitFileState,LastTriggerUSec,Result";

/** The LifeOS unit files in `dir`, sorted; none when it does not exist. */
export function unitFiles(dir: string): string[] {
  if (!dir || !existsSync(dir)) return [];
  try { return readdirSync(dir).filter(f => UNIT_RE.test(f)).sort(); } catch { return []; }
}

/**
 * `systemctl --user show` for these units, or "" when it cannot be read. `--timestamp=unix` prints `@<epoch>` in every
 * zone (systemd 251+); older systemd refuses it, so `utc` (248+) is the fallback.
 */
export function systemctlShow(units: string[]): string {
  if (!units.length || units.some(u => !UNIT_RE.test(u))) return "";
  // A non-interactive shell often lacks XDG_RUNTIME_DIR, without which the user bus is unreachable (as realSystemctl).
  const env: Record<string, string | undefined> = { ...process.env };
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  if (!env.XDG_RUNTIME_DIR && uid >= 0 && existsSync(`/run/user/${uid}`)) env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  for (const stamp of ["unix", "utc"]) {
    try {
      const p = Bun.spawnSync(["systemctl", "--user", "show", `--timestamp=${stamp}`, "-p", PROPS, "--", ...units], { stdout: "pipe", stderr: "pipe", env });
      if (p.exitCode === 0) return p.stdout.toString();
    } catch { return ""; /* No systemctl at all: a failed live-state probe leaves an empty listing. */ }
  }
  return "";
}

/** `systemctl show` output: one blank-line-separated block per unit, keyed by Id. */
export function parseShow(text: string): Map<string, Record<string, string>> {
  const out = new Map<string, Record<string, string>>();
  for (const block of text.split(/\n\s*\n/)) {
    const fields: Record<string, string> = {};
    for (const line of block.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    if (fields.Id) out.set(fields.Id, fields);
  }
  return out;
}

/** LastTriggerUSec as ISO: `@<epoch>` (--timestamp=unix) or `<Day> YYYY-MM-DD HH:MM:SS[.us] UTC` (--timestamp=utc). */
export function lastTriggerIso(value: string | undefined): string | null {
  const unix = /^@(\d+)(?:\.\d+)?$/.exec(value ?? "");
  if (unix) return Number(unix[1]) > 0 ? new Date(Number(unix[1]) * 1000).toISOString() : null;
  const utc = /^\w{3} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? UTC$/.exec(value ?? "");
  if (!utc) return null;
  const at = Date.parse(`${utc[1]}T${utc[2]}Z`);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** The `Key=value` entries of one section of a unit file; the first of a repeated key wins. */
function section(text: string, name: string): Record<string, string> {
  const out: Record<string, string> = {};
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) { inside = line === `[${name}]`; continue; }
    const eq = line.indexOf("=");
    if (inside && eq > 0 && !(line.slice(0, eq).trim() in out)) out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  return out;
}

const SPAN: Record<string, number> = { s: 1, sec: 1, second: 1, seconds: 1, m: 60, min: 60, minute: 60, minutes: 60, h: 3600, hr: 3600, hour: 3600, hours: 3600, d: 86400, day: 86400, days: 86400, w: 604800, week: 604800, weeks: 604800 };
/** A systemd time span (`900s`, `15min`, `1h 30min`, bare seconds) in seconds, or null. */
function spanSeconds(value: string): number | null {
  const parts = value.trim().split(/\s+(?=\d)/);
  let total = 0;
  for (const part of parts) {
    const m = /^(\d+)\s*([a-z]*)$/.exec(part);
    if (!m || (m[2] && !(m[2] in SPAN))) return null;
    total += Number(m[1]) * (m[2] ? SPAN[m[2]] : 1);
  }
  return total > 0 ? total : null;
}

const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
/** A .timer file's trigger: OnUnitActiveSec as an interval (as launchd StartInterval), else OnCalendar as cron. */
export function timerTrigger(text: string): Trigger {
  const t = section(text, "Timer");
  const seconds = t.OnUnitActiveSec ? spanSeconds(t.OnUnitActiveSec) : null;
  if (seconds) return { kind: "schedule", expr: `${seconds}s`, display: everySeconds(seconds), periodMinutes: seconds / 60 };
  const calendar = t.OnCalendar;
  if (!calendar) return { kind: "on-demand", expr: null, display: "on demand", periodMinutes: null };
  const named: Record<string, string> = { hourly: "0 * * * *", daily: "0 0 * * *", weekly: "0 0 * * 1" };
  if (named[calendar]) return cronTrigger(named[calendar]);
  const m = /^(?:(Sun|Mon|Tue|Wed|Thu|Fri|Sat) )?\*-\*-\* (\d{1,2}):(\d{2})(?::\d{2})?$/.exec(calendar);
  if (m) return cronTrigger(`${Number(m[3])} ${Number(m[2])} * * ${m[1] ? DOW[m[1]] : "*"}`);
  return { kind: "schedule", expr: calendar.slice(0, 200), display: calendar.slice(0, 200), periodMinutes: null };
}

type Kind = "timer" | "path" | "service";
export function collectSystemd(dir: string, showText: string, shown: (path: string) => string, error: (source: string, message: string) => void, registry: Svc[] = allServices(), declined = new Set<string>(), systemdView: readonly LabelView[] = []): WorkflowRecord[] {
  const units = new Map<string, Partial<Record<Kind, string>>>();
  for (const file of unitFiles(dir)) {
    const m = UNIT_RE.exec(file)!;
    const label = file.slice(0, -(m[1].length + 1));
    units.set(label, { ...units.get(label), [m[1]]: join(dir, file) });
  }
  const read = (path: string | undefined): string => {
    if (!path) return "";
    try { return readFileSync(path, "utf8"); } catch (e) { error(shown(path), String(e)); return ""; }
  };
  const show = parseShow(showText);
  const live = new Map(systemdView.filter(unit => unit.label.startsWith("com.lifeos.")).map(unit => [unit.label, unit]));
  const rows = new Map(registry.filter(s => s.label.startsWith("com.lifeos.")).map(s => [s.label, s]));
  const records: WorkflowRecord[] = [];
  for (const label of new Set([...rows.keys(), ...units.keys(), ...live.keys()])) {
    const svc = rows.get(label), files = units.get(label) ?? {}, unit = live.get(label);
    // The unit that gets enabled, as SystemdUser primaryUnit picks it: the timer or path when there is one, else the service.
    const kind: Kind | undefined = files.timer ? "timer" : files.path ? "path" : files.service ? "service" : undefined;
    const primary = kind ? files[kind] : undefined;
    const service = read(files.service);
    let trigger: Trigger = { kind: "on-demand", expr: null, display: "on demand", periodMinutes: null };
    if (kind === "timer") trigger = timerTrigger(read(primary));
    else if (kind === "path") trigger = { kind: "on-demand", expr: null, display: "when a watched path changes", periodMinutes: null };
    else if (/^Restart=always$/m.test(service)) trigger = { kind: "daemon", expr: null, display: "always on", periodMinutes: null };
    else if (!primary && unit) trigger = { kind: unit.kind, expr: unit.expr, display: unit.display, periodMinutes: unit.periodMinutes };
    const state = kind ? show.get(`${label}.${kind}`) : undefined, ran = show.get(`${label}.service`);
    const loaded = state ? state.ActiveState === "active" : !!unit;
    const installed = loaded ? "loaded" : primary ? "on-disk" : "absent";
    let lastStatus: Evidence["lastStatus"] = "unknown";
    if (ran?.Result) lastStatus = ran.Result === "success" ? "ok" : "error";
    else if (unit) lastStatus = unit.healthy ? "ok" : "error";
    const exec = section(service, "Service"), out = /^append:(.+)$/.exec(exec.StandardOutput ?? "")?.[1];
    const source = primary ? shown(primary) : null;
    records.push(record("systemd", label, svc?.title ?? label.replace(/^com\.lifeos\./, ""), svc?.category ?? "unregistered", trigger,
      source ?? (unit ? "systemd --user" : shown(dir)), { declared: !!svc, installed,
        // A disabled unit does not fire, so it is not held to its schedule.
        enabled: (!declined.has(label) || installed !== "absent") && state?.UnitFileState !== "disabled",
        evidence: { ...emptyEvidence(), kind: "systemd-result", lastRunAt: kind === "timer" ? lastTriggerIso(state?.LastTriggerUSec) : null, lastStatus, source },
        card: card({ purpose: svc?.purpose, steps: exec.ExecStart ? [step(scriptName(exec.ExecStart))] : [], destination: out ? shown(out) : null }) }));
  }
  return records;
}
