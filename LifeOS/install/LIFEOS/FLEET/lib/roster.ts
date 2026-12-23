/**
 * The roster and the check state. Set maxLoad, maxMemoryPct and maxLoadAgeSec
 * in USER/CONFIG/fleet.json for the fleet or override each independently on a machines[] row.
 * Defaults are cores minus two (five-minute average), 75% memory and 180 seconds between load readings.
 * Admission caps maxLoad at twice the core count and requires maxMemoryPct below 100.
 * Fleet reaches each machine through the principal's own SSH aliases.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { lifeosDirFor } from "../../TOOLS/Paths";
import { assertFits, checkedCaps, checkedSize, type RunSize } from "./run-caps";
import type { AdmissionLimits, FleetState, Machine, Preference, Roster, Transport } from "./types";

/** The placement preferences `fleet prefer` writes (ISC-263); normal is the absence of one. */
export const PREFERENCES: readonly Preference[] = ["prefer", "less", "manual"];

export const lifeosDir = (env: NodeJS.ProcessEnv = process.env): string => env.LIFEOS_DIR ?? lifeosDirFor(env, homedir());
export const rosterFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_ROSTER ?? join(lifeosDir(env), "USER", "CONFIG", "fleet.json");
export const stateFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_STATE ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "check.json");

const NAME = /^[a-z0-9-]+$/;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function checkedLimits({ maxLoad, maxMemoryPct, maxLoadAgeSec }: Partial<Record<keyof AdmissionLimits, unknown>>): AdmissionLimits {
  const limits: AdmissionLimits = {};
  if (maxLoad !== undefined) {
    invariant(typeof maxLoad === "number" && Number.isFinite(maxLoad) && maxLoad >= 0, "maxLoad must be a nonnegative number");
    limits.maxLoad = maxLoad;
  }
  if (maxMemoryPct !== undefined) {
    invariant(typeof maxMemoryPct === "number" && maxMemoryPct >= 0 && maxMemoryPct < 100, "maxMemoryPct must be at least 0 and below 100");
    limits.maxMemoryPct = maxMemoryPct;
  }
  if (maxLoadAgeSec !== undefined) {
    invariant(typeof maxLoadAgeSec === "number" && Number.isSafeInteger(maxLoadAgeSec) && maxLoadAgeSec > 0, "maxLoadAgeSec must be a positive integer");
    limits.maxLoadAgeSec = maxLoadAgeSec;
  }
  return limits;
}

export function workerCount(value: unknown) {
  invariant(typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 65536,
    "checkWorkers and checkBudget must be positive integers up to 65536");
  return value;
}

export function configKeys(value: object, allowed: string[], label: string) {
  for (const key of Object.keys(value))
    invariant(allowed.includes(key) || key.startsWith("_why"), `${label} has unknown key ${key}`);
}

const commonKeys = ["maxLoad", "maxMemoryPct", "maxLoadAgeSec", "runSize"];
const machineKeys = [...commonKeys, "name", "ssh", "os", "owned", "enrolled", "self", "prefer", "checkWorkers", "checkBudget", "runCaps"];
const rosterKeys = [...commonKeys, "machines", "autoCatchUp", "transcriptDir", "exclude", "aliases"];

function validMachine(m: Record<string, unknown>, fleetSize?: RunSize): Machine {
  configKeys(m, machineKeys, "fleet.json machine");
  invariant(typeof m.name === "string" && NAME.test(m.name), `machine name ${JSON.stringify(m.name)} is not a short lowercase label`);
  invariant(typeof m.ssh === "string" && ALIAS.test(m.ssh), `machine ${m.name} names no plain ssh alias`);
  invariant(m.os === "macos" || m.os === "linux", `machine ${m.name} has os ${String(m.os)}; Fleet knows macos and linux`);
  invariant(m.owned === true, `machine ${m.name} is not marked owned: true; Fleet runs only on the principal's own hardware`);
  invariant(typeof m.enrolled === "string" && !Number.isNaN(Date.parse(m.enrolled)), `machine ${m.name} has no enrollment time`);
  invariant(m.self === undefined || m.self === true, `machine ${m.name} has self ${String(m.self)}; it is true or absent`);
  invariant(m.prefer === undefined || PREFERENCES.includes(m.prefer as Preference), `machine ${m.name} has prefer ${String(m.prefer)}; it is prefer, less, manual or absent`);
  const runSize = m.runSize === undefined ? undefined : checkedSize(m.runSize);
  const runCaps = m.runCaps === undefined ? undefined : checkedCaps(m.runCaps);
  const reservation = runSize ?? fleetSize;
  if (runCaps && reservation) assertFits(reservation, runCaps, `machine ${m.name}`);
  return { name: m.name, ssh: m.ssh, os: m.os, owned: true, enrolled: m.enrolled, ...checkedLimits(m),
    ...(m.checkWorkers === undefined ? {} : { checkWorkers: workerCount(m.checkWorkers) }),
    ...(m.checkBudget === undefined ? {} : { checkBudget: workerCount(m.checkBudget) }),
    ...(runSize && { runSize }), ...(runCaps && { runCaps }), ...(m.self ? { self: true as const } : {}), ...(m.prefer ? { prefer: m.prefer as Preference } : {}) };
}

function exclusions(value: unknown): string[] | undefined {
  if (value === undefined) return;
  invariant(Array.isArray(value) && value.every(name => typeof name === "string" && NAME.test(name)), "exclude must be a list of Fleet machine names");
  return [...new Set(value)];
}

function transcriptSetting(value: unknown): Pick<Roster, "transcriptDir"> {
  if (value === undefined) return {};
  invariant(typeof value === "string" && value.trim().length > 0, "transcriptDir must be a nonempty path");
  return { transcriptDir: value };
}

