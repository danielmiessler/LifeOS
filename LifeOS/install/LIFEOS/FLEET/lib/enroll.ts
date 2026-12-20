/**
 * Enrollment (ISA ISC-1, ISC-2, ISC-4). A machine joins the roster only after the security floor holds: our key logs
 * in, the server offers no password or keyboard-interactive login, the login user is not
 * root, and the principal marked it owned. Any failure writes nothing.
 * Root login by key is allowed; the password floor above still refuses any machine that offers a password.
 */
import { invariant } from "../../TOOLS/Invariant";
import type { InstallOutcome } from "./install";
import { checkMachine } from "./probe";
import { checkedLimits, loadRoster, loadState, saveRoster, saveState } from "./roster";
import type { Sink } from "./sink";
import type { Machine, MachineState, Transport } from "./types";

/** The three SSH questions the floor asks. The real one is plain ssh; tests answer them directly. */
export interface Floor {
  keyLogin(alias: string): Promise<{ ok: boolean; error?: string }>;
  /** The authentication methods the server offers once public-key auth is withheld. */
  offeredMethods(alias: string): Promise<string[] | null>;
}

const sshRun = async (argv: string[]) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = setTimeout(() => p.kill(), 20_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { out, err, code };
};
const BASE = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes"];

export const sshFloor: Floor = {
  async keyLogin(alias) {
    const r = await sshRun(["ssh", ...BASE, alias, "true"]);
    return r.code === 0 ? { ok: true } : { ok: false, error: r.err.trim().split("\n").pop() || `exit ${r.code}` };
  },
  async offeredMethods(alias) {
    const r = await sshRun(["ssh", ...BASE, "-o", "PubkeyAuthentication=no", "-o", "PreferredAuthentications=password,keyboard-interactive",
      "-o", "NumberOfPasswordPrompts=0", alias, "true"]);
    const m = r.err.match(/Permission denied \(([^)]*)\)/);
    return m ? m[1]!.split(",").map((x) => x.trim()).filter(Boolean) : null;
  },
};

/** ok only when the floor held and, where an installer ran, the official install came out complete (ISC-60, ISC-232):
 *  a machine that passed the floor stays enrolled either way, and `install` names each piece that is not current. */
export interface EnrollResult { ok: boolean; name: string; refused?: string[]; state?: MachineState; install?: InstallOutcome }

/** Every reason the floor refuses this alias; empty when it holds (ISC-1). */
export async function floorRefusals(alias: string, owned: boolean, floor: Floor): Promise<string[]> {
  const refused: string[] = [];
  if (!owned) refused.push("not marked owned (pass --owned for the principal's own hardware)");
  const key = await floor.keyLogin(alias);
  if (!key.ok) { refused.push(`key login failed: ${key.error}`); return refused; }
  const methods = await floor.offeredMethods(alias);
  if (methods === null) refused.push("could not read which logins the server offers");
  else if (methods.some((x) => x !== "publickey")) refused.push(`server offers ${methods.filter((x) => x !== "publickey").join(", ")} login; Fleet needs key-only SSH`);
  return refused;
}

