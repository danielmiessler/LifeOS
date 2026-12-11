/**
 * The roster and the check state (ISA ISC-2, ISC-3, ISC-4). The roster is one USER file written only through
 * `fleet enroll`, `fleet update` and `fleet remove`; the check state is a derived file the check rewrites. Fleet's code
 * holds no host name, address or user name: every machine is reached through the principal's own SSH aliases.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { lifeosDirFor } from "../../TOOLS/Paths";
import type { FleetState, Machine, Preference, Roster, Transport } from "./types";

/** The placement preferences `fleet prefer` writes (ISC-263); normal is the absence of one. */
export const PREFERENCES: readonly Preference[] = ["prefer", "less", "manual"];

export const lifeosDir = (env: NodeJS.ProcessEnv = process.env): string => env.LIFEOS_DIR ?? lifeosDirFor(env, homedir());
export const rosterFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_ROSTER ?? join(lifeosDir(env), "USER", "CONFIG", "fleet.json");
export const stateFile = (env: NodeJS.ProcessEnv = process.env): string => env.FLEET_STATE ?? join(lifeosDir(env), "MEMORY", "STATE", "fleet", "check.json");

const NAME = /^[a-z0-9-]+$/;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validMachine(m: Record<string, unknown>): Machine {
  invariant(typeof m.name === "string" && NAME.test(m.name), `machine name ${JSON.stringify(m.name)} is not a short lowercase label`);
  invariant(typeof m.ssh === "string" && ALIAS.test(m.ssh), `machine ${m.name} names no plain ssh alias`);
  invariant(m.os === "macos" || m.os === "linux", `machine ${m.name} has os ${String(m.os)}; Fleet knows macos and linux`);
  invariant(m.owned === true, `machine ${m.name} is not marked owned: true; Fleet runs only on the principal's own hardware`);
  invariant(typeof m.enrolled === "string" && !Number.isNaN(Date.parse(m.enrolled)), `machine ${m.name} has no enrollment time`);
  invariant(m.self === undefined || m.self === true, `machine ${m.name} has self ${String(m.self)}; it is true or absent`);
  invariant(m.prefer === undefined || PREFERENCES.includes(m.prefer as Preference), `machine ${m.name} has prefer ${String(m.prefer)}; it is prefer, less, manual or absent`);
  return { name: m.name, ssh: m.ssh, os: m.os, owned: true, enrolled: m.enrolled, ...(m.self ? { self: true as const } : {}), ...(m.prefer ? { prefer: m.prefer as Preference } : {}) };
}

/** The roster, or an empty one when no file exists yet. */
export function loadRoster(path = rosterFile()): Roster {
  if (!existsSync(path)) return { machines: [] };
  const raw = JSON.parse(readFileSync(path, "utf8")) as { machines?: unknown; aliases?: unknown };
  invariant(Array.isArray(raw.machines), `${path} has no machines list`);
  const names = new Set<string>();
  const machines = raw.machines.map((m) => {
    const v = validMachine(m as Record<string, unknown>);
    invariant(!names.has(v.name), `machine ${v.name} is listed twice`);
    names.add(v.name);
    return v;
  });
  invariant(machines.filter((m) => m.self).length <= 1, `${path} lists more than one self machine; only the coordinator is self (ISC-52)`);
  const aliases = raw.aliases && typeof raw.aliases === "object" ? raw.aliases as Record<string, string> : undefined;
  return { machines, ...(aliases ? { aliases } : {}) };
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
  for (const m of r.machines) { validMachine(m as unknown as Record<string, unknown>); invariant(!names.has(m.name), `machine ${m.name} twice`); names.add(m.name); }
  invariant(r.machines.filter((m) => m.self).length <= 1, "more than one self machine; only the coordinator is self (ISC-52)");
  writeAtomic(path, JSON.stringify({ machines: r.machines, ...(r.aliases ? { aliases: r.aliases } : {}) }, null, 2) + "\n");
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
