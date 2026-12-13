/**
 * Fleet Pulse module (Pulse ISA F34): the ships and their skiffs behind /fleet.
 *
 * Fleet owns everything this shows: the roster, the check state Fleet writes every few minutes, the skiff commands and
 * the skiff-run rows Fleet writes to Replay. This module only reads them and serves:
 *   GET /api/fleet → { generatedAt, checkedAt, stale, machines[], skiffs{}, runs[], counts }
 *
 * Skiffs are listed live with Fleet's own skiffList (over Fleet's SSH transport) at most every 30 s; runs are folded
 * from Replay in a child process (scan is synchronous and the record is large), incrementally after the first read,
 * so the Pulse event loop never waits on either. The payload never carries an SSH host or an address.
 *
 * `placed` is the runs Fleet placed on a machine and still has out (Fleet ISA ISC-1555), read with the status line's own
 * reader (FLEET/lib/use.ts allUse): worker agent runs, heavy commands, skiffs, batch job heads and browser checks, which
 * the process scan of a machine misses. It carries host, kind, label and start only: never a session id, pid or run id.
 */
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { callerRefusedResponse, moduleCallerRefusal } from "../lib/module-caller.ts";
import { lifeosDir, loadRoster, loadState } from "../../FLEET/lib/roster";
import { allUse, type Alive, type UseKind } from "../../FLEET/lib/use";
import { BASE, launchedAt } from "../../FLEET/lib/skiff";
import { activityRead, type Activity, type Mode, type WorkKind } from "../../FLEET/lib/activity";
import { invariant } from "../../TOOLS/Invariant";
import type { FleetState, MachineState } from "../../FLEET/lib/types";

const noStore = { "Cache-Control": "no-store" };
export const STALE_S = 15 * 60;
const SKIFF_TTL_MS = 30_000;
const RUNS_TTL_MS = 10_000;
/** A launch with no strike row and no skiff on the machine's live list is still drawn out for this long (list lag). */
const LAUNCH_GRACE_MS = 2 * 60_000;
const RUNS_KEEP = 300;
const RUNS_DAYS = 14;

export interface MachineView {
  name: string; os: string; self: boolean; reachable: boolean; error: string | null; checkedAt: string | null;
  chip: string | null; model: string | null; cores: number | null; ramGb: number | null; gpu: { model: string; gb: number } | null;
  load: { load1: number; cpuPct: number; memPct: number; memUsedGb: number } | null;
  inference: { ok: boolean; why: string | null; loaded: string | null; models: number };
  jobs: { ok: boolean; slots: number; why: string | null };
  skiff: { ready: boolean; reason: string | null; lima: string | null };
  /** Set while Fleet reads the machine as struggling (Fleet ISA ISC-248): it takes no new work until a check reads it clear. */
  trouble: { kind: "memory" | "disk" | "overloaded"; detail: string } | null;
  /** How automatic placement treats it (Fleet ISA ISC-263). */
  placement: "prefer" | "normal" | "less" | "manual";
}
export interface SkiffView { name: string; status: string; base: boolean }
/** What a ship is doing now (ISC-703), from Fleet's activity read; labels only, never arguments or paths. */
export interface WorkView {
  at: string; mode: Mode; ship: number; skiff: number; other: number; gpu: number | null;
  procs: { kind: WorkKind; label: string; family: string; pct: number; memGb: number; startedAt: string; work: boolean; approx?: true; count?: number; gpu?: true; gpuInferred?: true }[];
}
export interface TrailPoint { t: number; ship: number; skiff: number; other: number; gpu?: number | null }
/** A recognised ship process seen over the last 24 hours: from its start (read from its running time) to its last sighting. */
export interface ShipJob { machine: string; kind: WorkKind; label: string; family?: string; startedAt: string; lastSeen: string; /** Seen in the ship's latest read: the one fact every view uses to say a job is running (ISC-739). */ live: boolean; /** Ran on the GPU (Fleet ISC-94). */ gpu?: true }
export interface RunView { at: string; machine: string; skiff: string; exit: number; seconds: number; label?: string | null }
export interface LaunchView { at: string; machine: string; skiff: string; label: string | null }
/** A run Fleet placed on a machine and still has out (ISC-1555): the status line's own words, no session, pid or run id. */
export interface PlacedView { host: string; kind: UseKind; label: string; startedAt: string }
/** The most runs one machine lists, the same cap the status line draws. */
export const PLACED_MAX = 12;
/** A skiff out right now: launched, not yet struck (ISC-701). */
export interface ActiveView { machine: string; skiff: string; label: string | null; startedAt: string; status: string }

