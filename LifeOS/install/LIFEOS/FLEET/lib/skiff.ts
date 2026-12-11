/**
 * Fleet Skiff (Fleet ISA F12): throwaway Linux VMs launched from a fleet machine. Fleet is the ships
 * (real hardware and access to it); a skiff is the small boat a ship launches for one job and hauls back in.
 *
 * Every machine keeps one stopped base VM, `skiff-base`, started once with no host folders mounted. A run clones it
 * into a uniquely named skiff, runs one command inside, hands back the output and exit code, and strikes the skiff on
 * every exit path (the trap covers failure, interrupt and a dropped connection). Lima is the VM layer: Apple's
 * hypervisor on the Macs, QEMU/KVM on Linux, found on PATH or in ~/.local/bin.
 */
import { invariant } from "../../TOOLS/Invariant";
import { lifeosDir, loadState, runOn, transportFor } from "./roster";
import { beginUse } from "./use";
import type { Sink } from "./sink";
import type { FleetState } from "./types";

export const BASE = "skiff-base";
const SKIFF_RE = /^skiff-[a-z0-9]{4,24}$/;
const LIMA = `L="$(command -v limactl || echo "$HOME/.local/bin/limactl")"; [ -x "$L" ] || { echo "no limactl on this machine" >&2; exit 127; }`;

export const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The words after `--` as one shell command. A single word is taken as a shell line, as written (`-- "make && make test"`);
 * several words keep their boundaries, each one quoted, so `-- sh -c 'uname -m; nproc'` reaches the skiff as three arguments.
 */
export function commandFromArgv(parts: string[]): string {
  return parts.length === 1 ? parts[0]! : parts.map(shQuote).join(" ");
}

/** A short job label for the record and the Pulse page: the one given, else the command's program name. Never the
 *  command itself, which can carry arguments nobody meant to log. */
