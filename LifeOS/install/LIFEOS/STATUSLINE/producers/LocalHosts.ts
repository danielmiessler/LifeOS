import type { Cache } from "../Cache";
import type { FleetState, Load } from "../../FLEET/lib/types";
import type { RefreshJob } from "./Background";
import { invariant } from "../../TOOLS/Invariant";

/**
 * The local model hosts (Fleet's inference machines, the Router's local lane): which are up, what each has installed
 * and loaded. The refresher probes them at most once a minute into one cache file; the MODELS row and the SUBROUTER
 * section read only that file, so a render never touches the network (Router ISA R186, SubRouter ISA ISC-83).
 * The host names are the Fleet machine names, so the Fleet rows pick up what each machine has loaded by name.
 */
export const LOCAL_HOSTS_FILE = "local-hosts.json";
/** Seconds between probes. */
export const LOCAL_HOSTS_TTL = 60;
/** A reading older than this is stale: its hosts draw `--` and their models leave the ladder (SubRouter ISA ISC-84). */
export const LOCAL_HOSTS_STALE = 600;

export interface LocalHost { host: string; up: boolean; models: string[]; loaded: string[] }
export interface LocalHosts { at: number; hosts: LocalHost[] }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The cached reading, or null when there is none or it does not parse. */
export function readLocalHosts(cache: Cache): LocalHosts | null {
  const raw = cache.json(LOCAL_HOSTS_FILE) as { at?: unknown; hosts?: unknown } | null;
  if (!raw || typeof raw.at !== "number" || !Array.isArray(raw.hosts)) return null;
  const hosts = raw.hosts.flatMap((h) => {
    const o = h as Record<string, unknown> | null;
    return o && typeof o.host === "string" ? [{ host: o.host, up: o.up === true, models: strings(o.models), loaded: strings(o.loaded) }] : [];
  });
  return { at: raw.at, hosts };
}

/** True when the reading is too old to trust. */
export const localHostsStale = (r: LocalHosts, now: number): boolean => now - r.at > LOCAL_HOSTS_STALE;

/** Every model installed on a host that was up in a fresh reading; empty when there is no fresh reading. */
export function installedLocal(cache: Cache): Set<string> {
  const r = readLocalHosts(cache);
  if (!r || localHostsStale(r, cache.now)) return new Set();
  return new Set(r.hosts.filter((h) => h.up).flatMap((h) => h.models));
}

/** One probe of every configured host; null when this install has no local lane. */
async function liveStatus(): Promise<LocalHost[] | null> {
  const lane = await import("../../TOOLS/LocalModel");
  let cfg: ReturnType<typeof lane.loadConfig>;
  try { cfg = lane.loadConfig(); } catch { return null; }
  return lane.status(cfg);
}

export function localHostsRefresh(cache: Cache, deps: { status: () => Promise<LocalHost[] | null> } = { status: liveStatus }): RefreshJob | null {
  const prev = readLocalHosts(cache);
  if (prev && cache.now - prev.at < LOCAL_HOSTS_TTL) return null;
  return {
    name: "local-hosts",
    async run() {
      const hosts = await deps.status();
      if (hosts) cache.put(LOCAL_HOSTS_FILE, `${JSON.stringify({ at: cache.now, hosts })}\n`);
    },
  };
}

// ─── The Fleet reading (Fleet ISA ISC-5) ───────────────────────────────────────────────────────────────────────────
// Fleet's own check (LIFEOS/FLEET/lib/check.ts) is the only hardware probe. Every 5 minutes this job runs it and writes
// the result as one cache file, so the status line probes nothing itself and a render reads only the cache.

export const FLEET_FILE = "fleet-hosts.json";
/** Seconds between Fleet checks. */
export const FLEET_TTL = 300;
/** A Fleet reading older than this draws `Fleet --` and hollow dots (Fleet ISA ISC-22). */
export const FLEET_STALE = 1800;

