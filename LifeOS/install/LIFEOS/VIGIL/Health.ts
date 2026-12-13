/**
 * Vigil system health: one verdict over everything the watcher sees (running-work watch ISA, M7).
 *
 * judge() is pure: readings in, a state for every check, every area and the whole system out. The overall
 * state is the worst check's state, and a check with no reading is "unknown", never "ok". readInputs() gathers
 * what the watchers already wrote (Vigil's cursors and heartbeats, the machine watch's last record, the
 * open-loops file) plus the OS's own counters. Nothing here starts a process or changes anything (A5), and
 * the outbox is read from its tail only (ISC-40b).
 * @version 0.0.2.0
 */
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync, statfsSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { heartbeatReport, type HeartbeatEntry } from "./Heartbeats";
import { readJson, stateDir } from "./State";
import { lifeosPath } from "../TOOLS/Paths";
import { CPU_PEG, GPU_PEG } from "../TOOLS/PegWatch";
import { readPressure, type Pressure } from "../TOOLS/MachinePressure";

export type State = "ok" | "watch" | "bad" | "unknown";
export type AreaKey = "machine" | "running" | "scheduled" | "watchers" | "services" | "storage";
export interface Check { name: string; state: State; readout: string; detail: string; /** The Vigil source that already tells the principal about this, or null when only the health reader does (M8, ISC-42). */ reportedBy: string | null }
export interface Area { key: AreaKey; title: string; state: State; summary: string; checks: Check[] }
export interface Caught { ts: string; source: string; severity: string; title: string; summary: string | null }
export interface Health { generated_at: string; state: State; line: string; counts: Record<State, number>; areas: Area[]; caught: Caught[]; caught_total: number; caught_window_hours: number }

/** One process's crash reports inside the window. A background daemon inside the iOS simulator is left out (see readCrashes). */
export interface CrashGroup { process: string; count: number; newestAgeS: number; simulator: boolean }

export interface Inputs {
  now: Date;
  machine: {
    cores: number;
    /** 1, 5 and 15 minute load averages, raw (not per core). */
    load: [number, number, number] | null;
    /** The shared machine reading (Vigil ISA F33): its state decides the Load check; the load averages are its detail. */
    pressure: Pick<Pressure, "state" | "why" | "cpu"> | null;
    /** The machine watch's last record. */
    peg: { ts: string; cpu: number | null; gpu: number | null } | null;
    procs: { count: number; baseline: number | null; exploding: boolean; top: string | null } | null;
    /** Crash reports from the last hour, one row per process that shows a window or runs on the Mac itself; null when no report folder could be read. */
    crashes: CrashGroup[] | null;
  };
  /** Vigil's last verdicts on sessions, turns and agents (the running cursor). */
  stragglers: { kind: string; label: string }[] | null;
  /** The running scan's findings (RunningScan.ts). */
  scan: { trees: number; findings: { kind: string; title: string }[] } | null;
  tickTs: string | null;
  readers: Record<string, { since: string | null; error: string | null; fails?: number }> | null;
  beats: HeartbeatEntry[];
  store: { reachable: boolean | null } | null;
  /** What the cloud dead-man switch believes about the tick. */
  outside: { state: string; label: string } | null;
  /** How long the Vigil page's data last took to compose, when it has been asked for. */
  readMs: number | null;
  loops: { updated: string; workflows: string[]; queues: string[] } | null;
  services: { at: string; expected: { label: string; title: string }[]; loaded: string[] } | null;
  pulse: { status: string; reasons: string[]; uptimeS: number | null; heapMb: number | null } | null;
  disk: { freeBytes: number; totalBytes: number } | null;
  /** Top-level files in the watcher's state directory. */
  files: { name: string; bytes: number; ageS: number }[] | null;
  caught: Caught[];
  caught_total: number;
  caught_window_hours: number;
  /** Texts to the principal that failed to send inside the caught window; null when the outbox could not be read. */
  texts_failed: number | null;
}

