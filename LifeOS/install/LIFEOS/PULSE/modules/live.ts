/**
 * Live (Pulse ISA F72, ISC-1409 to ISC-1413): Pulse shows a change within a minute, pushed, never polled for.
 *
 * Any change the pages draw (a TELOS edit, a to-do checked off, a calendar event deleted, a delivery or an order) updates
 * the page that shows it, through one queue every part of Pulse can push to. Replay is that queue: the one record of what
 * happened. This module reads it as the consumer `pulse-live`, watches the files Pulse draws from, and tells every open page which sources changed over one
 * Server-Sent Events stream, `/api/live`. Pages refetch what changed; nothing pushes data, so a missed push can only make a
 * page late. A change to a goal or target reruns the pace reconcile once per burst.
 *
 * Plain text only: the hub, its ring of recent pushes and its watchers live in memory; the only file it writes is its
 * Replay cursor, through Replay's own commit.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join, relative } from "node:path";
import { invariant } from "../../TOOLS/Invariant";
import { pathForName } from "../../WORKFLOWS/engine/paths";

/** The sources a page can be told about. Today maps each to the cache entry it drops (modules/today.ts). */
export type LiveSource =
  | "goals" | "todos" | "week" | "calendar" | "deliveries" | "prioritize" | "work" | "review" | "starts"
  | "achilles" | "vigil" | "health" | "mood" | "house" | "day" | "build";

export interface LiveEvent { id: number; sources: LiveSource[]; at: string }

/** How many pushes are kept so a reconnect can be told what it missed. */
export const RING = 500;
/** Saves inside this window are one change. */
export const DEBOUNCE_MS = 400;
/** The sweep that catches anything a watcher missed. */
export const SWEEP_MS = 60_000;
/** The keepalive comment on every open stream. */
export const KEEPALIVE_MS = 25_000;
/** How long after the last goal or target save the reconcile reruns. */
export const RECONCILE_DELAY_MS = 3_000;

// ── The hub ──

type Listener = (e: LiveEvent) => void;

export class Hub {
  readonly bootId = randomUUID();
  /** The dashboard build Pulse serves now (the export's build id), sent in every hello; null until it is known. */
  build: string | null = null;
  private seq = 0;
  private ring: LiveEvent[] = [];
  private listeners = new Set<Listener>();
  /** Observer mode as the daemon last saw it (Pulse ISA F73, ISC-1441); null until the first read. */
  observer: boolean | null = null;
  private observerListeners = new Set<(on: boolean) => void>();

  publish(sources: Iterable<LiveSource>, now = new Date()): LiveEvent | null {
    const list = [...new Set(sources)].sort();
    if (!list.length) return null;
    const e: LiveEvent = { id: ++this.seq, sources: list, at: now.toISOString() };
    this.ring.push(e);
    if (this.ring.length > RING) this.ring.splice(0, this.ring.length - RING);
    for (const l of this.listeners) { try { l(e); } catch { /* one bad listener never stops the rest */ } }
    return e;
  }

  subscribe(l: Listener): () => void { this.listeners.add(l); return () => this.listeners.delete(l); }

  /**
   * Records observer mode and, when it changed from a known state, tells every open stream at once. The first reading
   * only records it: a stream learns the state in its hello. Returns whether the state flipped.
   */
  setObserver(on: boolean): boolean {
    const was = this.observer;
    this.observer = on;
    if (was === null || was === on) return false;
    for (const l of this.observerListeners) { try { l(on); } catch { /* one bad listener never stops the rest */ } }
    return true;
  }

  subscribeObserver(l: (on: boolean) => void): () => void { this.observerListeners.add(l); return () => this.observerListeners.delete(l); }

  /** What a client that last saw `lastId` missed, or null when the ring no longer reaches back that far. */
  since(lastId: number): LiveEvent[] | null {
    if (lastId >= this.seq) return [];
    const first = this.ring[0];
    if (!first || lastId < first.id - 1) return null;
    return this.ring.filter((e) => e.id > lastId);
  }