type Why = { inference?: string; jobs?: string };
/** One enrolled machine as the Fleet reading holds it; null figures were never measured. */
/** The OS and chip facts a machine row draws (Fleet ISA ISC-42); absent until a check has read them. */
export interface FleetSpec { os?: "macos" | "linux"; osVersion?: string; chip?: string; gpu?: string; model?: string }
/** Whose memory a machine's GPU uses (Fleet ISA ISC-96): the cards' own, the machine's RAM, or there is no GPU Fleet can use. */
export type GpuMem = "own" | "shared" | "none";
const gpuMemOf = (v: unknown): GpuMem | undefined => (v === "own" || v === "shared" || v === "none" ? v : undefined);
export interface FleetHost extends FleetSpec { host: string; reach: boolean; inference: boolean; jobs: boolean; slots: number; cores: number | null; ramGb: number | null; gpuGb: number | null; why: Why;
  /** Absent on a reading written before the check carried it; the row then draws no GPU MEM column (ISC-97). */
  gpuMem?: GpuMem;
  /** The coordinator itself (Fleet ISA ISC-52, ISC-55). */
  self?: true;
  /** The load this check read; never carried from an earlier check, so a down machine has none (ISC-48). */
  load?: Load;
  /** Behind the official Fleet install on an auto piece (Fleet ISA ISC-231); a machine blocked only on named prereq steps is not. */
  installBehind?: true;
  /** What an up machine is struggling with on this check (Fleet ISA ISC-248, ISC-250); absent when it is fine. */
  trouble?: TroubleKind }
export type TroubleKind = "memory" | "disk" | "overloaded";
const troubleOf = (v: unknown): TroubleKind | undefined => (v === "memory" || v === "disk" || v === "overloaded" ? v : undefined);
export interface Fleet { at: number; hosts: FleetHost[] }

/** The Fleet reading in the cache, or null when there is none or it does not parse. */
export function readFleet(cache: Cache): Fleet | null {
  const raw = cache.json(FLEET_FILE) as { at?: unknown; hosts?: unknown } | null;
  if (!raw || typeof raw.at !== "number" || !Array.isArray(raw.hosts)) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  // A reading written before Fleet owned the probe has no capability fields: it reads as no reading, so the next refresh replaces it at once.
  if (raw.hosts.some((h) => typeof (h as { inference?: unknown } | null)?.inference !== "boolean")) return null;
  const hosts = raw.hosts.flatMap((h) => {
    const o = h as Record<string, unknown> | null;
    if (!o || typeof o.host !== "string") return [];
    const w = (o.why ?? {}) as Record<string, unknown>;
    const why: Why = { ...(typeof w.inference === "string" ? { inference: w.inference } : {}), ...(typeof w.jobs === "string" ? { jobs: w.jobs } : {}) };
    return [{ host: o.host, reach: o.reach === true, inference: o.inference === true, jobs: o.jobs === true, slots: num(o.slots) ?? 0,
      cores: num(o.cores), ramGb: num(o.ramGb), gpuGb: num(o.gpuGb), why, ...specOf(o), ...(gpuMemOf(o.gpuMem) ? { gpuMem: gpuMemOf(o.gpuMem)! } : {}),
      ...(o.self === true ? { self: true as const } : {}), ...(loadOf(o.load) ? { load: loadOf(o.load)! } : {}), ...(o.installBehind === true ? { installBehind: true as const } : {}),
      ...(troubleOf(o.trouble) ? { trouble: troubleOf(o.trouble)! } : {}) }];
  });
  return { at: raw.at, hosts };
}

/** A load reading with every figure a finite number, else undefined (Fleet ISA ISC-48). */
export function loadOf(v: unknown): Load | undefined {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return undefined;
  const ks = ["load1", "cpuPct", "memUsedGb", "memPct"] as const;
  if (!ks.every((k) => typeof o[k] === "number" && Number.isFinite(o[k]))) return undefined;
  const g = o.gpuMemUsedGb;
  return { load1: o.load1 as number, cpuPct: o.cpuPct as number, memUsedGb: o.memUsedGb as number, memPct: o.memPct as number,
    ...(typeof g === "number" && Number.isFinite(g) ? { gpuMemUsedGb: g } : {}) };
}