function catchUpSetting(value: unknown): Pick<Roster, "autoCatchUp"> {
  if (value === undefined) return {};
  invariant(typeof value === "boolean", "autoCatchUp must be a boolean");
  return { autoCatchUp: value };
}

/** The roster, or an empty one when no file exists yet. */
export function loadRoster(path = rosterFile()): Roster {
  if (!existsSync(path)) return { machines: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  configKeys(raw, rosterKeys, "fleet.json");
  invariant(Array.isArray(raw.machines), `${path} has no machines list`);
  const names = new Set<string>();
  const runSize = raw.runSize === undefined ? undefined : checkedSize(raw.runSize);
  const machines = raw.machines.map((m) => {
    const v = validMachine(m as Record<string, unknown>, runSize);
    invariant(!names.has(v.name), `machine ${v.name} is listed twice`);
    names.add(v.name);
    return v;
  });
  invariant(machines.filter((m) => m.self).length <= 1, `${path} lists more than one self machine; only the coordinator is self (ISC-52)`);
  const aliases = raw.aliases && typeof raw.aliases === "object" ? raw.aliases as Record<string, string> : undefined;
  const exclude = exclusions(raw.exclude);
  return { machines, ...(runSize && { runSize }), ...checkedLimits(raw), ...catchUpSetting(raw.autoCatchUp), ...transcriptSetting(raw.transcriptDir), ...(exclude ? { exclude } : {}), ...(aliases ? { aliases } : {}) };
}

/**
 * The roster with one machine's placement preference set (ISC-263), or why not: an unknown machine or level, or a
 * level other than normal on the desk machine, which auto placement never sends runs. Pure.
 */
export function setPreference(r: Roster, name: string, level: string | undefined): { ok: true; roster: Roster } | { ok: false; code: 1 | 2; why: string } {
  const m = r.machines.find((x) => x.name === name);
  if (!m) return { ok: false, code: 1, why: `${name} is not enrolled` };
  if (!level || !["prefer", "normal", "less", "manual"].includes(level)) return { ok: false, code: 2, why: "usage: fleet prefer <name> prefer|normal|less|manual" };
  if (m.self && level !== "normal") return { ok: false, code: 1, why: `${name} is this machine; auto placement never sends it runs, so it takes no preference` };
  const machines = r.machines.map((x) => {
    if (x.name !== name) return x;
    const { prefer: _old, ...rest } = x;
    return level === "normal" ? rest : { ...rest, prefer: level as Preference };
  });
  return { ok: true, roster: { ...r, machines } };
}

/** Atomic write: a reader never sees half a roster. Only Fleet's own commands call this (ISC-2). */
export function saveRoster(r: Roster, path = rosterFile()): void {
  const names = new Set<string>();
  configKeys(r, rosterKeys, "fleet.json");
  const runSize = r.runSize === undefined ? undefined : checkedSize(r.runSize);
  for (const m of r.machines) { validMachine(m as unknown as Record<string, unknown>, runSize); invariant(!names.has(m.name), `machine ${m.name} twice`); names.add(m.name); }
  invariant(r.machines.filter((m) => m.self).length <= 1, "more than one self machine; only the coordinator is self (ISC-52)");
  const previous = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const extra = (raw: object, keys: string[]) => Object.fromEntries(Object.entries(raw).filter(([k]) => !keys.includes(k)));
  const byName = new Map<string, Machine>((previous.machines ?? []).map((m: Machine) => [m.name, m]));
  const machines = r.machines.map(m => ({ ...extra(byName.get(m.name) ?? {}, machineKeys), ...m }));
  writeAtomic(path, JSON.stringify({
    ...extra(previous, rosterKeys), ...r, machines, runSize, ...checkedLimits(r), ...catchUpSetting(r.autoCatchUp),
    ...transcriptSetting(r.transcriptDir), exclude: exclusions(r.exclude),
  }, null, 2) + "\n");
}

export function loadState(path = stateFile()): FleetState | null {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf8")) as FleetState; } catch { return null; }
}

export function saveState(s: FleetState, path = stateFile()): void {
  writeAtomic(path, JSON.stringify(s, null, 2) + "\n");
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

// ── transport ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Plain ssh with the principal's alias: key auth only, no prompts, no forwarding. */
export const sshTransport: Transport = (m, command) => ({
  argv: ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4",
    "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes", m.ssh, command],
});

/** The coordinator itself: the command runs here through sh, with no SSH and no Remote Login (ISC-52). */
export const localTransport: Transport = (_m, command) => ({ argv: ["/bin/sh", "-c", command] });

/** How Fleet reaches a machine when no transport is given: locally for the self machine, plain ssh for every other. */
export const transportFor = (m: { self?: true }): Transport => (m.self ? localTransport : sshTransport);

/** Runs one command on a machine and collects its output, killing it at the timeout. */
/** Runs a command on a machine. `input`, when given, is the command's standard input (a skiff's cargo); otherwise it reads nothing. */
export async function runOn(transport: Transport, m: { name: string; ssh: string }, command: string, timeoutMs = 30_000, input?: Blob): Promise<{ code: number; out: string; err: string }> {
  const { argv, env } = transport(m, command);
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: input ?? "ignore", env: { ...process.env, ...env } });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, out, err };
}

/** The address an alias resolves to, read from the principal's own SSH config (never stored by Fleet). */
export function sshHost(alias: string): string | null {
  const r = Bun.spawnSync(["ssh", "-G", alias], { stdout: "pipe", stderr: "ignore" });
  if (r.exitCode !== 0) return null;
  const line = r.stdout.toString().split("\n").find((l) => l.startsWith("hostname "));
  return line ? line.slice(9).trim() : null;
}
