#!/usr/bin/env bun
/**
 * RunningScan — one look at everything running on this machine that has run for a while, who owns it,
 * and what looks wrong (running-work watch ISA, M3: ISC-17..17e). Read-only: it never kills, signals or
 * changes a process (A4). Pulse serves it at /api/vigil/running and shows it on /running.
 *
 *   bun LIFEOS/TOOLS/RunningScan.ts           human summary
 *   bun LIFEOS/TOOLS/RunningScan.ts --json    the full scan
 *
 * A TREE is a work-shaped process (SessionTree's WORK_SHAPES) at least 30 minutes old whose parent is not one,
 * with every descendant counted in. Its OWNER is the first match walking up from it: a launchd service (by
 * label), a session's claude (live), a session tag whose claude is gone (dead), a terminal, or nobody.
 * FINDINGS are what deserves a look: a scheduled launchd job still inside one run after three of its intervals
 * (launchd starts no new run meanwhile, so the job has stopped doing its work), an idle tree that is not a daemon
 * (an hour or more, under 0.01% of its wall time in CPU), an unowned tree, a dead session's tree, plus Vigil's own
 * verdicts (session stragglers, blind readers, overdue workflow runs). 2026-10-10, first live run: a short-interval
 * preview stage job had been stuck inside one run far past its interval, its `bunx cf` install hung. A KeepAlive daemon or an
 * app waiting for events is idle by design, so idle never counts against one.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWorkShape, readProcs, type Proc } from "./SessionTree";

export const LONG_S = 30 * 60;
export const IDLE_MIN_S = 3600;
/** CPU seconds per wall second under which a tree that old is idle: 0.01%. A hung install sits far below it. */
export const IDLE_RATIO = 1e-4;

/** A launchd job (a systemd unit on Linux): scheduled (StartInterval, calendar or timer) with its interval in seconds, or a daemon/app (null). */
export interface Service { label: string; intervalS: number | null }
export type Owner = { kind: "service"; label: string; intervalS: number | null; main: boolean } | { kind: "session"; session: string | null } | { kind: "dead-session"; session: string } | { kind: "terminal"; tty: string } | { kind: "none" };
export type FindingKind = "overrun" | "idle" | "unowned" | "dead-session" | "straggler" | "blind-reader" | "workflow-overdue";
export interface Tree { pid: number; pids: number[]; command: string; ageS: number; cpuS: number; owner: Owner; idle: boolean }
export interface Finding { kind: FindingKind; title: string; detail: string; ageS: number | null; pid: number | null; owner: string; look: string }
export interface Verdicts { stragglers: { kind: string; label: string; ageS: number; session: string; pid: number | null }[]; blindReaders: { name: string; since: string; error: string | null }[]; overdueRuns: { run_id: string; workflow: string; started_at: string }[] }
export interface Scan { generated_at: string; procs: number; trees: Tree[]; findings: Finding[]; verdicts_at: string | null; scan_ms: number }