/** The spec fields present on a raw row, so a reading written before ISC-42 parses unchanged. */
function specOf(o: Record<string, unknown>): FleetSpec {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const os = o.os === "macos" || o.os === "linux" ? o.os : undefined;
  const spec: FleetSpec = { os, osVersion: str(o.osVersion), chip: str(o.chip), gpu: str(o.gpu), model: str(o.model) };
  return Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) as FleetSpec;
}

/** Fleet's check of every enrolled machine, as the cache rows. A machine that does not answer keeps its last measured figures. */
export function fleetHosts(state: FleetState, prev: Fleet | null): FleetHost[] {
  return state.machines.map((m) => {
    const last = prev?.hosts.find((h) => h.host === m.name);
    const f = m.facts;
    const gpuMem: GpuMem | undefined = f ? (f.gpu ? (f.gpu.unified ? "shared" : "own") : "none") : last?.gpuMem;
    return { host: m.name, reach: m.reachable, ...(gpuMem ? { gpuMem } : {}), inference: m.capabilities.inference, jobs: m.capabilities.jobs, slots: m.capabilities.slots,
      cores: f?.cores ?? last?.cores ?? null, ramGb: f?.ramGb ?? last?.ramGb ?? null, gpuGb: f ? (f.gpu?.gb ?? 0) : (last?.gpuGb ?? null), why: m.capabilities.why,
      ...specOf(f ? { os: f.os, osVersion: f.osVersion, chip: f.chip, gpu: f.gpu?.model, model: f.model } : { ...last }),
      ...(m.self ? { self: true as const } : {}), ...(m.reachable && f?.load ? { load: f.load } : {}), ...(m.reachable && m.install?.behind ? { installBehind: true as const } : {}),
      ...(m.reachable && m.trouble ? { trouble: m.trouble.kind } : {}) };
  });
}

async function liveCheck(): Promise<FleetState> {
  const { checkAll } = await import("../../FLEET/lib/check");
  const { ReplaySink } = await import("../../FLEET/lib/sink");
  return checkAll({ deep: false, sink: new ReplaySink() });
}

/**
 * The Fleet reading job (Fleet ISA ISC-5): runs Fleet's check and writes the cache from the state it returns. The TTL is
 * the old 5 minutes. With no machine enrolled it writes a reading with no rows, so the section draws none.
 */
export function fleetRefresh(cache: Cache, deps: { check: () => Promise<FleetState> } = { check: liveCheck }): RefreshJob | null {
  const prev = readFleet(cache);
  if (prev && cache.now - prev.at < FLEET_TTL) return null;
  return {
    name: "fleet-hosts",
    async run() {
      const state = await deps.check();
      cache.put(FLEET_FILE, `${JSON.stringify({ at: cache.now, hosts: fleetHosts(state, prev) })}\n`);
    },
  };
}

// ─── The light load reading (Fleet ISA ISC-50) ──────────────────────────────────────────────────────────────────────
// Fleet's own light read (LIFEOS/FLEET/lib/check.ts readLoads): one short command per machine, every minute, into its
// own file, so a row's CPU and memory are about a minute old while the full five-minute check stays as it is.

export const FLEET_LOAD_FILE = "fleet-load.json";
/** Seconds between light reads. */
export const FLEET_LOAD_TTL = 60;
/** A light reading older than this is not drawn; the row falls back to the five-minute check's load. */
export const FLEET_LOAD_STALE = 180;

export interface FleetLoad { at: number; hosts: Record<string, Load> }

/** The cached light reading, or null when there is none or it does not parse. */
export function readFleetLoad(cache: Cache): FleetLoad | null {
  const raw = cache.json(FLEET_LOAD_FILE) as { at?: unknown; hosts?: unknown } | null;
  if (!raw || typeof raw.at !== "number" || !raw.hosts || typeof raw.hosts !== "object") return null;
  const hosts: Record<string, Load> = {};
  for (const [k, v] of Object.entries(raw.hosts as Record<string, unknown>)) { const l = loadOf(v); if (l) hosts[k] = l; }
  return { at: raw.at, hosts };
}

