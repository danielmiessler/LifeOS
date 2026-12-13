/**
 * SystemdUnits — a read-only view of the systemd user manager for Vigil's `services` and
 * `services_exit` adapters on Linux (local, ISC-72/73). macOS keeps reading launchd.
 *
 * A label is the launchd-style name (`com.lifeos.atlas`); its units are `<label>.service`, `.timer`
 * and `.path`. The legacy-named Pulse unit `com.pai.pulse` reports as `com.lifeos.pulse`, the label
 * the registry in Services.ts knows. Only units that EXIST here are returned, so a registry service
 * with no unit on this machine (the macOS menu-bar app, the deriver) never appears and never alerts.
 *
 * @version 1.0.0
 */

export interface Unit {
  id: string;
  label: string;
  kind: "service" | "timer" | "path";
  load: string;
  active: string;
  sub: string;
  result: string;
  type: string;
  mainStatus: number;
}
export type Runner = (argv: string[]) => { code: number; out: string };

export const LABEL_ALIASES: Record<string, string> = { "com.pai.pulse": "com.lifeos.pulse" };
const PATTERNS = ["com.lifeos.*", "lifeos-*", "com.pai.pulse.*"];
const PROPS = "Id,LoadState,ActiveState,SubState,Result,Type,ExecMainStatus";

export const defaultRunner: Runner = (argv) => {
  const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() };
};

/** `unit-id` to its label and kind, or null when it is not a service, timer or path unit. */
export function labelOf(id: string): { label: string; kind: Unit["kind"] } | null {
  const m = id.match(/^(.+)\.(service|timer|path)$/);
  if (!m) return null;
  return { label: LABEL_ALIASES[m[1]!] ?? m[1]!, kind: m[2] as Unit["kind"] };
}

/** Pure: parse `systemctl show -p ...` output, one blank-line separated block per unit. Units that are not found or masked are dropped. */
export function parseShow(out: string): Unit[] {
  const units: Unit[] = [];
  for (const block of out.split(/\n\s*\n/)) {
    const kv: Record<string, string> = {};
    for (const line of block.split("\n")) {
      const i = line.indexOf("=");
      if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const id = kv.Id;
    const named = id ? labelOf(id) : null;
    if (!id || !named) continue;
    if (kv.LoadState === "not-found" || kv.LoadState === "masked") continue;
    units.push({
      id, label: named.label, kind: named.kind, load: kv.LoadState ?? "", active: kv.ActiveState ?? "", sub: kv.SubState ?? "",
      result: kv.Result ?? "", type: kv.Type ?? "", mainStatus: Number(kv.ExecMainStatus ?? 0) || 0,
    });
  }
  return units;
}

/** Every service, timer and path unit of ours that exists in the user manager. A systemctl failure throws: it is never read as "all healthy". */
export function listUnits(run: Runner = defaultRunner): Unit[] {
  const list = run(["systemctl", "--user", "list-units", "--all", "--no-legend", "--plain", "--type=service,timer,path", ...PATTERNS]);
  if (list.code !== 0) throw new Error(`systemctl --user list-units exit ${list.code}`);
  const names = list.out.split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((n): n is string => !!n && labelOf(n) !== null);
  if (names.length === 0) return [];
  const show = run(["systemctl", "--user", "show", "--no-pager", "-p", PROPS, ...names]);
  if (show.code !== 0) throw new Error(`systemctl --user show exit ${show.code}`);
  return parseShow(show.out);
}

export interface Health {
  label: string;
  healthy: boolean;
  reason: string;
  /** a service unit of this label is active right now */
  running: boolean;
  /** 0 when the last run was clean, else the unit's exit status (1 when systemd gives none) */
  exit: number;
}

/**
 * Pure: one verdict per label.
 *  - any failed unit, or a service stuck in auto-restart, is unhealthy;
 *  - a timer or path unit must be active (it is waiting);
 *  - a service driven by a timer/path, or of Type=oneshot, may sit inactive after a clean run;
 *  - any other service (simple, notify, forking) must be active.
 */
export function healthByLabel(units: Unit[]): Health[] {
  const groups = new Map<string, Unit[]>();
  for (const u of units) groups.set(u.label, [...(groups.get(u.label) ?? []), u]);
  const out: Health[] = [];
  for (const [label, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const driven = group.some((u) => u.kind === "timer" || u.kind === "path");
    let reason = "";
    for (const u of group) {
      if (u.active === "failed") { reason = `${u.id} failed${u.result ? ` (${u.result})` : ""}`; break; }
      if (u.sub === "auto-restart") { reason = `${u.id} is restarting after a failure`; break; }
      if (u.kind !== "service") {
        if (u.active !== "active") { reason = `${u.id} is ${u.active}/${u.sub}, not waiting`; break; }
        continue;
      }
      const mayRest = driven || u.type === "oneshot";
      const ok = u.active === "active" || u.active === "activating" || (mayRest && u.active === "inactive" && (u.result === "success" || u.result === ""));
      if (!ok) { reason = `${u.id} is ${u.active}/${u.sub}${u.result ? `, last result ${u.result}` : ""}`; break; }
    }
    const services = group.filter((u) => u.kind === "service");
    const bad = services.find((u) => u.active === "failed" || (u.result !== "" && u.result !== "success"));
    out.push({
      label, healthy: reason === "", reason,
      running: services.some((u) => u.active === "active"),
      exit: bad ? (bad.mainStatus !== 0 ? bad.mainStatus : 1) : 0,
    });
  }
  return out;
}

/** Where to look, for an event's summary. */
export const lookHint = (label: string, linux = process.platform === "linux"): string =>
  linux ? `systemctl --user status '${label === "com.lifeos.pulse" ? "com.pai.pulse" : label}*'` : `launchctl print gui/$(id -u)/${label}`;

/* ── Inventory view (local, ISC-85): what the Workflows and Running pages read where macOS would read launchd ── */

export interface SchedView {
  /** "schedule" when a timer drives it, "daemon" for a long-running service, else "on-demand". */
  kind: "schedule" | "daemon" | "on-demand";
  expr: string | null;
  display: string;
  periodMinutes: number | null;
}
export interface LabelView extends SchedView {
  label: string;
  /** main pid of a running service, else null */
  pid: number | null;
  /** launchd-style last status: 0 when healthy, else the unit's exit status */
  exit: number;
  healthy: boolean;
}

/** Pure: systemd span text ("1h", "2min", "1h 30min", "45s") to seconds, or null when it is not understood. */
export function spanSeconds(text: string): number | null {
  const units: Record<string, number> = { us: 1e-6, ms: 1e-3, s: 1, sec: 1, min: 60, m: 60, h: 3600, hr: 3600, d: 86400, w: 604800 };
  let total = 0, any = false;
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
    const f = units[m[2]!];
    if (f === undefined) return null;
    total += Number(m[1]) * f; any = true;
  }
  return any ? total : null;
}

/** Pure: the repeating interval and the calendar expressions out of `systemctl show -p TimersMonotonic -p TimersCalendar`. */
export function parseTimers(out: string): { everyS: number | null; calendar: string[] } {
  let everyS: number | null = null;
  const calendar: string[] = [];
  for (const m of out.matchAll(/OnUnitActiveUSec=([^;}]+?)\s*[;}]/g)) { const s = spanSeconds(m[1]!); if (s !== null && (everyS === null || s < everyS)) everyS = s; }
  for (const m of out.matchAll(/OnCalendar=([^;}]+?)\s*[;}]/g)) calendar.push(m[1]!.trim());
  return { everyS, calendar };
}