const TROUBLE_KINDS: readonly string[] = ["memory", "disk", "overloaded"];
/**
 * Error text as the page may show it (ISC-685: never an address or SSH host). Fleet's errors are the last line of ssh's
 * or fetch's own message, which names the host it tried; this drops URLs, addresses and host names and keeps the reason.
 */
export function scrub(text: string): string {
  return String(text)
    .replace(/\bhttps?:\/\/\S+/gi, "the machine")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "the machine")
    .replace(/\[?(?:(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}|::[0-9a-f]{0,4})\]?(?::\d+)?/gi, "the machine")
    .replace(/\b(connect to host|resolve hostname|to host|hostname) \S+/gi, (_m, w: string) => `${w} (name withheld)`)
    .replace(/\b[\w-]+(?:\.[\w-]+)*\.(?:lan|local|internal|home|ts\.net)\b/gi, "the machine")
    .slice(0, 160);
}

/** One machine as the page draws it, from Fleet's check row alone (ISC-685, ISC-688). */
export function machineView(name: string, os: string, self: boolean, s: MachineState | undefined, prefer?: "prefer" | "less" | "manual"): MachineView {
  const f = s?.facts ?? null, c = s?.capabilities;
  return {
    name, os, self, reachable: !!s?.reachable, error: s?.error ? scrub(s.error) : null, checkedAt: s?.at ?? null,
    chip: f?.chip ?? null, model: f?.model ?? null, cores: f?.cores ?? null, ramGb: f?.ramGb ?? null, gpu: f?.gpu ?? null,
    load: f?.load ? { load1: f.load.load1, cpuPct: f.load.cpuPct, memPct: f.load.memPct, memUsedGb: f.load.memUsedGb } : null,
    inference: { ok: !!c?.inference, why: c?.why.inference ? scrub(c.why.inference) : null, loaded: f?.modelServer.loaded[0] ?? null, models: f?.modelServer.installed.length ?? 0 },
    jobs: { ok: !!c?.jobs, slots: c?.slots ?? 0, why: c?.why.jobs ?? null },
    // Ready only when Fleet's own probe said so; a machine probed before ISC-81 reads not probed, never ready.
    skiff: { ready: f?.skiff?.ready === true, reason: f?.skiff?.ready ? null : (f?.skiff?.reason ?? (f ? "not probed for Lima yet" : "unreachable")), lima: f?.tools.lima ?? null },
    // Fleet's own words for the trouble: figures only, never a host, path or process argument. Only for a machine that
    // answered: a down machine's last known trouble is Fleet's bookkeeping, and the page already draws it as down.
    trouble: s?.reachable && s.trouble && TROUBLE_KINDS.includes(s.trouble.kind) && typeof s.trouble.detail === "string" ? { kind: s.trouble.kind, detail: scrub(s.trouble.detail) } : null,
    placement: prefer ?? "normal",
  };
}

export const isStale = (state: FleetState | null, nowMs = Date.now()) => !state || (nowMs - Date.parse(state.at)) / 1000 > STALE_S;

/** `limactl list` lines ("name status") as skiffs, the base marked. */
export function parseSkiffs(out: string): SkiffView[] {
  return out.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("skiff-")).map((l) => {
    const [name, status] = l.split(/\s+/);
    return { name: name!, status: status ?? "Unknown", base: name === BASE };
  });
}

// ── live skiffs and ship work, one read per ship ──────────────────────────────────────────────────────────────────
let skiffs: Record<string, SkiffView[] | { error: string }> = {};
let work: Record<string, WorkView> = {};
const trail: Record<string, TrailPoint[]> = {};
const shipJobs = new Map<string, ShipJob>();
const TRAIL_MS = 2 * 3600_000, JOBS_MS = 24 * 3600_000;
let skiffsAt = 0, skiffsBusy = false;