async function liveLoads(): Promise<Record<string, Load>> {
  const { readLoads } = await import("../../FLEET/lib/check");
  return readLoads();
}

/** The light load job: every minute, Fleet's light read into its own cache file (ISC-50). */
export function fleetLoadRefresh(cache: Cache, deps: { read: () => Promise<Record<string, Load>> } = { read: liveLoads }): RefreshJob | null {
  const prev = readFleetLoad(cache);
  if (prev && cache.now - prev.at < FLEET_LOAD_TTL) return null;
  return {
    name: "fleet-load",
    async run() { cache.put(FLEET_LOAD_FILE, `${JSON.stringify({ at: cache.now, hosts: await deps.read() })}\n`); },
  };
}

// ─── What each ship is running (Fleet ISA ISC-93) ──────────────────────────────────────────────────────────────────
// Fleet's activity read (LIFEOS/FLEET/lib/activity.ts, F13), taken from the sample Pulse already keeps of it (ISC-99) and
// folded here to two counts, the work running on the ship itself and the skiffs out from it, so the status line never
// holds a label or a path and never disagrees with the fleet page.

export const FLEET_ACTIVITY_FILE = "fleet-activity.json";
/** Seconds between activity reads. */
export const FLEET_ACTIVITY_TTL = 60;
/** An activity reading older than this is not drawn: no counts at all, never old ones. */
export const FLEET_ACTIVITY_STALE = 180;

/** One native job as Pulse's page lists it (ISC-102): labels are the safe ones Fleet's read builds (ISC-90), cut again here. */
export interface RunJob { kind: string; label: string; gpu?: true; pct?: number; startedAt?: string }
/** One skiff out; its label is null when no launch row named it. */
export interface RunSkiff { label: string | null; startedAt?: string }
export type RunMode = "idle" | "ship" | "skiffs" | "both";
/** One machine's counts and, when the read carried them, what it is running (ISC-102); null when its read failed. */
export type Runs = { ship: number; skiff: number; mode?: RunMode; gpuPct?: number; jobs?: RunJob[]; skiffs?: RunSkiff[] } | null;
const RUN_KINDS = new Set(["vm", "training", "labelling", "inference", "agent", "tool", "other"]);
const RUN_MODES = new Set(["idle", "ship", "skiffs", "both"]);
/** The most jobs or skiffs one machine's reading keeps; the counts stay true past it. */
export const RUN_LIST_MAX = 6;
const RUN_LABEL_MAX = 48;
const safeLabel = (v: unknown): string => (typeof v === "string" ? v.replace(/[^A-Za-z0-9 ._+-]/g, "").trim().slice(0, RUN_LABEL_MAX) : "");
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const isoTime = (v: unknown): string | undefined => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v) ? v : undefined);
/** One job from any source, reduced to the fields the status line draws; undefined when it has no label left. */
function runJob(p: unknown): RunJob | undefined {
  const o = p as Record<string, unknown> | null;
  const label = safeLabel(o?.label);
  if (!o || !label) return undefined;
  const pct = finite(o.pct), startedAt = isoTime(o.startedAt);
  return { kind: typeof o.kind === "string" && RUN_KINDS.has(o.kind) ? o.kind : "other", label, ...(o.gpu === true ? { gpu: true as const } : {}),
    ...(pct !== undefined ? { pct } : {}), ...(startedAt ? { startedAt } : {}) };
}
function runSkiff(k: unknown): RunSkiff {
  const o = (k ?? {}) as Record<string, unknown>;
  const startedAt = isoTime(o.startedAt);
  return { label: safeLabel(o.label) || null, ...(startedAt ? { startedAt } : {}) };
}
/** The detail fields of a reading, each kept only when well formed. */
function runDetail(o: { mode?: unknown; gpu?: unknown; gpuPct?: unknown }, jobs: unknown[] | undefined, skiffs: unknown[] | undefined): Omit<NonNullable<Runs>, "ship" | "skiff"> {
  const gpuPct = finite(o.gpuPct ?? o.gpu);
  return { ...(typeof o.mode === "string" && RUN_MODES.has(o.mode) ? { mode: o.mode as RunMode } : {}), ...(gpuPct !== undefined ? { gpuPct } : {}),
    ...(jobs ? { jobs: jobs.map(runJob).filter((j): j is RunJob => !!j).slice(0, RUN_LIST_MAX) } : {}),
    ...(skiffs ? { skiffs: skiffs.slice(0, RUN_LIST_MAX).map(runSkiff) } : {}) };
}
export interface FleetActivity { at: number; hosts: Record<string, Runs> }
/** The slice of Fleet's activity read the counts need. */
export interface ActivityIn { mode?: string; gpu?: number | null; vms: { status: string; skiff: boolean }[]; procs: { kind: string; label: string; work: boolean; pct?: number; gpu?: boolean; startedAt?: string }[] }