const everyText = (s: number): string => (s < 60 ? `every ${Math.round(s)}s` : s % 3600 === 0 ? (s === 3600 ? "every hour" : `every ${s / 3600}h`) : s % 60 === 0 ? `every ${s / 60}m` : `every ${Math.round(s / 60)}m`);

/** Pure: how a label is triggered. A repeating interval wins over a calendar line; a path unit alone is on-demand. */
export function schedOf(group: Unit[], timers: { everyS: number | null; calendar: string[] }): SchedView {
  if (group.some((u) => u.kind === "timer")) {
    if (timers.everyS !== null) return { kind: "schedule", expr: `${timers.everyS}s`, display: everyText(timers.everyS), periodMinutes: timers.everyS / 60 };
    if (timers.calendar.length > 0) return { kind: "schedule", expr: timers.calendar[0]!, display: timers.calendar[0]!, periodMinutes: null };
    return { kind: "schedule", expr: null, display: "on a timer", periodMinutes: null };
  }
  if (group.some((u) => u.kind === "path")) return { kind: "on-demand", expr: null, display: "when files change", periodMinutes: null };
  const svc = group.find((u) => u.kind === "service");
  if (svc && svc.type !== "oneshot") return { kind: "daemon", expr: null, display: "always on", periodMinutes: null };
  return { kind: "on-demand", expr: null, display: "on demand", periodMinutes: null };
}

/** Every label of ours that has a unit here, with its trigger, pid and health. A systemctl failure throws. */
export function viewByLabel(run: Runner = defaultRunner): LabelView[] {
  const units = listUnits(run);
  const health = new Map(healthByLabel(units).map((h) => [h.label, h]));
  const groups = new Map<string, Unit[]>();
  for (const u of units) groups.set(u.label, [...(groups.get(u.label) ?? []), u]);
  const svcIds = units.filter((u) => u.kind === "service" && u.active === "active").map((u) => u.id);
  const pids = new Map<string, number>();
  if (svcIds.length > 0) {
    const r = run(["systemctl", "--user", "show", "--no-pager", "-p", "Id,MainPID", ...svcIds]);
    if (r.code === 0) for (const block of r.out.split(/\n\s*\n/)) {
      const id = block.match(/^Id=(.+)$/m)?.[1], pid = Number(block.match(/^MainPID=(\d+)$/m)?.[1]);
      if (id && pid > 0) pids.set(labelOf(id)?.label ?? id, pid);
    }
  }
  const out: LabelView[] = [];
  for (const [label, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const timers = group.filter((u) => u.kind === "timer").map((u) => u.id);
    const t = timers.length ? run(["systemctl", "--user", "show", "--no-pager", "-p", "TimersMonotonic,TimersCalendar", ...timers]) : null;
    const h = health.get(label);
    out.push({ label, ...schedOf(group, t && t.code === 0 ? parseTimers(t.out) : { everyS: null, calendar: [] }), pid: pids.get(label) ?? null, exit: h?.exit ?? 0, healthy: h?.healthy ?? true });
  }
  return out;
}

/** `launchctl list` in its own format (header, then pid, status, label per line), so readers written for launchd work unchanged. */
export function launchctlListText(views: LabelView[]): string {
  return ["PID\tStatus\tLabel", ...views.map((v) => `${v.pid ?? "-"}\t${v.exit}\t${v.label}`)].join("\n") + "\n";
}