export const workView = (a: Activity): WorkView => ({
  at: a.at, mode: a.mode, ship: a.ship, skiff: a.skiff, other: a.other, gpu: a.gpu,
  // Work first, so a light training run is never pushed off the list by busier background processes.
  procs: [...a.procs.filter((p) => p.work), ...a.procs.filter((p) => !p.work).slice(0, 3)].slice(0, 10).map((p) => ({ kind: p.kind, label: p.label, family: p.family, pct: p.pct, memGb: p.memGb, startedAt: p.startedAt, work: p.work, ...(p.approx ? { approx: true as const } : {}), ...(p.count ? { count: p.count } : {}), ...(p.gpu ? { gpu: true as const } : {}), ...(p.gpuInferred ? { gpuInferred: true as const } : {}) })),
});

/** A ship's jobs are running only while its latest read sees them: a read that does not list a job, or that failed, ends it (ISC-739). */
export function endJobs(machine: string, jobs: Map<string, ShipJob>) {
  for (const j of jobs.values()) if (j.machine === machine) j.live = false;
}

/** Folds one read into the trail and the ship-job record (ISC-703). Skiff processes are left to the Replay rows. */
export function foldActivity(machine: string, a: Activity, st: { trail: Record<string, TrailPoint[]>; jobs: Map<string, ShipJob> }, nowMs = Date.now()) {
  const t = (st.trail[machine] ??= []);
  t.push({ t: nowMs, ship: a.ship, skiff: a.skiff, other: a.other, gpu: a.gpu });
  while (t.length && nowMs - t[0]!.t > TRAIL_MS) t.shift();
  endJobs(machine, st.jobs);
  for (const p of a.procs) {
    if (!p.work || p.kind === "skiff") continue;
    const key = `${machine}:${p.pid}:${p.label}`;
    const prev = st.jobs.get(key);
    st.jobs.set(key, { machine, kind: p.kind, label: p.label, family: p.family, startedAt: prev?.startedAt ?? p.startedAt, lastSeen: new Date(nowMs).toISOString(), live: true, ...(p.gpu || prev?.gpu ? { gpu: true as const } : {}) });
  }
  for (const [k, j] of st.jobs) if (nowMs - Date.parse(j.lastSeen) > JOBS_MS) st.jobs.delete(k);
}

async function refreshSkiffs() {
  if (skiffsBusy || Date.now() - skiffsAt < SKIFF_TTL_MS) return;
  skiffsBusy = true;
  try {
    const roster = loadRoster();
    const next: typeof skiffs = {}, nextWork: typeof work = {};
    await Promise.all(roster.machines.map(async (m) => {
      try {
        const r = await activityRead(m);
        if (!r.ok) { next[m.name] = { error: scrub(r.error) }; endJobs(m.name, shipJobs); return; }
        next[m.name] = r.activity.vms.filter((v) => v.name.startsWith("skiff-")).map((v) => ({ name: v.name, status: v.status, base: v.name === BASE }));
        nextWork[m.name] = workView(r.activity);
        foldActivity(m.name, r.activity, { trail, jobs: shipJobs });
      } catch (e) { next[m.name] = { error: scrub(String((e as Error).message ?? e)) }; endJobs(m.name, shipJobs); }
    }));
    skiffs = next; work = nextWork; skiffsAt = Date.now();
    saveHistory();
  } finally { skiffsBusy = false; }
}