export async function enroll(
  a: { name: string; ssh: string; owned: boolean; self?: boolean },
  o: { floor?: Floor; transport?: Transport; sink?: Sink; roster?: string; state?: string; fetcher?: typeof fetch; host?: (x: string) => string | null; now?: () => Date;
    /** Brings the new machine to the official install (lib/install.ts installMachine in "enroll" mode). `fleet enroll`
     *  always passes it; tests pass their own, since the real one installs software. */
    install?: (m: Machine) => Promise<InstallOutcome> } = {},
): Promise<EnrollResult> {
  invariant(/^[a-z0-9-]+$/.test(a.name), `machine name ${JSON.stringify(a.name)} is not a short lowercase label`);
  const roster = loadRoster(o.roster);
  // The self machine is the coordinator: no network login is involved, so the SSH floor has nothing to ask (ISC-52).
  const refused = a.self ? (a.owned ? [] : ["not marked owned (pass --owned for the principal's own hardware)"]) : await floorRefusals(a.ssh, a.owned, o.floor ?? sshFloor);
  if (a.self && roster.machines.some((m) => m.self && m.name !== a.name)) refused.push(`${roster.machines.find((m) => m.self)!.name} is already the self machine`);
  let state: MachineState | undefined;
  if (!refused.length) {
    const probeMachine: Machine = { name: a.name, ssh: a.self ? "local" : a.ssh, os: "macos", owned: true, enrolled: (o.now?.() ?? new Date()).toISOString(), ...(a.self ? { self: true as const } : {}) };
    state = await checkMachine(probeMachine, { transport: o.transport, deep: true, fetcher: o.fetcher, host: o.host });
    if (!state.reachable || !state.facts) refused.push(`hardware check failed: ${state.error ?? "no facts"}`);
    else if (state.facts.os === "unknown") refused.push("unknown OS");
    else if (state.facts.uid === 0) refused.push("the alias logs in as root; enroll through a non-root alias");
    else probeMachine.os = state.facts.os;
    if (!refused.length) {
      const previous = roster.machines.find((m) => m.name === a.name);
      if (previous) Object.assign(probeMachine, checkedLimits(previous), { runSize: previous.runSize, runCaps: previous.runCaps });
      const others = roster.machines.filter((m) => m.name !== a.name);
      invariant(a.self || !others.some((m) => m.ssh === a.ssh), `alias ${a.ssh} is already enrolled under another name`);
      saveRoster({ ...roster, machines: [...others, probeMachine].sort((x, y) => x.name.localeCompare(y.name)) }, o.roster);
      const prev = loadState(o.state);
      saveState({ at: state.at, machines: [...(prev?.machines ?? []).filter((m) => m.name !== a.name), state] }, o.state);
    }
  }
  const admitted = refused.length === 0;
  // The coordinator is the install's source, never its target, so the self machine gets no install run.
  const install = admitted && o.install && !a.self ? await o.install(loadRoster(o.roster).machines.find((m) => m.name === a.name)!) : undefined;
  if (install) state = loadState(o.state)?.machines.find((m) => m.name === a.name) ?? state;
  const ok = admitted && (!install || install.complete);
  o.sink?.write({
    what: admitted ? "enrolled" : "enroll-refused", severity: ok ? "info" : "medium",
    title: !admitted ? `Fleet refused to enroll ${a.name}` : ok ? `Fleet enrolled ${a.name}` : `Fleet enrolled ${a.name}; its install is incomplete`,
    summary: admitted
      ? `${a.name}: inference ${state!.capabilities.inference ? "yes" : "no"}, jobs ${state!.capabilities.jobs ? `${state!.capabilities.slots} slots` : "no"}${install ? `; install ${install.version} ${install.complete ? "complete" : `incomplete: ${install.pieces.filter((p) => p.outcome !== "current" && p.outcome !== "installed").map((p) => `${p.id} ${p.outcome}`).join(", ") || install.error}`}` : ""}`
      : refused.join("; "),
    dedupKey: `fleet:enroll:${a.name}:${admitted ? (ok ? "ok" : "incomplete") : refused.join("|")}`,
    meta: { machine: a.name, ok, inference: state?.capabilities.inference ?? null, jobs: state?.capabilities.jobs ?? null, installVersion: install?.version ?? null, installComplete: install?.complete ?? null },
  });
  return { ok, name: a.name, ...(admitted ? { state } : { refused }), ...(install ? { install } : {}) };
}

/** Takes a machine out of the roster and the state at once (ISC-4); the caller cleans its files. */
export function remove(name: string, o: { roster?: string; state?: string; sink?: Sink } = {}): Machine | null {
  const r = loadRoster(o.roster);
  const m = r.machines.find((x) => x.name === name) ?? null;
  if (!m) return null;
  saveRoster({ ...r, machines: r.machines.filter((x) => x.name !== name) }, o.roster);
  const s = loadState(o.state);
  if (s) saveState({ ...s, machines: s.machines.filter((x) => x.name !== name) }, o.state);
  o.sink?.write({ what: "removed", severity: "info", title: `Fleet removed ${name}`, summary: `${name} left the fleet`, dedupKey: `fleet:remove:${name}:${Date.now()}`, meta: { machine: name } });
  return m;
}