export const CPU_WATCH = 75, SAMPLE_FRESH_S = 20 * 60, TICK_STALE_S = 10 * 60, BLIND_S = 30 * 60;
export const SERVICES_FRESH_S = 20 * 60, LOOPS_FRESH_S = 26 * 3600, DISK_BAD = 0.05, DISK_WATCH = 0.1;
export const FILE_WATCH_BYTES = 100 * 1024 * 1024, LEFTOVER_S = 3600, READ_WATCH_MS = 500;
export const TAIL_BYTES = 32 * 1024 * 1024, CAUGHT_MAX = 12, DAY_MS = 86_400_000;
/** A crash loop: this many crash reports from one process inside the window, the newest inside the recent span, so a loop that already stopped never reads wrong (Vigil ISA F24). */
export const CRASH_LOOP = 5, CRASH_WINDOW_S = 3600, CRASH_RECENT_S = 15 * 60;
const LEFTOVER = /\.(rotate\.\d+|tmp)$/;
/** Beats that have a check of their own; every other heartbeat is a watch. */
const OWN_BEATS = new Set(["vigil-tick", "pegwatch", "workflows-dispatcher"]);
const STUCK_KINDS = new Set(["overrun", "unowned", "dead-session"]);
/** Turn and workflow verdicts that have their own check, so they are not counted again as stragglers. */
const NOT_STRAGGLER = new Set(["silent-turn", "long-turn", "workflow-overdue"]);