// ── history survives a restart and is sampled whether or not the page is open (ISC-703) ─────────────────────────────
const HISTORY = join(import.meta.dir, "..", "..", "MEMORY", "STATE", "fleet-activity.json");
let saveFailed = false;
function saveHistory(path = HISTORY) {
  try {
    for (const pts of Object.values(trail)) for (const p of pts) invariant(Number.isFinite(p.t) && Number.isFinite(p.ship) && Number.isFinite(p.skiff) && Number.isFinite(p.other), "fleet trail point must be finite");
    mkdirSync(join(path, ".."), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify({ trail, jobs: [...shipJobs.entries()] }));
    renameSync(tmp, path);
    saveFailed = false;
  } catch (e) {
    if (e instanceof Error && e.name === "InvariantViolation") throw e;
    // A failed save loses at most one sample and the next read writes again; say so once, not every 30 s.
    if (!saveFailed) console.error(`[fleet] history save failed: ${(e as Error).message}`);
    saveFailed = true;
  }
}
export function loadHistory(path = HISTORY, nowMs = Date.now()) {
  if (!existsSync(path)) return;
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as { trail?: Record<string, TrailPoint[]>; jobs?: [string, ShipJob][] };
    for (const [m, pts] of Object.entries(j.trail ?? {})) trail[m] = pts.filter((p) => nowMs - p.t <= TRAIL_MS);
    for (const [k, v] of j.jobs ?? []) if (nowMs - Date.parse(v.lastSeen) < JOBS_MS) shipJobs.set(k, { ...v, live: false });
  } catch { /* an unreadable history starts empty */ }
}

// ── runs from Replay, folded in a child process ───────────────────────────────────────────────────────────────────
let runs: RunView[] = [];
let launches: LaunchView[] = [];
let runOffsets: Record<string, number> | undefined;
let runsAt = 0, runsBusy = false, runsError: string | null = null;
const RUNS_CHILD = join(import.meta.dir, "fleet-runs.ts");
async function refreshRuns() {
  if (runsBusy || Date.now() - runsAt < RUNS_TTL_MS) return;
  runsBusy = true;
  try {
    const fromDate = new Date(Date.now() - RUNS_DAYS * 86400_000).toISOString().slice(0, 10);
    const p = Bun.spawn([process.execPath, RUNS_CHILD, JSON.stringify({ fromDate, since: runOffsets })], { stdout: "pipe", stderr: "pipe" });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    if (code !== 0) { runsError = `run reader exited ${code}`; return; }
    const j = JSON.parse(out) as { runs: RunView[]; launches?: LaunchView[]; offsets: Record<string, number> };
    const seen = new Set(runs.map((r) => `${r.machine}:${r.skiff}`));
    runs = [...runs, ...j.runs.filter((r) => !seen.has(`${r.machine}:${r.skiff}`))].sort((a, b) => a.at.localeCompare(b.at)).slice(-RUNS_KEEP);
    const seenL = new Set(launches.map((r) => `${r.machine}:${r.skiff}`));
    const cutoff = new Date(Date.now() - RUNS_DAYS * 86400_000).toISOString();
    launches = [...launches, ...(j.launches ?? []).filter((r) => !seenL.has(`${r.machine}:${r.skiff}`))].filter((l) => l.at >= cutoff).sort((a, b) => a.at.localeCompare(b.at)).slice(-RUNS_KEEP * 2);
    runOffsets = j.offsets; runsAt = Date.now(); runsError = null;
  } catch (e) { runsError = String((e as Error).message ?? e).slice(0, 160); }
  finally { runsBusy = false; }
}

const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };

/**
 * The skiffs out now (ISC-701): every launch with no strike row, while the machine's live list still shows it or the
 * launch is under two minutes old; plus any skiff on a live list that no launch row names (started outside a Fleet
 * run), dated from its name. A struck skiff is never drawn out.
 */