export function skiffLabel(command: string, given?: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
  if (given && clean(given)) return clean(given);
  const first = command.trim().replace(/^'|'$/g, "").split(/[\s';|&]+/)[0] ?? "";
  return clean(first.split("/").pop() ?? "") || "command";
}

/** When a skiff was launched, read back from its name (skiffName puts the launch time in base 36 before 4 random chars). */
export function launchedAt(name: string): number | null {
  const m = /^skiff-([a-z0-9]+)[a-z0-9]{4}$/.exec(name);
  if (!m || name === BASE) return null;
  const t = parseInt(m[1]!, 36);
  return Number.isFinite(t) && t > 1.6e12 && t < 4e12 ? t : null;
}

/** A unique, lowercase skiff name. */
export function skiffName(now = Date.now(), rand = Math.random()): string {
  const name = `skiff-${now.toString(36)}${Math.floor(rand * 36 ** 4).toString(36).padStart(4, "0")}`;
  invariant(SKIFF_RE.test(name), `skiff name ${name} breaks the pattern`);
  return name;
}

/** Creates the stopped base once; a machine that already has it is left alone. */
export function baseScript(o: { cpus: number; memoryGb: number; diskGb: number }): string {
  invariant([o.cpus, o.memoryGb, o.diskGb].every((n) => Number.isInteger(n) && n > 0), "base sizes must be positive integers");
  return `${LIMA}
if "$L" list -q 2>/dev/null | grep -qx ${BASE}; then echo "${BASE} already present"; exit 0; fi
"$L" start --tty=false --name=${BASE} --cpus=${o.cpus} --memory=${o.memoryGb} --disk=${o.diskGb} --mount-none template:ubuntu-24.04 >/dev/null 2>&1 || { echo "base start failed" >&2; exit 1; }
"$L" stop ${BASE} >/dev/null 2>&1
echo "${BASE} ready"`;
}

/** Clone, start, run, strike. The command runs under bash -lc inside the skiff; its exit code is the script's. The run's
 *  standard input reaches only the command (the cargo); the clone and start steps read nothing. */
export function runScript(name: string, command: string): string {
  invariant(SKIFF_RE.test(name), `refusing skiff name ${name}`);
  invariant(command.trim().length > 0, "a skiff run needs a command");
  return `${LIMA}
strike() { "$L" delete -f ${name} >/dev/null 2>&1; }
trap strike EXIT HUP INT TERM
"$L" list -q </dev/null 2>/dev/null | grep -qx ${BASE} || { echo "no ${BASE} on this machine: run fleet skiff base first" >&2; exit 3; }
"$L" clone --tty=false ${BASE} ${name} </dev/null >/dev/null 2>&1 || { echo "clone failed" >&2; exit 1; }
"$L" start --tty=false ${name} </dev/null >/dev/null 2>&1 || { echo "start failed" >&2; exit 1; }
"$L" shell ${name} -- bash -lc ${shQuote(command)}`;
}

export const listScript = () => `${LIMA}
"$L" list --format '{{.Name}} {{.Status}}' 2>/dev/null | grep '^skiff-' || true`;

/** Strikes every skiff on the machine; the base stays unless asked. */
export const strikeScript = (withBase = false) => `${LIMA}
for n in $("$L" list -q 2>/dev/null | grep '^skiff-'${withBase ? "" : ` | grep -vx ${BASE}`}); do "$L" delete -f "$n" >/dev/null 2>&1 && echo "struck $n"; done; true`;

type Machine = { name: string; ssh: string; self?: true };

/** The row a struck skiff leaves in Replay (ISC-84, ISC-87). */
export const strikeRow = (machine: string, skiff: string, label: string, exit: number, seconds: number) => ({
  what: "skiff-run", severity: (exit === 0 ? "info" : "low") as "info" | "low",
  title: `Skiff on ${machine} ${exit === 0 ? "finished" : `exited ${exit}`} in ${seconds} s`,
  summary: `Skiff ${skiff} on ${machine} ran ${label} and was struck.`,
  dedupKey: `skiff-run:${machine}:${skiff}`,
  meta: { machine, skiff, exit, seconds, label },
});
const viaBash = (script: string) => `bash -c ${shQuote(script)}`;

/** Why no new skiff or base may launch on this machine now (ISC-249): it is in trouble on its last check. Placement is by
 *  name, so a machine with no reading yet is not refused; its trouble is simply unknown. */
export function skiffRefusal(m: Machine, state: FleetState | null = loadState()): string | null {
  const t = state?.machines.find((x) => x.name === m.name)?.trouble;
  return t ? `${m.name} is in trouble (${t.detail}); no new skiff until fleet check reads it clear` : null;
}

export async function skiffRun(m: Machine, command: string, o: { sink?: Sink; timeoutMs?: number; name?: string; input?: Blob; label?: string; state?: FleetState | null } = {}) {
  const label = skiffLabel(command, o.label);
  // Every launcher goes through here, so the trouble gate is here (ISC-249): a refused run writes no launch row.
  const refused = skiffRefusal(m, o.state === undefined ? loadState() : o.state);
  if (refused) return { name: "", label, seconds: 0, code: 1, out: "", err: refused + "\n", refused: true as const };
  const name = o.name ?? skiffName();
  const t0 = Date.now();
  // The launch is its own row, so Pulse can draw a skiff that is still out with its label (ISC-87).
  o.sink?.write({
    what: "skiff-launch", severity: "info", title: `Skiff launched on ${m.name}: ${label}`,
    summary: `Skiff ${name} launched on ${m.name} for ${label}.`, dedupKey: `skiff-launch:${m.name}:${name}`,
    meta: { machine: m.name, skiff: name, label },
  });
  // Fleet ISA ISC-1121: the session that launched it sees the skiff on its own status line row while it is out.
  const endUse = beginUse({ root: lifeosDir(), host: m.name, kind: "skiff", label });
  let r: Awaited<ReturnType<typeof runOn>>;
  try { r = await runOn(transportFor(m), m, viaBash(runScript(name, command)), o.timeoutMs ?? 30 * 60_000, o.input); } finally { endUse(); }
  const seconds = Math.round((Date.now() - t0) / 1000);
  o.sink?.write(strikeRow(m.name, name, label, r.code, seconds));
  return { name, label, seconds, ...r };
}

export const skiffBase = async (m: Machine, o = { cpus: 4, memoryGb: 4, diskGb: 40 }, state: FleetState | null = loadState()) => {
  const refused = skiffRefusal(m, state);
  return refused ? { code: 1, out: "", err: refused + "\n", refused: true as const } : runOn(transportFor(m), m, viaBash(baseScript(o)), 20 * 60_000);
};
export const skiffList = (m: Machine) => runOn(transportFor(m), m, viaBash(listScript()), 60_000);
export const skiffStrike = (m: Machine, withBase = false) => runOn(transportFor(m), m, viaBash(strikeScript(withBase)), 5 * 60_000);
