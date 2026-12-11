/**
 * Saved copies (Pulse ISA F54, ISC-1096): a route that is costly to compute answers from stored bytes instead.
 *
 * One store holds, per key, { body, etag, builtAt }. A request is answered at once from the stored body with an ETag
 * and `Cache-Control: no-cache` (a matching If-None-Match gets 304). Only the first request for a key waits, for the
 * first build. Past its fresh window a copy is still answered at once, and ONE rebuild runs behind it (single flight).
 * While requests keep coming a timer rebuilds the copy every fresh window; once nobody has asked for an idle window
 * the chain stops and nothing is left running, so an idle Pulse rebuilds nothing. A build that fails keeps serving the
 * last good copy and reports through onError; only a key with no good copy yet throws the build's error to its caller.
 * The store holds a bounded number of keys (least recently asked goes first) and drops keys by prefix.
 *
 * A saved copy holds no per-caller state: it is the same bytes for every caller, so a route wrapped here must do its
 * caller checks before it reaches the store (observability.ts runs moduleCallerRefusal ahead of every route).
 *
 * shortcut: copies live in this process's memory and are gone on a restart, so the first request after a start waits
 * for a build; upgrade when that wait matters, by writing each body to disk and loading it at start.
 * shortcut: a rebuild already running when its key is dropped finishes and is discarded, it is not cancelled; upgrade
 * when a build is costly enough that the discarded work shows up in a profile.
 */
import { createHash } from "node:crypto";
import { invariant } from "../../TOOLS/Invariant";

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface SavedCopyOptions {
  /** How long a copy counts as fresh; past it a request triggers a rebuild behind its answer, and a timer rebuilds while demand lasts. */
  freshMs: number;
  /** After this long with no request for a key, its rebuild timer stops. */
  idleMs: number;
  /** Most keys held; the least recently asked key is dropped past it. */
  maxKeys: number;
  /** A copy older than this waits for a rebuild instead of being answered stale. Default: never. */
  maxAgeMs?: number;
  now?: () => number;
  timers?: Timers;
  /** Called with a build's error when the key keeps serving its last good copy. */
  onError?: (key: string, error: unknown) => void;
}

export interface ServeOptions {
  /** Default application/json; charset=utf-8. */
  contentType?: string;
}

export type Builder = () => Promise<string> | string;

/** One first build in flight; its identity tells a build whose key was dropped (and maybe asked again) from the current one. */
interface FirstBuild { promise: Promise<Entry> }

interface Entry {
  key: string;
  body: string;
  etag: string;
  builtAt: number;
  lastAskedAt: number;
  build: Builder;
  building: Promise<void> | null;
  timer: unknown;
  /** No rebuild is started by a request before this time: the backoff after a failed build. */
  retryAt: number;
  dropped: boolean;
}

const realTimers: Timers = {
  set: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    (handle as unknown as { unref?: () => void }).unref?.(); // a rebuild timer never keeps the process alive
    return handle;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const etagOf = (body: string): string => `"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"`;

/** True when an If-None-Match header names this etag (weak or strong) or is "*". */
export function etagMatches(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => bare(t) === etag);
}

export class SavedCopies {
  private readonly entries = new Map<string, Entry>();
  /** The first build of each key with no copy yet, shared by every request that arrives meanwhile. */
  private readonly firsts = new Map<string, FirstBuild>();
  private readonly freshMs: number;
  private readonly idleMs: number;
  private readonly maxKeys: number;
  private readonly maxAgeMs: number;
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly onError: (key: string, error: unknown) => void;

  constructor(opts: SavedCopyOptions) {
    invariant(Number.isFinite(opts.freshMs) && opts.freshMs > 0, "a saved copy has a positive fresh window");
    invariant(Number.isFinite(opts.idleMs) && opts.idleMs > 0, "a saved copy has a positive idle window");
    invariant(Number.isInteger(opts.maxKeys) && opts.maxKeys >= 1, "a saved-copy store holds at least one key");
    this.freshMs = opts.freshMs;
    this.idleMs = opts.idleMs;
    this.maxKeys = opts.maxKeys;
    this.maxAgeMs = opts.maxAgeMs ?? Number.POSITIVE_INFINITY;
    this.now = opts.now ?? Date.now;
    this.timers = opts.timers ?? realTimers;
    this.onError = opts.onError ?? (() => {});
  }