/**
 * Two counts from one activity read, used only when Pulse's sample is not to be had (ISC-99). Skiff runs are the skiff
 * instances running (the stopped base never counts). Ship runs are the work processes on the machine itself, by the same
 * rule that sets the ship's mode (ISC-92): a work process that is not a skiff, a non-skiff VM included. Every process the
 * read lists counts once, exactly as Pulse's page counts them; the read itself folds a job's helpers into one line.
 */
export function runCounts(a: ActivityIn): NonNullable<Runs> {
  const skiff = a.vms.filter((v) => v.skiff && v.status === "Running").length;
  const jobs = a.procs.filter((p) => p.work && p.kind !== "skiff");
  invariant(jobs.length >= 0 && skiff >= 0, "run counts cannot be negative");
  // Its own read knows a running skiff VM but not the job in it, so each is an unlabelled skiff (ISC-102).
  const detail = a.mode !== undefined ? runDetail({ mode: a.mode, gpu: a.gpu ?? undefined }, jobs, Array.from({ length: skiff }, () => ({}))) : {};
  return { ship: jobs.length, skiff, ...detail };
}

const runsOf = (v: unknown): Runs | undefined => {
  if (v === null) return null;
  const o = v as { ship?: unknown; skiff?: unknown; mode?: unknown; gpuPct?: unknown; jobs?: unknown; skiffs?: unknown } | undefined;
  if (!o || !Number.isInteger(o.ship) || !Number.isInteger(o.skiff)) return undefined;
  return { ship: o.ship as number, skiff: o.skiff as number, ...runDetail(o, Array.isArray(o.jobs) ? o.jobs : undefined, Array.isArray(o.skiffs) ? o.skiffs : undefined) };
};

/** The cached activity reading, or null when there is none or it does not parse. */
export function readFleetActivity(cache: Cache): FleetActivity | null {
  const raw = cache.json(FLEET_ACTIVITY_FILE) as { at?: unknown; hosts?: unknown } | null;
  if (!raw || typeof raw.at !== "number" || !raw.hosts || typeof raw.hosts !== "object") return null;
  const hosts: Record<string, Runs> = {};
  for (const [k, v] of Object.entries(raw.hosts as Record<string, unknown>)) { const r = runsOf(v); if (r !== undefined) hosts[k] = r; }
  return { at: raw.at, hosts };
}

/** A Pulse sample older than this is not drawn; the job reads the ships itself (ISC-99). Pulse samples every 31 seconds. */
export const PULSE_SAMPLE_STALE = 120;

/**
 * Each machine's counts from Pulse's own fleet read (`/api/fleet`), by the rule its page draws (ISC-99): native is the
 * work processes on the ship that are not skiffs, skiffs is the skiffs out from it (launched and not yet struck, which
 * catches a skiff that starts and ends between two reads). A machine Pulse could not read is null. Null overall when the
 * payload is not a sample or its newest read is past the limit, so the caller reads the ships itself.
 */