  get lastId(): number { return this.seq; }
  get size(): number { return this.listeners.size; }
}

export const hub = new Hub();

// ── The stream ──

const enc = new TextEncoder();
const frame = (e: LiveEvent) => `id: ${e.id}\nevent: invalidate\ndata: ${JSON.stringify({ sources: e.sources, at: e.at })}\n\n`;

/** One SSE response: hello, then whatever was missed, then every push, with a keepalive comment. */
export function liveResponse(req: Request, h: Hub = hub, keepaliveMs = KEEPALIVE_MS): Response {
  const url = new URL(req.url);
  const lastRaw = req.headers.get("last-event-id") ?? url.searchParams.get("last");
  const bootRaw = url.searchParams.get("boot");
  let unsub = () => {};
  let unsubObserver = () => {};
  let timer: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(ctl) {
      const send = (s: string) => { try { ctl.enqueue(enc.encode(s)); } catch { close(); } };
      const close = () => { unsub(); unsubObserver(); if (timer) clearInterval(timer); timer = null; };
      send(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ boot: h.bootId, last: h.lastId, build: h.build, observer: h.observer })}\n\n`);
      // A client from before a restart, or one the ring no longer covers, refetches everything.
      const last = lastRaw !== null && /^\d+$/.test(lastRaw) ? Number(lastRaw) : null;
      if (last !== null) {
        const missed = bootRaw && bootRaw !== h.bootId ? null : h.since(last);
        if (missed === null) send(`event: reset\ndata: {}\n\n`);
        else for (const e of missed) send(frame(e));
      }
      unsub = h.subscribe((e) => send(frame(e)));
      // Observer mode flips are their own event, with no id: they are state, not a change a reconnect must replay.
      unsubObserver = h.subscribeObserver((on) => send(`event: observer\ndata: ${JSON.stringify({ on })}\n\n`));
      // A named event, not a comment, so the page's watchdog sees it: a silent half-open socket is reconnected.
      timer = setInterval(() => send(`event: ping\ndata: {}\n\n`), keepaliveMs);
      req.signal?.addEventListener("abort", () => { close(); try { ctl.close(); } catch { /* already closed */ } });
    },
    cancel() { unsub(); unsubObserver(); if (timer) clearInterval(timer); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" } });
}

// ── The dashboard build (ISC-1431) ──

/** Next's own folders under _next/static; any other folder there is the export's build id. */
const STATIC_NOT_BUILD = new Set(["chunks", "css", "media"]);

/** The build id of the export in `dashboardDir`: the newest build folder under _next/static, or null when there is none. */
export function currentBuild(dashboardDir: string): string | null {
  const dir = join(dashboardDir, "_next", "static");
  let best: { name: string; at: number } | null = null;
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return null; }
  for (const n of names) {
    if (STATIC_NOT_BUILD.has(n) || n.startsWith(".")) continue;
    try { const st = statSync(join(dir, n)); if (st.isDirectory() && (!best || st.mtimeMs > best.at)) best = { name: n, at: st.mtimeMs }; } catch { /* gone mid-read */ }
  }
  return best?.name ?? null;
}

/**
 * Watches the export Pulse serves and, when a rebuild lands, records its id on the hub and pushes `build`, so every open
 * page learns its code is old and reloads itself (Observability lib/live.ts). A 5 s check backs the watcher, which a
 * rebuild that replaces the folder can drop. The first read only records the id: Pulse starting is not a rebuild.
 * `onBuild` hears each rebuild's id after the push (the observer leak probe, ISC-1460).
 */
export function watchBuild(dashboardDir: string, h: Hub = hub, checkMs = 5_000, onBuild?: (build: string) => void): { stop(): void } {
  h.build = currentBuild(dashboardDir);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = () => {
    const now = currentBuild(dashboardDir);
    if (now && now !== h.build) { h.build = now; h.publish(["build"]); onBuild?.(now); }
  };
  // A build writes for a while; wait until it has gone quiet before reading the id.
  const soon = () => { if (timer) clearTimeout(timer); timer = setTimeout(check, 1_500); };
  let w: FSWatcher | null = null;
  try { w = watch(dashboardDir, { recursive: false }, soon); } catch { w = null; }
  const poll = setInterval(check, checkMs);
  return { stop() { if (w) w.close(); clearInterval(poll); if (timer) clearTimeout(timer); } };
}

// ── Observer mode (Pulse ISA F73) ──

/** How often the shared switch is read; a flip reaches open pages well inside a second (ISC-1441). */
export const OBSERVER_CHECK_MS = 250;

/**
 * Reads observer mode (the shared obfuscation switch, passed in) every `checkMs` and records it on the hub, which sends
 * every open stream an `observer` event when it flips. A read that throws is skipped; the next one tries again.
 */
export function watchObserver(read: () => boolean, h: Hub = hub, checkMs = OBSERVER_CHECK_MS): { stop(): void } {
  const check = () => {
    let on: boolean;
    try { on = read(); } catch { return; }
    h.setObserver(on);
  };
  check();
  const timer = setInterval(check, checkMs);
  return { stop() { clearInterval(timer); } };
}

/** The workflow that opens every page at the observer address against real data and reports any leak (ISC-1457). */
export const LEAK_WORKFLOW = "pulse-observer-leak";
/** How long after a build is seen the probe starts, so the export has settled and the pages load. */
export const LEAK_DELAY_MS = 20_000;
/**
 * A probe run still going after this long is stopped. It must outlast every step timeout the workflow declares put
 * together (wire 10 min + browser 60 min): the engine stops a timed-out step by killing that step's whole process
 * group, but stopping the `workflow run` process from here leaves the running step's group alive (a SIGTERM skips the
 * runner's exit hook). With 20 minutes here, every probe whose browser step ran long was cut loose and kept running as
 * an orphan while the next build started another (ISC-1485). The test reads the definition, so the two cannot drift.
 */
export const LEAK_TIMEOUT_MS = 80 * 60_000;
/** A build id as the export names its folder; anything else is never put on a command line. */
const BUILD_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type Spawn = (argv: string[], cwd: string) => { exited: Promise<number | null>; kill(): void };

/** A child process with no shell and no inherited stdio, which never keeps the daemon alive. */
const spawnChild: Spawn = (argv, cwd) => {
  const p = Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  p.unref();
  return { exited: p.exited, kill: () => p.kill() };
};

/** The probe's command line: one run per build, because the Workflows ledger refuses a repeated occurrence key. */
export function leakProbeArgv(cli: string, build: string): string[] {
  invariant(BUILD_ID.test(build), "a leak probe names a build id the export could have made");
  return [process.execPath, cli, "run", LEAK_WORKFLOW, "--trigger", "event", "--occurrence", `observer-leak-${build}`];
}

export interface LeakProbeResult { build: string; code: number | null; timedOut: boolean; error?: string; skipped?: string }

/**
 * Why Pulse starts no leak probe run on this install, or null when it may (ISC-1562). The probe runs the install's own
 * `pulse-observer-leak` definition, so it follows that definition's switch the way its schedule does: a definition that
 * is absent, or marked `enabled: false` (as the release ships it until the reader resumes it), starts no run. Without
 * this, every first install recorded a failed run of a probe it never switched on within 20 seconds of Pulse starting,
 * which made Workflows and Replay read as set up before the reader had done anything. A definition that does not parse
 * is left to the run, whose engine names the error in the ledger.
 */
export function leakProbeOff(definition: string): string | null {
  if (!existsSync(definition)) return `no ${LEAK_WORKFLOW} definition on this install`;
  let def: unknown;
  try { def = Bun.YAML.parse(readFileSync(definition, "utf8")); } catch { return null; }
  const off = typeof def === "object" && def !== null && (def as { enabled?: unknown }).enabled === false;
  return off ? `the ${LEAK_WORKFLOW} definition is switched off (enabled: false); workflow resume ${LEAK_WORKFLOW} switches it on` : null;
}

/**
 * Starts the leak probe after a dashboard build lands (ISC-1460), without blocking the caller: `trigger` returns at once,
 * the run waits `delayMs`, at most one runs at a time, and a build seen while one runs is probed once after it. Only
 * the newest build seen is probed. Each run's outcome goes to `onResult`. When the run is due, `definition` (the
 * install's own `pulse-observer-leak` definition by default) is read, and a switched-off one starts no run: its build is
 * reported with `skipped` and the reason (ISC-1562).
 */
export function leakProbe(o: {
  cli: string; cwd: string; spawn?: Spawn; delayMs?: number; timeoutMs?: number; definition?: string; onResult?: (r: LeakProbeResult) => void;
}): { trigger(build: string): boolean; stop(): void } {
  const spawn = o.spawn ?? spawnChild;
  const definition = o.definition ?? pathForName(LEAK_WORKFLOW);
  let pending: string | null = null;
  const runner = new Runner(async () => {
    const build = pending;
    pending = null;
    if (build === null) return;
    const off = leakProbeOff(definition);
    if (off !== null) { o.onResult?.({ build, code: null, timedOut: false, skipped: off }); return; }
    let timedOut = false;
    let killer: ReturnType<typeof setTimeout> | null = null;
    try {
      const child = spawn(leakProbeArgv(o.cli, build), o.cwd);
      killer = setTimeout(() => { timedOut = true; child.kill(); }, o.timeoutMs ?? LEAK_TIMEOUT_MS);
      const code = await child.exited;
      o.onResult?.({ build, code, timedOut });
    } catch (err) {
      o.onResult?.({ build, code: null, timedOut, error: String(err) });
    } finally {
      if (killer) clearTimeout(killer);
    }
  }, o.delayMs ?? LEAK_DELAY_MS);
  return {
    trigger(build: string): boolean {
      if (!BUILD_ID.test(build)) return false;
      pending = build;
      runner.trigger();
      return true;
    },
    stop() { runner.stop(); },
  };
}

// ── Watching files ──

export interface WatchSpec {
  source: LiveSource;
  dir: string;
  /** Which files under `dir` count; all regular files when absent. */
  match?: (rel: string) => boolean;
  /** Only the directory's own files, watched without recursion: for a busy directory where one file matters. */
  flat?: boolean;
}

/** One digest over the files a spec covers: same content, same digest, however many saves (ISC-1410). */
export function digest(spec: WatchSpec): string {
  const h = createHash("sha256");
  if (!existsSync(spec.dir)) return "absent";
  const walk = (d: string, depth: number) => {
    let names: string[];
    try { names = readdirSync(d).sort(); } catch { return; }
    for (const n of names) {
      if (n.startsWith(".") || n.endsWith(".tmp") || n.endsWith("~") || n.endsWith(".swp")) continue;
      const p = join(d, n);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) { if (!spec.flat && depth < 3) walk(p, depth + 1); continue; }
      const rel = relative(spec.dir, p);
      if (!st.isFile() || (spec.match && !spec.match(rel))) continue;
      try { h.update(rel + "\0" + readFileSync(p)); } catch { h.update(rel + "\0?"); }
    }
  };
  walk(spec.dir, 0);
  return h.digest("hex");
}

export interface Watching { stop(): void; sweep(): LiveSource[] }

/**
 * Watches each spec's directory (a directory, so an editor's save-by-rename is seen), waits out a burst of saves, and
 * publishes a source only when its digest changed. The sweep runs the same check for every spec, for anything a watcher
 * missed.
 */
export function watchFiles(specs: WatchSpec[], onChange: (s: LiveSource[]) => void, opts: { debounceMs?: number; sweepMs?: number } = {}): Watching {
  const last = new Map<WatchSpec, string>(specs.map((s) => [s, digest(s)]));
  const timers = new Map<WatchSpec, ReturnType<typeof setTimeout>>();
  const watchers: FSWatcher[] = [];
  const check = (list: WatchSpec[]): LiveSource[] => {
    const changed = new Set<LiveSource>();
    for (const s of list) {
      const d = digest(s);
      if (d !== last.get(s)) { last.set(s, d); changed.add(s.source); }
    }
    return [...changed];
  };
  const fire = (s: WatchSpec) => {
    const t = timers.get(s);
    if (t) clearTimeout(t);
    timers.set(s, setTimeout(() => { timers.delete(s); const c = check([s]); if (c.length) onChange(c); }, opts.debounceMs ?? DEBOUNCE_MS));
  };
  for (const s of specs) {
    if (!existsSync(s.dir)) continue;
    try { watchers.push(watch(s.dir, { recursive: !s.flat }, (_e, name) => { if (!s.match || !name || s.match(String(name))) fire(s); })); } catch { /* the sweep still covers it */ }
  }
  const sweepTimer = setInterval(() => { const c = check(specs); if (c.length) onChange(c); }, opts.sweepMs ?? SWEEP_MS);
  return {
    stop() { for (const w of watchers) try { w.close(); } catch { /* closed */ } for (const t of timers.values()) clearTimeout(t); clearInterval(sweepTimer); },
    sweep() { const c = check(specs); if (c.length) onChange(c); return c; },
  };
}

// ── Reading Replay ──

/** The sources a Replay row changes, by its stream and the writer it names (ISC-1411). Rows it does not know change nothing. */
export function rowSources(row: { stream?: string; kind?: string; data?: { source?: unknown } | null }): LiveSource[] {
  const stream = row.stream ?? "";
  const src = typeof row.data?.source === "string" ? row.data.source : "";
  const out: LiveSource[] = [];
  if (stream === "work") out.push("work", "starts");
  if (stream === "review") out.push("review");
  if (stream === "vigil" || stream === "vigil-log") out.push("vigil");
  if (stream !== "event") return out;
  const by: Array<[RegExp, LiveSource[]]> = [
    [/^(pulse-today|followups?|workflows?)$/, ["todos"]],
    [/^(ideal-state|telos|loop|statelog)$/, ["goals"]],
    [/^(matters?)$/, ["week"]],
    [/^(calendar|gcal)$/, ["calendar"]],
    [/^(deliveries|order|orders|amazon|doordash)$/, ["deliveries"]],
    [/^prioritize$/, ["prioritize"]],
    [/^achilles$/, ["achilles"]],
    [/^(work|work-start|starts)$/, ["work", "starts"]],
    [/^review$/, ["review"]],
    [/^(health|oura)$/, ["health"]],
    [/^(mood|checkin)$/, ["mood"]],
    [/^homesecurity$/, ["house"]],
  ];
  for (const [re, s] of by) if (re.test(src)) out.push(...s);
  return out;
}

export interface ReplayDeps {
  readSince: (name: string, opts?: Record<string, unknown>) => { rows: Array<{ stream?: string; kind?: string; data?: unknown; pos?: unknown }>; next: unknown };
  commit: (name: string, pos: never) => unknown;
}

export const CONSUMER = "pulse-live";

/** One read of the record: push what the new rows change, then commit the position (ISC-1411). */
export function readReplayOnce(deps: ReplayDeps, onChange: (s: LiveSource[]) => void): number {
  const r = deps.readSince(CONSUMER, {});
  const changed = new Set<LiveSource>();
  for (const row of r.rows) for (const s of rowSources(row as Parameters<typeof rowSources>[0])) changed.add(s);
  if (changed.size) onChange([...changed]);
  // Committed only after the push, so a crash between the two re-reads the rows rather than losing them.
  if (r.rows.length) deps.commit(CONSUMER, r.next as never);
  return r.rows.length;
}

// ── The reconcile runner ──

/**
 * Reruns a job once per burst (ISC-1413): a trigger waits `delayMs` for quiet, a trigger while it runs makes exactly one
 * more run after it, and two never run at once.
 */
export class Runner {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private dirty = false;
  runs = 0;
  constructor(private job: () => Promise<unknown>, private delayMs = RECONCILE_DELAY_MS) {}
  trigger(): void {
    if (this.running) { this.dirty = true; return; }
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.run(); }, this.delayMs);
  }
  private async run(): Promise<void> {
    invariant(!this.running, "the runner never runs twice at once");
    this.running = true;
    this.runs++;
    try { await this.job(); } catch { /* the job reports its own failure; the next trigger tries again */ }
    this.running = false;
    if (this.dirty) { this.dirty = false; this.trigger(); }
  }
  get busy(): boolean { return this.running || this.timer !== null; }
  stop(): void { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}

// ── Starting it ──

/** The files Today draws from. Paths come from the owners' own helpers, passed in so a test can point them at a temp dir. */
export interface LivePaths {
  telos: string; idealState: string; reconcileDir: string; followups: string; matters: string;
  deliveries: string; outputLog: string; prioritize: string;
}

export function specsFor(p: LivePaths): WatchSpec[] {
  return [
    { source: "goals", dir: p.telos, match: (f) => f.endsWith(".md") },
    { source: "goals", dir: p.idealState, match: (f) => f.endsWith(".md") },
    { source: "goals", dir: p.reconcileDir, match: (f) => f === "reconcile.json", flat: true },
    { source: "goals", dir: p.outputLog, match: (f) => f === "output-log.json", flat: true },
    { source: "todos", dir: p.followups, match: (f) => /^followup-.*\.(ya?ml)$/.test(f), flat: true },
    { source: "week", dir: p.matters },
    { source: "deliveries", dir: p.deliveries, match: (f) => f === "deliveries.json", flat: true },
    { source: "prioritize", dir: p.prioritize, match: (f) => f === "latest.json" || f === "dismissed.json", flat: true },
  ];
}

/** The specs whose change means the targets may have moved, so the pace reconcile reruns. */
const RECONCILE_INPUTS = (p: LivePaths) => [p.telos, p.idealState];

export interface Started { stop(): void }

/** Starts the watchers, the Replay reader and the midnight push; every change goes through `publish`. */
export function startLive(o: {
  paths: LivePaths; replay: ReplayDeps; reconcile: () => Promise<unknown>; publish?: (s: LiveSource[]) => void;
  tz?: string; replayPollMs?: number; replayDir?: string;
}): Started {
  const publish = o.publish ?? ((s: LiveSource[]) => { hub.publish(s); });
  const runner = new Runner(o.reconcile);
  // The targets: a watcher of their own, so only an edit to them reruns the reconcile, never its own output.
  const targetSpecs: WatchSpec[] = RECONCILE_INPUTS(o.paths).map((dir) => ({ source: "goals" as const, dir, match: (f) => f.endsWith(".md") }));
  const targets = watchFiles(targetSpecs, () => runner.trigger());
  const files = watchFiles(specsFor(o.paths), publish);
  // Replay: on a write to the record (watched), and on a short poll as a floor.
  // The record takes many writes a second at busy times, so a burst of them is one read, at most every 300 ms.
  const readNow = () => { try { readReplayOnce(o.replay, publish); } catch { /* the next read tries again */ } };
  let pending: ReturnType<typeof setTimeout> | null = null;
  const read = () => { if (!pending) pending = setTimeout(() => { pending = null; readNow(); }, 300); };
  readNow();
  const poll = setInterval(read, o.replayPollMs ?? 2_000);
  let rw: FSWatcher | null = null;
  if (o.replayDir && existsSync(o.replayDir)) { try { rw = watch(o.replayDir, { recursive: true }, () => read()); } catch { rw = null; } }
  // Midnight: every day-bound source turns over with no file changing.
  let midnight: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    const now = new Date();
    const local = new Date(now.toLocaleString("en-US", { timeZone: o.tz }));
    const next = new Date(local); next.setHours(24, 0, 2, 0);
    midnight = setTimeout(() => { publish(["day", "goals", "todos", "week", "calendar", "deliveries", "health", "mood"]); arm(); }, Math.max(1_000, next.getTime() - local.getTime()));
  };
  arm();
  return {
    stop() { targets.stop(); files.stop(); runner.stop(); clearInterval(poll); if (pending) clearTimeout(pending); if (rw) rw.close(); if (midnight) clearTimeout(midnight); },
  };
}