const RANK: Record<State, number> = { ok: 0, unknown: 1, watch: 2, bad: 3 };
const worst = (states: State[]): State => states.reduce<State>((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");
/** Who already tells the principal about each check (ISC-42); a check not listed here is the health reader's to report. */
export const REPORTED_BY: Readonly<Record<string, string>> = {
  Load: "pegwatch", CPU: "pegwatch", GPU: "pegwatch", Processes: "running",
  "Hung turns": "running", Stragglers: "running", "Long turns": "running", "Runs past deadline": "running",
  "Vigil tick": "the cloud dead-man switch", "Outside watcher": "the cloud dead-man switch", Readers: "readers",
  "Background services": "services", Pulse: "pulse",
};
const ck = (name: string, state: State, readout: string, detail: string): Check => ({ name, state, readout, detail, reportedBy: REPORTED_BY[name] ?? null });
const none = (name: string, detail: string): Check => ck(name, "unknown", "No reading", detail);
export const ago = (s: number): string => s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} d`;
const size = (bytes: number): string => bytes >= 1024 ** 4 ? `${(bytes / 1024 ** 4).toFixed(1)} TB` : bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
const some = (list: string[], max = 4): string => list.length <= max ? list.join(", ") : `${list.slice(0, max).join(", ")} and ${list.length - max} more`;
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const list = (items: string[]): string => items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** Pure: one verdict from one set of readings. */
export function judge(i: Inputs): Health {
  const now = i.now.getTime();
  const sinceS = (iso: string | null | undefined): number | null => { const ms = iso ? Date.parse(iso) : Number.NaN; return Number.isFinite(ms) ? Math.max(0, (now - ms) / 1000) : null; };
  const area = (key: AreaKey, title: string, fine: string, checks: Check[]): Area => { const off = checks.filter((c) => c.state !== "ok"); return { key, title, state: worst(checks.map((c) => c.state)), summary: off.length ? off.map((c) => `${c.name}: ${c.readout}`).join(" · ") : fine, checks }; };
  const beatCheck = (name: string, source: string, fine: string): Check => {
    const b = i.beats.find((x) => x.source === source);
    if (!b) return none(name, "It has never left a heartbeat on this machine.");
    if (b.ts === null) return ck(name, "bad", "No beat", "Its heartbeat is expected and missing: it is not running.");
    return ck(name, b.stale ? "bad" : "ok", `${ago(b.age_seconds ?? 0)} ago`, b.stale ? `Its last heartbeat is ${ago(b.age_seconds ?? 0)} old${b.interval_seconds ? `, against a beat every ${ago(b.interval_seconds)}` : ""}: it has stopped running.` : fine);
  };

  // ── Machine ──
  const m = i.machine, machine: Check[] = [];
  if (m.load && m.cores > 0) {
    // ISC-1442: the shared reading decides; the load averages are shown, never judged.
    const p = m.pressure, loadText = `${m.load[0].toFixed(1)} on ${m.cores} cores`;
    if (!p || p.state === "unknown") machine.push(none("Load", `No fresh machine reading: the sampler in the Workflows dispatcher has not written one in the last 20 seconds. Load ${loadText}.`));
    else {
      const state: State = p.state === "over" ? "bad" : p.state === "busy" ? "watch" : "ok";
      const cpu = p.cpu ? `CPU ${Math.round(p.cpu.avg60)}% over the last minute` : "CPU not read";
      machine.push(ck("Load", state, `${cpu}; load ${loadText}`, p.state === "over" ? `The Mac is over its limit on ${p.why === "memory" ? "memory" : "CPU"}: scheduled work waits and heavy steps move or wait.` : p.state === "busy" ? `The Mac is busy on ${p.why === "memory" ? "memory" : "CPU"}: new work that can leave it goes to a Fleet machine.` : "The Mac has room. CPU saturated for most of half a minute, or memory at its limit, is over."));
    }
  } else machine.push(none("Load", "The load average could not be read."));
  const pegAge = sinceS(m.peg?.ts), sampled = m.peg && pegAge !== null && pegAge <= SAMPLE_FRESH_S ? m.peg : null;
  const util = (name: string, value: number | null | undefined, peg: number): Check => typeof value !== "number" ? none(name, `The machine watch has no ${name} sample from the last 20 minutes.`) : ck(name, value >= peg ? "bad" : value >= CPU_WATCH ? "watch" : "ok", `${Math.round(value)}%`, `Sampled ${ago(pegAge ?? 0)} ago by the machine watch. ${peg}% and above is pegged.`);
  // The CPU check reads the shared reading when it is fresh, so it never contradicts Load (ISC-1442); the watch's last
  // sample stands in only when there is no fresh reading.
  const live = m.pressure && m.pressure.state !== "unknown" && m.pressure.cpu ? m.pressure : null;
  if (live) {
    const busy = live.state !== "room" && live.why === "cpu";
    machine.push(ck("CPU", live.state === "over" && live.why === "cpu" ? "bad" : busy ? "watch" : "ok", `${Math.round(live.cpu!.avg60)}%`, "Over the last minute, from the shared machine reading. Saturated for most of half a minute is over."));
  } else machine.push(util("CPU", sampled?.cpu, CPU_PEG));
  if (!sampled || sampled.gpu !== null) machine.push(util("GPU", sampled?.gpu, GPU_PEG));
  if (!m.crashes) machine.push(none("Crash loops", "No crash report folder could be read."));
  else {
    const loops = m.crashes.filter((g) => g.count >= CRASH_LOOP && g.newestAgeS <= CRASH_RECENT_S).sort((a, b) => b.count - a.count);
    const where = (g: CrashGroup) => g.simulator ? "in the iPhone simulator" : "on this Mac";
    machine.push(ck("Crash loops", loops.length ? "bad" : "ok", loops.length ? some(loops.map((g) => `${g.process} ×${g.count}`), 2) : "None",
      loops.length ? `${some(loops.map((g) => `${g.process} crashed ${g.count} times in the last hour ${where(g)}`), 2)}, and it is still being restarted and crashing.` : `No app or Mac process crashed ${CRASH_LOOP} or more times in the last hour and is still crashing.`));
  }
  machine.push(!m.procs ? none("Processes", "Vigil's running reader has not counted processes yet.") : ck("Processes", m.procs.exploding ? "bad" : "ok", m.procs.count.toLocaleString("en-US"), m.procs.exploding ? `Far above the usual ${m.procs.baseline?.toLocaleString("en-US") ?? "count"}: something is spawning without limit. Most: ${m.procs.top ?? "unknown"}.` : `Usual count ${m.procs.baseline?.toLocaleString("en-US") ?? "not yet known"}.`));

  // ── Running work ──
  const running: Check[] = [];
  if (i.stragglers === null) running.push(none("Hung turns", "Vigil's running reader has not reported."));
  else {
    const hung = i.stragglers.filter((s) => s.kind === "silent-turn"), other = i.stragglers.filter((s) => !NOT_STRAGGLER.has(s.kind)), long = i.stragglers.filter((s) => s.kind === "long-turn").length;
    running.push(ck("Hung turns", hung.length ? "bad" : "ok", hung.length ? String(hung.length) : "None", hung.length ? `Nothing has been written for 10 minutes in ${some(hung.map((s) => s.label))}.` : "No open turn has gone silent."));
    running.push(ck("Stragglers", other.length ? "watch" : "ok", other.length ? String(other.length) : "None", other.length ? `Past a budget or deadline, or quiet on a command: ${some(other.map((s) => s.label))}.` : "No agent, hook or command is past its budget or deadline."));
    running.push(ck("Long turns", "ok", long ? String(long) : "None", long ? "Open past 30 minutes and still writing, so working and not hung." : "No turn has been open past 30 minutes."));
  }
  if (!i.scan) running.push(none("Stuck or orphaned", "The scan of long-running work did not return."));
  else {
    const stuck = i.scan.findings.filter((f) => STUCK_KINDS.has(f.kind)), idle = i.scan.findings.filter((f) => f.kind === "idle");
    running.push(ck("Stuck or orphaned", stuck.length ? "bad" : "ok", stuck.length ? String(stuck.length) : "None", stuck.length ? `${some(stuck.map((f) => f.title), 2)}.` : `${count(i.scan.trees, "long-running tree")}, each with a live owner and inside its schedule.`));
    running.push(ck("Idle", idle.length ? "watch" : "ok", idle.length ? String(idle.length) : "None", idle.length ? `Running for an hour or more on almost no CPU, so probably waiting on something that will not come: ${some(idle.map((f) => f.title), 2)}.` : "Nothing long-running is sitting idle."));
  }

  // ── Scheduled work ──
  const scheduled: Check[] = [beatCheck("Scheduler", "workflows-dispatcher", "The Workflows dispatcher is ticking.")];
  const loopsAge = sinceS(i.loops?.updated), loops = i.loops && loopsAge !== null && loopsAge <= LOOPS_FRESH_S ? i.loops : null;
  scheduled.push(!loops ? none("Failing workflows", "The open-loops collector has not run in the last 26 hours.") : ck("Failing workflows", loops.workflows.length ? "bad" : "ok", loops.workflows.length ? String(loops.workflows.length) : "None", loops.workflows.length ? `${some(loops.workflows, 3)}. Counted ${ago(loopsAge ?? 0)} ago.` : `No workflow failed three times in a day. Counted ${ago(loopsAge ?? 0)} ago.`));
  if (i.scan) { const late = i.scan.findings.find((f) => f.kind === "workflow-abandoned"); scheduled.push(ck("Runs past deadline", late ? "watch" : "ok", late ? (late.title.match(/^\d+/)?.[0] ?? "1") : "None", late ? `${late.title}: started, never finished, and the runner is still alive.` : "Every open run is inside its deadline.")); }
  scheduled.push(!loops ? none("Full queues", "The open-loops collector has not run in the last 26 hours.") : ck("Full queues", loops.queues.length ? "watch" : "ok", loops.queues.length ? String(loops.queues.length) : "None", loops.queues.length ? `New findings cannot be filed: ${some(loops.queues, 2)}.` : "No queue is over its budget."));

  // ── Watchers ──
  const watchers: Check[] = [];
  const tickAge = sinceS(i.tickTs);
  watchers.push(tickAge === null ? none("Vigil tick", "Vigil has never ticked on this machine.") : ck("Vigil tick", tickAge > TICK_STALE_S ? "bad" : "ok", `${ago(tickAge)} ago`, tickAge > TICK_STALE_S ? "The tick is past 10 minutes old, so nothing is being read, routed or texted." : "The tick that reads every source and routes what it finds is running."));
  if (!i.readers) watchers.push(none("Readers", "The readers cursor is missing."));
  else {
    const all = Object.entries(i.readers), failing = all.filter(([, r]) => r.since || (r.fails ?? 0) > 0), blind = failing.filter(([, r]) => (sinceS(r.since) ?? 0) >= BLIND_S);
    watchers.push(ck("Readers", blind.length ? "bad" : failing.length ? "watch" : "ok", `${all.length - failing.length} of ${all.length} clean`, blind.length ? `Vigil has been blind to ${some(blind.map(([n]) => n))} for 30 minutes or more.` : failing.length ? `A read failed for ${some(failing.map(([n]) => n))}.` : "Every source's last read succeeded."));
  }
  watchers.push(beatCheck("Machine watch", "pegwatch", "The watch on CPU, GPU, load and disk jams is running."));
  const watches = i.beats.filter((b) => !OWN_BEATS.has(b.source));
  if (watches.length) { const stale = watches.filter((b) => b.stale); watchers.push(ck("Watches", stale.length ? "watch" : "ok", `${watches.length - stale.length} of ${watches.length} fresh`, stale.length ? `Stopped beating: ${some(stale.map((b) => `${b.source} (${b.age_seconds === null ? "never" : ago(b.age_seconds)})`))}.` : "Every watch has beaten inside its cadence.")); }
  watchers.push(!i.store || i.store.reachable === null ? none("Event store", "The store has not been probed.") : ck("Event store", i.store.reachable ? "ok" : "watch", i.store.reachable ? "Reachable" : "Unreachable", i.store.reachable ? "The cloud store that keeps every event answers." : "The cloud store did not answer its last probe; events queue locally until it does."));
  watchers.push(!i.outside ? none("Outside watcher", "The cloud dead-man switch did not answer, so nothing here says whether it would page.") : ck("Outside watcher", i.outside.state === "green" ? "ok" : "bad", i.outside.state === "green" ? "Green" : i.outside.state, i.outside.state === "green" ? `The dead-man switch off this machine is hearing the tick${i.outside.label ? `: ${i.outside.label}` : ""}.` : `The dead-man switch off this machine is not hearing the tick${i.outside.label ? `: ${i.outside.label}` : ""}.`));
  watchers.push(i.texts_failed === null ? none("Texts", "The outbox could not be read, so failed texts are not counted.") : ck("Texts", i.texts_failed ? "watch" : "ok", i.texts_failed ? `${i.texts_failed} failed` : "None failed", i.texts_failed ? `${count(i.texts_failed, "text")} to you failed to send in the last ${i.caught_window_hours >= 24 ? "24 hours" : count(i.caught_window_hours, "hour")}.` : "Every text the watcher tried to send went out."));
  if (i.readMs !== null) watchers.push(ck("Dashboard read", i.readMs >= READ_WATCH_MS ? "watch" : "ok", i.readMs >= 1000 ? `${(i.readMs / 1000).toFixed(1)} s` : `${i.readMs} ms`, i.readMs >= READ_WATCH_MS ? "The Vigil page's data took this long to put together; over half a second is slow." : "How long the Vigil page's data took to put together."));

  // ── Services ──
  const services: Check[] = [];
  const svcAge = sinceS(i.services?.at);
  if (!i.services || svcAge === null || svcAge > SERVICES_FRESH_S) services.push(none("Background services", "Vigil's services reader has not reported in the last 20 minutes."));
  else { const loaded = new Set(i.services.loaded), down = i.services.expected.filter((x) => !loaded.has(x.label)); services.push(ck("Background services", down.length ? "bad" : "ok", `${i.services.expected.length - down.length} of ${i.services.expected.length} loaded`, down.length ? `Not loaded: ${some(down.map((x) => x.title))}.` : "Every expected service is loaded.")); }
  services.push(!i.pulse ? none("Pulse", "Pulse did not report its own health.") : ck("Pulse", i.pulse.status === "ok" ? "ok" : "bad", i.pulse.uptimeS === null ? i.pulse.status : `Up ${ago(i.pulse.uptimeS)}`, i.pulse.status === "ok" ? `Serving the dashboard${i.pulse.heapMb ? `, ${i.pulse.heapMb.toLocaleString("en-US")} MB of heap in use` : ""}.` : `Pulse reports ${i.pulse.status}: ${i.pulse.reasons.join("; ") || "no reason given"}.`));

  // ── Storage ──
  const storage: Check[] = [];
  if (!i.disk || i.disk.totalBytes <= 0) storage.push(none("Disk", "Free space could not be read."));
  else { const free = i.disk.freeBytes / i.disk.totalBytes; storage.push(ck("Disk", free < DISK_BAD ? "bad" : free < DISK_WATCH ? "watch" : "ok", `${size(i.disk.freeBytes)} free`, `${Math.round(free * 100)}% of ${size(i.disk.totalBytes)} is free. Under 10% is tight, under 5% is out.`)); }
  if (!i.files) storage.push(none("Watcher files", "The watcher's state directory could not be read."));
  else {
    const big = i.files.filter((f) => !LEFTOVER.test(f.name) && f.bytes >= FILE_WATCH_BYTES).sort((a, b) => b.bytes - a.bytes), left = i.files.filter((f) => LEFTOVER.test(f.name) && f.ageS >= LEFTOVER_S), total = i.files.reduce((n, f) => n + f.bytes, 0);
    storage.push(ck("Watcher files", big.length ? "watch" : "ok", size(total), big.length ? `Grown past 100 MB, and read whole each time they are used: ${some(big.map((f) => `${f.name} (${size(f.bytes)})`))}.` : "No state file is over 100 MB."));
    storage.push(ck("Leftover files", left.length ? "watch" : "ok", left.length ? String(left.length) : "None", left.length ? `A rotation that never finished left ${some(left.map((f) => `${f.name} (${size(f.bytes)}, ${ago(f.ageS)} old)`))}.` : "No abandoned temp file in the watcher's state."));
  }

  const areas: Area[] = [
    area("machine", "Machine", "Load, CPU, process count and crashes are all inside their limits.", machine),
    area("running", "Running work", "No turn is hung and nothing long-running is stuck, orphaned or idle.", running),
    area("scheduled", "Scheduled work", "The scheduler is ticking, and no workflow or queue is in trouble.", scheduled),
    area("watchers", "Watchers", "The tick, its readers and every watch are alive, and something outside this machine is watching them.", watchers),
    area("services", "Services", "Every expected service is loaded and Pulse is serving.", services),
    area("storage", "Storage", "There is room on disk and the watcher's own files are small.", storage),
  ];
  const counts: Record<State, number> = { ok: 0, watch: 0, bad: 0, unknown: 0 };
  for (const a of areas) for (const c of a.checks) counts[c.state]++;
  const where = list(areas.filter((a) => a.state === "bad" || a.state === "watch").map((a) => a.title));
  const line = counts.bad ? `${counts.bad === 1 ? "1 thing is" : `${counts.bad} things are`} wrong${counts.watch ? ` and ${counts.watch} more ${counts.watch === 1 ? "needs" : "need"} watching` : ""}: ${where}`
    : counts.watch ? `Nothing is wrong, and ${count(counts.watch, "thing")} ${counts.watch === 1 ? "needs" : "need"} watching: ${where}`
    : counts.unknown ? `Nothing looks wrong, but ${counts.unknown === 1 ? "1 check has" : `${counts.unknown} checks have`} no reading`
    : `Everything is healthy across ${counts.ok} checks`;
  return { generated_at: i.now.toISOString(), state: worst(areas.map((a) => a.state)), line, counts, areas, caught: i.caught, caught_total: i.caught_total, caught_window_hours: i.caught_window_hours };
}

/** The last bytes of a file as text, and whether that was the whole file. Never throws. */
function tail(path: string, bytes: number): { text: string; whole: boolean } | null {
  try {
    const fd = openSync(path, "r");
    try { const total = fstatSync(fd).size, len = Math.min(total, bytes), buf = Buffer.alloc(len); readSync(fd, buf, 0, len, total - len); return { text: buf.toString("utf8"), whole: len === total }; }
    finally { closeSync(fd); }
  } catch { return null; }
}

/**
 * What the watcher caught: infra events at medium or above from the outbox's tail, newest first, one per
 * title. Reads at most maxBytes (ISC-40b); when that covers under 24 hours, window_hours says how many.
 */
export function readCaught(now: Date = new Date(), path: string = join(stateDir(), "outbox.jsonl"), maxBytes: number = TAIL_BYTES): Pick<Inputs, "caught" | "caught_total" | "caught_window_hours" | "texts_failed"> {
  const read = tail(path, maxBytes), nowMs = now.getTime(), cutoff = nowMs - DAY_MS;
  if (!read) return { caught: [], caught_total: 0, caught_window_hours: 24, texts_failed: null };
  const lines = read.text.split("\n");
  if (!read.whole) lines.shift(); // the first line of a tail is cut mid-row
  let covered: number | null = null, failed = 0;
  const rows: Caught[] = [];
  for (const line of lines) {
    const ts = Date.parse(line.match(/"ts":"([^"]+)"/)?.[1] ?? "");
    if (!Number.isFinite(ts) || ts > nowMs) continue;
    covered ??= ts; // the oldest row the tail holds
    if (ts < cutoff) continue;
    if (line.includes('"Vigil notification failed"')) { failed++; continue; }
    if (!line.includes('"kind":"infra"') || !/"severity":"(medium|high|critical)"/.test(line)) continue;
    try { const e = JSON.parse(line) as { ts: string; source?: string; kind?: string; severity?: string; title?: string; summary?: string }; if (e.kind === "infra" && e.source !== "vigil" && ["medium", "high", "critical"].includes(e.severity ?? "")) rows.push({ ts: e.ts, source: e.source ?? "unknown", severity: e.severity!, title: e.title ?? e.summary ?? "Event", summary: typeof e.summary === "string" ? e.summary : null }); } catch { /* a torn row is skipped */ }
  }
  rows.sort((a, b) => b.ts.localeCompare(a.ts));
  const seen = new Set<string>(), unique = rows.filter((r) => !seen.has(r.title) && seen.add(r.title));
  const hours = read.whole || covered === null || covered <= cutoff ? 24 : Math.max(1, Math.floor((nowMs - covered) / 3_600_000));
  return { caught: unique.slice(0, CAUGHT_MAX), caught_total: unique.length, caught_window_hours: hours, texts_failed: failed };
}

/** Where macOS writes crash reports: the user's and the system's folders, and the Retired folders it moves them to. */
export const DIAG_DIRS = [join(os.homedir(), "Library/Logs/DiagnosticReports"), join(os.homedir(), "Library/Logs/DiagnosticReports/Retired"), "/Library/Logs/DiagnosticReports", "/Library/Logs/DiagnosticReports/Retired"];
const IPS = /^(.+)-(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})(?:\.\d+)?\.ips$/;
/** The first bytes of a file as text, or null. Never throws. */
function head(path: string, bytes: number): string | null {
  try { const fd = openSync(path, "r"); try { const buf = Buffer.alloc(bytes), n = readSync(fd, buf, 0, bytes, 0); return buf.toString("utf8", 0, n); } finally { closeSync(fd); } } catch { return null; }
}
/**
 * Crash reports from the last window, grouped by process, from their file names (macOS names each one
 * <process>-YYYY-MM-DD-HHMMSS in local time). Only the newest report of a group is opened, for its first 8 KB:
 * a group counts when that report is a crash (bug_type 309) from a process that runs on the Mac or is an app,
 * since an app is what puts a crash window on the screen. A background daemon inside the iOS simulator is left
 * out: they crash in bursts on every simulator boot from Apple's own bugs, and nothing here can fix them.
 * Null when no folder could be read. Starts no process and writes nothing (A5, A6).
 */
export function readCrashes(now: Date = new Date(), dirs: string[] = DIAG_DIRS): CrashGroup[] | null {
  const nowMs = now.getTime(), groups = new Map<string, { count: number; newest: number; path: string }>();
  let readable = 0;
  for (const dir of dirs) {
    let names: string[];
    try { names = readdirSync(dir); readable++; } catch { continue; }
    for (const name of names) {
      const mt = IPS.exec(name);
      if (!mt) continue;
      const ts = new Date(+mt[2]!, +mt[3]! - 1, +mt[4]!, +mt[5]!, +mt[6]!, +mt[7]!).getTime(), age = (nowMs - ts) / 1000;
      if (!(age >= -60 && age <= CRASH_WINDOW_S)) continue;
      const g = groups.get(mt[1]!);
      if (!g) groups.set(mt[1]!, { count: 1, newest: ts, path: join(dir, name) });
      else { g.count++; if (ts > g.newest) { g.newest = ts; g.path = join(dir, name); } }
    }
  }
  if (!readable) return null;
  const out: CrashGroup[] = [];
  for (const [process, g] of groups) {
    const text = head(g.path, 8192);
    if (!text) continue;
    const bug = text.match(/"bug_type"\s*:\s*"(\d+)"/)?.[1], platform = Number(text.match(/"platform"\s*:\s*(\d+)/)?.[1] ?? Number.NaN), path = (text.match(/"procPath"\s*:\s*"([^"]+)"/)?.[1] ?? "").replaceAll("\\/", "/"); // reports escape the slashes
    if (bug !== "309") continue;
    const simulator = platform === 7;
    if (simulator && !path.includes(".app/")) continue;
    out.push({ process, count: g.count, newestAgeS: Math.max(0, (nowMs - g.newest) / 1000), simulator });
  }
  return out;
}

/** Every reading the watchers already wrote, plus the OS's own counters. Readings a caller holds (the running scan, Pulse's health, the cloud's view, what was caught) arrive empty and are filled by it. */
export function readInputs(now: Date = new Date()): Inputs {
  const dir = stateDir(), cursor = <T>(name: string): T | null => readJson<T | null>(join(dir, "cursors", name), null);
  const running = cursor<{ procs?: number; baseline?: number; exploding?: boolean; top?: string; stragglers?: Record<string, { kind: string; label: string }> }>("running.json");
  const readers = cursor<{ readers?: Inputs["readers"] }>("readers.json"), store = cursor<{ reachable?: boolean }>("store.json"), services = cursor<Inputs["services"]>("services.json");
  const pegLine = tail(lifeosPath("MEMORY", "OBSERVABILITY", "pegwatch.jsonl"), 4096)?.text.trimEnd().split("\n").pop();
  let peg: Inputs["machine"]["peg"] = null;
  try { const r = pegLine ? JSON.parse(pegLine) as { ts?: string; cpu?: number | null; gpu?: number | null } : null; if (r && typeof r.ts === "string") peg = { ts: r.ts, cpu: typeof r.cpu === "number" ? r.cpu : null, gpu: typeof r.gpu === "number" ? r.gpu : null }; } catch { /* no sample */ }
  const loops = readJson<{ updated?: string; loops?: { kind: string; title: string }[] } | null>(lifeosPath("MEMORY", "STATE", "open-loops.json"), null);
  let disk: Inputs["disk"] = null;
  try { const s = statfsSync(os.homedir()); disk = { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }; } catch { /* no reading */ }
  let files: Inputs["files"] = null;
  try { files = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const st = statSync(join(dir, e.name)); return { name: e.name, bytes: st.size, ageS: Math.max(0, (now.getTime() - st.mtimeMs) / 1000) }; }); } catch { /* no reading */ }
  const load = os.loadavg();
  return {
    now,
    machine: { cores: os.cpus().length, load: load.length === 3 ? [load[0]!, load[1]!, load[2]!] : null, pressure: readPressure(now.getTime()), peg, crashes: readCrashes(now), procs: running && typeof running.procs === "number" ? { count: running.procs, baseline: typeof running.baseline === "number" ? running.baseline : null, exploding: running.exploding === true, top: running.top ?? null } : null },
    stragglers: running ? Object.values(running.stragglers ?? {}).map(({ kind, label }) => ({ kind, label })) : null,
    scan: null,
    tickTs: readJson<{ ts?: string } | null>(join(dir, "last-tick.json"), null)?.ts ?? null,
    readers: readers?.readers ?? null,
    beats: heartbeatReport(now, dir),
    store: store ? { reachable: typeof store.reachable === "boolean" ? store.reachable : null } : null,
    outside: null,
    readMs: null,
    loops: loops && typeof loops.updated === "string" ? { updated: loops.updated, workflows: (loops.loops ?? []).filter((l) => l.kind === "workflow").map((l) => l.title), queues: (loops.loops ?? []).filter((l) => l.kind === "queue").map((l) => l.title) } : null,
    services: services && Array.isArray(services.expected) && Array.isArray(services.loaded) ? services : null,
    pulse: null,
    disk,
    files,
    caught: [], caught_total: 0, caught_window_hours: 24, texts_failed: null,
  };
}