export function pulseRunCounts(status: unknown, names: string[], nowS: number): Record<string, Runs> | null {
  const s = status as { work?: unknown; active?: unknown } | null;
  if (!s || !s.work || typeof s.work !== "object" || !Array.isArray(s.active)) return null;
  const work = s.work as Record<string, { at?: unknown; procs?: unknown; mode?: unknown; gpu?: unknown } | null | undefined>;
  const reads = Object.values(work).map((w) => Date.parse(typeof w?.at === "string" ? w.at : "") / 1000).filter((t) => Number.isFinite(t));
  if (reads.length === 0 || nowS - Math.max(...reads) > PULSE_SAMPLE_STALE) return null;
  const out: Record<string, Runs> = {};
  for (const name of names) {
    const w = work[name];
    if (!w || !Array.isArray(w.procs)) { out[name] = null; continue; }
    const jobs = (w.procs as ({ kind?: unknown; work?: unknown } | null)[]).filter((p) => p?.work === true && p.kind !== "skiff");
    const skiffs = (s.active as ({ machine?: unknown } | null)[]).filter((k) => k?.machine === name);
    out[name] = { ship: jobs.length, skiff: skiffs.length, ...runDetail(w, jobs, skiffs) };
  }
  return out;
}

/** Pulse's sample over loopback, or null when Pulse does not answer in time. `PULSE_URL` moves it; a host that is not this machine is never asked. */
async function pulseSample(names: string[], nowS: number): Promise<Record<string, Runs> | null> {
  try {
    const u = new URL("/api/fleet", process.env.PULSE_URL || "http://localhost:31337");
    if (u.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return null;
    const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
    return r.ok ? pulseRunCounts(await r.json(), names, nowS) : null;
  } catch { return null; }
}

async function liveActivity(): Promise<Record<string, Runs>> {
  const [{ activityRead }, { loadRoster }] = await Promise.all([import("../../FLEET/lib/activity"), import("../../FLEET/lib/roster")]);
  // One sample for the status line and the page (ISC-99): Pulse already reads every ship twice a minute.
  const fromPulse = await pulseSample(loadRoster().machines.map((m) => m.name), Date.now() / 1000);
  if (fromPulse) return fromPulse;
  const got = await Promise.all(loadRoster().machines.map(async (m) => {
    const r = await activityRead(m, 15_000).catch(() => ({ ok: false as const, error: "" }));
    return [m.name, r.ok ? runCounts(r.activity) : null] as const;
  }));
  return Object.fromEntries(got);
}

/** The activity job: every minute, each machine's run counts into their own cache file (ISC-93). */
export function fleetActivityRefresh(cache: Cache, deps: { read: () => Promise<Record<string, Runs>> } = { read: liveActivity }): RefreshJob | null {
  const prev = readFleetActivity(cache);
  if (prev && cache.now - prev.at < FLEET_ACTIVITY_TTL) return null;
  return {
    name: "fleet-activity",
    async run() { cache.put(FLEET_ACTIVITY_FILE, `${JSON.stringify({ at: cache.now, hosts: await deps.read() })}\n`); },
  };
}

/**
 * The Fleet reading with each machine's run counts (ISC-93): `runs` is the counts while the activity reading is under
 * 3 minutes old, null for a machine whose read failed, and absent when the reading is stale or missing. Takes and
 * returns the raw cache JSON, like withFleetLoad.
 */
export function withFleetActivity(fleet: unknown, activity: unknown, nowS: number): unknown {
  const f = fleet as { at?: unknown; hosts?: unknown } | null;
  if (!f || typeof f.at !== "number" || !Array.isArray(f.hosts)) return fleet;
  const a = activity as { at?: unknown; hosts?: unknown } | null;
  const fresh = a && typeof a.at === "number" && nowS - a.at <= FLEET_ACTIVITY_STALE && a.hosts && typeof a.hosts === "object" ? a.hosts as Record<string, unknown> : null;
  return {
    ...f,
    hosts: f.hosts.map((h) => {
      const { runs: _old, ...o } = (h ?? {}) as Record<string, unknown>;
      if (!fresh || typeof o.host !== "string") return o;
      const r = o.host in fresh ? runsOf(fresh[o.host]) : null;
      return { ...o, runs: r === undefined ? null : r };
    }),
  };
}

/** One run Fleet placed on a machine, as the Fleet area draws it (Fleet ISA ISC-1551): the use row's kind, safe label and start, and whether this session started it. */
export interface PlacedRun { kind: string; label: string; startedAt?: string; mine?: true }
/** The kinds a use row may carry (FLEET/lib/use.ts UseKind); a row of any other kind is not drawn. */
const PLACED_KINDS = new Set(["worker", "skiff", "job", "browser"]);
/**
 * A use row's label, cut again here to what lib/use.ts safeLabel allows: letters, digits, dot, dash and underscore, and
 * one slash only between two such parts (a worker's slug and lane). No space, so no argument survives; anything else
 * reads as its last clean part.
 */
const placedLabel = (v: unknown): string => {
  if (typeof v !== "string") return "";
  const parts = v.split("/").map((p) => p.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24)).filter(Boolean);
  return parts.length === 2 ? `${parts[0]}/${parts[1]}` : parts.at(-1) ?? "";
};
/** The most placed runs one machine's row carries. */
export const PLACED_MAX = 12;
/**
 * The Fleet reading with each machine's runs out (Fleet ISA ISC-1551): `placed` is every live use row on that machine
 * (FLEET/lib/use.ts allUse), oldest first, a row of `session` marked mine. Takes and returns the raw cache JSON, like
 * withFleetActivity; rows for a machine the reading does not list are dropped.
 */