  /** Answers `key` from its saved copy, building it first only when there is none. Throws the build's error when no copy exists. */
  async serve(key: string, build: Builder, req: Request, opts: ServeOptions = {}): Promise<Response> {
    const t = this.now();
    let entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key); // move to the back: most recently asked
      this.entries.set(key, entry);
      entry.lastAskedAt = t;
      entry.build = build;
      const age = t - entry.builtAt;
      if (age >= this.freshMs && t >= entry.retryAt) void this.rebuild(entry);
      if (age >= this.maxAgeMs && entry.building) await entry.building; // too old to answer: wait for the rebuild in flight
    } else {
      let first = this.firsts.get(key);
      if (!first) {
        const slot = {} as FirstBuild;
        this.firsts.set(key, slot);
        slot.promise = this.buildFirst(key, build, slot);
        first = slot;
      }
      entry = await first.promise;
    }
    return this.respond(entry, req, opts);
  }

  /** Drops one key. A first build in flight for it is discarded when it lands. Returns whether anything was held. */
  drop(key: string): boolean {
    const had = this.firsts.delete(key);
    const entry = this.entries.get(key);
    if (!entry) return had;
    this.discard(entry);
    return true;
  }

  /** Drops every key that starts with `prefix`. Returns how many keys it dropped. */
  dropPrefix(prefix: string): number {
    invariant(prefix.length > 0, "dropping by an empty prefix would clear the whole store, call clear() for that");
    let n = 0;
    for (const key of [...this.firsts.keys()]) if (key.startsWith(prefix)) { this.firsts.delete(key); n++; }
    for (const [key, entry] of [...this.entries]) if (key.startsWith(prefix)) { this.discard(entry); n++; }
    return n;
  }

  clear(): void {
    this.firsts.clear();
    for (const entry of [...this.entries.values()]) this.discard(entry);
  }

  get size(): number { return this.entries.size; }
  /** Rebuild timers armed right now: zero when nobody is asking. */
  get timerCount(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (entry.timer !== null) n++;
    return n;
  }
  has(key: string): boolean { return this.entries.has(key); }

  private async buildFirst(key: string, build: Builder, slot: FirstBuild): Promise<Entry> {
    try {
      const body = await build();
      invariant(typeof body === "string", "a saved-copy build returns text");
      const t = this.now();
      const entry: Entry = { key, body, etag: etagOf(body), builtAt: t, lastAskedAt: t, build, building: null, timer: null, retryAt: 0, dropped: false };
      // A drop while this build ran removed its firsts slot: the caller still gets the body, the store does not keep it.
      if (this.firsts.get(key) === slot) {
        this.entries.set(key, entry);
        while (this.entries.size > this.maxKeys) this.discard(this.entries.values().next().value as Entry);
        this.arm(entry);
      } else entry.dropped = true;
      return entry;
    } finally {
      if (this.firsts.get(key) === slot) this.firsts.delete(key);
    }
  }

  /** One rebuild at a time per key; never rejects. */
  private rebuild(entry: Entry): Promise<void> {
    if (entry.building) return entry.building;
    // Started on the next microtask, so `building` is set before the body can run and clear it (a builder that
    // throws synchronously would otherwise clear it first and then be left holding a settled promise forever).
    entry.building = Promise.resolve().then(async () => {
      try {
        const body = await entry.build();
        invariant(typeof body === "string", "a saved-copy build returns text");
        if (body !== entry.body) { entry.body = body; entry.etag = etagOf(body); }
        entry.builtAt = this.now();
        entry.retryAt = 0;
      } catch (error) {
        entry.retryAt = this.now() + this.freshMs; // keep the last good copy, try again in one fresh window
        // the reporter logs loudly (an InvariantViolation included); the last good copy keeps serving meanwhile
        try { this.onError(entry.key, error); } catch { /* a reporter that throws must not stop the copy */ }
      } finally {
        entry.building = null;
        this.arm(entry);
      }
    });
    return entry.building;
  }

  /** While the key was asked within the idle window, rebuild it one fresh window from now; otherwise leave no timer. */
  private arm(entry: Entry): void {
    if (entry.timer !== null) { this.timers.clear(entry.timer); entry.timer = null; }
    if (entry.dropped || this.now() - entry.lastAskedAt >= this.idleMs) return;
    entry.timer = this.timers.set(() => {
      entry.timer = null;
      if (entry.dropped || this.now() - entry.lastAskedAt >= this.idleMs) return;
      void this.rebuild(entry);
    }, this.freshMs);
  }

  private discard(entry: Entry): void {
    entry.dropped = true;
    if (entry.timer !== null) { this.timers.clear(entry.timer); entry.timer = null; }
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
  }

  private respond(entry: Entry, req: Request, opts: ServeOptions): Response {
    const headers: Record<string, string> = { ETag: entry.etag, "Cache-Control": "no-cache" };
    if (etagMatches(req.headers.get("if-none-match"), entry.etag)) return new Response(null, { status: 304, headers });
    headers["Content-Type"] = opts.contentType ?? "application/json; charset=utf-8";
    return new Response(entry.body, { status: 200, headers });
  }
}
