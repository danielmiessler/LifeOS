import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { tryKernelLock } from "../../TOOLS/lib/KernelLockHandle";
import { compareVersions, VERSION_RE } from "../../TOOLS/Version";
import { describeInstall, installMachine, shortfalls } from "./install";
import { FLEET_INSTALL_VERSION } from "./manifest";
import { loadState, stateFile } from "./roster";
import type { ReplaySink } from "./sink";
import type { Machine, MachineState, Roster, Transport } from "./types";

const recorded = (machine: MachineState) => machine.install ? machine.install.recorded : machine.facts?.install?.record;

function current(machine: MachineState): boolean {
  const version = recorded(machine)?.version;
  return !!version && VERSION_RE.test(version) && compareVersions(version, FLEET_INSTALL_VERSION) >= 0;
}

export function catchUpTarget(roster: Roster, machine?: MachineState): Machine | undefined {
  // A null record means never installed. Older probes without manifest readings give no version evidence.
  if (roster.autoCatchUp === false || !machine || machine.self || recorded(machine) === undefined || current(machine)) return;
  return roster.machines.find(row => row.name === machine.name && !row.self);
}

function recordOutcome(sink: ReplaySink | undefined, machine: string, complete: boolean, summary: string) {
  const meta = { machine, version: FLEET_INSTALL_VERSION, complete, mode: "placement" };
  if (sink) {
    const refused = sink.refused;
    try {
      sink.write({ what: "install", severity: complete ? "info" : "medium",
        title: `Fleet placement install: ${machine}`, summary, dedupKey: `fleet-install:${machine}:${FLEET_INSTALL_VERSION}:${complete}`, meta });
      if (sink.refused === refused) return;
    } catch { /* Keep the outcome beside the check state when Replay is unavailable. */ }
  }
  const line = JSON.stringify({ at: new Date().toISOString(), ...meta, summary: summary.slice(0, 1000) });
  try { appendFileSync(stateFile() + ".installs.jsonl", line + "\n", { mode: 0o600 }); }
  catch { console.error(line); }
}

const RETRY_MS = 30 * 60_000;
const failedFile = () => `${stateFile()}.catchup-failed.json`;
type Failed = Record<string, { version: string; reason: string; at: number }>;
function readFailed(): Failed {
  try { return JSON.parse(readFileSync(failedFile(), "utf8")) as Failed; } catch { return {}; }
}
function noteFailed(machine: string, reason: string | null) {
  const all = readFailed();
  if (reason) all[machine] = { version: FLEET_INSTALL_VERSION, reason, at: Date.now() };
  else delete all[machine];
  try { writeFileSync(failedFile(), JSON.stringify(all), { mode: 0o600 }); } catch { /* the next attempt retries the install */ }
}

/** Only the selected box is locked. A competing placement can immediately try another box. */
export async function catchUp(row: Machine, transport?: Transport): Promise<string | null> {
  const sink = await import("./sink").then(({ ReplaySink }) => new ReplaySink()).catch(() => undefined);
  // A box that cannot finish this version is skipped without remote calls until the retry window passes.
  const prior = readFailed()[row.name];
  if (prior && prior.version === FLEET_INSTALL_VERSION && Date.now() - prior.at < RETRY_MS) return prior.reason;
  const refuse = (detail: string, remember = true) => {
    const reason = `cannot complete install ${FLEET_INSTALL_VERSION}: ${detail}`;
    recordOutcome(sink, row.name, false, `${row.name} ${reason}`);
    if (remember) noteFailed(row.name, reason);
    return reason;
  };
  const lock = tryKernelLock(`${stateFile()}.${row.name}.install.lock`);
  if (lock.status !== "held") return refuse(`install lock ${lock.status}`, false);
  try {
    const latest = loadState()?.machines.find(m => m.name === row.name);
    if (latest && current(latest)) return null;
    const out = await installMachine(row, { mode: "placement", transport, sink, macHeld: latest?.facts?.macHeld,
      host: transport ? () => null : undefined });
    if (out.error) return refuse(out.error);
    if (!out.complete || !out.reachable) return refuse(shortfalls(out).join("; ") || "incomplete install");
    const checked = loadState()?.machines.find(m => m.name === row.name);
    if (!out.record || !checked || !current(checked)) return refuse("check could not confirm the install record");
    recordOutcome(sink, row.name, true, describeInstall(out));
    noteFailed(row.name, null);
    return null;
  } catch (error) {
    return refuse(String(error));
  } finally { lock.release(); }
}