export function withFleetOut(fleet: unknown, rows: readonly { host: string; kind: string; label: string; at: string; session: string }[], session?: string): unknown {
  const f = fleet as { at?: unknown; hosts?: unknown } | null;
  if (!f || typeof f.at !== "number" || !Array.isArray(f.hosts)) return fleet;
  return {
    ...f,
    hosts: f.hosts.map((h) => {
      const { placed: _old, ...o } = (h ?? {}) as Record<string, unknown>;
      const here = rows.filter((r) => r.host === o.host && PLACED_KINDS.has(r.kind)).slice(0, PLACED_MAX);
      if (here.length === 0) return o;
      return { ...o, placed: here.map((r): PlacedRun => ({ kind: r.kind, label: placedLabel(r.label), ...(isoTime(r.at) ? { startedAt: r.at } : {}), ...(session && r.session === session ? { mine: true as const } : {}) })) };
    }),
  };
}

/** The five-minute check's own load is drawn only while the check is this fresh (two check cycles). */
export const FLEET_CHECK_LOAD_STALE = 600;

/**
 * The Fleet reading as the status line draws it (ISC-50): each machine's load comes from the light reading while that
 * is under 3 minutes old, else from the five-minute check while that is under 10 minutes old, else the row has none.
 * Takes and returns the raw cache JSON, so the renderer only ever sees one load per machine.
 */
export function withFleetLoad(fleet: unknown, light: unknown, nowS: number): unknown {
  const f = fleet as { at?: unknown; hosts?: unknown } | null;
  if (!f || typeof f.at !== "number" || !Array.isArray(f.hosts)) return fleet;
  const l = light as { at?: unknown; hosts?: unknown } | null;
  const lightHosts = l && typeof l.at === "number" && nowS - l.at <= FLEET_LOAD_STALE && l.hosts && typeof l.hosts === "object" ? l.hosts as Record<string, unknown> : null;
  const checkFresh = nowS - f.at <= FLEET_CHECK_LOAD_STALE;
  return {
    ...f,
    hosts: f.hosts.map((h) => {
      const o = (h ?? {}) as Record<string, unknown>;
      const { load: own, ...rest } = o;
      const load = (lightHosts && typeof o.host === "string" ? loadOf(lightHosts[o.host]) : undefined) ?? (checkFresh ? loadOf(own) : undefined);
      return load ? { ...rest, load } : rest;
    }),
  };
}