export function activeSkiffs(live: { skiffs: typeof skiffs; runs: RunView[]; launches?: LaunchView[] }, nowMs = Date.now()): ActiveView[] {
  const struck = new Set(live.runs.map((r) => `${r.machine}:${r.skiff}`));
  const listed = new Map<string, { machine: string; skiff: string; status: string }>();
  for (const [machine, v] of Object.entries(live.skiffs)) if (Array.isArray(v)) for (const k of v) if (!k.base) listed.set(`${machine}:${k.name}`, { machine, skiff: k.name, status: k.status });
  const out = new Map<string, ActiveView>();
  for (const l of live.launches ?? []) {
    const key = `${l.machine}:${l.skiff}`;
    if (struck.has(key)) continue;
    const onList = listed.get(key), age = nowMs - Date.parse(l.at);
    const listKnown = Array.isArray(live.skiffs[l.machine]);
    if (!onList && age > (listKnown ? LAUNCH_GRACE_MS : 60 * 60_000)) continue;
    out.set(key, { machine: l.machine, skiff: l.skiff, label: l.label, startedAt: l.at, status: onList?.status ?? "Starting" });
  }
  for (const [key, k] of listed) {
    if (out.has(key) || struck.has(key)) continue;
    out.set(key, { machine: k.machine, skiff: k.skiff, label: null, startedAt: new Date(launchedAt(k.skiff) ?? nowMs).toISOString(), status: k.status });
  }
  return [...out.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** One point a minute for the page: the sampler keeps every read, the payload does not need to (about 120 per ship). */
export function thinTrail(t: Record<string, TrailPoint[]>): Record<string, TrailPoint[]> {
  const out: Record<string, TrailPoint[]> = {};
  for (const [m, pts] of Object.entries(t)) {
    const by = new Map<number, TrailPoint>();
    for (const p of pts) by.set(Math.floor(p.t / 60_000), p);
    out[m] = [...by.values()];
  }
  return out;
}

/**
 * Every live run Fleet has out from this Mac, oldest first (ISC-1555): the status line's one source, read only and
 * lock-free. A root with no use folder is an empty list, never an error.
 */
export function placedRuns(root: string, nowMs = Date.now(), alive?: Alive): PlacedView[] {
  return allUse({ root, nowMs, ...(alive ? { alive } : {}) }).map((r) => ({ host: r.host, kind: r.kind, label: r.label, startedAt: r.at }));
}

const lastGoodSkiff = new Map<string, { ready: boolean; reason: string | null; lima: string | null }>();

export function buildStatus(state: FleetState | null, roster: { machines: { name: string; os: string; self?: true; prefer?: "prefer" | "less" | "manual" }[] }, live: { skiffs: typeof skiffs; runs: RunView[]; launches?: LaunchView[]; work?: Record<string, WorkView>; trail?: Record<string, TrailPoint[]>; shipJobs?: ShipJob[]; placed?: PlacedView[] }, nowMs = Date.now()) {
  const by = new Map((state?.machines ?? []).map((m) => [m.name, m]));
  const machines = roster.machines.map((m) => machineView(m.name, m.os, !!m.self, by.get(m.name), m.prefer));
  // The last good skiff readiness per ship, so one timed-out check does not turn a skiff-ready ship into "can't launch
  // skiffs".
  for (const m of machines) if (m.reachable && !m.error) lastGoodSkiff.set(m.name, m.skiff);
  // A ship that answered an activity read in the last three minutes is up, whatever its hardware check said: on a loaded
  // Mac the check itself can time out (exit 143), which would draw a working machine as down (Pulse ISA ISC-721).
  for (const m of machines) {
    const v = live.work?.[m.name];
    if (!m.reachable && v && nowMs - Date.parse(v.at) < 3 * 60_000) {
      m.reachable = true; m.error = `hardware check failed (${m.error ?? "no answer"}); it answered an activity read`;
      const good = lastGoodSkiff.get(m.name);
      if (!m.skiff.ready) m.skiff = good ?? { ...m.skiff, reason: "its last hardware check timed out, so whether it can launch skiffs is not known yet" };
    }
  }
  const up = machines.filter((m) => m.reachable);
  // Placed runs, per machine on the roster and capped as the status line caps them, so the page and the line list the same runs.
  const perHost = new Map<string, number>();
  const placed = (live.placed ?? []).filter((p) => {
    if (!machines.some((m) => m.name === p.host)) return false;
    const n = (perHost.get(p.host) ?? 0) + 1;
    perHost.set(p.host, n);
    return n <= PLACED_MAX;
  }).map((p) => ({ host: p.host, kind: p.kind, label: p.label, startedAt: p.startedAt }));
  const active = activeSkiffs(live, nowMs);
  const day = live.runs.filter((r) => nowMs - Date.parse(r.at) < 86400_000);
  // A short-lived skiff can start between activity reads. Its active run record can still lift the ship's mode.
  const outBy = new Map<string, number>();
  for (const k of active) outBy.set(k.machine, (outBy.get(k.machine) ?? 0) + 1);
  const w: Record<string, WorkView> = {};
  for (const [name, v] of Object.entries(live.work ?? {})) {
    const lifted: Mode = outBy.get(name) ? (v.mode === "ship" || v.mode === "both" ? "both" : "skiffs") : v.mode;
    w[name] = lifted === v.mode ? v : { ...v, mode: lifted };
  }
  // Fleet-wide cores in use by kind (ISC-704): each ship's shares times its cores; a ship with no read counts as unknown.
  const cpu = { ship: 0, skiff: 0, other: 0, idle: 0, unknown: 0 };
  const modes = { idle: 0, ship: 0, skiffs: 0, both: 0, down: 0, unread: 0, failed: 0 };
  for (const m of machines) {
    const cores = m.cores ?? 0, a = w[m.name];
    if (!m.reachable) { modes.down++; cpu.unknown += cores; continue; }
    if (!a) { const sk = live.skiffs[m.name]; if (sk && !Array.isArray(sk)) modes.failed++; else modes.unread++; cpu.unknown += cores; continue; }
    modes[a.mode]++;
    const ship = (a.ship / 100) * cores, skiff = (a.skiff / 100) * cores, other = (a.other / 100) * cores;
    cpu.ship += ship; cpu.skiff += skiff; cpu.other += other; cpu.idle += Math.max(0, cores - ship - skiff - other);
  }
  for (const k of Object.keys(cpu) as (keyof typeof cpu)[]) cpu[k] = Math.round(cpu[k] * 10) / 10;
  return {
    generatedAt: new Date(nowMs).toISOString(), checkedAt: state?.at ?? null, stale: isStale(state, nowMs),
    machines, skiffs: live.skiffs, runs: live.runs, active, placed,
    work: w, trail: thinTrail(live.trail ?? {}), shipJobs: (live.shipJobs ?? []).filter((j) => nowMs - Date.parse(j.lastSeen) < JOBS_MS),
    cpu, modes,
    counts: {
      machines: machines.length, up: up.length,
      cores: up.reduce((s, m) => s + (m.cores ?? 0), 0), ramGb: up.reduce((s, m) => s + (m.ramGb ?? 0), 0),
      gpuGb: up.reduce((s, m) => s + (m.gpu?.gb ?? 0), 0), slots: up.reduce((s, m) => s + m.jobs.slots, 0),
      inference: up.filter((m) => m.inference.ok).length, skiffReady: up.filter((m) => m.skiff.ready).length,
      skiffsOut: active.length, runs24h: day.length, failed24h: day.filter((r) => r.exit !== 0).length,
      medianSeconds: median(live.runs.slice(-50).map((r) => r.seconds)),
    },
  };
}

async function status() {
  void refreshSkiffs(); void refreshRuns();
  const roster = loadRoster();
  const unset = roster.machines.length === 0 ? { configured: false, reason: "No machines are listed in the fleet roster yet. Add the machines you want watched and they appear here." } : {};
  return { ...unset, ...buildStatus(loadState(), roster, { skiffs, runs, launches, work, trail, shipJobs: [...shipJobs.values()], placed: placedRuns(lifeosDir()) }), loading: { skiffs: skiffsAt === 0, runs: runsAt === 0 }, ...(runsError ? { errors: { runs: runsError } } : {}) };
}

/** What the sampler holds now: for tests and the status read. */
export const history = () => ({ trail, jobs: [...shipJobs.values()] });
let sampler: ReturnType<typeof setInterval> | null = null;
export function start() {
  loadHistory();
  void refreshSkiffs(); void refreshRuns();
  if (!sampler) { sampler = setInterval(() => void refreshSkiffs(), SKIFF_TTL_MS + 1000); (sampler as { unref?: () => void }).unref?.(); }
}

export async function handleRequest(req: Request, pathname: string, peerAddress?: string | null): Promise<Response | null> {
  if (!pathname.startsWith("/api/fleet")) return null;
  const refusal = moduleCallerRefusal(req, peerAddress);
  if (refusal) return callerRefusedResponse(refusal);
  if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
  if (pathname === "/api/fleet" || pathname === "/api/fleet/") return Response.json(await status(), { headers: noStore });
  return null;
}

export function health(): { running: boolean } { return { running: true }; }