const exe = (command: string) => (command.split(/\s+/)[0] ?? "").split("/").pop() || "?";
/** The command as a person reads it: executable plus the first argument that names something, clipped. */
export const label = (command: string): string => {
  const words = command.split(/\s+/), first = exe(command), arg = words.slice(1).find((w) => w && !w.startsWith("-"));
  return (arg ? `${first} ${arg.split("/").slice(-2).join("/")}` : first).slice(0, 80);
};
export const ownerText = (o: Owner): string => o.kind === "service" ? `service ${o.label}` : o.kind === "session" ? `live session${o.session ? ` ${o.session.slice(0, 8)}` : ""}` : o.kind === "dead-session" ? `dead session ${o.session.slice(0, 8)}` : o.kind === "terminal" ? (o.tty.startsWith("login session") ? o.tty : `terminal ${o.tty}`) : "nobody";
/** A real controlling terminal. ps prints "??" for none on macOS and "?" on Linux. */
export const hasTty = (tty: string | undefined): tty is string => !!tty && tty !== "?" && tty !== "??" && tty !== "-";
export const age = (s: number): string => s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m`;

/** Pure: the trees and findings from one process table, its CPU times, the service pid map (launchd, or systemd on
 *  Linux), Vigil's verdicts and, on Linux, the login session (systemd scope) each process belongs to. */
export function scan(input: { procs: Proc[]; cpu: Map<number, number>; services: Map<number, Service>; verdicts: Verdicts; verdictsAt?: string | null; now?: Date; scopes?: Map<number, string> }): Scan {
  const started = performance.now(), now = input.now ?? new Date();
  const byPid = new Map(input.procs.map((p) => [p.pid, p]));
  const children = new Map<number, Proc[]>();
  for (const p of input.procs) { if (!children.has(p.ppid)) children.set(p.ppid, []); children.get(p.ppid)!.push(p); }
  const descendants = (pid: number): Proc[] => { const out: Proc[] = [], stack = [...(children.get(pid) ?? [])]; while (stack.length) { const c = stack.pop()!; out.push(c); stack.push(...(children.get(c.pid) ?? [])); } return out; };
  const claudeLive = (pid: number | undefined) => pid !== undefined && byPid.has(pid);
  const long = (p: Proc) => p.ageS >= LONG_S && isWorkShape(p.command);

  const ownerOf = (p: Proc): Owner => {
    for (let q: Proc | undefined = p, hops = 0; q && hops < 64; q = byPid.get(q.ppid), hops++) {
      const svc = input.services.get(q.pid);
      if (svc) return { kind: "service", label: svc.label, intervalS: svc.intervalS, main: q === p };
      if (exe(q.command) === "claude" && q !== p) return { kind: "session", session: p.session ?? null };
      if (q.session) return claudeLive(q.claudePid) ? { kind: "session", session: q.session } : { kind: "dead-session", session: q.session };
      if (hasTty(q.tty)) return { kind: "terminal", tty: q.tty };
      const scope = input.scopes?.get(q.pid);
      if (scope) return { kind: "terminal", tty: scope };
      if (q.ppid <= 1) break;
    }
    return { kind: "none" };
  };

  const trees: Tree[] = [];
  for (const p of input.procs) {
    if (!long(p) || p.detachOk) continue;
    const parent = byPid.get(p.ppid);
    if (parent && long(parent)) continue; // counted inside its parent's tree
    const desc = descendants(p.pid), pids = [p.pid, ...desc.map((d) => d.pid)];
    const cpuS = pids.reduce((sum, pid) => sum + (input.cpu.get(pid) ?? 0), 0);
    trees.push({ pid: p.pid, pids, command: label(p.command), ageS: p.ageS, cpuS: Math.round(cpuS * 100) / 100, owner: ownerOf(p), idle: p.ageS >= IDLE_MIN_S && cpuS / p.ageS < IDLE_RATIO });
  }
  trees.sort((a, b) => b.ageS - a.ageS);

  const findings: Finding[] = [];
  const look = (t: Tree) => `ps -o pid,ppid,etime,time,command -p ${t.pids.slice(0, 12).join(",")}`;
  for (const t of trees) {
    const owner = ownerText(t.owner);
    const svc = t.owner.kind === "service" ? t.owner : null;
    if (svc?.intervalS && svc.main && t.ageS >= Math.max(3 * svc.intervalS, LONG_S)) findings.push({ kind: "overrun", title: `Scheduled job overran: ${svc.label} is ${age(t.ageS)} into a run it starts every ${age(svc.intervalS)}`, detail: `${svc.label} runs every ${age(svc.intervalS)}, but this run started ${age(t.ageS)} ago and has used ${t.cpuS}s of CPU. launchd starts no new run while it lasts, so the job has done nothing since.`, ageS: t.ageS, pid: t.pid, owner, look: look(t) });
    else if (t.idle && !(svc && !svc.intervalS)) findings.push({ kind: "idle", title: `Idle ${age(t.ageS)}: ${t.command}`, detail: `${t.pids.length} process${t.pids.length === 1 ? "" : "es"} owned by ${owner} have used ${t.cpuS}s of CPU in ${age(t.ageS)}, so it is probably stuck waiting on something that will not come.`, ageS: t.ageS, pid: t.pid, owner, look: look(t) });
    else if (t.owner.kind === "none") findings.push({ kind: "unowned", title: `Unowned ${age(t.ageS)}: ${t.command}`, detail: `No service, session or terminal owns this ${t.pids.length}-process tree, so nothing will ever stop it.`, ageS: t.ageS, pid: t.pid, owner, look: look(t) });
    else if (t.owner.kind === "dead-session") findings.push({ kind: "dead-session", title: `Left by a dead session: ${t.command}`, detail: `Session ${t.owner.session.slice(0, 8)} is gone and this has kept running for ${age(t.ageS)}.`, ageS: t.ageS, pid: t.pid, owner, look: look(t) });
  }
  for (const s of input.verdicts.stragglers) findings.push({ kind: "straggler", title: `${s.kind}: ${s.label}`, detail: `SessionTree flags this in session ${s.session.slice(0, 8) || "unknown"}.`, ageS: s.ageS, pid: s.pid, owner: s.session ? `session ${s.session.slice(0, 8)}` : "unknown", look: `bun LIFEOS/TOOLS/SessionTree.ts show --session ${s.session || "<id>"}` });
  for (const b of input.verdicts.blindReaders) findings.push({ kind: "blind-reader", title: `Vigil is blind to ${b.name}`, detail: `Every read has failed since ${b.since}. Last error: ${b.error ?? "unknown"}.`, ageS: Math.max(0, Math.round((now.getTime() - Date.parse(b.since)) / 1000)), pid: null, owner: "vigil", look: "Pulse /vigil recent pings" });
  for (const r of input.verdicts.overdueRuns) findings.push({ kind: "workflow-overdue", title: `Workflow run past its deadline: ${r.workflow}`, detail: `Run ${r.run_id} has no result in the run ledger.`, ageS: Math.max(0, Math.round((now.getTime() - Date.parse(r.started_at)) / 1000)), pid: null, owner: `workflow ${r.workflow}`, look: `bun LIFEOS/WORKFLOWS/workflow.ts runs --active` });
  findings.sort((a, b) => (b.ageS ?? 0) - (a.ageS ?? 0));
  return { generated_at: now.toISOString(), procs: input.procs.length, trees, findings, verdicts_at: input.verdictsAt ?? null, scan_ms: Math.round(performance.now() - started) };
}

/** ps TIME is [[dd-]hh:]mm:ss.cc. */
export function cpuSeconds(text: string): number {
  const [d, rest] = text.includes("-") ? text.split("-") as [string, string] : ["0", text];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
}

function readCpu(): Map<number, number> {
  const r = spawnSync("ps", ["-axo", "pid=,time="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const out = new Map<number, number>();
  for (const line of (r.stdout ?? "").split("\n")) { const m = line.trim().match(/^(\d+)\s+(\S+)$/); if (m) out.set(Number(m[1]), cpuSeconds(m[2]!)); }
  return out;
}

/** Running launchd jobs by main pid. Only jobs whose main process is old enough to matter are asked for their schedule. */
function readServices(oldPids: Set<number>): Map<number, Service> {
  const r = spawnSync("launchctl", ["list"], { encoding: "utf8" });
  const out = new Map<number, Service>(), uid = process.getuid?.() ?? 501;
  for (const line of (r.stdout ?? "").split("\n").slice(1)) {
    const [pid, , lbl] = line.split("\t");
    if (!pid || !/^\d+$/.test(pid) || !lbl) continue;
    let intervalS: number | null = null;
    if (oldPids.has(Number(pid))) {
      const info = spawnSync("launchctl", ["print", `gui/${uid}/${lbl}`], { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
      const m = info.match(/run interval = (\d+) seconds/);
      intervalS = m ? Number(m[1]) : /calendarinterval|StartCalendarInterval/i.test(info) ? 86400 : null;
    }
    out.set(Number(pid), { label: lbl, intervalS });
  }
  return out;
}

/** Pure: what a Linux /proc/<pid>/cgroup names as the process's owner. A systemd `.service` unit is a service
 *  (user@N.service, the user manager itself, is not); a `session-N.scope` is a login session (ssh, console). */
export function cgroupOwner(text: string): { service?: string; user?: boolean; scope?: string } {
  const path = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("0::"))?.slice(3) ?? text.split("\n")[0]?.split(":").slice(2).join(":") ?? "";
  const leaf = path.split("/").filter(Boolean).pop() ?? "";
  if (leaf.endsWith(".service") && !/^user@\d+\.service$/.test(leaf)) return { service: leaf.replace(/\.service$/, ""), user: path.includes("/user@") };
  const m = /^session-(\w+)\.scope$/.exec(leaf);
  return m ? { scope: `login session ${m[1]}` } : {};
}

/** Pure: a `systemctl show` timestamp ("Thu 2026-12-03 05:10:00 UTC", or "@<seconds>") in ms, NaN when absent.
 *  The zone name is dropped and the time read as local: Date.parse rejects most zone abbreviations, and both
 *  ends of an interval are printed in the same zone, so their difference is unaffected. */
export function systemdTimeMs(text: string | undefined): number {
  const unix = /^@(\d+)$/.exec(text?.trim() ?? "");
  if (unix) return Number(unix[1]) * 1000;
  const m = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(text ?? "");
  return m ? Date.parse(`${m[1]}T${m[2]}`) : NaN;
}

/** Pure: a timer's period in seconds from its last and next trigger (systemctl show timestamps), else a day. */
export function timerIntervalS(lastTrigger: string | undefined, nextElapse: string | undefined): number {
  const last = systemdTimeMs(lastTrigger), next = systemdTimeMs(nextElapse);
  return Number.isFinite(last) && Number.isFinite(next) && next > last ? Math.round((next - last) / 1000) : 86400;
}

/** Linux has no launchd: services and login sessions come from each process's systemd cgroup. A unit a timer
 *  starts gets its interval from the timer's last and next run; any other unit is a daemon (interval null). */
function readSystemdOwners(procs: Proc[], oldPids: Set<number>): { services: Map<number, Service>; scopes: Map<number, string> } {
  const services = new Map<number, Service>(), scopes = new Map<number, string>(), intervals = new Map<string, number | null>();
  const show = (user: boolean, unit: string, props: string[]): Record<string, string> => {
    const r = spawnSync("systemctl", [...(user ? ["--user"] : []), "show", unit, ...props.flatMap((p) => ["-p", p])], { encoding: "utf8", timeout: 5_000 });
    return Object.fromEntries((r.stdout ?? "").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  };
  const intervalOf = (user: boolean, unit: string): number | null => {
    const key = `${user}:${unit}`;
    if (intervals.has(key)) return intervals.get(key)!;
    let interval: number | null = null;
    const timer = (show(user, `${unit}.service`, ["TriggeredBy"]).TriggeredBy ?? "").split(/\s+/).find((t) => t.endsWith(".timer"));
    if (timer) { const t = show(user, timer, ["LastTriggerUSec", "NextElapseUSecRealtime"]); interval = timerIntervalS(t.LastTriggerUSec, t.NextElapseUSecRealtime); }
    intervals.set(key, interval);
    return interval;
  };
  for (const p of procs) {
    let text = "";
    try { text = readFileSync(`/proc/${p.pid}/cgroup`, "utf8"); } catch { continue; } // exited since the table was read
    const o = cgroupOwner(text);
    if (o.service) services.set(p.pid, { label: o.service, intervalS: oldPids.has(p.pid) ? intervalOf(!!o.user, o.service) : null });
    else if (o.scope) scopes.set(p.pid, o.scope);
  }
  return { services, scopes };
}

const vigilState = () => process.env.VIGIL_STATE_DIR || join(homedir(), ".local/state/lifeos/vigil");
const readJsonFile = <T>(path: string): T | null => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : null; } catch { return null; } };

/** Vigil's verdicts as its last tick saved them: the running and readers cursors, plus Workflows' own overdue list. */
export async function readVerdicts(): Promise<{ verdicts: Verdicts; at: string | null }> {
  const running = readJsonFile<{ at: string; stragglers: Record<string, { kind: string; label: string; ageS: number; session: string; pid: number | null }> }>(join(vigilState(), "cursors", "running.json"));
  const readers = readJsonFile<{ readers: Record<string, { since: string | null; error: string | null; announced: boolean }> }>(join(vigilState(), "cursors", "readers.json"));
  let overdueRuns: Verdicts["overdueRuns"] = [];
  try { const { overdueRuns: read } = await import("../VIGIL/adapters/running"); overdueRuns = read(new Date()); } catch { /* the workflow leg degrades alone */ }
  return {
    at: running?.at ?? null,
    verdicts: {
      stragglers: Object.values(running?.stragglers ?? {}).filter((s) => s.kind !== "workflow-overdue"),
      blindReaders: Object.entries(readers?.readers ?? {}).filter(([, r]) => r.since && r.announced).map(([name, r]) => ({ name, since: r.since!, error: r.error })),
      overdueRuns: overdueRuns.map((r) => ({ run_id: r.run_id, workflow: r.workflow, started_at: r.started_at })),
    },
  };
}

export async function liveScan(): Promise<Scan> {
  const procs = readProcs(), { verdicts, at } = await readVerdicts();
  const oldPids = new Set(procs.filter((p) => p.ageS >= LONG_S).map((p) => p.pid));
  if (process.platform === "linux") {
    const { services, scopes } = readSystemdOwners(procs, oldPids);
    return scan({ procs, cpu: readCpu(), services, scopes, verdicts, verdictsAt: at });
  }
  return scan({ procs, cpu: readCpu(), services: readServices(oldPids), verdicts, verdictsAt: at });
}

if (import.meta.main) {
  const s = await liveScan();
  if (process.argv.includes("--json")) console.log(JSON.stringify(s, null, 2));
  else {
    console.log(`${s.findings.length} finding${s.findings.length === 1 ? "" : "s"} · ${s.trees.length} long-running trees · ${s.procs} processes · ${s.scan_ms} ms`);
    for (const f of s.findings) console.log(`  ⚠ ${f.title}  (${f.owner})`);
  }
}
